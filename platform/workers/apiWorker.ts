import fs from "node:fs";
import path from "node:path";
import { type WorkerSubmission, WorkerSubmissionSchema } from "../contracts/index.js";
import { resolveContainedPlatformPath } from "../core/paths.js";
import type { TaskAttemptBundle } from "../orchestration/bundleBuilder.js";
import type { ScheduledWorkUnit } from "../orchestration/scheduler.js";
import { auditWorkerRun, type WorkerAuditSummary } from "./audit.js";

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function writeStagedFiles(
  stagingDir: string,
  files: Array<{ relativePath: string; contentText?: string; contentBase64?: string }>,
): string[] {
  const written: string[] = [];
  for (const file of files) {
    const target = resolveContainedPlatformPath(stagingDir, file.relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (typeof file.contentBase64 === "string") {
      fs.writeFileSync(target, Buffer.from(file.contentBase64, "base64"));
    } else {
      fs.writeFileSync(target, file.contentText ?? "", "utf8");
    }
    written.push(path.posix.join("staging", file.relativePath.replaceAll("\\", "/")));
  }
  return written;
}

function writeSubmissionFile(workDir: string, submission: WorkerSubmission): void {
  const target = resolveContainedPlatformPath(workDir, "submission.json");
  fs.writeFileSync(target, `${JSON.stringify(submission, null, 2)}\n`, "utf8");
}

function resolveApiKey(): { envName: string; key: string } | undefined {
  for (const envName of [
    "AGENTFORGE_API_KEY",
    "VIDEOCREATOR_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
  ]) {
    const key = process.env[envName]?.trim();
    if (key) return { envName, key };
  }
  return undefined;
}

function extractUsageTokens(usage: unknown): {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
} {
  const obj =
    usage && typeof usage === "object" && !Array.isArray(usage)
      ? (usage as Record<string, unknown>)
      : undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);
  const promptDetails =
    obj?.prompt_tokens_details && typeof obj.prompt_tokens_details === "object"
      ? (obj.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const completionDetails =
    obj?.completion_tokens_details && typeof obj.completion_tokens_details === "object"
      ? (obj.completion_tokens_details as Record<string, unknown>)
      : undefined;
  return {
    inputTokens: num(obj?.prompt_tokens ?? obj?.input_tokens),
    cachedInputTokens: num(promptDetails?.cached_tokens ?? obj?.cache_read_input_tokens),
    outputTokens: num(obj?.completion_tokens ?? obj?.output_tokens),
    reasoningTokens: num(completionDetails?.reasoning_tokens ?? obj?.reasoning_tokens),
  };
}

export async function executePlatformApiWorker(input: {
  unit: ScheduledWorkUnit;
  bundle: TaskAttemptBundle;
  signal: AbortSignal;
}): Promise<{ submission: WorkerSubmission; logs: string; audit: WorkerAuditSummary }> {
  const started = performance.now();
  const { unit, bundle, signal } = input;
  signal.throwIfAborted();

  const resolved = resolveApiKey();
  if (!resolved) {
    throw new Error(
      "Platform builtin-api worker requires AGENTFORGE_API_KEY, VIDEOCREATOR_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY.",
    );
  }

  const anthropic = resolved.envName === "ANTHROPIC_API_KEY";
  const baseUrl = normalizeBaseUrl(
    process.env.AGENTFORGE_API_BASE_URL ??
      process.env.VIDEOCREATOR_API_BASE_URL ??
      (anthropic
        ? "https://api.anthropic.com/v1"
        : (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1")),
  );
  const requestedModel = unit.task.executorPolicy.model?.trim();
  const model =
    (requestedModel && requestedModel.toLowerCase() !== "inherit" ? requestedModel : undefined) ??
    process.env.AGENTFORGE_API_MODEL ??
    process.env.VIDEOCREATOR_API_MODEL ??
    (anthropic ? "claude-sonnet-4-6" : "gpt-4o-mini");

  const contract = fs.readFileSync(bundle.contractPath, "utf8");
  const prompt = [
    "You are an isolated stateless task worker. Complete the task described in the contract below.",
    "Respond with a single JSON object matching WorkerSubmissionSchema:",
    `{"attemptId":${JSON.stringify(unit.attempt.attemptId)},"taskId":${JSON.stringify(unit.task.id)},"summary":"...","outputs":[{"stagedRelativePath":"...","kind":"...","filename":"...","metadata":{}}],"patches":[],"selfChecks":[],"stagedFiles":[{"relativePath":"...","contentText":"..."}]}`,
    "If you declare entries in outputs, provide their file contents in stagedFiles (contentText or contentBase64).",
    "",
    contract,
  ].join("\n");

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${resolved.key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: prompt }],
    }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Platform builtin-api completion failed (HTTP ${response.status})`);
  }

  const body = (await response.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: unknown;
  };
  const rawContent = body.choices?.[0]?.message?.content;
  const parsedRaw: unknown =
    typeof rawContent === "string"
      ? JSON.parse(rawContent.trim().replace(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i, "$1"))
      : rawContent;
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    throw new Error("Platform builtin-api worker returned a non-object JSON payload");
  }
  const obj = parsedRaw as Record<string, unknown>;
  const changedFiles: string[] = [];
  if (Array.isArray(obj.stagedFiles)) {
    const files = obj.stagedFiles.filter(
      (entry): entry is { relativePath: string; contentText?: string; contentBase64?: string } =>
        Boolean(entry && typeof entry === "object" && typeof entry.relativePath === "string"),
    );
    changedFiles.push(...writeStagedFiles(bundle.stagingDir, files));
  }

  const submission = WorkerSubmissionSchema.parse({
    attemptId: unit.attempt.attemptId,
    taskId: unit.task.id,
    summary: typeof obj.summary === "string" ? obj.summary : "",
    outputs: Array.isArray(obj.outputs) ? obj.outputs : [],
    patches: Array.isArray(obj.patches) ? obj.patches : [],
    selfChecks: Array.isArray(obj.selfChecks) ? obj.selfChecks : [],
  });
  writeSubmissionFile(bundle.workDir, submission);
  changedFiles.push("submission.json");

  const durationMs = performance.now() - started;
  const audit: WorkerAuditSummary = {
    ...auditWorkerRun({
      kind: "builtin_api",
      stdout: typeof rawContent === "string" ? rawContent : JSON.stringify(parsedRaw),
      exitCode: 0,
      durationMs,
      changedFiles,
      allowedWritePrefixes: ["staging", "submission.json"],
    }),
    ...extractUsageTokens(body.usage),
  };
  const logs = `[builtin-api]\nmodel=${model}\n[audit]\n${JSON.stringify(audit)}\n`;
  return { submission, logs, audit };
}

export async function executePlatformDeterministicWorker(input: {
  unit: ScheduledWorkUnit;
  bundle: TaskAttemptBundle;
}): Promise<{ submission: WorkerSubmission; logs: string; audit: WorkerAuditSummary }> {
  const started = performance.now();
  const { unit, bundle } = input;
  const changedFiles: string[] = [];

  const stagedMap = unit.task.parameters._deterministicStagedFiles;
  if (stagedMap && typeof stagedMap === "object" && !Array.isArray(stagedMap)) {
    const files = Object.entries(stagedMap as Record<string, unknown>).map(
      ([relativePath, value]) => ({
        relativePath,
        contentText: typeof value === "string" ? value : JSON.stringify(value, null, 2),
      }),
    );
    changedFiles.push(...writeStagedFiles(bundle.stagingDir, files));
  }

  const customSubmission = unit.task.parameters._deterministicSubmission;
  const submission = WorkerSubmissionSchema.parse(
    customSubmission && typeof customSubmission === "object"
      ? {
          attemptId: unit.attempt.attemptId,
          taskId: unit.task.id,
          ...(customSubmission as Record<string, unknown>),
        }
      : {
          attemptId: unit.attempt.attemptId,
          taskId: unit.task.id,
          summary: `Deterministic local execution completed for task ${unit.task.id}`,
          outputs: [],
          patches: [],
          selfChecks: [],
        },
  );
  writeSubmissionFile(bundle.workDir, submission);
  changedFiles.push("submission.json");

  const durationMs = performance.now() - started;
  const audit = auditWorkerRun({
    kind: "deterministic_local",
    stdout: "",
    exitCode: 0,
    durationMs,
    changedFiles,
    allowedWritePrefixes: ["staging", "submission.json"],
  });
  const logs = `[deterministic-local]\ntask=${unit.task.id}\n[audit]\n${JSON.stringify(audit)}\n`;
  return { submission, logs, audit };
}
