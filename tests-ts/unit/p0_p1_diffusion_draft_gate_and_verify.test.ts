import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  verifyClipFile,
  verifyDraftFinalConsistency,
} from "../../domains/video/src/shared/clipVerify.js";
import { PluginRegistryConfigSchema } from "../../domains/video/src/shared/contracts/index.js";
import { resolveRuntimeToolCommand } from "../../domains/video/src/shared/pluginRegistry.js";
import {
  styleBibleToProjectBible,
  videoPromptSpecToCinematicBlueprint,
} from "../../domains/video/src/shared/promptBridge.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { cleanupProjectBuild } from "../../domains/video/src/video-code/cleanup.js";
import {
  computeDiffusionCacheKey,
  DiffusionJobLedger,
  hashText,
} from "../../domains/video/src/video-diffusion/jobLedger.js";
import { VideoDiffusionDomainAdapter } from "../../domains/video/src/video-diffusion/videoDiffusionAdapter.js";
import {
  BUILT_IN_VIDEO_PROVIDER_TEMPLATES,
  routeShotVisualDriver,
} from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  buildKlingCliArgs,
  parseKlingCliResponse,
} from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import {
  TargetCapabilityDescriptorSchema,
  VideoPromptSpecSchema,
} from "../../platform/contracts/index.js";
import { compilePromptSpec } from "../../platform/prompt/compiler.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-p0p1-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function ffmpegBin(): string {
  return resolveRuntimeToolCommand("ffmpeg", "ffmpeg");
}

