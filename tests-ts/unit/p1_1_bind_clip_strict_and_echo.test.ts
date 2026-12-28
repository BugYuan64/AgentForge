import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertNoMisplacedBindClipProps,
  createProduceClipGateAndBindHandlers,
} from "../../domains/video/src/mcp/handlers/produce/clipGateAndBindHandlers.js";
import { probeMedia } from "../../domains/video/src/shared/mediaProbe.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { VideoDomainAdapter } from "../../domains/video/src/video-code/videoAdapter.js";

vi.mock("../../domains/video/src/shared/mediaProbe.js", () => ({ probeMedia: vi.fn() }));

const probe = {
  durationSec: 2,
  width: 640,
  height: 360,
  fps: 30,
  videoCodec: "h264",
  hasAudio: true,
  fileBytes: 20,
};

describe("assertNoMisplacedBindClipProps", () => {
  it("accepts absent, undefined, and nested clip props", () => {
    expect(() => assertNoMisplacedBindClipProps({})).not.toThrow();
    expect(() =>
      assertNoMisplacedBindClipProps({
        trimStartSec: undefined,
        props: {
          trimStartSec: 0,
          trimEndSec: 2,
          playbackRate: 1,
          muted: false,
          volume: 0,
          subclips: [],
        },
      }),
    ).not.toThrow();
  });

  it.each([
    ["trimStartSec", 0],
    ["trimEndSec", 2],
    ["playbackRate", 1.5],
    ["muted", false],
    ["volume", 0],
    ["subclips", []],
  ] as const)("rejects top-level %s and identifies its destination", (key, value) => {
    expect(() => assertNoMisplacedBindClipProps({ [key]: value })).toThrow(
      `bind_clip received top-level '${key}' which would be ignored. Pass it inside 'props' (e.g. props: { ${key}: ... }).`,
    );
  });

  it("reports all misplaced keys together", () => {
    expect(() =>
      assertNoMisplacedBindClipProps({ muted: false, subclips: [], volume: null }),
    ).toThrow(
      /props: \{ muted: \.\.\. \}.*props: \{ volume: \.\.\. \}.*props: \{ subclips: \.\.\. \}/,
    );
  });
});

describe("bind_clip", () => {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const projectId = "project-bind";
  const shotId = "bound-clip";
  let dataRoot: string;
  let workspace: VideoWorkspace;
  let clipPath: string;
  let bindClip: NonNullable<ReturnType<typeof createProduceClipGateAndBindHandlers>["bind_clip"]>;

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "af-bind-clip-test-"));
    workspace = new VideoWorkspace(dataRoot, { repoRoot });
    workspace.createProject({
      id: projectId,
      name: "Bind clip test",
      projectDir: path.join(dataRoot, "project"),
      templateId: "tpl-product-promo",
      fps: 30,
    });
    clipPath = path.join(dataRoot, "clip.mp4");
    fs.writeFileSync(clipPath, "synthetic clip data");
    const videoAdapter = new VideoDomainAdapter({
      repoRoot,
      dataRoot,
      videoWorkspace: workspace,
      renderer: new VideoRenderer(workspace, { repoRoot }),
      qcVerifier: new QcVerifier(workspace),
    });
    bindClip = createProduceClipGateAndBindHandlers({ repoRoot, dataRoot, workspace, videoAdapter })
      .bind_clip!;
    vi.mocked(probeMedia).mockReturnValue(probe);
  });

  afterEach(() => {
    vi.mocked(probeMedia).mockReset();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  it("rejects misplaced props before resolving the clip", async () => {
    await expect(bindClip(projectId, { muted: false })).rejects.toThrow("top-level 'muted'");
    expect(probeMedia).not.toHaveBeenCalled();
  });

  it("echoes the effective props and duration from the applied shot patch", async () => {
    const { data } = await bindClip(projectId, {
      clipPath,
      shotId,
      props: { trimStartSec: 1.95, trimEndSec: 2, playbackRate: 1.25, muted: false, volume: 0 },
    });
    const state = workspace.loadProject(projectId);
    const shot = state.storyboard.shots.find((entry) => entry.id === shotId);
    const asset = state.assets.find((entry) => entry.id === shot?.props.videoAssetId);
    expect(asset?.kind).toBe("video");
    expect(data).toMatchObject({
      bound: true,
      shotId,
      effectiveDurationInFrames: 60,
      effectiveProps: {
        videoAssetId: asset?.id,
        trimStartSec: 1.95,
        trimEndSec: 2,
        playbackRate: 1.25,
        muted: false,
        volume: 0,
        sourceDurationSec: 2,
        endBehavior: "trim",
      },
      submission: { patches: [{ payload: { shot } }] },
    });
    expect(data).toHaveProperty("effectiveDurationInFrames", shot?.durationInFrames);
    expect(data).toHaveProperty("effectiveProps", shot?.props);
  });

  it.each([2, 2.5])("rejects an explicit start of %ss for a 2s clip", async (trimStartSec) => {
    await expect(
      bindClip(projectId, { clipPath, shotId, props: { trimStartSec } }),
    ).rejects.toThrow(/props\.trimStartSec.*must be less than the source clip duration \(2s\)/);
  });

  it.each([0.5, 1])("rejects an end of %ss with a start of 1s", async (trimEndSec) => {
    await expect(
      bindClip(projectId, { clipPath, shotId, props: { trimStartSec: 1, trimEndSec } }),
    ).rejects.toThrow("props.trimEndSec must be greater than props.trimStartSec");
  });

  it.each([
    { props: undefined, expectedStart: 0 },
    { props: { trimStartSec: 1.95 }, expectedStart: 1.95 },
  ])(
    "resolves the start to $expectedStart when replacing a longer clip",
    async ({ props, expectedStart }) => {
      const longerClip = path.join(dataRoot, "longer.mp4");
      fs.writeFileSync(longerClip, "synthetic longer clip data");
      vi.mocked(probeMedia).mockReturnValueOnce({ ...probe, durationSec: 4 });
      await bindClip(projectId, { clipPath: longerClip, shotId, props: { trimStartSec: 3 } });

      const { data } = await bindClip(projectId, { clipPath, shotId, props });
      expect(data).toHaveProperty("effectiveProps.trimStartSec", expectedStart);
      expect(data).toHaveProperty("effectiveDurationInFrames", 120);
    },
  );
});
