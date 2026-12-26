import { z } from "zod";
import { DiffusionParamSourceSchema, DiffusionReusableParamsSchema } from "./diffusionDefaults.js";
import {
  DiffusionExecutionModeSchema,
  ModelingAnimationPlanSchema,
  ModelingAssetRouteSchema,
  ModelingBakePolicySchema,
  ModelingClayVsRenderSpecSchema,
  ModelingPurposeModeSchema,
  ModelingTargetDeliverySchema,
  MotionDesignBibleSchema,
  SegmentRhythmIntentSchema,
  StoryBlueprintSchema,
  VideoProductionTrackSchema,
  WorldEngineSpecSchema,
} from "./prompt.js";
import { RoleProvenanceEntrySchema } from "./roles.js";

export const CreativeDomainSchema = z.enum(["video", "image", "modeling", "game"]);
export type CreativeDomain = z.infer<typeof CreativeDomainSchema>;

export const DirectorModeSchema = z.enum(["ideation", "storyboard", "refine", "plan"]);
export type DirectorMode = z.infer<typeof DirectorModeSchema>;

export const PlanDraftTaskSchema = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(160),
  capability: z.string().trim().min(1).max(120),
  objective: z.string().trim().min(1).max(1200),
  workspaceKind: z.enum(["media", "modeling", "game"]).optional(),
  dependsOn: z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  skills: z.array(z.string().trim().min(1).max(64)).max(6).default([]),
  highMotionRisk: z.boolean().default(false),
  parameters: z.record(z.string(), z.unknown()).default({}),
  outputSpec: z.record(z.string(), z.unknown()).default({}),
  checks: z.array(z.string().trim().min(1).max(120)).max(12).default([]),
});
export type PlanDraftTask = z.infer<typeof PlanDraftTaskSchema>;

export const ProposalRoleModelAssignmentSchema = z.object({
  role: z
    .string()
    .trim()
    .regex(
      /^[a-z][a-z0-9_]{1,63}$/,
      "Role ID must be lowercase alphanumeric/underscore (2-64 chars, starting with a letter).",
    ),
  candidateId: z.string().trim().min(1).max(96).optional(),
  executorId: z.string().trim().min(1).max(64),
  currentModel: z.string().trim().min(1).max(160),
  effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
  availableModels: z.array(z.string().trim().min(1).max(160)).max(32).optional(),
  rationale: z.string().trim().max(240).optional(),
});
export type ProposalRoleModelAssignment = z.infer<typeof ProposalRoleModelAssignmentSchema>;

export const ProposalLookAndCraftSchema = z.object({
  microSurface: z.string().trim().min(2).max(400).optional(),
  lightingArchitecture: z.string().trim().min(2).max(400).optional(),
  colorArc: z.string().trim().min(2).max(400).optional(),
  antiDriftNegatives: z.array(z.string().trim().min(1).max(160)).max(16).optional(),
});
export type ProposalLookAndCraft = z.infer<typeof ProposalLookAndCraftSchema>;

export const ProposalCinematographySchema = z.object({
  shotScaleMix: z.string().trim().min(2).max(320).optional(),
  cameraLanguage: z.string().trim().min(2).max(360).optional(),
  opticalLook: z.string().trim().min(2).max(320).optional(),
  pacingAndMotion: z.string().trim().min(2).max(360).optional(),
});
export type ProposalCinematography = z.infer<typeof ProposalCinematographySchema>;

export const ProposalAudioDirectionSchema = z.object({
  musicRole: z.string().trim().min(2).max(240).optional(),
  foleyCues: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
  climaxSoundDesign: z.string().trim().min(2).max(240).optional(),
  narrationBalance: z.string().trim().min(2).max(180).optional(),
});
export type ProposalAudioDirection = z.infer<typeof ProposalAudioDirectionSchema>;

export const UserIntentAnchorSchema = z.object({
  corePremise: z.string().trim().min(1).max(1200),
  preservedConstraints: z.array(z.string().trim().min(1).max(320)).max(24),
  mandatoryCopy: z.array(z.string().trim().min(1).max(320)).max(16).optional(),
  explicitStyleCues: z.array(z.string().trim().min(1).max(160)).max(16).optional(),
  explicitProhibitions: z.array(z.string().trim().min(1).max(160)).max(16).optional(),
  verbatimLength: z.number().int().nonnegative().optional(),
});
export type UserIntentAnchor = z.infer<typeof UserIntentAnchorSchema>;

