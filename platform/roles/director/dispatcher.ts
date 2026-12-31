import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type CreativeProposalBundle,
  CreativeProposalBundleSchema,
  type DirectorMode,
  DirectorModeSchema,
  ExecutionTokensSchema,
  type PlanDraft,
  PlanDraftSchema,
  type PlatformExecutorKind,
  type PlatformExpertDomain,
  PlatformExpertDomainSchema,
  ProjectBibleSchema,
  type PromptEntryMode,
  PromptSpecInputSchema,
  ProposalThemeIdSchema,
} from "../../contracts/index.js";
import {
  type DirectorRolePort,
  type DomainDirectorProfile,
  ROLE_NEEDS_INPUT_FILENAME,
  type RoleAttemptTraceEntry,
  type RoleBlockingQuestion,
  type RoleContextFileValue,
  type RoleNeedsInputPayload,
  type RoleTaskValidator,
  type RoleValidationOutcome,
  type RoleWorkspaceContext,
} from "../../contracts/roles.js";
import { platformShortId } from "../../core/hash.js";
import { resolveContainedPlatformPath } from "../../core/paths.js";
import {
  defaultRoleExecutorRegistry,
  extractJsonObject,
  type RoleExecutorRegistry,
  runRoleExecutor,
  type WorkerAuditSummary,
} from "../../executors/index.js";
import type { SkillStyleMode } from "../../skills/resolver.js";
import { assembleWorkerBundle } from "../shared/bundleAssembler.js";
import { executePlatformRoleTask, type RoleAttemptExecutionResult } from "../shared/roleKernel.js";
import {
  buildRoleStreamLogPath,
  emitRoleProgress,
  startRoleHeartbeat,
} from "../shared/roleProgress.js";
import {
  defaultExpertSlotLock,
  type SingleInstanceSlotLock,
} from "../shared/singleInstanceLock.js";
import {
  assertExpertSlotEnabled,
  buildRoleExecutionRoster,
  loadPlatformExpertSlotConfig,
  type RoleExecutionRoster,
} from "../shared/slotConfig.js";
import { type DirectorProfileRegistry, defaultDirectorProfileRegistry } from "./profileRegistry.js";

export const RefinedSpecOutputSchema = z.object({
  summary: z.string().min(1).max(600),
  bible: ProjectBibleSchema.optional(),
  spec: PromptSpecInputSchema.optional(),
  executionTokens: ExecutionTokensSchema.optional(),
  antiDriftNegatives: z.array(z.string().min(1).max(160)).max(32).optional(),
  notes: z.string().max(1200).optional(),
});
export type RefinedSpecOutput = z.infer<typeof RefinedSpecOutputSchema>;

export interface PlatformDirectorExecRequest {
  workerDir: string;
  outputFilePath: string;
  prompt: string;
  mode: DirectorMode;
  domain: PlatformExpertDomain;
  timeoutSec: number;
  model?: string;
  effort?: string;
  attachments: string[];
}

export interface PlatformDirectorExecResult {
  ok: boolean;
  output?: unknown;
  rawText?: string;
  error?: string;
  audit?: WorkerAuditSummary;
  durationMs?: number;
}

export interface PlatformDirectorExecutor {
  readonly id: string;
  readonly kind: PlatformExecutorKind;
  execute(req: PlatformDirectorExecRequest): Promise<PlatformDirectorExecResult>;
}

export interface DispatchPlatformDirectorOptions {
  repoRoot: string;
  dataRoot: string;
  projectId: string;
  projectDir?: string;
  domain: PlatformExpertDomain;
  mode: DirectorMode;
  roleInstance?: string;
  brief: string;
  entryMode?: PromptEntryMode;
  userStyleNotes?: string;
  contextFiles?: Record<string, RoleContextFileValue>;
  capabilitiesSnapshot?: unknown;
  skills?: string[];
  styleSkills?: string[];
  autoMatchStyles?: boolean;
  skillSearchRoots?: string[];
  attachments?: string[];
  configPath?: string;
  candidateId?: string;
  executorId?: string;
  fallbackExecutorId?: string | null;
  model?: string;
  effort?: string;
  timeoutSec?: number;
  idleTimeoutSec?: number;
  /** Total wall-clock budget across primary + fallback attempts in seconds (prevents silent multi-executor hangs). */
  failoverBudgetSec?: number;
  /** Maximum number of fallback executor hops after primary fails (default 1). */
  maxFallbackHops?: number;
  dryRun?: boolean;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
  prepareWorkspace?: (
    ctx: RoleWorkspaceContext<DispatchPlatformDirectorOptions>,
  ) => Promise<void> | void;
  maxRepairAttempts?: number;
  resolvedAnswers?: Record<string, string>;
  resumeFromWorkDir?: string;
  validator?: RoleTaskValidator<DispatchPlatformDirectorOptions, unknown>;
  executorOverride?: PlatformDirectorExecutor;
  executorRegistry?: RoleExecutorRegistry;
  profileRegistry?: DirectorProfileRegistry;
  slotLock?: SingleInstanceSlotLock;
}

export interface DispatchPlatformDirectorResult {
  mode: "dry_run" | "executed";
  status?: "completed" | "needs_input";
  role: "director";
  roleInstance?: string;
  directorMode: DirectorMode;
  domain: PlatformExpertDomain;
  projectId: string;
  selectedCandidateId?: string;
  selectedExecutorId: string;
  executorKind: PlatformExecutorKind;
  effectiveModel?: string;
  effectiveEffort?: string;
  modelFamily?: string;
  slotEnabled: boolean;
  availableExecutorIds: string[];
  maxConcurrency: 1;
  zeroMcp: true;
  isolatedWorkDir: string;
  stagedSkillPaths: string[];
  styleMode?: SkillStyleMode;
  matchedStyleSkillIds?: string[];
  availableStyleSkillIds?: string[];
  mcpConfigPath: string;
  outputTargetPath: string;
  outputFilePath?: string;
  streamLogPaths?: string[];
  attemptTrace?: RoleAttemptTraceEntry[];
  attempts?: number;
  audit?: WorkerAuditSummary;
  summary?: string;
  needsInput?: RoleNeedsInputPayload;
  blockingQuestions?: RoleBlockingQuestion[];
  resumeWorkDir?: string;
  roleExecutionRoster?: RoleExecutionRoster;
  proposals?: CreativeProposalBundle;
  refinedSpec?: RefinedSpecOutput;
  rawRefinedPayload?: Record<string, unknown>;
  planDraft?: PlanDraft;
  storyboardPayload?: Record<string, unknown>;
}

export type DomainIdeationRulesBuilder = (options: {
  domain: PlatformExpertDomain;
  mode: DirectorMode;
  entryMode?: PromptEntryMode;
}) => string;

const domainIdeationRulesBuilders = new Map<string, DomainIdeationRulesBuilder>();

/**
 * Allows domains to inject Phase-1 ideation discipline rules into Director briefs
 * without hardcoding domain-specific prompts inside `platform/`.
 */
export function registerDomainIdeationRules(
  domain: PlatformExpertDomain,
  builder: DomainIdeationRulesBuilder,
): void {
  domainIdeationRulesBuilders.set(domain, builder);
}