function runFfmpeg(args: string[]): void {
  execFileSync(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    windowsHide: true,
  });
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P0 prompt bridge, compiler & diffusion provider contract fixes", () => {
  it("merges entityLedger and entityTruths and preserves camera/sceneDetail/colorDirection/handoff/forbiddenEffects in Track B bridge", () => {
    const bible = styleBibleToProjectBible({
      worldMedium: "hand-tinted cyanotype paper",
      thematicLens: "Victorian maritime workshop",
      colorScript: [
        { actId: "act1", label: "Harbor", palette: ["#1B2A4A", "#C4B49A"], mood: "quiet" },
      ],
      entityLedger: [
        {
          id: "lantern",
          label: "Brass Lantern",
          kind: "prop",
          description: "Hexagonal ship lantern",
          forbiddenEffects: ["neon plasma glow"],
          allowedTriggerSources: [],
        },
      ],
      entityTruths: [
        {
          id: "lantern",
          description: "Should not overwrite entityLedger",
          forbiddenEffects: [],
        },
        {
          id: "courier",
          description: "Folded origami fox messenger",
          forbiddenEffects: ["realistic fur"],
        },
      ],
    });
    expect(bible.entityLedger?.map((e) => e.id)).toEqual(["lantern", "courier"]);
    expect(bible.entityLedger?.[0]?.kind).toBe("prop");
    expect(bible.entityLedger?.[1]?.kind).toBe("character");

    const spec = VideoPromptSpecSchema.parse({
      domain: "video",
      title: "Bridge Fidelity Test",
      totalDurationSec: 4,
      shots: [
        {
          id: "s1",
          title: "Lantern Push",
          durationSec: 4,
          shotScale: "closeup",
          cameraAngle: "low_angle",
          cameraMove: "slow_push",
          cameraRule: "place=pier, view=front_eye",
          cameraDirection: {
            lensMm: 50,
            depthOfField: "shallow",
            focusTarget: "brass hinge",
            compositionNote: "rule of thirds",
          },
          blocking: "Fox enters from left",
          eyeline: "looks up at lantern",
          lightingMood: "amber tungsten side rake",
          sceneDetail: {
            foreground: "wet rope",
            midground: "lantern",
            background: "foggy harbor",
            materials: ["oxidized brass", "cotton rag"],
            microSurface: "fine brush scratches",
            environmentLife: "moths orbiting glass",
            atmosphere: "sea mist",
            keyLightDirection: "camera left 40deg",
          },
          colorDirection: {
            dominantColors: ["#1B2A4A", "#C4B49A"],
            accentColor: "#E06D3B",
            colorTemperature: "mixed_contrast",
            moodShiftNote: "cold fog warming near glass",
          },
          handoff: {
            screenDirection: "left_to_right",
            outgoingTransition: "match_cut",
            exitStateNote: "lantern fills right third",
            inheritEntityIds: ["lantern"],
          },
          action: "Warm lantern rises slightly in the breeze",
        },
      ],
    });
    const bp = videoPromptSpecToCinematicBlueprint(spec, bible, {
      targetModelMode: "single_i2v",
    });
    expect(bp.segments[0]?.cameraRule).toContain("closeup");
    expect(bp.segments[0]?.cameraRule).toContain("low_angle");
    expect(bp.segments[0]?.cameraRule).toContain("slow_push");
    expect(bp.segments[0]?.cameraRule).toContain("50mm");
    expect(bp.segments[0]?.cameraRule).toContain("place=pier");
    expect(bp.segments[0]?.actionAndImpact).toContain("Blocking: Fox enters from left");
    expect(bp.segments[0]?.actionAndImpact).toContain("FG: wet rope");
    expect(bp.segments[0]?.actionAndImpact).toContain("Accent: #E06D3B");
    expect(bp.segments[0]?.actionAndImpact).toContain("ExitState: lantern fills right third");
    expect(bp.customNegatives).toContain("neon plasma glow");
    expect(bp.customNegatives).toContain("realistic fur");
    expect(bp.entityBoundaries?.[0]?.notes).toContain("Avoid: neon plasma glow");
  });

  it("protects Reference Role Isolation before shedding non-ref critical blocks and gathers craft cues across shots", () => {
    const spec = VideoPromptSpecSchema.parse({
      domain: "video",
      title: "Tight Prompt Limit",
      totalDurationSec: 6,
      shots: [
        {
          id: "s1",
          durationSec: 3,
          action: "A".repeat(260),
          sceneDetail: {
            microSurface: "deckle cotton fiber",
            lightingArchitecture: "raking amber tungsten",
            opticalLook: "50mm vintage lens",
          },
          references: [{ role: "style_reference", label: "Style Sheet", notes: "matte finish" }],
        },
        {
          id: "s2",
          durationSec: 3,
          action: "B".repeat(260),
          sceneDetail: {
            microSurface: "oxidized bronze grain",
            lightingArchitecture: "cool cyan fill bounce",
            opticalLook: "subtle halation",
          },
        },
      ],
    });
    const compiled = compilePromptSpec(spec, {
      target: TargetCapabilityDescriptorSchema.parse({
        providerId: "tiny-target",
        domain: "video",
        acceptedInputs: ["text"],
        promptCharLimit: 500,
        supportedRefRoles: ["style_reference"],
      }),
    });
    expect(compiled.positivePrompt).toContain("Reference Role Isolation");
    const directives = compiled.executionTokens?.forDiffusion.conciseStyleDirectives ?? [];
    expect(directives).toContain("deckle cotton fiber");
    expect(directives).toContain("oxidized bronze grain");
    expect(directives).toContain("subtle halation");
  });

  it("enforces negativeCharLimit=0, draftOnly/resolution, poll=false, diffusion_full_ref routing, comfyui template, and honest adapter probe", () => {
    const kling = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-cli")!;
    const comfy = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "comfyui-video-mcp")!;

    expect(kling.supportedResolutions).toEqual(["480p", "720p", "1080p"]);
    expect(kling.defaultDraftResolution).toBe("480p");
    expect(Object.keys(comfy.mcpArgsTemplate ?? {})).toEqual(
      expect.arrayContaining([
        "prompt",
        "negative_prompt",
        "resolution",
        "stage",
        "seed",
        "duration_sec",
        "aspect_ratio",
        "workflow_id",
        "first_frame_path",
        "last_frame_path",
      ]),
    );

    const routed = routeShotVisualDriver(
      { id: "full-ref-shot", visualDriver: "diffusion_full_ref", references: [] },
      [{ ...kling, enabled: true }],
    );
    expect(routed.resolvedDriver).toBe("diffusion_full_ref");
    expect(routed.videoMode).toBe("full_ref");
    expect(routed.providerId).toBe("kling-cli");

    const draftArgs = buildKlingCliArgs(
      {
        prompt: "Lantern gently rises",
        negativePrompt: "should be stripped",
        mode: "i2v",
        draftOnly: true,
        poll: false,
        outputPath: "",
      },
      { ...kling, defaultModel: "kling-v4-5" },
    );
    expect(draftArgs).toContain("--resolution");
    expect(draftArgs[draftArgs.indexOf("--resolution") + 1]).toBe("480p");
    expect(draftArgs).not.toContain("--negative_prompt");
    expect(draftArgs).not.toContain("--output");
    expect(draftArgs[draftArgs.indexOf("--poll") + 1]).toBe("0");

    expect(() =>
      buildKlingCliArgs(
        {
          prompt: "promote",
          mode: "i2v",
          sourceWorkRef: "work-1",
          outputPath: "final.mp4",
        },
        { ...comfy, defaultModel: "wan-2.2", supportsDraftToFinal: false },
      ),
    ).toThrow(/does not support draft_to_final_video/);

    const parsed = parseKlingCliResponse(
      "kling-cli",
      JSON.stringify({
        ok: true,
        body: {
          generationId: "gen-42",
          status: "COMPLETED",
          works: [{ workRef: "work-42", canUpscaleFinal: true, sampleInfo: { width: 854 } }],
        },
      }),
      "",
    );
    expect(parsed).toMatchObject({
      providerId: "kling-cli",
      jobId: "gen-42",
      workRef: "work-42",
      canUpscaleFinal: true,
      status: "running",
    });

    const adapter = new VideoDiffusionDomainAdapter({
      repoRoot,
      dataRoot: makeTempDir("vc-probe-"),
      getPluginRegistryConfig: () => PluginRegistryConfigSchema.parse({}),
    });
    expect(adapter.probe().available).toBe(false);
  });
});

