import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMediaHandlers } from "../../domains/video/src/mcp/server.js";
import {
  estimateTempoFromSamples,
  importLyricCaptionsAsset,
  parseLrcToCaptions,
  parseSrtToCaptions,
} from "../../domains/video/src/shared/audio.js";
import {
  type PluginRegistryConfig,
  PluginRegistryConfigSchema,
  StoryboardSchema,
  SubtitleCueSchema,
  TransitionTypeSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import {
  executeReferenceGenerationNode,
  listDisabledImageApprovalCandidates,
} from "../../domains/video/src/shared/reference.js";
import { createDefaultTtsProviderRegistry } from "../../domains/video/src/shared/ttsRegistry.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { cleanupProjectBuild } from "../../domains/video/src/video-code/cleanup.js";
import {
  classifyShotMotionRisk,
  filterSpikesOutsideCutWindows,
} from "../../domains/video/src/video-code/qc.js";
import { validateDiffusionParamsForProvider } from "../../domains/video/src/video-diffusion/diffusionDefaults.js";
import { resolveTargetVideoProvider } from "../../domains/video/src/video-diffusion/diffusionService.js";
import { buildHttpVideoRequestPayload } from "../../domains/video/src/video-diffusion/httpVideoProvider.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  buildApprovalRequiredHint,
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../../platform/config/runtimeContext.js";
import { buildCodexProfileExecArgs } from "../../platform/executors/isolation.js";
import { formatMcpErrorEnvelope } from "../../platform/mcp/errorEnvelope.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "af-wave2-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function synthBeatTrack(bpm: number, durationSec: number, sampleRate = 16_000): Int16Array {
  const total = Math.floor(durationSec * sampleRate);
  const out = new Int16Array(total);
  const periodSec = 60 / bpm;
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const beatPos = t % periodSec;
    // Kick burst (low frequency ~65 Hz decaying exponentially)
    const kick =
      beatPos < 0.14 ? Math.sin(2 * Math.PI * 65 * beatPos) * Math.exp(-beatPos * 26) * 0.72 : 0;
    // Subtle hi-hat click on offbeats to stress triplet/half-time robustness
    const offPos = (t + periodSec * 0.5) % periodSec;
    const hat =
      offPos < 0.03
        ? (((i * 1103515245 + 12345) & 0xff) / 128 - 1) * Math.exp(-offPos * 90) * 0.12
        : 0;
    const sample = Math.max(-1, Math.min(1, kick + hat));
    out[i] = Math.round(sample * 32000);
  }
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 2 — P0/P1/P2 fixes & strict enabled-only fallback gate", () => {
  it("rejects duplicate sandbox/profile flags in buildCodexProfileExecArgs", () => {
    expect(() =>
      buildCodexProfileExecArgs({
        workDir: "/tmp/work",
        profileName: "agentforge-worker",
        sandbox: "read-only",
        extraArgs: ["--sandbox", "read-only"],
      }),
    ).toThrow(/duplicate flag '--sandbox'/i);

    expect(() =>
      buildCodexProfileExecArgs({
        workDir: "/tmp/work",
        profileName: "agentforge-worker",
        extraArgs: ["-s", "workspace-write"],
      }),
    ).toThrow(/duplicate flag '-s'/i);

    const args = buildCodexProfileExecArgs({
      workDir: "/tmp/work",
      profileName: "agentforge-worker",
      sandbox: "read-only",
      extraArgs: ["--enable", "image_generation"],
    });
    expect(args.filter((a) => a === "-s" || a === "--sandbox")).toEqual(["-s"]);
  });

  it("detects 154 BPM accurately using multi-band spectral flux + comb filter and handles silence/drops", () => {
    const samples154 = synthBeatTrack(154, 14, 16_000);
    const tempo = estimateTempoFromSamples(samples154, 16_000, 30);
    expect(tempo.analysisMethod).toBe("multiband_spectral_flux_comb");
    expect(Math.abs(tempo.estimatedBpm - 154)).toBeLessThanOrEqual(2);
    expect(tempo.bpmConfidence).toBeGreaterThan(0.4);
    expect(tempo.bpmCandidates.length).toBeGreaterThanOrEqual(2);
    expect(tempo.bpmCandidates[0]?.ratioLabel).toBe("1x");
    expect(tempo.beatGridFrames.length).toBeGreaterThan(25);
    expect(tempo.beatPhaseSec).toBeGreaterThanOrEqual(0);
    expect(tempo.beatPhaseSec).toBeLessThan(60 / tempo.estimatedBpm);

    const silence = new Int16Array(16_000 * 4);
    const silentRes = estimateTempoFromSamples(silence, 16_000, 30);
    expect(silentRes.estimatedBpm).toBe(0);
    expect(silentRes.beatFrames).toEqual([]);
    expect(silentRes.beatGridFrames).toEqual([]);
    expect(silentRes.dropFrames).toEqual([]);

    const dropSamples = new Int16Array(16_000 * 8);
    for (let i = 0; i < dropSamples.length; i++) {
      const t = i / 16_000;
      const amp = t < 3.5 ? 0.04 : 0.72;
      dropSamples[i] = Math.round(Math.sin(2 * Math.PI * 80 * t) * amp * 30000);
    }
    const dropRes = estimateTempoFromSamples(dropSamples, 16_000, 30);
    expect(dropRes.dropFrames.length).toBeGreaterThanOrEqual(1);
  });

  it("parses LRC (BOM, offset, multi-timestamp) and SRT and imports lyrics as captions asset", () => {
    const lrc =
      "\uFEFF[ti:小镇姑娘]\n[offset:100]\n[00:01.00][00:05.00]副歌第一句\n[00:03.20]主歌第二句\n";
    const parsedLrc = parseLrcToCaptions(lrc, 10);
    expect(parsedLrc).toHaveLength(3);
    expect(parsedLrc[0]!.startMs).toBe(900);
    expect(parsedLrc[0]!.text).toContain("副歌第一句");
    expect(parsedLrc[1]!.startMs).toBe(3100);
    expect(parsedLrc[2]!.startMs).toBe(4900);

    const srt =
      "\uFEFF1\n00:00:00,500 --> 00:00:02,000\n第一行歌词\n\n2\n00:00:02,200 --> 00:00:04,000\n第二行歌词\n";
    const parsedSrt = parseSrtToCaptions(srt);
    expect(parsedSrt).toHaveLength(2);
    expect(parsedSrt[0]!.startMs).toBe(500);
    expect(parsedSrt[1]!.endMs).toBe(4000);

    const dataRoot = makeTempDir("af-w2-lyric-data-");
    const projectDir = makeTempDir("af-w2-lyric-proj-");
    const ws = new VideoWorkspace(dataRoot, { repoRoot: process.cwd() });
    ws.createProject({
      id: "lyric-proj",
      name: "Lyric Proj",
      projectDir,
      storyboard: StoryboardSchema.parse({
        title: "MV",
        category: "cinematic_short",
        fps: 30,
        shots: [
          {
            id: "s1",
            kind: "template",
            componentId: "title_card",
            title: "One",
            durationInFrames: 180,
            props: { headline: "Hi" },
          },
        ],
      }),
    });
    const lrcFile = path.join(projectDir, "song.lrc");
    fs.writeFileSync(lrcFile, lrc, "utf8");
    const imported = importLyricCaptionsAsset(ws, "lyric-proj", lrcFile, {
      applyToStoryboard: true,
    });
    expect(imported.format).toBe("lrc");
    expect(imported.asset.kind).toBe("captions");
    expect(imported.captionCount).toBe(3);
    expect(imported.cuesApplied).toBe(3);
    expect(imported.project.storyboard.shots[0]!.subtitleCues).toHaveLength(3);
  });

  it("masks known storyboard cut windows in temporal_jitter and differentiates diffusion motion risk", () => {
    const sb = StoryboardSchema.parse({
      title: "MV Cuts",
      category: "cinematic_short",
      fps: 30,
      beatBpm: 154,
      beatPhaseSec: 0.05,
      beatFrames: [2, 13, 25],
      shots: [
        {
          id: "s1",
          kind: "template",
          componentId: "video_clip",
          title: "Calm plate",
          durationInFrames: 30,
          visualDriver: "diffusion_i2v",
          transition: "cut",
          props: {},
        },
        {
          id: "s2",
          kind: "template",
          componentId: "video_clip",
          title: "Action whip",
          durationInFrames: 30,
          visualDriver: "diffusion_i2v",
          cameraMove: "whip_pan",
          transition: "flash_cut",
          props: {},
        },
        {
          id: "s3",
          kind: "template",
          componentId: "video_clip",
          title: "Quiet hold",
          durationInFrames: 30,
          visualDriver: "diffusion_i2v",
          transition: "steam_cloud",
          props: {},
        },
      ],
    });
    const filtered = filterSpikesOutsideCutWindows([1.0, 1.5, 2.0, 2.6], sb, 30);
    expect(filtered.masked).toEqual([1.0, 2.0]);
    expect(filtered.unexpected).toEqual([1.5, 2.6]);

    expect(classifyShotMotionRisk(sb.shots[0]!).level).toBe("standard");
    expect(classifyShotMotionRisk(sb.shots[1]!).level).toBe("high");
    expect(classifyShotMotionRisk(sb.shots[2]!).level).toBe("standard");
  });

  it("validates new MV transitions and subtitle cues", () => {
    expect(TransitionTypeSchema.parse("curtain")).toBe("curtain");
    expect(TransitionTypeSchema.parse("circle_iris")).toBe("iris");
    expect(TransitionTypeSchema.parse("steam")).toBe("steam_cloud");

    const cue = SubtitleCueSchema.parse({
      startFrame: 0,
      endFrame: 45,
      text: "打工人",
      backdropPreset: "ticket",
      karaokeSweep: true,
      editCorrection: {
        from: "经理",
        to: "锦鲤",
        triggerOffsetFrames: 8,
        badge: "改",
      },
    });
    expect(cue.backdropPreset).toBe("ticket");
    expect(cue.editCorrection?.to).toBe("锦鲤");
  });

  it("enforces muse-video2 real constraints (minDurationSec=4, no seed lock, no draft-to-final)", () => {
    const muse = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!;
    expect(muse.minDurationSec).toBe(4);
    expect(muse.durationRangeSec).toEqual([4, 16]);
    expect(muse.supportsDraftToFinal).toBe(false);
    expect(muse.supportsSeed).toBe(false);
    expect(muse.supportsFirstFrameDataUrl).toBe(true);

    const bad = validateDiffusionParamsForProvider(muse, {
      durationSec: 3,
      seed: 42,
      stage: "draft",
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.some((e) => e.includes(">= 4"))).toBe(true);
    expect(bad.warnings.some((w) => w.includes("supportsSeed=false"))).toBe(true);
    expect(bad.warnings.some((w) => w.includes("supportsDraftToFinal=false"))).toBe(true);

    expect(() =>
      buildHttpVideoRequestPayload(
        { ...muse, enabled: true },
        { prompt: "test", mode: "t2v", durationSec: 3, outputPath: "out.mp4" },
        "muse-video2",
      ),
    ).toThrow(/durationSec >= 4/i);

    const okBody = buildHttpVideoRequestPayload(
      { ...muse, enabled: true },
      { prompt: "test", mode: "t2v", durationSec: 4, seed: 999, outputPath: "out.mp4" },
      "muse-video2",
    );
    expect(okBody.seconds).toBe(4);
    expect(okBody.seed).toBeUndefined();
  });

  it("enforces strict enabled-only fallback and approval candidates across video/image/TTS pools", async () => {
    const muse = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!,
      enabled: true,
    };
    const klingDisabled = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-cli")!,
      enabled: false,
    };
    const altEnabled = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "comfyui-video-mcp")!,
      id: "alt-enabled",
      enabled: true,
      durationRangeSec: [2, 16] as [number, number],
    };

    // Explicitly disabled provider -> ResourceDisabledError (never silently enabled)
    expect(() => resolveTargetVideoProvider([muse, klingDisabled], "kling-cli", "t2v")).toThrow(
      ResourceDisabledError,
    );

    // Enabled provider fails constraint -> falls back ONLY to another enabled provider
    const picked = resolveTargetVideoProvider(
      [muse, klingDisabled, altEnabled],
      "muse-video2",
      "t2v",
      {
        durationSec: 3,
        allowFallback: true,
      },
    );
    expect(picked.id).toBe("alt-enabled");

    // No enabled compatible provider -> ResourceFallbackExhaustedError listing disabled approvalCandidates
    let exhaustedErr: unknown;
    try {
      resolveTargetVideoProvider([muse, klingDisabled], undefined, "full_ref");
    } catch (err) {
      exhaustedErr = err;
    }
    expect(exhaustedErr).toBeInstanceOf(ResourceFallbackExhaustedError);
    const envelope = formatMcpErrorEnvelope(exhaustedErr, "media_produce");
    expect(envelope.code).toBe("ENABLED_RESOURCE_EXHAUSTED");
    expect(envelope.details?.approvalRequired).toBe(true);
    expect(envelope.details?.approvalCandidates).toEqual([
      expect.objectContaining({ category: "videoProviders", id: "kling-cli" }),
    ]);

    // Image pool: disabled candidates listed cleanly, never auto-selected
    const registry: PluginRegistryConfig = PluginRegistryConfigSchema.parse({
      imageProviders: [
        {
          id: "codex-image",
          name: "Codex",
          kind: "codex_cli",
          enabled: true,
          mediaKinds: ["image"],
          command: "nonexistent-codex-binary-wave2",
          timeoutSec: 5,
        },
        {
          id: "comfyui-mcp",
          name: "ComfyUI",
          kind: "mcp_tool",
          enabled: false,
          mediaKinds: ["image"],
          command: "uvx",
          args: ["comfy-mcp"],
          mcpToolName: "generate_image",
        },
      ],
      audioTools: [
        {
          id: "openai-tts",
          name: "OpenAI TTS",
          category: "tts",
          enabled: false,
        },
      ],
    });
    expect(listDisabledImageApprovalCandidates(registry, "image")).toEqual([
      expect.objectContaining({ category: "imageProviders", id: "comfyui-mcp" }),
    ]);
    const dataRoot = makeTempDir("af-w2-img-data-");
    const projectDir = makeTempDir("af-w2-img-proj-");
    const ws = new VideoWorkspace(dataRoot, { repoRoot: process.cwd() });
    ws.createProject({ id: "img-p", name: "Img", projectDir });
    await expect(
      executeReferenceGenerationNode(ws, registry, "img-p", {
        prompt: "sunset harbor",
        providerId: "codex-image",
        allowFallback: true,
      }),
    ).rejects.toBeInstanceOf(ResourceFallbackExhaustedError);

    // TTS pool: no enabled TTS -> ResourceFallbackExhaustedError with approvalCandidates
    expect(() => createDefaultTtsProviderRegistry().resolveProvider(registry)).toThrow(
      ResourceFallbackExhaustedError,
    );
    expect(
      buildApprovalRequiredHint("videoProviders", [
        { category: "videoProviders", id: "kling-cli" },
      ]),
    ).toContain("videoProviders.kling-cli");
  });

  it("deduplicates diffusion/*.mp4 copies safely while preserving hardlinks, and handles orphan shots", () => {
    const dataRoot = makeTempDir("af-w2-cln-data-");
    const projectDir = makeTempDir("af-w2-cln-proj-");
    const ws = new VideoWorkspace(dataRoot, { repoRoot: process.cwd() });
    ws.createProject({
      id: "cln-proj",
      name: "Cleanup",
      projectDir,
      storyboard: StoryboardSchema.parse({
        title: "Clean",
        category: "product_promo",
        fps: 30,
        shots: [
          {
            id: "s1",
            kind: "template",
            componentId: "title_card",
            title: "One",
            durationInFrames: 60,
            props: { headline: "Hi" },
          },
        ],
      }),
    });
    const diffDir = path.join(projectDir, "diffusion");
    fs.mkdirSync(diffDir, { recursive: true });
    const dupSrc = path.join(diffDir, "dup.mp4");
    const linkedSrc = path.join(diffDir, "linked.mp4");
    fs.writeFileSync(dupSrc, Buffer.from("duplicate-bytes-123456"));
    fs.writeFileSync(linkedSrc, Buffer.from("hardlinked-bytes-abcdef"));

    ws.registerAssetFromFile("cln-proj", dupSrc, {
      id: "diff_dup",
      kind: "video",
      filename: "diff_dup.mp4",
      linkMode: "copy",
    });
    const linkedReg = ws.registerAssetFromFile("cln-proj", linkedSrc, {
      id: "diff_linked",
      kind: "video",
      filename: "diff_linked.mp4",
      linkMode: "hardlink",
    });
    const sStat = fs.statSync(linkedSrc);
    const dStat = fs.statSync(ws.resolveAssetAbsolutePath("cln-proj", linkedReg.asset.id));
    expect(sStat.ino).toBe(dStat.ino);

    const shotsDir = path.join(projectDir, "shots");
    fs.mkdirSync(shotsDir, { recursive: true });
    const orphanPath = path.join(shotsDir, "shot-01.tsx");
    fs.writeFileSync(orphanPath, "export default () => null;\n", "utf8");

    const rep1 = cleanupProjectBuild({ workspace: ws, repoRoot: process.cwd() }, "cln-proj", {
      deduplicatedDiffusionClips: true,
      orphanCustomShots: false,
      remotionBundles: false,
      webpackCache: false,
    });
    expect(fs.existsSync(dupSrc)).toBe(false);
    expect(fs.existsSync(linkedSrc)).toBe(true);
    expect(rep1.orphanCustomShots).toEqual(["shots/shot-01.tsx"]);
    expect(fs.existsSync(orphanPath)).toBe(true);

    const rep2 = cleanupProjectBuild({ workspace: ws, repoRoot: process.cwd() }, "cln-proj", {
      orphanCustomShots: true,
      remotionBundles: false,
      webpackCache: false,
    });
    expect(rep2.orphanCustomShots).toEqual(["shots/shot-01.tsx"]);
    expect(fs.existsSync(orphanPath)).toBe(false);
  });

  it("defaults media_env(registry) to compact summary and reports/prunes orphans in storyboard_manage(replace)", async () => {
    const dataRoot = makeTempDir("af-w2-mcp-data-");
    const projectDir = makeTempDir("af-w2-mcp-proj-");
    const ctx = createMediaHandlers({ repoRoot: process.cwd(), dataRoot });
    try {
      const reg = (await ctx.handlers.media_env!({ action: "registry" })).data as Record<
        string,
        unknown
      >;
      expect(reg.detailHint).toBeTruthy();
      expect(reg.config).toBeUndefined();
      expect(Array.isArray(reg.videoProviders)).toBe(true);

      await ctx.handlers.media_project!({
        action: "create",
        projectId: "mcp-orphan",
        projectDir,
        blankCustom: true,
      });
      const orphanFile = path.join(projectDir, "shots", "shot-01.tsx");
      expect(fs.existsSync(orphanFile)).toBe(true);

      const replaced = (
        await ctx.handlers.storyboard_manage!({
          action: "replace",
          projectId: "mcp-orphan",
          storyboard: {
            title: "Replaced",
            category: "product_promo",
            fps: 30,
            shots: [
              {
                id: "t1",
                kind: "template",
                componentId: "title_card",
                title: "Title",
                durationInFrames: 60,
                props: { headline: "Replaced" },
              },
            ],
          },
        })
      ).data as { orphanShotFiles?: string[] };
      expect(replaced.orphanShotFiles).toEqual(["shots/shot-01.tsx"]);
      expect(fs.existsSync(orphanFile)).toBe(true);

      const pruned = (
        await ctx.handlers.storyboard_manage!({
          action: "replace",
          projectId: "mcp-orphan",
          pruneOrphanShots: true,
          storyboard: {
            title: "Replaced 2",
            category: "product_promo",
            fps: 30,
            shots: [
              {
                id: "t1",
                kind: "template",
                componentId: "title_card",
                title: "Title",
                durationInFrames: 60,
                props: { headline: "Replaced 2" },
              },
            ],
          },
        })
      ).data as { prunedOrphanShotFiles?: string[] };
      expect(pruned.prunedOrphanShotFiles).toEqual(["shots/shot-01.tsx"]);
      expect(fs.existsSync(orphanFile)).toBe(false);
    } finally {
      ctx.close();
    }
  });
});
