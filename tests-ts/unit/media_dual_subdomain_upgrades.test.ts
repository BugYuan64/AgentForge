import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { mediaDirectorProfile, mediaReviewProfile } from "../../domains/video/src/roleProfiles.js";
import { computeRecommendedMusicVolume } from "../../domains/video/src/shared/audio.js";
import {
  AudioAnalysisSchema,
  LyricStylePresetSchema,
  RenderArtifactRecordSchema,
  RenderJobSchema,
  ShotSchema,
  StoryboardSchema,
  TransitionTypeSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { sha256File } from "../../domains/video/src/shared/hash.js";
import { resolveRuntimeToolCommand } from "../../domains/video/src/shared/pluginRegistry.js";
import { storyboardToVideoPromptSpec } from "../../domains/video/src/shared/promptBridge.js";
import {
  importReference,
  prepareReferenceGeneration,
} from "../../domains/video/src/shared/reference.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  extractTripleReviewSheets,
  measureOpeningHookActivity,
  QcVerifier,
} from "../../domains/video/src/video-code/qc.js";
import { buildMuxAudioArgs } from "../../domains/video/src/video-code/renderer.js";
import { formatDiffusionStagingDirectives } from "../../domains/video/src/video-diffusion/cinematicMotion.js";
import { DiffusionJobLedger } from "../../domains/video/src/video-diffusion/jobLedger.js";
import { RECOMMENDED_MAX_SHOTS_PER_CODER_SHARD } from "../../domains/video/src/videoWorkers.js";
import { createGatewayMcpServer } from "../../gateway/src/server.js";
import {
  readDiffusionDefaults,
  recordObservedServerIgnoredFirstFrame,
  recordVideoDiffusionLastUsed,
  resolveDiffusionDefaultsPath,
} from "../../platform/config/diffusionDefaultsStore.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { ShotHandoffSchema } from "../../platform/contracts/prompt.js";
import { loadPlatformRoleSlotConfig } from "../../platform/roles/shared/slotConfig.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-dual-sub-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function ffmpegBin(): string {
  return resolveRuntimeToolCommand("ffmpeg", "ffmpeg");
}

function ffprobeBin(): string {
  return resolveRuntimeToolCommand("ffprobe", "ffprobe");
}

function runFfmpeg(args: string[]): void {
  execFileSync(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    windowsHide: true,
  });
}

function probeImageSize(imagePath: string): { width: number; height: number } {
  const out = execFileSync(
    ffprobeBin(),
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=p=0:s=x",
      imagePath,
    ],
    { encoding: "utf8", windowsHide: true },
  ).trim();
  const [w, h] = out.split("x").map(Number);
  return { width: w ?? 0, height: h ?? 0 };
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const text = content.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

function makeSolidPng(outPath: string, color = "0x2c4868"): void {
  runFfmpeg(["-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=1`, "-frames:v", "1", outPath]);
}

function makeTestVideo(
  outPath: string,
  opts: {
    width?: number;
    height?: number;
    durationSec?: number;
    fps?: number;
    filter?: string;
  } = {},
): void {
  const w = opts.width ?? 640;
  const h = opts.height ?? 360;
  const dur = opts.durationSec ?? 2;
  const fps = opts.fps ?? 30;
  const filter = opts.filter ?? `testsrc2=size=${w}x${h}:rate=${fps}:duration=${dur}`;
  runFfmpeg([
    "-f",
    "lavfi",
    "-i",
    filter,
    "-t",
    String(dur),
    "-r",
    String(fps),
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    outPath,
  ]);
}

function makeHotWav(outPath: string, durationSec = 2, amplitude = 0.99): void {
  const sampleRate = 48_000;
  const numSamples = Math.round(sampleRate * durationSec);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const raw =
      0.55 * Math.sin(2 * Math.PI * 110 * t) +
      0.35 * Math.sin(2 * Math.PI * 440 * t) +
      0.25 * Math.sin(2 * Math.PI * 1760 * t);
    const clamped = Math.max(-1, Math.min(1, raw * amplitude * 1.4));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  fs.writeFileSync(outPath, buf);
}

function measureOutputTruePeakDbtp(mediaPath: string): number {
  const res = spawnSync(
    ffmpegBin(),
    ["-hide_banner", "-i", mediaPath, "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-"],
    { encoding: "utf8", windowsHide: true },
  );
  const stderr = res.stderr ?? "";
  const summaryIdx = stderr.lastIndexOf("Summary:");
  const summary = summaryIdx >= 0 ? stderr.slice(summaryIdx) : stderr;
  const match = /Peak:\s*([-+\d.]+)\s*dBFS/.exec(summary);
  if (!match) {
    throw new Error(`Could not parse true peak from ffmpeg ebur128 output:\n${summary}`);
  }
  return Number(match[1]);
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows handle release latency on temp dirs.
      }
    }
  }
});

