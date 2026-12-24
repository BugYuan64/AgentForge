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
        const dest = resolveContainedPlatformPath(
          attachDir,
          `${String(idx + 1).padStart(2, "0")}-${sanitizeSafeName(resolved, `attachment-${idx + 1}`)}`,
        );
        fs.copyFileSync(resolved, dest);
        stagedAttachments.push(dest);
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
    const mediaIdeationRules =
      customDomainRules ||
      (mode === "ideation" && domain === "media"
        ? [
            "## Media Phase-1 Proposal Discipline (3–4 Focused Options, Zero Truncation)",
            "- Produce **3 to 4** distinct options (`CreativeProposalBundleSchema`, max 4 for video and image).",
            "- Populate top-level `userIntentAnchor` capturing EVERY concrete user constraint/copy/style cue verbatim; each option MUST list `preservedUserConstraints` (never drop or override locked user ideas!) and `creativeExpansions`.",
            "- Every option MUST enrich: `visualWorld`, `lookAndCraft` (microSurface, lightingArchitecture, colorArc, antiDriftNegatives), `cinematography` (shotScaleMix, cameraLanguage, opticalLook, pacingAndMotion), `audioDirection` (for video), and `roleModelPlan` (reflecting the actual enabled adapters and last-used selections from `context/role-roster.json` without inventing priority weights).",
          ].join("\n")
        : "");
    const taskBrief = [
      `# Platform Director Task (${domain} · mode=${mode})`,
      options.brief.trim(),
      mediaIdeationRules,
      "## Staged Context (Read-Only)",
      ...stagedContextNotes,
      "## Output Contract",
      `- Write valid JSON strictly to \`output/${targetFileName}\`.`,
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
      const proposals = CreativeProposalBundleSchema.parse(
        Array.isArray(obj.proposals) ? obj : (obj.proposals ?? obj),
      );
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
