import {
  PlatformImageScorecardSchema,
  PlatformVisualReviewReportSchema,
} from "../../../platform/contracts/expertSlots.js";
import type {
  DomainDirectorProfile,
  DomainReviewProfile,
} from "../../../platform/contracts/roles.js";
import {
  defaultDirectorRolePort,
  defaultVisualReviewerRolePort,
  defaultWorkerPoolRolePort,
} from "../../../platform/roles/index.js";

const skillSearchRoots = [
  "domains/image/skills/domain",
  "domains/image/skills/styles",
  "host/skills",
] as const;

const IMAGE_SCORECARD_AXES = PlatformImageScorecardSchema.keyof().options;

function normalizeImageScorecard(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const card = raw as Record<string, unknown>;
  const normalized: Record<string, number> = {};
  for (const axis of IMAGE_SCORECARD_AXES) {
    const rawVal = card[axis];
    if (typeof rawVal !== "number" && (typeof rawVal !== "string" || rawVal.trim() === "")) {
      return undefined;
    }
    const score = Number(rawVal);
    if (!Number.isFinite(score)) return undefined;
    normalized[axis] = Math.max(0, Math.min(10, score));
  }
  return normalized;
}

export const imageDirectorProfile: DomainDirectorProfile = {
  domain: "image",
  supportedModes: ["ideation", "refine", "plan"],
  resolveRoleInstance: () => "image_art_director",
  buildModeRules({ mode }) {
    if (mode === "ideation") {
      return "Default style-neutral: impose zero preset visual style when no style skill is staged. Propose 3–4 distinct image directions grounded strictly in the user's concrete prompt content, with concrete composition, palette, typography, and aspect ratio while preserving all user constraints verbatim.";
    }
    return "Default style-neutral & prompt-driven: execute the user's concrete prompt content faithfully through the Image workflow without overriding their chosen aesthetic. Specify the canvas, focal regions, typography safe zones, asset roles, and continuity checks for contact-sheet review and alpha-edge inspection when applicable.";
  },
  defaultWorkflowSkills: () => ["image-director-workflow"],
  defaultSkillSearchRoots: () => [...skillSearchRoots],
  defaultToolingFallback: () => ["external-brain-image-gen"],
};

export const imageReviewProfile: DomainReviewProfile = {
  domain: "image",
  resolveRoleInstance: () => "image_critic",
  evidencePromptHints: [
    "Inspect context/image-review-brief.json (visualBible, canvas dimensions, series page table, and latest QC) alongside all staged evidence images.",
    "Compare the contact-sheet with the brief and visual anchors. Check composition, palette, focal consistency, and safe-zone typography at delivery size.",
    "Inspect matte cutout alpha edges over light and dark backgrounds for halos, fringing, and clipped detail.",
    "Check for reference leakage: copied logos, stray text, watermarks, and unintended guide marks or content from other assets.",
    "Score the five imageScorecard axes from 0..10: framingAspect, typographyAccuracy, materialLighting, seriesContinuity, and cutoutCleanliness. Never return verdict 'approve' if any axis is below 6.",
  ],
  normalizeRawOutput(body) {
    const normalizedImageScorecard = normalizeImageScorecard(body.imageScorecard);
    return {
      ...body,
      ...(normalizedImageScorecard ? { imageScorecard: normalizedImageScorecard } : {}),
    };
  },
  evaluateDomainVerdict(report, evidence) {
    if (report.verdict !== "approve") return report;
    const failingAxes = Object.entries(report.imageScorecard ?? {})
      .filter(([, score]) => score < 6)
      .map(([axis]) => axis);
    if (failingAxes.length === 0) return report;

    return PlatformVisualReviewReportSchema.parse({
      ...report,
      verdict: "revise",
      issues: [
        ...report.issues,
        {
          targetId: evidence.projectId,
          severity: "blocking",
          category: "style_fidelity",
          message: `Image scorecard axes below 6/10: ${failingAxes.join(", ")}.`,
          suggestedFix:
            "Revise framing, typography, lighting, continuity, or cutout edges on each listed axis and re-submit.",
        },
      ],
      affectedTargetIds: [...new Set([...report.affectedTargetIds, evidence.projectId])],
    });
  },
  validateReport({ report, rawBody }) {
    if (
      Object.hasOwn(rawBody, "imageScorecard") &&
      !PlatformImageScorecardSchema.safeParse(rawBody.imageScorecard).success
    ) {
      return {
        ok: false,
        blockingIssues: [
          `imageScorecard must include all 5 numeric axes (0..10): ${IMAGE_SCORECARD_AXES.join(", ")}`,
        ],
        repairPromptHint: "Provide all 5 numeric axes (0..10) inside imageScorecard.",
      };
    }
    return { ok: true, artifact: report, blockingIssues: [] };
  },
  defaultRubricSkills: ["image-visual-review-rubric"],
  defaultSkillSearchRoots: skillSearchRoots,
};

export function registerImageRoleProfiles(): void {
  defaultDirectorRolePort.registerProfile(imageDirectorProfile, { replace: true });
  defaultVisualReviewerRolePort.registerProfile(imageReviewProfile, { replace: true });
  defaultWorkerPoolRolePort.registerSlot(
    {
      role: "image_template_coder",
      domain: "image",
      description: "Parallel HTML/CSS/SVG precision image template coder worker slot.",
      defaultSkills: ["image-precision-render"],
      defaultMaxConcurrency: 4,
      defaultTimeoutSec: 180,
    },
    { replace: true },
  );
}

registerImageRoleProfiles();
