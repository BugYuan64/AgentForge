import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "@remotion/bundler";
import {
  type HeadlessBrowser,
  openBrowser,
  renderStill,
  selectComposition,
} from "@remotion/renderer";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildVoiceAlignedSubtitleCues,
  type CaptionEntry,
  generateDeterministicWav,
  syncAudioTimeline,
} from "../../domains/video/src/shared/audio.js";
import {
  type CustomShot,
  type Storyboard,
  StoryboardSchema,
  SubtitleCueSchema,
  totalStoryboardFrames,
} from "../../domains/video/src/shared/contracts/project.js";
import { sha256Json } from "../../domains/video/src/shared/hash.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  type CustomShotBatchEntry,
  typecheckFilesInProcess,
  writeCustomShotsBatch,
} from "../../domains/video/src/video-code/customShotSandbox.js";
import {
  computeSegmentCachePayload,
  planPreviewSheetTargets,
  planRenderSegments,
  shouldSegment,
  VideoRenderer,
} from "../../domains/video/src/video-code/renderer.js";

vi.mock("@remotion/bundler", () => ({ bundle: vi.fn() }));
vi.mock("@remotion/renderer", () => ({
  openBrowser: vi.fn(),
  selectComposition: vi.fn(),
  renderStill: vi.fn(),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn(
      (
        _command: string,
        args: string[],
        _options: object,
        callback: (error: Error | null, stdout?: string) => void,
      ) => {
        fs.writeFileSync(args.at(-1)!, "stitched preview");
        callback(null, "");
      },
    ),
  };
});
vi.mock("typescript", async (importOriginal) => {
  const actual = (await importOriginal<{ default: typeof ts }>()).default;
  return { default: { ...actual, createProgram: vi.fn(actual.createProgram) } };
});

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function createWorkspace() {
  const dataRoot = fs.mkdtempSync(path.join(tempRoot, "vc-iteration-test-"));
  tempDirs.push(dataRoot);
  const workspace = new VideoWorkspace(dataRoot);
  const project = workspace.createProject({
    id: "iteration",
    name: "Iteration tests",
    templateId: "tpl-motion-poster",
  });
  const { projectDir } = workspace.getProjectPaths(project.id);
  return { workspace, project, projectDir, dataRoot };
}

function customShot(id: string, durationInFrames = 60): CustomShot {
  return {
    id,
    title: id,
    kind: "custom",
    durationInFrames,
    transition: "cut",
    customFile: `shots/${id}.tsx`,
    props: {},
  };
}

function storyboard(shots: Storyboard["shots"], options?: Partial<Storyboard>): Storyboard {
  return StoryboardSchema.parse({
    title: "Storyboard",
    category: "motion_poster",
    shots,
    ...options,
  });
}

function caption(text: string, startMs: number, endMs: number): CaptionEntry {
  return { text, startMs, endMs, timestampMs: (startMs + endMs) / 2, confidence: 1 };
}

