import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Shot, StoryboardSchema } from "../../domains/video/src/shared/contracts/project.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  type CameraChoreographyReport,
  classifyShotMotionRisk,
  evaluateCameraChoreography,
  evaluateProceduralCraftDensity,
  QcVerifier,
} from "../../domains/video/src/video-code/qc.js";

function customShot(id: string, overrides: Partial<Extract<Shot, { kind: "custom" }>> = {}) {
  return {
    kind: "custom",
    id,
    title: id,
    durationInFrames: 60,
    customFile: `shots/${id}.tsx`,
    transition: "cut",
    ...overrides,
  } as const;
}

function makeStoryboard(shots: unknown[], productionTrack?: "code_motion") {
  return StoryboardSchema.parse({
    title: "Camera choreography",
    category: "cinematic_short",
    fps: 30,
    productionTrack,
    shots,
  });
}

describe("Camera choreography QC", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-qc-camera-"));
    fs.mkdirSync(path.join(projectDir, "shots"));
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function writeShot(id: string, source: string) {
    fs.writeFileSync(path.join(projectDir, "shots", `${id}.tsx`), source, "utf8");
  }

  it.each([
    "follow_track",
    "dive_drop",
    "fly_through",
    "arc_reveal",
    "orbital_planet",
    "pull_back_reveal",
  ] as const)("classifies %s as high motion risk", (cameraMove) => {
    const storyboard = makeStoryboard([customShot("shot", { cameraMove })]);
    expect(classifyShotMotionRisk(storyboard.shots[0]!)).toEqual({
      level: "high",
      reasons: ["dynamic_camera_move"],
    });
  });

  it("flags a sequence of static and slow-push planar zoom shots", () => {
    writeShot("one", "export default () => <CameraRig zoomTo={1.05} />;");
    writeShot("two", "export default () => <CameraRig zoomFrom={1} zoomTo={1.05} />;");
    writeShot("three", "export default () => <CameraRig zoomTo={1.05} />;");
    const storyboard = makeStoryboard([
      customShot("one", { cameraMove: "static" }),
      customShot("two", { cameraMove: "slow_push" }),
      customShot("three", { cameraMove: "static" }),
    ]);
    expect(evaluateCameraChoreography(projectDir, storyboard)).toMatchObject({
      totalShots: 3,
      distinctCameraMoves: ["static", "slow_push"],
      dynamicTrackingShots: 0,
      dynamicTrackingRatio: 0,
      parallaxOrRigShots: 0,
      pseudoStaticZoomShotIds: ["one", "two", "three"],
      openingHasDynamicCamera: false,
      onlyStaticOrSlowPush: true,
      passed: false,
    });
  });

  it("counts depth rigs and uses the camera direction move when provided", () => {
    writeShot("tracking", "export default () => <TrackingCameraRig />;");
    writeShot("depth", "export default () => <DepthParallaxStage />;");
    writeShot("portal", "export default () => <DropletOrPortalLens />;");
    writeShot(
      "perspective",
      'export default () => <ProceduralCamera2D perspectivePx={1100} zoomCurve="exponential" />;',
    );
    const storyboard = makeStoryboard([
      customShot("tracking", {
        cameraMove: "static",
        cameraDirection: { cameraMove: "follow_track" },
      }),
      customShot("depth", { cameraMove: "dive_drop" }),
      customShot("portal", { cameraMove: "fly_through" }),
      customShot("perspective"),
    ]);
    const report: CameraChoreographyReport = evaluateCameraChoreography(projectDir, storyboard);
    expect(report).toMatchObject({
      distinctCameraMoves: ["follow_track", "dive_drop", "fly_through"],
      dynamicTrackingShots: 3,
      dynamicTrackingRatio: 0.75,
      parallaxOrRigShots: 4,
      openingHasDynamicCamera: true,
      passed: true,
    });
  });

  it("detects an opening rig in an imported shared module", () => {
    const sharedDir = path.join(projectDir, "shots", "_shared");
    fs.mkdirSync(sharedDir);
    fs.writeFileSync(
      path.join(sharedDir, "world.tsx"),
      "export const World = () => <DepthParallaxStage />;",
      "utf8",
    );
    writeShot("one", 'import { World } from "./_shared/world"; export default () => <World />;');
    writeShot("two", "export default () => <div />;");
    const storyboard = makeStoryboard([customShot("one"), customShot("two")]);
    expect(evaluateCameraChoreography(projectDir, storyboard)).toMatchObject({
      dynamicTrackingShots: 0,
      parallaxOrRigShots: 1,
      openingHasDynamicCamera: true,
      passed: true,
    });
  });

  it("allows a single slow-push breather and flags a sequence with half pseudo-zoom shots", () => {
    writeShot("breather", "export default () => <CameraRig zoomTo={1.05} />;");
    const opening = customShot("one", { cameraMove: "follow_track" });
    const breather = customShot("breather", { cameraMove: "slow_push" });
    const ending = customShot("three", { cameraMove: "arc_reveal" });
    expect(
      evaluateCameraChoreography(projectDir, makeStoryboard([opening, breather, ending])),
    ).toMatchObject({
      dynamicTrackingRatio: 0.667,
      pseudoStaticZoomShotIds: ["breather"],
      passed: true,
    });
    expect(evaluateCameraChoreography(projectDir, makeStoryboard([opening, breather])).passed).toBe(
      false,
    );
  });

  it("uses the six-second opening boundary and accounts for transition overlap", () => {
    const opening = customShot("one", { cameraMove: "slow_push", durationInFrames: 180 });
    const follow = customShot("two", { cameraDirection: { trackingTarget: "subject" } });
    expect(evaluateCameraChoreography(projectDir, makeStoryboard([opening, follow]))).toMatchObject(
      { dynamicTrackingShots: 1, openingHasDynamicCamera: false, passed: false },
    );
    const overlap = { ...follow, transition: "fade", transitionDurationInFrames: 12 };
    expect(
      evaluateCameraChoreography(projectDir, makeStoryboard([opening, overlap])),
    ).toMatchObject({ dynamicTrackingShots: 1, openingHasDynamicCamera: true, passed: true });
  });

  it("counts nonlinear paths, intentional motion blur, and reveal anchors as tracking", () => {
    const storyboard = makeStoryboard([
      customShot("path", { cameraDirection: { cameraPathKind: "bezier_arc" } }),
      customShot("whip", { cameraDirection: { motionBlurPolicy: "directional_whip" } }),
      customShot("rush", { cameraDirection: { motionBlurPolicy: "radial_rush" } }),
      customShot("reveal", { cameraDirection: { endRevealAnchor: "horizon" } }),
      customShot("linear", {
        cameraDirection: { cameraPathKind: "linear", motionBlurPolicy: "subtle_180deg" },
      }),
    ]);
    expect(evaluateCameraChoreography(projectDir, storyboard)).toMatchObject({
      dynamicTrackingShots: 4,
      dynamicTrackingRatio: 0.8,
      parallaxOrRigShots: 0,
      passed: true,
    });
  });

  it("counts both the 3D template and explicit parallax layers as depth", () => {
    const storyboard = makeStoryboard([
      {
        kind: "template",
        id: "showcase",
        title: "Showcase",
        durationInFrames: 60,
        componentId: "model_3d_showcase",
        props: { title: "Showcase" },
      },
      {
        kind: "template",
        id: "parallax",
        title: "Parallax",
        durationInFrames: 60,
        componentId: "title_card",
        props: { headline: "Parallax" },
        cameraDirection: { parallaxLayers: 2 },
      },
      customShot("custom-parallax", { cameraDirection: { parallaxLayers: 2 } }),
    ]);
    expect(evaluateCameraChoreography(projectDir, storyboard)).toMatchObject({
      dynamicTrackingShots: 0,
      parallaxOrRigShots: 3,
      openingHasDynamicCamera: true,
      passed: true,
    });
  });

  it("recognizes shallow CSS and interpolation zooms, and preserves the 8% rig boundary", () => {
    writeShot("css", 'export default () => <div style={{ transform: "scale(1.079)" }} />;');
    writeShot(
      "interpolate",
      "export default () => <div style={{ scale: interpolate(f, [0, 60], [0.99, 1.05]) }} />;",
    );
    writeShot("img", "export default () => <Img style={{ scale: zoom }} />;");
    writeShot("rig", "export default () => <CameraRig zoomTo={1.08} />;");
    const storyboard = makeStoryboard(
      ["css", "interpolate", "img", "rig"].map((id) => customShot(id)),
    );
    expect(evaluateCameraChoreography(projectDir, storyboard).pseudoStaticZoomShotIds).toEqual([
      "css",
      "interpolate",
      "img",
    ]);
  });

  it("counts TrackingCameraRig alone as procedural craft for code_motion", () => {
    writeShot("tracking", "export default () => <TrackingCameraRig />;");
    const storyboard = makeStoryboard([customShot("tracking")], "code_motion");
    expect(evaluateProceduralCraftDensity(projectDir, storyboard)).toMatchObject({
      craftedShots: 1,
      sparseShotIds: [],
      passed: true,
    });
  });

  it("emits a remediation warning when strict delivery fails the choreography check", () => {
    const workspace = new VideoWorkspace(path.join(projectDir, "data"), {
      repoRoot: process.cwd(),
    });
    const project = workspace.createProject({
      name: "Camera choreography",
      projectDir,
      storyboard: makeStoryboard([customShot("one"), customShot("two")]),
    });
    const report = new QcVerifier(workspace).verifyProject(project.id, { strictDelivery: true });
    expect(report.checks.find((check) => check.id === "camera_choreography")).toMatchObject({
      name: "Camera choreography",
      passed: false,
      severity: "warning",
      message: expect.stringContaining("Strict delivery advisory. Add tracking or depth"),
    });
  });
});
