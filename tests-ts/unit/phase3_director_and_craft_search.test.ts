import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Shot,
  type Storyboard,
  StoryboardSchema,
} from "../../domains/video/src/shared/contracts/project.js";
import { analyzeStoryboardDirection } from "../../domains/video/src/shared/directorAdvisories.js";
import { searchResourceLibrary } from "../../domains/video/src/shared/resourceLibrary.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { buildRolePrompt } from "../../domains/video/src/workers/executors/apiAdapter.js";
import { prepareIsolatedWorkerBundle } from "../../domains/video/src/workers/injector.js";
import { CreativeProposalBundleSchema } from "../../platform/contracts/proposals.js";

const tempRoot = fs.realpathSync(os.tmpdir());
const fixturePrefix = "videocreator-phase3-";
const fixtures: string[] = [];

function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(tempRoot, fixturePrefix));
  fixtures.push(root);
  return root;
}

function writeFixture(root: string, relativePath: string, content: string) {
  const filename = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, content);
  return filename;
}

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    if (path.dirname(root) !== tempRoot || !path.basename(root).startsWith(fixturePrefix)) {
      throw new Error("Unexpected Phase 3 fixture cleanup path");
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeStoryboard(shots: Partial<Shot>[], overrides: Partial<Storyboard> = {}): Storyboard {
  return StoryboardSchema.parse({
    title: "The tidal clock",
    category: "narrative_story",
    fps: 30,
    subtitleStyle: { mode: "cinema_clean" },
    shots: shots.map((shot, index) => {
      const id = `beat-${index + 1}`;
      return {
        id,
        title: `Beat ${index + 1}`,
        durationInFrames: 90,
        kind: "custom",
        customFile: `shots/${id}.tsx`,
        transition: "cut",
        ...shot,
      };
    }),
    ...overrides,
  });
}

describe("storyboard direction advisories", () => {
  it("detects all six advisory codes without repeating a scale run", () => {
    const storyboard = makeStoryboard(
      Array.from({ length: 5 }, (_, index) => ({
        durationInFrames: 210,
        shotScale: "medium",
        beatIntent: index === 1 ? "freeze" : "setup",
        ...(index === 0 ? { subtitle: `[gold:${"潮".repeat(23)}]` } : {}),
      })),
    );
    const advisories = analyzeStoryboardDirection(storyboard);
    expect([...new Set(advisories.map(({ code }) => code))].sort()).toEqual([
      "flat_color_script",
      "flat_energy_curve",
      "long_cinema_subtitle",
      "long_static_hold",
      "missing_opening_hook",
      "missing_story_blueprint",
      "missing_visual_world_bible",
      "monotonous_shot_scale",
      "robotic_uniform_durations",
      "thin_scene_detail",
    ]);
    expect(advisories.filter(({ code }) => code === "monotonous_shot_scale")).toMatchObject([
      { severity: "suggestion", shotIds: storyboard.shots.map(({ id }) => id) },
    ]);
    expect(advisories.filter(({ code }) => code === "long_static_hold")).toHaveLength(4);
    expect(advisories.find(({ code }) => code === "missing_opening_hook")).toMatchObject({
      severity: "warning",
      shotIds: ["beat-1"],
    });
  });

  it("finds missing scale metadata in longer stories and stays quiet on simple boards", () => {
    const shots = [{ beatIntent: "hook" as const }, {}, {}, {}, {}];
    expect(analyzeStoryboardDirection(makeStoryboard(shots))).toContainEqual(
      expect.objectContaining({ code: "monotonous_shot_scale", severity: "warning" }),
    );
    expect(analyzeStoryboardDirection(makeStoryboard([{}, {}]))).toEqual([]);
    expect(analyzeStoryboardDirection(makeStoryboard(shots.slice(0, 1)))).toEqual([]);
  });

  it("checks both cue representations and ignores markup, hidden fallback copy, and exact limits", () => {
    const storyboard = makeStoryboard([
      {
        subtitle: "A".repeat(56),
        subtitleCues: [{ startFrame: 0, endFrame: 45, text: `[gold:${"A".repeat(55)}]` }],
      },
      {
        subtitleCues: [
          {
            startFrame: 0,
            endFrame: 45,
            spans: [{ text: "潮".repeat(12) }, { text: "汐".repeat(11) }],
          },
        ],
      },
      {
        beatIntent: "hook",
        transition: "fade",
        transitionDurationInFrames: 15,
        subtitleCues: [{ startFrame: 0, endFrame: 45, text: "A".repeat(56) }],
      },
    ]);
    expect(analyzeStoryboardDirection(storyboard)).toMatchObject([
      { code: "long_cinema_subtitle", severity: "warning", shotIds: ["beat-2"] },
      { code: "long_cinema_subtitle", severity: "warning", shotIds: ["beat-3"] },
      {
        code: "missing_story_blueprint",
        severity: "warning",
        shotIds: ["beat-1", "beat-2", "beat-3"],
      },
      {
        code: "thin_scene_detail",
        severity: "suggestion",
        shotIds: ["beat-1", "beat-2", "beat-3"],
      },
    ]);
  });

  it("emits no advisories for a hook-opened, scale-varied narrative with caption progression", () => {
    const detail = {
      layerPlan: { foreground: "spray", midground: "dial", background: "harbor" },
      lightingMood: "side window light",
      colorDirection: { dominantColors: ["slate", "brass"], accentColor: "amber" },
      narrativeSpec: {
        narrativeFunction: "rising_turn" as const,
        storyDelta: "The brass tide dial advances one notch as the harbor water climbs.",
        causalBridgeFromPrev: "Water rises from the previous frame, lifting the float.",
      },
    };
    const storyboard = makeStoryboard(
      [
        {
          ...detail,
          shotScale: "extreme_wide",
          cameraAngle: "high_angle",
          beatIntent: "hook",
          durationInFrames: 105,
          impactProfile: { energy: 4, cameraPreset: "slow_push" },
          subtitle: "潮汐时钟",
        },
        {
          ...detail,
          shotScale: "closeup",
          cameraAngle: "low_angle",
          durationInFrames: 45,
          impactProfile: { energy: 2, cameraPreset: "still_breathe" },
          subtitle: "The float rises",
        },
        {
          ...detail,
          shotScale: "medium",
          cameraAngle: "eye_level",
          durationInFrames: 200,
          impactProfile: { energy: 3, cameraPreset: "slow_push" },
          subtitleCues: [
            { startFrame: 0, endFrame: 97, text: "The dial turns" },
            { startFrame: 97, endFrame: 200, text: "High tide" },
          ],
        },
        {
          ...detail,
          shotScale: "top_down",
          cameraAngle: "birds_eye",
          durationInFrames: 180,
          impactProfile: { energy: 5, cameraPreset: "dramatic_pull" },
        },
        {
          ...detail,
          shotScale: "wide",
          cameraAngle: "eye_level",
          beatIntent: "payoff",
          durationInFrames: 135,
          impactProfile: { energy: 2, cameraPreset: "still_breathe" },
        },
      ],
      {
        styleBible: { worldMedium: "Etched brass", recurringSymbols: ["Tide dial"] },
        storyBlueprint: {
          premise: "An etched brass harbor tide clock tracks the rising storm surge.",
          centralConflictOrQuestion: "Will the harbor gates close before high tide peaks?",
          protagonistOrCarrier: "Etched brass tide dial",
          emotionalArc: ["calm harbor", "rising surge", "high tide peak", "quiet ebb"],
          turningPoint: "The dial strikes high tide as the harbor surge crests.",
          bookendCallback: "Calm harbor dial returns to dusk light.",
        },
      },
    );
    expect(analyzeStoryboardDirection(storyboard)).toEqual([]);
  });
});

describe("craft-only resource library search", () => {
  it("projects craft fields and preserves search filters, source, and requested previews", () => {
    const root = fixtureRoot();
    const relativeDir = "3d-modeling/02-methalox-engine-tour";
    const projectDir = path.join(root, "domains/video/presets/library", relativeDir);
    const craft = {
      whyItShines: ["Staggered reveals make dense assemblies legible"],
      moduleMap: [{ module: "Camera", role: "Frames the assembly", files: ["source/index.html"] }],
      extractablePatterns: ["Alternate wide context with close details"],
      reuseModes: ["inspect_pattern"],
      searchKeywordsZh: ["爆炸图"],
      domains: ["video"],
    };
    const project = {
      id: "02-methalox-engine-tour",
      rank: 2,
      category: "3d-modeling",
      title: "Assembly tour",
      license: "MIT",
      relativeDir,
      entryPoint: "source/index.html",
      previewImage: "preview/cover.png",
      priorityScore: { total: 20 },
      videoCreatorIntegration: { recommendedUse: "record", notes: "Use the original look" },
      ...craft,
    };
    writeFixture(
      root,
      "domains/video/presets/library/catalog.json",
      JSON.stringify({ projects: [project] }),
    );
    const readme = "# Assembly pacing";
    const content = "<main>Assembly</main>";
    writeFixture(projectDir, "README.md", readme);
    writeFixture(projectDir, "source/index.html", content);
    const previewAbsolutePath = writeFixture(projectDir, "preview/cover.png", "fixture preview");
    const filters = {
      viewMode: "craft_only",
      itemId: project.id,
      query: "爆炸图 camera",
      domain: "video",
      reuseMode: "inspect_pattern",
    } as const;
    const details = searchResourceLibrary(root, {
      ...filters,
      includeSource: true,
      sourceFile: "index.html",
      includePreview: true,
    });
    expect(details.items).toStrictEqual([
      {
        ...craft,
        id: project.id,
        rank: project.rank,
        category: project.category,
        title: project.title,
        license: project.license,
        commercialSafe: true,
        priorityScore: 20,
        readme,
        sourceFiles: ["index.html"],
        selectedSource: { path: "index.html", content, truncated: false },
        previewAbsolutePath,
      },
    ]);
    const [basic] = searchResourceLibrary(root, filters).items;
    expect(basic).not.toHaveProperty("previewAbsolutePath");
    expect(basic).not.toHaveProperty("sourceFiles");
    expect(searchResourceLibrary(root, { ...filters, domain: "game" }).items).toEqual([]);
    expect(searchResourceLibrary(root, { ...filters, reuseMode: "reference_style" }).items).toEqual(
      [],
    );
    expect(searchResourceLibrary(root, { ...filters, query: "no match" }).items).toEqual([]);
    expect(searchResourceLibrary(root, { itemId: project.id }).items[0]).toMatchObject({
      entryPoint: "source/index.html",
      recommendedUse: "record",
      recording: { libraryItemId: project.id, clean: true },
      previewAbsolutePath,
    });
  });
});

describe("concept-first director ideation", () => {
  it("preserves thematic lenses, visual worlds with gradients, and authoring modes", () => {
    const proposals = [
      {
        id: "scroll",
        title: "The tidal scroll",
        thematicLens: "A Song-era river scroll reveals how water travels through the town",
        visualWorld: {
          medium: "Ink on silk",
          semanticColorPairs: { current: ["#284A60", "#90C2D2"] },
          typographyVoice: "Hand-lettered annotations",
          recurringSymbols: ["River bend", "Ferry"],
        },
        authoringMode: "hybrid_ai_plus_code",
        styleDirection: "Slow lateral ink landscape unfolding by parallax",
        flowStructure: ["Reveal the ferry", "Track the river inland"],
      },
      {
        id: "clock",
        title: "The tide clock",
        thematicLens: "A brass tide clock explains opposing forces through visible gears",
        visualWorld: {
          medium: "Etched brass diorama",
          semanticColorPairs: { gear: "#AE7F37" },
          typographyVoice: "Stamped dial numerals",
          recurringSymbols: ["Escapement gear"],
        },
        authoringMode: "bespoke_custom_world",
        styleDirection: "Macro photography with hard reflections on brass",
        flowStructure: ["Open inside the escapement", "Pull back to read the dial"],
      },
      {
        id: "diagram",
        title: "Tide diagram",
        thematicLens: "Make the tide predictable through a repeating visual cycle",
        visualWorld: {
          medium: "Printed vector diagram",
          semanticColorPairs: { water: "#3A749B" },
          typographyVoice: "Geometric sans labels",
          recurringSymbols: ["Arrow", "Moon"],
        },
        authoringMode: "preset_accelerated",
        styleDirection: "Flat vector geometry with incremental reveals",
        flowStructure: ["Present the cycle at full scale", "Step through the phases"],
      },
    ].map((proposal) => ({
      ...proposal,
      differentiators: ["Establish a recurring symbol", "Reveal a change with a cut"],
      toolingAndAssets: ["Frame-driven animation"],
      tradeoffs: "Requires a dedicated visual pass for clarity.",
    }));
    const bundle = {
      schemaVersion: 1,
      domain: "video",
      briefSummary: "Explain the rhythm of the tides.",
      proposals,
      recommendedProposalId: "scroll",
      comparisonSummary: "Follow the river, inspect the clock, or trace the cycle.",
      openQuestions: [],
    };
    expect(CreativeProposalBundleSchema.parse(bundle)).toEqual(bundle);
  });

  it("stages the concept-first requirements for file-based and inline workers", () => {
    const dataRoot = fixtureRoot();
    const project = new VideoWorkspace(dataRoot).createProject({
      id: "tide-clock",
      name: "Tide Clock",
      templateId: "tpl-product-promo",
    });
    const brief = "Explain tides through a clock.";
    const role = "director";
    const directorMode = "ideation";
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot: process.cwd(),
      dataRoot,
      runId: "phase3-ideation",
      projectId: project.id,
      role,
      directorMode,
      project,
      skills: [],
      taskBrief: brief,
    });
    const taskBrief = fs.readFileSync(path.join(bundle.workerDir, "TASK_BRIEF.md"), "utf8");
    const prompt = buildRolePrompt({
      role,
      directorMode,
      projectId: project.id,
      project,
      brief,
      bundle,
      timeoutSec: 10,
      round: 1,
    });
    for (const instructions of [taskBrief, prompt]) {
      for (const term of [
        "thematicLens",
        "visualWorld",
        "semanticColorPairs",
        "authoringMode",
        "bespoke_custom_world",
        "Concept-First, Library-Second",
        "anti-template-gravity",
        "themeOverrides",
        "StyleBible",
        "Remotion parallax",
      ]) {
        expect(instructions).toContain(term);
      }
    }
  });
});