export const PlanDraftSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  title: z.string().trim().min(1).max(160),
  goal: z.string().trim().min(1).max(2400),
  domains: z
    .array(z.enum(["media", "modeling", "game"]))
    .min(1)
    .max(3),
  sharedFoundation: z.array(z.string().trim().min(1).max(240)).max(16).default([]),
  styleFidelityChecks: z.array(z.string().trim().min(1).max(240)).max(12).default([]),
  reviewGates: z.array(z.string().trim().min(1).max(240)).max(12).default([]),
  roleModelPlan: z.array(ProposalRoleModelAssignmentSchema).max(8).optional(),
  tasks: z.array(PlanDraftTaskSchema).min(1).max(60),
  openQuestions: z.array(z.string().trim().min(1).max(240)).max(5).default([]),
  notes: z.string().trim().max(1200).optional(),
});
export type PlanDraft = z.infer<typeof PlanDraftSchema>;

export const CreativeAuthoringModeSchema = z.enum([
  "preset_accelerated",
  "hybrid_ai_plus_code",
  "bespoke_custom_world",
]);
export type CreativeAuthoringMode = z.infer<typeof CreativeAuthoringModeSchema>;

const ProposalHexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const ProposalThemeIdSchema = z.enum([
  "obsidian-editorial",
  "ivory-press",
  "cobalt-tech",
  "emerald-pulse",
  "amber-studio",
]);
export type ProposalThemeId = z.infer<typeof ProposalThemeIdSchema>;

/** Strict 6-digit hex overrides carried on Phase-1 proposals (runtime storyboard themeOverrides also permits broader CSS color strings such as rgba()). */
export const ProposalThemeOverridesSchema = z
  .object({
    bg: ProposalHexColorSchema.optional(),
    bgAlt: ProposalHexColorSchema.optional(),
    surface: ProposalHexColorSchema.optional(),
    surfaceMuted: ProposalHexColorSchema.optional(),
    border: ProposalHexColorSchema.optional(),
    text: ProposalHexColorSchema.optional(),
    textMuted: ProposalHexColorSchema.optional(),
    accent: ProposalHexColorSchema.optional(),
    accentSoft: ProposalHexColorSchema.optional(),
    accentText: ProposalHexColorSchema.optional(),
    success: ProposalHexColorSchema.optional(),
    warning: ProposalHexColorSchema.optional(),
    gridColor: z.string().trim().min(1).max(32).optional(),
    fontDisplay: z.string().trim().min(1).max(240).optional(),
    fontSans: z.string().trim().min(1).max(240).optional(),
    fontMono: z.string().trim().min(1).max(240).optional(),
  })
  .strict();
export type ProposalThemeOverrides = z.infer<typeof ProposalThemeOverridesSchema>;

export const CreativeProposalVisualWorldSchema = z.object({
  medium: z.string().trim().min(2).max(160).optional(),
  semanticColorPairs: z
    .record(
      z.string().trim().min(1).max(40),
      z.union([ProposalHexColorSchema, z.tuple([ProposalHexColorSchema, ProposalHexColorSchema])]),
    )
    .optional(),
  typographyVoice: z.string().trim().min(2).max(160).optional(),
  recurringSymbols: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
});
export type CreativeProposalVisualWorld = z.infer<typeof CreativeProposalVisualWorldSchema>;

export const ProposalSegmentDurationItemSchema = z.object({
  segmentId: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(120),
  musicalSectionRole: z.string().trim().min(1).max(32).optional(),
  targetDurationSec: z.number().positive().max(60),
  durationRangeSec: z.tuple([z.number().positive(), z.number().positive()]).optional(),
  shotCount: z.number().int().min(1).max(12).default(1),
  perShotDurationsSec: z.array(z.number().positive().max(45)).max(12).optional(),
  rhythmIntent: SegmentRhythmIntentSchema,
  internalMotionBeats: z.array(z.string().trim().min(1).max(160)).min(1).max(6),
  cutRationale: z.string().trim().min(4).max(240),
  diffusionExecutionMode: DiffusionExecutionModeSchema.optional(),
});
export type ProposalSegmentDurationItem = z.infer<typeof ProposalSegmentDurationItemSchema>;

