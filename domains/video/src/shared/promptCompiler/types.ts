import type {
  CinematicMotionBlueprint,
  CompiledPromptResult,
  PromptLintIssue,
  StaticVisualBlueprint,
  StyleBible,
} from "../contracts/promptBlueprint.js";

export interface PromptCompilerContext {
  repoRoot: string;
  styleBible?: StyleBible;
  supportsNativeAudio?: boolean;
  methodologyPackDir?: string;
}

export interface SubCompilerOutput {
  prompt: string;
  negativePrompt: string;
  lintIssues: PromptLintIssue[];
  metadata: Record<string, unknown>;
}

export type StaticVisualCompilerFn = (
  blueprint: StaticVisualBlueprint,
  ctx: PromptCompilerContext,
) => SubCompilerOutput;

export type CinematicMotionCompilerFn = (
  blueprint: CinematicMotionBlueprint,
  ctx: PromptCompilerContext,
) => SubCompilerOutput;

export type CompilePromptBlueprintFn = (
  input: StaticVisualBlueprint | CinematicMotionBlueprint,
  ctx: PromptCompilerContext,
) => CompiledPromptResult;
