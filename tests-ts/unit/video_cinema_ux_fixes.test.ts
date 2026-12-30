import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduceClipGateAndBindHandlers } from "../../domains/video/src/mcp/handlers/produce/clipGateAndBindHandlers.js";
import { StoryboardSchema } from "../../domains/video/src/shared/contracts/project.js";
import { probeMedia } from "../../domains/video/src/shared/mediaProbe.js";
import {
  isStarterShotSource,
  STARTER_SHOT_SOURCE,
  VideoWorkspace,
} from "../../domains/video/src/shared/workspace.js";
import { evaluateOpeningHookCheck, QcVerifier } from "../../domains/video/src/video-code/qc.js";
import {
  computeSegmentCachePayload,
  planRenderSegments,
} from "../../domains/video/src/video-code/renderer/segments.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { VideoDomainAdapter } from "../../domains/video/src/video-code/videoAdapter.js";

vi.mock("../../domains/video/src/shared/mediaProbe.js", () => ({ probeMedia: vi.fn() }));

const customizedSource = STARTER_SHOT_SOURCE.replace("#101014", "#204080");

describe("isStarterShotSource", () => {
  it("accepts LF, CRLF, and trailing whitespace", () => {
    expect(isStarterShotSource(STARTER_SHOT_SOURCE)).toBe(true);
    expect(isStarterShotSource(STARTER_SHOT_SOURCE.replace(/\n/g, "\r\n"))).toBe(true);
    expect(isStarterShotSource(`${STARTER_SHOT_SOURCE} \t\n`)).toBe(true);
  });

  it("detects a modified TSX source", () => {
    expect(isStarterShotSource(customizedSource)).toBe(false);
  });
});

describe("bind_clip on a blank custom project", () => {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const projectId = "starter-bind";
  const shotId = "shot-01";
  const customFile = "shots/shot-01.tsx";
  let dataRoot: string;
  let projectDir: string;
  let clipPath: string;
  let workspace: VideoWorkspace;
  let bindClip: NonNullable<ReturnType<typeof createProduceClipGateAndBindHandlers>["bind_clip"]>;

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "af-cinema-bind-test-"));
    clipPath = path.join(dataRoot, "clip.mp4");
    fs.writeFileSync(clipPath, "synthetic clip data");
    workspace = new VideoWorkspace(dataRoot, { repoRoot });
    workspace.createProject({
      id: projectId,
      name: "Starter project",
      projectDir: path.join(dataRoot, "project"),
      blankCustom: true,
    });
    ({ projectDir } = workspace.getProjectPaths(projectId));
    const videoAdapter = new VideoDomainAdapter({
      repoRoot,
      dataRoot,
      videoWorkspace: workspace,
      renderer: new VideoRenderer(workspace, { repoRoot }),
      qcVerifier: new QcVerifier(workspace),
    });
    bindClip = createProduceClipGateAndBindHandlers({ repoRoot, dataRoot, workspace, videoAdapter })
      .bind_clip!;
    vi.mocked(probeMedia).mockReturnValue({
      durationSec: 2,
      width: 640,
      height: 360,
      fps: 30,
      videoCodec: "h264",
      hasAudio: false,
      fileBytes: 19,
    });
  });

  afterEach(() => {
    vi.mocked(probeMedia).mockReset();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  it("binds an untouched starter as a full-bleed clip and preserves shot metadata", async () => {
    const state = workspace.loadProject(projectId);
    const metadata = {
      visualDriver: "diffusion_i2v",
      notes: "Hold the opening composition",
      referenceId: "opening-reference",
    } as const;
    Object.assign(state.storyboard.shots[0]!, metadata);
    workspace.saveProject(state, true);

    const { data } = await bindClip(projectId, { clipPath, shotId, assetId: "opening-clip" });

    const shot = workspace.loadProject(projectId).storyboard.shots[0];
    expect(shot).toMatchObject({
      ...metadata,
      id: shotId,
      kind: "template",
      componentId: "video_clip",
      beatIntent: "hook",
      transition: "cut",
      durationInFrames: 90,
      props: {
        fit: "cover",
        frameStyle: "fullbleed",
        overlayPosition: "none",
        dimOpacity: 0,
        title: "",
        sourceDurationSec: 2,
        videoAssetId: "opening-clip",
      },
    });
    expect(shot).not.toHaveProperty("customFile");
    expect(data).toHaveProperty("effectiveProps", shot?.props);
  });

  it("uses an explicit shot title for the clip props", async () => {
    const { data } = await bindClip(projectId, { clipPath, shotId, title: "Opening" });
    expect(data).toHaveProperty("effectiveProps.title", "Opening");
  });

  it("lets explicit clip props override the starter defaults and shot title", async () => {
    const props = {
      fit: "contain",
      frameStyle: "cinema",
      overlayPosition: "center",
      dimOpacity: 0.4,
      title: "Overlay title",
    };
    const { data } = await bindClip(projectId, { clipPath, shotId, title: "Shot title", props });
    expect(data).toMatchObject({ effectiveProps: props });
    expect(workspace.loadProject(projectId).storyboard.shots[0]?.title).toBe("Shot title");
  });

  it("keeps a customized starter shot custom", async () => {
    fs.writeFileSync(path.join(projectDir, customFile), customizedSource);

    await bindClip(projectId, { clipPath, shotId, assetId: "opening-clip" });

    expect(workspace.loadProject(projectId).storyboard.shots[0]).toMatchObject({
      id: shotId,
      kind: "custom",
      customFile,
      props: { videoAssetId: "opening-clip" },
    });
  });

  it("keeps the shot custom when its source file is missing", async () => {
    fs.renameSync(path.join(projectDir, customFile), path.join(projectDir, "moved-shot.tsx"));

    await bindClip(projectId, { clipPath, shotId });

    expect(workspace.loadProject(projectId).storyboard.shots[0]).toMatchObject({
      id: shotId,
      kind: "custom",
      customFile,
    });
  });
});

