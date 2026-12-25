import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type CreativeProposalBundle,
  CreativeProposalBundleSchema,
  DiffusionExecutionModeSchema,
  type DirectorMode,
  DirectorModeSchema,
  ExecutionTokensSchema,
  type MotionDesignBible,
  MotionDesignBibleSchema,
  type PlanDraft,
  PlanDraftSchema,
  type PlatformExecutorKind,
  type PlatformExpertDomain,
  PlatformExpertDomainSchema,
  ProjectBibleSchema,
  type PromptEntryMode,
  PromptSpecInputSchema,
  type ProposalPacingBlueprint,
  ProposalPacingBlueprintSchema,
  type ProposalSegmentDurationItem,
  ProposalSegmentDurationItemSchema,
  SegmentRhythmIntentSchema,
  VideoProductionTrackSchema,
} from "../contracts/index.js";
import { platformShortId } from "../core/hash.js";
import { resolveContainedPlatformPath } from "../core/paths.js";
import { formatSkillDesignationSection, stageDesignatedSkills } from "../skills/staging.js";
import {
  assertExpertSlotEnabled,
  buildRoleExecutionRoster,
  defaultExpertSlotLock,
  defaultRoleExecutorRegistry,
  extractJsonObject,
  loadPlatformExpertSlotConfig,
  prepareVisionAttachment,
  type RoleExecutionRoster,
  type RoleExecutorRegistry,
  runRoleExecutor,
  type SingleInstanceSlotLock,
  type WorkerAuditSummary,
} from "../workers/index.js";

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
  domain: PlatformExpertDomain;
  mode: DirectorMode;
  brief: string;
  entryMode?: PromptEntryMode;
  userStyleNotes?: string;
  contextFiles?: Record<string, string>;
  capabilitiesSnapshot?: unknown;
  skills?: string[];
  skillSearchRoots?: string[];
  attachments?: string[];
  configPath?: string;
  candidateId?: string;
  executorId?: string;
  fallbackExecutorId?: string | null;
  model?: string;
  effort?: string;
  timeoutSec?: number;
  dryRun?: boolean;
  executorOverride?: PlatformDirectorExecutor;
  executorRegistry?: RoleExecutorRegistry;
  slotLock?: SingleInstanceSlotLock;
}

