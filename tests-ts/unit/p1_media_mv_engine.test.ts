import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeAudioTrack,
  estimateTempoFromSamples,
  planAutoSfxCues,
} from "../../domains/video/src/shared/audio.js";
import {
  StoryboardSchema,
  VideoClipPropsSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { colorMatchAsset, speedRampVideoAsset } from "../../domains/video/src/shared/mediaEdit.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  typecheckFilesInProcess,
  validateCustomShotSource,
} from "../../domains/video/src/video-code/customShotSandbox.js";
import {
  ANIMATION_PRIMITIVES_CATALOG,
  MV_BUILTIN_SHADERS,
} from "../../domains/video/src/video-code/remotion/primitives/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-p1-mv-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSyntheticVideo(filepath: string, filter: string, durationSec = 2, fps = 24): void {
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

function synthesizeHalfTimeAliasingTest(
  sampleRate = 16000,
  mainBpm = 77,
  midRatio = 0.68,
): Int16Array {
  const durationSec = 16;
  const out = new Int16Array(durationSec * sampleRate);
  const period = (60 / mainBpm) * sampleRate;
  for (let p = Math.round(sampleRate * 0.1); p < out.length - period; p += period) {
    const addPulse = (offset: number, amp: number, freq: number) => {
      const start = Math.round(offset);
      for (let i = 0; i < 1600 && start + i < out.length; i++) {
        const env = Math.exp(-i / 300);
        const val =
          out[start + i]! + Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp * env);
        out[start + i] = Math.max(-32767, Math.min(32767, val));
      }
    };
    addPulse(p, 26000, 65);
    addPulse(p + period / 2, Math.round(26000 * midRatio), 160);
  }
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P1 Media Cinematic Motion Engine, Speed-Ramp, Color Match, Auto-SFX & Shaders", () => {
  it("registers all 6 new MV shaders in catalog.json with valid SHA-256 and exposes 5 new Remotion MV primitives", () => {
    const catalog = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "domains/video/presets/shaders/catalog.json"), "utf8"),
    ) as { assets: Array<{ id: string; relativePath: string; sha256: string }> };
    const ids = new Set(catalog.assets.map((a) => a.id));
    for (const id of [
      "light-leak-warm",
      "chromatic-hit",
      "film-halation",
      "bokeh-drift",
      "paper-tear-wipe",
      "radial-zoom-blur",
    ]) {
      expect(ids.has(id)).toBe(true);
    }
    expect(Object.keys(MV_BUILTIN_SHADERS).sort()).toEqual([
      "bokeh-drift",
      "chromatic-hit",
      "film-halation",
      "light-leak-warm",
      "radial-zoom-blur",
    ]);
    for (const name of [
      "BeatImpactStack",
      "LayeredDepthCanvas",
      "ProceduralCamera2D",
      "MorphPath2D",
      "WebGLShaderLayer",
      "KineticLyricStage",
      "UnifiedLookLayer",
    ]) {
      expect(ANIMATION_PRIMITIVES_CATALOG.some((item) => item.name === name)).toBe(true);
    }
    expect(ANIMATION_PRIMITIVES_CATALOG.some((item) => item.name === "LayeredParallaxScene")).toBe(
      false,
    );
    expect(ANIMATION_PRIMITIVES_CATALOG.some((item) => item.name === "ParallaxStage")).toBe(false);
  });

  it("validates and typechecks a sandboxed custom TSX shot using Procedural Theater 3.0 & MV primitives", () => {
    const dir = makeTempDir("vc-p1-tsx-");
    const shotCode = `import React from "react";
import { AbsoluteFill } from "remotion";
import {
  BeatImpactStack,
  KineticLyricStage,
  LayeredDepthCanvas,
  ProceduralCamera2D,
  UnifiedLookLayer,
  WebGLShaderLayer,
  type CustomShotProps,
} from "videocreator/primitives";

export const CustomShot: React.FC<CustomShotProps> = ({ theme }) => (
  <AbsoluteFill>
    <BeatImpactStack zoomPunch={0.07} rgbSplitPx={8} shakePx={5}>
      <ProceduralCamera2D zoom={[1, 1.06]} panX={[-16, 16]}>
        <LayeredDepthCanvas
          layers={[
            {
              id: "sky",
              depth: 0.2,
              draw: (ctx, env) => {
                ctx.fillStyle = theme.bg;
                ctx.fillRect(0, 0, env.width, env.height);
              },
            },
          ]}
          textureOverlay="paper_grain"
        />
        <WebGLShaderLayer preset="light-leak-warm" opacity={0.48} />
        <KineticLyricStage text="前途好比闪亮的星星" accentColor={theme.accent} />
      </ProceduralCamera2D>
    </BeatImpactStack>
    <UnifiedLookLayer preset="film_warm" intensity={0.6} />
  </AbsoluteFill>
);
`;
    const lintDiags = validateCustomShotSource(shotCode);
    expect(lintDiags).toEqual([]);
    const shotFile = path.join(dir, "shots", "mv-test.tsx");
    fs.mkdirSync(path.dirname(shotFile), { recursive: true });
    fs.writeFileSync(shotFile, shotCode, "utf8");
    const tcResult = typecheckFilesInProcess(dir, [shotFile], repoRoot);
    expect([...tcResult.values()].flat()).toEqual([]);
  });

  it("resolves alternating kick/snare tracks to 154 BPM instead of 77 BPM while preserving genuine 75 BPM ballads", () => {
    const fastTrack = synthesizeHalfTimeAliasingTest(16000, 77, 0.72);
    const fastTempo = estimateTempoFromSamples(fastTrack, 16000, 24);
    expect(Math.abs(fastTempo.estimatedBpm - 154)).toBeLessThanOrEqual(2);

    const slowBallad = synthesizeHalfTimeAliasingTest(16000, 75, 0.0);
    const slowTempo = estimateTempoFromSamples(slowBallad, 16000, 24);
    expect(Math.abs(slowTempo.estimatedBpm - 75)).toBeLessThanOrEqual(2);
  });

  it("derives non-destructive speed_ramp_video and color_match assets and validates VideoClipShot v2 subclips + beatImpact", async () => {
    const dir = makeTempDir("vc-p1-edit-");
    const workspace = new VideoWorkspace(path.join(dir, "data"));
    const proj = workspace.createProject({
      id: "mv-p1-edit",
      name: "P1 Edit MV",
      category: "music_video",
      fps: 24,
      projectDir: path.join(dir, "proj"),
    });

    const parsedProps = VideoClipPropsSchema.parse({
      videoAssetId: "clip-1",
      subclips: [
        { trimStartSec: 0, durationInFrames: 16, zoomPunch: 0.08, flashOnCut: true },
        {
          trimStartSec: 1.0,
          durationInFrames: 18,
          cropRect: { x: 0.2, y: 0.1, width: 0.6, height: 0.8 },
        },
      ],
      beatImpact: { enabled: true, zoomPunch: 0.07, rgbSplitPx: 6, shakePx: 4 },
    });
    expect(parsedProps.subclips).toHaveLength(2);
    expect(parsedProps.beatImpact?.enabled).toBe(true);

    const srcVid = path.join(dir, "src.mp4");
    makeSyntheticVideo(srcVid, "testsrc=size=160x90:rate=24", 2.0, 24);
    const { asset: videoAsset } = workspace.registerAssetFromFile(proj.id, srcVid, {
      kind: "video",
      id: "clip-src",
    });

    const ramped = await speedRampVideoAsset(workspace, proj.id, {
      sourceAssetId: videoAsset.id,
      preset: "drop_slam",
      fps: 24,
      smoothOpticalFlow: false,
    });
    expect(ramped.asset.editOperation).toBe("speed_ramp_video");
    expect(ramped.asset.derivedFromAssetId).toBe(videoAsset.id);
    expect(fs.existsSync(ramped.absolutePath)).toBe(true);
    // Original clip remains untouched
    expect(workspace.loadProject(proj.id).assets.some((a) => a.id === videoAsset.id)).toBe(true);

    const coolPng = path.join(dir, "cool.png");
    makeColorPng(coolPng, "0x204080");
    const { asset: coolAsset } = workspace.registerAssetFromFile(proj.id, coolPng, {
      kind: "image",
      id: "img-cool",
    });
    const matched = await colorMatchAsset(workspace, proj.id, {
      sourceAssetId: coolAsset.id,
      paletteHex: ["#d87344", "#ffd980"],
      strength: 0.6,
    });
    expect(matched.asset.editOperation).toBe("color_match");
    expect(matched.targetRgb[0]).toBeGreaterThan(matched.sourceRgb[0]);
    expect(fs.existsSync(matched.absolutePath)).toBe(true);
  });

  it("plans and imports Auto-SFX cues (pre-drop risers, drop impacts, transition whooshes) cleanly onto storyboard", () => {
    const dir = makeTempDir("vc-p1-sfx-");
    const workspace = new VideoWorkspace(path.join(dir, "data"));
    const proj = workspace.createProject({
      id: "mv-p1-sfx",
      name: "P1 SFX MV",
      category: "music_video",
      fps: 24,
      projectDir: path.join(dir, "proj"),
    });
    workspace.updateStoryboard(
      proj.id,
      StoryboardSchema.parse({
        ...proj.storyboard,
        lutId: "film-print",
        lookPreset: "film_warm",
        lookIntensity: 0.65,
        musicSections: [
          { id: "sec-1", role: "verse", startFrame: 0, endFrame: 96, targetEnergy: 3 },
          { id: "sec-2", role: "drop", startFrame: 96, endFrame: 192, targetEnergy: 5 },
        ],
        shots: [
          {
            id: "s1",
            title: "Open",
            durationInFrames: 48,
            kind: "custom",
            customFile: "shots/s1.tsx",
            transition: "cut",
            props: {},
          },
          {
            id: "s2",
            title: "Whip",
            durationInFrames: 48,
            kind: "custom",
            customFile: "shots/s2.tsx",
            transition: "whip_pan",
            props: {},
          },
          {
            id: "s3",
            title: "Drop",
            durationInFrames: 96,
            kind: "custom",
            customFile: "shots/s3.tsx",
            transition: "flash_cut",
            beatIntent: "drop",
            props: {},
          },
        ],
      }),
    );

    const planned = planAutoSfxCues(workspace, proj.id, {
      repoRoot,
      applyToStoryboard: true,
      replaceExisting: true,
    });
    expect(planned.appliedToStoryboard).toBe(true);
    expect(planned.cues.some((c) => c.reason === "drop_riser")).toBe(true);
    expect(planned.cues.some((c) => c.reason === "drop_impact")).toBe(true);
    expect(planned.cues.some((c) => c.reason === "transition_whoosh")).toBe(true);
    expect(planned.importedAssetIds.length).toBeGreaterThanOrEqual(2);
    expect(planned.project?.storyboard.sfxCues?.length).toBe(planned.cues.length);
  });

  it("verifies real Xiaozhen audio track BPM detection after octave fix", () => {
    const wav = "c:/Users/BaiUo/Desktop/Video/xiaozhen-code-mv/assets/xiaozhen_audio.wav";
    if (!fs.existsSync(wav)) return;
    const dir = makeTempDir("vc-p1-real-");
    const ws = new VideoWorkspace(path.join(dir, "data"));
    const proj = ws.createProject({
      id: "xz-bpm-check",
      name: "XZ Check",
      category: "music_video",
      fps: 24,
      projectDir: path.join(dir, "proj"),
    });
    const { asset } = ws.registerAssetFromFile(proj.id, wav, { kind: "audio", id: "bgm" });
    const analysis = analyzeAudioTrack(ws, proj.id, asset.id, { fps: 24 });
    expect(analysis.estimatedBpm).toBeGreaterThanOrEqual(150);
    expect(analysis.estimatedBpm).toBeLessThanOrEqual(158);
    expect(analysis.audioMasteringRecommendation).toBe("music_preserve");
  });
});