describe("cinematic progress bar defaults", () => {
  it.each([
    ["diffusion_cinema", "product_promo", undefined, false],
    ["code_motion", "cinematic_short", undefined, false],
    ["code_motion", "product_promo", undefined, true],
    ["diffusion_cinema", "cinematic_short", true, true],
    ["code_motion", "product_promo", false, false],
  ] as const)(
    "uses %s / %s with override %s to resolve visibility to %s",
    (productionTrack, category, showProgressBar, expected) => {
      const storyboard = StoryboardSchema.parse({
        title: "Progress bar defaults",
        productionTrack,
        category,
        showProgressBar,
        shots: [
          {
            id: "shot-01",
            kind: "template",
            title: "Opening",
            componentId: "video_clip",
            durationInFrames: 90,
            transition: "cut",
            props: {},
          },
        ],
      });
      const [segment] = planRenderSegments(storyboard);
      expect(computeSegmentCachePayload(storyboard, segment!, 1).showProgressBar).toBe(expected);
    },
  );
});

describe("evaluateOpeningHookCheck", () => {
  const metrics = {
    opening1sBlackRatio: 0.762,
    maxOpeningFrameBlackRatio: 0.861,
    opening3sMeanDelta: 45.16,
    maxStillRunSec: 0,
    blackRatioLimit: 0.25,
    stillRunLimit: 1.5,
    lowKey: false,
    productionTrack: "diffusion_cinema",
  } as const;

  it("passes a high-motion dark diffusion opening and adds an intent note", () => {
    expect(evaluateOpeningHookCheck(metrics)).toEqual({
      passed: true,
      note: " Active high-motion dark opening detected on diffusion_cinema; confirm dark start is intentional.",
    });
  });

  it.each([
    ["dead-black frame", { maxOpeningFrameBlackRatio: 0.95 }],
    ["excessive first-second darkness", { opening1sBlackRatio: 0.86 }],
    ["static dark opening", { opening3sMeanDelta: 5 }],
    ["still run at the limit", { maxStillRunSec: 1.5 }],
    ["code motion opening", { productionTrack: "code_motion" }],
    ["low-key opening over its limit", { lowKey: true, blackRatioLimit: 0.7 }],
  ] as const)("fails a dark opening with %s", (_case, overrides) => {
    expect(evaluateOpeningHookCheck({ ...metrics, ...overrides })).toEqual({
      passed: false,
      note: "",
    });
  });
});