const FALLBACK_DIRECTOR_CHARTER = [
  "# Platform Role Charter: Director (Single-Instance, Zero-MCP)",
  "",
  "Read TASK_BRIEF.md, staged files under context/, and designated skills under skills/.",
  "Write ONLY the requested JSON artifact under output/. Do NOT edit project code or call MCP servers.",
  "Do NOT read MEMORY.md or external host skill directories.",
].join("\n");

const FALLBACK_IDEATION_RULES = [
  "## Creative Proposal Discipline",
  "- Produce 3 to 4 distinct proposals. Preserve the user's concrete constraints, copy, and style cues in userIntentAnchor and each option's preservedUserConstraints.",
  "- Include schemaVersion (1), domain, briefSummary, proposals, recommendedProposalId, and comparisonSummary. Reference an available proposal ID and keep openQuestions to at most 3.",
  "- Give each proposal a unique id, title, and distinct styleDirection and flowStructure. Include differentiators, toolingAndAssets, and tradeoffs.",
  "- When proposing a roleModelPlan, use the enabled adapters and last-used selections in the staged role roster.",
].join("\n");

function outputFileNameForMode(mode: DirectorMode): string {
  switch (mode) {
    case "ideation":
      return "proposals.json";
    case "refine":
      return "refined-spec.json";
    case "plan":
      return "plan-draft.json";
    case "storyboard":
      return "storyboard.json";
  }
}

function sanitizeSafeName(raw: string, fallback: string): string {
  const base = path.basename(raw).replace(/[^a-zA-Z0-9._-]/g, "_");
  return base && base !== "." && base !== ".." ? base : fallback;
}

function resolveLegacyContextSource(value: string): string | undefined {
  const sourcePath = path.resolve(value);
  try {
    return fs.statSync(sourcePath, { throwIfNoEntry: false })?.isFile() ? sourcePath : undefined;
  } catch {
    // Inline text can contain characters or lengths that the filesystem rejects in paths.
    return undefined;
  }
}

function parseJsonPayload(raw: unknown): Record<string, unknown> {
  const parsed: unknown = typeof raw === "string" ? extractJsonObject(raw) : raw;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Director output must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

const VALID_CREATIVE_DOMAINS = new Set(["video", "image", "modeling", "game"]);
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);
const VALID_AUTHORING_MODES = new Set([
  "preset_accelerated",
  "hybrid_ai_plus_code",
  "bespoke_custom_world",
]);
const HEX6_RE = /^#[0-9a-fA-F]{6}$/;
const HEX_EXTRACT_RE = /#[0-9a-fA-F]{6}/g;
const THEME_HEX_KEYS = new Set([
  "bg",
  "bgAlt",
  "surface",
  "surfaceMuted",
  "border",
  "text",
  "textMuted",
  "accent",
  "accentSoft",
  "accentText",
  "success",
  "warning",
]);
const THEME_TEXT_KEYS: Record<string, number> = {
  gridColor: 32,
  fontDisplay: 240,
  fontSans: 240,
  fontMono: 240,
};

function clipStr(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxLen) return trimmed;
  const lastCodeUnit = trimmed.charCodeAt(maxLen - 1);
  const end = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? maxLen - 1 : maxLen;
  return trimmed.slice(0, end).trim() || undefined;
}

function clipStrMin(value: unknown, minLen: number, maxLen: number): string | undefined {
  const s = clipStr(value, maxLen);
  return s && s.length >= minLen ? s : undefined;
}

function clipStrList(value: unknown, maxItems: number, maxItemLen: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .map((entry) => {
      if (typeof entry === "string") return clipStr(entry, maxItemLen);
      if (entry && typeof entry === "object") {
        const obj = entry as Record<string, unknown>;
        const joined = [obj.phase, obj.time, obj.title, obj.summary, obj.description, obj.text]
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .join(": ");
        return clipStr(joined || JSON.stringify(entry), maxItemLen);
      }
      return undefined;
    })
    .filter((item): item is string => Boolean(item))
    .slice(0, maxItems);
  return out.length > 0 ? out : undefined;
}

function normalizeRoleModelPlan(raw: unknown): unknown[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: unknown[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const rawRole = String(obj.role ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "");
    const role = /^[a-z][a-z0-9_]{1,63}$/.test(rawRole) ? rawRole : undefined;
    const executorId = clipStr(obj.executorId ?? obj.adapterId ?? obj.executor, 64);
    const currentModel = clipStr(obj.currentModel ?? obj.model, 160);
    if (!role || !executorId || !currentModel) continue;
    const rawEffort = clipStr(obj.effort, 16)?.toLowerCase();
    const effort = rawEffort && VALID_EFFORTS.has(rawEffort) ? rawEffort : undefined;
    const candidateId = clipStr(obj.candidateId, 96);
    const rationale = clipStr(obj.rationale ?? obj.reason, 240);
    const availableModels = clipStrList(obj.availableModels, 32, 160);
    items.push({
      role,
      ...(candidateId ? { candidateId } : {}),
      executorId,
      currentModel,
      ...(effort ? { effort } : {}),
      ...(availableModels ? { availableModels } : {}),
      ...(rationale ? { rationale } : {}),
    });
    if (items.length >= 8) break;
  }
  return items.length > 0 ? items : undefined;
}

