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

export const imageDirectorProfile: DomainDirectorProfile = {
  domain: "image",
  supportedModes: ["ideation", "refine", "plan"],
  buildModeRules({ mode }) {
    if (mode === "ideation") {
      return "Default style-neutral: impose zero preset visual style when no style skill is staged. Propose distinct image directions grounded strictly in the user's concrete prompt content, with concrete composition, palette, typography, and aspect ratio while preserving all user constraints verbatim.";
    }
    return "Default style-neutral & prompt-driven: execute the user's concrete prompt content faithfully through the Image workflow without overriding their chosen aesthetic. Specify the canvas, focal regions, typography safe zones, asset roles, and continuity checks for contact-sheet review and alpha-edge inspection when applicable.";
  },
  defaultWorkflowSkills: () => ["image-director-workflow"],
  defaultSkillSearchRoots: () => [...skillSearchRoots],
  defaultToolingFallback: () => ["external-brain-image-gen"],
};

export const imageReviewProfile: DomainReviewProfile = {
  domain: "image",
  evidencePromptHints: [
    "Compare the contact-sheet with the brief and visual anchors. Check composition, palette, focal consistency, and safe-zone typography at delivery size.",
    "Inspect matte cutout alpha edges over light and dark backgrounds for halos, fringing, and clipped detail.",
    "Check for reference leakage: copied logos, stray text, watermarks, and unintended guide marks or content from other assets.",
  ],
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