function batchEntries(): CustomShotBatchEntry[] {
  return ["intro", "body", "outro"].map((shotId) => ({
    shotId,
    presetShot: customShot(shotId),
    tsxCode: `import { AbsoluteFill } from "remotion";\nexport const CustomShot = () => <AbsoluteFill>${shotId}</AbsoluteFill>;`,
  }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    if (
      path.dirname(path.resolve(dir)) !== tempRoot ||
      !path.basename(dir).startsWith("vc-iteration-test-")
    ) {
      throw new Error(`Unexpected iteration test directory '${dir}'`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("incremental render planning", () => {
  it("automatically segments eligible storyboards starting at 120 frames", () => {
    const board = storyboard([customShot("a", 59), customShot("b")]);
    expect(shouldSegment(board, totalStoryboardFrames(board))).toBe(false);
    expect(shouldSegment(board, 119, { segmented: true })).toBe(true);
    board.shots[0]!.durationInFrames++;
    expect(shouldSegment(board, totalStoryboardFrames(board), { segmented: "auto" })).toBe(true);
    expect(shouldSegment(board, 120, { segmented: false })).toBe(false);
    expect(shouldSegment(board, 120, { segmented: true, codec: "vp9", transparent: true })).toBe(
      false,
    );
    expect(shouldSegment(board, 120, { segmented: true }, board.shots[0])).toBe(false);
    expect(
      shouldSegment({ ...board, enableCompositionAudio: true }, 120, { segmented: true }),
    ).toBe(false);
    expect(
      shouldSegment({ ...board, shots: board.shots.slice(0, 1) }, 120, { segmented: true }),
    ).toBe(false);
  });

  it("reuses unchanged shot cores after upstream and downstream retiming when the progress bar is disabled", () => {
    const original = storyboard([customShot("a"), customShot("b"), customShot("c")], {
      showProgressBar: false,
    });
    const upstream = storyboard([customShot("a", 75), customShot("b"), customShot("c")], {
      showProgressBar: false,
    });
    const downstream = storyboard([customShot("a"), customShot("b"), customShot("c", 75)], {
      showProgressBar: false,
    });
    const payload = (board: Storyboard) =>
      computeSegmentCachePayload(board, planRenderSegments(board)[1]!, 0.5);
    expect(payload(original)).toMatchObject({
      localStartOffset: 0,
      frameCount: 60,
      showProgressBar: false,
    });
    for (const key of ["startFrame", "endFrame", "totalFrames"])
      expect(payload(original)).not.toHaveProperty(key);
    expect(sha256Json(payload(original))).toBe(sha256Json(payload(upstream)));
    expect(sha256Json(payload(original))).toBe(sha256Json(payload(downstream)));
    for (const showProgressBar of [true, undefined]) {
      const oldPayload = payload({ ...original, showProgressBar });
      expect(oldPayload).toMatchObject({ startFrame: 60, endFrame: 119, totalFrames: 180 });
      expect(sha256Json(oldPayload)).not.toBe(
        sha256Json(payload({ ...upstream, showProgressBar })),
      );
      expect(sha256Json(oldPayload)).not.toBe(
        sha256Json(payload({ ...downstream, showProgressBar })),
      );
    }
  });

  it("includes local trims in a shot core and preserves global timing for transition seams", () => {
    const incoming = {
      ...customShot("b"),
      transition: "fade" as const,
      transitionDurationInFrames: 10,
    };
    const board = storyboard([customShot("a"), incoming], { showProgressBar: false });
    const [outgoing, seam, core] = planRenderSegments(board);
    expect(computeSegmentCachePayload(board, outgoing!, 1)).toMatchObject({
      localStartOffset: 0,
      frameCount: 50,
    });
    expect(computeSegmentCachePayload(board, core!, 1)).toMatchObject({
      localStartOffset: 10,
      frameCount: 50,
    });
    expect(computeSegmentCachePayload(board, seam!, 1)).toMatchObject({
      startFrame: 50,
      endFrame: 59,
      totalFrames: 110,
    });
  });

  it("plans midpoint frames and settled tri samples on an overlap-aware timeline", () => {
    const board = storyboard([
      customShot("a"),
      { ...customShot("b", 40), transition: "fade", transitionDurationInFrames: 10 },
    ]);
    expect(planPreviewSheetTargets(board)).toEqual([
      { shotId: "a", title: "a", localFrame: 30, globalFrame: 30, tag: "mid" },
      { shotId: "b", title: "b", localFrame: 20, globalFrame: 70, tag: "mid" },
    ]);
    expect(planPreviewSheetTargets(board, { sampleMode: "tri" })).toEqual([
      { shotId: "a", title: "a", localFrame: 0, globalFrame: 0, tag: "open" },
      { shotId: "a", title: "a", localFrame: 30, globalFrame: 30, tag: "mid" },
      { shotId: "a", title: "a", localFrame: 49, globalFrame: 49, tag: "end" },
      { shotId: "b", title: "b", localFrame: 10, globalFrame: 60, tag: "open" },
      { shotId: "b", title: "b", localFrame: 20, globalFrame: 70, tag: "mid" },
      { shotId: "b", title: "b", localFrame: 32, globalFrame: 82, tag: "end" },
    ]);
    expect(planPreviewSheetTargets(board, { sampleMode: "tri", maxShots: 1 })).toHaveLength(3);
    const long = storyboard(Array.from({ length: 27 }, (_, i) => customShot(`shot-${i}`)));
    expect(planPreviewSheetTargets(long)).toHaveLength(24);
  });
});

describe("preview sheet orchestration", () => {
  it("reuses one composition and browser, publishes one sheet, and skips rendering on cache hits", async () => {
    const { workspace, project, projectDir, dataRoot } = createWorkspace();
    const close = vi.fn(async () => {});
    const browser = { close } as unknown as HeadlessBrowser;
    vi.mocked(openBrowser).mockResolvedValue(browser);
    vi.mocked(selectComposition).mockResolvedValue({ id: "StoryboardVideo" } as Awaited<
      ReturnType<typeof selectComposition>
    >);
    vi.mocked(renderStill).mockImplementation(async ({ output }) => {
      fs.writeFileSync(output!, "preview tile");
      return {} as Awaited<ReturnType<typeof renderStill>>;
    });
    // The test repo has no Draco assets, so the asset server takes its no-listener path.
    const renderer = new VideoRenderer(workspace, {
      repoRoot: dataRoot,
      browserExecutablePath: "mock-chromium",
    });
    const first = await renderer.renderStoryboardPreviewSheet(project.id, {
      sampleMode: "tri",
      maxShots: 1,
    });
    expect(first).toMatchObject({ rows: 1, columns: 3, cacheHit: false });
    expect(first.relativePath).toMatch(/^renders\/stills\/preview-sheet-[0-9a-f]{12}\.png$/);
    expect(first.width).toBe(3 * Math.round(project.storyboard.width / 2) + 32);
    expect(first.height).toBe(Math.round(project.storyboard.height / 2) + 16);
    expect(fs.readFileSync(first.absolutePath, "utf8")).toBe("stitched preview");
    expect(bundle).toHaveBeenCalledTimes(1);
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(selectComposition).toHaveBeenCalledWith(
      expect.objectContaining({ id: "StoryboardVideo", puppeteerInstance: browser }),
    );
    expect(vi.mocked(renderStill).mock.calls.map(([{ frame }]) => frame)).toEqual(
      first.tiles.map(({ globalFrame }) => globalFrame),
    );
    expect(execFile).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([
        "-filter_complex",
        expect.stringContaining("tile=3x1:padding=8:margin=8:color=0x111318"),
      ]),
      expect.anything(),
      expect.any(Function),
    );
    expect(close).toHaveBeenCalledTimes(1);
    const stillsDir = path.join(projectDir, "renders", "stills");
    expect(fs.readdirSync(stillsDir).sort()).toEqual(
      ["latest-verified-preview.json", path.basename(first.absolutePath)].sort(),
    );

    const cached = await renderer.renderStoryboardPreviewSheet(project.id, {
      sampleMode: "tri",
      maxShots: 1,
    });
    expect(cached).toMatchObject({ absolutePath: first.absolutePath, cacheHit: true });
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(renderStill).toHaveBeenCalledTimes(3);

    vi.mocked(renderStill).mockRejectedValueOnce(new Error("Still failed"));
    await expect(
      renderer.renderStoryboardPreviewSheet(project.id, {
        sampleMode: "tri",
        maxShots: 1,
        force: true,
      }),
    ).rejects.toThrow("Still failed");
    expect(close).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(stillsDir).sort()).toEqual(
      ["latest-verified-preview.json", path.basename(first.absolutePath)].sort(),
    );
    expect(fs.readFileSync(first.absolutePath, "utf8")).toBe("stitched preview");
  });
});

describe("voice-aligned subtitle cues", () => {
  it("retains character styling across timed phrases and splits at clause and word boundaries", () => {
    const cues = buildVoiceAlignedSubtitleCues(
      "[gold:Hold steady], [accent:then move] through the [danger:red door]. [#31FF02:Now!]",
      [
        caption("Hold steady, then move through the red door.", -10, 1800),
        caption("Now!", 1750, 2400),
      ],
      30,
      66,
      { maxCharsPerCue: 18, emphasisPalette: { gold: "#FFA100" }, position: "top" },
    );
    expect(cues.map(({ text }) => text)).toEqual([
      "Hold steady,",
      "then move through",
      "the red door.",
      "Now!",
    ]);
    expect(cues[0]).toMatchObject({ startFrame: 0, position: "top" });
    expect(cues.at(-1)).toMatchObject({ endFrame: 66 });
    expect(cues.flatMap(({ spans }) => spans)).toEqual(
      expect.arrayContaining([
        { text: "Hold steady", tone: "gold", color: "#FFA100", bold: true },
        { text: "then move", tone: "accent", color: "#6EE7FF", bold: true },
        { text: "red door", tone: "danger", color: "#E04A32", bold: true },
        { text: "Now!", color: "#31FF02", bold: true },
      ]),
    );
    for (const [i, cue] of cues.entries()) {
      expect(SubtitleCueSchema.parse(cue)).toEqual(cue);
      expect(cue.startFrame).toBeGreaterThanOrEqual(cues[i - 1]?.endFrame ?? 0);
      expect(cue.endFrame).toBeGreaterThan(cue.startFrame);
      expect(cue.spans?.map(({ text }) => text).join("")).toBe(cue.text);
    }
  });

  it("uses script-sensitive defaults and enforces the 40-cue schema cap", () => {
    const cjk = "\u4e00".repeat(23);
    const latin = "alpha ".repeat(10).trim();
    const cues = buildVoiceAlignedSubtitleCues(
      `${cjk} ${latin}`,
      [caption(cjk, 0, 1000), caption(latin, 1000, 2000)],
      30,
      60,
    );
    expect(cues.slice(0, 2).every((cue) => cue.text!.length <= 22)).toBe(true);
    expect(cues.slice(2).every((cue) => cue.text!.length <= 48)).toBe(true);
    expect(
      cues
        .map(({ text }) => text)
        .join(" ")
        .replaceAll(" ", ""),
    ).toBe(cjk + latin.replaceAll(" ", ""));
    const many = Array.from({ length: 45 }, (_, i) => caption("go", i * 100, (i + 1) * 100));
    expect(buildVoiceAlignedSubtitleCues("go ".repeat(45), many, 30, 180)).toHaveLength(40);
  });

  it.each([false, true])(
    "uses native or fallback timings and only overwrites authored cues when requested (%s)",
    async (overwriteSubtitleCues) => {
      const { workspace, project } = createWorkspace();
      const authored = [{ startFrame: 0, endFrame: 10, text: "Hand-timed" }];
      const narrationText = "[gold:Hold] [accent:the line], [danger:then run]!";
      const raw = "Hold the line, then run!";
      workspace.updateStoryboard(
        project.id,
        storyboard([
          { ...customShot("native"), narrationText },
          { ...customShot("authored"), narrationText, subtitleCues: authored },
        ]),
        project.revision,
      );
      const audio = { wavBuffer: generateDeterministicWav({ durationSec: 2 }), durationSec: 2 };
      const synthesize = vi.fn(
        async (_text: string): Promise<typeof audio & { captions?: CaptionEntry[] }> => audio,
      );
      synthesize.mockResolvedValueOnce({ ...audio, captions: [caption(raw, 400, 1600)] });
      const synced = await syncAudioTimeline(workspace, project.id, {
        ttsProvider: { name: "test", synthesize },
        generateSubtitleCues: true,
        generateCaptions: true,
        ...(overwriteSubtitleCues && { overwriteSubtitleCues }),
        maxCueChars: 14,
      });
      expect(synthesize.mock.calls).toEqual([[raw], [raw]]);
      const [native, protectedShot] = synced.project.storyboard.shots;
      expect(native?.captionAssetId).toBeDefined();
      expect(native?.subtitleCues?.[0]?.startFrame).toBe(12);
      expect(native?.subtitleCues?.at(-1)?.endFrame).toBe(48);
      expect(
        native?.subtitleCues?.flatMap(({ spans }) => spans?.map(({ tone }) => tone) ?? []),
      ).toEqual(expect.arrayContaining(["gold", "accent", "danger"]));
      expect(synced.syncedShots[0]?.subtitleCueCount).toBe(native?.subtitleCues?.length);
      if (overwriteSubtitleCues) {
        expect(protectedShot?.subtitleCues?.[0]).toMatchObject({
          startFrame: 2,
          text: "Hold the line,",
        });
        expect(synced.syncedShots[1]?.subtitleCueCount).toBe(protectedShot?.subtitleCues?.length);
      } else {
        expect(protectedShot?.subtitleCues).toEqual(authored);
        expect(synced.syncedShots[1]).not.toHaveProperty("subtitleCueCount");
      }
    },
  );
});

describe("atomic custom shot batches", () => {
  it("validates three shots with one TS Program and saves one revision", async () => {
    const { workspace, project, projectDir } = createWorkspace();
    const entries = batchEntries();
    const sharedDir = path.join(projectDir, "shots", "_shared");
    fs.mkdirSync(sharedDir);
    fs.writeFileSync(path.join(sharedDir, "label.ts"), 'export const label = "Shared label";');
    entries[1]!.tsxCode = `import { label } from "./_shared/label.js";\nexport const CustomShot = () => <div>{label}</div>;`;
    const save = vi.spyOn(workspace, "saveProject");
    const written = await writeCustomShotsBatch(workspace, project.id, entries, {
      repoRoot,
      expectedRevision: project.revision,
    });
    expect(written.diagnostics).toEqual([]);
    expect(written.ok).toBe(true);
    expect(ts.createProgram).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(workspace.loadProject(project.id).revision).toBe(project.revision + 1);
    for (const [i, { shotId, tsxCode }] of entries.entries()) {
      expect(written.results[i]).toMatchObject({ ok: true, shotId, diagnostics: [] });
      expect(fs.readFileSync(path.join(projectDir, "shots", `${shotId}.tsx`), "utf8")).toBe(
        tsxCode,
      );
    }
    const cold = vi.mocked(ts.createProgram).mock.results[0]!.value;
    const firstTarget = path.join(projectDir, "shots", "intro.tsx");
    fs.writeFileSync(firstTarget, "export const CustomShot: number = 'changed';");
    const errors = typecheckFilesInProcess(projectDir, [firstTarget], repoRoot);
    expect(errors.get(firstTarget)?.join("\n")).toMatch(/TS2322/);
    const warm = vi.mocked(ts.createProgram).mock.results[1]!.value;
    const libPath = cold
      .getSourceFiles()
      .find((source: ts.SourceFile) => source.fileName.endsWith("/lib.es2023.d.ts"))?.fileName;
    expect(libPath).toBeDefined();
    expect(warm.getSourceFile(libPath!)).toBe(cold.getSourceFile(libPath!));
  });

  it.each([
    { source: "export const CustomShot: number = 'invalid';", diagnostic: /TS2322/, programs: 1 },
    {
      source: 'import "node:fs"; export const CustomShot = () => null;',
      diagnostic: /Forbidden module/,
      programs: 0,
    },
  ])(
    "rolls back all three shots if one fails validation ($diagnostic)",
    async ({ source, diagnostic, programs }) => {
      const { workspace, project, projectDir } = createWorkspace();
      const entries = batchEntries();
      entries[1]!.tsxCode = source;
      const save = vi.spyOn(workspace, "saveProject");
      const result = await writeCustomShotsBatch(workspace, project.id, entries, {
        repoRoot,
        expectedRevision: project.revision,
      });
      expect(result.ok).toBe(false);
      expect(result.results.map(({ ok }) => ok)).toEqual([false, false, false]);
      expect(result.results[1]?.diagnostics.join("\n")).toMatch(diagnostic);
      expect(result.diagnostics.join("\n")).toMatch(diagnostic);
      expect(ts.createProgram).toHaveBeenCalledTimes(programs);
      expect(save).not.toHaveBeenCalled();
      expect(workspace.loadProject(project.id)).toEqual(project);
      expect(fs.readdirSync(path.join(projectDir, "shots"))).toEqual([]);
    },
  );

  it("reports shared module errors and restores existing shot bytes on failure", async () => {
    const { workspace, project, projectDir } = createWorkspace();
    const entries = batchEntries();
    const initial = await writeCustomShotsBatch(workspace, project.id, entries.slice(0, 1), {
      repoRoot,
      skipTypecheck: true,
    });
    expect(initial.ok).toBe(true);
    const sharedDir = path.join(projectDir, "shots", "_shared");
    fs.mkdirSync(sharedDir);
    fs.writeFileSync(path.join(sharedDir, "value.ts"), "export const value: number = 'invalid';");
    const replacement = { ...entries[0]!, tsxCode: "export const CustomShot = () => null;" };
    const result = await writeCustomShotsBatch(workspace, project.id, [replacement, entries[1]!], {
      repoRoot,
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.join("\n")).toMatch(/value\.ts.*TS2322/);
    expect(workspace.loadProject(project.id).revision).toBe(initial.project?.revision);
    expect(fs.readFileSync(path.join(projectDir, "shots", "intro.tsx"), "utf8")).toBe(
      entries[0]!.tsxCode,
    );
    expect(fs.existsSync(path.join(projectDir, "shots", "body.tsx"))).toBe(false);
  });

  it("rejects duplicate shot IDs and stale revisions before compiling", async () => {
    const { workspace, project } = createWorkspace();
    const [entry] = batchEntries();
    const duplicate = await writeCustomShotsBatch(workspace, project.id, [entry!, entry!], {
      repoRoot,
    });
    expect(duplicate.diagnostics.join("\n")).toMatch(/Duplicate shot id/);
    const stale = await writeCustomShotsBatch(workspace, project.id, [entry!], {
      repoRoot,
      expectedRevision: project.revision + 1,
    });
    expect(stale.diagnostics.join("\n")).toMatch(/Revision conflict/);
    expect(ts.createProgram).not.toHaveBeenCalled();
    expect(workspace.loadProject(project.id)).toEqual(project);
  });
});