function normalizeThemeOverrides(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (THEME_HEX_KEYS.has(k) && typeof v === "string") {
      const m = v.trim().match(HEX_EXTRACT_RE);
      if (m?.[0] && HEX6_RE.test(m[0])) out[k] = m[0];
    } else if (k in THEME_TEXT_KEYS) {
      const s = clipStr(v, THEME_TEXT_KEYS[k]!);
      if (s) out[k] = s;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeVisualWorld(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const medium = clipStrMin(obj.medium, 2, 160);
  const typographyVoice = clipStrMin(obj.typographyVoice, 2, 160);
  const recurringSymbols = clipStrList(obj.recurringSymbols, 12, 80);
  let semanticColorPairs: Record<string, string | [string, string]> | undefined;
  if (
    obj.semanticColorPairs &&
    typeof obj.semanticColorPairs === "object" &&
    !Array.isArray(obj.semanticColorPairs)
  ) {
    const pairs: Record<string, string | [string, string]> = {};
    for (const [rawKey, val] of Object.entries(obj.semanticColorPairs as Record<string, unknown>)) {
      const key = clipStr(rawKey, 40);
      if (!key) continue;
      if (typeof val === "string") {
        const hexes = val.match(HEX_EXTRACT_RE);
        if (hexes && hexes.length >= 2) pairs[key] = [hexes[0]!, hexes[1]!];
        else if (hexes?.[0]) pairs[key] = hexes[0];
      } else if (Array.isArray(val)) {
        const hexes = val
          .flatMap((item) => (typeof item === "string" ? (item.match(HEX_EXTRACT_RE) ?? []) : []))
          .filter((h) => HEX6_RE.test(h));
        if (hexes.length >= 2) pairs[key] = [hexes[0]!, hexes[1]!];
        else if (hexes.length === 1) pairs[key] = hexes[0]!;
      }
    }
    if (Object.keys(pairs).length > 0) semanticColorPairs = pairs;
  }
  const out = {
    ...(medium ? { medium } : {}),
    ...(semanticColorPairs ? { semanticColorPairs } : {}),
    ...(typographyVoice ? { typographyVoice } : {}),
    ...(recurringSymbols ? { recurringSymbols } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeLookAndCraft(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out = {
    ...(clipStrMin(obj.microSurface, 2, 400)
      ? { microSurface: clipStrMin(obj.microSurface, 2, 400) }
      : {}),
    ...(clipStrMin(obj.lightingArchitecture, 2, 400)
      ? { lightingArchitecture: clipStrMin(obj.lightingArchitecture, 2, 400) }
      : {}),
    ...(clipStrMin(obj.colorArc, 2, 400) ? { colorArc: clipStrMin(obj.colorArc, 2, 400) } : {}),
    ...(clipStrList(obj.antiDriftNegatives, 16, 160)
      ? { antiDriftNegatives: clipStrList(obj.antiDriftNegatives, 16, 160) }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseOptional<Output, Input>(
  schema: z.ZodType<Output, z.ZodTypeDef, Input>,
  value: unknown,
): Output | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function normalizeCreativeProposalBundle(
  rawObj: Record<string, unknown>,
  expertDomain: PlatformExpertDomain,
  profile?: DomainDirectorProfile,
): Record<string, unknown> {
  const unwrapped =
    rawObj.bundle && typeof rawObj.bundle === "object" && !Array.isArray(rawObj.bundle)
      ? (rawObj.bundle as Record<string, unknown>)
      : rawObj.proposalBundle &&
          typeof rawObj.proposalBundle === "object" &&
          !Array.isArray(rawObj.proposalBundle)
        ? (rawObj.proposalBundle as Record<string, unknown>)
        : rawObj.proposals &&
            !Array.isArray(rawObj.proposals) &&
            typeof rawObj.proposals === "object"
          ? (rawObj.proposals as Record<string, unknown>)
          : rawObj;

  const rawDomain = String(unwrapped.domain ?? "")
    .trim()
    .toLowerCase();
  const domain = VALID_CREATIVE_DOMAINS.has(rawDomain)
    ? rawDomain
    : expertDomain === "image"
      ? "image"
      : expertDomain === "modeling"
        ? "modeling"
        : expertDomain === "game"
          ? "game"
          : "video";

  const rawProposals = Array.isArray(unwrapped.proposals)
    ? unwrapped.proposals
    : Array.isArray(unwrapped.options)
      ? unwrapped.options
      : [];

  const proposals = rawProposals.map((item, idx) => {
    const opt = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const rawId = String(opt.id ?? `opt-${idx + 1}`)
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^[^a-zA-Z0-9]+/, "")
      .slice(0, 64);
    const id = rawId || `opt-${idx + 1}`;
    const rawTheme = clipStr(opt.recommendedTheme ?? opt.theme, 40)?.toLowerCase();
    const recommendedTheme = parseOptional(ProposalThemeIdSchema, rawTheme);
    const rawAuthMode = clipStr(opt.authoringMode, 40)?.toLowerCase();
    const authoringMode =
      rawAuthMode && VALID_AUTHORING_MODES.has(rawAuthMode) ? rawAuthMode : undefined;
    const rawEffort = clipStr(opt.estimatedEffort, 16)?.toLowerCase();
    const estimatedEffort =
      rawEffort === "low" || rawEffort === "medium" || rawEffort === "high" ? rawEffort : undefined;
    const visualWorld = normalizeVisualWorld(opt.visualWorld);
    const lookAndCraft = normalizeLookAndCraft(opt.lookAndCraft);
    const roleModelPlan = normalizeRoleModelPlan(opt.roleModelPlan);
    const themeOverrides = normalizeThemeOverrides(opt.themeOverrides);
    const preservedUserConstraints = clipStrList(opt.preservedUserConstraints, 24, 320);
    const creativeExpansions = clipStrList(opt.creativeExpansions, 16, 320);
    const thematicLens = clipStrMin(opt.thematicLens, 2, 240);

    const baseOption: Record<string, unknown> = {
      ...opt,
      id,
      title: clipStr(opt.title ?? opt.name, 120) ?? `Proposal ${idx + 1}`,
      ...(thematicLens ? { thematicLens } : { thematicLens: undefined }),
      ...(visualWorld ? { visualWorld } : { visualWorld: undefined }),
      ...(lookAndCraft ? { lookAndCraft } : { lookAndCraft: undefined }),
      ...(preservedUserConstraints
        ? { preservedUserConstraints }
        : { preservedUserConstraints: undefined }),
      ...(creativeExpansions ? { creativeExpansions } : { creativeExpansions: undefined }),
      ...(roleModelPlan ? { roleModelPlan } : { roleModelPlan: undefined }),
      ...(recommendedTheme ? { recommendedTheme } : { recommendedTheme: undefined }),
      ...(themeOverrides ? { themeOverrides } : { themeOverrides: undefined }),
      ...(authoringMode ? { authoringMode } : { authoringMode: undefined }),
      ...(estimatedEffort ? { estimatedEffort } : { estimatedEffort: undefined }),
      styleDirection: clipStr(opt.styleDirection ?? opt.visualDirection ?? opt.style, 1000) ?? "",
      flowStructure: clipStrList(opt.flowStructure ?? opt.structure ?? opt.acts, 16, 240) ?? [],
      differentiators: clipStrList(opt.differentiators ?? opt.highlights, 8, 240) ?? [],
      toolingAndAssets: clipStrList(opt.toolingAndAssets ?? opt.tooling ?? opt.assets, 12, 160) ??
        profile?.defaultToolingFallback?.() ?? ["platform-core"],
      tradeoffs:
        clipStr(Array.isArray(opt.tradeoffs) ? opt.tradeoffs.join("; ") : opt.tradeoffs, 500) ??
        "Balanced creative quality and production time.",
    };
    const normalizedOption = profile?.normalizeProposalOption
      ? profile.normalizeProposalOption(opt, baseOption)
      : baseOption;
    return {
      ...normalizedOption,
      id: typeof normalizedOption.id === "string" && normalizedOption.id ? normalizedOption.id : id,
    };
  });

  const proposalIds = new Set(proposals.map((p) => p.id.toLowerCase()));
  const rawRec = clipStr(unwrapped.recommendedProposalId ?? unwrapped.recommendedId, 64);
  const recommendedProposalId =
    rawRec && proposalIds.has(rawRec.toLowerCase()) ? rawRec : (proposals[0]?.id ?? rawRec ?? "");

  let userIntentAnchor: Record<string, unknown> | undefined;
  if (
    unwrapped.userIntentAnchor &&
    typeof unwrapped.userIntentAnchor === "object" &&
    !Array.isArray(unwrapped.userIntentAnchor)
  ) {
    const a = unwrapped.userIntentAnchor as Record<string, unknown>;
    const corePremise = clipStr(a.corePremise ?? a.premise ?? unwrapped.briefSummary, 1200);
    if (corePremise) {
      userIntentAnchor = {
        corePremise,
        preservedConstraints: clipStrList(a.preservedConstraints, 24, 320) ?? [],
        ...(clipStrList(a.mandatoryCopy, 16, 320)
          ? { mandatoryCopy: clipStrList(a.mandatoryCopy, 16, 320) }
          : {}),
        ...(clipStrList(a.explicitStyleCues, 16, 160)
          ? { explicitStyleCues: clipStrList(a.explicitStyleCues, 16, 160) }
          : {}),
        ...(clipStrList(a.explicitProhibitions, 16, 160)
          ? { explicitProhibitions: clipStrList(a.explicitProhibitions, 16, 160) }
          : {}),
        ...(typeof a.verbatimLength === "number" &&
        Number.isInteger(a.verbatimLength) &&
        a.verbatimLength >= 0
          ? { verbatimLength: a.verbatimLength }
          : {}),
      };
    }
  }

  const openQuestions = Array.isArray(unwrapped.openQuestions)
    ? unwrapped.openQuestions
        .slice(0, 3)
        .map((q, idx) => {
          if (typeof q === "string") {
            const text = clipStr(q, 240);
            return text
              ? {
                  id: `q-${idx + 1}`,
                  question: text,
                  whyItMatters: "Clarifies key creative preference before production.",
                }
              : undefined;
          }
          if (!q || typeof q !== "object") return undefined;
          const qo = q as Record<string, unknown>;
          const question = clipStr(qo.question ?? qo.text, 240);
          if (!question) return undefined;
          const opts = clipStrList(qo.options, 6, 120);
          return {
            id: clipStr(qo.id, 64) ?? `q-${idx + 1}`,
            question,
            whyItMatters:
              clipStr(qo.whyItMatters ?? qo.rationale, 240) ??
              "Determines key visual or pacing trade-offs.",
            ...(clipStr(qo.defaultChoice, 160)
              ? { defaultChoice: clipStr(qo.defaultChoice, 160) }
              : {}),
            ...(opts && opts.length >= 2 ? { options: opts } : {}),
          };
        })
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
    : [];

  const topRoleModelPlan = normalizeRoleModelPlan(unwrapped.roleModelPlan);

  return {
    ...unwrapped,
    schemaVersion: 1,
    domain,
    briefSummary:
      clipStr(unwrapped.briefSummary ?? unwrapped.summary, 1200) ??
      "Creative proposal bundle generated by Platform Director.",
    ...(userIntentAnchor ? { userIntentAnchor } : { userIntentAnchor: undefined }),
    ...(topRoleModelPlan ? { roleModelPlan: topRoleModelPlan } : { roleModelPlan: undefined }),
    proposals,
    recommendedProposalId,
    comparisonSummary:
      clipStr(unwrapped.comparisonSummary ?? unwrapped.comparison, 1200) ??
      "Comparison across distinct visual worlds, narrative flows, and craft trade-offs.",
    openQuestions,
  };
}

async function runViaUnifiedExecutor(options: {
  registry: RoleExecutorRegistry;
  executorId: string;
  kind: PlatformExecutorKind;
  binary?: string;
  extraArgs?: string[];
  passEnv?: string[];
  apiBaseUrl?: string;
  apiKeyEnv?: string;
  workerDir: string;
  prompt: string;
  timeoutSec: number;
  idleTimeoutSec?: number;
  streamLogPath?: string;
  model?: string;
  effort?: string;
  attachments: string[];
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  onActivity?: () => void;
}): Promise<
  RoleAttemptExecutionResult & {
    timedOut?: boolean;
    idleTimedOut?: boolean;
    streamLogPath?: string;
    errorCode?: string;
  }
> {
  const run = await runRoleExecutor({
    registry: options.registry,
    request: {
      executorId: options.executorId,
      def: {
        id: options.executorId,
        kind: options.kind,
        binary: options.binary,
        model: options.model,
        effort: options.effort,
        extraArgs: options.extraArgs,
        passEnv: options.passEnv,
        apiBaseUrl: options.apiBaseUrl,
        apiKeyEnv: options.apiKeyEnv,
      },
      workDir: options.workerDir,
      prompt: options.prompt,
      sandbox: "workspace-write",
      model: options.model,
      effort: options.effort,
      attachments: options.attachments,
      allowedTools: ["Read", "Write"],
      disallowedTools: ["Bash", "Glob", "Grep", "WebFetch", "WebSearch", "NotebookEdit"],
      allowedMcps: [],
    },
    timeoutSec: options.timeoutSec,
    idleTimeoutSec: options.idleTimeoutSec,
    streamLogPath: options.streamLogPath,
    signal: options.signal,
    onSpawn: options.onSpawn,
    onActivity: options.onActivity,
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
  });
  return {
    ok: run.ok,
    parsedJson: run.parsed.json,
    rawText: run.parsed.text ?? run.stdout,
    error: run.error,
    audit: run.audit,
    durationMs: run.durationMs,
    timedOut: run.timedOut,
    idleTimedOut: run.idleTimedOut,
    streamLogPath: run.streamLogPath,
    ...(run.errorCode ? { errorCode: run.errorCode } : {}),
  };
}

export async function dispatchPlatformDirector(
  options: DispatchPlatformDirectorOptions,
): Promise<DispatchPlatformDirectorResult> {
  const mode = DirectorModeSchema.parse(options.mode);
  const domain = PlatformExpertDomainSchema.parse(options.domain);
  const profile = (options.profileRegistry ?? defaultDirectorProfileRegistry).get(domain);
  const lock = options.slotLock ?? defaultExpertSlotLock;
  const release = lock.acquire(options.projectId, "director", {
    domain,
    dataRoot: options.dataRoot,
    ...(options.projectDir ? { projectDir: options.projectDir } : {}),
  });

  try {
    const roleInstance =
      options.roleInstance ??
      profile?.resolveRoleInstance?.({ domain, mode, brief: options.brief });
    const roleTarget = roleInstance ? (`director:${roleInstance}` as const) : ("director" as const);
    const registry = options.executorRegistry ?? defaultRoleExecutorRegistry;
    const slot = loadPlatformExpertSlotConfig({
      repoRoot: options.repoRoot,
      role: "director",
      configPath: options.configPath,
      candidateIdOverride: options.candidateId,
      executorOverride: options.executorId,
      fallbackOverride: options.fallbackExecutorId,
      skillsOverride: options.skills,
      timeoutSecOverride: options.timeoutSec,
      registry,
    });
    if (!slot.enabled || !options.executorOverride) {
      assertExpertSlotEnabled(slot, options.executorId);
    }

    let selectedCandidateId = options.candidateId ?? slot.primaryCandidateId;
    let selectedExecutorId = options.executorOverride?.id ?? slot.primary;
    let executorKind: PlatformExecutorKind = options.executorOverride?.kind ?? slot.primaryKind;
    const effectiveModel = options.model ?? slot.effectiveModel;
    const effectiveEffort = options.effort ?? slot.effectiveEffort;
    let resolvedEffectiveModel = effectiveModel;
    let resolvedEffectiveEffort = effectiveEffort;
    let resolvedModelFamily = slot.modelFamily;
    const runId = platformShortId("director");
    const workerDir = resolveContainedPlatformPath(
      options.dataRoot,
      `expert-runs/director/${runId}`,
    );
    const contextFiles: Record<string, RoleContextFileValue> = Object.create(null);
    if (options.capabilitiesSnapshot !== undefined) {
      contextFiles["capabilities.snapshot.json"] = {
        kind: "inline",
        content: `${JSON.stringify(options.capabilitiesSnapshot, null, 2)}\n`,
      };
    }
    for (const [alias, value] of Object.entries(options.contextFiles ?? {})) {
      if (typeof value !== "string") {
        contextFiles[alias] = value;
        continue;
      }
      const sourcePath = resolveLegacyContextSource(value);
      if (sourcePath) {
        contextFiles[sanitizeSafeName(alias, path.basename(sourcePath))] = {
          kind: "copy",
          sourcePath,
        };
      } else {
        contextFiles[alias] = { kind: "inline", content: value };
      }
    }

    let roleExecutionRoster: RoleExecutionRoster | undefined;
    if (mode === "ideation") {
      try {
        roleExecutionRoster = buildRoleExecutionRoster({
          repoRoot: options.repoRoot,
          configPath: options.configPath,
          registry,
        });
        contextFiles["role-roster.json"] = {
          kind: "inline",
          content: `${JSON.stringify(roleExecutionRoster, null, 2)}\n`,
        };
      } catch {
        // Optional roster context if config path is custom or absent.
      }
    }
    const targetFileName = outputFileNameForMode(mode);
    const modeRules =
      profile?.buildModeRules?.({
        domain,
        mode,
        roleInstance,
        entryMode: options.entryMode,
        brief: options.brief,
      }) ??
      (mode === "ideation"
        ? (domainIdeationRulesBuilders.get(domain)?.({
            domain,
            mode,
            entryMode: options.entryMode,
          }) ?? FALLBACK_IDEATION_RULES)
        : undefined);
    const workflowSkills = profile?.defaultWorkflowSkills?.(mode, roleInstance) ?? [];
    const bundle = assembleWorkerBundle({
      repoRoot: options.repoRoot,
      workerDir,
      agentsMdSourcePath: path.join(options.repoRoot, "host", "roles", "director.AGENTS.md"),
      agentsMd: FALLBACK_DIRECTOR_CHARTER,
      role: roleTarget,
      taskMode: mode,
      domain,
      taskBrief: options.brief,
      userStyleNotes: options.userStyleNotes,
      contextFiles,
      attachments: options.attachments?.map((attachmentPath, idx) => ({
        path: attachmentPath,
        prefix: String(idx + 1).padStart(2, "0"),
      })),
      prepareVisionAttachments: true,
      defaultVisionMaxEdge: 1400,
      defaultVisionQuality: 85,
      defaultVisionMaxBytesWithoutReencode: 400 * 1024,
      designatedSkills: options.skills,
      requiredSkills: [...new Set(["role-director-core", ...workflowSkills])],
      defaultSkills: workflowSkills.length ? [...slot.skills, ...workflowSkills] : slot.skills,
      styleSkills: options.styleSkills,
      autoMatchStyles: options.autoMatchStyles ?? options.styleSkills === undefined,
      skillSearchRoots: options.skillSearchRoots ??
        profile?.defaultSkillSearchRoots?.() ?? ["host/skills"],
      configPath: options.configPath,
      autoDiscoverByMetadata: true,
      resumeFromWorkDir: options.resumeFromWorkDir,
      resolvedAnswers: options.resolvedAnswers,
      buildTaskBrief({
        contextDir,
        stagedContextPaths,
        stagedAttachmentPaths,
        skillSection,
        styleMode,
        matchedStyleSkillIds,
        availableStyleSkillIds,
      }) {
        const entryContextFileName = "entry-context.json";
        const entryContext = {
          projectId: options.projectId,
          domain,
          mode,
          ...(roleInstance !== undefined ? { roleInstance } : {}),
          entryMode: options.entryMode ?? "auto",
          ...(options.userStyleNotes ? { userStyleNotes: options.userStyleNotes } : {}),
          styleMode,
          defaultStyleNeutral: styleMode === "neutral_prompt_driven",
          matchedStyleSkillIds,
          availableStyleSkillIds,
        };
        fs.writeFileSync(
          resolveContainedPlatformPath(contextDir, entryContextFileName),
          `${JSON.stringify(entryContext, null, 2)}\n`,
          "utf8",
        );

        const stagedContextNotes = [
          "- `context/entry-context.json` (domain, mode, entryMode, userStyleNotes)",
        ];
        for (const contextPath of stagedContextPaths) {
          const name = path.relative(contextDir, contextPath).replaceAll("\\", "/");
          if (name === entryContextFileName) continue;
          if (name === "capabilities.snapshot.json" && options.capabilitiesSnapshot !== undefined) {
            stagedContextNotes.push(
              "- `context/capabilities.snapshot.json` (enabled platform capabilities)",
            );
          } else if (name === "role-roster.json" && roleExecutionRoster) {
            stagedContextNotes.push(
              "- `context/role-roster.json` (enabled built-in role adapters and last-used defaults; do NOT invent priority weights)",
            );
          } else {
            stagedContextNotes.push(`- \`context/${name}\` (read-only staged context)`);
          }
        }

        return [
          `# Platform Director Task (${domain} · mode=${mode})`,
          options.brief.trim(),
          modeRules,
          "## Staged Context (Read-Only)",
          ...stagedContextNotes,
          ...(stagedAttachmentPaths.length > 0
            ? [
                "## Staged Reference Attachments",
                ...stagedAttachmentPaths.map(
                  (attPath) =>
                    `- \`${path.relative(workerDir, attPath).replaceAll("\\", "/")}\` (inspect directly before planning)`,
                ),
              ]
            : []),
          "## Output Contract",
          `- Write valid JSON strictly to \`output/${targetFileName}\` (or, if file writes are disabled in your sandbox, return ONLY that raw JSON object in your final response).`,
          "- Zero-MCP mode: no MCP servers are attached; never edit project files directly.",
          `- Headless mode: never invoke interactive prompt tools or ask questions in plain prose; pick sensible defaults for non-blocking details. ONLY if a genuine blocking ambiguity prevents proceeding, write \`output/${ROLE_NEEDS_INPUT_FILENAME}\` with \`{"status":"needs_input","summary":"...","blockingQuestions":[{"id":"...","question":"...","options":["..."],"defaultOption":"..."}]}\` and stop.`,
          skillSection,
        ]
          .filter(Boolean)
          .join("\n\n");
      },
    });
    const outputTargetPath = resolveContainedPlatformPath(bundle.outputDir, targetFileName);
    await options.prepareWorkspace?.({
      task: options,
      workerDir: bundle.workerDir,
      outputDir: bundle.outputDir,
      contextDir: bundle.contextDir,
      attachmentsDir: bundle.attachmentsDir,
    });

    if (options.dryRun === true) {
      return {
        mode: "dry_run",
        role: "director",
        ...(roleInstance ? { roleInstance } : {}),
        directorMode: mode,
        domain,
        projectId: options.projectId,
        ...(selectedCandidateId ? { selectedCandidateId } : {}),
        selectedExecutorId,
        executorKind,
        ...(resolvedEffectiveModel ? { effectiveModel: resolvedEffectiveModel } : {}),
        ...(resolvedEffectiveEffort ? { effectiveEffort: resolvedEffectiveEffort } : {}),
        ...(resolvedModelFamily ? { modelFamily: resolvedModelFamily } : {}),
        slotEnabled: slot.enabled,
        availableExecutorIds: slot.availableExecutorIds,
        maxConcurrency: 1,
        zeroMcp: true,
        isolatedWorkDir: bundle.workerDir,
        stagedSkillPaths: bundle.stagedSkillPaths,
        styleMode: bundle.styleMode,
        matchedStyleSkillIds: bundle.matchedStyleSkillIds,
        availableStyleSkillIds: bundle.availableStyleSkillIds,
        mcpConfigPath: bundle.mcpConfigPath,
        outputTargetPath,
        ...(roleExecutionRoster ? { roleExecutionRoster } : {}),
      };
    }

    type AttemptTarget = { candidateId?: string; executorId: string; isPrimary: boolean };
    const attemptTargets: AttemptTarget[] = [];
    if (!options.executorOverride) {
      const seenAttempt = new Set<string>();
      const pushAttempt = (t: AttemptTarget) => {
        const key = `${t.candidateId ?? ""}|${t.executorId}`;
        if (seenAttempt.has(key)) return;
        seenAttempt.add(key);
        attemptTargets.push(t);
      };
      if (options.candidateId || options.executorId) {
        pushAttempt({
          candidateId: selectedCandidateId,
          executorId: selectedExecutorId,
          isPrimary: true,
        });
      } else {
        pushAttempt({
          candidateId: slot.primaryCandidateId,
          executorId: slot.primary,
          isPrimary: true,
        });
        if (slot.fallback && slot.fallback !== "deterministic-local") {
          pushAttempt({
            candidateId: slot.fallbackCandidateId,
            executorId: slot.fallback,
            isPrimary: false,
          });
        }
        for (const cand of slot.candidates) {
          if (!cand.effectiveEnabled || cand.executorId === "deterministic-local") continue;
          pushAttempt({
            candidateId: cand.candidateId,
            executorId: cand.executorId,
            isPrimary: false,
          });
        }
      }
      if (attemptTargets.length === 1 && executorKind === "deterministic_local") {
        throw new Error(
          `Director mode '${mode}' requires a configured LLM executor (codex-cli, claude-cli, agy-cli, builtin-api, or a registered plugin); 'deterministic-local' cannot author creative plans.`,
        );
      }
    }

    interface ParsedDirectorArtifact {
      summary: string;
      outputFilePath?: string;
      proposals?: CreativeProposalBundle;
      refinedSpec?: RefinedSpecOutput;
      rawRefinedPayload?: Record<string, unknown>;
      planDraft?: PlanDraft;
      storyboardPayload?: Record<string, unknown>;
    }

    let stickyTarget: AttemptTarget | undefined;
    const attemptTrace: RoleAttemptTraceEntry[] = [];
    const streamLogPaths: string[] = [];
    const maxFallbackHops = Math.max(0, Math.floor(options.maxFallbackHops ?? 1));
    const hasFallbackTarget = maxFallbackHops > 0 && attemptTargets.length > 1;
    const minFallbackReserveSec = hasFallbackTarget ? Math.min(180, slot.timeoutSec) : 0;
    const defaultFailoverBudgetSec = Math.min(
      Math.max(Math.round(slot.timeoutSec * 1.5), slot.timeoutSec + minFallbackReserveSec),
      7200,
    );
    const failoverBudgetMs =
      Math.max(slot.timeoutSec, options.failoverBudgetSec ?? defaultFailoverBudgetSec) * 1_000;
    const dispatchStartedMs = performance.now();
    let priorDraft: string | undefined;

    const kernelOutcome = await executePlatformRoleTask<
      DispatchPlatformDirectorOptions,
      ParsedDirectorArtifact
    >({
      task: options,
      workerDir: bundle.workerDir,
      outputDir: bundle.outputDir,
      basePrompt: bundle.fullBrief,
      initialAttachments: bundle.stagedAttachmentPaths,
      maxRepairAttempts:
        options.maxRepairAttempts ??
        (typeof profile?.defaultMaxRepairAttempts === "function"
          ? profile.defaultMaxRepairAttempts(mode)
          : profile?.defaultMaxRepairAttempts) ??
        1,
      signal: options.signal,
      async executeAttempt({
        attempt,
        prompt,
        attachments,
        signal,
      }): Promise<RoleAttemptExecutionResult> {
        priorDraft = undefined;
        if (attempt > 1) {
          const draftPath = resolveContainedPlatformPath(bundle.outputDir, targetFileName);
          if (fs.statSync(draftPath, { throwIfNoEntry: false })?.isFile()) {
            const backupPath = resolveContainedPlatformPath(
              bundle.outputDir,
              `${targetFileName}.attempt-${attempt - 1}.bak`,
            );
            fs.copyFileSync(draftPath, backupPath);
            priorDraft = fs.readFileSync(backupPath, "utf8");
            prompt += `\n\nRepair the existing draft in output/${targetFileName} in place.`;
          }
        }
        if (options.executorOverride) {
          const overridden = await options.executorOverride.execute({
            workerDir: bundle.workerDir,
            outputFilePath: outputTargetPath,
            prompt,
            mode,
            domain,
            timeoutSec: slot.timeoutSec,
            model: effectiveModel,
            effort: effectiveEffort,
            attachments,
          });
          attemptTrace.push({
            attempt,
            executorId: options.executorOverride.id,
            model: effectiveModel,
            effort: effectiveEffort,
            ok: overridden.ok,
            durationMs: overridden.durationMs ?? 0,
            error: overridden.error,
          });
          return {
            ok: overridden.ok,
            parsedJson: overridden.output,
            rawText: overridden.rawText,
            error: overridden.error,
            audit: overridden.audit,
            durationMs: overridden.durationMs,
          };
        }

        const orderedTargets = stickyTarget
          ? [stickyTarget, ...attemptTargets.filter((t) => t !== stickyTarget)]
          : attemptTargets;
        const targetsForAttempt = orderedTargets.slice(0, 1 + maxFallbackHops);
        let lastExec: RoleAttemptExecutionResult = {
          ok: false,
          error: "No runnable director executor available.",
        };
        const attemptErrors: string[] = [];
        for (let targetIndex = 0; targetIndex < targetsForAttempt.length; targetIndex++) {
          const target = targetsForAttempt[targetIndex]!;
          const remainingBudgetSec = Math.floor(
            (failoverBudgetMs - (performance.now() - dispatchStartedMs)) / 1_000,
          );
          if (targetIndex > 0 && remainingBudgetSec < 15) {
            attemptErrors.push(
              `skipped fallback '${target.executorId}' (failover budget exhausted: ${Math.round(failoverBudgetMs / 1000)}s)`,
            );
            break;
          }
          const candidateSlot = target.isPrimary
            ? slot
            : loadPlatformExpertSlotConfig({
                repoRoot: options.repoRoot,
                role: "director",
                configPath: options.configPath,
                candidateIdOverride: target.candidateId,
                executorOverride: target.executorId,
                registry,
              });
          if (
            !candidateSlot.primaryEnabled ||
            candidateSlot.primaryKind === "deterministic_local"
          ) {
            continue;
          }
          selectedCandidateId = candidateSlot.primaryCandidateId ?? target.candidateId;
          selectedExecutorId = target.executorId;
          executorKind = candidateSlot.primaryKind;
          const attemptModel = target.isPrimary
            ? (options.model ?? candidateSlot.effectiveModel)
            : candidateSlot.effectiveModel;
          const attemptEffort = target.isPrimary
            ? (options.effort ?? candidateSlot.effectiveEffort)
            : candidateSlot.effectiveEffort;
          resolvedEffectiveModel = attemptModel;
          resolvedEffectiveEffort = attemptEffort;
          resolvedModelFamily = candidateSlot.modelFamily;
          const attemptTimeoutSec =
            targetIndex === 0
              ? slot.timeoutSec
              : Math.max(15, Math.min(slot.timeoutSec, remainingBudgetSec));
          const streamLogPath = buildRoleStreamLogPath(
            bundle.workerDir,
            attempt,
            `${target.executorId}${targetIndex > 0 ? `-fb${targetIndex}` : ""}`,
          );
          streamLogPaths.push(streamLogPath);
          emitRoleProgress("director", targetIndex === 0 ? "start" : "fallback", {
            domain,
            mode,
            attempt,
            executor: target.executorId,
            model: attemptModel,
            effort: attemptEffort,
            timeoutSec: attemptTimeoutSec,
            log: streamLogPath,
          });
          const stopHeartbeat = startRoleHeartbeat("director", {
            domain,
            mode,
            attempt,
            executor: target.executorId,
            log: streamLogPath,
          });
          let execRes: Awaited<ReturnType<typeof runViaUnifiedExecutor>>;
          try {
            execRes = await runViaUnifiedExecutor({
              registry,
              executorId: target.executorId,
              kind: candidateSlot.primaryKind,
              binary: candidateSlot.primaryBinary,
              extraArgs: candidateSlot.primaryExtraArgs,
              passEnv: candidateSlot.primaryPassEnv,
              apiBaseUrl: candidateSlot.primaryApiBaseUrl,
              apiKeyEnv: candidateSlot.primaryApiKeyEnv,
              workerDir: bundle.workerDir,
              prompt,
              timeoutSec: attemptTimeoutSec,
              idleTimeoutSec: options.idleTimeoutSec ?? candidateSlot.idleTimeoutSec,
              streamLogPath,
              model: attemptModel,
              effort: attemptEffort,
              attachments,
              signal,
              onSpawn: options.onSpawn,
              onActivity: options.onActivity,
            });
          } catch (error) {
            signal?.throwIfAborted();
            const message = error instanceof Error ? error.message : String(error);
            execRes = {
              ok: false,
              error: message,
              errorCode: /circuit-open/i.test(message) ? "CIRCUIT_OPEN" : "EXECUTOR_ERROR",
            };
          } finally {
            stopHeartbeat();
          }
          lastExec = execRes;
          attemptTrace.push({
            attempt,
            executorId: target.executorId,
            candidateId: selectedCandidateId,
            model: attemptModel,
            effort: attemptEffort,
            ok: execRes.ok,
            durationMs: execRes.durationMs ?? 0,
            timedOut: execRes.timedOut,
            idleTimedOut: execRes.idleTimedOut,
            streamLogPath: execRes.streamLogPath ?? streamLogPath,
            error: execRes.error,
            ...(execRes.errorCode ? { errorCode: execRes.errorCode } : {}),
          });
          if (execRes.ok) {
            emitRoleProgress("director", "done", {
              domain,
              attempt,
              executor: target.executorId,
              durationMs: execRes.durationMs,
              log: streamLogPath,
            });
            stickyTarget = target;
            return execRes;
          }
          emitRoleProgress("director", "failed", {
            domain,
            attempt,
            executor: target.executorId,
            durationMs: execRes.durationMs,
            error: execRes.error,
            log: streamLogPath,
          });
          attemptErrors.push(
            `${target.candidateId ?? target.executorId}: ${execRes.error ?? "failed"} (log: ${streamLogPath})`,
          );
          if (signal?.aborted) break;
        }
        if (attemptErrors.length > 0) {
          return {
            ...lastExec,
            ok: false,
            error: `Director attempts failed (${attemptErrors.join(" | ")})`,
          };
        }
        return lastExec;
      },
      validator: {
        async validate({
          attempt,
          workerDir: currentWorkerDir,
          outputDir: currentOutputDir,
          rawText,
          parsedJson,
          stagedAttachments,
        }): Promise<RoleValidationOutcome<ParsedDirectorArtifact>> {
          let rawPayload: unknown;
          let outputFilePath: string | undefined;
          try {
            const draft = fs.statSync(outputTargetPath, { throwIfNoEntry: false })?.isFile()
              ? fs.readFileSync(outputTargetPath, "utf8")
              : undefined;
            if (
              draft !== undefined &&
              (draft !== priorDraft || (parsedJson === undefined && !rawText))
            ) {
              rawPayload = JSON.parse(draft);
              outputFilePath = outputTargetPath;
            } else if (parsedJson !== undefined) {
              rawPayload = parsedJson;
            } else if (rawText) {
              rawPayload = parseJsonPayload(rawText);
            } else {
              return {
                ok: false,
                blockingIssues: [
                  `Director did not write output/${targetFileName} or return JSON output`,
                ],
                repairPromptHint: `Write valid JSON strictly to output/${targetFileName}.`,
              };
            }
          } catch (error) {
            return {
              ok: false,
              blockingIssues: [error instanceof Error ? error.message : String(error)],
              repairPromptHint: `Ensure output/${targetFileName} contains valid JSON object syntax.`,
            };
          }

          let rawObj: Record<string, unknown>;
          try {
            rawObj = parseJsonPayload(rawPayload);
          } catch (error) {
            return {
              ok: false,
              blockingIssues: [error instanceof Error ? error.message : String(error)],
              repairPromptHint: `Return a JSON object written to output/${targetFileName}.`,
            };
          }

          const obj = profile?.normalizeOutput?.(mode, rawObj) ?? rawObj;
          const summary =
            typeof obj.summary === "string" && obj.summary.trim()
              ? obj.summary.trim()
              : `Director completed (${domain}/${mode})`;

          const formatZodIssues = (zodErr: z.ZodError) =>
            zodErr.issues
              .slice(0, 8)
              .map((iss) => `${iss.path.join(".") || "(root)"}: ${iss.message}`);

          let artifact: ParsedDirectorArtifact;
          let parsedDomainPayload: unknown;
          if (mode === "ideation") {
            const normalized = normalizeCreativeProposalBundle(obj, domain, profile);
            const parsed = CreativeProposalBundleSchema.safeParse(normalized);
            if (!parsed.success) {
              return {
                ok: false,
                blockingIssues: formatZodIssues(parsed.error),
                repairPromptHint: `Fix the schema issues in output/${targetFileName} and ensure 3-4 complete, distinct proposals are included.`,
              };
            }
            parsedDomainPayload = parsed.data;
            artifact = { summary, outputFilePath, proposals: parsed.data };
          } else if (mode === "refine") {
            const rawRefineObj =
              obj.refinedSpec &&
              typeof obj.refinedSpec === "object" &&
              !Array.isArray(obj.refinedSpec)
                ? (obj.refinedSpec as Record<string, unknown>)
                : obj;
            const parsed = RefinedSpecOutputSchema.safeParse(rawRefineObj);
            if (!parsed.success) {
              return {
                ok: false,
                blockingIssues: formatZodIssues(parsed.error),
                repairPromptHint: `Fix the schema issues in output/${targetFileName} (require summary and valid refined spec fields).`,
              };
            }
            parsedDomainPayload = parsed.data;
            artifact = {
              summary: parsed.data.summary,
              outputFilePath,
              refinedSpec: parsed.data,
              rawRefinedPayload: structuredClone(rawRefineObj),
            };
          } else if (mode === "plan") {
            const parsed = PlanDraftSchema.safeParse(obj.planDraft ?? obj);
            if (!parsed.success) {
              return {
                ok: false,
                blockingIssues: formatZodIssues(parsed.error),
                repairPromptHint: `Fix the PlanDraft schema issues in output/${targetFileName}.`,
              };
            }
            parsedDomainPayload = parsed.data;
            artifact = { summary, outputFilePath, planDraft: parsed.data };
          } else {
            let storyboardPayload: Record<string, unknown>;
            try {
              storyboardPayload = parseJsonPayload(obj.storyboard ?? obj);
            } catch (error) {
              return {
                ok: false,
                blockingIssues: [error instanceof Error ? error.message : String(error)],
                repairPromptHint: `Write a valid storyboard JSON object to output/${targetFileName}.`,
              };
            }
            parsedDomainPayload = storyboardPayload;
            artifact = { summary, outputFilePath, storyboardPayload };
          }

          if (profile?.validateOutput) {
            const domainCheck = await profile.validateOutput({
              mode,
              domain,
              roleInstance,
              rawObj: obj,
              parsedArtifact: parsedDomainPayload,
              workerDir: currentWorkerDir,
              outputDir: currentOutputDir,
            });
            if (!domainCheck.ok) {
              return {
                ok: false,
                blockingIssues: domainCheck.blockingIssues,
                warnings: domainCheck.warnings,
                repairPromptHint: domainCheck.repairPromptHint,
                repairAttachments: domainCheck.repairAttachments,
              };
            }
          }

          if (options.validator) {
            const callerCheck = await options.validator.validate({
              task: options,
              attempt,
              workerDir: currentWorkerDir,
              outputDir: currentOutputDir,
              rawText,
              parsedJson: parsedDomainPayload,
              stagedAttachments,
            });
            if (!callerCheck.ok) {
              return {
                ok: false,
                blockingIssues: callerCheck.blockingIssues,
                warnings: callerCheck.warnings,
                repairPromptHint: callerCheck.repairPromptHint,
                repairAttachments: callerCheck.repairAttachments,
              };
            }
          }

          return { ok: true, artifact, blockingIssues: [] };
        },
      },
    });

    if (kernelOutcome.status === "needs_input" && kernelOutcome.needsInput) {
      return {
        mode: "executed",
        status: "needs_input",
        role: "director",
        ...(roleInstance ? { roleInstance } : {}),
        directorMode: mode,
        domain,
        projectId: options.projectId,
        selectedExecutorId,
        executorKind,
        ...(selectedCandidateId ? { selectedCandidateId } : {}),
        ...(resolvedEffectiveModel ? { effectiveModel: resolvedEffectiveModel } : {}),
        ...(resolvedEffectiveEffort ? { effectiveEffort: resolvedEffectiveEffort } : {}),
        ...(resolvedModelFamily ? { modelFamily: resolvedModelFamily } : {}),
        slotEnabled: slot.enabled,
        availableExecutorIds: slot.availableExecutorIds,
        maxConcurrency: 1,
        zeroMcp: true,
        isolatedWorkDir: bundle.workerDir,
        resumeWorkDir: bundle.workerDir,
        stagedSkillPaths: bundle.stagedSkillPaths,
        styleMode: bundle.styleMode,
        matchedStyleSkillIds: bundle.matchedStyleSkillIds,
        availableStyleSkillIds: bundle.availableStyleSkillIds,
        mcpConfigPath: bundle.mcpConfigPath,
        outputTargetPath,
        ...(streamLogPaths.length > 0 ? { streamLogPaths } : {}),
        ...(attemptTrace.length > 0 ? { attemptTrace } : {}),
        attempts: kernelOutcome.attempts,
        audit: kernelOutcome.audit,
        summary: kernelOutcome.needsInput.summary,
        needsInput: kernelOutcome.needsInput,
        blockingQuestions: kernelOutcome.needsInput.blockingQuestions,
        ...(mode === "ideation" && roleExecutionRoster ? { roleExecutionRoster } : {}),
      };
    }

    if (!kernelOutcome.ok || !kernelOutcome.artifact) {
      throw new Error(kernelOutcome.error || `Platform director '${selectedExecutorId}' failed`);
    }

    const modelMeta = {
      ...(selectedCandidateId ? { selectedCandidateId } : {}),
      ...(resolvedEffectiveModel ? { effectiveModel: resolvedEffectiveModel } : {}),
      ...(resolvedEffectiveEffort ? { effectiveEffort: resolvedEffectiveEffort } : {}),
      ...(resolvedModelFamily ? { modelFamily: resolvedModelFamily } : {}),
    };
    const artifact = kernelOutcome.artifact;

    return {
      mode: "executed",
      status: "completed",
      role: "director",
      ...(roleInstance ? { roleInstance } : {}),
      directorMode: mode,
      domain,
      projectId: options.projectId,
      selectedExecutorId,
      executorKind,
      ...modelMeta,
      slotEnabled: slot.enabled,
      availableExecutorIds: slot.availableExecutorIds,
      maxConcurrency: 1,
      zeroMcp: true,
      isolatedWorkDir: bundle.workerDir,
      stagedSkillPaths: bundle.stagedSkillPaths,
      styleMode: bundle.styleMode,
      matchedStyleSkillIds: bundle.matchedStyleSkillIds,
      availableStyleSkillIds: bundle.availableStyleSkillIds,
      mcpConfigPath: bundle.mcpConfigPath,
      outputTargetPath,
      outputFilePath: artifact.outputFilePath,
      ...(streamLogPaths.length > 0 ? { streamLogPaths } : {}),
      ...(attemptTrace.length > 0 ? { attemptTrace } : {}),
      attempts: kernelOutcome.attempts,
      audit: kernelOutcome.audit,
      summary: artifact.summary,
      ...(mode === "ideation" && roleExecutionRoster ? { roleExecutionRoster } : {}),
      ...(artifact.proposals ? { proposals: artifact.proposals } : {}),
      ...(artifact.refinedSpec ? { refinedSpec: artifact.refinedSpec } : {}),
      ...(artifact.rawRefinedPayload ? { rawRefinedPayload: artifact.rawRefinedPayload } : {}),
      ...(artifact.planDraft ? { planDraft: artifact.planDraft } : {}),
      ...(artifact.storyboardPayload ? { storyboardPayload: artifact.storyboardPayload } : {}),
    };
  } finally {
    release();
  }
}

export class DefaultDirectorRolePort
  implements DirectorRolePort<DispatchPlatformDirectorOptions, DispatchPlatformDirectorResult>
{
  readonly role = "director";

  constructor(private readonly profileRegistry = defaultDirectorProfileRegistry) {}

  registerProfile(profile: DomainDirectorProfile, options?: { replace?: boolean }): void {
    this.profileRegistry.register(profile, options);
  }

  getProfile(domain: PlatformExpertDomain): DomainDirectorProfile | undefined {
    return this.profileRegistry.get(domain);
  }

  listProfiles(): DomainDirectorProfile[] {
    return this.profileRegistry.list();
  }

  dispatch(options: DispatchPlatformDirectorOptions): Promise<DispatchPlatformDirectorResult> {
    return dispatchPlatformDirector({
      ...options,
      profileRegistry: options.profileRegistry ?? this.profileRegistry,
    });
  }
}

export const defaultDirectorRolePort = new DefaultDirectorRolePort();
