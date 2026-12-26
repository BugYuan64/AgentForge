import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaHandlers } from "../domains/video/src/mcp/server.js";
import { StoryboardSchema } from "../domains/video/src/shared/contracts/project.js";
import { analyzeStoryboardDirection } from "../domains/video/src/shared/directorAdvisories.js";
import {
  evaluateCodeAnimationVitality,
  evaluatePacingDurationVariety,
} from "../domains/video/src/video-code/qc.js";
import { dispatchPlatformDirector } from "../platform/orchestration/index.js";
import { evaluateMetaPromptEnrichment } from "../platform/prompt/methodology.js";

const REPO_ROOT = path.resolve(".");
const tempDirs: string[] = [];
const closers: Array<() => void> = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (closers.length > 0) {
    try {
      closers.pop()!();
    } catch {
      // Ignore already closed stores.
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  }
});

const SAMPLE_PACING_BLUEPRINT = {
  totalTargetDurationSec: 32,
  rhythmArchetype: "Cold stinger -> deep narrative hold -> rapid impact burst -> calm outro",
  minShotSec: 1.2,
  maxShotSec: 7.2,
  contrastRatio: 6.0,
  segments: [
    {
      segmentId: "seg-1",
      label: "Cold Open Prism Snap",
      musicalSectionRole: "cold_open",
      targetDurationSec: 1.4,
      shotCount: 1,
      rhythmIntent: "stinger" as const,
      internalMotionBeats: ["Immediate title geometry impact on beat 1"],
      cutRationale: "Sharp opening hook prevents sluggish fade-in.",
    },
    {
      segmentId: "seg-2",
      label: "Verse Immersion Hold",
      musicalSectionRole: "verse",
      targetDurationSec: 7.2,
      shotCount: 1,
      rhythmIntent: "narrative_flow" as const,
      internalMotionBeats: [
        "0-25%: Generative silk field enters with minimal serif lyric",
        "25-65%: Morphing vector rings expand into 3D grid parallax",
        "65-100%: Golden pulse gathers toward pre-drop transition",
      ],
      cutRationale: "Extended multi-phase hold lets viewer breathe and absorb the visual craft.",
    },
    {
      segmentId: "seg-3",
      label: "Drop Triplet Impact Burst",
      musicalSectionRole: "drop",
      targetDurationSec: 3.8,
      shotCount: 3,
      perShotDurationsSec: [1.2, 1.2, 1.4],
      rhythmIntent: "impact_burst" as const,
      internalMotionBeats: ["Triplet hard cuts synced to kick peaks"],
      cutRationale: "Fast sub-2s triplet burst maximizes drop contrast against the 7.2s hold.",
      diffusionExecutionMode: "subclip_burst" as const,
    },
    {
      segmentId: "seg-4",
      label: "Calm Outro Landing",
      musicalSectionRole: "outro",
      targetDurationSec: 5.6,
      shotCount: 1,
      rhythmIntent: "resolution" as const,
      internalMotionBeats: [
        "0-50%: Motifs converge to calm horizon",
        "50-100%: Clean title card lockup",
      ],
      cutRationale: "Unhurried landing gives emotional closure.",
    },
  ],
};

const SAMPLE_MOTION_DESIGN_BIBLE = {
  designLanguage: "generative_shader_world" as const,
  colorRoles: {
    canvas: "#0A0F1F",
    primary: "#F4C95D",
    accent: "#4EE2EC",
  },
  typographySystem: {
    displayFont: "Inter",
    motionBehavior: "mask_reveal" as const,
  },
  motionPhysics: {
    personality: "snappy_editorial" as const,
    defaultDamping: 16,
    defaultStiffness: 140,
  },
  signatureMotifs: ["prism ring", "golden audio wave", "Swiss grid rule"],
  transitionGrammar: ["shape morph zoom", "hard beat cut"],
};

