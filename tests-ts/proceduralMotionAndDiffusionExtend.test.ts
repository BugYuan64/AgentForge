import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaHandlers } from "../domains/media/src/mcp/server.js";
import { StoryboardSchema } from "../domains/media/src/shared/contracts/project.js";
import {
  concatSeamlessVideoClipsAsset,
  speedRampVideoAsset,
} from "../domains/media/src/shared/mediaEdit.js";
import {
  recommendDiffusionExecutionMode,
  storyboardToVideoPromptSpec,
} from "../domains/media/src/shared/promptBridge.js";
import { writeCustomShot } from "../domains/media/src/video-code/customShotSandbox.js";

const REPO_ROOT = path.resolve(".");
const tempDirs: string[] = [];
const closers: Array<() => void> = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (closers.length > 0) {
    try {
      closers.pop()!();
    } catch {
      // Ignore already closed stores.
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  }
});

function makeSyntheticMp4(outPath: string, color: string, durationSec: number): void {
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=320x180:d=${durationSec}:r=24`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      outPath,
    ],
    { windowsHide: true, stdio: "ignore" },
  );
}

describe("Procedural Motion Primitives 2.0 & Diffusion Long/Short-Shot Mechanics", () => {
  it("validates and typechecks a custom TSX shot using all 6 pure-code procedural primitives", async () => {
    const root = makeTmp("af-proc-shot-");
    const ctx = createMediaHandlers({ repoRoot: REPO_ROOT, dataRoot: path.join(root, "data") });
    closers.push(ctx.close);
    const projDir = path.join(root, "proj");
    const created = ctx.workspace.createProject({
      id: "proc-sandbox-check",
      projectDir: projDir,
      name: "Procedural Sandbox Check",
      category: "music_video",
      blankCustom: true,
    });
    const tsx = `
import type React from "react";
import {
  BeatChoreographyStage,
  type CustomShotProps,
  EditorialKineticStage,
  GenerativeWorldShader,
  MorphingVectorStage,
  Procedural3DStage,
  ProceduralCanvasStage,
  useShotPhases,
} from "videocreator/primitives";

const PHASES = [
  { id: "enter", startFraction: 0, endFraction: 0.25, easing: "ease_out" as const },
  { id: "develop", startFraction: 0.25, endFraction: 0.7, easing: "ease_in_out" as const },
  { id: "climax", startFraction: 0.7, endFraction: 1, easing: "back_out" as const },
];

export const CustomShot: React.FC<CustomShotProps> = () => {
  const phaseState = useShotPhases(PHASES);
  return (
    <BeatChoreographyStage phases={PHASES}>
      {(s) => (
        <>
          <GenerativeWorldShader
            preset="aurora-silk-flow"
            palette={["#0A0F1F", "#F4C95D", "#4EE2EC"]}
          />
          <ProceduralCanvasStage
            preset="audio_spectrum_ring"
            palette={["#0A0F1F", "#F4C95D", "#4EE2EC"]}
            opacity={0.75}
          />
          <MorphingVectorStage shapes={["circle", "hexagon", "star"]} strokeColor="#F4C95D" />
          <Procedural3DStage
            preset="prism_monoliths"
            palette={["#0A0F1F", "#F4C95D", "#4EE2EC"]}
            backgroundAlpha={0}
          />
          <EditorialKineticStage
            mode="split_mask"
            eyebrow={phaseState.activeId}
            headline={s.activeId.toUpperCase()}
            subline="Zero reference images"
          />
        </>
      )}
    </BeatChoreographyStage>
  );
};
`;
    const res = await writeCustomShot(ctx.workspace, created.id, "shot-01", tsx, {
      repoRoot: REPO_ROOT,
    });
    expect(res.diagnostics).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it("recommends diffusionExecutionMode across short bursts, mid beats, slowmo holds, and chained extensions", () => {
    expect(
      recommendDiffusionExecutionMode({ durationInFrames: 45, visualDriver: "diffusion_i2v" }, 30),
    ).toBe("subclip_burst");
    expect(
      recommendDiffusionExecutionMode({ durationInFrames: 135, visualDriver: "diffusion_i2v" }, 30),
    ).toBe("native_single");
    expect(
      recommendDiffusionExecutionMode(
        { durationInFrames: 210, visualDriver: "diffusion_i2v", rhythmIntent: "breath_hold" },
        30,
        5,
      ),
    ).toBe("speed_ramp_stretch");
    expect(
      recommendDiffusionExecutionMode(
        { durationInFrames: 270, visualDriver: "diffusion_i2v", rhythmIntent: "narrative_flow" },
        30,
        6,
      ),
    ).toBe("chained_extension");
    expect(
      recommendDiffusionExecutionMode({ durationInFrames: 210, visualDriver: "code_motion" }, 30),
    ).toBeUndefined();

    const sb = StoryboardSchema.parse({
      title: "Bridge Propagation Test",
      category: "music_video",
      productionTrack: "code_motion",
      fps: 30,
      shots: [
        {
          id: "s01",
          title: "Long Pure Code Hold",
          durationInFrames: 210,
          kind: "custom",
          customFile: "shots/s01.tsx",
          rhythmIntent: "narrative_flow",
          internalPhases: [
            { label: "a", startFraction: 0, endFraction: 0.5, visualAction: "Build" },
            { label: "b", startFraction: 0.5, endFraction: 1, visualAction: "Resolve" },
          ],
        },
      ],
    });
    const { spec } = storyboardToVideoPromptSpec(sb);
    expect(spec.productionTrack).toBe("code_motion");
    expect(spec.shots[0]?.visualDriver).toBe("code_motion");
    expect(spec.shots[0]?.rhythmIntent).toBe("narrative_flow");
    expect(spec.shots[0]?.internalPhases).toHaveLength(2);
  });

  it("executes real FFmpeg ambient_slowmo stretch and concatSeamlessVideoClipsAsset crossfade stitch", async () => {
    const root = makeTmp("af-diff-long-");
    const ctx = createMediaHandlers({ repoRoot: REPO_ROOT, dataRoot: path.join(root, "data") });
    closers.push(ctx.close);
    const projDir = path.join(root, "proj");
    const created = ctx.workspace.createProject({
      id: "diff-long-test",
      projectDir: projDir,
      name: "Diffusion Long Mechanics",
      category: "music_video",
      blankCustom: true,
    });
    const clipA = path.join(root, "clipA.mp4");
    const clipB = path.join(root, "clipB.mp4");
    makeSyntheticMp4(clipA, "0x102040", 2.0);
    makeSyntheticMp4(clipB, "0x402010", 2.0);

    const regA = ctx.workspace.registerAssetFromFile(created.id, clipA, {
      id: "clip_a",
      kind: "video",
      filename: "clip_a.mp4",
    });
    const regB = ctx.workspace.registerAssetFromFile(created.id, clipB, {
      id: "clip_b",
      kind: "video",
      filename: "clip_b.mp4",
    });

    const slowmo = await speedRampVideoAsset(ctx.workspace, created.id, {
      sourceAssetId: regA.asset.id,
      preset: "ambient_slowmo",
      assetId: "clip_a_slowmo",
    });
    expect(slowmo.asset.durationSec).toBeGreaterThan(2.5);

    const stitched = concatSeamlessVideoClipsAsset(ctx.workspace, created.id, {
      sourceAssetIds: [regA.asset.id, regB.asset.id],
      outputAssetId: "clip_ab_stitched",
      crossfadeSec: 0.1,
    });
    expect(stitched.asset.id).toBe("clip_ab_stitched");
    expect(stitched.durationSec).toBeGreaterThan(3.6);
    expect(stitched.durationSec).toBeLessThan(4.1);
    expect(
      fs.existsSync(ctx.workspace.resolveAssetAbsolutePath(created.id, "clip_ab_stitched")),
    ).toBe(true);
  });
});
