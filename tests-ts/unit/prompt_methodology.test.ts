import { describe, expect, it } from "vitest";
import {
  type EnrichmentAuditReport,
  EnrichmentAuditReportSchema,
  EnrichmentDimensionSchema,
  MetaPromptBriefSchema,
  ProjectBibleSchema,
  PromptSpecInputSchema,
  VideoPromptSpecSchema,
} from "../../platform/contracts/prompt.js";
import {
  buildMetaPromptExpansionContract,
  createNeutralStyleBaseline,
  evaluateMetaPromptEnrichment,
} from "../../platform/prompt/index.js";

const now = "2026-06-01T12:00:00.000Z";
const dimensions = [...EnrichmentDimensionSchema.options].sort();

describe("prompt neutral baseline and expansion", () => {
  it("starts with an empty neutral grammar baseline", () => {
    expect(createNeutralStyleBaseline()).toStrictEqual({ genreGrammar: [] });
  });

  it("requires all six dimensions under neutral baseline", () => {
    const brief = MetaPromptBriefSchema.parse({ userMetaPrompt: "A boat sails into dawn" });
    const neutral = buildMetaPromptExpansionContract(brief);
    expect(neutral.neutralBaseline).toBe(true);
    expect([...neutral.requiredDimensions].sort()).toEqual(dimensions);
  });
});

const colorScript = [
  { actId: "quay", label: "Quay", palette: ["indigo", "silver"], mood: "still" },
  { actId: "bay", label: "Bay", palette: ["teal", "jade"], mood: "expectant" },
  { actId: "sea", label: "Open sea", palette: ["gold", "coral"], mood: "bright" },
];
const richBible = ProjectBibleSchema.parse({ colorScript, palette: ["indigo", "teal", "gold"] });
const richVideo = VideoPromptSpecSchema.parse({
  domain: "video",
  shots: [
    ["wide", "high_angle", "crane", "hook", 4, 2],
    ["medium", "eye_level", "pan", "setup", 2, 3],
    ["closeup", "low_angle", "dolly", "escalation", 4, 1],
    ["extreme_wide", "birds_eye", "still_breathe", "breathe", 1, 5],
    ["extreme_closeup", "over_shoulder", "rack_focus", "drop", 5, 1],
    ["wide", "eye_level", "orbit", "payoff", 3, 4],
  ].map(([shotScale, cameraAngle, cameraMove, beatIntent, energy, durationSec], index) => {
    const act = colorScript[Math.floor(index / 2)]!;
    return {
      id: `shot-${index}`,
      sceneGroup: act.actId,
      shotScale,
      cameraAngle,
      cameraMove,
      beatIntent,
      energy,
      durationSec,
      cameraDirection: { lensMm: 35, focusTarget: "sail", depthOfField: "deep" },
      sceneDetail: {
        foreground: "sea spray",
        midground: "boat",
        background: act.label,
        materials: ["canvas", "oak"],
        environmentLife: "gulls circling",
        atmosphere: "briny mist",
        keyLightDirection: "east",
        lightContrast: "low_key",
      },
      colorDirection: {
        dominantColors: act.palette,
        accentColor: "red",
        moodShiftNote: act.mood,
        colorTemperature: act.actId === "sea" ? "warm" : "cool",
      },
      visualDriver: "diffusion_i2v",
      references: [{ refId: `frame-${index}`, role: "first_frame" }],
    };
  }),
});

function checkScoring(report: EnrichmentAuditReport) {
  expect(EnrichmentAuditReportSchema.parse(report)).toEqual(report);
  expect(report.dimensions.map((row) => row.dimension).sort()).toEqual(dimensions);
  for (const row of report.dimensions) expect(row.passed, row.dimension).toBe(row.score >= 60);
  const scores = report.dimensions.map((row) => row.score);
  const mean = Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length);
  expect(report.overallScore).toBe(mean);
  expect(report.passed).toBe(mean >= 60 && Math.min(...scores) >= 40);
}