export const ProposalPacingBlueprintSchema = z.object({
  totalTargetDurationSec: z.number().positive().max(600),
  rhythmArchetype: z.string().trim().min(2).max(160),
  minShotSec: z.number().positive().max(30),
  maxShotSec: z.number().positive().max(60),
  contrastRatio: z.number().positive().max(40),
  segments: z.array(ProposalSegmentDurationItemSchema).min(2).max(64),
});
export type ProposalPacingBlueprint = z.infer<typeof ProposalPacingBlueprintSchema>;

export const CreativeProposalOptionSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9_-]*$/i, "Proposal id must be alphanumeric/hyphen/underscore"),
  title: z.string().trim().min(1).max(120),
  thematicLens: z.string().trim().min(2).max(240).optional(),
  productionTrack: VideoProductionTrackSchema.optional(),
  purposeMode: ModelingPurposeModeSchema.optional(),
  targetDelivery: ModelingTargetDeliverySchema.optional(),
  assetRoute: ModelingAssetRouteSchema.optional(),
  animationPlan: ModelingAnimationPlanSchema.optional(),
  clayVsRenderSpec: ModelingClayVsRenderSpecSchema.optional(),
  bakePolicy: ModelingBakePolicySchema.optional(),
  visualWorld: CreativeProposalVisualWorldSchema.optional(),
  motionDesignBible: MotionDesignBibleSchema.optional(),
  storyBlueprint: StoryBlueprintSchema.optional(),
  worldEngineSpec: WorldEngineSpecSchema.optional(),
  pacingBlueprint: ProposalPacingBlueprintSchema.optional(),
  lookAndCraft: ProposalLookAndCraftSchema.optional(),
  cinematography: ProposalCinematographySchema.optional(),
  audioDirection: ProposalAudioDirectionSchema.optional(),
  preservedUserConstraints: z.array(z.string().trim().min(1).max(320)).max(24).optional(),
  creativeExpansions: z.array(z.string().trim().min(1).max(320)).max(16).optional(),
  roleModelPlan: z.array(ProposalRoleModelAssignmentSchema).max(8).optional(),
  diffusionConfig: DiffusionReusableParamsSchema.optional(),
  diffusionConfigSource: z.record(z.string(), DiffusionParamSourceSchema).optional(),
  recommendedTheme: ProposalThemeIdSchema.optional(),
  themeOverrides: ProposalThemeOverridesSchema.optional(),
  authoringMode: CreativeAuthoringModeSchema.optional(),
  styleDirection: z.string().trim().min(8).max(1000),
  flowStructure: z.array(z.string().trim().min(1).max(240)).min(2).max(16),
  differentiators: z.array(z.string().trim().min(1).max(240)).min(2).max(8),
  toolingAndAssets: z.array(z.string().trim().min(1).max(160)).min(1).max(12),
  tradeoffs: z.string().trim().min(1).max(500),
  estimatedEffort: z.enum(["low", "medium", "high"]).optional(),
});
export type CreativeProposalOption = z.infer<typeof CreativeProposalOptionSchema>;

export const CreativeProposalQuestionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  question: z.string().trim().min(1).max(240),
  whyItMatters: z.string().trim().min(1).max(240),
  defaultChoice: z.string().trim().min(1).max(160).optional(),
  options: z.array(z.string().trim().min(1).max(120)).min(2).max(6).optional(),
});
export type CreativeProposalQuestion = z.infer<typeof CreativeProposalQuestionSchema>;

/**
 * Mandatory creative kickoff proposal bundle across video, image, modeling, and game domains.
 * Enforces at least 3 stylistically and structurally distinct options plus concise user questions.
 */
