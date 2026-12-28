import fs from "node:fs";
import path from "node:path";
import type {
  ExecutionTokens,
  ModelingPromptSpec,
  NormalizedVisualReviewerChecksResult,
  ProjectBible,
} from "../../../../platform/contracts/index.js";
import {
  ModelingPromptSpecSchema,
  normalizeVisualReviewerChecksDetailed,
  ProjectBibleSchema,
} from "../../../../platform/contracts/index.js";
import { sha256CanonicalJson } from "../../../../platform/core/hash.js";
import { formatAssemblyContractGuidance } from "./modelingParity.js";

export interface LoadedModelingCompiledSpec {
  path: string;
  compiledAt?: string;
  specId?: string;
  compiledSpecHash?: string;
  compiledSpecStatus?:
    | "valid"
    | "missing_spec"
    | "invalid_schema"
    | "hash_mismatch"
    | "parse_error";
  warnings?: string[];
  refinedSpecPath?: string;
  refinedSpecHash?: string;
  spec?: ModelingPromptSpec;
  bible?: ProjectBible;
  positivePrompt?: string;
  negativePrompt?: string;
  executionTokens?: ExecutionTokens;
  structuredPayload?: Record<string, unknown>;
  referenceBindings?: unknown[];
  lintIssues?: unknown[];
  adaptationsApplied?: string[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function loadCompiledModelingSpec(
  projectDirOrSpecPath: string | undefined,
  options?: { strict?: boolean },
): LoadedModelingCompiledSpec | undefined {
  if (!projectDirOrSpecPath?.trim()) return undefined;
  const resolved = path.resolve(projectDirOrSpecPath);
  const resolvedStat = fs.statSync(resolved, { throwIfNoEntry: false });
  const explicitJsonPath =
    !resolvedStat?.isDirectory() &&
    (resolved.endsWith(".json") ||
      (options?.strict === true && path.extname(resolved).toLowerCase() === ".json"));
  const strict = options?.strict === true;
  const candidate = explicitJsonPath
    ? resolved
    : path.join(resolved, "prompts", "compiled-spec.json");
  if (
    !(strict && explicitJsonPath) &&
    !fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()
  ) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(fs.readFileSync(candidate, "utf8").replace(/^\uFEFF/, ""));
    const raw = asRecord(value);
    if (!raw) throw new Error("Expected a JSON object.");
    // Legacy callers can read package metadata even when the model spec is invalid.
    const parsedSpec = ModelingPromptSpecSchema.safeParse(raw.spec);
    if (strict && !parsedSpec.success) {
      throw new Error(
        parsedSpec.error.issues
          .map(({ path: field, message }) => `${["spec", ...field].join(".")}: ${message}`)
          .join("; "),
      );
    }
    let compiledSpecStatus: LoadedModelingCompiledSpec["compiledSpecStatus"] = "valid";
    const warnings: string[] = [];
    const compiledSpecHash = asString(raw.compiledSpecHash);
    if (raw.spec === undefined) {
      compiledSpecStatus = "missing_spec";
      warnings.push(
        "compiled-spec.json exists but is missing 'spec'; it may have been overwritten by a tool response envelope.",
      );
    } else if (!parsedSpec.success) {
      compiledSpecStatus = "invalid_schema";
      const issues = parsedSpec.error.issues
        .slice(0, 8)
        .map(({ path: field, message }) => `${["spec", ...field].join(".")}: ${message}`)
        .join("; ");
      warnings.push(`compiled-spec.json has an invalid spec: ${issues}`);
    } else if (compiledSpecHash && /^[a-f0-9]{64}$/i.test(compiledSpecHash)) {
      const envelope = { ...raw };
      delete envelope.compiledSpecHash;
      if (sha256CanonicalJson(envelope) !== compiledSpecHash.toLowerCase()) {
        compiledSpecStatus = "hash_mismatch";
        warnings.push("compiled-spec.json content does not match 'compiledSpecHash'.");
      }
    }
    return {
      path: candidate,
      compiledAt: asString(raw.compiledAt),
      specId: asString(raw.specId),
      compiledSpecHash,
      compiledSpecStatus,
      warnings,
      refinedSpecPath: asString(raw.refinedSpecPath),
      refinedSpecHash: asString(raw.refinedSpecHash),
      spec: parsedSpec.success ? parsedSpec.data : undefined,
      bible: raw.bible as ProjectBible | undefined,
      positivePrompt: asString(raw.positivePrompt),
      negativePrompt: asString(raw.negativePrompt),
      executionTokens: raw.executionTokens as ExecutionTokens | undefined,
      structuredPayload: asRecord(raw.structuredPayload),
      referenceBindings: Array.isArray(raw.referenceBindings) ? raw.referenceBindings : undefined,
      lintIssues: Array.isArray(raw.lintIssues) ? raw.lintIssues : undefined,
      adaptationsApplied: Array.isArray(raw.adaptationsApplied)
        ? raw.adaptationsApplied.filter((entry): entry is string => typeof entry === "string")
        : undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (strict) {
      throw new Error(`Invalid compiled modeling spec ${candidate}: ${message}`, {
        cause: error,
      });
    }
    return {
      path: candidate,
      compiledSpecStatus: "parse_error",
      warnings: [`Could not parse compiled-spec.json: ${message}`],
    };
  }
}

export interface AdaptedModelingRefinement {
  spec: ModelingPromptSpec;
  bible?: ProjectBible;
  unmappedKeys: string[];
}

const REFINEMENT_METADATA_KEYS = new Set([
  "spec",
  "bible",
  "schemaVersion",
  "projectId",
  "mode",
  "entryMode",
  "styleMode",
  "selectedOptionId",
  "selectedOptionTitle",
  "summary",
  "preservedUserConstraints",
  "creativeExpansions",
  "verificationViews",
  "acceptanceCriteria",
  "modelingPrompt",
  "coordinateSystem",
  "cameraAndOptics",
  "notes",
  "executionTokens",
  "userIntentAnchor",
  "lightingAndAtmosphere",
]);

function adaptGeometry(value: unknown): unknown {
  const geometry = asRecord(value);
  if (!geometry) return value;
  const sections = [
    geometry.parts,
    asRecord(geometry.heroVehicle)?.modules,
    asRecord(geometry.environment)?.modules,
  ];
  if (geometry.parts !== undefined && !Array.isArray(geometry.parts)) return value;
  const parts = sections.flatMap((section) => (Array.isArray(section) ? section : []));
  return {
    parts: parts.map((entry: unknown) => {
      const part = asRecord(entry);
      if (typeof entry === "string") return { id: entry, description: entry };
      if (!part) return entry;
      return {
        ...part,
        id: part.id ?? part.moduleId ?? part.name,
        description:
          part.description ??
          part.intent ??
          part.summary ??
          part.requirement ??
          part.construction ??
          part.name ??
          part.id ??
          part.moduleId,
        constraints: part.constraints ?? part.acceptanceChecks,
      };
    }),
  };
}

function adaptOpticalPillars(value: unknown): unknown {
  const adaptPillar = (entry: unknown, key?: string) => {
    if (typeof entry === "string") return { id: key ?? entry, requirement: entry };
    const pillar = asRecord(entry);
    return pillar
      ? {
          ...pillar,
          id: pillar.id ?? key ?? pillar.name,
          requirement: pillar.requirement ?? pillar.description ?? pillar.intent,
        }
      : entry;
  };
  if (Array.isArray(value)) return value.map((entry) => adaptPillar(entry));
  const keyed = asRecord(value);
  return keyed ? Object.entries(keyed).map(([key, entry]) => adaptPillar(entry, key)) : value;
}

export function adaptRefinedModelingSpecToPromptInput(
  rawRefined: Record<string, unknown>,
): AdaptedModelingRefinement {
  const raw = asRecord(rawRefined.spec) ?? rawRefined;
  const rawAnchor = raw.userIntentAnchor ?? rawRefined.userIntentAnchor;
  const coordinates = asRecord(raw.coordinateSystem ?? rawRefined.coordinateSystem);
  const input = {
    ...raw,
    domain: raw.domain ?? rawRefined.domain ?? "modeling",
    subjectTruth:
      raw.subjectTruth ??
      asRecord(rawAnchor)?.corePremise ??
      asString(rawAnchor) ??
      raw.summary ??
      rawRefined.summary ??
      raw.modelingPrompt ??
      rawRefined.modelingPrompt,
    units: raw.units ?? coordinates?.units,
    upAxis: raw.upAxis ?? coordinates?.upAxis,
    geometrySpec: adaptGeometry(raw.geometrySpec),
    opticalAndPhysicsPillars: adaptOpticalPillars(raw.opticalAndPhysicsPillars),
    materials: raw.materials,
    materialSpecs: raw.materialSpecs,
    lightingMood: raw.lightingMood,
    lookdevLighting: raw.lookdevLighting,
    htmlShowcaseSpec: raw.htmlShowcaseSpec,
  };

  const showcase = asRecord(raw.htmlShowcaseSpec);
  const showcasePrototype = showcase && Object.getPrototypeOf(showcase);
  if (
    showcase &&
    (showcasePrototype === Object.prototype || showcasePrototype === null) &&
    Array.isArray(showcase.presets) &&
    !(Array.isArray(showcase.cameraPresetIds) && showcase.cameraPresetIds.length)
  ) {
    const ids = showcase.presets
      .map((preset) => asString(typeof preset === "string" ? preset : asRecord(preset)?.id)?.trim())
      .filter((id): id is string => Boolean(id));
    input.htmlShowcaseSpec = { ...showcase, cameraPresetIds: [...new Set(ids)].slice(0, 16) };
  }

  if (Array.isArray(raw.materials) && raw.materials.some(asRecord)) {
    const materialSpecs = new Map<unknown, Record<string, unknown>>();
    const compatibilityMaterials = raw.materials.map((entry: unknown) => {
      const material = asRecord(entry);
      if (!material) return entry;
      materialSpecs.set(material.id, {
        ...material,
        targets: material.targets ?? material.targetMeshes,
      });
      return material.name ?? material.id;
    });
    if (raw.materialSpecs === undefined || Array.isArray(raw.materialSpecs)) {
      const explicit = raw.materialSpecs ?? [];
      for (const entry of explicit) {
        const material = asRecord(entry);
        materialSpecs.set(material?.id, { ...materialSpecs.get(material?.id), ...material });
      }
      input.materialSpecs = [...materialSpecs.values()];
    }
    // The compatibility list has a lower capacity than the structured material list.
    input.materials = [...new Set(compatibilityMaterials)].slice(0, 24);
  }

  const lighting = asRecord(raw.lightingAndAtmosphere ?? rawRefined.lightingAndAtmosphere);
  if (raw.colorScript === undefined && lighting?.motivatedLights !== undefined) {
    const lights = asString(lighting.motivatedLights) ?? JSON.stringify(lighting.motivatedLights);
    input.lightingMood ??= lighting.mood ?? lighting.intent ?? "Motivated practical lighting";
    input.lookdevLighting ??= [lighting.lookdevLighting, lights].filter(Boolean).join("\n");
  }

  const unmappedKeys = [...new Set([...Object.keys(rawRefined), ...Object.keys(raw)])].filter(
    (key) =>
      !Object.hasOwn(ModelingPromptSpecSchema.shape, key) && !REFINEMENT_METADATA_KEYS.has(key),
  );
  const bible = rawRefined.bible ?? raw.bible;
  return {
    spec: ModelingPromptSpecSchema.parse(input),
    ...(bible !== undefined ? { bible: ProjectBibleSchema.parse(bible) } : {}),
    unmappedKeys,
  };
}

export function formatBlenderExecutionGuidance(
  loaded: LoadedModelingCompiledSpec | undefined,
  options?: { moduleId?: string },
): string {
  if (!loaded) return "";
  const { spec } = loaded;
  const tokens = loaded.executionTokens?.forBlender;
  const lines: string[] = [];
  if (spec) {
    if (spec.subjectTruth) lines.push(`- Subject truth: ${spec.subjectTruth}`);
    if (spec.purposeMode) lines.push(`- Purpose mode: \`${spec.purposeMode}\``);
    if (spec.targetDelivery) lines.push(`- Target delivery: \`${spec.targetDelivery}\``);
    if (spec.dimensionsMm) lines.push(`- Dimensions (mm): ${spec.dimensionsMm.join(" x ")}`);
    if (spec.units) lines.push(`- Units: \`${spec.units}\``);
    if (spec.upAxis) lines.push(`- Up axis: \`${spec.upAxis}-up\``);
    if (spec.polycountBudget !== undefined) {
      lines.push(`- Polycount budget: ${spec.polycountBudget} triangles`);
    }
    if (spec.uvPolicy) lines.push(`- UV policy: ${spec.uvPolicy}`);
    if (spec.assetRoute) lines.push(`- Asset route: ${spec.assetRoute}`);
    const structuredSections = [
      ["Views", spec.views],
      ["Color script", spec.colorScript],
      ["Spatial layers", spec.spatialLayers],
      ["Scene budget", spec.sceneBudget],
      ["Catalog bindings", spec.catalogBindings],
      ["Material specs", spec.materialSpecs],
      ["Geometry spec", spec.geometrySpec],
      ["Optical and physics pillars", spec.opticalAndPhysicsPillars],
      ["HTML showcase spec", spec.htmlShowcaseSpec],
      ["Anti-drift negatives", spec.antiDriftNegatives],
    ] as const;
    for (const [label, value] of structuredSections) {
      if (value !== undefined) lines.push(`- ${label}: ${JSON.stringify(value)}`);
    }
    if (spec.lightingMood) lines.push(`- Lighting mood: ${spec.lightingMood}`);
    if (spec.lookdevLighting) lines.push(`- Lookdev lighting: ${spec.lookdevLighting}`);
    if (spec.animationPlan) {
      lines.push(`- Animation plan: ${JSON.stringify(spec.animationPlan)}`);
    }
    if (spec.clayVsRenderSpec) {
      lines.push(`- Clay vs. render spec: ${JSON.stringify(spec.clayVsRenderSpec)}`);
    }
    if (spec.bakePolicy) lines.push(`- Bake policy: ${JSON.stringify(spec.bakePolicy)}`);
  }
  if (loaded.bible?.palette?.length)
    lines.push(`- Project bible palette: ${JSON.stringify(loaded.bible.palette)}`);
  if (tokens) {
    if (tokens.paletteTokens?.length)
      lines.push(`- Blender palette tokens: ${JSON.stringify(tokens.paletteTokens)}`);
    if (tokens.assetRoute) lines.push(`- Asset route guidance: ${tokens.assetRoute}`);
    if (tokens.animationPlan) lines.push(`- Animation guidance: ${tokens.animationPlan}`);
    if (tokens.clayVsRender) lines.push(`- Clay vs. render guidance: ${tokens.clayVsRender}`);
    if (tokens.bakePolicy) lines.push(`- Bake guidance: ${tokens.bakePolicy}`);
    if (tokens.colorManagement) lines.push(`- Color management: ${tokens.colorManagement}`);
    if (tokens.lightingSetup) lines.push(`- Lighting setup: ${tokens.lightingSetup}`);
    if (tokens.compositorLook) lines.push(`- Compositor look: ${tokens.compositorLook}`);
    if (tokens.bsdfGuidance?.length) {
      lines.push(`- BSDF / PBR guidance: ${tokens.bsdfGuidance.join("; ")}`);
    }
    for (const section of tokens.guidanceSections ?? []) {
      lines.push(`- Blender guidance section: ${JSON.stringify(section)}`);
    }
  }
  const sections: string[] = [];
  const assignedModule = options?.moduleId
    ? spec?.assemblyContract?.modules?.find((module) => module.moduleId === options.moduleId)
    : undefined;
  if (assignedModule) {
    sections.push(
      ["## Assigned Module Scope", "```json", JSON.stringify(assignedModule, null, 2), "```"].join(
        "\n",
      ),
    );
  }
  if (lines.length > 0) {
    sections.push(
      [
        "## Compiled Spec Execution Tokens (from `compiled-spec.json`)",
        ...lines,
        ...(loaded.negativePrompt ? [`- Avoid: ${loaded.negativePrompt}`] : []),
      ].join("\n"),
    );
  }
  if (spec?.assemblyContract) {
    const contract = spec.assemblyContract;
    sections.push(
      [
        formatAssemblyContractGuidance(contract),
        "### Full assembly contract",
        "```json",
        JSON.stringify(contract, null, 2),
        "```",
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

export function extractVisualReviewerChecks(
  loaded: LoadedModelingCompiledSpec | undefined,
  extraChecks: readonly string[] = [],
): string[] {
  return extractVisualReviewerChecksDetailed(loaded, extraChecks).checks;
}

export function extractVisualReviewerChecksDetailed(
  loaded: LoadedModelingCompiledSpec | undefined,
  extraChecks: readonly string[] = [],
): NormalizedVisualReviewerChecksResult {
  return normalizeVisualReviewerChecksDetailed([
    ...extraChecks,
    ...(loaded?.executionTokens?.forVisualReviewer ?? []),
    ...(loaded?.executionTokens?.forVisualReviewerChecks?.map((check) => check.requirement) ?? []),
  ]);
}
