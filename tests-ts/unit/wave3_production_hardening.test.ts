import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import "../../domains/video/src/drivers/index.js";
import { extractParallaxLayers } from "../../domains/image/src/imageEdit.js";
import { ImageWorkspace } from "../../domains/image/src/imageWorkspace.js";
import { matteCutoutToolDriver } from "../../domains/video/src/drivers/matteCutoutDriver.js";
import {
  classifyCodexImageFailure,
  codexArtifact,
} from "../../domains/video/src/image/codexImage.js";
import {
  collectRoleHealthWarnings,
  compactProjectEnvelope,
} from "../../domains/video/src/mcp/handlers/context.js";
import { createMediaHandlers } from "../../domains/video/src/mcp/server.js";
import { verifyClipFile } from "../../domains/video/src/shared/clipVerify.js";
import { StoryboardSchema } from "../../domains/video/src/shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../domains/video/src/shared/directorAdvisories.js";
import { upscaleImageAsset } from "../../domains/video/src/shared/mediaEdit.js";
import { buildDefaultPluginRegistry } from "../../domains/video/src/shared/pluginRegistry.js";
import { VideoWorkspace, withProjectDirLock } from "../../domains/video/src/shared/workspace.js";
import {
  writeCustomShotsBatch,
  writeSharedShotModule,
} from "../../domains/video/src/video-code/customShotSandbox.js";
import {
  filterSpikesOutsideCutWindows,
  QcVerifier,
} from "../../domains/video/src/video-code/qc.js";
import { resolveEffectiveDiffusionParams } from "../../domains/video/src/video-diffusion/diffusionDefaults.js";
import { applyVisualBibleToDiffusionPrompt } from "../../domains/video/src/video-diffusion/diffusionService.js";
import { buildHttpVideoRequestPayload } from "../../domains/video/src/video-diffusion/httpVideoProvider.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  DiffusionDefaultsStore,
  resolveDiffusionDefaultsPath,
} from "../../platform/config/diffusionDefaultsStore.js";
import {
  defaultPlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import { PlatformVisualEvidenceBundleSchema } from "../../platform/contracts/index.js";
import { runFfmpegSync } from "../../platform/drivers/ffmpegDriver.js";
import { dispatchPlatformVisualReview } from "../../platform/orchestration/index.js";
import { defaultToolDriverRegistry } from "../../platform/plugins/toolDriver.js";
import { pluginRegistryToUnifiedResources } from "../../platform/resources/migration.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix = "af-wave3-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeSyntheticImagePng(destPath: string, width = 320, height = 180): string {
  // Draw a distinct centered colored square over a neutral backdrop so saliency cutout has a clear foreground
  runFfmpegSync([
    "-hide_banner",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=#1e2b3c:s=${width}x${height}:d=0.1`,
    "-vf",
    `drawbox=x=${Math.round(width * 0.3)}:y=${Math.round(height * 0.2)}:w=${Math.round(width * 0.4)}:h=${Math.round(height * 0.6)}:color=#e69d45:t=fill`,
    "-frames:v",
    "1",
    destPath,
  ]);
  return destPath;
}

function makeSyntheticVideoMp4(
  destPath: string,
  width = 1280,
  height = 720,
  durationSec = 1,
): string {
  runFfmpegSync([
    "-hide_banner",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc=duration=${durationSec}:size=${width}x${height}:rate=24`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    destPath,
  ]);
  return destPath;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe("Wave 3 — Real-production hardening across all 13 verified gaps", () => {
  it("#1 accepts tsxCode/code aliases, rejects empty custom shot source, and video CLI exits non-zero on ok:false", async () => {
    const dataRoot = makeTmpDir("af-w3-shot-data-");
    const projectDir = makeTmpDir("af-w3-shot-proj-");
    const media = createMediaHandlers({ repoRoot: REPO_ROOT, dataRoot });
    const { handlers } = media;
    try {
      const created = (await handlers.media_project!({
        action: "create",
        projectDir,
        name: "Shot Code Contract",
      })) as { data: { project: { id: string } } };
      const projectId = created.data.project.id;

      // Register a custom shot first
      await handlers.storyboard_manage!({
        action: "upsert_shot",
        projectId,
        shot: {
          id: "s01",
          title: "Custom Shot 1",
          kind: "custom",
          customFile: "shots/s01.tsx",
          durationInFrames: 48,
          props: {},
        },
      });

      // Empty source must fail both in writeSharedShotModule and writeCustomShotsBatch
      const ws = new VideoWorkspace(dataRoot);
      expect((await writeSharedShotModule(ws, projectId, "helpers", "   \n  ")).ok).toBe(false);
      expect(
        (await writeCustomShotsBatch(ws, projectId, [{ shotId: "s01", tsxCode: "" }])).ok,
      ).toBe(false);

      // Unified tsxCode alias on shot_code(write_shared) and shot_code(write_shot)
      const sharedRes = (await handlers.shot_code!({
        action: "write_shared",
        projectId,
        moduleName: "palette",
        tsxCode: `export const GOLD = "#E69D45";\n`,
      })) as { data: { ok: boolean } };
      expect(sharedRes.data.ok).toBe(true);

      const shotRes = (await handlers.shot_code!({
        action: "write_shot",
        projectId,
        shotId: "s01",
        tsxCode: [
          'import React from "react";',
          'import { AbsoluteFill } from "remotion";',
          'import type { CustomShotProps } from "videocreator/primitives";',
          'import { GOLD } from "./_shared/palette";',
          "export const CustomShot: React.FC<CustomShotProps> = () => (",
          "  <AbsoluteFill style={{ backgroundColor: GOLD }} />",
          ");",
        ].join("\n"),
      })) as { data: { ok: boolean } };
      expect(shotRes.data.ok).toBe(true);

      // CLI must exit with non-zero exit code when a handler returns { ok: false }
      const badArgsFile = path.join(makeTmpDir("af-w3-cli-"), "bad_shot.json");
      fs.writeFileSync(
        badArgsFile,
        JSON.stringify({
          action: "write_shot",
          projectId,
          shotId: "s01",
          tsxCode: "   ",
        }),
        "utf8",
      );
      const tsxBin = path.join(
        REPO_ROOT,
        "node_modules",
        ".bin",
        process.platform === "win32" ? "tsx.cmd" : "tsx",
      );
      const cli = spawnSync(
        tsxBin,
        [
          path.join(REPO_ROOT, "domains/video/src/cli.ts"),
          "shot_code",
          "--file",
          badArgsFile,
          "--data-root",
          dataRoot,
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          shell: process.platform === "win32",
          timeout: 30_000,
        },
      );
      expect(cli.status).toBe(1);
      const parsedCli = JSON.parse(cli.stdout) as { ok: boolean };
      expect(parsedCli.ok).toBe(false);
    } finally {
      media.close();
    }
  });

  it("#2 enforces re-entrant cross-process lock, classifies codex-image failures, and avoids pre-existing artifact races", () => {
    const lockDir = makeTmpDir("af-w3-lock-");
    // Re-entrant lock must not deadlock and cleans up .state.lock
    const nestedVal = withProjectDirLock(lockDir, () =>
      withProjectDirLock(lockDir, () => "nested-ok"),
    );
    expect(nestedVal).toBe("nested-ok");
    expect(fs.existsSync(path.join(lockDir, ".state.lock"))).toBe(false);

    // Stale lock with dead PID is cleanly reaped
    const staleLock = path.join(lockDir, ".state.lock");
    fs.writeFileSync(staleLock, JSON.stringify({ pid: 999999999, acquiredAtMs: 1 }), "utf8");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(staleLock, past, past);
    expect(withProjectDirLock(lockDir, () => "reaped")).toBe("reaped");

    // saveProject contentHash must NOT drift due to transient .state.lock file
    const hashDataRoot = makeTmpDir("af-w3-hash-data-");
    const hashProjDir = makeTmpDir("af-w3-hash-proj-");
    const hashWs = new VideoWorkspace(hashDataRoot);
    const createdHashProj = hashWs.createProject({ name: "Hash Stable", projectDir: hashProjDir });
    expect(createdHashProj.contentHash).toBe(hashWs.computeLiveContentHash(createdHashProj.id));

    // Codex error classification
    expect(classifyCodexImageFailure("HTTP 429 Too Many Requests")).toEqual({
      code: "rate_limited",
      retryable: true,
    });
    expect(classifyCodexImageFailure("connection reset ECONNRESET")).toEqual({
      code: "network",
      retryable: true,
    });
    expect(classifyCodexImageFailure("anything", true)).toEqual({
      code: "timeout",
      retryable: true,
    });
    expect(classifyCodexImageFailure("401 Unauthorized")).toEqual({
      code: "auth",
      retryable: false,
    });

    // codexArtifact skips pre-existing images from concurrent workers
    const genDir = makeTmpDir("af-w3-codex-art-");
    const preFile = path.resolve(path.join(genDir, "other-worker.png"));
    fs.writeFileSync(preFile, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const preSet = new Set([preFile]);
    const started = Date.now();
    const freshFile = path.resolve(path.join(genDir, "my-worker.png"));
    fs.writeFileSync(freshFile, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(codexArtifact(genDir, started, preSet)).toBe(freshFile);
  });

  it("#3 defaults final diffusion resolution to 1080p, blocks silent 1080p->720p writeback downgrade, and flags upscaled 720p sources in QC", async () => {
    const muse = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!;
    expect(muse).toBeDefined();

    // Non-draftToFinal final stage must default to 1080p (not 720p)
    const resolved = resolveEffectiveDiffusionParams({
      provider: {
        ...muse,
        enabled: true,
        supportedResolutions: ["720p", "1080p"],
        defaultDraftResolution: "720p",
        defaultFinalResolution: "1080p",
      },
      defaults: {
        schemaVersion: 1,
        revision: 1,
        updatedAt: new Date().toISOString(),
        imageProviders: {},
        videoProviders: {},
      },
      explicit: { stage: "final" },
      isDraftToFinal: false,
    });
    expect(resolved.stage).toBe("final");
    expect(resolved.effective.resolution).toBe("1080p");

    // HTTP video payload defaults draftOnly:false to defaultFinalResolution ('1080p')
    const httpPayload = buildHttpVideoRequestPayload(
      { ...muse, enabled: true, defaultFinalResolution: "1080p" },
      {
        prompt: "Lantern over waves",
        mode: "t2v",
        draftOnly: false,
        outputPath: path.join(makeTmpDir("af-w3-http-"), "out.mp4"),
      },
      "muse-video2",
    );
    expect(httpPayload.resolution).toBe("1080p");

    // DiffusionDefaultsStore blocks silent 1080p -> 720p downgrade unless allowDowngradeDefault=true
    const storeDir = makeTmpDir("af-w3-diffdef-");
    const store = new DiffusionDefaultsStore(resolveDiffusionDefaultsPath(storeDir));
    const first = store.recordVideoLastUsed({
      jobId: "j1",
      providerId: "muse-video2",
      stage: "final",
      submittedAtMs: Date.now(),
      patch: { resolution: "1080p", model: "video-2.0" },
    });
    expect(first.updatedFields).toContain("finalResolution");

    const blocked = store.recordVideoLastUsed({
      jobId: "j2",
      providerId: "muse-video2",
      stage: "final",
      submittedAtMs: Date.now() + 1000,
      patch: { resolution: "720p" },
    });
    expect(blocked.skippedFields).toContain("finalResolution:no_downgrade");
    expect(store.read().videoProviders["muse-video2"]?.finalResolution).toBe("1080p");

    const allowed = store.recordVideoLastUsed({
      jobId: "j3",
      providerId: "muse-video2",
      stage: "final",
      submittedAtMs: Date.now() + 2000,
      patch: { resolution: "720p" },
      allowDowngradeDefault: true,
    });
    expect(allowed.updatedFields).toContain("finalResolution");
    expect(store.read().videoProviders["muse-video2"]?.finalResolution).toBe("720p");

    // QC source_resolution_fidelity detects 720p source bound to a 1080p storyboard
    const dataRoot = makeTmpDir("af-w3-qc-data-");
    const projectDir = makeTmpDir("af-w3-qc-proj-");
    const ws = new VideoWorkspace(dataRoot);
    const created = ws.createProject({ name: "Res Check", projectDir, fps: 24 });
    const tmp720 = path.join(makeTmpDir("af-w3-vid-"), "clip720.mp4");
    makeSyntheticVideoMp4(tmp720, 1280, 720, 1);
    const regVid = ws.registerAssetFromFile(created.id, tmp720, { id: "clip_720", kind: "video" });
    ws.updateStoryboard(created.id, {
      ...regVid.project.storyboard,
      shots: [
        {
          id: "s01",
          title: "720p Clip in 1080p Project",
          kind: "template",
          componentId: "video_clip",
          durationInFrames: 24,
          transition: "cut",
          props: { videoAssetId: "clip_720" },
        },
      ],
    });
    // Render a dummy 1080p output file in renders/final.mp4 to feed verify_qc
    const rendersDir = path.join(projectDir, "renders");
    fs.mkdirSync(rendersDir, { recursive: true });
    const final1080 = path.join(rendersDir, "final.mp4");
    makeSyntheticVideoMp4(final1080, 1920, 1080, 1);
    const verifier = new QcVerifier(ws);
    const report = await verifier.verifyProject(created.id, {
      videoPath: final1080,
      strictDelivery: true,
    });
    const resCheck = report.checks.find((c) => c.id === "source_resolution_fidelity");
    expect(resCheck).toBeDefined();
    expect(resCheck?.passed).toBe(false);
    expect(resCheck?.severity).toBe("blocking");
    expect(resCheck?.actual).toContain("clip_720");
  });

  it("#4 enforces 6-axis aestheticScorecard floor in visualReview and reports roleHealthWarnings for missing binaries", async () => {
    const tmp = makeTmpDir("af-w3-vrev-");
    const cfgPath = path.join(tmp, "agentforge.resources.json");
    const defaults = buildDefaultPluginRegistry(REPO_ROOT);
    const customCfg = structuredClone(defaults);
    if (customCfg.executors?.["agy-cli"]) {
      customCfg.executors["agy-cli"].binary = "definitely-missing-agy-binary-xyz";
    }
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(pluginRegistryToUnifiedResources(customCfg), null, 2),
      "utf8",
    );

    const warnings = collectRoleHealthWarnings(customCfg);
    expect(warnings.some((w) => w.includes("visualReviewer") && w.includes("agy-cli"))).toBe(true);

    // Visual reviewer auto-downgrades verdict from approve -> revise when any aestheticScorecard axis < 6
    const imgPath = makeSyntheticImagePng(path.join(tmp, "sheet.png"), 320, 180);
    const evidence = PlatformVisualEvidenceBundleSchema.parse({
      domain: "video",
      projectId: "proj-vrev",
      evidenceImages: [{ path: imgPath, kind: "contact_sheet" }],
      qcPassed: true,
    });
    const result = await dispatchPlatformVisualReview({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      configPath: cfgPath,
      evidence,
      executorOverride: {
        id: "mock-mm-reviewer",
        kind: "codex_cli",
        supportsMultimodal: true,
        async execute() {
          return {
            ok: true,
            output: {
              verdict: "approve",
              summary: "Good overall but typography collides on beat drop.",
              aestheticScorecard: {
                openingHook: 8.5,
                compositionDepth: 8.0,
                identityCohesion: 8.0,
                motionBeatEnergy: 8.5,
                typographyIntegration: 4.5,
                lightingFinish: 8.0,
                narrativeArc: 8.0,
              },
              issues: [],
              affectedTargetIds: ["s06"],
            },
          };
        },
      },
    });
    expect(result.mode).toBe("executed");
    expect(result.report?.aestheticScorecard?.typographyIntegration).toBe(4.5);
    expect(result.report?.verdict).toBe("revise");
  });

  it("#5 masks beat-aligned impact spikes inside drop shots in filterSpikesOutsideCutWindows", () => {
    const sb = StoryboardSchema.parse({
      title: "Drop Mask Test",
      category: "music_video",
      width: 1920,
      height: 1080,
      fps: 24,
      theme: "obsidian-editorial",
      beatBpm: 120,
      beatFrames: [0, 12, 24, 36, 48, 60, 72],
      shots: [
        {
          id: "s01",
          title: "Calm Intro",
          kind: "template",
          componentId: "title_card",
          durationInFrames: 36,
          beatIntent: "intro",
          props: { headline: "Intro" },
        },
        {
          id: "s02",
          title: "High Energy Drop",
          kind: "template",
          componentId: "title_card",
          durationInFrames: 48,
          beatIntent: "drop",
          impactProfile: { energy: 5 },
          props: { headline: "Drop" },
        },
      ],
    });
    // Beat at frame 48 = 2.0s (inside drop shot s02 [1.5s..3.5s]), random glitch at frame 18 = 0.75s (inside calm intro)
    const res = filterSpikesOutsideCutWindows([0.75, 2.0], sb, 24);
    expect(res.maskedBeatImpacts).toEqual([2.0]);
    expect(res.unexpected).toEqual([0.75]);
  });

  it("#6, #7, #8, #9, #13 cover compact envelopes, transition overlap compensation, asset basename disambiguation, VisualBibleLock diffusion injection, and global lyrics auto-binding", async () => {
    const dataRoot = makeTmpDir("af-w3-misc-data-");
    const projectDir = makeTmpDir("af-w3-misc-proj-");
    const media = createMediaHandlers({ repoRoot: REPO_ROOT, dataRoot });
    const { handlers } = media;
    try {
      const created = (await handlers.media_project!({
        action: "create",
        projectDir,
        name: "Misc Hardening",
      })) as { data: { project: { id: string } } };
      const projectId = created.data.project.id;

      // #6 compactProjectEnvelope strips multi-KB audioEnergyEnvelope while preserving count
      const ws = new VideoWorkspace(dataRoot);
      const proj = ws.loadProject(projectId);
      const withEnv = {
        ...proj,
        storyboard: {
          ...proj.storyboard,
          audioEnergyEnvelope: {
            fps: 24,
            rms: Array.from({ length: 120 }, () => 0.5),
            kick: Array.from({ length: 120 }, () => 0.4),
            vocal: Array.from({ length: 120 }, () => 0.3),
            hihat: Array.from({ length: 120 }, () => 0.2),
          },
        },
      };
      const compacted = compactProjectEnvelope(withEnv, false);
      expect(compacted.storyboard.audioEnergyEnvelope).toBeUndefined();
      expect(compacted.audioEnergyEnvelopeFrames).toBe(120);

      // #7 director advisory detects transition overlap shifting beat cuts + replace compensates overlaps
      const overlapSb = StoryboardSchema.parse({
        title: "Overlap Test",
        width: 1920,
        height: 1080,
        fps: 24,
        theme: "obsidian-editorial",
        category: "music_video",
        timingMode: "music_beats",
        beatBpm: 120,
        beatFrames: [0, 12, 24, 36, 48, 60, 72, 84, 96],
        shots: [
          {
            id: "s01",
            title: "Shot 1",
            kind: "template",
            componentId: "title_card",
            durationInFrames: 48,
            props: { headline: "One" },
          },
          {
            id: "s02",
            title: "Shot 2",
            kind: "template",
            componentId: "title_card",
            durationInFrames: 48,
            transition: "fade",
            transitionDurationInFrames: 6,
            props: { headline: "Two" },
          },
        ],
      });
      const advisories = analyzeStoryboardDirection(overlapSb);
      expect(advisories.some((a) => a.code === "transition_overlap_shifts_beat_cuts")).toBe(true);

      const replaced = (await handlers.storyboard_manage!({
        action: "replace",
        projectId,
        storyboard: overlapSb,
        compensateTransitionOverlaps: true,
      })) as {
        data: {
          compensatedOverlapFrames?: number;
          storyboard: { shots: Array<{ durationInFrames: number }> };
        };
      };
      expect(replaced.data.compensatedOverlapFrames).toBe(6);
      expect(replaced.data.storyboard.shots[0]!.durationInFrames).toBe(54);
      // After compensation, cuts align back on beatFrames so the shift advisory clears
      const postCompAdvisories = analyzeStoryboardDirection(ws.loadProject(projectId).storyboard);
      expect(postCompAdvisories.some((a) => a.code === "transition_overlap_shifts_beat_cuts")).toBe(
        false,
      );

      // #8 registerAssetFromFile auto-disambiguates colliding source.png basenames & import probes width/height
      const dirA = makeTmpDir("af-w3-imgA-");
      const dirB = makeTmpDir("af-w3-imgB-");
      const fileA = makeSyntheticImagePng(path.join(dirA, "source.png"), 160, 90);
      const fileB = makeSyntheticImagePng(path.join(dirB, "source.png"), 200, 100);
      const impA = (await handlers.asset_manage!({
        action: "import",
        projectId,
        sourcePath: fileA,
        assetId: "plate_a",
        kind: "image",
      })) as { data: { asset: { relativePath: string; width?: number; height?: number } } };
      const regB = ws.registerAssetFromFile(projectId, fileB, { id: "plate_b", kind: "image" });
      expect(impA.data.asset.relativePath).not.toBe(regB.asset.relativePath);
      expect(impA.data.asset.width).toBe(160);
      expect(impA.data.asset.height).toBe(90);
      expect(fs.existsSync(ws.resolveAssetAbsolutePath(projectId, "plate_a"))).toBe(true);
      expect(fs.existsSync(ws.resolveAssetAbsolutePath(projectId, "plate_b"))).toBe(true);

      // #10 reference_manage(import) reports resolutionAdequacy against 1920x1080 canvas
      const refImp = (await handlers.reference_manage!({
        action: "import",
        projectId,
        sourcePath: fileA,
        scope: "project",
        role: "style_reference",
        returnImage: false,
      })) as {
        data: { resolutionAdequacy?: { adequate: boolean; width: number; height: number } };
      };
      expect(refImp.data.resolutionAdequacy?.adequate).toBe(false);
      expect(refImp.data.resolutionAdequacy?.width).toBe(160);
      expect(refImp.data.resolutionAdequacy?.height).toBe(90);

      // #9 verifyClipFile computes firstFrameFidelityScore (0..1) when firstFrameRefPath is supplied
      const clipTmp = makeTmpDir("af-w3-clipfid-");
      const refPng = makeSyntheticImagePng(path.join(clipTmp, "ref.png"), 320, 180);
      const clipMp4 = makeSyntheticVideoMp4(path.join(clipTmp, "clip.mp4"), 320, 180, 1);
      const clipReport = await verifyClipFile({
        clipPath: clipMp4,
        firstFrameRefPath: refPng,
        skipStrip: true,
      });
      expect(clipReport.firstFrameFidelityScore).toBeGreaterThanOrEqual(0);
      expect(clipReport.firstFrameFidelityScore).toBeLessThanOrEqual(1);
      expect(clipReport.anchorAlignment[0]?.fidelityScore).toBe(clipReport.firstFrameFidelityScore);

      // #9 applyVisualBibleToDiffusionPrompt injects identity + palette + negatives without duplication
      const lock = {
        locked: true,
        allowUnanchoredT2v: false,
        characterDescription: "Young traveler in indigo coat carrying paper lantern",
        worldStyleNotes: "Multi-layered handmade paper-cut diorama with soft rim glow",
        colorPaletteHex: ["#102033", "#E69D45", "#F5E9D3"],
        antiDriftNegatives: ["plastic 3D render", "neon cyberpunk"],
      };
      const once = applyVisualBibleToDiffusionPrompt("Lantern sways over calm harbor waves", lock);
      expect(once.injected).toBe(true);
      expect(once.prompt).toContain("#102033");
      expect(once.prompt).toContain("indigo coat");
      expect(once.negativePrompt).toContain("plastic 3D render");
      const twice = applyVisualBibleToDiffusionPrompt(once.prompt, lock, once.negativePrompt);
      expect(twice.prompt.split("#102033").length - 1).toBe(1);

      // #13 import_lyrics auto-binds storyboard.lyricsAssetId and apply_lyrics re-snaps after replace
      const lrcPath = path.join(makeTmpDir("af-w3-lrc-"), "song.lrc");
      fs.writeFileSync(lrcPath, "[00:00.20]First line\n[00:02.10]Second line\n", "utf8");
      const importedLrc = (await handlers.audio_manage!({
        action: "import_lyrics",
        projectId,
        sourcePath: lrcPath,
        outputAssetId: "lyrics_main",
        applyToStoryboard: true,
      })) as { data: { asset: { id: string } } };
      expect(importedLrc.data.asset.id).toBe("lyrics_main");
      expect(ws.loadProject(projectId).storyboard.lyricsAssetId).toBe("lyrics_main");

      // Replace storyboard without lyricsAssetId, then call apply_lyrics to re-bind & sync cues
      await handlers.storyboard_manage!({
        action: "replace",
        projectId,
        storyboard: overlapSb,
      });
      expect(ws.loadProject(projectId).storyboard.lyricsAssetId).toBeUndefined();
      const applied = (await handlers.audio_manage!({
        action: "apply_lyrics",
        projectId,
        assetId: "lyrics_main",
        lyricStylePreset: "paper_ticket",
      })) as { data: { ok: boolean; lyricsAssetId: string; cuesApplied: number } };
      expect(applied.data.ok).toBe(true);
      expect(applied.data.lyricsAssetId).toBe("lyrics_main");
      expect(applied.data.cuesApplied).toBeGreaterThanOrEqual(2);
      expect(ws.loadProject(projectId).storyboard.lyricStylePreset).toBe("paper_ticket");

      // pruneUnusedAssets MUST preserve active storyboard.lyricsAssetId
      const pruned = ws.pruneUnusedAssets(projectId);
      expect(pruned.removedAssetIds).not.toContain("lyrics_main");
      expect(ws.loadProject(projectId).assets.some((a) => a.id === "lyrics_main")).toBe(true);
    } finally {
      media.close();
    }
  });

  it("#10 & #11 upscale_image works non-destructively and matte-cutout enforces Option B governance + extracts real RGBA fg/mg/bg layers", async () => {
    const dataRoot = makeTmpDir("af-w3-matte-data-");
    const projectDir = makeTmpDir("af-w3-matte-proj-");
    const ws = new VideoWorkspace(dataRoot);
    const created = ws.createProject({
      name: "Matte & Upscale",
      projectDir,
      fps: 24,
    });
    const srcImg = makeSyntheticImagePng(
      path.join(makeTmpDir("af-w3-src-"), "plate.png"),
      320,
      180,
    );
    const reg = ws.registerAssetFromFile(created.id, srcImg, { id: "plate_raw", kind: "image" });

    // #10 upscaleImageAsset via ffmpeg produces exact 1920x1080 non-destructive derived PNG
    const upscaled = await upscaleImageAsset(ws, created.id, {
      sourceAssetId: reg.asset.id,
      repoRoot: REPO_ROOT,
      width: 1920,
      height: 1080,
      engine: "ffmpeg",
      assetId: "plate_1080p",
    });
    expect(upscaled.asset.id).toBe("plate_1080p");
    expect(upscaled.asset.width).toBe(1920);
    expect(upscaled.asset.height).toBe(1080);
    expect(upscaled.derivedFromAssetId).toBe("plate_raw");

    // #11 matte-cutout is registered in ToolDriverRegistry and defaults to enabled: false in portable defaults
    expect(defaultToolDriverRegistry.has("matte-cutout")).toBe(true);
    const defaults = buildDefaultPluginRegistry(REPO_ROOT);
    const defaultMatteEntry = defaults.mediaTools.find((t) => t.id === "matte-cutout");
    expect(defaultMatteEntry?.enabled).toBe(false);

    // Standalone Image domain owns extractParallaxLayers (Video's duplicate was physically removed).
    const imgWs = new ImageWorkspace(makeTmpDir("af-w3-img-data-"), REPO_ROOT);
    const imgProjectDir = makeTmpDir("af-w3-img-proj-");
    imgWs.createProject({
      projectId: "img-matte-proj",
      title: "Matte Layer Test",
      projectDir: imgProjectDir,
    });
    const importedImg = imgWs.importImageAsset("img-matte-proj", {
      sourcePath: srcImg,
      assetId: "plate_raw",
    });

    // Option B governance: disabled state must probe status='disabled' and throw ResourceDisabledError
    defaultPlatformConfigContext.setConfiguredTools([
      { id: "matte-cutout", enabled: false, command: "python" },
    ]);
    const disabledProbe = await matteCutoutToolDriver.probe(
      { id: "matte-cutout", enabled: false },
      { repoRoot: REPO_ROOT },
    );
    expect(disabledProbe.status).toBe("disabled");
    await expect(
      extractParallaxLayers(imgWs, "img-matte-proj", {
        sourceAssetId: importedImg.assetId,
      }),
    ).rejects.toThrow(ResourceDisabledError);

    // When explicitly enabled in runtime config, probes ready and extracts real fg/mg/bg RGBA PNGs
    defaultPlatformConfigContext.setConfiguredTools([
      { id: "matte-cutout", enabled: true, command: "python" },
    ]);
    const readyProbe = await matteCutoutToolDriver.probe(
      { id: "matte-cutout", enabled: true, command: "python" },
      { repoRoot: REPO_ROOT },
    );
    expect(readyProbe.available).toBe(true);
    expect(readyProbe.status).toBe("ready");

    const layers = await extractParallaxLayers(imgWs, "img-matte-proj", {
      sourceAssetId: importedImg.assetId,
      featherPx: 4,
      outputPrefix: "hero_diorama",
    });
    const layerPaths = [
      imgWs.resolveAssetPath("img-matte-proj", layers.foreground.assetId),
      imgWs.resolveAssetPath("img-matte-proj", layers.midground.assetId),
      imgWs.resolveAssetPath("img-matte-proj", layers.background.assetId),
    ];
    expect(layers.foreground.assetId).toBe("hero_diorama-foreground");
    expect(layers.midground.assetId).toBe("hero_diorama-midground");
    expect(layers.background.assetId).toBe("hero_diorama-background");
    for (const p of layerPaths) {
      expect(fs.statSync(p).size).toBeGreaterThan(200);
    }
    const verify = await matteCutoutToolDriver.verifyArtifact!({
      artifactPaths: layerPaths,
    });
    expect(verify.ok).toBe(true);
  });
});
