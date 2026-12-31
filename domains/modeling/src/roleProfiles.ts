import type { z } from "zod";
import {
  PlatformModelingScorecardSchema,
  type PlatformOpenFinding,
  type PlatformVisualReviewIssue,
  type PlatformVisualReviewReport,
  PlatformVisualReviewReportSchema,
} from "../../../platform/contracts/expertSlots.js";
import {
  ModelingColorScriptSchema,
  ModelingHtmlHudModeSchema,
  ModelingPromptSpecSchema,
  ModelingPurposeModeSchema,
} from "../../../platform/contracts/prompt.js";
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
import { adaptRefinedModelingSpecToPromptInput } from "./shared/promptBridge.js";

const MODELING_SKILL_SEARCH_ROOTS = [
  "domains/modeling/skills/domain",
  "domains/modeling/skills/styles",
  "host/skills",
] as const;
const MODELING_SCORECARD_AXES = PlatformModelingScorecardSchema.keyof().options;

function requestsModelingApproval(body: Record<string, unknown>): boolean {
  return /^approve(?:d)?$/i.test(nonEmptyString(body.verdict) ?? "");
}

function normalizeModelingScorecard(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;

  const scorecard = raw as Record<string, unknown>;
  const normalized: Record<string, number> = {};
  for (const axis of MODELING_SCORECARD_AXES) {
    const score = scorecard[axis];
    if (typeof score !== "number" || !Number.isFinite(score)) return undefined;
    normalized[axis] = Math.max(0, Math.min(10, score));
  }
  return normalized;
}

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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function assemblyIssues(assembly: Record<string, unknown>, requireOwners: boolean): string[] {
  const modules = asList(assembly.modules);
  const issues: string[] = [];
  const modulePaths = new Map<string, string>();
  const parts = new Map<string, number>();
  const outputs = new Map<string, number>();
  const dependencies = new Map<string, string[]>();

  function checkOwnership(owners: Map<string, number>, key: string, index: number, path: string) {
    const owner = owners.get(key);
    if (owner !== undefined && owner !== index) {
      issues.push(`${path} duplicates "${key}" from assemblyContract.modules[${owner}].`);
    } else {
      owners.set(key, index);
    }
  }

  for (const [index, entry] of modules.entries()) {
    const module = asRecord(entry);
    const path = `assemblyContract.modules[${index}]`;
    const id = nonEmptyString(module?.moduleId);
    if (!id) {
      issues.push(`${path}.moduleId must be a non-empty ID.`);
      continue;
    }
    const firstPath = modulePaths.get(id);
    if (firstPath) issues.push(`${path}.moduleId duplicates "${id}" at ${firstPath}.moduleId.`);
    else modulePaths.set(id, path);

    const dependsOn = dependencies.get(id) ?? [];
    for (const [depIndex, value] of asList(module?.dependsOn).entries()) {
      const dependency = nonEmptyString(value);
      if (dependency) dependsOn.push(dependency);
      else issues.push(`${path}.dependsOn[${depIndex}] must be a non-empty module ID.`);
    }
    dependencies.set(id, dependsOn);
    for (const [partIndex, value] of asList(module?.ownedParts).entries()) {
      const part = nonEmptyString(value);
      if (part) checkOwnership(parts, part, index, `${path}.ownedParts[${partIndex}]`);
    }
    for (const [outputIndex, output] of asList(module?.outputs).entries()) {
      const relativePath = nonEmptyString(asRecord(output)?.relativePath);
      if (relativePath) {
        checkOwnership(
          outputs,
          relativePath.replaceAll("\\", "/"),
          index,
          `${path}.outputs[${outputIndex}].relativePath`,
        );
      }
    }
  }

  for (const field of ["integrationModuleId", "worldOwnerModuleId", "cameraOwnerModuleId"]) {
    const value = assembly[field];
    const id = nonEmptyString(value);
    if (value !== undefined || (requireOwners && field !== "integrationModuleId")) {
      if (!id || !modulePaths.has(id)) {
        issues.push(
          "assemblyContract." +
            field +
            " must name a single declared module ID" +
            (id ? ` (unknown module "${id}").` : "."),
        );
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string) {
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of dependencies.get(id) ?? []) {
      if (!modulePaths.has(dependency)) {
        issues.push(`${modulePaths.get(id)}.dependsOn references unknown module "${dependency}".`);
      } else if (visiting.has(dependency)) {
        const cycle = [...visiting];
        issues.push(
          modulePaths.get(id) +
            ".dependsOn creates a cycle: " +
            [...cycle.slice(cycle.indexOf(dependency)), dependency].join(" -> ") +
            ".",
        );
      } else {
        visit(dependency);
      }
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of dependencies.keys()) visit(id);
  return issues;
}

function hasProceduralLightingFallback(spec: Record<string, unknown>): boolean {
  const lighting = asRecord(spec.lightingAndAtmosphere);
  const provenance = asRecord(spec.lightingProvenance ?? lighting?.provenance);
  const fallbacks = [
    spec.proceduralLightingFallback,
    spec.lightingFallback,
    lighting?.proceduralFallback,
    lighting?.fallback,
  ];
  return (
    fallbacks.some(
      (fallback) => nonEmptyString(fallback) ?? nonEmptyString(asRecord(fallback)?.reason),
    ) ||
    (provenance?.sourceType === "procedural_sky" &&
      Boolean(nonEmptyString(provenance.reason ?? provenance.fallbackReason))) ||
    [
      spec.lightingMood,
      spec.lookdevLighting,
      lighting?.provenance,
      spec.lightingProvenance,
      ...asList(spec.toolingAndAssets),
    ].some((value) =>
      /\bprocedural\b[\s\S]*\bfallback\b[\s:–—-]+\S|\bfallback\b[\s:–—-]+(?:to\s+)?procedural\b\s+\S/iu.test(
        nonEmptyString(value) ?? "",
      ),
    )
  );
}

function validateModelingRefinement(rawObj: Record<string, unknown>): string[] {
  const raw = asRecord(rawObj.spec) ?? rawObj;
  const adaptationIssues: string[] = [];
  let spec = raw;
  try {
    spec = adaptRefinedModelingSpecToPromptInput(rawObj).spec;
  } catch (error) {
    // Validate the required sections independently for incomplete or legacy refinements.
    const schemaIssues = asList(asRecord(error)?.issues);
    if (schemaIssues.length) {
      for (const issue of schemaIssues.slice(0, 20)) {
        const details = asRecord(issue);
        const field = asList(details?.path).join(".");
        adaptationIssues.push(
          `schema: ${field ? `${field}: ` : ""}${String(details?.message ?? issue)}`,
        );
      }
    } else {
      adaptationIssues.push(`schema: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const isEnvironment = spec.purposeMode === "3d_scene_env";
  const assembly = asRecord(spec.assemblyContract);
  const moduleCount = asList(assembly?.modules).length;
  const issues =
    assembly && moduleCount ? assemblyIssues(assembly, isEnvironment && moduleCount > 1) : [];
  const includeAdaptationIssues = () => {
    const seen = new Set(issues.map((issue) => issue.toLowerCase()));
    for (const issue of adaptationIssues) {
      const key = issue.toLowerCase();
      if (seen.has(key)) continue;
      issues.push(issue);
      seen.add(key);
    }
    return issues;
  };
  if (!isEnvironment) return includeAdaptationIssues();

  const color = asRecord(spec.colorScript);
  if (!asList(color?.palette).length)
    issues.push("colorScript.palette must contain at least one color.");
  if (
    !ModelingColorScriptSchema.shape.tonalRelationship.safeParse(color?.tonalRelationship).success
  ) {
    issues.push("colorScript.tonalRelationship must explicitly declare the tonal relationship.");
  }
  const layers = asRecord(spec.spatialLayers);
  for (const field of ["foreground", "midground", "background", "horizonTransition"]) {
    const value = layers?.[field];
    if (!nonEmptyString(value) && !Object.keys(asRecord(value) ?? {}).length) {
      issues.push(`spatialLayers.${field} must describe the layer.`);
    }
  }
  if (
    !asList(spec.sceneBudget).length &&
    !ModelingPromptSpecSchema.shape.polycountBudget.unwrap().safeParse(spec.polycountBudget).success
  ) {
    issues.push("sceneBudget or polycountBudget must declare a triangle budget.");
  }
  for (const [index, entry] of asList(spec.sceneBudget).entries()) {
    const counts = asRecord(entry);
    const { heroTriangles, environmentTriangles, totalTriangles } = counts ?? {};
    for (const field of ["heroTriangles", "environmentTriangles", "totalTriangles"]) {
      const value = counts?.[field];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        issues.push(`sceneBudget[${index}].${field} must declare a non-negative triangle count.`);
      }
    }
    if (
      typeof heroTriangles === "number" &&
      typeof environmentTriangles === "number" &&
      typeof totalTriangles === "number" &&
      heroTriangles + environmentTriangles > totalTriangles
    ) {
      issues.push(
        "sceneBudget[" +
          index +
          "].totalTriangles must cover heroTriangles + environmentTriangles.",
      );
    }
  }
  const hasCatalog = asList(spec.catalogBindings).some((binding) =>
    nonEmptyString(asRecord(binding)?.assetId),
  );
  const hasMaterialFallback = [...asList(spec.materialSpecs), ...asList(raw.materials)].some(
    (material) => nonEmptyString(asRecord(asRecord(material)?.proceduralFallback)?.reason),
  );
  if (
    !hasCatalog &&
    !hasMaterialFallback &&
    !hasProceduralLightingFallback({ ...rawObj, ...raw, ...spec })
  ) {
    issues.push(
      "Declare catalogBindings or document materialSpecs[].proceduralFallback.reason or a procedural lighting fallback.",
    );
  }
  return includeAdaptationIssues();
}

export const modelingDirectorProfile: DomainDirectorProfile = {
  domain: "modeling",
  supportedModes: ["ideation", "refine", "plan"],
  resolveRoleInstance: () => "modeling_lead",
  defaultMaxRepairAttempts: (mode) => (mode === "refine" ? 2 : 1),
  buildModeRules({ mode }) {
    if (mode === "ideation") return MODELING_IDEATION_RULES;
    const workflowRules =
      "Follow the staged modeling-director-workflow for this mode. Preserve the user's constraints and keep the work style-neutral unless the brief or a staged style skill specifies a direction.";
    if (mode !== "refine") return workflowRules;
    return [
      workflowRules,
      "For each assemblyContract.modules[] entry, provide moduleId and role.",
      "Use colorScript.intent, colorScript.tonalRelationship, and colorScript.palette[] entries with id, role, color, targets, and intent.",
      "Describe spatialLayers.foreground, spatialLayers.midground, spatialLayers.background, and spatialLayers.horizonTransition.",
      "Use sceneBudget[] entries with non-negative integer heroTriangles, environmentTriangles, and totalTriangles covering both counts.",
      "When present, materialSpecs[].proceduralFallback requires non-empty string reason (max 280) and instructions (max 400).",
      "Set spatialLayers.foreground, midground, and background to { intent, elements, evidenceViews? }. Each elements[] entry needs string id, description, and placement, with optional moduleId and string[] bindingIds. Include at least one element per layer.",
      "Set spatialLayers.horizonTransition to { intent, silhouette, terrainOrSkyTransition, aerialPerspective?, reflectionContribution?, evidenceViews? }. The text fields are strings and evidenceViews is string[] in all four layers.",
      'Use at most four sceneBudget entries. Each needs profile ("beauty" or "realtime"), rationale, and the three counts with totalTriangles >= heroTriangles + environmentTriangles. reserveTriangles is optional and countBasis is "evaluated" or "exported" (default).',
      'Each catalogBindings[] entry requires non-empty string id, assetId, and usage, plus kind ("pbr_set", "hdri", "reference_image", "rig", or "model"). source is "catalog" (default), "user", or "generated".',
      "catalogBindings[] also accepts optional packId, license, provenance, digest, files, and application.",
      'Use outputFormats as a string array of up to eight entries: "glb", "svg_blueprint", "blend", "png_still", "png_turntable", "mp4_video", "mp4_clay_vs_render", or "html_showcase".',
      'Set clayVsRenderSpec.mode only for a requested clay/render comparison. Omit clayVsRenderSpec when the comparison mode would be "none".',
      "For an HTML showcase, use htmlShowcaseSpec.hudMode and htmlShowcaseSpec.cameraPresetIds or htmlShowcaseSpec.presets (strings or { id } objects).",
      "Keep uvPolicy at or below 800 characters.",
    ].join("\n");
  },
  normalizeProposalOption(rawOpt, baseOpt) {
    const fields = CreativeProposalOptionSchema.shape;
    const normToken = (v: unknown) =>
      typeof v === "string"
        ? v
            .trim()
            .toLowerCase()
            .replace(/[\s-]+/g, "_")
        : v;
    return {
      ...baseOpt,
      purposeMode: parseProposalField(
        fields.purposeMode,
        normToken(rawOpt.purposeMode),
        baseOpt.purposeMode,
      ),
      targetDelivery: parseProposalField(
        fields.targetDelivery,
        normToken(rawOpt.targetDelivery),
        baseOpt.targetDelivery,
      ),
      assetRoute: parseProposalField(
        fields.assetRoute,
        normToken(rawOpt.assetRoute),
        baseOpt.assetRoute,
      ),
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
  validateOutput({ mode, rawObj, parsedArtifact }) {
    const blockingIssues = mode === "refine" ? validateModelingRefinement(rawObj) : [];
    if (blockingIssues.length === 0) return { ok: true, artifact: parsedArtifact, blockingIssues };
    return {
      ok: false,
      blockingIssues,
      repairPromptHint: ["Fix these fields in output/refined-spec.json:", ...blockingIssues].join(
        "\n",
      ),
    };
  },
  defaultWorkflowSkills: () => ["modeling-director-workflow"],
  defaultToolingFallback: () => ["blender-3d"],
  defaultSkillSearchRoots: () => [...MODELING_SKILL_SEARCH_ROOTS],
};

export interface ModelingApprovalPolicyContext {
  purposeMode?: "cad_precision" | "hero_prop_asset" | "3d_scene_env";
  targetDelivery?: string;
  hudMode?: "clean_gallery" | "minimal_controls" | "debug_telemetry";
  hasVerifiedReferenceImages: boolean;
  verifiedReferenceImagePaths?: string[];
  openFindings?: PlatformOpenFinding[];
  hudCleanGalleryPassed?: boolean;
  qcPassed?: boolean;
}

function isEnvironmentStagingFailed(report: PlatformVisualReviewReport): {
  failed: boolean;
  reason?: string;
} {
  const assessment = asRecord(report.domainAssessment);
  const envStaging = assessment?.environmentStaging;
  if (envStaging === false) {
    return { failed: true, reason: "environmentStaging marked false in domainAssessment." };
  }
  const envObj = asRecord(envStaging);
  if (envObj && (envObj.passed === false || envObj.ok === false)) {
    return {
      failed: true,
      reason:
        nonEmptyString(envObj.reason) ??
        nonEmptyString(envObj.summary) ??
        "environmentStaging failed in domainAssessment.",
    };
  }
  const blockingEnvIssue = report.issues.find(
    (issue) =>
      issue.severity === "blocking" &&
      /(?:environment|horizon|midground|background|terrain|staging|远景|中景|地平线)/i.test(
        `${issue.targetId} ${issue.message}`,
      ),
  );
  if (blockingEnvIssue) {
    return { failed: true, reason: blockingEnvIssue.message };
  }
  return { failed: false };
}

export function evaluateModelingApprovalPolicy(
  report: PlatformVisualReviewReport,
  context: ModelingApprovalPolicyContext,
): PlatformVisualReviewReport {
  const nextIssues: PlatformVisualReviewIssue[] = [...report.issues];
  const nextAffected = new Set(report.affectedTargetIds);
  const nextAssessment: Record<string, unknown> = {
    ...(asRecord(report.domainAssessment) ?? {}),
    ...(context.purposeMode ? { purposeMode: context.purposeMode } : {}),
    ...(context.targetDelivery ? { targetDelivery: context.targetDelivery } : {}),
    ...(context.hudMode ? { hudMode: context.hudMode } : {}),
    referenceBasis: context.hasVerifiedReferenceImages ? "staged_ref_images" : "prompt_only",
    ...(context.hasVerifiedReferenceImages && context.verifiedReferenceImagePaths?.length
      ? { verifiedReferenceImagePaths: context.verifiedReferenceImagePaths }
      : {}),
  };
  const nextScorecard = report.modelingScorecard ? { ...report.modelingScorecard } : undefined;
  let nextVerdict = report.verdict;

  const pushBlocking = (
    category: PlatformVisualReviewIssue["category"],
    targetId: string,
    message: string,
    suggestedFix: string,
  ) => {
    nextVerdict = "revise";
    nextAffected.add(targetId);
    const exists = nextIssues.some(
      (issue) =>
        issue.severity === "blocking" &&
        issue.category === category &&
        issue.message.toLowerCase() === message.toLowerCase(),
    );
    if (!exists) {
      nextIssues.push({
        targetId,
        severity: "blocking",
        category,
        message: message.slice(0, 320),
        suggestedFix: suggestedFix.slice(0, 320),
      });
    }
  };

  // Rule 1: Cap referenceFidelity at 7 when zero verified REF_* images were compared.
  if (!context.hasVerifiedReferenceImages && nextScorecard && nextScorecard.referenceFidelity > 7) {
    nextAssessment.referenceFidelityCappedFrom = nextScorecard.referenceFidelity;
    nextScorecard.referenceFidelity = 7;
  }

  // Rule 3: 3d_scene_env environmentStaging gate — failed environment staging caps hero axes at 5.
  if (context.purposeMode === "3d_scene_env") {
    const envCheck = isEnvironmentStagingFailed(report);
    if (envCheck.failed) {
      nextAssessment.environmentStaging = {
        ...(asRecord(nextAssessment.environmentStaging) ?? {}),
        passed: false,
        reason: envCheck.reason,
      };
      if (nextScorecard) {
        if (nextScorecard.geometryCraft > 5) nextScorecard.geometryCraft = 5;
        if (nextScorecard.materialLighting > 5) nextScorecard.materialLighting = 5;
      }
      pushBlocking(
        "layout",
        report.projectId,
        `3d_scene_env environmentStaging failed: ${envCheck.reason ?? "barren midground or monotonous proxy horizon"}.`,
        "Upgrade foreground/midground transition props, layered distant horizon silhouettes, and color/lighting separation, then re-render and re-review.",
      );
    }
  }

  // Rule 4: Mandatory prior-round open finding closure (blocking + mandatory partial findings).
  const trackedFindings = (context.openFindings ?? []).filter(
    (finding) => finding.severity === "blocking" || finding.severity === "partial",
  );
  if (trackedFindings.length > 0) {
    const resolutionMap = new Map(
      (report.findingResolutions ?? []).map((entry) => [entry.findingId, entry] as const),
    );
    const unresolvedIds: string[] = [];
    for (const finding of trackedFindings) {
      const scoreFloorMatch = /^Scores below 6\/10 include ([a-zA-Z0-9_, ]+)\.?$/i.exec(
        finding.message.trim(),
      );
      if (scoreFloorMatch && nextScorecard) {
        const listedAxes = scoreFloorMatch[1]!
          .split(",")
          .map((axis) => axis.trim())
          .filter(Boolean);
        if (
          listedAxes.length > 0 &&
          listedAxes.every((axis) => {
            const score = (nextScorecard as Record<string, number>)[axis];
            return typeof score === "number" && score >= 6;
          })
        ) {
          continue;
        }
      }
      const res = resolutionMap.get(finding.findingId);
      if (!res || res.status === "still_open") {
        unresolvedIds.push(finding.findingId);
      } else if (res.status === "resolved" && !nonEmptyString(res.evidenceRef)) {
        unresolvedIds.push(`${finding.findingId}(missing evidenceRef)`);
      } else if (res.status === "waived" && !nonEmptyString(res.note)) {
        unresolvedIds.push(`${finding.findingId}(missing waiver note)`);
      }
    }
    nextAssessment.openFindingClosure = {
      trackedCount: trackedFindings.length,
      unresolvedIds,
      passed: unresolvedIds.length === 0,
    };
    if (unresolvedIds.length > 0 && nextVerdict === "approve") {
      pushBlocking(
        "continuity",
        report.projectId,
        `Unresolved prior-round open findings block approval: ${unresolvedIds.join(", ")}.`,
        "Address each prior open finding and return findingResolutions with status='resolved' and current evidenceRef (or explicit waived rationale).",
      );
    }
  }

  // Rule 5: Clean gallery HTML HUD gate.
  if (
    context.hudMode === "clean_gallery" &&
    context.hudCleanGalleryPassed === false &&
    nextVerdict === "approve"
  ) {
    pushBlocking(
      "readability_hud",
      report.projectId,
      "CLEAN_GALLERY_HUD_VIOLATION: default HTML viewport has dominant telemetry banners or hero-occluding overlays.",
      "Move technical telemetry inside a closed-by-default info popover and keep the default gallery viewport clean.",
    );
  }

  // Rule 2: 6-axis floor (< 6 forces revise).
  if (nextVerdict === "approve" && !nextScorecard) {
    pushBlocking(
      "style_fidelity",
      report.projectId,
      "Missing required 6-axis modelingScorecard for approval.",
      "Provide all 6 numeric axes (0..10) in modelingScorecard.",
    );
  }
  const failingAxes = [
    ...Object.entries(nextScorecard ?? {}),
    ...Object.entries(report.aestheticScorecard ?? {}),
  ]
    .filter(([, score]) => score < 6)
    .map(([axis]) => axis);
  if (failingAxes.length > 0 && nextVerdict === "approve") {
    pushBlocking(
      "style_fidelity",
      report.projectId,
      `Scores below 6/10 include ${failingAxes.join(", ")}.`,
      "Revise the visuals on each listed axis and submit updated render evidence.",
    );
  }

  // Rule 6: Persisted QC failure or any blocking issue forbids approval.
  if (nextVerdict === "approve") {
    if (context.qcPassed === false) {
      pushBlocking(
        "style_fidelity",
        report.projectId,
        "Cannot approve modeling review while machine QC is failed.",
        "Fix all machine QC failures and re-run QC before visual approval.",
      );
    } else if (nextIssues.some((issue) => issue.severity === "blocking")) {
      nextVerdict = "revise";
    }
  }

  return {
    ...report,
    verdict: nextVerdict,
    ...(nextScorecard ? { modelingScorecard: nextScorecard } : {}),
    issues: nextIssues,
    affectedTargetIds: [...nextAffected],
    domainAssessment: nextAssessment,
  };
}

export const modelingReviewProfile: DomainReviewProfile = {
  domain: "modeling",
  resolveRoleInstance: () => "modeling_lookdev_critic",
  evidencePromptHints: [
    "Follow the staged modeling-visual-review-rubric. Compare rendered candidates against staged REF_* reference anchor images when available; without verified REF_* images, cap referenceFidelity at 7 (prompt-only).",
    "Score the six modelingScorecard axes from 0..10: geometryCraft, referenceFidelity, opticalSharpness, materialLighting, groundingCleanEdges, and deliveryParity. For 3d_scene_env, evaluate hero and environment/horizon separately and report domainAssessment.environmentStaging.",
    "For every prior-round finding in openFindings, return a matching entry in findingResolutions with status ('resolved'|'still_open'|'waived'), evidenceRef, and note.",
    'For interactive_html_showcase with hudMode="clean_gallery", reject dominant telemetry banners or hero-occluding overlays.',
    'Never return verdict "approve" if any axis is below 6, environmentStaging fails, any open finding is unresolved, or any blocking defect exists.',
  ],
  normalizeRawOutput(body) {
    if (requestsModelingApproval(body)) return body;
    const normalizedModelingScorecard = normalizeModelingScorecard(body.modelingScorecard);
    return {
      ...body,
      ...(normalizedModelingScorecard ? { modelingScorecard: normalizedModelingScorecard } : {}),
    };
  },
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
    const assessment = asRecord(report.domainAssessment);
    const parsedPurpose = ModelingPurposeModeSchema.safeParse(assessment?.purposeMode);
    const parsedHudMode = ModelingHtmlHudModeSchema.safeParse(assessment?.hudMode);
    const hasVerifiedReferenceImages =
      (evidence.referenceImagePaths?.length ?? 0) > 0 ||
      evidence.evidenceImages.some((img) => img.kind === "reference_anchor");
    const hudCleanGalleryPassed =
      typeof assessment?.hudCleanGalleryPassed === "boolean"
        ? assessment.hudCleanGalleryPassed
        : undefined;
    return evaluateModelingApprovalPolicy(report, {
      purposeMode: parsedPurpose.success ? parsedPurpose.data : undefined,
      targetDelivery: nonEmptyString(assessment?.targetDelivery),
      hudMode: parsedHudMode.success ? parsedHudMode.data : undefined,
      hasVerifiedReferenceImages,
      openFindings: evidence.openFindings,
      hudCleanGalleryPassed,
      qcPassed: evidence.qcPassed,
    });
  },
  validateReport({ report, rawBody }) {
    const hasScorecard = Object.hasOwn(rawBody, "modelingScorecard");
    // The approval policy can change the verdict before this validator receives the report.
    const requestedApproval = report.verdict === "approve" || requestsModelingApproval(rawBody);
    if (
      (requestedApproval || hasScorecard) &&
      (!hasScorecard ||
        !PlatformModelingScorecardSchema.safeParse(rawBody.modelingScorecard).success)
    ) {
      return {
        ok: false,
        blockingIssues: [
          `modelingScorecard must include all 6 numeric axes (0..10): ${MODELING_SCORECARD_AXES.join(", ")}`,
        ],
        repairPromptHint: "Provide all 6 numeric axes (0..10) in modelingScorecard.",
      };
    }
    return { ok: true, artifact: report, blockingIssues: [] };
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
      defaultTimeoutSec: 1800,
      preferShellCapable: true,
    },
    { replace: true },
  );
  defaultWorkerPoolRolePort.registerSlot(
    {
      role: "modeling_sculta_coder",
      domain: "modeling",
      description: "Parametric hard-surface Sculta modeling worker slot.",
      defaultSkills: ["3d-sculta-showcase"],
      defaultMaxConcurrency: 2,
      defaultTimeoutSec: 1800,
    },
    { replace: true },
  );
  defaultWorkerPoolRolePort.registerSlot(
    {
      role: "modeling_html_showcase_coder",
      domain: "modeling",
      description:
        "Interactive offline Three.js WebGL2 HTML showcase worker slot (shaders, dynamic water/animation, HUD).",
      defaultSkills: ["3d-webgl-html-showcase", "3d-uv-bake-and-realtime-parity"],
      defaultMaxConcurrency: 4,
      defaultTimeoutSec: 1800,
    },
    { replace: true },
  );
}

registerModelingRoleProfiles();
