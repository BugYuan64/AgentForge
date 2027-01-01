import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type GamePromptSpec,
  GamePromptSpecSchema,
  type ProjectBible,
  ProjectBibleSchema,
} from "../../../../platform/contracts/prompt.js";
import { sha256CanonicalJson } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { withFileUpdateLock } from "../../../../platform/roles/shared/singleInstanceLock.js";

const JsonObjectSchema = z.record(z.string(), z.unknown());

const SPEC_ALIASES = {
  coreLoop: "core_loop",
  playerControls: "controls",
  winConditions: "win_conditions",
  audioCues: "audio_cues",
  gameFeel: "game_feel",
  verificationCriteria: "verification_criteria",
  cameraViewportSpec: "camera_viewport_spec",
  figureGroundReadability: "figure_ground_readability",
  artDirection: "art_direction",
  numericEconomy: "numeric_economy",
  targetEngineId: "target_engine_id",
  targetPlatforms: "target_platforms",
  bundleBudgetKb: "bundle_budget_kb",
  forbiddenLiteralCopy: "forbidden_literal_copy",
  symbolicMotifs: "symbolic_motifs",
  gameplayFeelContract: "gameplay_feel_contract",
  assetRequirements: "asset_requirements",
  antiDriftNegatives: "anti_drift_negatives",
  architectureContract: "architecture_contract",
  captureStates: "capture_states",
} as const;

export function normalizeGamePromptSpecFields(raw: unknown): Record<string, unknown> {
  const fields = JsonObjectSchema.parse(raw);
  for (const [field, alias] of Object.entries(SPEC_ALIASES)) {
    if (fields[field] === undefined && fields[alias] !== undefined) fields[field] = fields[alias];
    delete fields[alias];
  }
  for (const field of [
    "playerControls",
    "winConditions",
    "audioCues",
    "gameFeel",
    "verificationCriteria",
  ]) {
    const value = fields[field];
    if (typeof value === "string") fields[field] = value.trim() ? [value.trim()] : [];
  }
  return fields;
}

export function adaptRefinedGameSpecToPromptInput(raw: Record<string, unknown>): {
  spec: GamePromptSpec;
  bible?: ProjectBible;
} {
  const fields = normalizeGamePromptSpecFields(raw.spec === undefined ? raw : raw.spec);
  const spec = GamePromptSpecSchema.parse({
    architectureContract: raw.architectureContract ?? raw.architecture_contract,
    captureStates: raw.captureStates ?? raw.capture_states,
    antiDriftNegatives: raw.antiDriftNegatives ?? raw.anti_drift_negatives,
    ...fields,
    domain: fields.domain ?? raw.domain ?? "game",
  });
  const bible = raw.bible === undefined ? undefined : ProjectBibleSchema.parse(raw.bible);
  return { spec, ...(bible === undefined ? {} : { bible }) };
}

function writeGamePromptFiles(input: {
  outRoot: string;
  kind: "refined" | "compiled";
  hash: string;
  payload: Record<string, unknown>;
  designManifest?: object;
}) {
  const { outRoot, kind, hash, payload, designManifest } = input;
  const currentPath = resolveContainedPlatformPath(outRoot, `${kind}-spec.json`);
  const revisionPath = resolveContainedPlatformPath(outRoot, `revisions/${kind}-spec-${hash}.json`);
  const lockPath = resolveContainedPlatformPath(outRoot, ".prompt-write-lock.sqlite");
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  return withFileUpdateLock(lockPath, () => {
    // Keep the first revision for this hash, including its provenance metadata.
    if (!fs.existsSync(revisionPath)) atomicWritePlatformFile(outRoot, revisionPath, content);
    const designManifestPath =
      designManifest === undefined
        ? undefined
        : resolveContainedPlatformPath(outRoot, "game-design-manifest.json");
    if (designManifestPath) {
      atomicWritePlatformFile(
        outRoot,
        designManifestPath,
        `${JSON.stringify(designManifest, null, 2)}\n`,
      );
    }
    atomicWritePlatformFile(outRoot, currentPath, content);
    return { currentPath, revisionPath, designManifestPath };
  });
}

export function persistRefinedGameSpec(
  projectRoot: string,
  payload: Record<string, unknown>,
  metadata: {
    projectId: string;
    directorRunId?: string;
    bundleId?: string;
    selectedProposalId?: string;
  },
): { refinedSpecPath: string; revisionPath: string; refinedSpecHash: string } {
  const { _meta, ...raw } = payload;
  const refinedSpecHash = sha256CanonicalJson(raw);
  const { currentPath, revisionPath } = writeGamePromptFiles({
    outRoot: resolveContainedPlatformPath(projectRoot, "prompts"),
    kind: "refined",
    hash: refinedSpecHash,
    payload: { ...raw, _meta: { ...metadata, refinedSpecHash, savedAt: new Date().toISOString() } },
  });
  return { refinedSpecPath: currentPath, revisionPath, refinedSpecHash };
}

export function persistCompiledGameSpec(
  outRoot: string,
  payload: { spec: GamePromptSpec } & Record<string, unknown>,
  designManifest: object,
) {
  const compiledSpecHash = sha256CanonicalJson(payload.spec);
  const { currentPath, revisionPath, designManifestPath } = writeGamePromptFiles({
    outRoot,
    kind: "compiled",
    hash: compiledSpecHash,
    payload: { ...payload, compiledSpecHash },
    designManifest,
  });
  return {
    persistedSpecPath: currentPath,
    compiledSpecRevisionPath: revisionPath,
    compiledSpecHash,
    designManifestPath,
  };
}

