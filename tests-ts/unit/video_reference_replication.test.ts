import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { StoryboardSchema } from "../../domains/video/src/shared/contracts/index.js";
import {
  inferReferenceArtifactKind,
  resolveTargetVideoProvider,
  stageDiffusionReferences,
} from "../../domains/video/src/video-diffusion/diffusionService.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import { buildKlingCliArgs } from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { validateTaskDag } from "../../platform/orchestration/planService.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";
import { BUILT_IN_WORKFLOW_NODES } from "../../platform/orchestration/workflowNodeRegistry.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-vref-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function makeThreeSegmentVideo(outPath: string, colors: [string, string, string]): boolean {
  const filter = [
    `color=c=${colors[0]}:s=320x180:r=24:d=2[v0]`,
    `color=c=${colors[1]}:s=320x180:r=24:d=2[v1]`,
    `color=c=${colors[2]}:s=320x180:r=24:d=2[v2]`,
    "[v0][v1][v2]concat=n=3:v=1:a=0[vout]",
    "aevalsrc='0.4*sin(2*PI*440*t)*(lt(mod(t,0.5),0.08))':s=16000:d=6[aout]",
  ].join(";");
  const res = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-filter_complex",
      filter,
      "-map",
      "[vout]",
      "-map",
      "[aout]",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      outPath,
    ],
    { windowsHide: true },
  );
  return res.status === 0 && fs.existsSync(outPath);
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Dual-Track Video Reference Breakdown & Replication", () => {
  it("tags pacing_video and audio_ref accurately, keeps contact-sheet guard on images, and preserves comfyui-video-mcp L3 boundaries", () => {
    const dir = makeTempDir();
    const mp4 = path.join(dir, "pacing.mp4");
    const wav = path.join(dir, "audio.wav");
    const png = path.join(dir, "first.png");
    const sheet = path.join(dir, "contact-sheet.png");
    fs.writeFileSync(mp4, Buffer.from("fake-mp4"));
    fs.writeFileSync(wav, Buffer.from("fake-wav"));
    fs.writeFileSync(png, Buffer.from("fake-png"));
    fs.writeFileSync(sheet, Buffer.from("fake-sheet"));

    expect(inferReferenceArtifactKind("pacing_video", mp4)).toBe("video_clip");
    expect(inferReferenceArtifactKind("motion_video", mp4)).toBe("video_clip");
    expect(inferReferenceArtifactKind("audio_ref", wav)).toBe("audio");
    expect(inferReferenceArtifactKind("first_frame", png)).toBe("image_png");

    let n = 0;
    const staged = stageDiffusionReferences(
      { pacing_video: mp4, audio_ref: wav, first_frame: png },
      path.join(dir, "inputs"),
      () => `art_${++n}`,
    );
    expect(staged.inputArtifacts.pacing_video?.kind).toBe("video_clip");
    expect(staged.inputArtifacts.audio_ref?.kind).toBe("audio");
    expect(staged.inputArtifacts.first_frame?.kind).toBe("image_png");

    expect(() =>
      stageDiffusionReferences({ first_frame: sheet }, path.join(dir, "bad"), () => "art_x"),
    ).toThrow(/multi-tile sheet/i);

    const comfy = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "comfyui-video-mcp")!;
    expect(comfy.enabled).toBe(false);
    expect(comfy.modes).toEqual(["t2v", "i2v", "first_last"]);
    expect(comfy.mcpArgsTemplate?.reference_video_path).toBe("{{referenceVideoPath}}");
    expect(comfy.mcpArgsTemplate?.audio_ref_path).toBe("{{audioRefPath}}");

    expect(() =>
      resolveTargetVideoProvider(
        BUILT_IN_VIDEO_PROVIDER_TEMPLATES,
        "comfyui-video-mcp",
        "full_ref",
      ),
    ).toThrow();

    const klingArgs = buildKlingCliArgs(
      {
        mode: "full_ref",
        prompt: "Replicate pacing",
        durationSec: 4,
        outputPath: path.join(dir, "kling-out.mp4"),
        referencePaths: [
          { role: "first_frame", path: png },
          { role: "pacing_video", path: mp4 },
        ],
      },
      { id: "kling-cli", defaultModel: "kling-v2-master", negativeCharLimit: 0 },
    );
    expect(klingArgs).toContain("omni_ref_video");
    expect(klingArgs).toContain("--video");
    expect(klingArgs).toContain(mp4);
  });

  it("registers 3 workflow nodes, hybrid DAG template, and built-in video-reference-replication skill", () => {
    const nodeIds = new Set(BUILT_IN_WORKFLOW_NODES.map((n) => n.id));
    expect(nodeIds.has("node.video.analyze_reference_video")).toBe(true);
    expect(nodeIds.has("node.video.review_replication_blueprint")).toBe(true);
    expect(nodeIds.has("node.video.compare_sequence_fidelity")).toBe(true);

    const tpl = BUILT_IN_PLAN_TEMPLATES.find(
      (t) => t.id === "dag-reference-video-replication-hybrid",
    );
    expect(tpl).toBeDefined();
    expect(() => validateTaskDag(tpl!.tasks)).not.toThrow();

    const skillPath = path.join(
      repoRoot,
      "domains/video/skills/domain/video-reference-replication/SKILL.md",
    );
    expect(fs.existsSync(skillPath)).toBe(true);
  });

  it("runs L1 end-to-end 15-tool MCP pipeline: extract_audio, analyze_video (with disabled ASR soft fallback), dual-track drafts, and compare_video", async () => {
    const dataRoot = makeTempDir("af-vref-data-");
    const projectDir = makeTempDir("af-vref-proj-");
    const refVideo = path.join(dataRoot, "ref-3seg.mp4");
    const altVideo = path.join(dataRoot, "alt-3seg.mp4");
    if (!makeThreeSegmentVideo(refVideo, ["0xdc2626", "0x16a34a", "0x2563eb"])) {
      return;
    }
    expect(makeThreeSegmentVideo(altVideo, ["0xfef08a", "0xec4899", "0x06b6d4"])).toBe(true);

    const srv = createMediaMcpServer({ repoRoot, dataRoot });
    const client = new Client({ name: "vref-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([srv.server.connect(st), client.connect(ct)]);

    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(15);

      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await client.callTool({ name, arguments: args });
        if (res.isError) {
          throw new Error(
            `Tool ${name} failed: ${(res.content as Array<{ text?: string }>)[0]?.text}`,
          );
        }
        return res;
      };
      const parse = (res: Awaited<ReturnType<typeof client.callTool>>) =>
        JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as Record<string, any>;

      // Verify new skill is readable via media_catalog
      const skillRes = parse(
        await call("media_catalog", {
          action: "read_skill",
          skillId: "video-reference-replication",
        }),
      );
      expect(String(skillRes.content ?? skillRes.text ?? "")).toContain(
        "video-reference-replication",
      );

      await call("media_project", {
        action: "create",
        projectId: "vref-proj",
        name: "Video Ref Test",
        projectDir,
        blankCustom: true,
      });

      const imported = parse(
        await call("asset_manage", {
          action: "import",
          projectId: "vref-proj",
          sourcePath: refVideo,
          kind: "video",
          id: "ref_src",
        }),
      );
      const sourceAssetId = String(imported.asset?.id ?? "ref_src");

      // Non-destructive extract_audio -> assets/derived/
      const extracted = parse(
        await call("asset_manage", {
          action: "extract_audio",
          projectId: "vref-proj",
          sourceAssetId,
          format: "wav",
          sampleRate: 16000,
          channels: 1,
        }),
      );
      expect(extracted.asset.kind).toBe("audio");
      expect(extracted.asset.editOperation).toBe("extract_audio");
      expect(extracted.absolutePath).toContain(path.join("assets", "derived"));

      // Reference breakdown with audio analysis & soft-degraded disabled ASR
      // (set after media_catalog(read_skill), which hydrates local config into runtime context).
      defaultPlatformConfigContext.setConfiguredTools([{ id: "asr-whisper", enabled: false }]);
      const analyzeRaw = await call("reference_manage", {
        action: "analyze_video",
        projectId: "vref-proj",
        sourceAssetId,
        analyzeAudio: true,
        runAsr: true,
        sceneThreshold: 10,
      });
      const analyze = parse(analyzeRaw);
      expect(analyze.breakdown.segments.length).toBeGreaterThanOrEqual(3);
      expect(analyze.breakdown.audioSummary?.extractedAudioAssetId).toBeTruthy();
      expect(
        (analyze.breakdown.unverifiedItems as string[]).some((item) =>
          item.toLowerCase().includes("asr-whisper"),
        ),
      ).toBe(true);
      expect((analyzeRaw.content as Array<{ type: string }>).some((c) => c.type === "image")).toBe(
        true,
      );

      // Track A: code draft with beat snapping & storyboard application
      const codeDraft = parse(
        await call("reference_manage", {
          action: "build_replication_draft",
          projectId: "vref-proj",
          breakdownId: analyze.breakdown.breakdownId,
          mode: "code",
          snapToBeats: true,
          applyToStoryboard: true,
        }),
      );
      expect(codeDraft.appliedToStoryboard).toBe(true);
      expect(codeDraft.codeGuidePath && fs.existsSync(codeDraft.codeGuidePath)).toBe(true);
      expect(() => StoryboardSchema.parse(codeDraft.storyboardDraft)).not.toThrow();

      // Hybrid draft: segment 1 code, segment 2 full_ref diffusion, segment 3 first_last diffusion
      const segs = analyze.breakdown.segments as Array<{ segmentId: string }>;
      const hybridDraft = parse(
        await call("reference_manage", {
          action: "build_replication_draft",
          projectId: "vref-proj",
          breakdownId: analyze.breakdown.breakdownId,
          mode: "hybrid",
          autoSlicePacingVideos: true,
          applyToStoryboard: false,
          segmentAnnotations: [
            { segmentId: segs[0]!.segmentId, visualDriver: "reference_guided_code" },
            { segmentId: segs[1]!.segmentId, visualDriver: "diffusion_full_ref" },
            { segmentId: segs[2]!.segmentId, visualDriver: "diffusion_first_last" },
          ],
        }),
      );
      expect(hybridDraft.diffusionPlan.length).toBeGreaterThanOrEqual(2);
      const seg2Plan = (hybridDraft.diffusionPlan as Array<Record<string, any>>).find(
        (p) => p.segmentId === segs[1]!.segmentId,
      );
      expect(seg2Plan?.videoMode).toBe("full_ref");
      expect(seg2Plan?.pacingVideoPath && fs.existsSync(seg2Plan.pacingVideoPath)).toBe(true);
      expect(seg2Plan?.resolution).toBe("480p");
      expect(
        hybridDraft.compiledDiffusionPath && fs.existsSync(hybridDraft.compiledDiffusionPath),
      ).toBe(true);

      // Sequence compare: self vs self (strong) > self vs different colors
      const cmpSameRaw = await call("reference_manage", {
        action: "compare_video",
        projectId: "vref-proj",
        breakdownId: analyze.breakdown.breakdownId,
        candidatePath: refVideo,
      });
      const cmpSame = parse(cmpSameRaw);
      expect(cmpSame.overallScore).toBeGreaterThanOrEqual(85);
      expect(cmpSame.overallAlignmentHint).toBe("strong");
      expect((cmpSameRaw.content as Array<{ type: string }>).some((c) => c.type === "image")).toBe(
        true,
      );

      const cmpDiff = parse(
        await call("reference_manage", {
          action: "compare_video",
          projectId: "vref-proj",
          breakdownId: analyze.breakdown.breakdownId,
          candidatePath: altVideo,
        }),
      );
      expect(cmpDiff.colorHarmonyScore).toBeLessThan(cmpSame.colorHarmonyScore);
      expect(cmpDiff.overallScore).toBeLessThan(cmpSame.overallScore);
    } finally {
      await client.close();
      await srv.server.close();
    }
  }, 180_000);
});
