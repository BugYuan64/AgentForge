import { describe, expect, it } from "vitest";
import { StoryboardSchema } from "../../domains/video/src/shared/contracts/project.js";
import { CinematicMotionBlueprintSchema } from "../../domains/video/src/shared/contracts/promptBlueprint.js";
import {
  storyboardToVideoPromptSpec,
  videoPromptSpecToCinematicBlueprint,
} from "../../domains/video/src/shared/promptBridge.js";
import {
  compileCinematicMotionBlueprint,
  formatCameraDirectionRules,
} from "../../domains/video/src/video-diffusion/cinematicMotion.js";
import type { CameraDirection } from "../../platform/contracts/prompt.js";

const cameraDirection = {
  trackingTarget: "the leading survey drone",
  cameraPathKind: "bezier_arc",
  parallaxLayers: 4,
  motionBlurPolicy: "directional_whip",
  dofTransition: "macro_to_wide",
  endRevealAnchor: "the observatory beyond the ridge",
} satisfies CameraDirection;

const expectedRules = [
  "tracking target=the leading survey drone",
  "camera path=bezier_arc",
  "parallax layers=4",
  "motion blur=directional_whip",
  "dof transition=macro_to_wide",
  "end reveal=the observatory beyond the ridge",
];

const context = { repoRoot: process.cwd() };
const baseSegment = {
  timeRange: "0.00-2.00s",
  cameraRule: "  fly_through,   24mm  ",
  actionAndImpact: "A drone crosses the ridge.",
};

function compileSegment(cameraRule: string, direction?: CameraDirection) {
  return compileCinematicMotionBlueprint(
    CinematicMotionBlueprintSchema.parse({
      track: "cinematic_motion",
      segments: [{ ...baseSegment, cameraRule, cameraDirection: direction }],
      targetModelMode: "single_i2v",
    }),
    context,
  );
}

function cameraLine(prompt: string): string {
  return prompt.split("\n").find((line) => line.startsWith("【运镜规则】")) ?? "";
}

describe("cinematic motion camera direction", () => {
  it("formats only present tracking fields and normalizes whitespace in free text", () => {
    expect(formatCameraDirectionRules()).toEqual([]);
    expect(formatCameraDirectionRules({})).toEqual([]);
    expect(formatCameraDirectionRules({ cameraMove: "static", lensMm: 24 })).toEqual([]);
    expect(formatCameraDirectionRules({ trackingTarget: "   ", motionBlurPolicy: "none" })).toEqual(
      ["motion blur=none"],
    );
    expect(
      formatCameraDirectionRules({
        ...cameraDirection,
        trackingTarget: " the leading\n survey  drone ",
      }),
    ).toEqual(expectedRules);
  });

  it("appends all six rules to the camera line", () => {
    const compiled = compileSegment(baseSegment.cameraRule, cameraDirection);
    expect(cameraLine(compiled.prompt)).toBe(
      `【运镜规则】fly_through, 24mm, ${expectedRules.join(", ")}`,
    );
  });

  it("keeps the neutral compiler output identical when tracking fields are absent", () => {
    const blueprint = CinematicMotionBlueprintSchema.parse({
      track: "cinematic_motion",
      segments: [baseSegment],
      targetModelMode: "single_i2v",
    });
    const baseline = compileCinematicMotionBlueprint(blueprint, context);
    expect(cameraLine(baseline.prompt)).toBe("【运镜规则】fly_through, 24mm");
    expect(baseline.metadata).toMatchObject({ neutralBaseline: true, loadedPacks: [] });
    expect(compileSegment(baseSegment.cameraRule, {})).toEqual(baseline);
    expect(
      compileSegment(baseSegment.cameraRule, { cameraMove: "fly_through", lensMm: 24 }),
    ).toEqual(baseline);
  });

  it("keeps existing rules without appending case-insensitive duplicates", () => {
    const existingRule = "fly_through, TRACKING TARGET=The Leading Survey Drone";
    const compiled = compileSegment(existingRule, cameraDirection);
    expect(cameraLine(compiled.prompt)).toBe(
      `【运镜规则】${existingRule}, ${expectedRules.slice(1).join(", ")}`,
    );
  });

  it("carries long camera direction through storyboard, prompt spec, and blueprint", () => {
    const compositionNote = `${"Hold the ridge in the lower third. ".repeat(5)}TRACKING TARGET=THE LEADING SURVEY DRONE`;
    const endRevealAnchor = `${"Follow the ridge beyond the observatory. ".repeat(4)}Finish on the lit dome.`;
    const direction = {
      ...cameraDirection,
      cameraMove: "fly_through",
      lensMm: 24,
      depthOfField: "shallow",
      focusTarget: "the drone's navigation light against the fog above the ridge",
      compositionNote,
      endRevealAnchor,
    } satisfies CameraDirection;
    const place = "ridge platform with a clear line of sight to the observatory dome";
    const storyboard = StoryboardSchema.parse({
      title: "Ridge Survey",
      category: "cinematic_short",
      productionTrack: "diffusion_cinema",
      theme: "obsidian-editorial",
      width: 1920,
      height: 1080,
      fps: 30,
      shots: [
        {
          id: "ridge-pass",
          title: "Ridge pass",
          kind: "template",
          componentId: "video_clip",
          durationInFrames: 60,
          sceneGroup: "ridge",
          visualDriver: "diffusion_i2v",
          place,
          cameraDirection: direction,
          props: { videoAssetId: "ridge-clip" },
        },
      ],
    });
    const { spec, bible } = storyboardToVideoPromptSpec(storyboard);
    expect(spec.shots[0]?.cameraDirection).toEqual(direction);
    const blueprint = videoPromptSpecToCinematicBlueprint(spec, bible, {
      targetModelMode: "single_i2v",
    });
    expect(blueprint.segments[0]?.cameraDirection).toEqual(direction);
    expect(blueprint.segments[0]?.cameraRule.length).toBeGreaterThan(260);
    expect(blueprint.segments[0]?.cameraRule).toContain(`place=${place}`);

    const line = cameraLine(
      compileCinematicMotionBlueprint(blueprint, context).prompt,
    ).toLowerCase();
    for (const rule of [
      ...expectedRules.slice(0, 5),
      `end reveal=${endRevealAnchor.toLowerCase()}`,
    ]) {
      expect(line.split(rule)).toHaveLength(2);
    }
    expect(line).toContain(`place=${place}`);
  });
});
