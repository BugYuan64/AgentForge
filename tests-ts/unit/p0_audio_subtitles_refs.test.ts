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
  analyzeAudioTrack,
  generateDeterministicWav,
  listAvailableTtsVoices,
  syncAudioTimeline,
  type TtsProvider,
  type TtsSynthesizeOptions,
  transcodeAudioBufferToWav,
} from "../../domains/video/src/shared/audio.js";
import {
  DEFAULT_EMPHASIS_PALETTE,
  mapMarkupToCaptions,
  parseSubtitleMarkup,
  StoryboardSchema,
  stripSubtitleMarkup,
} from "../../domains/video/src/shared/contracts/index.js";
import { buildDefaultPluginRegistry } from "../../domains/video/src/shared/pluginRegistry.js";
import {
  executeReferenceGenerationNode,
  importReference,
  promoteReferenceToAsset,
} from "../../domains/video/src/shared/reference.js";
import { compareShotWithReference } from "../../domains/video/src/shared/visualCompare.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  buildMuxAudioArgs,
  collectAudioClips,
  planRenderSegments,
} from "../../domains/video/src/video-code/renderer.js";
import { prepareIsolatedWorkerBundle } from "../../domains/video/src/workers/injector.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, "vc-p0-suite-"));
  tempDirs.push(dir);
  return dir;
}

