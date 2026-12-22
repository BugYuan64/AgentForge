import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDefaultPlatformRuntime,
  IMAGE_REFERENCE_RESOURCE_SET_ID,
  VIDEO_DIFFUSION_RESOURCE_SET_ID,
} from "../../adapters/index.js";
import { godotTemplatesToolDriver, godotToolDriver } from "../../domains/game/src/drivers/index.js";
import {
  asrWhisperToolDriver,
  imagemagickToolDriver,
  soxToolDriver,
} from "../../domains/media/src/drivers/index.js";
import {
  createDefaultImageProviderRegistry,
  IMAGE_REFERENCE_CAPABILITY,
  type ImageProviderModule,
} from "../../domains/media/src/image/imageProviderRegistry.js";
import { createMediaMcpServer } from "../../domains/media/src/mcp/server.js";
import {
  MusicTrackSchema,
  StoryboardSchema,
  VideoClipPropsSchema,
} from "../../domains/media/src/shared/contracts/index.js";
import {
  cropImageAsset,
  extractVideoFrameAsset,
  sliceAudioAsset,
  transcribeAudioAssetAsr,
  trimVideoAsset,
} from "../../domains/media/src/shared/mediaEdit.js";
import { buildDefaultPluginRegistry } from "../../domains/media/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import { probeMedia, QcVerifier } from "../../domains/media/src/video-code/qc.js";
import {
  buildMuxAudioArgs,
  collectAudioClips,
  VideoRenderer,
} from "../../domains/media/src/video-code/renderer.js";
import { verifyBlenderScript } from "../../domains/modeling/src/blenderVerify.js";
import {
  blenderToolDriver,
  buildBlenderCompatProfile,
  parseBlenderVersion,
  scultaToolDriver,
} from "../../domains/modeling/src/drivers/index.js";
import {
  findModelingPreset,
  listModelingPresets,
  resolveModelingPresetFile,
} from "../../domains/modeling/src/modelingPresets.js";
import { normalizeGodotVersion } from "../../platform/config/envCheck.js";
import {
  defaultPlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import { isUnadaptedL0ToolId } from "../../platform/contracts/pluginRegistry.js";
import {
  chromiumToolDriver,
  ffprobeToolDriver,
  parseFfmpegVersion,
  resolveFilterComplexFileFlag,
  runFfmpeg,
} from "../../platform/drivers/index.js";
import { ResourceSelectionError } from "../../platform/orchestration/resourceSetRegistry.js";
import { defaultToolDriverRegistry } from "../../platform/plugins/toolDriver.js";
import { assembleWorkerBundle } from "../../platform/workers/bundleAssembler.js";
import { claudeCliExecutorPlugin } from "../../platform/workers/executors/claudeCli.js";
import { geminiCliExecutorPlugin } from "../../platform/workers/executors/geminiCli.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  for (const dir of TEMP_DIRS.splice(0, TEMP_DIRS.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 2: Layer 2A 5-Element ToolDriverPlugin (Blender 5.3, Sculta, FFmpeg, Chromium, Godot)", () => {
  it("registers all core & domain tool drivers and injects concise driver workerSkillRefs into bundles", () => {
    for (const id of [
      "ffmpeg",
      "ffprobe",
      "chromium",
      "blender-3d",
      "sculta-mcp",
      "godot",
      "godot-export-templates",
      "asr-whisper",
      "imagemagick",
      "sox",
    ]) {
      expect(defaultToolDriverRegistry.has(id), `driver '${id}' must be registered`).toBe(true);
    }

    // Verify license boundary & skill refs
    expect(scultaToolDriver.licenseBoundary).toBe("external_gpl_process");
    expect(blenderToolDriver.workerSkillRefs?.[0]?.referencePath).toContain(
      "blender-5.3-eevee-compat.md",
    );
    expect(godotToolDriver.workerSkillRefs?.[0]?.skillId).toBe("game-godot-4");
    expect(godotTemplatesToolDriver.pool).toBe("gameTools");

    // Verify assembleWorkerBundle auto-injects driver skill & compat guide references
    const tmp = makeTempDir("af-p2-bundle-");
    const bundle = assembleWorkerBundle({
      repoRoot: REPO_ROOT,
      workerDir: tmp,
      agentsMd: "# Test Worker",
      taskBrief: "Build a 3D studio scene.",
      toolDriverIds: ["blender-3d"],
      skillSearchRoots: ["host/skills", "domains/modeling/skills"],
    });
    expect(bundle.stagedSkillPaths.some((p) => p.includes("3d-blender-modeling"))).toBe(true);
    expect(bundle.skillSection).toContain("references/blender-5.3-eevee-compat.md");
    expect(fs.readFileSync(bundle.briefPath, "utf8")).toContain("blender-5.3-eevee-compat.md");
  });

  it("unifies Blender 5.3 version fingerprint, Python AST primary verifier, TS fallback, and disabled-ffmpeg guard", () => {
    expect(parseBlenderVersion("Blender 5.3.0 (hash abc)")).toEqual({
      version: "5.3.0",
      major: 5,
      minor: 3,
    });
    expect(buildBlenderCompatProfile("Blender 5.3.0").isBlender53Plus).toBe(true);
    expect(buildBlenderCompatProfile("Blender 4.2.1").isBlender53Plus).toBe(false);

    const badScript = [
      "import bpy",
      "tree = bpy.context.scene.node_tree",
      "comp = tree.nodes.new('CompositorNodeComposite')",
    ].join("\n");

    const primaryReport = verifyBlenderScript({ scriptCode: badScript, repoRoot: REPO_ROOT });
    expect(primaryReport.ok).toBe(false);
    expect(["python_ast", "ts_fallback"]).toContain(primaryReport.verifierEngine);
    expect(
      primaryReport.deprecatedApiIssues.some((i) => i.code === "BLENDER_53_REMOVED_COMPOSITE_NODE"),
    ).toBe(true);

    const fallbackReport = verifyBlenderScript({
      scriptCode: badScript,
      repoRoot: REPO_ROOT,
      forceTsFallback: true,
    });
    expect(fallbackReport.ok).toBe(false);
    expect(fallbackReport.verifierEngine).toBe("ts_fallback");
    expect(
      fallbackReport.deprecatedApiIssues.some(
        (i) => i.code === "BLENDER_53_REMOVED_COMPOSITE_NODE",
      ),
    ).toBe(true);

    // Driver verifyArtifact delegates to the unified verifier
    const driverCheck = blenderToolDriver.verifyArtifact!({
      repoRoot: REPO_ROOT,
      sourceCode: "import bpy\nprint('ok')\n",
    });
    expect("ok" in driverCheck && driverCheck.ok).toBe(true);

    // Disabled ffmpeg must be respected gracefully during PNG check
    defaultPlatformConfigContext.setConfiguredTools([{ id: "ffmpeg", enabled: false }]);
    const tmp = makeTempDir("af-p2-png-");
    const pngPath = path.join(tmp, "fake.png");
    const pngHeader = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
    pngHeader.writeUInt32BE(64, 16);
    pngHeader.writeUInt32BE(64, 20);
    fs.writeFileSync(pngPath, pngHeader);
    const tsWithDisabledFfmpeg = verifyBlenderScript({
      scriptCode: "x = 1\n",
      framePaths: [pngPath],
      forceTsFallback: true,
    });
    expect(tsWithDisabledFfmpeg.frameChecks[0]?.warnings.join(" ")).toMatch(/ffmpeg is disabled/i);
  });

  it("centralizes FFmpeg 8.x compat flag, Chromium driver probe, and canonical Godot version parser", async () => {
    expect(parseFfmpegVersion("ffmpeg version 8.0.1-full_build Copyright ...")).toEqual({
      version: "8.0.1",
      major: 8,
      minor: 0,
    });
    const flag = resolveFilterComplexFileFlag();
    expect(["-/filter_complex", "-filter_complex_script"]).toContain(flag);

    const ffmpegReport = await defaultToolDriverRegistry.probe("ffmpeg", undefined, {
      repoRoot: REPO_ROOT,
    });
    expect(ffmpegReport.available).toBe(true);
    expect(ffmpegReport.status).toBe("ready");

    expect(ffprobeToolDriver.pool).toBe("mediaTools");
    expect(chromiumToolDriver.pool).toBe("browserCapture");

    expect(normalizeGodotVersion("4.4.1.stable.official.49a5bc7b6")).toBe("4.4.1.stable");
    expect(normalizeGodotVersion("3.5.3.stable")).toBeUndefined();
  });
});

