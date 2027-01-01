import { type ComponentProps, type ComponentType, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  StoryboardSchema,
  TransitionTypeSchema,
} from "../../domains/video/src/shared/contracts/project.js";
import { buildStoryboardSchemaHints } from "../../domains/video/src/shared/storyboardSchemaHints.js";
import {
  computeSpatialTransitionMetrics,
  getTransitionPresentation,
  ShotTransition,
} from "../../domains/video/src/video-code/remotion/components/storyboardTransitions.js";
import {
  ANIMATION_PRIMITIVES_CATALOG,
  DepthLayer,
  DepthParallaxStage,
  DropletOrPortalLens,
  TrackingCameraRig,
} from "../../domains/video/src/video-code/remotion/primitives/index.js";
import {
  CameraDirectionSchema,
  ShotHandoffSchema,
  VideoCameraMoveSchema,
  WorldEnginePerspectiveRigSchema,
} from "../../platform/contracts/prompt.js";

const clock = vi.hoisted(() => ({ frame: 0 }));
vi.mock("remotion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("remotion")>()),
  useCurrentFrame: () => clock.frame,
  useVideoConfig: () => ({ width: 1920, height: 1080, fps: 30, durationInFrames: 48 }),
}));

const cameraMoves = [
  "follow_track",
  "dive_drop",
  "fly_through",
  "arc_reveal",
  "orbital_planet",
  "pull_back_reveal",
] as const;

const perspectiveRigs = ["tracking_drop", "portal_flythrough", "tiny_planet_wrap"] as const;

const cameraDirection = {
  cameraMove: "follow_track",
  trackingTarget: "Drifting marker",
  cameraPathKind: "bezier_arc",
  parallaxLayers: 4,
  motionBlurPolicy: "directional_whip",
  dofTransition: "rack_focus",
  endRevealAnchor: "Distant horizon",
};

const transitions = [
  {
    name: "portal_push",
    aliases: ["portal", "portal_through", "archway_push"],
    marker: "backdrop-filter",
  },
  { name: "lens_dive", aliases: ["droplet_dive", "lens_zoom"], marker: "<clipPath" },
  {
    name: "tiny_planet",
    aliases: ["tiny_planet_warp", "polar_wrap", "planet_warp"],
    marker: "polar-field",
  },
  {
    name: "radial_rush",
    aliases: ["speed_rush", "rush_cut", "radial_blur"],
    marker: "<feGaussianBlur",
  },
  {
    name: "reverse_ink_mask",
    aliases: ["reverse_ink", "ink_loop", "ink_recede"],
    marker: 'seed="19"',
  },
] as const;

describe("spatial camera and storyboard contracts", () => {
  it("accepts the new camera moves and world perspective rigs", () => {
    for (const move of cameraMoves) expect(VideoCameraMoveSchema.parse(move)).toBe(move);
    for (const rig of perspectiveRigs) expect(WorldEnginePerspectiveRigSchema.parse(rig)).toBe(rig);
  });

  it("preserves all camera direction fields and validates the new enums and limits", () => {
    expect(CameraDirectionSchema.parse(cameraDirection)).toEqual(cameraDirection);
    expect(CameraDirectionSchema.safeParse({ ...cameraDirection, parallaxLayers: 1 }).success).toBe(
      false,
    );
    expect(
      CameraDirectionSchema.safeParse({ ...cameraDirection, trackingTarget: " " }).success,
    ).toBe(false);
    for (const field of ["cameraPathKind", "motionBlurPolicy", "dofTransition"] as const) {
      expect(
        CameraDirectionSchema.safeParse({ ...cameraDirection, [field]: "unknown" }).success,
      ).toBe(false);
    }
  });

  it.each(transitions)(
    "normalizes $name and its aliases in storyboard and handoff",
    ({ name, aliases }) => {
      for (const input of [name, ...aliases]) {
        expect(TransitionTypeSchema.parse(input)).toBe(name);
        expect(ShotHandoffSchema.parse({ outgoingTransition: input }).outgoingTransition).toBe(
          name,
        );
      }
    },
  );

  it("retains legacy storyboards without spatial camera fields", () => {
    const legacy = StoryboardSchema.parse({
      title: "Legacy scene",
      category: "cinematic_short",
      shots: [
        {
          id: "opening",
          title: "Opening",
          durationInFrames: 30,
          kind: "custom",
          customFile: "shots/opening.tsx",
          cameraMove: "slow_push",
          transition: "dissolve",
        },
      ],
    });
    expect(legacy.shots[0]).toMatchObject({ transition: "fade", cameraMove: "slow_push" });
    expect(legacy.shots[0]).not.toHaveProperty("cameraDirection");
  });

  it("advertises spatial camera fields, ranges and enums in storyboard hints", () => {
    const hints = buildStoryboardSchemaHints();
    expect(hints.cameraMove).toEqual(expect.arrayContaining([...cameraMoves]));
    expect(hints.cameraPerspectiveRigs).toEqual(expect.arrayContaining([...perspectiveRigs]));
    expect(hints.transition).toEqual(expect.arrayContaining(transitions.map(({ name }) => name)));
    expect(hints.shots.shared.optional).toContain("cameraDirection");
    expect(hints.cameraDirection).toMatchObject({
      required: [],
      properties: {
        trackingTarget: { type: "string" },
        cameraPathKind: {
          enum: [
            "linear",
            "bezier_arc",
            "exponential_dolly",
            "crane_drop",
            "portal_dive",
            "polar_wrap",
          ],
        },
        parallaxLayers: { type: "integer", minimum: 2, maximum: 16 },
        motionBlurPolicy: { enum: ["none", "subtle_180deg", "directional_whip", "radial_rush"] },
        dofTransition: { enum: ["locked", "rack_focus", "macro_to_wide", "wide_to_macro"] },
        endRevealAnchor: { type: "string" },
      },
    });
  });

  it("exports and registers the camera primitives", () => {
    for (const [name, component] of Object.entries({
      TrackingCameraRig,
      DepthParallaxStage,
      DepthLayer,
      DropletOrPortalLens,
    })) {
      expect(component).toBeTypeOf("function");
      expect(ANIMATION_PRIMITIVES_CATALOG.find((entry) => entry.name === name)?.kind).toBe(
        "component",
      );
    }
  });
});

