import type { RoleValidationOutcome } from "../../contracts/roles.js";
import type { WorkerAuditSummary } from "../../executors/audit.js";

export interface RoleAttemptExecutionResult {
  ok: boolean;
  rawText?: string;
  parsedJson?: unknown;
  error?: string;
  audit?: WorkerAuditSummary;
  durationMs?: number;
}

export interface ExecutePlatformRoleTaskOptions<TTask, TArtifact> {
  task: TTask;
  workerDir: string;
  outputDir: string;
  basePrompt: string;
  initialAttachments: readonly string[];
  maxRepairAttempts?: number;
  signal?: AbortSignal;
  executeAttempt(ctx: {
    attempt: number;
    maxAttempts: number;
    prompt: string;
    attachments: string[];
    signal?: AbortSignal;
  }): Promise<RoleAttemptExecutionResult>;
  validator?: {
    validate(ctx: {
      task: TTask;
      attempt: number;
      workerDir: string;
      outputDir: string;
      rawText?: string;
      parsedJson?: unknown;
      stagedAttachments: readonly string[];
    }): Promise<RoleValidationOutcome<TArtifact>> | RoleValidationOutcome<TArtifact>;
  };
}

export interface ExecutePlatformRoleTaskResult<TArtifact> {
  ok: boolean;
  attempts: number;
  durationMs: number;
  artifact?: TArtifact;
  rawText?: string;
  parsedJson?: unknown;
  audit?: WorkerAuditSummary;
  validationIssues: string[];
  error?: string;
}

/**
 * Shared closed-loop execution kernel for all three built-in platform roles:
 * Director, Visual Reviewer, and Worker.
 *
 * Enforces:
 * 1. Bounded attempt loop (`1 + maxRepairAttempts`)
 * 2. Hard validator execution after each successful executor run
 * 3. Automatic repair prompt + repair attachment feedback when validation rejects
 * 4. Zero domain-specific branching inside `platform/`
 */
export async function executePlatformRoleTask<TTask, TArtifact = unknown>(
  options: ExecutePlatformRoleTaskOptions<TTask, TArtifact>,
): Promise<ExecutePlatformRoleTaskResult<TArtifact>> {
  const started = performance.now();
  const maxAttempts = 1 + Math.max(0, Math.floor(options.maxRepairAttempts ?? 0));
  let prompt = options.basePrompt;
  let attachments = [...options.initialAttachments];
  let lastAudit: WorkerAuditSummary | undefined;
  let lastRawText: string | undefined;
  let lastParsedJson: unknown;
  let lastValidationIssues: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        attempts: attempt - 1,
        durationMs: Math.round(performance.now() - started),
        rawText: lastRawText,
        parsedJson: lastParsedJson,
        audit: lastAudit,
        validationIssues: lastValidationIssues,
        error: "Role task cancelled.",
      };
    }
    const exec = await options.executeAttempt({
      attempt,
      maxAttempts,
      prompt,
      attachments,
      signal: options.signal,
    });
    lastAudit = exec.audit ?? lastAudit;
    lastRawText = exec.rawText;
    lastParsedJson = exec.parsedJson;

    if (!exec.ok) {
      return {
        ok: false,
        attempts: attempt,
        durationMs: Math.round(performance.now() - started),
        rawText: lastRawText,
        parsedJson: lastParsedJson,
        audit: lastAudit,
        validationIssues: lastValidationIssues,
        error: exec.error ?? "Role executor failed.",
      };
    }

    if (!options.validator) {
      return {
        ok: true,
        attempts: attempt,
        durationMs: Math.round(performance.now() - started),
        rawText: lastRawText,
        parsedJson: lastParsedJson,
        audit: lastAudit,
        validationIssues: [],
      };
    }

    let validation: RoleValidationOutcome<TArtifact>;
    try {
      validation = await options.validator.validate({
        task: options.task,
        attempt,
        workerDir: options.workerDir,
        outputDir: options.outputDir,
        rawText: exec.rawText,
        parsedJson: exec.parsedJson,
        stagedAttachments: attachments,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      validation = {
        ok: false,
        blockingIssues: [msg],
      };
    }

    lastValidationIssues = [...validation.blockingIssues, ...(validation.warnings ?? [])];
    if (validation.ok) {
      return {
        ok: true,
        attempts: attempt,
        durationMs: Math.round(performance.now() - started),
        artifact: validation.artifact,
        rawText: lastRawText,
        parsedJson: lastParsedJson,
        audit: lastAudit,
        validationIssues: lastValidationIssues,
      };
    }

    if (attempt === maxAttempts) {
      return {
        ok: false,
        attempts: attempt,
        durationMs: Math.round(performance.now() - started),
        rawText: lastRawText,
        parsedJson: lastParsedJson,
        audit: lastAudit,
        validationIssues: lastValidationIssues,
        error:
          validation.blockingIssues.length > 0
            ? validation.blockingIssues.join("; ")
            : "Role output failed validation.",
      };
    }

    prompt = [
      options.basePrompt,
      `## Repair required (Attempt ${attempt + 1}/${maxAttempts})`,
      ...validation.blockingIssues.map((issue) => `- ${issue}`),
      validation.repairPromptHint,
    ]
      .filter(Boolean)
      .join("\n\n");
    attachments = [
      ...new Set([...options.initialAttachments, ...(validation.repairAttachments ?? [])]),
    ];
  }

  return {
    ok: false,
    attempts: maxAttempts,
    durationMs: Math.round(performance.now() - started),
    audit: lastAudit,
    validationIssues: lastValidationIssues,
    error: "Role output failed validation.",
  };
}
