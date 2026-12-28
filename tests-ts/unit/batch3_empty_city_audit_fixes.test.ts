import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { summarizeProjectMutation } from "../../domains/video/src/mcp/handlers/context.js";
import { createProjectAndIdeationHandlers } from "../../domains/video/src/mcp/handlers/projectAndIdeationHandlers.js";
import { createTimelineHandlers } from "../../domains/video/src/mcp/handlers/timelineHandlers.js";
import { StoryboardSchema } from "../../domains/video/src/shared/contracts/project.js";
import { analyzeStoryboardDirection } from "../../domains/video/src/shared/directorAdvisories.js";
import {
  importReference,
  inspectReference,
  renderReferenceSheet,
} from "../../domains/video/src/shared/reference.js";
import { buildStoryboardSchemaHints } from "../../domains/video/src/shared/storyboardSchemaHints.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { DiffusionDefaultsStore } from "../../platform/config/diffusionDefaultsStore.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeTinyPng(filePath: string): void {
  // 1x1 gray PNG
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  fs.writeFileSync(filePath, bytes);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Batch 3 P2/P3 audit fixes (empty-city / 低云过境)", () => {
  it("P2-1: validates empty referenceId and classifies masterPlan siblings as sharedMasterShots", () => {
    const dataRoot = makeTmpDir("af-b3-ref-data-");
    const projectDir = makeTmpDir("af-b3-ref-proj-");
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({ id: "b3-ref-sheet", name: "Ref Sheet", projectDir });

    expect(() => inspectReference(ws, project.id, "   ")).toThrow(/non-empty 'referenceId'/);

    const png = path.join(projectDir, "anchor.png");
    writeTinyPng(png);
    ws.updateStoryboard(project.id, {
      ...project.storyboard,
      masterPlan: [
        {
          masterId: "m02",
          durationSec: 6,
          cuts: [
            { shotId: "s02_shirt", sourceInSec: 0, sourceOutSec: 1.5 },
            { shotId: "s03_drop", sourceInSec: 1.8, sourceOutSec: 3.3 },
          ],
        },
      ],
      shots: [
        {
          id: "s02_shirt",
          title: "Shirt",
          durationInFrames: 45,
          transition: "cut",
          visualDriver: "diffusion_i2v",
          kind: "custom",
          customFile: "shots/s02_shirt.tsx",
          props: {},
        },
        {
          id: "s03_drop",
          title: "Drop",
          durationInFrames: 45,
          transition: "cut",
          visualDriver: "diffusion_i2v",
          kind: "custom",
          customFile: "shots/s03_drop.tsx",
          props: {},
        },
      ],
    });
    importReference(ws, project.id, {
      sourcePath: png,
      scope: "shot",
      shotId: "s02_shirt",
      role: "first_frame",
    });

    const sheet = renderReferenceSheet(ws, project.id, { scope: "all" });
    expect(sheet.missingShotIds).toEqual([]);
    expect(sheet.sharedMasterShots).toEqual(["s03_drop"]);
  });

  it("P2-3: supports persistDurationDefault=false and skipActiveProviderUpdate=true in DiffusionDefaultsStore", () => {
    const dir = makeTmpDir("af-b3-def-");
    const storePath = path.join(dir, "defaults.json");
    const store = new DiffusionDefaultsStore(storePath);
    store.recordVideoLastUsed({
      jobId: "j1",
      providerId: "muse-video2",
      stage: "final",
      submittedAtMs: 1000,
      patch: { model: "muse-video2", durationSec: 6, resolution: "1080p" },
    });
    const res = store.recordVideoLastUsed({
      jobId: "j2",
      providerId: "muse-video2-b",
      stage: "final",
      submittedAtMs: 2000,
      persistDurationDefault: false,
      skipActiveProviderUpdate: true,
      patch: { model: "muse-video2", durationSec: 10, resolution: "1080p" },
    });
    expect(res.skippedFields).toContain("durationSec:persist_disabled");
    expect(res.skippedFields).toContain("activeVideoProviderId:persist_disabled");
    const loaded = store.read();
    expect(loaded.activeVideoProviderId).toBe("muse-video2");
    expect(loaded.videoProviders["muse-video2-b"]?.params.durationSec).toBeUndefined();
  });

  it("P2-5: quiets false-positive advisories on wordless diffusion_cinema masterPlan storyboards", () => {
    const board = StoryboardSchema.parse({
      title: "低云过境",
      category: "cinematic_short",
      productionTrack: "diffusion_cinema",
      fps: 30,
      width: 1920,
      height: 1080,
      masterPlan: [
        {
          masterId: "m02",
          durationSec: 6,
          cuts: [
            { shotId: "s02", sourceInSec: 0, sourceOutSec: 1.5 },
            { shotId: "s03", sourceInSec: 1.8, sourceOutSec: 3.3 },
          ],
        },
      ],
      shots: [
        {
          id: "s01",
          title: "Open",
          durationInFrames: 180,
          transition: "cut",
          sectionRole: "intro",
          beatIntent: "hook",
          visualDriver: "diffusion_i2v",
          kind: "custom",
          customFile: "shots/s01.tsx",
          props: {},
        },
        {
          id: "s02",
          title: "Shirt",
          durationInFrames: 45,
          transition: "cut",
          sectionRole: "pre_drop",
          beatIntent: "escalation",
          visualDriver: "diffusion_i2v",
          kind: "custom",
          customFile: "shots/s02.tsx",
          props: {},
        },
        {
          id: "s03",
          title: "Drop",
          durationInFrames: 45,
          transition: "cut",
          sectionRole: "pre_drop",
          beatIntent: "escalation",
          visualDriver: "diffusion_i2v",
          kind: "custom",
          customFile: "shots/s03.tsx",
          props: {},
        },
        {
          id: "s04",
          title: "Basin",
          durationInFrames: 60,
          transition: "cut",
          sectionRole: "pre_drop",
          beatIntent: "escalation",
          visualDriver: "diffusion_i2v",
          kind: "custom",
          customFile: "shots/s04.tsx",
          props: {},
        },
        {
          id: "s05",
          title: "Tower",
          durationInFrames: 210,
          transition: "cut",
          sectionRole: "pre_drop",
          beatIntent: "escalation",
          visualDriver: "diffusion_i2v",
          kind: "custom",
          customFile: "shots/s05.tsx",
          props: {},
        },
        {
          id: "s06",
          title: "Antenna",
          durationInFrames: 54,
          transition: "cut",
          sectionRole: "pre_drop",
          beatIntent: "escalation",
          visualDriver: "diffusion_i2v",
          kind: "custom",
          customFile: "shots/s06.tsx",
          props: {},
        },
        {
          id: "s07",
          title: "Silence",
          durationInFrames: 96,
          transition: "cut",
          sectionRole: "pre_drop",
          beatIntent: "escalation",
          narrativeSpec: {
            narrativeFunction: "quiet_before_drop",
            storyDelta: "All sound drops out",
          },
          visualDriver: "diffusion_i2v",
          kind: "custom",
          customFile: "shots/s07.tsx",
          props: {},
        },
        {
          id: "s08",
          title: "Ring",
          durationInFrames: 300,
          transition: "cut",
          sectionRole: "drop",
          beatIntent: "payoff",
          narrativeSpec: {
            narrativeFunction: "climax_release",
            storyDelta: "Ring drifts past tower",
          },
          visualDriver: "diffusion_i2v",
          kind: "custom",
          customFile: "shots/s08.tsx",
          props: {},
        },
      ],
    });
    const advisories = analyzeStoryboardDirection(board, {
      projectReferences: [{ id: "ref_s02", scope: "shot", shotId: "s02", mediaKind: "image" }],
    });
    const codes = new Set(advisories.map((a) => a.code));
    expect(codes.has("missing_visual_breathing_beat")).toBe(false);
    expect(codes.has("flat_energy_curve")).toBe(false);
    const missingRef = advisories.find((a) => a.code === "missing_scene_reference");
    expect(missingRef?.shotIds).not.toContain("s03");
  });

  it("P2-6 & P3-1: exposes compact summary helper, sectionRole schema hints, storyboard schema action, and clear media_project(get) error", async () => {
    const dataRoot = makeTmpDir("af-b3-dx-data-");
    const projectDir = makeTmpDir("af-b3-dx-proj-");
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({ id: "b3-dx", name: "DX Test", projectDir });

    const summary = summarizeProjectMutation(project, { shotId: "s01" });
    expect(summary).toMatchObject({
      ok: true,
      projectId: "b3-dx",
      shotId: "s01",
      shotCount: project.storyboard.shots.length,
    });
    expect("storyboard" in summary).toBe(false);

    const hints = buildStoryboardSchemaHints();
    expect(hints.sectionRole).toContain("drop");
    expect(hints.sectionRole).toContain("outro");

    const timeline = createTimelineHandlers({
      repoRoot: path.resolve("."),
      dataRoot,
      workspace: ws,
      readLegacyConfig: () => ({ videoProviders: [], audioTools: [] }),
    } as never);
    const schemaOut = (await timeline.storyboard_manage!({ action: "schema" })) as {
      data: { sectionRole: string[] };
    };
    expect(schemaOut.data.sectionRole).toContain("drop");

    const projHandlers = createProjectAndIdeationHandlers({
      repoRoot: path.resolve("."),
      dataRoot,
      workspace: ws,
      readLegacyConfig: () => ({ videoProviders: [], audioTools: [] }),
    } as never);
    await expect(projHandlers.media_project!({ action: "get", projectDir })).rejects.toThrow(
      /requires 'projectId'/,
    );
  });

  it("P3-2: documents approved_with_role_bypass_warning in docs/platform-architecture.md", () => {
    const doc = fs.readFileSync(
      path.join(path.resolve("."), "docs/platform-architecture.md"),
      "utf8",
    );
    expect(doc).toContain("approved_with_role_bypass_warning");
  });
});