export const CreativeProposalBundleSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    domain: CreativeDomainSchema,
    briefSummary: z.string().trim().min(1).max(1200),
    userIntentAnchor: UserIntentAnchorSchema.optional(),
    roleModelPlan: z.array(ProposalRoleModelAssignmentSchema).max(8).optional(),
    diffusionConfig: DiffusionReusableParamsSchema.optional(),
    diffusionConfigSource: z.record(z.string(), DiffusionParamSourceSchema).optional(),
    proposals: z.array(CreativeProposalOptionSchema).min(3).max(6),
    recommendedProposalId: z.string().trim().min(1).max(64),
    comparisonSummary: z.string().trim().min(1).max(1200),
    openQuestions: z.array(CreativeProposalQuestionSchema).max(3).default([]),
  })
  .superRefine((bundle, ctx) => {
    if ((bundle.domain === "video" || bundle.domain === "image") && bundle.proposals.length > 4) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proposals"],
        message: `Media (${bundle.domain}) proposals must contain 3 to 4 focused options (received ${bundle.proposals.length}).`,
      });
    }
    const seenIds = new Set<string>();
    const seenStyles = new Set<string>();
    const seenFlows = new Set<string>();

    for (let idx = 0; idx < bundle.proposals.length; idx++) {
      const option = bundle.proposals[idx]!;
      const normId = option.id.toLowerCase();
      if (seenIds.has(normId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["proposals", idx, "id"],
          message: `Duplicate proposal id '${option.id}'`,
        });
      }
      seenIds.add(normId);

      const normStyle = option.styleDirection.toLowerCase().replace(/\s+/g, " ");
      if (seenStyles.has(normStyle)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["proposals", idx, "styleDirection"],
          message: `Proposal '${option.id}' repeats an identical styleDirection; each option must offer a distinct visual/creative direction`,
        });
      }
      seenStyles.add(normStyle);

      const normFlow = option.flowStructure
        .map((step) => step.toLowerCase().replace(/\s+/g, " "))
        .join(" -> ");
      if (seenFlows.has(normFlow)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["proposals", idx, "flowStructure"],
          message: `Proposal '${option.id}' repeats an identical flowStructure; each option must offer a distinct overall flow`,
        });
      }
      seenFlows.add(normFlow);
    }

    if (!seenIds.has(bundle.recommendedProposalId.toLowerCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recommendedProposalId"],
        message: `recommendedProposalId '${bundle.recommendedProposalId}' does not match any proposal id`,
      });
    }
  });
export type CreativeProposalBundle = z.infer<typeof CreativeProposalBundleSchema>;

export const ProposalBundleRecordSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  id: z.string().min(1).max(80),
  projectId: z.string().min(1).max(120),
  domain: CreativeDomainSchema,
  title: z.string().min(1).max(160).default("Creative Proposal Bundle"),
  bundle: CreativeProposalBundleSchema,
  directorRunId: z.string().trim().min(1).max(120).optional(),
  roleProvenance: RoleProvenanceEntrySchema.optional(),
  selectedProposalId: z.string().min(1).max(64).optional(),
  selectionNotes: z.string().max(1000).optional(),
  selectedBy: z.string().max(80).optional(),
  selectedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProposalBundleRecord = z.infer<typeof ProposalBundleRecordSchema>;

export interface ProposalRichnessAudit {
  passed: boolean;
  score: number;
  missingByProposal: Record<string, string[]>;
  warnings: string[];
}

export type ProposalRichnessAuditor = (bundle: CreativeProposalBundle) => ProposalRichnessAudit;

const domainRichnessAuditors = new Map<string, ProposalRichnessAuditor>();

/**
 * Registers an optional domain-specific Phase-1 proposal richness auditor without coupling
 * `platform/` to concrete domain implementations.
 */
export function registerProposalRichnessAuditor(
  domain: CreativeDomain,
  auditor: ProposalRichnessAuditor,
): void {
  domainRichnessAuditors.set(domain, auditor);
}

export function resetProposalRichnessAuditors(): void {
  domainRichnessAuditors.clear();
}

/**
 * Audits whether a Media (video and image) Phase-1 proposal bundle enriches every option across
 * visualWorld, lookAndCraft, cinematography, audioDirection (video), and preserves any
 * userIntentAnchor constraints without truncating or altering user intent. Non-media domains may
 * plug in custom auditors via `registerProposalRichnessAuditor`.
 */