describe("Dual-subdomain contracts (video-code & video-diffusion)", () => {
  it("supports 0.2s (6-frame) micro-impact shots, occlusion_wipe aliases, hybrid overlays, diffusionStaging, truePeakDbtp, and preview_sheet jobs", () => {
    expect(() =>
      ShotSchema.parse({
        id: "s_short",
        title: "Too short",
        durationInFrames: 5,
        kind: "custom",
        customFile: "shots/s_short.tsx",
        transition: "cut",
        props: {},
      }),
    ).toThrow();

    const parsedShot = ShotSchema.parse({
      id: "s_flash",
      title: "Ember Flash Bridge",
      durationInFrames: 6,
      kind: "custom",
      customFile: "shots/s_flash.tsx",
      transition: "occlusion_wipe",
      props: {},
      sideAnnotation: {
        text: "赤と青",
        secondaryText: "红与蓝",
        position: "top_left",
        orientation: "vertical",
        accentColor: "#E84A4A",
      },
      endingMaskOverlay: {
        text: "30",
        startFraction: 0.45,
        solidAtFraction: 0.85,
        color: "#FFFFFF",
      },
      diffusionStaging: {
        occlusionEntry: "black matte gel pen barrel",
        occlusionExit: "dark concrete classroom wall",
        foregroundAnchorProp: "static black gel pen resting diagonally on desk edge",
        minimalMotionActing: true,
        lensGrammar: "ultra_wide_fisheye",
      },
    });
    expect(parsedShot.durationInFrames).toBe(6);
    expect(parsedShot.transition).toBe("occlusion_wipe");
    expect(parsedShot.sideAnnotation?.orientation).toBe("vertical");
    expect(parsedShot.endingMaskOverlay?.text).toBe("30");
    expect(parsedShot.diffusionStaging?.lensGrammar).toBe("ultra_wide_fisheye");

    expect(TransitionTypeSchema.parse("occlusion_wipe")).toBe("occlusion_wipe");
    expect(ShotHandoffSchema.parse({ outgoingTransition: "occlusion" }).outgoingTransition).toBe(
      "occlusion_wipe",
    );
    expect(ShotHandoffSchema.parse({ outgoingTransition: "wall_wipe" }).outgoingTransition).toBe(
      "occlusion_wipe",
    );
    expect(ShotHandoffSchema.parse({ outgoingTransition: "pass_through" }).outgoingTransition).toBe(
      "occlusion_wipe",
    );

    expect(LyricStylePresetSchema.parse("bilingual_anime")).toBe("bilingual_anime");
    expect(LyricStylePresetSchema.parse("cinema_letterbox")).toBe("cinema_letterbox");

    const audioMeta = AudioAnalysisSchema.parse({
      assetId: "bgm-1",
      fps: 30,
      durationSec: 12,
      estimatedBpm: 120,
      beatFrames: [0, 30, 60],
      dropFrames: [60],
      silenceRanges: [],
      truePeakDbtp: -0.9,
      analysisRelativePath: "audio-analysis/bgm-1.json",
      analyzedAt: new Date().toISOString(),
    });
    expect(audioMeta.truePeakDbtp).toBe(-0.9);

    const job = RenderJobSchema.parse({
      jobId: "rjob_1",
      projectId: "proj-1",
      kind: "preview_sheet",
      status: "queued",
      phase: "queued",
      progress: 0,
      renderedFrames: 0,
      totalFrames: 0,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    expect(job.kind).toBe("preview_sheet");

    const artifact = RenderArtifactRecordSchema.parse({
      renderId: "render_1",
      kind: "preview_sheet",
      relativePath: "renders/preview_sheet.png",
      sha256: "a".repeat(64),
      bytes: 1024,
      durationMs: 120,
      cacheHit: false,
      inputHash: "b".repeat(64),
      width: 1280,
      height: 720,
      fps: 30,
      createdAt: new Date().toISOString(),
    });
    expect(artifact.kind).toBe("preview_sheet");
  });
});

describe("Audio true-peak protection & alimiter level=disabled fix", () => {
  it("caps recommended music volume by true-peak headroom and keeps muxed AAC output <= -0.5 dBTP", () => {
    expect(computeRecommendedMusicVolume(-9.5, -13.8, 0.4)).toBeLessThanOrEqual(0.62);
    const peakCapped = computeRecommendedMusicVolume(-18, -13.8, 0.5);
    expect(peakCapped).toBeLessThanOrEqual(0.83);
    expect(peakCapped).toBeGreaterThanOrEqual(0.75);

    const dir = makeTempDir("af-audio-peak-");
    const hotWav = path.join(dir, "hot.wav");
    const rawMp4 = path.join(dir, "raw.mp4");
    const muxedMp4 = path.join(dir, "muxed.mp4");
    makeHotWav(hotWav, 2, 1.0);
    makeTestVideo(rawMp4, { width: 320, height: 180, durationSec: 2, fps: 30 });

    const fallbackArgs = buildMuxAudioArgs({
      source: rawMp4,
      destination: muxedMp4,
      clips: [{ kind: "bgm", assetId: "hot", startFrame: 0, durationInFrames: 60, volume: 1 }],
      resolveAsset: () => hotWav,
      fps: 30,
      durationInFrames: 60,
      normalizeLoudness: false,
      audioMasteringMode: "broadcast_lufs14",
    });
    expect(fallbackArgs[fallbackArgs.indexOf("-filter_complex") + 1]).toContain(
      "alimiter=limit=0.92:level=disabled[audio]",
    );

    const preserveArgs = buildMuxAudioArgs({
      source: rawMp4,
      destination: muxedMp4,
      clips: [{ kind: "bgm", assetId: "hot", startFrame: 0, durationInFrames: 60, volume: 1 }],
      resolveAsset: () => hotWav,
      fps: 30,
      durationInFrames: 60,
      normalizeLoudness: true,
      audioMasteringMode: "music_preserve",
    });
    expect(preserveArgs[preserveArgs.indexOf("-filter_complex") + 1]).toContain(
      "alimiter=limit=0.84:attack=2:release=40:level=disabled[audio]",
    );

    runFfmpeg(preserveArgs);
    const outputTruePeak = measureOutputTruePeakDbtp(muxedMp4);
    expect(outputTruePeak).toBeLessThanOrEqual(-0.5);
  });
});

describe("video-code upgrades: apply_lyrics presets, letterbox-aware QC, 25-shot sheet, and subdomain jitter tolerance", () => {
  it("preserves cinema_letterbox and bilingual_anime in MCP audio_manage(apply_lyrics)", async () => {
    const dir = makeTempDir("af-lyrics-mcp-");
    const dataRoot = path.join(dir, "data");
    const projectDir = path.join(dir, "proj");
    const lrcPath = path.join(dir, "lyrics.lrc");
    fs.writeFileSync(lrcPath, "[00:00.20]雨が降ってきた||下雨了\n[00:01.20]窓の外||窗外\n", "utf8");

    const media = createMediaMcpServer({ dataRoot, repoRoot });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([media.server.connect(st), client.connect(ct)]);

    try {
      const ws = new VideoWorkspace(dataRoot);
      const proj = ws.createProject({
        id: "lyric-preset-proj",
        name: "Lyric Preset Test",
        fps: 30,
        projectDir,
      });
      ws.updateStoryboard("lyric-preset-proj", {
        ...proj.storyboard,
        shots: [
          {
            id: "s01",
            title: "Shot 1",
            durationInFrames: 90,
            kind: "custom",
            customFile: "shots/s01.tsx",
            transition: "cut",
            props: {},
          },
        ],
      });

      const imported = parseToolJson(
        await client.callTool({
          name: "audio_manage",
          arguments: {
            action: "import_lyrics",
            projectId: "lyric-preset-proj",
            sourcePath: lrcPath,
            bindToStoryboard: true,
            lyricStylePreset: "verse_clean",
          },
        }),
      );
      const lyricsAssetId = (imported.asset as { id: string }).id;

      await client.callTool({
        name: "audio_manage",
        arguments: {
          action: "apply_lyrics",
          projectId: "lyric-preset-proj",
          lyricsAssetId,
          lyricStylePreset: "cinema_letterbox",
        },
      });
      expect(ws.loadProject("lyric-preset-proj").storyboard.lyricStylePreset).toBe(
        "cinema_letterbox",
      );

      await client.callTool({
        name: "audio_manage",
        arguments: {
          action: "apply_lyrics",
          projectId: "lyric-preset-proj",
          lyricsAssetId,
          lyricStylePreset: "bilingual_anime",
        },
      });
      expect(ws.loadProject("lyric-preset-proj").storyboard.lyricStylePreset).toBe(
        "bilingual_anime",
      );
    } finally {
      await client.close();
      await media.server.close();
    }
  });

  it("crops letterbox bands in opening_hook_activity, renders 5-col continuity sheet for 20 shots, and separates diffusion_cinema vs code_motion QC thresholds", () => {
    const dir = makeTempDir("af-qc-dual-");
    const letterboxVideo = path.join(dir, "letterbox.mp4");
    makeTestVideo(letterboxVideo, {
      width: 320,
      height: 180,
      durationSec: 3,
      fps: 30,
      filter: "testsrc2=size=320x126:rate=30:duration=3,pad=320:180:0:27:black",
    });

    const croppedMetrics = measureOpeningHookActivity(letterboxVideo, 3, 30, {
      cropLetterbox: true,
    });
    expect(croppedMetrics.opening1sBlackRatio).toBeLessThan(0.15);

    const twentyShots = Array.from({ length: 20 }, (_, i) => ({
      id: `s${String(i + 1).padStart(2, "0")}`,
      title: `Shot ${i + 1}`,
      durationInFrames: 15,
      kind: "custom" as const,
      customFile: `shots/s${String(i + 1).padStart(2, "0")}.tsx`,
      transition: "cut" as const,
      props: {},
    }));
    const sb20 = StoryboardSchema.parse({
      category: "cinematic_short",
      title: "20 Shot Continuity",
      fps: 30,
      shots: twentyShots,
    });
    const sheets = extractTripleReviewSheets(letterboxVideo, dir, sb20, 3);
    expect(sheets.continuitySheetRelativePath).toBeTruthy();
    const continuityAbs = path.join(dir, sheets.continuitySheetRelativePath!);
    expect(fs.existsSync(continuityAbs)).toBe(true);
    // 5 columns × 4 rows (each tile 320w) => width should be > 4 tiles (> 1280px, ~1600px)
    const sheetSize = probeImageSize(continuityAbs);
    expect(sheetSize.width).toBeGreaterThan(1280);

    const ws = new VideoWorkspace(path.join(dir, "data"));
    const diffProj = ws.createProject({
      id: "qc-diff",
      name: "Diffusion QC",
      fps: 30,
      projectDir: path.join(dir, "qc-diff"),
    });
    ws.updateStoryboard(diffProj.id, {
      ...diffProj.storyboard,
      productionTrack: "diffusion_cinema",
      shots: [
        {
          id: "d01",
          title: "Still Emotion",
          durationInFrames: 90,
          kind: "custom",
          customFile: "shots/d01.tsx",
          transition: "cut",
          props: {},
          diffusionStaging: { minimalMotionActing: true },
        },
      ],
    });
    const codeProj = ws.createProject({
      id: "qc-code",
      name: "Code QC",
      fps: 30,
      projectDir: path.join(dir, "qc-code"),
    });
    ws.updateStoryboard(codeProj.id, {
      ...codeProj.storyboard,
      productionTrack: "code_motion",
      shots: [
        {
          id: "c01",
          title: "Kinetic Open",
          durationInFrames: 90,
          kind: "custom",
          customFile: "shots/c01.tsx",
          transition: "cut",
          props: {},
        },
      ],
    });

    const verifier = new QcVerifier(ws);
    const diffReport = verifier.verifyProject(diffProj.id, { videoPath: letterboxVideo });
    const codeReport = verifier.verifyProject(codeProj.id, { videoPath: letterboxVideo });

    const diffOpening = diffReport.checks.find((c) => c.id === "opening_hook_activity");
    const codeOpening = codeReport.checks.find((c) => c.id === "opening_hook_activity");
    expect(diffOpening?.expected).toContain("<2.6s still run");
    expect(codeOpening?.expected).toContain("<1.5s still run");

    const diffJitter = diffReport.checks.find((c) => c.id === "temporal_jitter");
    const codeJitter = codeReport.checks.find((c) => c.id === "temporal_jitter");
    expect(diffJitter?.expected).toContain("≤ 8 unexpected intra-shot spikes");
    expect(codeJitter?.expected).toContain("fewer than 2 unexpected intra-shot spikes");
  });
});

describe("video-diffusion upgrades: VisualBibleLock clip, bind_clip/verify_clip, I2V runtime observation & staging directives", () => {
  it("clips >300-char VisualBibleLock descriptions safely without Zod crash and handles surrogate pairs", () => {
    const dir = makeTempDir("af-ref-clip-");
    const ws = new VideoWorkspace(path.join(dir, "data"));
    const proj = ws.createProject({
      id: "ref-clip-proj",
      name: "Ref Clip Test",
      fps: 30,
      projectDir: path.join(dir, "proj"),
    });
    const pngPath = path.join(dir, "char.png");
    makeSolidPng(pngPath, "0x3a5a7a");
    const imported = importReference(ws, proj.id, {
      sourcePath: pngPath,
      scope: "project",
      role: "identity_truth",
      notes: "Lead",
    });

    const longDesc = `${"雨夜旧巷日漫透明水彩少女与黑伞细节描述".repeat(18)}🌧️结尾`;
    expect(longDesc.length).toBeGreaterThan(300);
    ws.updateStoryboard(proj.id, {
      ...ws.loadProject(proj.id).storyboard,
      visualBibleLock: {
        locked: true,
        allowUnanchoredT2v: false,
        identityTruthRefId: imported.id,
        characterDescription: longDesc,
        worldStyleNotes: "透明水彩日漫电影风格",
        colorPaletteHex: ["#141B2D", "#58A6FF"],
        lockedAt: new Date().toISOString(),
      },
    });

    const prepared = prepareReferenceGeneration(
      ws,
      proj.id,
      ws.loadProject(proj.id),
      {
        prompt: "Anime girl standing under neon streetlamp in rain",
        scope: "shot",
        shotId: "s01",
      },
      repoRoot,
    );
    const charEntry = prepared.referenceImages.find((r) => r.referenceId === imported.id);
    expect(charEntry).toBeDefined();
    expect(charEntry?.notes?.length ?? 0).toBeLessThanOrEqual(280);
    expect(charEntry?.notes?.length ?? 0).toBeGreaterThan(200);
  });

  it("preserves beat-locked duration & empty props.title, resets out-of-bounds trimStartSec, resolves bind_clip by jobId, supports 6f micro-cuts, and enforces final strictResolution in verify_clip", async () => {
    const dir = makeTempDir("af-diff-bind-");
    const dataRoot = path.join(dir, "data");
    const projectDir = path.join(dir, "proj");
    const ws = new VideoWorkspace(dataRoot);
    const proj = ws.createProject({
      id: "diff-bind-proj",
      name: "Diffusion Bind Test",
      fps: 30,
      projectDir,
    });
    ws.updateStoryboard(proj.id, {
      ...proj.storyboard,
      productionTrack: "diffusion_cinema",
      shots: [
        {
          id: "s01",
          title: "Beat Locked Shot",
          durationInFrames: 180,
          kind: "template",
          componentId: "video_clip",
          transition: "cut",
          props: {
            title: "",
            trimStartSec: 4.5,
          },
        },
      ],
    });

    const diffDir = path.join(projectDir, "diffusion");
    fs.mkdirSync(diffDir, { recursive: true });
    const clip480p = path.join(diffDir, "clip_480p.mp4");
    makeTestVideo(clip480p, { width: 854, height: 480, durationSec: 2, fps: 30 });
    const now = new Date().toISOString();

    const ledger = new DiffusionJobLedger(diffDir);
    const record = ledger.upsert({
      jobId: "djob_final_downgraded",
      providerId: "mock-video",
      mode: "i2v",
      stage: "final",
      shotId: "s01",
      resolution: "1080p",
      durationSec: 2,
      promptHash: "a".repeat(64),
      refHashes: {},
      cacheKey: "cache-test-001",
      outputPath: clip480p,
      outputSha256: sha256File(clip480p).sha256,
      status: "completed",
      createdAt: now,
      updatedAt: now,
    });

    const media = createMediaMcpServer({ dataRoot, repoRoot });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([media.server.connect(st), client.connect(ct)]);

    try {
      const strictVerify = parseToolJson(
        await client.callTool({
          name: "media_produce",
          arguments: {
            action: "verify_clip",
            projectId: proj.id,
            jobId: record.jobId,
            skipStrip: true,
            returnImage: false,
          },
        }),
      );
      expect(strictVerify.resolutionDowngraded).toBe(true);
      expect(strictVerify.passed).toBe(false);
      expect(JSON.stringify(strictVerify.blockingIssues)).toContain("1080p");

      const relaxedVerify = parseToolJson(
        await client.callTool({
          name: "media_produce",
          arguments: {
            action: "verify_clip",
            projectId: proj.id,
            jobId: record.jobId,
            strictResolution: false,
            skipStrip: true,
            returnImage: false,
          },
        }),
      );
      expect(relaxedVerify.resolutionDowngraded).toBe(true);
      expect(relaxedVerify.passed).toBe(true);

      await client.callTool({
        name: "media_produce",
        arguments: {
          action: "bind_clip",
          projectId: proj.id,
          shotId: "s01",
          jobId: record.jobId,
        },
      });
      const boundShot = ws.loadProject(proj.id).storyboard.shots.find((s) => s.id === "s01")!;
      expect(boundShot.durationInFrames).toBe(180);
      expect(boundShot.props.title).toBe("");
      expect(boundShot.props.trimStartSec).toBe(0);

      await client.callTool({
        name: "media_produce",
        arguments: {
          action: "bind_clip",
          projectId: proj.id,
          shotId: "s_micro",
          clipPath: clip480p,
          durationInFrames: 6,
          allowUnverified: true,
        },
      });
      expect(
        ws.loadProject(proj.id).storyboard.shots.find((s) => s.id === "s_micro")?.durationInFrames,
      ).toBe(6);
    } finally {
      await client.close();
      await media.server.close();
    }
  });

  it("persists observedServerIgnoredFirstFrame across normal writebacks and surfaces effectiveI2vAnchor=false in provider_capabilities", async () => {
    const dir = makeTempDir("af-i2v-obs-");
    const dataRoot = path.join(dir, "data");
    const defaultsPath = resolveDiffusionDefaultsPath(dataRoot);

    recordVideoDiffusionLastUsed({
      filePath: defaultsPath,
      providerId: "kling-cli",
      stage: "final",
      jobId: "job-1",
      submittedAtMs: 1000,
      patch: { resolution: "1080p", durationSec: 5 },
    });
    recordObservedServerIgnoredFirstFrame(defaultsPath, "kling-cli", true);

    recordVideoDiffusionLastUsed({
      filePath: defaultsPath,
      providerId: "kling-cli",
      stage: "final",
      jobId: "job-2",
      submittedAtMs: 2000,
      patch: { resolution: "1080p", durationSec: 6 },
    });

    const stored = readDiffusionDefaults(dataRoot, defaultsPath);
    expect(stored.videoProviders["kling-cli"]?.observedServerIgnoredFirstFrame).toBe(true);
    expect(stored.videoProviders["kling-cli"]?.observedServerIgnoredFirstFrameAt).toBeTruthy();
    expect(stored.videoProviders["kling-cli"]?.params.durationSec).toBe(6);

    const media = createMediaMcpServer({ dataRoot, repoRoot });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([media.server.connect(st), client.connect(ct)]);
    try {
      const caps = parseToolJson(
        await client.callTool({
          name: "media_produce",
          arguments: {
            action: "provider_capabilities",
            providerId: "kling-cli",
          },
        }),
      );
      expect(caps.providerId).toBe("kling-cli");
      expect(caps.observedServerIgnoredFirstFrame).toBe(true);
      expect(caps.effectiveI2vAnchor).toBe(false);
      expect(String(caps.i2vAnchorAdvisory)).toContain(
        "Skip generating per-shot first-frame plates",
      );
    } finally {
      await client.close();
      await media.server.close();
    }
  });

  it("formats diffusion staging directives and wires them into promptBridge ONLY for non-code_motion tracks", () => {
    expect(formatDiffusionStagingDirectives(undefined)).toEqual([]);
    const directives = formatDiffusionStagingDirectives({
      occlusionEntry: "dark hallway doorway",
      occlusionExit: "black gel pen barrel",
      foregroundAnchorProp: "black gel pen on desk edge",
      minimalMotionActing: true,
      lensGrammar: "ultra_wide_fisheye",
    });
    expect(directives.length).toBe(5);
    expect(directives.join(" ")).toContain("occluded behind dark hallway doorway");
    expect(directives.join(" ")).toContain("occlusion-wipe cut");
    expect(directives.join(" ")).toContain("Anchor lower foreground");
    expect(directives.join(" ")).toContain("Restrained minimal-motion acting");
    expect(directives.join(" ")).toContain("Ultra-wide fisheye");

    const baseShot = {
      id: "s01",
      title: "Classroom Orbit",
      durationInFrames: 90,
      kind: "custom" as const,
      customFile: "shots/s01.tsx",
      transition: "occlusion_wipe" as const,
      props: {},
      notes: "Orbit around two students at the desk",
      diffusionStaging: {
        foregroundAnchorProp: "static black gel pen",
        minimalMotionActing: true,
        lensGrammar: "macro_detail" as const,
      },
    };

    const diffSpec = storyboardToVideoPromptSpec(
      StoryboardSchema.parse({
        category: "cinematic_short",
        title: "Diffusion Short",
        productionTrack: "diffusion_cinema",
        fps: 30,
        shots: [baseShot],
      }),
    ).spec;
    expect(diffSpec.shots[0]?.action).toContain("Diffusion staging:");
    expect(diffSpec.shots[0]?.action).toContain("static black gel pen");

    const codeSpec = storyboardToVideoPromptSpec(
      StoryboardSchema.parse({
        category: "cinematic_short",
        title: "Code Short",
        productionTrack: "code_motion",
        fps: 30,
        shots: [baseShot],
      }),
    ).spec;
    expect(codeSpec.shots[0]?.action).not.toContain("Diffusion staging:");
  });
});

describe("Gateway active-job eviction guard, role timeouts, shard advisory, and separated skills", () => {
  it("defers gateway child idle eviction while a persisted worker-job with a live PID is running", async () => {
    const dir = makeTempDir("af-gw-evict-");
    const dataRoot = path.join(dir, "data");
    const workerJobsDir = path.join(dataRoot, "worker-jobs");
    fs.mkdirSync(workerJobsDir, { recursive: true });
    const activeJobFile = path.join(workerJobsDir, "wjob_live.json");
    fs.writeFileSync(
      activeJobFile,
      JSON.stringify({ jobId: "wjob_live", status: "running", pid: process.pid }),
      "utf8",
    );

    let closeCount = 0;
    const gateway = createGatewayMcpServer({
      repoRoot,
      dataRoot,
      idleTtlMs: 60,
      spawnDomainChild: async () => {
        const mockChild = new McpServer({ name: "mock-video", version: "1.0.0" });
        mockChild.registerTool("ping", { description: "ping" }, async () => ({
          content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
        }));
        const childClient = new Client({ name: "gw-to-child", version: "1.0.0" });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await Promise.all([mockChild.connect(st), childClient.connect(ct)]);
        return {
          client: childClient,
          async close() {
            closeCount++;
            await childClient.close();
            await mockChild.close();
          },
        };
      },
    });

    const hostClient = new Client({ name: "host", version: "1.0.0" });
    const [hct, hst] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.server.connect(hst), hostClient.connect(hct)]);

    try {
      const res = parseToolJson(
        await hostClient.callTool({
          name: "domain_call",
          arguments: { domain: "video", tool: "ping", argsJson: JSON.stringify({ echo: 1 }) },
        }),
      );
      expect(res.ok).toBe(true);

      await new Promise((r) => setTimeout(r, 150));
      expect(closeCount).toBe(0);

      fs.writeFileSync(
        activeJobFile,
        JSON.stringify({ jobId: "wjob_live", status: "completed", pid: process.pid }),
        "utf8",
      );
      await new Promise((r) => setTimeout(r, 160));
      expect(closeCount).toBe(1);
    } finally {
      await hostClient.close();
      await gateway.evictDomain("video");
      await gateway.server.close();
    }
  });

  it("defaults single-instance platform roles to 420s timeout, enforces shard advisory constant=4, and keeps subdomain profiles & skills separated", () => {
    const dir = makeTempDir("af-slots-");
    const cfgPath = path.join(dir, "agentforge.plugins.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        executors: {
          "codex-cli": {
            id: "codex-cli",
            kind: "cli",
            enabled: true,
            command: "codex",
            capabilities: ["code", "multimodal"],
          },
        },
        roles: {
          director: { executorId: "codex-cli" },
          visual_reviewer: { executorId: "codex-cli" },
        },
      }),
      "utf8",
    );
    const directorSlot = loadPlatformRoleSlotConfig({
      repoRoot,
      configPath: cfgPath,
      role: "director",
    });
    const reviewerSlot = loadPlatformRoleSlotConfig({
      repoRoot,
      configPath: cfgPath,
      role: "visual_reviewer",
    });
    expect(directorSlot.timeoutSec).toBe(420);
    expect(reviewerSlot.timeoutSec).toBe(420);
    expect(RECOMMENDED_MAX_SHOTS_PER_CODER_SHARD).toBe(4);

    const ideationText =
      mediaDirectorProfile.buildModeRules?.({
        mode: "ideation",
        domain: "video",
        brief: "test",
      }) ?? "";
    expect(ideationText).toContain("code_motion");
    expect(ideationText).toContain("diffusion_cinema");
    expect(ideationText).toContain("occlusion_wipe");
    expect(ideationText).toContain("diffusionStaging");

    const reviewText = (mediaReviewProfile.evidencePromptHints ?? []).join("\n");
    expect(reviewText).toContain("code_motion");
    expect(reviewText).toContain("diffusion_cinema");

    const diffSkill = fs.readFileSync(
      path.join(repoRoot, "domains/video/skills/domain/diffusion-video-pipeline/SKILL.md"),
      "utf8",
    );
    const storySkill = fs.readFileSync(
      path.join(repoRoot, "domains/video/skills/domain/video-story-architecture/SKILL.md"),
      "utf8",
    );
    const codeSkill = fs.readFileSync(
      path.join(repoRoot, "domains/video/skills/domain/custom-shot-authoring/SKILL.md"),
      "utf8",
    );
    expect(diffSkill).toContain("effectiveI2vAnchor");
    expect(diffSkill).toContain("foregroundAnchorProp");
    expect(storySkill).toContain("0.2s");
    expect(storySkill).toMatch(/occlusion[-_]wipe/);
    expect(codeSkill).toContain("bilingual_anime");
    expect(codeSkill).toContain("sideAnnotation");
    expect(codeSkill).toContain("endingMaskOverlay");
  });

  it("supports async preview_sheet render jobs and async visual_review worker jobs via MCP handlers", async () => {
    const dir = makeTempDir("af-async-jobs-");
    const dataRoot = path.join(dir, "data");
    const projectDir = path.join(dir, "proj");
    const media = createMediaMcpServer({ dataRoot, repoRoot });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([media.server.connect(st), client.connect(ct)]);

    try {
      await client.callTool({
        name: "project_manage",
        arguments: {
          action: "create",
          projectId: "async-job-proj",
          name: "Async Job Test",
          fps: 30,
          projectDir,
        },
      });

      const sheetQueued = parseToolJson(
        await client.callTool({
          name: "render_media",
          arguments: {
            action: "preview_sheet",
            projectId: "async-job-proj",
            async: true,
          },
        }),
      );
      expect(sheetQueued.async).toBe(true);
      const sheetJob = sheetQueued.job as { jobId: string; kind: string };
      expect(sheetJob.kind).toBe("preview_sheet");
      expect(sheetJob.jobId).toBeTruthy();

      const sheetStatus = parseToolJson(
        await client.callTool({
          name: "render_media",
          arguments: { action: "status", jobId: sheetJob.jobId },
        }),
      );
      expect((sheetStatus.job as { kind?: string } | undefined)?.kind ?? sheetStatus.kind).toBe(
        "preview_sheet",
      );
      await client.callTool({
        name: "render_media",
        arguments: { action: "cancel", jobId: sheetJob.jobId },
      });

      const reviewQueued = parseToolJson(
        await client.callTool({
          name: "qc_and_report",
          arguments: {
            action: "visual_review",
            projectId: "async-job-proj",
            async: true,
          },
        }),
      );
      expect(reviewQueued.async).toBe(true);
      const reviewJob = reviewQueued.job as { jobId: string; role: string };
      expect(reviewJob.role).toBe("visual_reviewer");
      expect(reviewJob.jobId).toBeTruthy();

      const reviewStatus = parseToolJson(
        await client.callTool({
          name: "worker_and_handoff",
          arguments: { action: "worker_status", jobId: reviewJob.jobId },
        }),
      );
      expect((reviewStatus.job as { role?: string } | undefined)?.role ?? reviewStatus.role).toBe(
        "visual_reviewer",
      );
      await client.callTool({
        name: "worker_and_handoff",
        arguments: { action: "worker_cancel", jobId: reviewJob.jobId },
      });
    } finally {
      await client.close();
      await media.server.close();
    }
  });
});
