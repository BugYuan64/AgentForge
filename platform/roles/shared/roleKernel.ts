import fs from "node:fs";
import {
  ROLE_NEEDS_INPUT_FILENAME,
  type RoleNeedsInputPayload,
  RoleNeedsInputPayloadSchema,
  type RoleValidationOutcome,
} from "../../contracts/roles.js";
import { resolveContainedPlatformPath } from "../../core/paths.js";
import type { WorkerAuditSummary } from "../../executors/audit.js";

/**
 * Inspects `output/needs-input.json` (preferred) or inline `parsedJson` for a valid
 * structured `needs_input` escalation payload from a headless role executor.
 */
export function detectRoleNeedsInput(
  outputDir: string,
  parsedJson?: unknown,
): RoleNeedsInputPayload | undefined {
  try {
    const filePath = resolveContainedPlatformPath(outputDir, ROLE_NEEDS_INPUT_FILENAME);
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (stat?.isFile() && !stat.isSymbolicLink()) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      const checked = RoleNeedsInputPayloadSchema.safeParse(parsed);
      if (checked.success) return checked.data;
    }
  } catch {
    // Ignore unreadable/invalid escalation draft files and continue normal validation.
  }
  if (
    parsedJson &&
    typeof parsedJson === "object" &&
    !Array.isArray(parsedJson) &&
    (parsedJson as Record<string, unknown>).status === "needs_input"
  ) {
    const checked = RoleNeedsInputPayloadSchema.safeParse(parsedJson);
    if (checked.success) return checked.data;
  }
  return undefined;
}

export interface RoleAttemptExecutionResult {
  ok: boolean;
  rawText?: string;
  parsedJson?: unknown;
  error?: string;
  errorCode?: string;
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
  recoverOnErrorCodes?: readonly string[];
  compactRepairPrompt?: boolean;
  buildRepairPrompt?: (ctx: {
    attempt: number;
    maxAttempts: number;
    basePrompt: string;
    blockingIssues: readonly string[];
    repairPromptHint?: string;
    outputDir: string;
    previousRawText?: string;
  }) => string;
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
  status?: "completed" | "needs_input" | "failed";
  recoveredFromFailure?: boolean;
  recoveredErrorCode?: string;
  needsInput?: RoleNeedsInputPayload;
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
 * 2. Hard validator execution after executor success or an opted-in failure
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
        status: "failed",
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
      if (
        options.validator &&
        exec.errorCode !== undefined &&
        options.recoverOnErrorCodes?.includes(exec.errorCode)
      ) {
        try {
          const validation = await options.validator.validate({
            task: options.task,
            attempt,
            workerDir: options.workerDir,
            outputDir: options.outputDir,
            rawText: exec.rawText,
            parsedJson: exec.parsedJson,
            stagedAttachments: attachments,
          });
          if (validation.ok === true && !validation.needsInput) {
            return {
              ok: true,
              status: "completed",
              recoveredFromFailure: true,
              recoveredErrorCode: exec.errorCode,
              attempts: attempt,
              durationMs: Math.round(performance.now() - started),
              artifact: validation.artifact,
              rawText: lastRawText,
              parsedJson: lastParsedJson,
              audit: lastAudit,
              validationIssues: [
                ...validation.blockingIssues,
                ...(validation.warnings ?? []),
                `Recovered valid staged output after executor failure (${exec.errorCode}): ${exec.error ?? "executor error"}`,
              ],
            };
          }
        } catch {
          // Keep the original executor failure if recovery validation throws.
        }
      }
      return {
        ok: false,
        status: "failed",
        attempts: attempt,
        durationMs: Math.round(performance.now() - started),
        rawText: lastRawText,
        parsedJson: lastParsedJson,
        audit: lastAudit,
        validationIssues: lastValidationIssues,
        error: exec.error ?? "Role executor failed.",
      };
    }

    const needsInput = detectRoleNeedsInput(options.outputDir, exec.parsedJson);
    if (needsInput) {
      return {
        ok: false,
        status: "needs_input",
        needsInput,
        attempts: attempt,
        durationMs: Math.round(performance.now() - started),
        rawText: lastRawText,
        parsedJson: lastParsedJson,
        audit: lastAudit,
        validationIssues: [],
        error: needsInput.summary,
      };
    }

    if (!options.validator) {
      return {
        ok: true,
        status: "completed",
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

    if (validation.needsInput) {
      return {
        ok: false,
        status: "needs_input",
        needsInput: validation.needsInput,
        attempts: attempt,
        durationMs: Math.round(performance.now() - started),
        rawText: lastRawText,
        parsedJson: lastParsedJson,
        audit: lastAudit,
        validationIssues: [...validation.blockingIssues, ...(validation.warnings ?? [])],
        error: validation.needsInput.summary,
      };
    }

    lastValidationIssues = [...validation.blockingIssues, ...(validation.warnings ?? [])];
    if (validation.ok) {
      return {
        ok: true,
        status: "completed",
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
        status: "failed",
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

    if (options.buildRepairPrompt) {
      prompt = options.buildRepairPrompt({
        attempt,
        maxAttempts,
        basePrompt: options.basePrompt,
        blockingIssues: validation.blockingIssues,
        repairPromptHint: validation.repairPromptHint,
        outputDir: options.outputDir,
        previousRawText: lastRawText,
      });
    } else if (options.compactRepairPrompt !== false && options.basePrompt.length > 800) {
      const firstLine = options.basePrompt.trim().split(/\r?\n/, 1)[0]?.slice(0, 240) ?? "";
      prompt = [
        firstLine ? `Task context: ${firstLine}` : undefined,
        `## Repair required (Delta · Attempt ${attempt + 1}/${maxAttempts})`,
        "Do NOT re-read unrelated rules; full static instructions remain in TASK_BRIEF.md and context/. Fix ONLY the blocking issues below in your staged output and overwrite the target output file(s).",
        ...validation.blockingIssues.map((issue) => `- ${issue}`),
        validation.repairPromptHint,
      ]
        .filter(Boolean)
        .join("\n\n");
    } else {
      prompt = [
        options.basePrompt,
        `## Repair required (Attempt ${attempt + 1}/${maxAttempts})`,
        ...validation.blockingIssues.map((issue) => `- ${issue}`),
        validation.repairPromptHint,
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    attachments =
      validation.repairAttachmentsOnly === true && (validation.repairAttachments?.length ?? 0) > 0
        ? [...new Set(validation.repairAttachments)]
        : [...new Set([...options.initialAttachments, ...(validation.repairAttachments ?? [])])];
  }

  return {
    ok: false,
    status: "failed",
    attempts: maxAttempts,
    durationMs: Math.round(performance.now() - started),
    audit: lastAudit,
    validationIssues: lastValidationIssues,
    error: "Role output failed validation.",
  };
}
