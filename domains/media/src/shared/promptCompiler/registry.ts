import { compileStaticVisualBlueprint } from "../../image/staticVisual.js";
import { compileCinematicMotionBlueprint } from "../../video-diffusion/cinematicMotion.js";
import type { CompiledPromptResult } from "../contracts/promptBlueprint.js";
import {
  CompiledPromptResultSchema,
  type PromptBlueprintInput,
  PromptBlueprintInputSchema,
} from "../contracts/promptBlueprint.js";
import { runSharedPromptLint } from "./linter.js";
import type {
  CinematicMotionCompilerFn,
  PromptCompilerContext,
  StaticVisualCompilerFn,
} from "./types.js";

let registeredStaticCompiler: StaticVisualCompilerFn = compileStaticVisualBlueprint;
let registeredCinematicCompiler: CinematicMotionCompilerFn = compileCinematicMotionBlueprint;

/**
 * Allows domain entrypoints or tests to inject custom Track A / Track B sub-compilers
 * without coupling callers to concrete `image/` or `video-diffusion/` modules.
 */
export function registerPromptSubCompilers(compilers: {
  staticVisual?: StaticVisualCompilerFn;
  cinematicMotion?: CinematicMotionCompilerFn;
}): void {
  if (compilers.staticVisual) registeredStaticCompiler = compilers.staticVisual;
  if (compilers.cinematicMotion) registeredCinematicCompiler = compilers.cinematicMotion;
}

export function resetPromptSubCompilers(): void {
  registeredStaticCompiler = compileStaticVisualBlueprint;
  registeredCinematicCompiler = compileCinematicMotionBlueprint;
}

function dedupeIssues(issues: CompiledPromptResult["lintIssues"]) {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = [issue.code, issue.severity, issue.field, issue.message, issue.suggestedFix].join(
      "\0",
    );
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function compilePromptBlueprint(
  input: PromptBlueprintInput,
  ctx: PromptCompilerContext,
): CompiledPromptResult {
  const parsed = PromptBlueprintInputSchema.parse(input);
  const compiled =
    parsed.track === "static_visual"
      ? registeredStaticCompiler(parsed, ctx)
      : registeredCinematicCompiler(parsed, ctx);
  const sharedIssues = runSharedPromptLint(parsed, {
    prompt: compiled.prompt,
    negativePrompt: compiled.negativePrompt,
    referenceImages: parsed.referenceImages ?? [],
  });
  return CompiledPromptResultSchema.parse({
    track: parsed.track,
    targetModelMode: parsed.targetModelMode,
    prompt: compiled.prompt,
    negativePrompt: compiled.negativePrompt,
    referenceImages: parsed.referenceImages ?? [],
    lintIssues: dedupeIssues([...compiled.lintIssues, ...sharedIssues]),
    metadata: compiled.metadata,
  });
}
