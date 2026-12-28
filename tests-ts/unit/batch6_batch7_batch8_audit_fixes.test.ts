import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SfxCueSchema,
  StoryboardSchema,
  TemplateShotSchema,
  VideoClipPropsSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../domains/video/src/shared/directorAdvisories.js";
import {
  storyboardToVideoPromptSpec,
  videoPromptSpecToCinematicBlueprint,
} from "../../domains/video/src/shared/promptBridge.js";
import { compareVideoSequences } from "../../domains/video/src/shared/sequenceCompare.js";
import { buildStoryboardSchemaHints } from "../../domains/video/src/shared/storyboardSchemaHints.js";
import { filterSpikesOutsideCutWindows } from "../../domains/video/src/video-code/qc.js";
import { collectAudioClips } from "../../domains/video/src/video-code/renderer.js";
import { compileCinematicMotionBlueprint } from "../../domains/video/src/video-diffusion/cinematicMotion.js";
import { writebackDiffusionDefaults } from "../../domains/video/src/video-diffusion/diffusionDefaults.js";
import { buildHttpVideoRequestPayload } from "../../domains/video/src/video-diffusion/httpVideoProvider.js";
import {
  BUILT_IN_VIDEO_PROVIDER_TEMPLATES,
  describeVideoProviderCapabilities,
} from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  loadProjectDiffusionDefaults,
  readDiffusionDefaults,
} from "../../platform/config/diffusionDefaultsStore.js";
import {
  loadRootPluginRegistry,
  summarizeRegistryForDomain,
} from "../../platform/config/registryKernel.js";
import { findResidualReferenceIndices } from "../../platform/prompt/compiler.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch 6, 7 & 8 audit fixes (audio/color/QC/defaults/continuity/schemas/registry)", () => {
  it("accepts non-destructive clip transforms, lightingKey, axisLock, damageState, motifRefId, noBgmConstraint, and SFX offsets", () => {
    const props = VideoClipPropsSchema.parse({
      videoAssetId: "clip-1",
      flipX: true,
      flipY: false,
      zoom: 1.25,
      panX: -0.1,
      panY: 0.2,
    });
    expect(props.flipX).toBe(true);
    expect(props.zoom).toBe(1.25);

    const cue = SfxCueSchema.parse({
      assetId: "sfx-1",
      frame: 30,
      peakOffsetMs: 45,
      compensateAacPriming: true,
    });
    expect(typeof cue === "object" && cue.peakOffsetMs).toBe(45);
    expect(typeof cue === "object" && cue.compensateAacPriming).toBe(true);

    const shotParsed = TemplateShotSchema.parse({
      id: "s1",
      title: "Opening",
      kind: "template",
      componentId: "video_clip",
      durationInFrames: 30,
      lightingKey: "chiaroscuro",
      axisLock: "left_to_right",
      damageState: "blade notched",
      motifRefId: "wine-cup",
      props: { videoAssetId: "clip-1" },
    });
    expect(shotParsed.lightingKey).toBe("chiaroscuro");
    expect(shotParsed.axisLock).toBe("left_to_right");
  });

  it("blocks BGM when noBgmConstraint=true and shifts SFX cues by peakOffsetMs + AAC priming", () => {
    const sb = StoryboardSchema.parse({
      title: "No BGM Test",
      category: "cinematic_short",
      productionTrack: "diffusion_cinema",
      theme: "obsidian-editorial",
      width: 1920,
      height: 1080,
      fps: 30,
      noBgmConstraint: true,
      backgroundAudioAssetId: "bgm-1",
      shots: [
        {
          id: "s1",
          title: "Opening",
          kind: "template",
          componentId: "video_clip",
          durationInFrames: 90,
          visualDriver: "diffusion_i2v",
          props: { videoAssetId: "clip-1", muted: false },
        },
      ],
    });
    const project = {
      id: "nobgm",
      name: "No BGM",
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      storyboard: sb,
      assets: [
        {
          id: "bgm-1",
          kind: "audio",
          relativePath: "assets/bgm.mp3",
          sha256: "0".repeat(64),
          bytes: 100,
          mimeType: "audio/mpeg",
          createdAt: new Date().toISOString(),
        },
      ],
      customShots: {},
      renders: [],
    };
    expect(() => collectAudioClips(project as never)).toThrow(/noBgmConstraint/i);

    const twoShotSb = StoryboardSchema.parse({
      ...sb,
      noBgmConstraint: undefined,
      backgroundAudioAssetId: undefined,
      shots: [
        {
          id: "s1",
          title: "One",
          kind: "template",
          componentId: "video_clip",
          durationInFrames: 30,
          props: { videoAssetId: "clip-1" },
        },
        {
          id: "s2",
          title: "Two",
          kind: "template",
          componentId: "video_clip",
          durationInFrames: 90,
          props: { videoAssetId: "clip-2" },
        },
      ],
    });
    const spikes = filterSpikesOutsideCutWindows([1.0, 2.5], twoShotSb, 30);
    expect(spikes.masked).toContain(1.0);
    expect(spikes.unexpected).toEqual([2.5]);
  });

  it("isolates project diffusion defaults at <projectDir>/diffusion/defaults.json without bleeding globally", () => {
    const dataRoot = makeTmp("af-b7-def-global-");
    const projectDir = makeTmp("af-b7-def-proj-");
    const wb = writebackDiffusionDefaults({
      dataRoot,
      projectDir,
      providerId: "muse-video2",
      jobId: "diff_1",
      submittedAtMs: Date.now(),
      stage: "final",
      sourceProjectId: "guanyu",
      sourceJobId: "diff_1",
      patch: {
        model: "muse-video2",
        mode: "i2v",
        durationSec: 5,
        aspectRatio: "16:9",
      },
    });
    expect(wb.ok).toBe(true);
    expect(readDiffusionDefaults(dataRoot).videoProviders["muse-video2"]).toBeUndefined();
    const projectDefaults = loadProjectDiffusionDefaults(projectDir);
    expect(projectDefaults.videoProviders["muse-video2"]?.params.durationSec).toBe(5);
    expect(
      projectDefaults.videoProviders["muse-video2"]?.fieldMeta.durationSec?.sourceProjectId,
    ).toBe("guanyu");
  });

  it("detects residual bare reference tokens and threads axisLock/damageState/motifRefId from storyboard through cinematicMotion", () => {
    expect(findResidualReferenceIndices("Use Reference 2 and 图1 here")).toEqual(
      expect.arrayContaining(["Reference 2", "图1"]),
    );

    const sb = StoryboardSchema.parse({
      title: "Axis Lock Film",
      category: "cinematic_short",
      productionTrack: "diffusion_cinema",
      theme: "obsidian-editorial",
      width: 1920,
      height: 1080,
      fps: 30,
      shots: [
        {
          id: "s1",
          title: "Strike 1",
          kind: "template",
          componentId: "video_clip",
          durationInFrames: 60,
          sceneGroup: "duel",
          visualDriver: "diffusion_i2v",
          axisLock: "left_to_right",
          damageState: "cloak torn",
          motifRefId: "wine-cup",
          props: { videoAssetId: "c1" },
        },
        {
          id: "s2",
          title: "Strike 2",
          kind: "template",
          componentId: "video_clip",
          durationInFrames: 60,
          sceneGroup: "duel",
          visualDriver: "diffusion_i2v",
          axisLock: "right_to_left",
          motifRefId: "wine-cup",
          props: { videoAssetId: "c2" },
        },
      ],
    });
    const { spec } = storyboardToVideoPromptSpec(sb);
    expect(spec.shots[0]?.axisLock).toBe("left_to_right");
    expect(spec.shots[0]?.damageState).toBe("cloak torn");
    expect(spec.shots[0]?.motifRefId).toBe("wine-cup");
    const bp = videoPromptSpecToCinematicBlueprint(spec, undefined, {
      targetModelMode: "single_i2v",
    });
    const compiled = compileCinematicMotionBlueprint(bp, { repoRoot: path.resolve(".") });
    expect(compiled.prompt).toContain("axisLock=left_to_right");
    expect(compiled.prompt).toContain("motifRefId=wine-cup");
    expect(compiled.prompt).toContain("cloak torn");

    const advisories = analyzeStoryboardDirection(sb);
    expect(advisories.some((a) => /axis|180/i.test(`${a.code} ${a.message}`))).toBe(true);
  });

  it("exposes Zod enums in storyboardSchemaHints and uses referenceCutTimesSec in sequenceCompare", async () => {
    const hints = buildStoryboardSchemaHints() as Record<string, unknown>;
    const serialized = JSON.stringify(hints);
    expect(serialized).toContain("cinematic_short");
    expect(serialized).toContain("extreme_closeup");
    expect(serialized).toContain("whip_pan");
    expect(serialized).toContain("impact_burst");
    expect(serialized).toContain("cold_open_hook");

    const cmp = await compareVideoSequences({
      referenceCutTimesSec: [1.0, 2.0, 3.0],
      candidateCutTimesSec: [1.05, 2.1, 3.0],
      compareVisuals: false,
    } as never);
    expect(cmp.referenceCutCount).toBe(3);
    expect(cmp.avgCutErrorMs).toBeCloseTo(50, 0);
  });

  it("summarizes domain registry view metadata and enforces muse-video2 last_frame capability parity", () => {
    const loaded = loadRootPluginRegistry(path.resolve("."), { hydrateContext: false });
    const summary = summarizeRegistryForDomain(loaded, "video") as Record<string, unknown>;
    expect(summary.sourceSchemaVersion).toBeDefined();
    expect(summary.viewSchemaVersion).toBeDefined();
    expect(summary.sourceMode).toBeDefined();

    const muse = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!;
    expect(muse.supportsLastFrameDataUrl).toBe(false);
    expect(muse.modes).toEqual(["t2v", "i2v"]);
    const caps = describeVideoProviderCapabilities(muse);
    expect(caps.supportedRefRoles).not.toContain("last_frame");
    expect(caps.supportedRefRoles).not.toContain("tension_keyframe");

    const tmp = makeTmp("af-b8-http-");
    const lastFrameFile = path.join(tmp, "last.png");
    fs.writeFileSync(lastFrameFile, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(() =>
      buildHttpVideoRequestPayload(
        { ...muse, enabled: true, modes: ["t2v", "i2v", "first_last"] },
        {
          prompt: "test",
          mode: "first_last",
          durationSec: 4,
          outputPath: path.join(tmp, "out.mp4"),
          referencePaths: [{ role: "last_frame", path: lastFrameFile }],
        },
        "muse-video2",
      ),
    ).toThrow(/last_frame|supportsLastFrameDataUrl/i);
  });
});
