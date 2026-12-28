import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  analyzeAudioTrack,
  estimateTempoFromSamples,
  extractAudioStructureFromSamples,
  importLyricCaptionsAsset,
} from "../../domains/video/src/shared/audio.js";
import {
  type Storyboard,
  StoryboardSchema,
  VideoCategorySchema,
  VideoProviderPluginSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../domains/video/src/shared/directorAdvisories.js";
import { loadOrCreatePluginRegistry } from "../../domains/video/src/shared/pluginRegistry.js";
import { storyboardToVideoPromptSpec } from "../../domains/video/src/shared/promptBridge.js";
import {
  chainShotAnchor,
  importReference,
  lockVisualBible,
  prepareReferenceGeneration,
} from "../../domains/video/src/shared/reference.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  evaluateBeatCutAlignment,
  measureOpeningHookActivity,
} from "../../domains/video/src/video-code/qc.js";
import { ANIMATION_PRIMITIVES_CATALOG } from "../../domains/video/src/video-code/remotion/primitives/index.js";
import { buildMuxAudioArgs } from "../../domains/video/src/video-code/renderer.js";
import { resolveEffectiveDiffusionParams } from "../../domains/video/src/video-diffusion/diffusionDefaults.js";
import {
  AnchorRequiredError,
  assertNoSilentT2vDowngrade,
} from "../../domains/video/src/video-diffusion/diffusionService.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { formatMcpErrorEnvelope } from "../../platform/mcp/errorEnvelope.js";
import { compilePromptSpec } from "../../platform/prompt/compiler.js";
import {
  evaluateMetaPromptEnrichment,
  evaluatePromptGate,
} from "../../platform/prompt/methodology.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-p0-mv-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function writePcm16MonoWav(filepath: string, samples: Int16Array, sampleRate: number): void {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i]!, 44 + i * 2);
  }
  fs.writeFileSync(filepath, buf);
}

/** Synthesize a 16-second structured pop/MV waveform @ 150 BPM: cold_open -> verse -> pre_drop dip -> drop/chorus -> outro. */
function synthesizeStructuredMvSamples(sampleRate = 16000, loudScale = 0.85): Int16Array {
  const durationSec = 16;
  const total = durationSec * sampleRate;
  const out = new Int16Array(total);
  const beatSec = 60 / 150; // 0.40s
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const beatPos = (t % beatSec) / beatSec;
    const kickEnv = Math.exp(-beatPos * 14);
    const kickWave = Math.sin(2 * Math.PI * (55 + 55 * Math.exp(-beatPos * 22)) * t) * kickEnv;
    const vocalWave =
      Math.sin(2 * Math.PI * 880 * t) * 0.4 + Math.sin(2 * Math.PI * 1320 * t) * 0.3;
    const hihatEnv = Math.exp(-((beatPos * 2) % 1) * 28);
    const hihatWave = Math.sin(2 * Math.PI * 6200 * t) * hihatEnv;

    let gain = 0.45;
    let kickMix = 0.55;
    let vocalMix = 0.25;
    let hihatMix = 0.1;
    if (t < 2.8) {
      // Punchy cold open
      gain = 0.72;
      kickMix = 0.75;
    } else if (t >= 6.0 && t < 8.4) {
      // Pre-drop breakdown dip
      gain = 0.14;
      kickMix = 0.12;
      vocalMix = 0.2;
      hihatMix = 0.04;
    } else if (t >= 8.4 && t < 13.4) {
      // High-energy drop + chorus explosion
      gain = 0.95;
      kickMix = 0.85;
      vocalMix = 0.55;
      hihatMix = 0.4;
    } else if (t >= 13.4) {
      // Quiet outro decay
      gain = 0.08 * Math.max(0.1, 1 - (t - 13.4) / 2.6);
      kickMix = 0.1;
      vocalMix = 0.15;
    }
    const sample =
      gain * loudScale * (kickMix * kickWave + vocalMix * vocalWave + hihatMix * hihatWave);
    out[i] = Math.max(-32767, Math.min(32767, Math.round(sample * 32767)));
  }
  return out;
}

function synthesizeMasteredPopLoop(sampleRate = 16000): Int16Array {
  const total = 4 * sampleRate;
  const out = new Int16Array(total);
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const wave =
      0.52 * Math.sin(2 * Math.PI * 110 * t) +
      0.32 * Math.sin(2 * Math.PI * 440 * t) +
      0.14 * Math.sin(2 * Math.PI * 1760 * t);
    out[i] = Math.max(-32767, Math.min(32767, Math.round(wave * 32767)));
  }
  return out;
}

