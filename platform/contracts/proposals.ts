import { z } from "zod";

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

export const PlanDraftSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  title: z.string().trim().min(1).max(160),
  goal: z.string().trim().min(1).max(1200),
  domains: z
    .array(z.enum(["media", "modeling", "game"]))
    .min(1)
    .max(3),
  sharedFoundation: z.array(z.string().trim().min(1).max(240)).max(16).default([]),
  styleFidelityChecks: z.array(z.string().trim().min(1).max(240)).max(12).default([]),
  reviewGates: z.array(z.string().trim().min(1).max(240)).max(12).default([]),
  tasks: z.array(PlanDraftTaskSchema).min(1).max(60),
  openQuestions: z.array(z.string().trim().min(1).max(240)).max(5).default([]),
  notes: z.string().trim().max(800).optional(),
});
export type PlanDraft = z.infer<typeof PlanDraftSchema>;

export const CreativeAuthoringModeSchema = z.enum([
  "preset_accelerated",
  "hybrid_ai_plus_code",
  "bespoke_custom_world",
]);
export type CreativeAuthoringMode = z.infer<typeof CreativeAuthoringModeSchema>;

const ProposalHexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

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

export const CreativeProposalOptionSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9_-]*$/i, "Proposal id must be alphanumeric/hyphen/underscore"),
  title: z.string().trim().min(1).max(120),
  thematicLens: z.string().trim().min(2).max(240).optional(),
  visualWorld: CreativeProposalVisualWorldSchema.optional(),
  authoringMode: CreativeAuthoringModeSchema.optional(),
  styleDirection: z.string().trim().min(8).max(400),
  flowStructure: z.array(z.string().trim().min(1).max(240)).min(2).max(16),
  differentiators: z.array(z.string().trim().min(1).max(240)).min(2).max(8),
  toolingAndAssets: z.array(z.string().trim().min(1).max(160)).min(1).max(12),
  tradeoffs: z.string().trim().min(1).max(400),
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
    briefSummary: z.string().trim().min(1).max(400),
    proposals: z.array(CreativeProposalOptionSchema).min(3).max(6),
    recommendedProposalId: z.string().trim().min(1).max(64),
    comparisonSummary: z.string().trim().min(1).max(600),
    openQuestions: z.array(CreativeProposalQuestionSchema).max(3).default([]),
  })
  .superRefine((bundle, ctx) => {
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
  selectedProposalId: z.string().min(1).max(64).optional(),
  selectionNotes: z.string().max(1000).optional(),
  selectedBy: z.string().max(80).optional(),
  selectedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProposalBundleRecord = z.infer<typeof ProposalBundleRecordSchema>;
