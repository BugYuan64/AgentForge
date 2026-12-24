import fs from "node:fs";
import path from "node:path";
import type {
  ExecutionTokens,
  ModelingPromptSpec,
  ProjectBible,
} from "../../../../platform/contracts/index.js";
import { ModelingPromptSpecSchema } from "../../../../platform/contracts/index.js";

export interface LoadedModelingCompiledSpec {
  path: string;
  compiledAt?: string;
  specId?: string;
  spec?: ModelingPromptSpec;
  bible?: ProjectBible;
  positivePrompt?: string;
  negativePrompt?: string;
  executionTokens?: ExecutionTokens;
}

export function loadCompiledModelingSpec(
  projectDirOrSpecPath: string | undefined,
): LoadedModelingCompiledSpec | undefined {
  if (!projectDirOrSpecPath?.trim()) return undefined;
  const resolved = path.resolve(projectDirOrSpecPath);
  const candidate =
    fs.statSync(resolved, { throwIfNoEntry: false })?.isFile() &&
    path.basename(resolved).endsWith(".json")
      ? resolved
      : path.join(resolved, "prompts", "compiled-spec.json");
  if (!fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(candidate, "utf8").replace(/^\uFEFF/, "")) as Record<
      string,
      unknown
    >;
    const parsedSpec = raw.spec ? ModelingPromptSpecSchema.safeParse(raw.spec) : undefined;
    return {
      path: candidate,
      compiledAt: typeof raw.compiledAt === "string" ? raw.compiledAt : undefined,
      specId: typeof raw.specId === "string" ? raw.specId : undefined,
      spec: parsedSpec?.success ? parsedSpec.data : undefined,
      bible: raw.bible as ProjectBible | undefined,
      positivePrompt: typeof raw.positivePrompt === "string" ? raw.positivePrompt : undefined,
      negativePrompt: typeof raw.negativePrompt === "string" ? raw.negativePrompt : undefined,
      executionTokens: raw.executionTokens as ExecutionTokens | undefined,
    };
  } catch {
    return undefined;
  }
}

export function formatBlenderExecutionGuidance(
  loaded: LoadedModelingCompiledSpec | undefined,
): string {
  if (!loaded) return "";
  const tokens = loaded.executionTokens?.forBlender;
  const lines: string[] = [];
  if (loaded.spec) {
    if (loaded.spec.purposeMode) lines.push(`- Purpose mode: \`${loaded.spec.purposeMode}\``);
    if (loaded.spec.targetDelivery)
      lines.push(`- Target delivery: \`${loaded.spec.targetDelivery}\``);
    if (loaded.spec.dimensionsMm)
      lines.push(`- Dimensions (mm): ${loaded.spec.dimensionsMm.join(" x ")}`);
    if (loaded.spec.units) lines.push(`- Units: \`${loaded.spec.units}\``);
    if (loaded.spec.upAxis) lines.push(`- Up axis: \`${loaded.spec.upAxis}-up\``);
    if (loaded.spec.polycountBudget !== undefined) {
      lines.push(`- Polycount budget: ${loaded.spec.polycountBudget} triangles`);
    }
    if (loaded.spec.uvPolicy) lines.push(`- UV policy: ${loaded.spec.uvPolicy}`);
  }
  if (tokens) {
    if (tokens.colorManagement) lines.push(`- Color management: ${tokens.colorManagement}`);
    if (tokens.lightingSetup) lines.push(`- Lighting setup: ${tokens.lightingSetup}`);
    if (tokens.compositorLook) lines.push(`- Compositor look: ${tokens.compositorLook}`);
    if (tokens.bsdfGuidance?.length) {
      lines.push(`- BSDF / PBR guidance: ${tokens.bsdfGuidance.join("; ")}`);
    }
  }
  if (lines.length === 0) return "";
  return [
    "## Compiled Spec Execution Tokens (from `compiled-spec.json`)",
    ...lines,
    ...(loaded.negativePrompt ? [`- Avoid: ${loaded.negativePrompt}`] : []),
  ].join("\n");
}

export function extractVisualReviewerChecks(
  loaded: LoadedModelingCompiledSpec | undefined,
  extraChecks: readonly string[] = [],
): string[] {
  const checks = [...(loaded?.executionTokens?.forVisualReviewer ?? []), ...extraChecks];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of checks) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}
