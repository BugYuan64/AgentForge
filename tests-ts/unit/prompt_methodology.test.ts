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
import { StylePackSpecSchema, UserStylePackSchema } from "../../platform/contracts/stylePack.js";
import {
  applyUserStylePack,
  buildMetaPromptExpansionContract,
  createNeutralStyleBaseline,
  evaluateMetaPromptEnrichment,
} from "../../platform/prompt/index.js";

const now = "2026-06-01T12:00:00.000Z";
const dimensions = [...EnrichmentDimensionSchema.options].sort();
const pack = UserStylePackSchema.parse({
  id: "harbor",
  name: "Harbor",
  origin: "custom_inline",
  license: "Private",
  subdomain: "hybrid",
  oneLiner: "Dawn in the harbor",
  goodFor: ["seascapes"],
  visualRules: { medium: "ink", paletteStrategy: "muted blues", lightingStrategy: "side light" },
  cameraRules: {},
  pacingRules: {},
  audioProfile: { musicRole: "follow the tide" },
  bannedPatterns: ["glare", "flares"],
  promptDirectives: ["Trace the wake", "Frame the sail"],
});

describe("prompt style and expansion", () => {
  it("starts with an empty grammar and only adds a style when supplied", () => {
    expect(createNeutralStyleBaseline()).toStrictEqual({ genreGrammar: [] });
    expect(applyUserStylePack(undefined)).toEqual(createNeutralStyleBaseline());
    expect(applyUserStylePack(undefined, pack)).toMatchObject({
      worldMedium: pack.visualRules.medium,
      soundPalette: pack.audioProfile.musicRole,
      forbiddenPatterns: pack.bannedPatterns,
    });
  });

  it("preserves explicit project choices, deduplicates bans and appends directives", () => {
    const bible = ProjectBibleSchema.parse({
      worldMedium: "paper",
      soundPalette: "field recordings",
      notes: "Hold the horizon",
      forbiddenPatterns: ["fog", "glare"],
    });
    const merged = applyUserStylePack(bible, pack);
    expect(merged).toMatchObject({
      worldMedium: "paper",
      soundPalette: "field recordings",
      forbiddenPatterns: ["fog", "glare", "flares"],
    });
    expect(merged.notes).toMatch(/^Hold the horizon.*Trace the wake.*Frame the sail/s);
  });

  it("fits longer style pack entries into the project bible limits", () => {
    const forbiddenPatterns = Array.from({ length: 31 }, (_, i) => `ban-${i}`);
    const notes = "n".repeat(1190);
    const bible = ProjectBibleSchema.parse({ forbiddenPatterns, notes });
    const oversized = StylePackSpecSchema.parse({
      ...pack,
      bannedPatterns: ["x".repeat(180), "overflow"],
    });
    const merged = ProjectBibleSchema.parse(applyUserStylePack(bible, oversized));
    expect(merged.notes).toHaveLength(1200);
    expect(merged.notes).toContain(notes);
    expect(merged.forbiddenPatterns).toHaveLength(32);
    expect(merged.forbiddenPatterns?.slice(0, 31)).toEqual(forbiddenPatterns);
    expect(merged.forbiddenPatterns?.[31]).toHaveLength(160);
  });

  it("requires all six dimensions and carries the supplied style and its origin", () => {
    const brief = MetaPromptBriefSchema.parse({ userMetaPrompt: "A boat sails into dawn" });
    const neutral = buildMetaPromptExpansionContract(brief);
    expect(neutral.neutralBaseline).toBe(true);
    expect([...neutral.requiredDimensions].sort()).toEqual(dimensions);
    expect(buildMetaPromptExpansionContract(brief, pack).userStyleOverlay).toEqual(pack);
    const plain = StylePackSpecSchema.parse(pack);
    expect(buildMetaPromptExpansionContract(brief, plain).userStyleOverlay).toEqual({
      ...plain,
      origin: "user_supplied",
    });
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
    const options = { now, stylePack: pack };
    const rich = evaluateMetaPromptEnrichment(richVideo, richBible, options);
    checkScoring(rich);
    expect(rich).toMatchObject({ passed: true, neutralStyleApplied: false });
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
