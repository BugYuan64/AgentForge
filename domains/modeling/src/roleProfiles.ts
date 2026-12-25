import type { z } from "zod";
import { PlatformVisualReviewReportSchema } from "../../../platform/contracts/expertSlots.js";
import { CreativeProposalOptionSchema } from "../../../platform/contracts/proposals.js";
import type {
  DomainDirectorProfile,
  DomainReviewProfile,
} from "../../../platform/contracts/roles.js";
import { platformShortId } from "../../../platform/core/hash.js";
import {
  defaultDirectorRolePort,
  defaultVisualReviewerRolePort,
  defaultWorkerPoolRolePort,
} from "../../../platform/roles/index.js";
import { MODELING_IDEATION_RULES } from "./shared/modelingAdvisories.js";

const MODELING_SKILL_SEARCH_ROOTS = [
  "domains/modeling/skills/domain",
  "domains/modeling/skills/styles",
  "host/skills",
] as const;

function parseProposalField<Output>(
  schema: z.ZodType<Output, z.ZodTypeDef, unknown>,
  value: unknown,
  fallback: unknown,
): Output | undefined {
  const parsed = schema.safeParse(value);
  if (parsed.success && parsed.data !== undefined) return parsed.data;
  const parsedFallback = schema.safeParse(fallback);
  return parsedFallback.success ? parsedFallback.data : undefined;
}

export const modelingDirectorProfile: DomainDirectorProfile = {
  domain: "modeling",
  supportedModes: ["ideation", "refine", "plan"],
  buildModeRules({ mode }) {
    if (mode === "ideation") return MODELING_IDEATION_RULES;
    return "Follow the staged modeling-director-workflow for this mode. Preserve the user's constraints and keep the work style-neutral unless the brief or a staged style skill specifies a direction.";
  },
  normalizeProposalOption(rawOpt, baseOpt) {
    const fields = CreativeProposalOptionSchema.shape;
    return {
      ...baseOpt,
      purposeMode: parseProposalField(fields.purposeMode, rawOpt.purposeMode, baseOpt.purposeMode),
      targetDelivery: parseProposalField(
        fields.targetDelivery,
        rawOpt.targetDelivery,
        baseOpt.targetDelivery,
      ),
      assetRoute: parseProposalField(fields.assetRoute, rawOpt.assetRoute, baseOpt.assetRoute),
      animationPlan: parseProposalField(
        fields.animationPlan,
        rawOpt.animationPlan,
        baseOpt.animationPlan,
      ),
      clayVsRenderSpec: parseProposalField(
        fields.clayVsRenderSpec,
        rawOpt.clayVsRenderSpec,
        baseOpt.clayVsRenderSpec,
      ),
      bakePolicy: parseProposalField(fields.bakePolicy, rawOpt.bakePolicy, baseOpt.bakePolicy),
    };
  },
  defaultWorkflowSkills: () => ["modeling-director-workflow"],
  defaultToolingFallback: () => ["blender-3d"],
  defaultSkillSearchRoots: () => [...MODELING_SKILL_SEARCH_ROOTS],
};

export const modelingReviewProfile: DomainReviewProfile = {
  domain: "modeling",
  evidencePromptHints: [
    "Follow the staged modeling-visual-review-rubric. Compare rendered candidates against staged REF_* reference anchor images when available.",
    "Score the six modelingScorecard axes from 0..10: geometryCraft, referenceFidelity, opticalSharpness, materialLighting, groundingCleanEdges, and deliveryParity.",
    'Never return verdict "approve" if any axis is below 6 or any blocking defect exists.',
  ],
  preCheckGate(evidence, { selectedExecutorId, evidenceImagePaths, now }) {
    if (evidence.graphicalSessionAvailable !== false && evidenceImagePaths.length > 0) return null;

    return PlatformVisualReviewReportSchema.parse({
      reviewId: platformShortId("review"),
      domain: "modeling",
      projectId: evidence.projectId,
      round: evidence.round,
      reviewerExecutor: selectedExecutorId,
      multimodalVerified: false,
      verdict: "needs_brain_visual_review",
      summary: "Visual approval requires rendered modeling evidence.",
      issues: [
        {
          targetId: evidence.projectId,
          severity: "blocking",
          category: "graphics_unavailable",
          message: "Rendered modeling evidence is unavailable for visual review.",
          suggestedFix: "Capture rendered candidate views and submit them for visual review.",
        },
      ],
      affectedTargetIds: [evidence.projectId],
      evidenceImagePaths,
      createdAt: now,
    });
  },
  evaluateDomainVerdict(report, evidence) {
    if (report.verdict !== "approve") return report;

    const failingAxes = [
      ...Object.entries(report.modelingScorecard ?? {}),
      ...Object.entries(report.aestheticScorecard ?? {}),
    ]
      .filter(([, score]) => score < 6)
      .map(([axis]) => axis);
    if (failingAxes.length === 0) return report;

    return {
      ...report,
      verdict: "revise",
      issues: [
        ...report.issues,
        {
          targetId: evidence.projectId,
          severity: "blocking",
          category: "style_fidelity",
          message: `Scores below 6/10 include ${failingAxes.join(", ")}.`,
          suggestedFix:
            "Revise the visuals on each listed axis and submit updated render evidence.",
        },
      ],
      affectedTargetIds: [...new Set([...report.affectedTargetIds, evidence.projectId])],
    };
  },
  defaultRubricSkills: ["modeling-visual-review-rubric"],
  defaultSkillSearchRoots: MODELING_SKILL_SEARCH_ROOTS,
};

export function registerModelingRoleProfiles(): void {
  defaultDirectorRolePort.registerProfile(modelingDirectorProfile, { replace: true });
  defaultVisualReviewerRolePort.registerProfile(modelingReviewProfile, { replace: true });
  defaultWorkerPoolRolePort.registerSlot(
    {
      role: "blender_scene_coder",
      domain: "modeling",
      description: "Parallel Blender 5.x Python scene script coding worker slot.",
      defaultSkills: ["3d-blender-modeling"],
      defaultMaxConcurrency: 4,
      defaultTimeoutSec: 240,
    },
    { replace: true },
  );
}

registerModelingRoleProfiles();