export function evaluateProposalBundleRichness(
  bundle: CreativeProposalBundle,
): ProposalRichnessAudit {
  const customAuditor = domainRichnessAuditors.get(bundle.domain);
  if (customAuditor) {
    return customAuditor(bundle);
  }
  const isVideo = bundle.domain === "video";
  const isMedia = isVideo || bundle.domain === "image";
  const missingByProposal: Record<string, string[]> = {};
  const warnings: string[] = [];
  if (!isMedia) {
    return { passed: true, score: 100, missingByProposal, warnings };
  }
  const anchorConstraints = bundle.userIntentAnchor?.preservedConstraints ?? [];
  let totalPoints = 0;
  const maxPerOption = isVideo ? 5 : 4;
  for (const option of bundle.proposals) {
    const missing: string[] = [];
    let pts = 0;
    const hasVisualWorld = Boolean(
      option.visualWorld?.medium ||
        option.visualWorld?.typographyVoice ||
        (option.visualWorld?.semanticColorPairs &&
          Object.keys(option.visualWorld.semanticColorPairs).length > 0),
    );
    if (hasVisualWorld) pts += 1;
    else missing.push("visualWorld");

    const hasLook = Boolean(
      option.lookAndCraft?.microSurface ||
        option.lookAndCraft?.lightingArchitecture ||
        option.lookAndCraft?.colorArc,
    );
    if (hasLook) pts += 1;
    else missing.push("lookAndCraft");

    const hasCinema = Boolean(
      option.cinematography?.shotScaleMix ||
        option.cinematography?.cameraLanguage ||
        option.cinematography?.opticalLook ||
        option.cinematography?.pacingAndMotion,
    );
    if (hasCinema) pts += 1;
    else missing.push("cinematography");

    if (isVideo) {
      const hasAudio = Boolean(
        option.audioDirection?.musicRole ||
          option.audioDirection?.climaxSoundDesign ||
          option.audioDirection?.narrationBalance ||
          (option.audioDirection?.foleyCues?.length ?? 0) > 0,
      );
      if (hasAudio) pts += 1;
      else missing.push("audioDirection");
      if (!option.recommendedTheme) {
        warnings.push(
          `Proposal '${option.id}' omits recommendedTheme; explicitly pick a fitting theme (ivory-press / amber-studio / cobalt-tech / emerald-pulse / obsidian-editorial) instead of blindly defaulting to obsidian-editorial.`,
        );
      }
      if (!option.pacingBlueprint) {
        warnings.push(
          `Proposal '${option.id}' omits pacingBlueprint; design per-segment durations and rhythmIntent contrast (e.g. 0.9–2s bursts vs 5–9s holds) during Phase-1 ideation.`,
        );
      } else {
        if (option.pacingBlueprint.contrastRatio < 2.0) {
          warnings.push(
            `Proposal '${option.id}' has low duration contrastRatio (${option.pacingBlueprint.contrastRatio.toFixed(2)}x < 2.0x); vary short impact bursts and longer narrative/breathing holds.`,
          );
        }
        const longWithoutBeats = option.pacingBlueprint.segments.filter(
          (seg) => seg.targetDurationSec >= 4.5 && seg.internalMotionBeats.length < 2,
        );
        if (longWithoutBeats.length > 0) {
          warnings.push(
            `Proposal '${option.id}' has ${longWithoutBeats.length} long segment(s) (>=4.5s) with fewer than 2 internalMotionBeats.`,
          );
        }
      }
    }

    const hasRoleModels = Boolean(
      (option.roleModelPlan?.length ?? 0) > 0 || (bundle.roleModelPlan?.length ?? 0) > 0,
    );
    if (hasRoleModels) pts += 1;
    else missing.push("roleModelPlan");

    if (anchorConstraints.length > 0 && !(option.preservedUserConstraints?.length ?? 0)) {
      missing.push("preservedUserConstraints");
      warnings.push(
        `Proposal '${option.id}' omits preservedUserConstraints despite userIntentAnchor locking ${anchorConstraints.length} user constraint(s).`,
      );
    }

    if (missing.length > 0) missingByProposal[option.id] = missing;
    totalPoints += pts;
  }
  const denominator = Math.max(1, bundle.proposals.length * maxPerOption);
  const score = Math.round((totalPoints / denominator) * 100);
  const hasCoreMissing = Object.values(missingByProposal).some(
    (fields) =>
      fields.includes("visualWorld") ||
      fields.includes("lookAndCraft") ||
      fields.includes("cinematography") ||
      fields.includes("preservedUserConstraints"),
  );
  if (hasCoreMissing) {
    warnings.push(
      "One or more media proposals lack structured visualWorld, lookAndCraft, cinematography, or preservedUserConstraints.",
    );
  }
  return {
    passed: score >= 75 && !hasCoreMissing,
    score,
    missingByProposal,
    warnings,
  };
}