function makeSolidPng(outPath: string, color = "0x243b55"): void {
  execFileSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=1`, "-frames:v", "1", outPath],
    { windowsHide: true, stdio: "ignore" },
  );
}

/** Synthesizes a 5-second rhythmic beat track with an explicit 0.8s quiet break and loud drop. */
function makeRhythmicWav(outPath: string): void {
  const sampleRate = 24_000;
  const durationSec = 5.0;
  const totalSamples = Math.round(sampleRate * durationSec);
  const dataBytes = totalSamples * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);

  const beatTimes = [0.25, 0.75, 1.25, 1.75, 3.2, 3.7, 4.2, 4.7];
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    let amp = 0;
    // Intentional quiet valley between 2.1s and 3.0s for silence + drop detection
    if (t < 2.1 || t >= 3.0) {
      for (const bt of beatTimes) {
        const dt = t - bt;
        if (dt >= 0 && dt < 0.14) {
          const gain = bt >= 3.0 ? 0.85 : 0.45;
          amp += gain * Math.exp(-dt * 24) * Math.sin(2 * Math.PI * 140 * dt);
        }
      }
      if (t >= 3.0) {
        amp += 0.25 * Math.sin(2 * Math.PI * 220 * t);
      }
    }
    const sample = Math.max(-32767, Math.min(32767, Math.round(amp * 32767)));
    wav.writeInt16LE(sample, 44 + i * 2);
  }
  fs.writeFileSync(outPath, wav);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("P0 Subtitle Markup, Pre-Import References, Audio Beats, Multi-Voice TTS & Scale-Safe Mix", () => {
  it("parses inline multi-color subtitle markup, strips cleanly for TTS, and maps colors onto word captions", () => {
    const raw = "赢家：[gold:他]，也只能[danger:赌]一次[#FF6B35:命运]";
    const spans = parseSubtitleMarkup(raw);
    expect(spans).toEqual([
      { text: "赢家：" },
      { text: "他", tone: "gold", color: DEFAULT_EMPHASIS_PALETTE.gold, bold: true },
      { text: "，也只能" },
      { text: "赌", tone: "danger", color: DEFAULT_EMPHASIS_PALETTE.danger, bold: true },
      { text: "一次" },
      { text: "命运", color: "#FF6B35", bold: true },
    ]);
    expect(stripSubtitleMarkup(raw)).toBe("赢家：他，也只能赌一次命运");
    expect(parseSubtitleMarkup("纯文本无标记")).toEqual([{ text: "纯文本无标记" }]);

    const mapped = mapMarkupToCaptions(raw, [
      { text: "赢家：", startMs: 0, endMs: 400 },
      { text: " 他", startMs: 400, endMs: 700 },
      { text: " 赌", startMs: 700, endMs: 1000 },
      { text: " 命运", startMs: 1000, endMs: 1400 },
    ]);
    expect(mapped[0]?.color).toBeUndefined();
    expect(mapped[1]?.color).toBe(DEFAULT_EMPHASIS_PALETTE.gold);
    expect(mapped[2]?.color).toBe(DEFAULT_EMPHASIS_PALETTE.danger);
    expect(mapped[3]?.color).toBe("#FF6B35");
  });

  it("supports project-scoped references before shot binding, referenceId resolution, visual compare, and worker manifest staging", async () => {
    const dataRoot = makeTempRoot();
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({
      id: "pre-ref-proj",
      name: "Pre Ref Proj",
      templateId: "tpl-motion-poster",
    });
    ws.updateStoryboard(
      "pre-ref-proj",
      {
        ...project.storyboard,
        styleBible: {
          palette: ["#F5E6C8", "#1C1612", "#D97724"],
          accentRule: "Papyrus ochre with single vermilion highlight",
        },
      },
      project.revision,
    );

    const refPng = path.join(dataRoot, "world-anchor.png");
    makeSolidPng(refPng, "0xd97724");

    // 1. Import project-level reference with NO shotId
    const projectRef = importReference(ws, "pre-ref-proj", {
      scope: "project",
      sourcePath: refPng,
      role: "style_reference",
      notes: "Warm papyrus world texture",
    });
    expect(projectRef.scope).toBe("project");
    expect(projectRef.shotId).toBeUndefined();
    expect(projectRef.relativePath).toMatch(/^references\/_project\//);

    // 2. Promoting project ref with bindToShotProp requires targetShotId; without bindToShotProp succeeds directly
    expect(() =>
      promoteReferenceToAsset(ws, "pre-ref-proj", projectRef.id, { bindToShotProp: "auto" }),
    ).toThrow(/targetShotId/i);
    const promoted = promoteReferenceToAsset(ws, "pre-ref-proj", projectRef.id, {
      assetId: "world-bg",
    });
    expect(promoted.asset.id).toBe("world-bg");

    // 3. generate_reference resolves referenceId from project.references cleanly
    const registry = buildDefaultPluginRegistry(repoRoot);
    const firstShotId = ws.loadProject("pre-ref-proj").storyboard.shots[0]!.id;
    const delegation = await executeReferenceGenerationNode(ws, registry, "pre-ref-proj", {
      shotId: firstShotId,
      providerId: "external-brain-image-gen",
      blueprint: {
        track: "static_visual",
        subjectTruth: "ancient Egyptian sun dial resting on sandstone ledge",
        referenceImages: [{ referenceId: projectRef.id, role: "style_reference" }],
        textPolicy: "no_text_in_image",
        targetModelMode: "image_t2i",
      },
    });
    expect(delegation.status).toBe("delegate_to_brain");
    if (delegation.status === "delegate_to_brain") {
      expect(delegation.appliedReferences).toHaveLength(1);
      expect(delegation.appliedReferences?.[0]?.role).toBe("style_reference");
    }

    // 4. compareShotWithReference works against project-scoped reference
    const mockStillPath = path.join(
      ws.getProjectPaths("pre-ref-proj").projectDir,
      "renders/stills/mock.png",
    );
    fs.mkdirSync(path.dirname(mockStillPath), { recursive: true });
    makeSolidPng(mockStillPath, "0xc96a20");
    const cmp = await compareShotWithReference(
      ws,
      {
        renderShotStill: async () => ({
          absolutePath: mockStillPath,
          artifact: {
            renderId: "still-1",
            kind: "shot_still",
            shotId: firstShotId,
            frame: 0,
            relativePath: "renders/stills/mock.png",
            sha256: "a".repeat(64),
            bytes: fs.statSync(mockStillPath).size,
            durationMs: 10,
            cacheHit: false,
            inputHash: "b".repeat(64),
            width: 320,
            height: 180,
            fps: 30,
            createdAt: new Date().toISOString(),
          },
        }),
      },
      "pre-ref-proj",
      { shotId: firstShotId, referenceId: projectRef.id },
    );
    expect(cmp.comparison.referenceId).toBe(projectRef.id);
    expect(cmp.comparison.metrics.colorHarmonyScore).toBeGreaterThan(50);

    // 5. Worker context bundle stages styleBible + context/references.manifest.json
    const latestProject = ws.loadProject("pre-ref-proj");
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot,
      dataRoot,
      runId: "run-p0-ctx",
      role: "director",
      projectId: "pre-ref-proj",
      project: latestProject,
      projectDir: ws.getProjectPaths("pre-ref-proj").projectDir,
      skills: ["product-promo"],
      taskBrief: "Direct fast-cut storyboard.",
    });
    expect(bundle.referencesManifestPath).toBeDefined();
    const snapshot = JSON.parse(fs.readFileSync(bundle.snapshotPath!, "utf8"));
    expect(snapshot.styleBible?.accentRule).toContain("Papyrus ochre");
    const refManifest = JSON.parse(fs.readFileSync(bundle.referencesManifestPath!, "utf8"));
    expect(refManifest.references).toHaveLength(1);
    expect(refManifest.references[0]?.scope).toBe("project");
  });

  it("analyzes audio beats/drops/silence deterministically, fixes silent-shot 30-frame crushing, strips TTS markup, and transcodes MP3 to WAV", async () => {
    const dataRoot = makeTempRoot();
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "audio-p0", name: "Audio P0", templateId: "tpl-motion-poster" });

    const beatWav = path.join(dataRoot, "rhythm.wav");
    makeRhythmicWav(beatWav);
    ws.registerAssetFromFile("audio-p0", beatWav, {
      id: "bgm-main",
      kind: "audio",
      durationSec: 5.0,
    });
    const hashBeforeAnalysis = ws.computeLiveContentHash("audio-p0");
    const analysis = analyzeAudioTrack(ws, "audio-p0", "bgm-main", { fps: 30 });
    expect(analysis.beatFrames.length).toBeGreaterThanOrEqual(4);
    expect(analysis.estimatedBpm).toBeGreaterThan(50);
    expect(analysis.silenceRanges.length).toBeGreaterThanOrEqual(1);
    expect(
      fs.existsSync(
        path.join(ws.getProjectPaths("audio-p0").projectDir, analysis.analysisRelativePath),
      ),
    ).toBe(true);
    // Audio analysis must not invalidate project contentHash
    expect(ws.computeLiveContentHash("audio-p0")).toBe(hashBeforeAnalysis);

    // Transcode real MP3 buffer to 24kHz mono WAV
    const mp3Path = path.join(dataRoot, "sample.mp3");
    execFileSync(
      "ffmpeg",
      ["-y", "-hide_banner", "-loglevel", "error", "-i", beatWav, "-t", "1", mp3Path],
      { windowsHide: true, stdio: "ignore" },
    );
    const wavFromMp3 = transcodeAudioBufferToWav(fs.readFileSync(mp3Path), "mp3");
    expect(wavFromMp3.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wavFromMp3.toString("ascii", 8, 12)).toBe("WAVE");

    // Verify syncAudioTimeline: strips markup, respects per-shot voiceConfig, preserves silent shot duration
    const p = ws.loadProject("audio-p0");
    const shotA = p.storyboard.shots[0]!;
    const updated = StoryboardSchema.parse({
      ...p.storyboard,
      subtitleStyle: { mode: "cinema_clean", baseColor: "#F8F4EC" },
      shots: [
        {
          ...shotA,
          id: "narrated-shot",
          durationInFrames: 60,
          narrationText: undefined,
          subtitle: "赢家：[gold:他]，绝不[danger:退让]",
          voiceConfig: {
            voice: "zh-CN-YunjianNeural",
            speed: 1.15,
            instructions: "Speak with crisp dramatic tension",
          },
        },
        {
          ...shotA,
          id: "silent-visual",
          title: "Pure Music Visual",
          durationInFrames: 95,
          narrationText: undefined,
          subtitle: undefined,
          subtitleCues: [{ startFrame: 0, endFrame: 45, text: "三百六十五天", kicker: "第 01 天" }],
        },
      ],
    });
    ws.updateStoryboard("audio-p0", updated, p.revision);

    const calls: Array<{ text: string; options?: TtsSynthesizeOptions }> = [];
    const spyProvider: TtsProvider = {
      name: "spy-tts",
      async synthesize(text, options) {
        calls.push({ text, options });
        return { wavBuffer: generateDeterministicWav({ durationSec: 1.5 }), durationSec: 1.5 };
      },
    };
    const synced = await syncAudioTimeline(ws, "audio-p0", {
      ttsProvider: spyProvider,
      generateCaptions: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toBe("赢家：他，绝不退让");
    expect(calls[0]?.options?.voice).toBe("zh-CN-YunjianNeural");
    expect(calls[0]?.options?.speed).toBe(1.15);
    expect(calls[0]?.options?.instructions).toBe("Speak with crisp dramatic tension");

    // Silent visual shot MUST preserve its 95 frames instead of being crushed to 30!
    const silentAfter = synced.project.storyboard.shots.find((s) => s.id === "silent-visual");
    expect(silentAfter?.durationInFrames).toBe(95);

    // Captions JSON carries semantic color from inline markup
    const narratedAfter = synced.project.storyboard.shots.find((s) => s.id === "narrated-shot");
    expect(narratedAfter?.captionAssetId).toBeDefined();
    const capPath = ws.resolveAssetAbsolutePath("audio-p0", narratedAfter!.captionAssetId!);
    const capJson = JSON.parse(fs.readFileSync(capPath, "utf8")) as {
      captions: Array<{ text: string; color?: string }>;
    };
    expect(capJson.captions.some((c) => c.color === DEFAULT_EMPHASIS_PALETTE.gold)).toBe(true);
  });

  it("protects musicTracks from pruning, builds multi-band ducking + filterScriptPath + asplit, chunks >24 shots, and exposes MCP tools/resources", async () => {
    const dataRoot = makeTempRoot();
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "scale-p0", name: "Scale P0", templateId: "tpl-motion-poster" });

    const bgmFile = path.join(dataRoot, "bgm.wav");
    const sfxFile = path.join(dataRoot, "hit.wav");
    fs.writeFileSync(bgmFile, generateDeterministicWav({ durationSec: 4 }));
    fs.writeFileSync(sfxFile, generateDeterministicWav({ durationSec: 0.3, frequencyHz: 440 }));
    ws.registerAssetFromFile("scale-p0", bgmFile, { id: "track-a", kind: "audio", durationSec: 4 });
    ws.registerAssetFromFile("scale-p0", sfxFile, {
      id: "sfx-hit",
      kind: "audio",
      durationSec: 0.3,
    });

    const p = ws.loadProject("scale-p0");
    const baseShot = p.storyboard.shots[0]!;
    const manyShots = Array.from({ length: 36 }, (_, idx) => ({
      ...baseShot,
      id: `cut-${String(idx + 1).padStart(2, "0")}`,
      title: `Cut ${idx + 1}`,
      durationInFrames: 30,
      transition: "cut" as const,
      sceneGroup: idx < 18 ? "act-1" : "act-2",
      shotScale: idx % 2 === 0 ? ("closeup" as const) : ("wide" as const),
      beatIntent: idx === 0 ? ("hook" as const) : idx === 24 ? ("drop" as const) : undefined,
    }));
    const manySfx = Array.from({ length: 24 }, (_, idx) => ({
      assetId: "sfx-hit",
      frame: idx * 30 + 5,
      volume: 0.7,
    }));
    ws.updateStoryboard(
      "scale-p0",
      StoryboardSchema.parse({
        ...p.storyboard,
        musicTracks: [
          {
            id: "intro-bgm",
            assetId: "track-a",
            startFrame: 0,
            endFrame: 900,
            volume: 0.25,
            fadeInFrames: 15,
            fadeOutFrames: 30,
            loop: true,
          },
        ],
        audioDuckingCues: [{ startFrame: 300, endFrame: 390, gainDb: -45 }],
        sfxCues: manySfx,
        shots: manyShots,
      }),
      p.revision,
    );

    // 1. pruneUnusedAssets must NOT delete musicTracks assetId
    const refs = ws.listReferencedAssetIds("scale-p0");
    expect(refs.has("track-a")).toBe(true);
    expect(refs.has("sfx-hit")).toBe(true);

    // 2. Chunked segmented rendering coalesces 36 cut shots into far fewer segments
    const latest = ws.loadProject("scale-p0");
    const segments = planRenderSegments(latest.storyboard);
    expect(segments.length).toBeLessThan(10);
    expect(segments.reduce((sum, s) => sum + s.frameCount, 0)).toBe(36 * 30);

    // 3. Multi-track + ducking cue + deduplicated asplit + filterScriptPath
    const clips = collectAudioClips(latest);
    const filterScriptPath = path.join(dataRoot, "mux.filter");
    const args = buildMuxAudioArgs({
      source: path.join(dataRoot, "in.mp4"),
      destination: path.join(dataRoot, "out.mp4"),
      clips,
      resolveAsset: (id) => ws.resolveAssetAbsolutePath("scale-p0", id),
      fps: 30,
      durationInFrames: 36 * 30,
      filterScriptPath,
    });
    expect(args.includes("-/filter_complex") || args.includes("-filter_complex_script")).toBe(true);
    expect(args).toContain(filterScriptPath);
    const filterText = fs.readFileSync(filterScriptPath, "utf8");
    expect(filterText).toContain("asplit=");
    expect(filterText).toContain("afade=t=in");
    expect(filterText).toContain("between(t,");

    // 4. MCP surface: audio_manage(analyze) + videocreator://tts-voices + project-scoped reference_manage(import)
    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p0-mcp-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const voicesRes = await client.readResource({ uri: "videocreator://tts-voices" });
      const voicesJson = JSON.parse((voicesRes.contents[0] as { text: string }).text);
      expect(voicesJson.edgeTts.length).toBeGreaterThanOrEqual(5);
      expect(listAvailableTtsVoices().openaiCompatible).toContain("alloy");

      const analyzeRes = await client.callTool({
        name: "audio_manage",
        arguments: { action: "analyze", projectId: "scale-p0", assetId: "track-a" },
      });
      expect(analyzeRes.isError).not.toBe(true);
      const analyzed = JSON.parse((analyzeRes.content as Array<{ text: string }>)[0]!.text);
      expect(analyzed.assetId).toBe("track-a");
      expect(analyzed.durationSec).toBeGreaterThan(3);

      const refPng = path.join(dataRoot, "mcp-ref.png");
      makeSolidPng(refPng, "0x112233");
      const impRes = await client.callTool({
        name: "reference_manage",
        arguments: {
          action: "import",
          projectId: "scale-p0",
          scope: "project",
          sourcePath: refPng,
          role: "identity_truth",
        },
      });
      expect(impRes.isError).not.toBe(true);
      const impJson = JSON.parse((impRes.content as Array<{ text: string }>)[0]!.text);
      expect(impJson.scope).toBe("project");
      expect(impJson.role).toBe("identity_truth");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