function makeColorPng(filepath: string, colorHex: string): void {
  const res = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=${colorHex}:s=160x90`,
      "-frames:v",
      "1",
      filepath,
    ],
    { windowsHide: true },
  );
  if (res.status !== 0) throw new Error(`ffmpeg png failed: ${res.stderr?.toString()}`);
}

function makeSyntheticVideo(filepath: string, filter: string, durationSec = 3, fps = 24): void {
  const res = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      filter,
      "-t",
      String(durationSec),
      "-r",
      String(fps),
      "-pix_fmt",
      "yuv420p",
      filepath,
    ],
    { windowsHide: true },
  );
  if (res.status !== 0) throw new Error(`ffmpeg video failed: ${res.stderr?.toString()}`);
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P0 Media Creative Quality Gates, Audio-First MV Engine & Strict VisualBibleLock", () => {
  it("supports music_video category aliases, registers music-beat-mv skill with dual Code-MV recipes, and catalogs useAudioEnergy", () => {
    expect(VideoCategorySchema.parse("music_video")).toBe("music_video");
    expect(VideoCategorySchema.parse("mv")).toBe("music_video");
    expect(VideoCategorySchema.parse("beat_sync_mv")).toBe("music_video");
    expect(VideoCategorySchema.parse("audio_mv")).toBe("music_video");

    const cfgPath = path.join(
      makeTempDir("vc-p0-reg-"),
      "resources/registry/agentforge.resources.json",
    );
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, "resources/registry/agentforge.resources.json"), cfgPath);
    const { config } = loadOrCreatePluginRegistry(repoRoot, cfgPath, { skipProbes: true });
    const mvSkill = config.skills.find((s) => s.id === "music-beat-mv");
    expect(mvSkill).toMatchObject({
      enabled: true,
      path: "domains/video/skills/domain/music-beat-mv/SKILL.md",
    });
    const skillText = fs.readFileSync(path.join(repoRoot, mvSkill!.path), "utf8");
    expect(skillText).toMatch(/2\.5D/);
    expect(skillText).toMatch(/Pure-code/i);
    expect(skillText).toMatch(/lock_bible/);
    expect(skillText).toMatch(/t2v/);
    expect(ANIMATION_PRIMITIVES_CATALOG.some((p) => p.name === "useAudioEnergy")).toBe(true);
  });

  it("extracts multi-band energy envelopes, musical sections, lyric beat-snapping, and adaptive music_preserve mastering", () => {
    const dir = makeTempDir("vc-p0-audio-");
    const samples = synthesizeStructuredMvSamples(16000, 0.9);
    const tempo = estimateTempoFromSamples(samples, 16000, 24);
    const structure = extractAudioStructureFromSamples(samples, 16000, 24, tempo);

    expect(structure.frameEnergyEnvelope.fps).toBe(24);
    expect(structure.frameEnergyEnvelope.kick.length).toBeGreaterThanOrEqual(380);
    expect(structure.frameEnergyEnvelope.vocal.length).toBe(
      structure.frameEnergyEnvelope.kick.length,
    );
    expect(structure.frameEnergyEnvelope.hihat.length).toBe(
      structure.frameEnergyEnvelope.kick.length,
    );
    expect(structure.sections.length).toBeGreaterThanOrEqual(3);
    expect(structure.sections[0]?.startFrame).toBe(0);
    expect(structure.sections[0]?.role).toBe("cold_open");
    expect(structure.sections.some((s) => s.role === "drop" || s.role === "chorus")).toBe(true);
    expect(structure.sections.some((s) => s.role === "outro")).toBe(true);

    const workspace = new VideoWorkspace(path.join(dir, "data"));
    const projectDir = path.join(dir, "mv-proj");
    const created = workspace.createProject({
      id: "mv-audio-test",
      name: "Beat MV",
      category: "music_video",
      fps: 24,
      projectDir,
    });
    const wavPath = path.join(dir, "mv.wav");
    writePcm16MonoWav(wavPath, samples, 16000);
    const { asset: bgm } = workspace.registerAssetFromFile(created.id, wavPath, {
      kind: "audio",
      id: "bgm-main",
    });
    const analysis = analyzeAudioTrack(workspace, created.id, bgm.id, { fps: 24 });
    expect(analysis.sections?.length).toBeGreaterThanOrEqual(3);
    expect(analysis.frameEnergyEnvelope?.kick.length).toBeGreaterThan(300);
    expect(analysis.audioMasteringRecommendation).toBe("broadcast_lufs14");

    const loudWavPath = path.join(dir, "loud_pop.wav");
    writePcm16MonoWav(loudWavPath, synthesizeMasteredPopLoop(16000), 16000);
    const { asset: loudBgm } = workspace.registerAssetFromFile(created.id, loudWavPath, {
      kind: "audio",
      id: "bgm-loud",
    });
    const loudAnalysis = analyzeAudioTrack(workspace, created.id, loudBgm.id, { fps: 24 });
    expect(loudAnalysis.integratedLufs).toBeGreaterThanOrEqual(-12.5);
    expect(loudAnalysis.audioMasteringRecommendation).toBe("music_preserve");

    // Verify lyric snapping + J-cut leadFrames
    workspace.updateStoryboard(created.id, {
      ...created.storyboard,
      timingMode: "music_beats",
      beatFrames: [0, 10, 20, 30, 40, 50, 60, 70, 80],
      shots: [
        {
          id: "s01",
          title: "Cold Open",
          durationInFrames: 96,
          kind: "custom",
          customFile: "shots/s01.tsx",
          transition: "cut",
          props: {},
        },
      ],
    });
    const lrcPath = path.join(dir, "song.lrc");
    fs.writeFileSync(lrcPath, "[00:00.50]First line\n[00:01.70]Second line\n", "utf8");
    const lyricRes = importLyricCaptionsAsset(workspace, created.id, lrcPath, {
      applyToStoryboard: true,
      snapToBeats: true,
      leadFrames: -2,
    });
    expect(lyricRes.cuesApplied).toBe(2);
    expect(lyricRes.snappedCues).toBe(2);
    const cue0 = lyricRes.project.storyboard.shots[0]!.subtitleCues![0]!;
    // 0.50s * 24 = 12f -> snaps to beat 10 -> leadFrames -2 => 8f
    expect(cue0.startFrame).toBe(8);

    // Verify music_preserve uses transparent limiter instead of -14 LUFS loudnorm
    const muxArgs = buildMuxAudioArgs({
      source: "in.mp4",
      destination: "out.mp4",
      clips: [{ kind: "bgm", assetId: "bgm-main", startFrame: 0, durationInFrames: 96, volume: 1 }],
      resolveAsset: () => wavPath,
      fps: 24,
      durationInFrames: 96,
      normalizeLoudness: true,
      audioMasteringMode: "music_preserve",
    });
    const filterArg = muxArgs[muxArgs.indexOf("-filter_complex") + 1]!;
    expect(filterArg).toContain("alimiter=limit=0.84:attack=2:release=40:level=disabled[audio]");
    expect(filterArg).not.toContain("loudnorm=I=-14");
  });

  it("enforces 0-3s opening plan, independent depth+light, angle coverage, near-uniform pacing, beat alignment, and non-destructive compiler trimming", () => {
    const sb: Storyboard = StoryboardSchema.parse({
      title: "小镇姑娘 · 154 BPM · 扩散版",
      category: "music_video",
      fps: 24,
      timingMode: "music_beats",
      beatBpm: 154,
      beatFrames: [1, 10, 20, 29, 38, 48, 57, 66, 76, 85, 95, 104, 113, 123, 132, 141],
      openingPlan: {
        focalSubject: "Boy on bench",
        firstReadableFrame: 18,
        openingBeatHitFrame: 48,
        titlePolicy: "clean",
      },
      musicSections: [
        { id: "sec-1", role: "verse", startFrame: 0, endFrame: 140, targetEnergy: 3 },
        { id: "sec-2", role: "drop", startFrame: 140, endFrame: 360, targetEnergy: 5 },
      ],
      shots: [70, 71, 72, 69, 73].map((dur, i) => ({
        id: `d0${i + 1}`,
        title: `Shot ${i + 1}`,
        durationInFrames: dur,
        kind: "custom",
        customFile: `shots/d0${i + 1}.tsx`,
        transition: "cut",
        visualDriver: "diffusion_i2v",
        cameraAngle: "eye_level",
        shotScale: "wide",
        lightingMood: "dusk neon",
        sectionId: i < 2 ? "sec-1" : "sec-2",
        sectionRole: i < 2 ? "verse" : "drop",
        props: {},
      })),
    });

    const advisories = analyzeStoryboardDirection(sb);
    const codes = new Set(advisories.map((a) => a.code));
    expect(codes.has("weak_opening_plan")).toBe(true);
    expect(codes.has("missing_opening_hook")).toBe(true);
    expect(codes.has("thin_scene_detail")).toBe(true); // generic lightingMood alone no longer hides missing fg/mg/bg!
    expect(codes.has("monotonous_camera_angle")).toBe(true);
    expect(codes.has("robotic_uniform_durations")).toBe(true); // near-uniform CV < 8% caught!
    expect(codes.has("beat_cut_misaligned")).toBe(true);
    expect(codes.has("visual_bible_unlocked")).toBe(true);

    // Bridge preserves frame-exact fields & musical context
    const { bible, spec } = storyboardToVideoPromptSpec(sb);
    expect(spec.category).toBe("music_video");
    expect(spec.beatBpm).toBe(154);
    expect(spec.openingPlan?.focalSubject).toBe("Boy on bench");
    expect(spec.shots[0]?.startFrame).toBe(0);
    expect(spec.shots[0]?.durationInFrames).toBe(70);
    expect(spec.shots[0]?.sectionRole).toBe("verse");
    expect(spec.shots[0]?.audioIntent).toContain("154 BPM");

    // All-eye-level sequence fails camera_angles dimension floor (< 40) unless singleViewStyle=true
    const auditReport = evaluateMetaPromptEnrichment(spec, bible);
    const angleDim = auditReport.dimensions.find((d) => d.dimension === "camera_angles")!;
    expect(angleDim.score).toBeLessThan(40);
    const gate = evaluatePromptGate(auditReport);
    expect(gate.blockingDimensions).toContain("camera_angles");

    // Compiler preserves opening contract & Shot 1 even under tight char limit, emitting SHOT_SEQUENCE_TRIMMED
    const verboseSpec = {
      ...spec,
      shots: spec.shots.map((s) => ({
        ...s,
        action: `${s.id} detailed choreography `.repeat(15),
      })),
    };
    const compiled = compilePromptSpec(verboseSpec, {
      bible,
      target: {
        domain: "video",
        providerId: "tight-mock",
        promptCharLimit: 950,
        negativeCharLimit: 300,
        supportsNativeAudio: false,
        deindexRequired: false,
        supportsExactTypography: false,
        preferredLanguage: "en",
        acceptedInputs: ["text"],
        supportedRefRoles: [],
      },
    });
    expect(compiled.positivePrompt).toContain("## Opening & Beat Contract");
    expect(compiled.positivePrompt).toContain("## Shot 1/5: d01");
    expect(compiled.adaptationsApplied).toContain("shot_sequence_budget_trimmed");
    expect(compiled.lintIssues.some((i) => i.code === "SHOT_SEQUENCE_TRIMMED")).toBe(true);
  });

  it("locks VisualBible, auto-inherits into shot anchor generation, chains tail anchors, and strictly forbids silent T2V downgrade", async () => {
    const dir = makeTempDir("vc-p0-bible-");
    const workspace = new VideoWorkspace(path.join(dir, "data"));
    const projectDir = path.join(dir, "diff-proj");
    const created = workspace.createProject({
      id: "mv-diff-lock",
      name: "Locked MV",
      category: "music_video",
      fps: 24,
      projectDir,
    });
    workspace.updateStoryboard(created.id, {
      ...created.storyboard,
      shots: [
        {
          id: "d01",
          title: "Bench",
          durationInFrames: 72,
          kind: "custom",
          customFile: "shots/d01.tsx",
          transition: "cut",
          visualDriver: "diffusion_i2v",
          props: {},
        },
        {
          id: "d02",
          title: "Train",
          durationInFrames: 72,
          kind: "custom",
          customFile: "shots/d02.tsx",
          transition: "cut",
          visualDriver: "diffusion_i2v",
          props: {},
        },
      ],
    });

    const idPng = path.join(dir, "protagonist.png");
    const stylePng = path.join(dir, "world.png");
    makeColorPng(idPng, "0xd87344");
    makeColorPng(stylePng, "0x24224b");

    const idRef = importReference(workspace, created.id, {
      sourcePath: idPng,
      scope: "project",
      role: "identity_truth",
    });
    const styleRef = importReference(workspace, created.id, {
      sourcePath: stylePng,
      scope: "project",
      role: "style_reference",
    });

    const locked = lockVisualBible(workspace, created.id, {
      characterDescription: "Black-haired boy in terracotta coat and cream wool scarf",
      worldStyleNotes: "Twilight railway watercolor anime with warm tungsten halation",
    });
    expect(locked.visualBibleLock.locked).toBe(true);
    expect(locked.visualBibleLock.identityTruthRefId).toBe(idRef.id);
    expect(locked.visualBibleLock.styleReferenceRefId).toBe(styleRef.id);
    expect(locked.visualBibleLock.allowUnanchoredT2v).toBe(false);

    // Shot-scoped generation auto-inherits BOTH locked references + [VisualBibleLock] prompt cue
    const prepared = prepareReferenceGeneration(
      workspace,
      created.id,
      workspace.loadProject(created.id),
      {
        scope: "shot",
        shotId: "d01",
        role: "first_frame",
        prompt: "Boy looking up at glowing station clock",
      },
      repoRoot,
    );
    expect(prepared.resolvedReferenceImages.map((r) => r.role)).toEqual(
      expect.arrayContaining(["identity_truth", "style_reference"]),
    );
    expect(prepared.prompt).toContain("[VisualBibleLock]");

    // Anchor chaining extracts tail frame from shot 1 video clip and binds shot 2 referenceId
    const clipPath = path.join(dir, "d01_clip.mp4");
    makeSyntheticVideo(clipPath, "testsrc=size=160x90:rate=24", 2, 24);
    const { asset: clipAsset } = workspace.registerAssetFromFile(created.id, clipPath, {
      kind: "video",
      id: "clip-01",
    });
    workspace.upsertShot(created.id, {
      ...workspace.loadProject(created.id).storyboard.shots[0]!,
      props: { videoAssetId: clipAsset.id },
    });
    const chained = await chainShotAnchor(workspace, created.id, {
      sourceShotId: "d01",
      targetShotId: "d02",
    });
    expect(chained.reference.role).toBe("first_frame");
    expect(chained.reference.shotId).toBe("d02");
    expect(workspace.loadProject(created.id).storyboard.shots[1]?.referenceId).toBe(
      chained.reference.id,
    );

    // resolveEffectiveDiffusionParams with forbidT2vDowngrade NEVER drops i2v to t2v
    const mockProvider = VideoProviderPluginSchema.parse({
      id: "mock-video",
      name: "Mock Video",
      kind: "http_api",
      enabled: true,
      modes: ["t2v", "i2v", "first_last"],
    });
    const resolved = resolveEffectiveDiffusionParams({
      provider: mockProvider,
      defaults: {
        schemaVersion: 1,
        revision: 1,
        updatedAt: new Date().toISOString(),
        activeVideoProviderId: "mock-video",
        imageProviders: {},
        videoProviders: {
          "mock-video": {
            params: { mode: "i2v" },
            fieldMeta: {},
            updatedAt: new Date().toISOString(),
          },
        },
      },
      availableRefRoles: [],
      allowModeFallback: true,
      forbidT2vDowngrade: true,
    });
    expect(resolved.resolvedMode).toBe("i2v");

    // assertNoSilentT2vDowngrade throws AnchorRequiredError when VisualBibleLock is active
    let caught: unknown;
    try {
      assertNoSilentT2vDowngrade({
        shotId: "d01",
        requestedMode: "t2v",
        resolvedMode: "t2v",
        shotVisualDriver: "diffusion_i2v",
        visualBibleLock: locked.visualBibleLock,
        availableRefRoles: [],
        allowUnanchoredT2v: true, // locked VisualBible still forbids unanchored t2v!
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AnchorRequiredError);
    const envelope = formatMcpErrorEnvelope(caught, "media_produce");
    expect(envelope.code).toBe("ANCHOR_REQUIRED_NO_SILENT_T2V");
    expect(envelope.details?.visualBibleLocked).toBe(true);
    expect(Array.isArray(envelope.details?.suggestedActions)).toBe(true);

    // End-to-end MCP test: media_produce(diffusion_video) blocks t2v on VisualBible-locked project
    const cfgFile = path.join(dir, "resources/registry/agentforge.resources.json");
    const baseCfg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "resources/registry/agentforge.resources.json"), "utf8"),
    );
    baseCfg.resources.push({
      id: "mock-enabled-video",
      name: "Mock Enabled Video",
      adapterId: "http_protocol_video",
      enabled: true,
      tags: [
        "category:video_provider",
        "domain:video",
        "capability:t2v",
        "capability:i2v",
        "transport:http_api",
      ],
      binding: { kind: "http_api", baseUrlEnv: "MOCK_URL", apiKeyEnv: "MOCK_KEY" },
      config: { kind: "http_api", modes: ["t2v", "i2v"], defaultModel: "mock-v1" },
    });
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgFile, JSON.stringify(baseCfg, null, 2));
    const { server } = createMediaMcpServer({
      repoRoot,
      dataRoot: path.join(dir, "data"),
      legacyPluginsConfigPath: cfgFile,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p0-test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const callRes = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "diffusion_video",
          projectId: created.id,
          shotId: "d01",
          providerId: "mock-enabled-video",
          mode: "t2v",
          prompt: "Unanchored shot should be rejected",
        },
      });
      expect(callRes.isError).toBe(true);
      const textContent =
        (callRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      const parsed = JSON.parse(textContent) as { ok: boolean; code: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.code).toBe("ANCHOR_REQUIRED_NO_SILENT_T2V");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("measures opening_hook_activity on real FFmpeg videos and evaluates beat_cut_alignment accuracy", () => {
    const dir = makeTempDir("vc-p0-qc-");
    const blackVid = path.join(dir, "black_open.mp4");
    const activeVid = path.join(dir, "active_open.mp4");
    makeSyntheticVideo(blackVid, "color=c=black:s=160x90:r=24", 3, 24);
    makeSyntheticVideo(activeVid, "testsrc2=size=160x90:rate=24", 3, 24);

    const blackMetrics = measureOpeningHookActivity(blackVid, 3, 24);
    expect(blackMetrics.opening1sBlackRatio).toBeGreaterThan(0.9);
    expect(blackMetrics.maxStillRunSec).toBeGreaterThanOrEqual(1.5);

    const activeMetrics = measureOpeningHookActivity(activeVid, 3, 24);
    expect(activeMetrics.opening1sBlackRatio).toBeLessThan(0.25);
    expect(activeMetrics.opening3sMeanDelta).toBeGreaterThan(2);
    expect(activeMetrics.maxStillRunSec).toBeLessThan(1.5);

    const alignedSb = StoryboardSchema.parse({
      title: "Aligned MV",
      category: "music_video",
      fps: 24,
      timingMode: "music_beats",
      beatFrames: [0, 24, 48, 72, 96, 120],
      shots: [
        {
          id: "s1",
          title: "A",
          durationInFrames: 48,
          kind: "custom",
          customFile: "shots/s1.tsx",
          transition: "cut",
          props: {},
        },
        {
          id: "s2",
          title: "B",
          durationInFrames: 48,
          kind: "custom",
          customFile: "shots/s2.tsx",
          transition: "cut",
          props: {},
        },
        {
          id: "s3",
          title: "C",
          durationInFrames: 24,
          kind: "custom",
          customFile: "shots/s3.tsx",
          transition: "cut",
          props: {},
        },
      ],
    });
    const aligned = evaluateBeatCutAlignment(alignedSb)!;
    expect(aligned.passed).toBe(true);
    expect(aligned.medianErrorMs).toBe(0);

    const offBeatSb = StoryboardSchema.parse({
      ...alignedSb,
      shots: [
        {
          id: "s1",
          title: "A",
          durationInFrames: 36,
          kind: "custom",
          customFile: "shots/s1.tsx",
          transition: "cut",
          props: {},
        },
        {
          id: "s2",
          title: "B",
          durationInFrames: 24,
          kind: "custom",
          customFile: "shots/s2.tsx",
          transition: "cut",
          props: {},
        },
        {
          id: "s3",
          title: "C",
          durationInFrames: 60,
          kind: "custom",
          customFile: "shots/s3.tsx",
          transition: "cut",
          props: {},
        },
      ],
    });
    const misaligned = evaluateBeatCutAlignment(offBeatSb)!;
    expect(misaligned.passed).toBe(false);
    expect(misaligned.medianErrorMs).toBeGreaterThan(400);
  });
});