export interface DispatchPlatformDirectorResult {
  mode: "dry_run" | "executed";
  role: "director";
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
  mcpConfigPath: string;
  outputTargetPath: string;
  outputFilePath?: string;
  audit?: WorkerAuditSummary;
  summary?: string;
  roleExecutionRoster?: RoleExecutionRoster;
  proposals?: CreativeProposalBundle;
  refinedSpec?: RefinedSpecOutput;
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

export function resetDomainIdeationRules(): void {
  domainIdeationRulesBuilders.clear();
}

const FALLBACK_DIRECTOR_CHARTER = [
  "# Platform Role Charter: Director (Single-Instance, Zero-MCP)",
  "",
  "Read TASK_BRIEF.md, staged files under context/, and designated skills under skills/.",
  "Write ONLY the requested JSON artifact under output/. Do NOT edit project code or call MCP servers.",
  "Do NOT read MEMORY.md or external host skill directories.",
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

function parseJsonPayload(raw: unknown): Record<string, unknown> {
  const parsed: unknown = typeof raw === "string" ? extractJsonObject(raw) : raw;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Director output must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

const VALID_CREATIVE_DOMAINS = new Set(["video", "image", "modeling", "game"]);
const VALID_PROPOSAL_THEMES = new Set([
  "obsidian-editorial",
  "ivory-press",
  "cobalt-tech",
  "emerald-pulse",
  "amber-studio",
]);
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

function normalizeCinematography(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out = {
    ...(clipStrMin(obj.shotScaleMix, 2, 320)
      ? { shotScaleMix: clipStrMin(obj.shotScaleMix, 2, 320) }
      : {}),
    ...(clipStrMin(obj.cameraLanguage, 2, 360)
      ? { cameraLanguage: clipStrMin(obj.cameraLanguage, 2, 360) }
      : {}),
    ...(clipStrMin(obj.opticalLook, 2, 320)
      ? { opticalLook: clipStrMin(obj.opticalLook, 2, 320) }
      : {}),
    ...(clipStrMin(obj.pacingAndMotion, 2, 360)
      ? { pacingAndMotion: clipStrMin(obj.pacingAndMotion, 2, 360) }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeAudioDirection(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out = {
    ...(clipStrMin(obj.musicRole, 2, 240) ? { musicRole: clipStrMin(obj.musicRole, 2, 240) } : {}),
    ...(clipStrList(obj.foleyCues, 12, 120)
      ? { foleyCues: clipStrList(obj.foleyCues, 12, 120) }
      : {}),
    ...(clipStrMin(obj.climaxSoundDesign, 2, 240)
      ? { climaxSoundDesign: clipStrMin(obj.climaxSoundDesign, 2, 240) }
      : {}),
    ...(clipStrMin(obj.narrationBalance, 2, 180)
      ? { narrationBalance: clipStrMin(obj.narrationBalance, 2, 180) }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseOptional<Output, Input>(
  schema: z.ZodType<Output, z.ZodTypeDef, Input>,
  value: unknown,
): Output | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function enumKey(
  value: unknown,
  aliases: Readonly<Record<string, string>> = {},
): string | undefined {
  if (typeof value !== "string") return undefined;
  const key = value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return Object.hasOwn(aliases, key) ? aliases[key] : key;
}

function numericValue(raw: unknown): number | undefined {
  const value = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clipTextList(value: unknown, maxItems: number, maxItemLen: number): string[] | undefined {
  const items: unknown[] = Array.isArray(value) ? value : [value];
  return clipStrList(
    items.filter((item) => typeof item === "string"),
    maxItems,
    maxItemLen,
  );
}

function populatedFields<T extends object>(fields: T): T | undefined {
  return Object.values(fields).some((value) => value !== undefined) ? fields : undefined;
}

function normalizeMotionDesignBible(raw: unknown): MotionDesignBible | undefined {
  const bible = asRecord(raw);
  if (!bible) return undefined;

  const { designLanguage, typographySystem, motionPhysics } = MotionDesignBibleSchema.shape;
  const colorRoles = Object.entries(asRecord(bible.colorRoles) ?? {}).flatMap(([role, value]) => {
    const key = clipStr(role, 40);
    const color = clipStr(value, 48);
    return key && color ? [[key, color] as const] : [];
  });
  const typography = asRecord(bible.typographySystem);
  const typographyFields = typographySystem.unwrap().shape;
  const physics = asRecord(bible.motionPhysics);
  const physicsFields = motionPhysics.unwrap().shape;

  return populatedFields({
    designLanguage: parseOptional(designLanguage, enumKey(bible.designLanguage)),
    colorRoles: colorRoles.length > 0 ? Object.fromEntries(colorRoles) : undefined,
    typographySystem:
      typography &&
      populatedFields({
        displayFont: clipStr(typography.displayFont, 160),
        bodyFont: clipStr(typography.bodyFont, 160),
        monoFont: clipStr(typography.monoFont, 160),
        scaleRatio: parseOptional(typographyFields.scaleRatio, numericValue(typography.scaleRatio)),
        motionBehavior: parseOptional(
          typographyFields.motionBehavior,
          enumKey(typography.motionBehavior),
        ),
      }),
    motionPhysics:
      physics &&
      populatedFields({
        personality: parseOptional(physicsFields.personality, enumKey(physics.personality)),
        defaultDamping: parseOptional(
          physicsFields.defaultDamping,
          numericValue(physics.defaultDamping),
        ),
        defaultStiffness: parseOptional(
          physicsFields.defaultStiffness,
          numericValue(physics.defaultStiffness),
        ),
        stepOnFrames: parseOptional(physicsFields.stepOnFrames, numericValue(physics.stepOnFrames)),
      }),
    signatureMotifs: clipTextList(bible.signatureMotifs, 10, 120),
    transitionGrammar: clipTextList(bible.transitionGrammar, 8, 120),
  });
}

function sumDurationsSec(durations: number[]): number {
  const sum = durations.reduce((total, duration) => total + duration, 0);
  // Keep floating-point summation noise from crossing a duration limit.
  return Number(sum.toPrecision(15));
}

function normalizePacingSegment(
  raw: unknown,
  index: number,
): ProposalSegmentDurationItem | undefined {
  const segment = asRecord(raw);
  if (!segment) return undefined;

  const fields = ProposalSegmentDurationItemSchema.shape;
  const shotDurations = parseOptional(
    fields.perShotDurationsSec,
    Array.isArray(segment.perShotDurationsSec)
      ? segment.perShotDurationsSec.map(numericValue)
      : undefined,
  );
  const perShotDurationsSec = shotDurations?.length ? shotDurations : undefined;
  const targetDurationSec =
    parseOptional(fields.targetDurationSec, numericValue(segment.targetDurationSec)) ??
    parseOptional(
      fields.targetDurationSec,
      perShotDurationsSec && sumDurationsSec(perShotDurationsSec),
    );
  if (targetDurationSec === undefined) return undefined;

  const segmentId = clipStr(segment.segmentId, 40) ?? `segment-${index + 1}`;
  const durationRangeSec = parseOptional(
    fields.durationRangeSec,
    Array.isArray(segment.durationRangeSec)
      ? segment.durationRangeSec.map(numericValue)
      : undefined,
  );
  return {
    segmentId,
    label: clipStr(segment.label, 120) ?? segmentId,
    musicalSectionRole: clipStr(segment.musicalSectionRole, 32),
    targetDurationSec,
    durationRangeSec:
      durationRangeSec && durationRangeSec[0] <= durationRangeSec[1] ? durationRangeSec : undefined,
    shotCount:
      perShotDurationsSec?.length ??
      parseOptional(fields.shotCount, numericValue(segment.shotCount)) ??
      1,
    perShotDurationsSec,
    rhythmIntent:
      parseOptional(
        SegmentRhythmIntentSchema,
        enumKey(segment.rhythmIntent, {
          sting: "stinger",
          impact: "impact_burst",
          burst: "impact_burst",
          build: "escalation",
          narrative: "narrative_flow",
          breathe: "breath_hold",
          breathing_hold: "breath_hold",
          release: "resolution",
        }),
      ) ?? "narrative_flow",
    internalMotionBeats: clipTextList(segment.internalMotionBeats, 6, 160) ?? [
      "Develop the focal action before the cut.",
    ],
    cutRationale:
      clipStrMin(segment.cutRationale, 4, 240) ?? "Cut as the segment's visual beat resolves.",
    diffusionExecutionMode: parseOptional(
      DiffusionExecutionModeSchema,
      enumKey(segment.diffusionExecutionMode, {
        single: "native_single",
        native: "native_single",
        burst: "subclip_burst",
        extend: "chained_extension",
        extension: "chained_extension",
        speed_ramp: "speed_ramp_stretch",
      }),
    ),
  };
}

function normalizePacingBlueprint(raw: unknown): ProposalPacingBlueprint | undefined {
  const blueprint = asRecord(raw);
  if (!blueprint || !Array.isArray(blueprint.segments)) return undefined;

  const segments = blueprint.segments
    .map(normalizePacingSegment)
    .filter((segment): segment is ProposalSegmentDurationItem => segment !== undefined)
    .slice(0, 32);
  if (segments.length < 2) return undefined;

  const shotDurations = segments.flatMap(
    (segment) => segment.perShotDurationsSec ?? [segment.targetDurationSec / segment.shotCount],
  );
  const minShotSec = Math.min(...shotDurations);
  const maxShotSec = Math.max(...shotDurations);
  return parseOptional(ProposalPacingBlueprintSchema, {
    totalTargetDurationSec: sumDurationsSec(segments.map((segment) => segment.targetDurationSec)),
    rhythmArchetype: clipStrMin(blueprint.rhythmArchetype, 2, 160) ?? "Segment-led pacing",
    minShotSec,
    maxShotSec,
    // The contract caps the reported ratio while retaining the shot durations.
    contrastRatio: Math.min(maxShotSec / minShotSec, 40),
    segments,
  });
}

function normalizeCreativeProposalBundle(
  rawObj: Record<string, unknown>,
  expertDomain: PlatformExpertDomain,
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
    const recommendedTheme = rawTheme && VALID_PROPOSAL_THEMES.has(rawTheme) ? rawTheme : undefined;
    const rawAuthMode = clipStr(opt.authoringMode, 40)?.toLowerCase();
    const authoringMode =
      rawAuthMode && VALID_AUTHORING_MODES.has(rawAuthMode) ? rawAuthMode : undefined;
    const rawEffort = clipStr(opt.estimatedEffort, 16)?.toLowerCase();
    const estimatedEffort =
      rawEffort === "low" || rawEffort === "medium" || rawEffort === "high" ? rawEffort : undefined;
    const productionTrack = parseOptional(
      VideoProductionTrackSchema,
      enumKey(opt.productionTrack, {
        code: "code_motion",
        code_only: "code_motion",
        procedural: "code_motion",
        procedural_motion: "code_motion",
        remotion: "code_motion",
        diffusion: "diffusion_cinema",
        cinematic_diffusion: "diffusion_cinema",
        hybrid_plates: "hybrid_plate",
        plate_hybrid: "hybrid_plate",
      }),
    );
    const motionDesignBible = normalizeMotionDesignBible(opt.motionDesignBible);
    const pacingBlueprint = normalizePacingBlueprint(opt.pacingBlueprint);
    const visualWorld = normalizeVisualWorld(opt.visualWorld);
    const lookAndCraft = normalizeLookAndCraft(opt.lookAndCraft);
    const cinematography = normalizeCinematography(opt.cinematography);
    const audioDirection = normalizeAudioDirection(opt.audioDirection);
    const roleModelPlan = normalizeRoleModelPlan(opt.roleModelPlan);
    const themeOverrides = normalizeThemeOverrides(opt.themeOverrides);
    const preservedUserConstraints = clipStrList(opt.preservedUserConstraints, 24, 320);
    const creativeExpansions = clipStrList(opt.creativeExpansions, 16, 320);
    const thematicLens = clipStrMin(opt.thematicLens, 2, 240);

    return {
      ...opt,
      id,
      title: clipStr(opt.title ?? opt.name, 120) ?? `Proposal ${idx + 1}`,
      productionTrack,
      motionDesignBible,
      pacingBlueprint,
      ...(thematicLens ? { thematicLens } : { thematicLens: undefined }),
      ...(visualWorld ? { visualWorld } : { visualWorld: undefined }),
      ...(lookAndCraft ? { lookAndCraft } : { lookAndCraft: undefined }),
      ...(cinematography ? { cinematography } : { cinematography: undefined }),
      ...(audioDirection ? { audioDirection } : { audioDirection: undefined }),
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
      toolingAndAssets: clipStrList(opt.toolingAndAssets ?? opt.tooling ?? opt.assets, 12, 160) ?? [
        "remotion-core",
      ],
      tradeoffs:
        clipStr(Array.isArray(opt.tradeoffs) ? opt.tradeoffs.join("; ") : opt.tradeoffs, 500) ??
        "Balanced creative quality and production time.",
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
  model?: string;
  effort?: string;
  attachments: string[];
}): Promise<PlatformDirectorExecResult> {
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
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
  });
  return {
    ok: run.ok,
    output: run.parsed.json,
    rawText: run.parsed.text ?? run.stdout,
    error: run.error,
    audit: run.audit,
    durationMs: run.durationMs,
  };
}

export async function dispatchPlatformDirector(
  options: DispatchPlatformDirectorOptions,
): Promise<DispatchPlatformDirectorResult> {
  const mode = DirectorModeSchema.parse(options.mode);
  const domain = PlatformExpertDomainSchema.parse(options.domain);
  const lock = options.slotLock ?? defaultExpertSlotLock;
  const release = lock.acquire(options.projectId, "director");

  try {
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
    let resolvedEffectiveModel = options.model ?? slot.effectiveModel;
    let resolvedEffectiveEffort = options.effort ?? slot.effectiveEffort;
    let resolvedModelFamily = slot.modelFamily;
    const runId = platformShortId("director");
    const workerDir = resolveContainedPlatformPath(
      options.dataRoot,
      `expert-runs/director/${runId}`,
    );
    const contextDir = resolveContainedPlatformPath(workerDir, "context");
    const outputDir = resolveContainedPlatformPath(workerDir, "output");
    fs.mkdirSync(contextDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });

    const charterPath = path.join(options.repoRoot, "host", "roles", "director.AGENTS.md");
    const agentsMdPath = resolveContainedPlatformPath(workerDir, "AGENTS.md");
    if (fs.statSync(charterPath, { throwIfNoEntry: false })?.isFile()) {
      fs.copyFileSync(charterPath, agentsMdPath);
    } else {
      fs.writeFileSync(agentsMdPath, `${FALLBACK_DIRECTOR_CHARTER}\n`, "utf8");
    }

    const mcpConfigPath = resolveContainedPlatformPath(workerDir, "mcp-config.json");
    fs.writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`, "utf8");

    const skillSearchRoots = options.skillSearchRoots ?? ["host/skills"];
    const stagedSkills =
      slot.skills.length > 0
        ? stageDesignatedSkills({
            repoRoot: options.repoRoot,
            targetDir: workerDir,
            skills: slot.skills,
            skillSearchRoots,
          })
        : [];
    const stagedSkillPaths = stagedSkills.map((s) => s.stagedSkillPath);

    const stagedContextNotes: string[] = [];
    const entryContextPath = resolveContainedPlatformPath(contextDir, "entry-context.json");
    fs.writeFileSync(
      entryContextPath,
      `${JSON.stringify(
        {
          projectId: options.projectId,
          domain,
          mode,
          entryMode: options.entryMode ?? "auto",
          ...(options.userStyleNotes ? { userStyleNotes: options.userStyleNotes } : {}),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    stagedContextNotes.push(
      "- `context/entry-context.json` (domain, mode, entryMode, userStyleNotes)",
    );

    if (options.capabilitiesSnapshot !== undefined) {
      const capsFile = resolveContainedPlatformPath(contextDir, "capabilities.snapshot.json");
      fs.writeFileSync(
        capsFile,
        `${JSON.stringify(options.capabilitiesSnapshot, null, 2)}\n`,
        "utf8",
      );
      stagedContextNotes.push(
        "- `context/capabilities.snapshot.json` (enabled platform capabilities)",
      );
    }
    for (const [alias, srcPath] of Object.entries(options.contextFiles ?? {})) {
      const resolvedSrc = path.resolve(srcPath);
      if (!fs.statSync(resolvedSrc, { throwIfNoEntry: false })?.isFile()) continue;
      const destName = sanitizeSafeName(alias, path.basename(resolvedSrc));
      const destPath = resolveContainedPlatformPath(contextDir, destName);
      fs.copyFileSync(resolvedSrc, destPath);
      stagedContextNotes.push(`- \`context/${destName}\` (read-only staged context)`);
    }

    const stagedAttachments: string[] = [];
    if (options.attachments?.length) {
      const attachDir = resolveContainedPlatformPath(workerDir, "attachments");
      fs.mkdirSync(attachDir, { recursive: true });
      for (const [idx, raw] of options.attachments.entries()) {
        const resolved = path.resolve(raw);
        if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
        if (/\.(?:png|jpe?g|webp)$/i.test(resolved)) {
          const stem = `${String(idx + 1).padStart(2, "0")}-${sanitizeSafeName(path.basename(resolved, path.extname(resolved)), `attachment-${idx + 1}`)}`;
          const prepared = prepareVisionAttachment(resolved, {
            stagingDir: attachDir,
            maxEdge: 1400,
            quality: 85,
            maxBytesWithoutReencode: 400 * 1024,
            outputStem: stem,
          });
          stagedAttachments.push(prepared.preparedPath);
        } else {
          const dest = resolveContainedPlatformPath(
            attachDir,
            `${String(idx + 1).padStart(2, "0")}-${sanitizeSafeName(resolved, `attachment-${idx + 1}`)}`,
          );
          fs.copyFileSync(resolved, dest);
          stagedAttachments.push(dest);
        }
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
        const rosterFile = resolveContainedPlatformPath(contextDir, "role-roster.json");
        fs.writeFileSync(rosterFile, `${JSON.stringify(roleExecutionRoster, null, 2)}\n`, "utf8");
        stagedContextNotes.push(
          "- `context/role-roster.json` (enabled built-in role adapters and last-used defaults; do NOT invent priority weights)",
        );
      } catch {
        // Optional roster context if config path is custom or absent.
      }
    }
    const targetFileName = outputFileNameForMode(mode);
    const outputTargetPath = resolveContainedPlatformPath(outputDir, targetFileName);
    const customDomainRules =
      mode === "ideation"
        ? (domainIdeationRulesBuilders.get(domain)?.({
            domain,
            mode,
            entryMode: options.entryMode,
          }) ?? "")
        : "";
    const defaultMediaIdeationRules =
      mode === "ideation" && domain === "media" && !customDomainRules
        ? [
            "## Media Phase-1 Proposal Discipline (3–4 Focused Options, Zero Truncation)",
            "- Produce **3 to 4** distinct options in the creative proposal bundle JSON (max 4 for video and image). Do NOT search the workspace for TypeScript schemas; follow the exact JSON schema keys below.",
            "- Populate top-level `userIntentAnchor` capturing EVERY concrete user constraint/copy/style cue verbatim; each option MUST list `preservedUserConstraints` (never drop or override locked user ideas!) and `creativeExpansions`.",
            "- Every option MUST enrich: `visualWorld`, `lookAndCraft` (microSurface, lightingArchitecture, colorArc, antiDriftNegatives), `cinematography` (shotScaleMix, cameraLanguage, opticalLook, pacingAndMotion), `audioDirection` (for video), and `roleModelPlan` (reflecting the actual enabled adapters and last-used selections from `context/role-roster.json` without inventing priority weights).",
            '- Required JSON schema keys: top-level `{ "schemaVersion": 1, "domain": "video"|"image", "briefSummary", "userIntentAnchor": { "corePremise", "preservedConstraints": string[], "mandatoryCopy"?: string[], "explicitStyleCues"?: string[], "explicitProhibitions"?: string[] }, "recommendedProposalId", "comparisonSummary", "openQuestions"?: [{ "id", "question", "whyItMatters", "defaultChoice"?, "options"? }] (max 3), "proposals": [...] (3 to 4 distinct items) }.',
            '- Each item in `proposals[]` MUST include: `id` (slug e.g. `"opt-a"`), `title`, `thematicLens`, `recommendedTheme` (`"obsidian-editorial"` | `"ivory-press"` | `"cobalt-tech"` | `"emerald-pulse"` | `"amber-studio"`), `styleDirection` (distinct 8..1000 chars), `flowStructure` (distinct 2..16 string beats), `differentiators` (2..8 strings), `toolingAndAssets` (1..12 strings), `tradeoffs` (<= 500 chars), `preservedUserConstraints` (string[]), `creativeExpansions` (string[]), `visualWorld` (`{ medium, semanticColorPairs: Record<string, "#RRGGBB" | ["#RRGGBB","#RRGGBB"]>, typographyVoice, recurringSymbols }`), `lookAndCraft` (`{ microSurface, lightingArchitecture, colorArc, antiDriftNegatives }`), `cinematography` (`{ shotScaleMix, cameraLanguage, opticalLook, pacingAndMotion }`), `audioDirection` (`{ musicRole, foleyCues, climaxSoundDesign, narrationBalance }`), and `roleModelPlan` (`[{ role, executorId, currentModel, effort?, rationale? }]`).',
          ].join("\n")
        : customDomainRules;
    const mediaIdeationRules =
      mode === "ideation" && domain === "media"
        ? [
            defaultMediaIdeationRules,
            "### Production track and pacing for video options",
            '- Set `productionTrack` for every video proposal. Use `"code_motion"` by default for code video, `"diffusion_cinema"` for reference-anchored cinematic video, and `"hybrid_plate"` only when the user explicitly asks to mix raster or photographic plates with code.',
            "- For `code_motion`, design pure procedural motion with zero task reference image dependence. Populate `motionDesignBible` with `designLanguage`, `colorRoles`, `typographySystem`, `motionPhysics`, `signatureMotifs`, and `transitionGrammar`.",
            "- Choose `designLanguage` from `kinetic_typography`, `geometric_bauhaus`, `generative_shader_world`, `procedural_3d_stage`, `particle_flow_audio`, `editorial_swiss_grid`, or `liquid_ink_vector`. For typography, describe fonts using `displayFont`, `bodyFont`, or `monoFont`. For motion physics, use `defaultDamping`, `defaultStiffness`, or `stepOnFrames`.",
            "- For `diffusion_cinema`, use a locked visual bible (`VisualBibleLock`) and plan `first_frame` and `last_frame` anchors.",
            "- Every video proposal MUST include `pacingBlueprint: { totalTargetDurationSec, rhythmArchetype, minShotSec, maxShotSec, contrastRatio, segments: [{ segmentId, label, musicalSectionRole?, targetDurationSec, durationRangeSec?, shotCount?, perShotDurationsSec?, rhythmIntent, internalMotionBeats, cutRationale, diffusionExecutionMode? }] }`. Sum segment targets for the total and keep `contrastRatio` (longest shot / shortest shot) at 2.2 or higher.",
            '- Set `rhythmIntent` to `"stinger"`, `"impact_burst"`, `"escalation"`, `"narrative_flow"`, `"breath_hold"`, or `"resolution"`. Where relevant, set `diffusionExecutionMode` to `"native_single"`, `"subclip_burst"`, `"chained_extension"`, or `"speed_ramp_stretch"`.',
            "- Give every segment at least one `internalMotionBeats` entry and every hold of 4.5s or more at least two. Explain where each cut lands in `cutRationale`.",
            "- Make all 3–4 video options differ in both visual world and rhythmic duration curve. Mix 0.8–2.2s bursts with 4.5–9.5s breathing or narrative holds. Avoid uniform cuts around 3s.",
          ].join("\n")
        : defaultMediaIdeationRules;
    const taskBrief = [
      `# Platform Director Task (${domain} · mode=${mode})`,
      options.brief.trim(),
      mediaIdeationRules,
      "## Staged Context (Read-Only)",
      ...stagedContextNotes,
      "## Output Contract",
      `- Write valid JSON strictly to \`output/${targetFileName}\` (or, if file writes are disabled in your sandbox, return ONLY that raw JSON object in your final response).`,
      "- Zero-MCP mode: no MCP servers are attached; never edit project files directly.",
      formatSkillDesignationSection(stagedSkills),
    ]
      .filter(Boolean)
      .join("\n\n");
    fs.writeFileSync(
      resolveContainedPlatformPath(workerDir, "TASK_BRIEF.md"),
      `${taskBrief}\n`,
      "utf8",
    );

    if (options.dryRun === true) {
      return {
        mode: "dry_run",
        role: "director",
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
        isolatedWorkDir: workerDir,
        stagedSkillPaths,
        mcpConfigPath,
        outputTargetPath,
        ...(roleExecutionRoster ? { roleExecutionRoster } : {}),
      };
    }

    const effectiveModel = options.model ?? slot.effectiveModel;
    const effectiveEffort = options.effort ?? slot.effectiveEffort;
    let execResult: PlatformDirectorExecResult;
    if (options.executorOverride) {
      execResult = await options.executorOverride.execute({
        workerDir,
        outputFilePath: outputTargetPath,
        prompt: taskBrief,
        mode,
        domain,
        timeoutSec: slot.timeoutSec,
        model: effectiveModel,
        effort: effectiveEffort,
        attachments: stagedAttachments,
      });
    } else {
      type AttemptTarget = { candidateId?: string; executorId: string; isPrimary: boolean };
      const attemptTargets: AttemptTarget[] = [];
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
      execResult = { ok: false, error: `No runnable director executor available.` };
      const attemptErrors: string[] = [];
      for (const target of attemptTargets) {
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
        if (!candidateSlot.primaryEnabled || candidateSlot.primaryKind === "deterministic_local") {
          continue;
        }
        selectedCandidateId = candidateSlot.primaryCandidateId ?? target.candidateId;
        selectedExecutorId = target.executorId;
        executorKind = candidateSlot.primaryKind;
        // Prevent primary caller model override from leaking to an incompatible fallback executor
        const attemptModel = target.isPrimary
          ? (options.model ?? candidateSlot.effectiveModel)
          : candidateSlot.effectiveModel;
        const attemptEffort = target.isPrimary
          ? (options.effort ?? candidateSlot.effectiveEffort)
          : candidateSlot.effectiveEffort;
        resolvedEffectiveModel = attemptModel;
        resolvedEffectiveEffort = attemptEffort;
        resolvedModelFamily = candidateSlot.modelFamily;
        execResult = await runViaUnifiedExecutor({
          registry,
          executorId: target.executorId,
          kind: candidateSlot.primaryKind,
          binary: candidateSlot.primaryBinary,
          extraArgs: candidateSlot.primaryExtraArgs,
          passEnv: candidateSlot.primaryPassEnv,
          apiBaseUrl: candidateSlot.primaryApiBaseUrl,
          apiKeyEnv: candidateSlot.primaryApiKeyEnv,
          workerDir,
          prompt: taskBrief,
          timeoutSec: slot.timeoutSec,
          model: attemptModel,
          effort: attemptEffort,
          attachments: stagedAttachments,
        });
        if (execResult.ok) break;
        attemptErrors.push(
          `${target.candidateId ?? target.executorId}: ${execResult.error ?? "failed"}`,
        );
      }
      if (!execResult.ok && attemptErrors.length > 0) {
        execResult = {
          ...execResult,
          error: `Director attempts failed (${attemptErrors.join(" | ")})`,
        };
      }
    }

    if (!execResult.ok) {
      throw new Error(execResult.error || `Platform director '${selectedExecutorId}' failed`);
    }

    let rawPayload: unknown;
    let outputFilePath: string | undefined;
    if (fs.statSync(outputTargetPath, { throwIfNoEntry: false })?.isFile()) {
      rawPayload = JSON.parse(fs.readFileSync(outputTargetPath, "utf8"));
      outputFilePath = outputTargetPath;
    } else if (execResult.output !== undefined) {
      rawPayload = execResult.output;
    } else if (execResult.rawText) {
      rawPayload = parseJsonPayload(execResult.rawText);
    } else {
      throw new Error(`Director did not write output/${targetFileName} or return JSON output`);
    }

    const obj = parseJsonPayload(rawPayload);
    const summary =
      typeof obj.summary === "string" && obj.summary.trim()
        ? obj.summary.trim()
        : `Director completed (${domain}/${mode})`;

    const modelMeta = {
      ...(selectedCandidateId ? { selectedCandidateId } : {}),
      ...(resolvedEffectiveModel ? { effectiveModel: resolvedEffectiveModel } : {}),
      ...(resolvedEffectiveEffort ? { effectiveEffort: resolvedEffectiveEffort } : {}),
      ...(resolvedModelFamily ? { modelFamily: resolvedModelFamily } : {}),
    };

    if (mode === "ideation") {
      const normalized = normalizeCreativeProposalBundle(obj, domain);
      const proposals = CreativeProposalBundleSchema.parse(normalized);
      return {
        mode: "executed",
        role: "director",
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
        isolatedWorkDir: workerDir,
        stagedSkillPaths,
        mcpConfigPath,
        outputTargetPath,
        outputFilePath,
        audit: execResult.audit,
        summary,
        ...(roleExecutionRoster ? { roleExecutionRoster } : {}),
        proposals,
      };
    }

    if (mode === "refine") {
      const refinedSpec = RefinedSpecOutputSchema.parse(obj.refinedSpec ?? obj);
      return {
        mode: "executed",
        role: "director",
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
        isolatedWorkDir: workerDir,
        stagedSkillPaths,
        mcpConfigPath,
        outputTargetPath,
        outputFilePath,
        audit: execResult.audit,
        summary: refinedSpec.summary,
        refinedSpec,
      };
    }

    if (mode === "plan") {
      const planDraft = PlanDraftSchema.parse(obj.planDraft ?? obj);
      return {
        mode: "executed",
        role: "director",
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
        isolatedWorkDir: workerDir,
        stagedSkillPaths,
        mcpConfigPath,
        outputTargetPath,
        outputFilePath,
        audit: execResult.audit,
        summary,
        planDraft,
      };
    }

    const storyboardPayload = parseJsonPayload(obj.storyboard ?? obj);
    return {
      mode: "executed",
      role: "director",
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
      isolatedWorkDir: workerDir,
      stagedSkillPaths,
      mcpConfigPath,
      outputTargetPath,
      outputFilePath,
      audit: execResult.audit,
      summary,
      storyboardPayload,
    };
  } finally {
    release();
  }
}