describe("Video-code medium identity & Phase-1 segment duration pacing architecture", () => {
  it("normalizes pacingBlueprint & motionDesignBible in Director ideation and inherits them into storyboard.json", async () => {
    const root = makeTmp("af-pacing-inherit-");
    const makeOpt = (id: string, title: string, track: "code_motion" | "diffusion_cinema") => ({
      id,
      title,
      productionTrack: track,
      recommendedTheme: "obsidian-editorial" as const,
      ...(track === "code_motion" ? { motionDesignBible: SAMPLE_MOTION_DESIGN_BIBLE } : {}),
      pacingBlueprint: SAMPLE_PACING_BLUEPRINT,
      styleDirection: `${title} signature aesthetic with bespoke motion rhythm.`,
      flowStructure: [
        `[${title}] Cold open stinger -> 7.2s multi-phase verse`,
        `[${title}] Triplet 1.2s impact burst -> calm 5.6s outro`,
      ],
      differentiators: [`Distinct ${track} craft for ${title}`, "High 6x duration contrast"],
      toolingAndAssets: ["remotion-core"],
      tradeoffs: "Requires cohesive multi-phase choreography.",
    });

    const dirRes = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(root, "dir-data"),
      projectId: "mv-pacing-dir",
      domain: "media",
      mode: "ideation",
      brief: "3 MV proposals with segment durations",
      executorOverride: {
        id: "mock-director",
        kind: "agy_cli",
        async execute() {
          return {
            ok: true,
            output: {
              domain: "video",
              briefSummary: "Pure-code and diffusion MV options with breathing pacing.",
              recommendedProposalId: "opt-code",
              comparisonSummary: "Compare pure-code shader/3D worlds vs cinema diffusion.",
              proposals: [
                makeOpt("opt-code", "Prism Kinetic World", "code_motion"),
                makeOpt("opt-type", "Swiss Editorial Kinetic", "code_motion"),
                makeOpt("opt-diff", "Nocturnal Cinema", "diffusion_cinema"),
              ],
            },
          };
        },
      },
    });
    expect(dirRes.proposals?.proposals[0]?.productionTrack).toBe("code_motion");
    expect(dirRes.proposals?.proposals[0]?.pacingBlueprint?.contrastRatio).toBe(6.0);
    expect(dirRes.proposals?.proposals[0]?.motionDesignBible?.designLanguage).toBe(
      "generative_shader_world",
    );

    const ctx = createMediaHandlers({ repoRoot: REPO_ROOT, dataRoot: path.join(root, "data") });
    closers.push(ctx.close);
    const saved = await ctx.handlers.media_ideation!({
      action: "save",
      projectId: "mv-pacing-proj",
      bundle: dirRes.proposals as unknown as Record<string, unknown>,
    });
    const savedData = saved.data as Record<string, any>;
    expect(savedData.pacingOverview).toHaveLength(3);
    expect(savedData.pacingOverview[0]?.contrastRatio).toBe(6.0);

    await ctx.handlers.media_ideation!({
      action: "select",
      bundleId: savedData.id,
      selectedProposalId: "opt-code",
    });

    const created = await ctx.handlers.media_project!({
      action: "create",
      projectId: "mv-pacing-proj",
      projectDir: path.join(root, "proj"),
      category: "music_video",
      proposalBundleId: savedData.id,
      proposalOptionId: "opt-code",
      checkAccounts: false,
    });
    const createdData = created.data as Record<string, any>;
    expect(createdData.inheritedFromProposal?.productionTrack).toBe("code_motion");
    expect(createdData.inheritedFromProposal?.pacingBlueprint?.maxShotSec).toBe(7.2);

    const loaded = ctx.workspace.loadProject("mv-pacing-proj");
    expect(loaded.storyboard.productionTrack).toBe("code_motion");
    expect(loaded.storyboard.pacingBlueprint?.segments).toHaveLength(4);
    expect(loaded.storyboard.motionDesignBible?.signatureMotifs).toContain("prism ring");
  });

  it("flags 3.4s uniform cuts even with beatEvents, exempts code_motion from missing_scene_reference, and catches plate overuse", () => {
    // 1. Mimics a monotonous 3.4s code MV binding static reference plates instead of pure procedural code
    const monotonousPlateSb = StoryboardSchema.parse({
      title: "Monotonous Slideshow Code MV",
      category: "music_video",
      productionTrack: "code_motion",
      fps: 30,
      shots: Array.from({ length: 10 }, (_, idx) => ({
        id: `s${String(idx + 1).padStart(2, "0")}`,
        title: `Shot ${idx + 1}`,
        durationInFrames: idx === 0 ? 54 : 102, // 1.8s then 9x 3.4s
        kind: "custom" as const,
        customFile: `shots/s${String(idx + 1).padStart(2, "0")}.tsx`,
        visualDriver: "reference_guided_code" as const,
        referenceId: `ref_${idx + 1}`,
        beatIntent: idx === 0 ? "hook" : "escalation",
        beatEvents: [{ frame: 10, kind: "in_shot_hit" as const }],
      })),
    });
    // Also verify physically removed 2.5D enum values are rejected at Schema time
    expect(() =>
      StoryboardSchema.parse({
        title: "Forbidden 2.5D",
        productionTrack: "hybrid_plate",
        shots: [],
      }),
    ).toThrow();
    const badAdvisories = analyzeStoryboardDirection(monotonousPlateSb, { projectReferences: [] });
    expect(badAdvisories.some((a) => a.code === "robotic_uniform_durations")).toBe(true);
    expect(badAdvisories.some((a) => a.code === "code_video_plate_overuse")).toBe(true);

    const badVariety = evaluatePacingDurationVariety(monotonousPlateSb);
    expect(badVariety.passed).toBe(false);
    expect(badVariety.longestUniformRun).toBe(9);

    // 2. Pure-code motion project with rich duration contrast (1.2s..7.5s) and multi-phase long hold
    const goodCodeSb = StoryboardSchema.parse({
      title: "Rhythmic Pure-Code MV",
      category: "music_video",
      productionTrack: "code_motion",
      motionDesignBible: SAMPLE_MOTION_DESIGN_BIBLE,
      pacingBlueprint: SAMPLE_PACING_BLUEPRINT,
      fps: 30,
      shots: [
        {
          id: "s01",
          title: "Cold Stinger",
          durationInFrames: 36, // 1.2s
          kind: "custom" as const,
          customFile: "shots/s01.tsx",
          visualDriver: "code_motion" as const,
          beatIntent: "hook",
          rhythmIntent: "stinger",
        },
        {
          id: "s02",
          title: "Multi-Phase Verse Hold",
          durationInFrames: 225, // 7.5s
          kind: "custom" as const,
          customFile: "shots/s02.tsx",
          visualDriver: "code_motion" as const,
          rhythmIntent: "narrative_flow",
          internalPhases: [
            {
              label: "enter",
              startFraction: 0,
              endFraction: 0.25,
              visualAction: "Silk field opens",
            },
            {
              label: "develop",
              startFraction: 0.25,
              endFraction: 0.7,
              visualAction: "Morph rings + type",
            },
            { label: "exit", startFraction: 0.7, endFraction: 1, visualAction: "Converge to drop" },
          ],
        },
        {
          id: "s03",
          title: "Drop Hit 1",
          durationInFrames: 39, // 1.3s
          kind: "custom" as const,
          customFile: "shots/s03.tsx",
          visualDriver: "code_motion" as const,
          beatIntent: "drop",
          rhythmIntent: "impact_burst",
        },
        {
          id: "s04",
          title: "Drop Hit 2",
          durationInFrames: 42, // 1.4s
          kind: "custom" as const,
          customFile: "shots/s04.tsx",
          visualDriver: "code_motion" as const,
          beatIntent: "drop",
          rhythmIntent: "impact_burst",
        },
        {
          id: "s05",
          title: "Bridge Breath",
          durationInFrames: 180, // 6.0s
          kind: "custom" as const,
          customFile: "shots/s05.tsx",
          visualDriver: "code_motion" as const,
          beatIntent: "breathe",
          rhythmIntent: "breath_hold",
        },
      ],
    });
    const goodAdvisories = analyzeStoryboardDirection(goodCodeSb, { projectReferences: [] });
    expect(goodAdvisories.some((a) => a.code === "missing_scene_reference")).toBe(false);
    expect(goodAdvisories.some((a) => a.code === "code_video_plate_overuse")).toBe(false);
    expect(goodAdvisories.some((a) => a.code === "robotic_uniform_durations")).toBe(false);
    expect(goodAdvisories.some((a) => a.code === "long_static_hold")).toBe(false);

    const goodVariety = evaluatePacingDurationVariety(goodCodeSb);
    expect(goodVariety.passed).toBe(true);
    expect(goodVariety.maxMinRatio).toBeGreaterThanOrEqual(5);

    // 3. Vitality QC distinguishes genuine procedural TSX from Img/PlateMotionStage slideshow
    const projDir = makeTmp("af-vitality-");
    fs.mkdirSync(path.join(projDir, "shots"), { recursive: true });
    for (const s of goodCodeSb.shots) {
      if (s.kind !== "custom") continue;
      fs.writeFileSync(
        path.join(projDir, s.customFile),
        `import { GenerativeWorldShader, useShotPhases } from "videocreator/primitives";\nexport const CustomShot = () => <GenerativeWorldShader />;`,
        "utf8",
      );
    }
    const vitalityGood = evaluateCodeAnimationVitality(projDir, goodCodeSb);
    expect(vitalityGood?.passed).toBe(true);
    expect(vitalityGood?.proceduralAnimatedShots).toBe(5);

    const badDir = makeTmp("af-vitality-bad-");
    fs.mkdirSync(path.join(badDir, "shots"), { recursive: true });
    for (const s of monotonousPlateSb.shots) {
      if (s.kind !== "custom") continue;
      fs.writeFileSync(
        path.join(badDir, s.customFile),
        `import { Img } from "remotion";\nexport const CustomShot = () => <Img src="a.png" />;`,
        "utf8",
      );
    }
    const vitalityBad = evaluateCodeAnimationVitality(badDir, monotonousPlateSb);
    expect(vitalityBad?.passed).toBe(false);
    expect(vitalityBad?.slideshowRatio).toBe(1);
  });

  it("exempts code_motion from raster reference penalties and catches monotonous pacing in methodology", () => {
    const report = evaluateMetaPromptEnrichment(
      {
        domain: "video",
        productionTrack: "code_motion",
        category: "music_video",
        title: "Code Motion Methodology Test",
        shots: [
          {
            id: "s1",
            durationSec: 3.4,
            visualDriver: "code_motion",
            beatIntent: "hook",
            energy: 3,
            subtitlePolicy: "inherit",
            references: [],
            beatEvents: [{ frame: 10, kind: "in_shot_hit" }],
          },
          {
            id: "s2",
            durationSec: 3.4,
            visualDriver: "code_motion",
            energy: 3,
            subtitlePolicy: "inherit",
            references: [],
          },
          {
            id: "s3",
            durationSec: 3.4,
            visualDriver: "code_motion",
            energy: 4,
            subtitlePolicy: "inherit",
            references: [],
          },
          {
            id: "s4",
            durationSec: 3.4,
            visualDriver: "code_motion",
            energy: 4,
            subtitlePolicy: "inherit",
            references: [],
          },
          {
            id: "s5",
            durationSec: 3.4,
            visualDriver: "code_motion",
            energy: 5,
            subtitlePolicy: "inherit",
            references: [],
          },
        ],
        references: [],
        negatives: [],
      },
      { motionDesignBible: SAMPLE_MOTION_DESIGN_BIBLE, genreGrammar: [] },
      { requirePerSceneReference: true, allowCodeOnlyExemption: true },
    );
    const refDim = report.dimensions.find((d) => d.dimension === "reference_isolation");
    const paceDim = report.dimensions.find((d) => d.dimension === "pacing_rhythm");
    expect(refDim?.score).toBe(100);
    expect(paceDim?.score).toBeLessThan(80);
  });
});