function renderPresentation(
  name: Parameters<typeof getTransitionPresentation>[0],
  progress: number,
  direction: "entering" | "exiting" = "entering",
) {
  const { component, props } = getTransitionPresentation(name);
  const Presentation = component as ComponentType<
    Omit<ComponentProps<typeof component>, "children">
  >;
  return renderToStaticMarkup(
    createElement(
      Presentation,
      {
        presentationDirection: direction,
        presentationProgress: progress,
        presentationDurationInFrames: 12,
        passedProps: props,
        onElementImage: () => {},
        onUnmount: () => {},
        bothEnteringAndExiting: false,
      },
      "shot content",
    ),
  );
}

describe("spatial transitions", () => {
  it.each(transitions)("renders $name for overlaps and standalone edges", ({ name, marker }) => {
    expect(getTransitionPresentation(name).component).not.toBe(
      getTransitionPresentation("fade").component,
    );
    expect(renderPresentation(name, 0.5)).toContain(marker);
    expect(renderPresentation(name, 0.5, "exiting")).toContain("shot content");
    for (const frame of [3, 44]) {
      clock.frame = frame;
      const markup = renderToStaticMarkup(
        createElement(ShotTransition, { transition: name, duration: 48 }, "shot content"),
      );
      expect(markup).toContain(marker);
    }
    expect(renderPresentation(name, 0.5)).toBe(renderPresentation(name, 0.5));
  });

  it.each(transitions)("clamps progress and settles cleanly for $name", ({ name }) => {
    const start = computeSpatialTransitionMetrics(name, 0);
    const middle = computeSpatialTransitionMetrics(name, 0.5);
    const end = computeSpatialTransitionMetrics(name, 1);
    expect(computeSpatialTransitionMetrics(name, -1)).toEqual(start);
    expect(computeSpatialTransitionMetrics(name, 2)).toEqual(end);
    expect(start).toMatchObject({ reveal: 0, blurPx: 0, warpPx: 0, displacement: 0, halo: 0 });
    expect(end).toMatchObject({
      reveal: 1,
      incomingScale: 1,
      blurPx: 0,
      warpPx: 0,
      displacement: 0,
      halo: 0,
    });
    expect(middle.reveal).toBeCloseTo(0.5);
    expect(Object.values(middle).every(Number.isFinite)).toBe(true);
  });

  it("grows apertures, recedes ink, and peaks warp and rush effects at midpoint", () => {
    for (const name of ["portal_push", "lens_dive"] as const) {
      const early = computeSpatialTransitionMetrics(name, 0.25);
      const middle = computeSpatialTransitionMetrics(name, 0.5);
      const late = computeSpatialTransitionMetrics(name, 0.75);
      expect(early.radiusPct).toBeLessThan(middle.radiusPct);
      expect(middle.radiusPct).toBeLessThan(late.radiusPct);
    }
    expect(computeSpatialTransitionMetrics("portal_push", 0.5).radiusPct).toBeLessThan(55);
    expect(computeSpatialTransitionMetrics("reverse_ink_mask", 0.75).radiusPct).toBeLessThan(
      computeSpatialTransitionMetrics("reverse_ink_mask", 0.25).radiusPct,
    );
    expect(computeSpatialTransitionMetrics("reverse_ink_mask", 0.5).displacement).toBeGreaterThan(
      0,
    );
    expect(computeSpatialTransitionMetrics("tiny_planet", 0.5).rotationDeg).toBeGreaterThan(0);
    expect(computeSpatialTransitionMetrics("tiny_planet", 0.5).warpPx).toBeGreaterThan(
      computeSpatialTransitionMetrics("tiny_planet", 0.25).warpPx,
    );
    const rush = computeSpatialTransitionMetrics("radial_rush", 0.5);
    expect(rush.blurPx).toBeGreaterThan(
      computeSpatialTransitionMetrics("radial_rush", 0.25).blurPx,
    );
    expect(rush.blurPx).toBeGreaterThan(
      computeSpatialTransitionMetrics("radial_rush", 0.75).blurPx,
    );
    expect(rush.stretch).toBeGreaterThan(1);
  });

  it.each([
    { name: "whip_pan", marker: "<feGaussianBlur" },
    { name: "zoom", marker: "radial-gradient" },
  ] as const)("mounts the $name effect only during active frames", ({ name, marker }) => {
    expect(renderPresentation(name, 0.5)).toContain(marker);
    expect(renderPresentation(name, 0.02)).not.toContain(marker);
    expect(renderPresentation(name, 0.98)).not.toContain(marker);
    clock.frame = 3;
    expect(
      renderToStaticMarkup(
        createElement(ShotTransition, { transition: name, duration: 48 }, "shot content"),
      ),
    ).toContain(marker);
    clock.frame = 24;
    expect(
      renderToStaticMarkup(
        createElement(ShotTransition, { transition: name, duration: 48 }, "shot content"),
      ),
    ).not.toContain(marker);
  });
});