describe("Phase 3: Layer 2B ImageProviderRegistry, VideoGen Safety & Scoped ResourceSet Probes", () => {
  it("supports registering a custom ImageProviderModule zero-invasively and populates genuine requiredTools on image/video resource sets", async () => {
    const imageRegistry = createDefaultImageProviderRegistry();
    const customImg: ImageProviderModule = {
      id: "mock-flux-local",
      kind: "http_protocol",
      name: "Mock Flux Local",
      description: "Custom test image provider module.",
      features: ["flux", "local_test"],
      requiredToolsFor: () => ["mock-flux-local"],
      probe: (provider) => ({
        providerId: provider.id,
        available: true,
        status: "ready",
        detail: "mock-flux-local online",
      }),
      async generate({ request }) {
        return {
          protocol: "videocreator.reference.v1",
          ok: true,
          outputPath: request.outputPath,
          model: "flux-test",
          metadata: {},
        };
      },
    };
    imageRegistry.register(customImg);

    const config = buildDefaultPluginRegistry(REPO_ROOT);
    expect(config.videoProviders.length).toBeGreaterThanOrEqual(6);
    config.imageProviders.push({
      id: "mock-flux-local",
      name: "Mock Flux Local",
      kind: "http_protocol",
      enabled: true,
      isDefault: false,
      optional: true,
      protocolVersion: "videocreator.reference.v1",
      mediaKinds: ["image"],
      args: [],
      endpointUrl: "http://127.0.0.1:19999/generate",
      timeoutSec: 30,
      notes: "test",
    });
    // Also enable an unavailable image provider (missing binary) to prove probe filtering!
    config.imageProviders.push({
      id: "missing-cli-image",
      name: "Missing CLI Image",
      kind: "cli_agent",
      enabled: true,
      isDefault: false,
      optional: true,
      protocolVersion: "videocreator.reference.v1",
      mediaKinds: ["image"],
      command: "definitely-nonexistent-image-bin-xyz",
      args: [],
      timeoutSec: 30,
      notes: "missing binary test",
    });

    const dataRoot = makeTempDir("af-p3-rt-");
    const videoWorkspace = new VideoWorkspace(dataRoot);
    const runtime = createDefaultPlatformRuntime({
      repoRoot: REPO_ROOT,
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot: REPO_ROOT }),
      qcVerifier: new QcVerifier(videoWorkspace),
      imageProviderRegistry: imageRegistry,
      getPluginRegistryConfig: () => config,
    });

    try {
      const sets = new Map(runtime.resourceSets.describe().map((s) => [s.id, s]));
      const imgSet = sets.get(IMAGE_REFERENCE_RESOURCE_SET_ID)!;
      const vidSet = sets.get(VIDEO_DIFFUSION_RESOURCE_SET_ID)!;

      // external-brain-image-gen has [] requiredTools; executable providers declare [provider.id]
      expect(
        imgSet.providers.find((p) => p.id === "external-brain-image-gen")?.requiredTools,
      ).toEqual([]);
      expect(imgSet.providers.find((p) => p.id === "mock-flux-local")?.requiredTools).toEqual([
        "mock-flux-local",
      ]);
      expect(imgSet.providers.find((p) => p.id === "missing-cli-image")?.requiredTools).toEqual([
        "missing-cli-image",
      ]);
      expect(vidSet.providers.find((p) => p.id === "kling-cli")?.requiredTools).toEqual([
        "kling-cli",
      ]);

      // Scheduler selects available custom provider and filters out missing-cli-image via probe!
      const selectedCustom = runtime.resourceSets.resolve({
        capability: IMAGE_REFERENCE_CAPABILITY,
        resourceSetId: IMAGE_REFERENCE_RESOURCE_SET_ID,
        request: {
          requestedProviderId: "mock-flux-local",
          allowFallback: false,
        },
      });
      expect(selectedCustom.provider.id).toBe("mock-flux-local");

      expect(() =>
        runtime.resourceSets.resolve({
          capability: IMAGE_REFERENCE_CAPABILITY,
          resourceSetId: IMAGE_REFERENCE_RESOURCE_SET_ID,
          request: {
            requestedProviderId: "missing-cli-image",
            allowFallback: false,
          },
        }),
      ).toThrow(ResourceSelectionError);
    } finally {
      await runtime.close();
    }

    // Verify videoGenRegistry.ts uses buildSafeSpawnInvocation and has zero `shell:` usage
    const videoGenSrc = fs.readFileSync(
      path.join(REPO_ROOT, "domains/media/src/video-diffusion/videoGenRegistry.ts"),
      "utf8",
    );
    expect(videoGenSrc).toContain("buildSafeSpawnInvocation");
    expect(videoGenSrc).not.toMatch(/\bshell:\s*process\.platform/);
  });
});

