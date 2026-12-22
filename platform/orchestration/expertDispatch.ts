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
  defaultExpertSlotLock,
  defaultRoleExecutorRegistry,
  extractJsonObject,
  loadPlatformExpertSlotConfig,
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
  stylePack?: unknown;
  contextFiles?: Record<string, string>;
  capabilitiesSnapshot?: unknown;
  skills?: string[];
  skillSearchRoots?: string[];
  attachments?: string[];
  configPath?: string;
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
  selectedExecutorId: string;
  executorKind: PlatformExecutorKind;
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
  proposals?: CreativeProposalBundle;
  refinedSpec?: RefinedSpecOutput;
  planDraft?: PlanDraft;
  storyboardPayload?: Record<string, unknown>;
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
      executorOverride: options.executorId,
      fallbackOverride: options.fallbackExecutorId,
      skillsOverride: options.skills,
      timeoutSecOverride: options.timeoutSec,
      registry,
    });
    if (!slot.enabled || !options.executorOverride) {
      assertExpertSlotEnabled(slot, options.executorId);
    }

    let selectedExecutorId = options.executorOverride?.id ?? slot.primary;
    let executorKind: PlatformExecutorKind = options.executorOverride?.kind ?? slot.primaryKind;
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

    if (options.stylePack !== undefined) {
      const stylePackFile = resolveContainedPlatformPath(contextDir, "style-pack.json");
      fs.writeFileSync(stylePackFile, `${JSON.stringify(options.stylePack, null, 2)}\n`, "utf8");
      stagedContextNotes.push("- `context/style-pack.json` (active user-supplied StylePack)");
    }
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

    const targetFileName = outputFileNameForMode(mode);
    const outputTargetPath = resolveContainedPlatformPath(outputDir, targetFileName);
    const taskBrief = [
      `# Platform Director Task (${domain} · mode=${mode})`,
      options.brief.trim(),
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
        selectedExecutorId,
        executorKind,
        slotEnabled: slot.enabled,
        availableExecutorIds: slot.availableExecutorIds,
        maxConcurrency: 1,
        zeroMcp: true,
        isolatedWorkDir: workerDir,
        stagedSkillPaths,
        mcpConfigPath,
        outputTargetPath,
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
      const candidateOrder = options.executorId
        ? [selectedExecutorId]
        : [
            selectedExecutorId,
            ...[slot.fallback, ...slot.availableExecutorIds].filter((id): id is string =>
              Boolean(id && id !== selectedExecutorId && id !== "deterministic-local"),
            ),
          ];
      const uniqueOrder = [...new Set(candidateOrder)];
      if (uniqueOrder.length === 1 && executorKind === "deterministic_local") {
        throw new Error(
          `Director mode '${mode}' requires a configured LLM executor (codex-cli, claude-cli, gemini-cli, agy-cli, builtin-api, or a registered plugin); 'deterministic-local' cannot author creative plans.`,
        );
      }
      execResult = { ok: false, error: `No runnable director executor available.` };
      const attemptErrors: string[] = [];
      for (const candidateId of uniqueOrder) {
        const candidateSlot =
          candidateId === slot.primary
            ? slot
            : loadPlatformExpertSlotConfig({
                repoRoot: options.repoRoot,
                role: "director",
                configPath: options.configPath,
                executorOverride: candidateId,
                registry,
              });
        if (!candidateSlot.primaryEnabled || candidateSlot.primaryKind === "deterministic_local") {
          continue;
        }
        selectedExecutorId = candidateId;
        executorKind = candidateSlot.primaryKind;
        execResult = await runViaUnifiedExecutor({
          registry,
          executorId: candidateId,
          kind: candidateSlot.primaryKind,
          binary: candidateSlot.primaryBinary,
          extraArgs: candidateSlot.primaryExtraArgs,
          passEnv: candidateSlot.primaryPassEnv,
          apiBaseUrl: candidateSlot.primaryApiBaseUrl,
          apiKeyEnv: candidateSlot.primaryApiKeyEnv,
          workerDir,
          prompt: taskBrief,
          timeoutSec: slot.timeoutSec,
          model: options.model ?? candidateSlot.effectiveModel,
          effort: options.effort ?? candidateSlot.effectiveEffort,
          attachments: stagedAttachments,
        });
        if (execResult.ok) break;
        attemptErrors.push(`${candidateId}: ${execResult.error ?? "failed"}`);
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
