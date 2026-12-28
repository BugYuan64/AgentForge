import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StoryboardSchema } from "../../domains/video/src/shared/contracts/project.js";
import { storyboardToVideoPromptSpec } from "../../domains/video/src/shared/promptBridge.js";
import { lockVisualBible } from "../../domains/video/src/shared/reference.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { findClimaxFrameRange } from "../../domains/video/src/video-code/qc.js";
import {
  decideMusicPreserveMastering,
  isUnmutedVideoClip,
  resolveCompositionAudio,
} from "../../domains/video/src/video-code/renderer.js";
import { applyVisualBibleToDiffusionPrompt } from "../../domains/video/src/video-diffusion/diffusionService.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Batch 1 P0 audit fixes (empty-city / 低云过境)", () => {
  it("P0-1: enables composition audio for diffusion_cinema custom shots unless muted or explicitly disabled", () => {
    const customWithAsset = StoryboardSchema.parse({
      title: "Custom diffusion with videoAssetId",
      category: "cinematic_short",
      productionTrack: "diffusion_cinema",
      fps: 30,
      width: 1920,
      height: 1080,
      shots: [
        {
          id: "s01",
          title: "Riverside wide",
          durationInFrames: 90,
          kind: "custom",
          customFile: "shots/s01.tsx",
          props: { videoAssetId: "clip-s01" },
        },
      ],
    });
    expect(isUnmutedVideoClip(customWithAsset.shots[0]!)).toBe(true);
    expect(resolveCompositionAudio(customWithAsset, "h264")).toBe(true);
    expect(resolveCompositionAudio(customWithAsset, "gif")).toBe(false);
    expect(
      resolveCompositionAudio({ ...customWithAsset, enableCompositionAudio: false }, "h264"),
    ).toBe(false);

    const customDriverOnly = StoryboardSchema.parse({
      title: "Custom diffusion driver only",
      category: "cinematic_short",
      productionTrack: "diffusion_cinema",
      fps: 30,
      width: 1920,
      height: 1080,
      shots: [
        {
          id: "s07",
          title: "Puddle silence",
          durationInFrames: 96,
          kind: "custom",
          customFile: "shots/s07.tsx",
          visualDriver: "diffusion_i2v",
          props: {},
        },
      ],
    });
    expect(resolveCompositionAudio(customDriverOnly, "h264")).toBe(true);

    const mutedCustom = StoryboardSchema.parse({
      title: "Muted custom diffusion",
      category: "cinematic_short",
      productionTrack: "diffusion_cinema",
      fps: 30,
      width: 1920,
      height: 1080,
      shots: [
        {
          id: "s01",
          title: "Muted clip",
          durationInFrames: 90,
          kind: "custom",
          customFile: "shots/s01.tsx",
          visualDriver: "diffusion_i2v",
          props: { videoAssetId: "clip-s01", muted: true },
        },
      ],
    });
    expect(isUnmutedVideoClip(mutedCustom.shots[0]!)).toBe(false);
    expect(resolveCompositionAudio(mutedCustom, "h264")).toBe(false);

    const codeMotionCustom = StoryboardSchema.parse({
      title: "Pure code motion",
      category: "cinematic_short",
      productionTrack: "code_motion",
      fps: 30,
      width: 1920,
      height: 1080,
      shots: [
        {
          id: "c01",
          title: "Procedural scene",
          durationInFrames: 90,
          kind: "custom",
          customFile: "shots/c01.tsx",
          props: { videoAssetId: "clip-c01" },
        },
      ],
    });
    expect(resolveCompositionAudio(codeMotionCustom, "h264")).toBe(false);
  });

  it("P0-2: accepts optional storyboard.allowQuietBoost and keeps quiet music_preserve unboosted by default", () => {
    const board = StoryboardSchema.parse({
      title: "Quiet ambient",
      category: "cinematic_short",
      productionTrack: "diffusion_cinema",
      audioMasteringMode: "music_preserve",
      allowQuietBoost: true,
      shots: [
        {
          id: "s01",
          title: "Open",
          durationInFrames: 90,
          kind: "template",
          componentId: "video_clip",
          props: { videoAssetId: "clip-s01" },
        },
      ],
    });
    expect(board.allowQuietBoost).toBe(true);
    expect(
      decideMusicPreserveMastering({
        requestedMode: "music_preserve",
        measuredInputI: -30.4,
      }),
    ).toEqual({
      effectiveMode: "music_preserve",
      normalizeLoudness: false,
      reason: "music_preserve_limiter_only",
    });
    expect(
      decideMusicPreserveMastering({
        requestedMode: "music_preserve",
        measuredInputI: -30.4,
        allowQuietBoost: true,
      }),
    ).toEqual({
      effectiveMode: "music_preserve_boosted",
      normalizeLoudness: true,
      reason: "quiet_music_preserve_boosted_to_lufs14",
    });
  });

  it("P0-3: selects sectionRole='drop' / climax_release instead of early escalation shot", () => {
    const board = StoryboardSchema.parse({
      title: "低云过境",
      category: "cinematic_short",
      productionTrack: "diffusion_cinema",
      fps: 30,
      width: 1920,
      height: 1080,
      shots: [
        {
          id: "s01_riverside_wide",
          title: "Opening",
          durationInFrames: 180,
          transition: "cut",
          sectionRole: "intro",
          beatIntent: "hook",
          kind: "custom",
          customFile: "shots/s01_riverside_wide.tsx",
          props: {},
        },
        {
          id: "s02_shirt_freeze",
          title: "Shirt freeze",
          durationInFrames: 45,
          transition: "cut",
          sectionRole: "pre_drop",
          beatIntent: "escalation",
          kind: "custom",
          customFile: "shots/s02_shirt_freeze.tsx",
          props: {},
        },
        {
          id: "s08_ring_transit",
          title: "Ring transit",
          durationInFrames: 300,
          transition: "cut",
          sectionRole: "drop",
          beatIntent: "payoff",
          narrativeSpec: {
            narrativeFunction: "climax_release",
            storyDelta: "Matte dark ring arc silently drifts behind the rooftop water tower",
          },
          kind: "custom",
          customFile: "shots/s08_ring_transit.tsx",
          props: {},
        },
        {
          id: "s09_puddle_echo",
          title: "Echo",
          durationInFrames: 270,
          transition: "cut",
          sectionRole: "outro",
          beatIntent: "payoff",
          kind: "custom",
          customFile: "shots/s09_puddle_echo.tsx",
          props: {},
        },
      ],
    });
    expect(findClimaxFrameRange(board, 30)).toEqual({
      startFrame: 225,
      endFrame: 525,
      shotId: "s08_ring_transit",
    });

    // When neither beatIntent='drop' nor sectionRole='drop' exists, climax_release still beats escalation.
    const releaseOnly = StoryboardSchema.parse({
      ...board,
      shots: board.shots.map((shot) => ({ ...shot, sectionRole: undefined })),
    });
    expect(findClimaxFrameRange(releaseOnly, 30)).toEqual({
      startFrame: 225,
      endFrame: 525,
      shotId: "s08_ring_transit",
    });

    // Without drop or climax_release, payoff still beats early escalation.
    const payoffOnly = StoryboardSchema.parse({
      ...releaseOnly,
      shots: releaseOnly.shots.map((shot) => ({ ...shot, narrativeSpec: undefined })),
    });
    expect(findClimaxFrameRange(payoffOnly, 30)?.shotId).toBe("s08_ring_transit");
  });

  it("P0-4: suppresses unscoped characterDescription on shots declaring entityIds without entityTruths and warns on lock", () => {
    const lock = {
      locked: true,
      allowUnanchoredT2v: false,
      characterDescription: "Colossal matte dark_ring suspended behind rooftop water tower",
      worldStyleNotes: "Overcast 35mm Chinese riverside realism",
      colorPaletteHex: ["#8E969C", "#2B343B"],
      antiDriftNegatives: ["neon glow", "text watermark"],
    };

    const scopedRes = applyVisualBibleToDiffusionPrompt(
      "Wet white shirt stops swaying on concrete balcony",
      lock,
      undefined,
      { shotEntityIds: ["balcony_cluster"] },
    );
    expect(scopedRes.prompt).not.toContain("dark_ring");
    expect(scopedRes.prompt).toContain("Overcast 35mm Chinese riverside realism");
    expect(scopedRes.prompt).toContain("#8E969C");
    expect(scopedRes.negativePrompt).toContain("neon glow");
    expect(scopedRes.warning).toMatch(/entityIds.*entityTruths/i);

    const unscopedRes = applyVisualBibleToDiffusionPrompt(
      "Wide rooftop view in fog",
      lock,
      undefined,
      { shotEntityIds: undefined },
    );
    expect(unscopedRes.prompt).toContain("dark_ring");
    expect(unscopedRes.warning).toBeUndefined();

    // promptBridge parity: storyboardToVideoPromptSpec must also suppress unscoped Identity lock.
    const board = StoryboardSchema.parse({
      title: "Ring scope parity",
      category: "cinematic_short",
      productionTrack: "diffusion_cinema",
      visualBibleLock: lock,
      shots: [
        {
          id: "s01",
          title: "Balcony",
          durationInFrames: 90,
          visualDriver: "diffusion_t2v",
          entityIds: ["balcony_cluster"],
          kind: "custom",
          customFile: "shots/s01.tsx",
          props: {},
        },
        {
          id: "s02",
          title: "Unscoped",
          durationInFrames: 90,
          visualDriver: "diffusion_t2v",
          kind: "custom",
          customFile: "shots/s02.tsx",
          props: {},
        },
      ],
    });
    const spec = storyboardToVideoPromptSpec(board).spec;
    expect(spec.shots[0]?.action).not.toContain("dark_ring");
    expect(spec.shots[0]?.action).toContain("Style lock:");
    expect(spec.shots[1]?.action).toContain("dark_ring");

    // lockVisualBible warns when styleBible.entityTruths exists without visualBibleLock.entityTruths.
    const dataRoot = makeTmpDir("af-b1-data-");
    const projectDir = makeTmpDir("af-b1-proj-");
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({ id: "b1-bible-warn", name: "Bible Warn", projectDir });
    ws.updateStoryboard(project.id, {
      ...project.storyboard,
      styleBible: {
        entityTruths: [
          {
            id: "riverside_tenement",
            description: "Weathered riverside concrete apartment block",
            forbiddenEffects: [],
          },
          {
            id: "dark_ring",
            description: "Matte charcoal monumental arc veiled in low clouds",
            forbiddenEffects: [],
          },
        ],
      },
    });
    const locked = lockVisualBible(ws, project.id, {
      characterDescription: "Includes dark_ring",
      worldStyleNotes: "Overcast realism",
    });
    expect(locked.warnings?.[0]).toMatch(/styleBible\.entityTruths.*2/);
  });
});