function referenceScore(report: EnrichmentAuditReport) {
  return report.dimensions.find((row) => row.dimension === "reference_isolation")!;
}

describe("meta prompt enrichment", () => {
  it("consistently identifies and suggests fixes for five weaknesses in repetitive shots", () => {
    const spec = VideoPromptSpecSchema.parse({
      domain: "video",
      shots: Array.from({ length: 6 }, (_, i) => ({
        id: `flat-${i}`,
        durationSec: 3,
        shotScale: "medium",
        cameraAngle: "eye_level",
        cameraMove: "static",
      })),
    });
    const report = evaluateMetaPromptEnrichment(spec, undefined, { now });
    checkScoring(report);
    expect(report).toEqual(evaluateMetaPromptEnrichment(spec, undefined, { now }));
    expect(report).toMatchObject({ createdAt: now, passed: false, neutralStyleApplied: true });
    expect(report.overallScore).toBeLessThan(60);
    for (const row of report.dimensions) {
      if (row.dimension === "reference_isolation") continue;
      expect(row.findings.length, row.dimension).toBeGreaterThan(0);
      expect(row.suggestions.length, row.dimension).toBeGreaterThan(0);
    }
  });

  it("passes detailed shots but fails a high mean when missing first frames break isolation", () => {
    const options = { now };
    const rich = evaluateMetaPromptEnrichment(richVideo, richBible, options);
    checkScoring(rich);
    expect(rich).toMatchObject({ passed: true, neutralStyleApplied: true });
    expect(rich.dimensions.every((row) => row.passed)).toBe(true);

    const shots = richVideo.shots.map((shot) => ({ ...shot, references: [] }));
    const missing = evaluateMetaPromptEnrichment({ ...richVideo, shots }, richBible, options);
    checkScoring(missing);
    expect(missing.overallScore).toBeGreaterThanOrEqual(60);
    expect(referenceScore(missing).score).toBeLessThan(40);
    expect(referenceScore(missing).findings.length).toBeGreaterThan(0);
    expect(missing.passed).toBe(false);
  });

  it("honors both the code-only exemption and the per-scene reference requirement", () => {
    const spec = VideoPromptSpecSchema.parse({
      domain: "video",
      shots: [{ id: "title", visualDriver: "code_only" }],
    });
    const exempt = { allowCodeOnlyExemption: true };
    const strict = { allowCodeOnlyExemption: false };
    const optional = { ...strict, requirePerSceneReference: false };
    expect(referenceScore(evaluateMetaPromptEnrichment(spec, undefined, exempt)).score).toBe(100);
    expect(
      referenceScore(evaluateMetaPromptEnrichment(spec, undefined, strict)).score,
    ).toBeLessThan(100);
    expect(referenceScore(evaluateMetaPromptEnrichment(spec, undefined, optional)).score).toBe(100);
  });

  it.each([
    { visualDriver: "diffusion_i2v", roles: ["style_reference"] },
    { visualDriver: "diffusion_first_last", roles: ["first_frame"] },
    { visualDriver: "diffusion_i2v", roles: ["first_frame", "identity_truth"] },
  ])("flags incomplete or conflicting $roles for $visualDriver", ({ visualDriver, roles }) => {
    const references = roles.map((role) => ({ role, refId: "boat" }));
    const spec = VideoPromptSpecSchema.parse({
      domain: "video",
      shots: [{ id: "launch", visualDriver, references }],
    });
    const isolation = referenceScore(evaluateMetaPromptEnrichment(spec));
    expect(isolation.findings.length).toBeGreaterThan(0);
    expect(isolation.suggestions.length).toBeGreaterThan(0);
  });

  it.each([
    { domain: "image", subjectTruth: "A boat" },
    { domain: "modeling", subjectTruth: "An oak hull" },
    { domain: "game", coreLoop: "Catch wind and steer through buoys" },
  ])("returns a valid $domain report", (input) => {
    const report = evaluateMetaPromptEnrichment(PromptSpecInputSchema.parse(input));
    checkScoring(report);
    expect(report.domain).toBe(input.domain);
  });
});