describe("P1 DiffusionJobLedger, clipVerify temporal/anchor/consistency checks & rejected-draft cleanup", () => {
  it("persists ledger atomically, redacts secrets, supports cache lookup, and strictly enforces assertCanPromoteDraft", () => {
    const dir = makeTempDir("vc-ledger-");
    const ledger = new DiffusionJobLedger(dir);
    const clipPath = path.join(dir, "draft.mp4");
    fs.writeFileSync(clipPath, Buffer.alloc(1024, 1));

    const cacheKey = computeDiffusionCacheKey({
      providerId: "kling-cli",
      model: "kling-v4-5",
      mode: "i2v",
      stage: "draft",
      resolution: "480p",
      prompt: "Warm lantern rises",
      durationSec: 4,
      refHashes: { first_frame: "abc" },
    });
    const now = "2026-12-22T12:00:00.000Z";
    ledger.upsert({
      jobId: "draft-1",
      providerJobId: "gen-1",
      shotId: "s1",
      providerId: "kling-cli",
      model: "kling-v4-5",
      mode: "i2v",
      stage: "draft",
      resolution: "480p",
      promptHash: hashText("Warm lantern rises"),
      refHashes: { first_frame: "abc" },
      cacheKey,
      workRef: "work-1",
      canUpscaleFinal: true,
      sampleInfo: { apiKey: "SECRET_SHOULD_STRIP", width: 854 },
      videoUrl: "https://example.com/v.mp4?token=SECRET_TOKEN&ok=1",
      outputPath: clipPath,
      status: "completed",
      draftVerdict: "pending",
      createdAt: now,
      updatedAt: now,
    });

    const rawText = fs.readFileSync(ledger.filePath, "utf8");
    expect(rawText).not.toContain("SECRET_SHOULD_STRIP");
    expect(rawText).not.toContain("SECRET_TOKEN");
    expect(ledger.findCachedCompleted(cacheKey)?.jobId).toBe("draft-1");

    // Blocked: unverified
    expect(() => ledger.assertCanPromoteDraft({ draftJobId: "draft-1" })).toThrow(
      /clip verification/,
    );

    ledger.attachVerifyReport("draft-1", {
      passed: true,
      blockingIssues: [],
      warnings: [],
      checkedAt: now,
    });
    // Blocked: pending verdict
    expect(() => ledger.assertCanPromoteDraft({ draftJobId: "draft-1" })).toThrow(/pending/);

    ledger.updateDraftVerdict("draft-1", "approved", "Clean motion", {
      reviewId: "rev-draft-1",
    });
    expect(ledger.assertCanPromoteDraft({ sourceWorkRef: "work-1" }).jobId).toBe("draft-1");

    ledger.markCancelled("draft-1", "Superseded");
    expect(() => ledger.assertCanPromoteDraft({ draftJobId: "draft-1" })).toThrow(/cancelled/);
  });

  it("verifies smooth, flickering, and frozen clips plus anchor alignment and draft-to-final consistency with real FFmpeg", async () => {
    const dir = makeTempDir("vc-ffmpeg-");
    const smoothMp4 = path.join(dir, "smooth.mp4");
    const smoothUpscaledMp4 = path.join(dir, "smooth-1080.mp4");
    const flickerMp4 = path.join(dir, "flicker.mp4");
    const frozenMp4 = path.join(dir, "frozen.mp4");
    const otherMp4 = path.join(dir, "other.mp4");
    const firstRef = path.join(dir, "first-ref.png");
    const wrongRef = path.join(dir, "wrong-ref.png");

    // 1. Smooth moving gradient clip (480p-ish) + upscaled 1080p equivalent
    runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=12:duration=1.5",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      smoothMp4,
    ]);
    runFfmpeg([
      "-i",
      smoothMp4,
      "-vf",
      "scale=640:360",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      smoothUpscaledMp4,
    ]);
    runFfmpeg(["-i", smoothMp4, "-frames:v", "1", firstRef]);
    runFfmpeg(["-f", "lavfi", "-i", "color=c=red:s=320x180:d=0.1", "-frames:v", "1", wrongRef]);

    const smoothReport = await verifyClipFile({
      clipPath: smoothMp4,
      expectedWidth: 320,
      expectedHeight: 180,
      firstFrameRefPath: firstRef,
      outputDir: path.join(dir, "strips"),
      stripFrameCount: 3,
    });
    expect(smoothReport.passed).toBe(true);
    expect(smoothReport.anchorAlignment[0]?.aligned).toBe(true);
    expect(smoothReport.stripPath && fs.existsSync(smoothReport.stripPath)).toBe(true);

    const driftedReport = await verifyClipFile({
      clipPath: smoothMp4,
      firstFrameRefPath: wrongRef,
      skipStrip: true,
    });
    expect(driftedReport.passed).toBe(false);
    expect(driftedReport.anchorAlignment[0]?.aligned).toBe(false);

    // 2. Frozen static clip
    runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=0x336699:s=320x180:rate=12:duration=1.5",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      frozenMp4,
    ]);
    const frozenReport = await verifyClipFile({ clipPath: frozenMp4, skipStrip: true });
    expect(frozenReport.temporal.frozenRatio).toBeGreaterThanOrEqual(0.8);
    expect(frozenReport.passed).toBe(false);

    // 3. Alternating bright/dark flicker clip
    runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=160x90:rate=12:duration=1",
      "-f",
      "lavfi",
      "-i",
      "color=c=white:s=160x90:rate=12:duration=1",
      "-filter_complex",
      "[0:v][1:v]interleave,setpts=N/24/TB",
      "-r",
      "24",
      "-t",
      "1.0",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      flickerMp4,
    ]);
    const flickerReport = await verifyClipFile({ clipPath: flickerMp4, skipStrip: true });
    expect(flickerReport.temporal.flickerAlert).toBe(true);

    // 4. Draft-to-final consistency
    const consistent = await verifyDraftFinalConsistency({
      draftPath: smoothMp4,
      finalPath: smoothUpscaledMp4,
    });
    expect(consistent.consistent).toBe(true);

    runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=320x180:rate=12:duration=1.5",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      otherMp4,
    ]);
    const inconsistent = await verifyDraftFinalConsistency({
      draftPath: smoothMp4,
      finalPath: otherMp4,
    });
    expect(inconsistent.consistent).toBe(false);
  });

  it("wires media_produce verify_clip / approve_draft / diffusion_list / diffusion_cancel and cleanup rejectedDraftClips", async () => {
    const dataRoot = makeTempDir("vc-mcp-data-");
    const cfgDir = makeTempDir("vc-mcp-cfg-");
    const projectDir = makeTempDir("vc-mcp-proj-");
    const pluginsFile = path.join(cfgDir, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(pluginsFile), { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "resources/registry/agentforge.resources.json"),
      pluginsFile,
    );

    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({
      id: "diff-proj",
      name: "Diffusion Gate Test",
      projectDir,
      blankCustom: true,
    });

    const diffDir = path.join(projectDir, "diffusion");
    fs.mkdirSync(diffDir, { recursive: true });
    const draftPath = path.join(diffDir, "draft-a.mp4");
    const rejectedPath = path.join(diffDir, "draft-rejected.mp4");
    const finalPath = path.join(diffDir, "final-a.mp4");
    runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=12:duration=1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      draftPath,
    ]);
    fs.copyFileSync(draftPath, rejectedPath);
    fs.copyFileSync(draftPath, finalPath);

    const ledger = new DiffusionJobLedger(diffDir);
    const now = new Date().toISOString();
    ledger.upsert({
      jobId: "j-draft",
      shotId: "s1",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft",
      resolution: "480p",
      promptHash: hashText("p1"),
      refHashes: {},
      cacheKey: "k1",
      workRef: "w-1",
      canUpscaleFinal: true,
      outputPath: draftPath,
      status: "completed",
      draftVerdict: "pending",
      createdAt: now,
      updatedAt: now,
    });
    ledger.upsert({
      jobId: "j-rej",
      shotId: "s1",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft",
      resolution: "480p",
      promptHash: hashText("p2"),
      refHashes: {},
      cacheKey: "k2",
      outputPath: rejectedPath,
      status: "completed",
      draftVerdict: "rejected",
      createdAt: now,
      updatedAt: now,
    });
    ledger.upsert({
      jobId: "j-fin",
      shotId: "s1",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "final",
      resolution: "1080p",
      promptHash: hashText("p1"),
      refHashes: {},
      cacheKey: "k3",
      outputPath: finalPath,
      status: "completed",
      createdAt: now,
      updatedAt: now,
    });

    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
      legacyPluginsConfigPath: pluginsFile,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p0p1-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const listRes = await client.callTool({
        name: "media_produce",
        arguments: { action: "diffusion_list", projectId: "diff-proj" },
      });
      expect(listRes.isError).not.toBe(true);
      const listJson = JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text);
      expect(listJson.jobs).toHaveLength(3);

      // Promotion blocked before verify + approve
      const blockedRes = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "diffusion_video",
          projectId: "diff-proj",
          draftJobId: "j-draft",
          sourceWorkRef: "w-1",
          referenceUrls: [{ role: "first_frame", url: "https://example.com/frame.png" }],
        },
      });
      expect(blockedRes.isError).toBe(true);

      const verifyRes = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "verify_clip",
          projectId: "diff-proj",
          jobId: "j-draft",
          skipStrip: true,
        },
      });
      expect(verifyRes.isError).not.toBe(true);
      expect(
        JSON.parse((verifyRes.content as Array<{ text: string }>)[0]!.text).report.passed,
      ).toBe(true);

      const approveRes = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "approve_draft",
          projectId: "diff-proj",
          jobId: "j-draft",
          verdict: "approved",
          visualReviewId: "rev-j-draft",
          notes: "Looks clean",
        },
      });
      expect(approveRes.isError).not.toBe(true);
      expect(
        JSON.parse((approveRes.content as Array<{ text: string }>)[0]!.text).job.draftVerdict,
      ).toBe("approved");

      const cancelRes = await client.callTool({
        name: "media_produce",
        arguments: { action: "diffusion_cancel", projectId: "diff-proj", jobId: "j-rej" },
      });
      expect(cancelRes.isError).not.toBe(true);
    } finally {
      await client.close();
      await server.close();
    }

    cleanupProjectBuild({ workspace: ws, repoRoot }, "diff-proj", {
      rejectedDraftClips: true,
      tempFiles: false,
      shotPreviews: false,
      shotStills: false,
      supersededFinalRenders: false,
      remotionBundles: false,
      webpackCache: false,
    });
    expect(fs.existsSync(rejectedPath)).toBe(false);
    expect(fs.existsSync(draftPath)).toBe(true);
    expect(fs.existsSync(finalPath)).toBe(true);
    expect(fs.existsSync(ledger.filePath)).toBe(true);
  });
});