interface LoadedCompiledGameSpec {
  status: "ok" | "missing_spec" | "invalid_schema" | "hash_mismatch" | "parse_error";
  path?: string;
  spec?: GamePromptSpec;
  compiledSpecHash?: string;
  executionTokens?: z.infer<typeof GameExecutionTokensSchema>;
  error?: string;
}

const GameExecutionTokensSchema = z.object({
  forGodot: JsonObjectSchema.optional(),
  forWebGame: JsonObjectSchema.optional(),
});

const CompiledEnvelopeSchema = z.object({
  spec: z.unknown(),
  compiledSpecHash: z.string().optional(),
  executionTokens: GameExecutionTokensSchema.optional(),
});

export function loadCompiledGameSpec(projectRootOrPath: string): LoadedCompiledGameSpec {
  const resolved = path.resolve(projectRootOrPath);
  let candidate = resolved;
  try {
    const stat = fs.statSync(resolved, { throwIfNoEntry: false });
    if (stat?.isDirectory() || (!stat && path.extname(resolved).toLowerCase() !== ".json")) {
      candidate = path.join(resolved, "prompts", "compiled-spec.json");
    }
    const raw: unknown = JSON.parse(fs.readFileSync(candidate, "utf8").replace(/^\uFEFF/, ""));
    const envelope = CompiledEnvelopeSchema.safeParse(raw);
    if (!envelope.success) {
      return {
        status: "invalid_schema",
        path: candidate,
        error: formatGamePromptSchemaError(envelope.error),
      };
    }
    const { spec, compiledSpecHash, executionTokens } = envelope.data;
    if (spec === undefined) return { status: "missing_spec", path: candidate };
    const parsed = GamePromptSpecSchema.safeParse(spec);
    if (!parsed.success) {
      return {
        status: "invalid_schema",
        path: candidate,
        error: formatGamePromptSchemaError(parsed.error),
      };
    }
    if (compiledSpecHash !== undefined && compiledSpecHash !== sha256CanonicalJson(spec)) {
      return {
        status: "hash_mismatch",
        path: candidate,
        compiledSpecHash,
        error: "compiledSpecHash does not match spec.",
      };
    }
    return { status: "ok", path: candidate, spec: parsed.data, compiledSpecHash, executionTokens };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { status: "missing_spec", path: candidate };
    return {
      status: "parse_error",
      path: candidate,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function formatGamePromptSchemaError(error: z.ZodError): string {
  return error.issues
    .map((issue) => [issue.path.join(".") || "(root)", issue.message].join(": "))
    .join("; ");
}

export function formatGameWorkerGuidance(
  compiled: Pick<LoadedCompiledGameSpec, "spec" | "executionTokens">,
  options?: { moduleId?: string },
): string {
  const sections: string[] = [];
  const {
    architectureContract,
    captureStates,
    targetPlatforms,
    bundleBudgetKb,
    forbiddenLiteralCopy,
    symbolicMotifs,
    gameplayFeelContract,
    assetRequirements,
  } = compiled.spec ?? {};
  if (architectureContract) {
    const { modules = [], ...shared } = architectureContract;
    const selected = options?.moduleId
      ? modules.filter((module) => module.moduleId === options.moduleId)
      : modules;
    const lines = guidanceEntries(shared);
    for (const { moduleId, ownedPaths, dependsOn, ...details } of selected) {
      lines.push(`- **${moduleId}**`);
      if (ownedPaths.length) lines.push(`  - Owned paths: ${ownedPaths.join(", ")}`);
      if (dependsOn.length) lines.push(`  - Depends on: ${dependsOn.join(", ")}`);
      lines.push(...guidanceEntries(details, "  "));
    }
    if (lines.length) sections.push(["## Game architecture", ...lines].join("\n"));
  }
  if (captureStates?.length) {
    const lines = captureStates.flatMap(({ label, ...details }) => [
      `- **${label}**`,
      ...guidanceEntries(details, "  "),
    ]);
    sections.push(["## Capture states", ...lines].join("\n"));
  }
  const production = guidanceEntries({
    targetPlatforms,
    bundleBudgetKb,
    forbiddenLiteralCopy,
    symbolicMotifs,
    gameplayFeelContract,
    assetRequirements,
  });
  if (production.length)
    sections.push(["## Game production requirements", ...production].join("\n"));
  for (const [key, title] of [
    ["forGodot", "Godot"],
    ["forWebGame", "Web/H5"],
  ] as const) {
    const lines = guidanceEntries(compiled.executionTokens?.[key] ?? {});
    if (lines.length) sections.push([`## ${title} execution guidance`, ...lines].join("\n"));
  }
  return sections.join("\n\n");
}

function guidanceEntries(fields: Record<string, unknown>, indent = ""): string[] {
  return Object.entries(fields).flatMap(([key, value]) => {
    if (
      value === undefined ||
      value === null ||
      value === "" ||
      (Array.isArray(value) && !value.length)
    )
      return [];
    const detail =
      typeof value === "string"
        ? value
        : Array.isArray(value) && value.every((entry) => typeof entry === "string")
          ? value.join("; ")
          : JSON.stringify(value);
    return [`${indent}- ${key}: ${detail}`];
  });
}