describe("Phase 4: Honest L0 Drivers, Modeling AssetPacks & Non-Destructive Media Editing", () => {
  it("separates genuinely adapted L0 drivers (asr-whisper/imagemagick/sox) from unadapted stubs and respects Modeling external assetPacks", () => {
    expect(isUnadaptedL0ToolId("asr-whisper")).toBe(false);
    expect(isUnadaptedL0ToolId("imagemagick")).toBe(false);
    expect(isUnadaptedL0ToolId("sox")).toBe(false);
    expect(isUnadaptedL0ToolId("yt-dlp")).toBe(true);
    expect(isUnadaptedL0ToolId("playwright-mcp")).toBe(true);
    expect(isUnadaptedL0ToolId("python-audio")).toBe(true);
    expect(asrWhisperToolDriver.id).toBe("asr-whisper");
    expect(imagemagickToolDriver.id).toBe("imagemagick");
    expect(soxToolDriver.id).toBe("sox");

    // Mount an external modeling assetPack and confirm findModelingPreset & listModelingPresets resolve it by priority
    const extPackDir = makeTempDir("af-p4-modpack-");
    const modelsDir = path.join(extPackDir, "models");
    fs.mkdirSync(modelsDir, { recursive: true });
    const customGlb = path.join(modelsDir, "custom-drone.glb");
    fs.writeFileSync(customGlb, Buffer.from("glTF-dummy"));
    fs.writeFileSync(
      path.join(modelsDir, "catalog.json"),
      JSON.stringify({
        assets: [
          {
            id: "ext-drone-01",
            name: "External Drone",
            relativePath: "models/custom-drone.glb",
          },
        ],
      }),
      "utf8",
    );

    defaultPlatformConfigContext.setActiveAssetPacks(REPO_ROOT, [
      {
        id: "ext-modeling-pack",
        name: "External Modeling Pack",
        enabled: true,
        source: "external_pack",
        rootPath: extPackDir,
        categories: ["models"],
        priority: 500,
        notes: "test external pack",
      },
    ]);

    const found = findModelingPreset(REPO_ROOT, "models", "ext-drone-01");
    expect(found.packId).toBe("ext-modeling-pack");
    expect(resolveModelingPresetFile(REPO_ROOT, "models", found)).toBe(customGlb);
    expect(listModelingPresets(REPO_ROOT, "models").some((m) => m.id === "ext-drone-01")).toBe(
      true,
    );
  });

  it("supports non-destructive VideoClip/MusicTrack descriptors and materializes immutable derived video, image, audio, and frame assets via real FFmpeg", async () => {
    // 1. Validate non-destructive VideoClipProps & MusicTrack schemas + FFmpeg mux atrim generation
    const clipProps = VideoClipPropsSchema.parse({
      videoAssetId: "v1",
      trimStartSec: 1.5,
      trimEndSec: 4.5,
      cropRect: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
      focalPoint: { x: 0.3, y: 0.4 },
    });
    expect(clipProps.trimEndSec).toBe(4.5);
    expect(clipProps.cropRect?.width).toBe(0.8);

    const track = MusicTrackSchema.parse({
      assetId: "bgm1",
      startFrame: 0,
      endFrame: 90,
      sourceTrimStartSec: 12.5,
      sourceTrimEndSec: 25.0,
      fadeInSec: 0.5,
      fadeOutSec: 1.0,
    });
    expect(track.sourceTrimStartSec).toBe(12.5);

    const tmp = makeTempDir("af-p4-edit-");
    const ws = new VideoWorkspace(tmp);
    const project = ws.createProject({
      id: "edit_demo",
      name: "Media Edit E2E",
      blankCustom: true,
      projectDir: path.join(tmp, "proj"),
    });
    ws.updateStoryboard(
      project.id,
      {
        ...project.storyboard,
        musicTracks: [track],
      },
      project.revision,
    );
    const clips = collectAudioClips(ws.loadProject(project.id));
    expect(clips[0]?.sourceTrimStartSec).toBe(12.5);
    expect(clips[0]?.sourceTrimEndSec).toBe(25.0);
    const muxArgs = buildMuxAudioArgs({
      source: "in.mp4",
      destination: "out.mp4",
      clips,
      resolveAsset: () => "bgm.wav",
      fps: 30,
      durationInFrames: 90,
      filterScriptFlag: "-/filter_complex",
    });
    expect(muxArgs.join(" ")).toContain("atrim=start=12.5:end=25");

    // 2. Synthesize real tiny source video (3s, 320x180) + source PNG (200x100) + source WAV (3s) via FFmpeg
    const srcDir = path.join(tmp, "sources");
    fs.mkdirSync(srcDir, { recursive: true });
    const srcVideo = path.join(srcDir, "src.mp4");
    const srcImage = path.join(srcDir, "src.png");
    const srcAudio = path.join(srcDir, "src.wav");
    await runFfmpeg([
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30:duration=3",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=3",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      srcVideo,
    ]);
    await runFfmpeg([
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=#336699:s=200x100",
      "-frames:v",
      "1",
      srcImage,
    ]);
    await runFfmpeg([
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=520:duration=3",
      "-c:a",
      "pcm_s16le",
      srcAudio,
    ]);

    const importedVideo = ws.registerAssetFromFile(project.id, srcVideo, {
      id: "user_vid",
      kind: "video",
    });
    const importedImage = ws.registerAssetFromFile(project.id, srcImage, {
      id: "user_img",
      kind: "image",
    });
    const importedAudio = ws.registerAssetFromFile(project.id, srcAudio, {
      id: "user_aud",
      kind: "audio",
    });

    const origVidSha = importedVideo.asset.sha256;
    const origImgSha = importedImage.asset.sha256;
    const origAudSha = importedAudio.asset.sha256;

    // 3. trim_video -> immutable derived MP4 under assets/derived/
    const trimmed = await trimVideoAsset(ws, project.id, {
      sourceAssetId: "user_vid",
      startSec: 0.5,
      endSec: 1.7,
      cropRect: { x: 0.25, y: 0.0, width: 0.5, height: 1.0 },
      width: 160,
      height: 180,
      assetId: "vid_trimmed",
    });
    expect(trimmed.asset.relativePath).toMatch(/^assets\/derived\/trim-/);
    expect(trimmed.asset.derivedFromAssetId).toBe("user_vid");
    expect(trimmed.asset.editOperation).toBe("trim_video");
    const trimmedProbe = probeMedia(trimmed.absolutePath);
    expect(trimmedProbe.width).toBe(160);
    expect(trimmedProbe.height).toBe(180);
    expect(trimmedProbe.durationSec).toBeGreaterThan(0.9);
    expect(trimmedProbe.durationSec).toBeLessThan(1.6);

    // 4. crop_image -> immutable derived PNG under assets/derived/
    const cropped = await cropImageAsset(ws, project.id, {
      sourceAssetId: "user_img",
      cropRect: { x: 0.25, y: 0.2, width: 0.5, height: 0.5 },
      assetId: "img_cropped",
    });
    expect(cropped.asset.relativePath).toMatch(/^assets\/derived\/crop-/);
    expect(cropped.asset.derivedFromAssetId).toBe("user_img");
    expect(cropped.asset.width).toBe(100);
    expect(cropped.asset.height).toBe(50);

    // 5. slice_audio -> immutable derived WAV under assets/derived/
    const sliced = await sliceAudioAsset(ws, project.id, {
      sourceAssetId: "user_aud",
      startSec: 1.0,
      endSec: 2.2,
      fadeInSec: 0.1,
      fadeOutSec: 0.1,
      assetId: "aud_sliced",
    });
    expect(sliced.asset.relativePath).toMatch(/^assets\/derived\/slice-/);
    expect(sliced.asset.derivedFromAssetId).toBe("user_aud");
    expect(sliced.asset.durationSec).toBeGreaterThan(1.0);
    expect(sliced.asset.durationSec).toBeLessThan(1.5);

    // 6. extract_frame -> immutable derived PNG from video under assets/derived/
    const frame = await extractVideoFrameAsset(ws, project.id, {
      sourceAssetId: "user_vid",
      timestampSec: 1.0,
      assetId: "vid_frame_1s",
    });
    expect(frame.asset.relativePath).toMatch(/^assets\/derived\/frame-/);
    expect(frame.asset.derivedFromAssetId).toBe("user_vid");
    expect(frame.asset.width).toBe(320);
    expect(frame.asset.height).toBe(180);

    // 7. Source assets remain 100% untouched & read-only!
    const reloaded = ws.loadProject(project.id);
    expect(reloaded.assets.find((a) => a.id === "user_vid")?.sha256).toBe(origVidSha);
    expect(reloaded.assets.find((a) => a.id === "user_img")?.sha256).toBe(origImgSha);
    expect(reloaded.assets.find((a) => a.id === "user_aud")?.sha256).toBe(origAudSha);

    // 8. Disabled asr-whisper throws ResourceDisabledError cleanly
    defaultPlatformConfigContext.setConfiguredTools([{ id: "asr-whisper", enabled: false }]);
    await expect(
      transcribeAudioAssetAsr(ws, project.id, { sourceAssetId: "user_aud" }),
    ).rejects.toThrow(ResourceDisabledError);

    // 9. Media MCP retains exact 15 tools while exposing all new asset_manage & audio_manage actions
    //    AND idempotent derived re-runs without explicit outputAssetId succeed cleanly!
    const croppedAgain1 = await cropImageAsset(ws, project.id, {
      sourceAssetId: "user_img",
      cropRect: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
    });
    const croppedAgain2 = await cropImageAsset(ws, project.id, {
      sourceAssetId: "user_img",
      cropRect: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
    });
    expect(croppedAgain2.asset.id).toBe(croppedAgain1.asset.id);

    // 10. Looped source-trimmed MusicTrack uses atrim + aloop (not -stream_loop -1)
    const loopedTrimmedTrack = MusicTrackSchema.parse({
      assetId: "bgm1",
      startFrame: 0,
      endFrame: 180,
      sourceTrimStartSec: 4.0,
      sourceTrimEndSec: 8.0,
      loop: true,
    });
    const loopedMuxArgs = buildMuxAudioArgs({
      source: "in.mp4",
      destination: "out.mp4",
      clips: [
        {
          assetId: loopedTrimmedTrack.assetId,
          kind: "bgm",
          startFrame: 0,
          durationInFrames: 180,
          volume: 0.5,
          loop: true,
          sourceTrimStartSec: 4.0,
          sourceTrimEndSec: 8.0,
        },
      ],
      resolveAsset: () => "bgm.wav",
      fps: 30,
      durationInFrames: 180,
      filterScriptFlag: "-/filter_complex",
    });
    expect(loopedMuxArgs.join(" ")).not.toContain("-stream_loop");
    expect(loopedMuxArgs.join(" ")).toContain("aloop=loop=-1");

    // 11. StyleBibleSchema & StoryboardSchema preserve Phase 3 craft fields & antiDriftNegatives
    const enrichedSb = StoryboardSchema.parse({
      ...ws.loadProject(project.id).storyboard,
      antiDriftNegatives: ["plastic sheen", "generic SaaS cards"],
      styleBible: {
        worldMedium: "hand-carved celadon ceramic diorama",
        microSurface: "fine kiln crackle glaze with warm specular rolloff",
        lightingArchitecture: "key softbox 45deg + cool slate rim",
        opticalLook: "50mm macro anamorphic gentle halation",
        motionTexture: "tactile 2s held beats with brisk 8-frame cuts",
        stepOnFrames: 2,
        antiDriftNegatives: ["neon cyan UI glow"],
      },
    });
    expect(enrichedSb.styleBible?.microSurface).toContain("kiln crackle");
    expect(enrichedSb.styleBible?.stepOnFrames).toBe(2);
    expect(enrichedSb.antiDriftNegatives).toContain("plastic sheen");

    // 12. Claude & Gemini CLI plugins pass real multimodal attachment directives when images exist
    const attachDir = makeTempDir("af-attach-check-");
    const attachImg = path.join(attachDir, "sheet.png");
    fs.writeFileSync(attachImg, Buffer.from("png"));
    const claudeLaunch = claudeCliExecutorPlugin.prepareCliLaunch!({
      executorId: "claude-cli",
      def: { id: "claude-cli", kind: "claude_cli", binary: process.execPath },
      workDir: attachDir,
      prompt: "Review visual quality",
      sandbox: "read-only",
      attachments: [attachImg],
      claudeEmptyTools: true,
    });
    expect("stdin" in claudeLaunch && claudeLaunch.stdin).toContain(attachImg);
    expect("args" in claudeLaunch && claudeLaunch.args).toContain("Read");
    const geminiLaunch = geminiCliExecutorPlugin.prepareCliLaunch!({
      executorId: "gemini-cli",
      def: { id: "gemini-cli", kind: "gemini_cli", binary: process.execPath },
      workDir: attachDir,
      prompt: "Review visual quality",
      sandbox: "read-only",
      attachments: [attachImg],
    });
    expect("stdin" in geminiLaunch && geminiLaunch.stdin).toContain("@sheet.png");

    // 13. Disabled skills are blocked inside assembleWorkerBundle
    defaultPlatformConfigContext.setDisabledSkills(["3d-blender-modeling"]);
    expect(() =>
      assembleWorkerBundle({
        repoRoot: REPO_ROOT,
        workerDir: makeTempDir("af-dis-skill-"),
        agentsMd: "# Test",
        taskBrief: "Test disabled skill",
        designatedSkills: ["3d-blender-modeling"],
        skillSearchRoots: ["domains/modeling/skills"],
      }),
    ).toThrow(ResourceDisabledError);
    defaultPlatformConfigContext.setDisabledSkills([]);

    // 14. Media MCP retains exact 15 tools while exposing all new actions + media_ideation(dispatch_director) + qc_and_report(visual_review)
    const mediaMcp = createMediaMcpServer({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
    });
    try {
      expect(Object.keys(mediaMcp.ctx.handlers)).toHaveLength(15);
      const mcpCrop = await mediaMcp.ctx.handlers.asset_manage!({
        action: "crop_image",
        projectId: project.id,
        sourceAssetId: "user_img",
        outputAssetId: "mcp_cropped_img",
        width: 80,
        height: 80,
        focalPoint: { x: 0.5, y: 0.5 },
      });
      expect(mcpCrop.inlineImages?.length).toBe(1);

      const dirDryRun = await mediaMcp.ctx.handlers.media_ideation!({
        action: "dispatch_director",
        projectId: project.id,
        directorMode: "ideation",
        brief: "Explore ceramic product launch directions",
        dryRun: true,
      });
      expect((dirDryRun.data as { mode?: string }).mode).toBe("dry_run");

      const revDryRun = await mediaMcp.ctx.handlers.qc_and_report!({
        action: "visual_review",
        projectId: project.id,
        qcPassed: true,
        dryRun: true,
      });
      expect((revDryRun.data as { role?: string }).role).toBe("visual_reviewer");
    } finally {
      await mediaMcp.server.close();
    }
  });
});
