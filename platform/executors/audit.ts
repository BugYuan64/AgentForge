import fs from "node:fs";
import path from "node:path";
import { type WorkerAuditSummary, WorkerAuditSummarySchema } from "./schema.js";

export { type WorkerAuditSummary, WorkerAuditSummarySchema };

type WorkDirFiles = Map<string, { size: number; mtimeMs: number }>;

/** Record regular files only, without following links into other directories. */
export function snapshotWorkDirFiles(rootDir: string): WorkDirFiles {
  const files: WorkDirFiles = new Map();
  function visit(relativeDir: string): void {
    const directory = path.join(rootDir, relativeDir);
    for (const name of fs.readdirSync(directory)) {
      if (name === ".git" || name === "node_modules") continue;
      const relative = path.posix.join(relativeDir, name);
      const stat = fs.lstatSync(path.join(directory, name), { throwIfNoEntry: false });
      if (stat?.isDirectory()) visit(relative);
      else if (stat?.isFile()) files.set(relative, { size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  visit("");
  return files;
}

export function diffWorkDirFiles(before: WorkDirFiles, rootDir: string): string[] {
  const changed: string[] = [];
  for (const [file, current] of snapshotWorkDirFiles(rootDir)) {
    const previous = before.get(file);
    if (!previous || previous.size !== current.size || previous.mtimeMs !== current.mtimeMs) {
      changed.push(file);
    }
  }
  return changed.sort();
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function parseEvent(text: string): JsonObject | undefined {
  try {
    return asObject(JSON.parse(text));
  } catch {
    // CLI diagnostics and truncated events must not discard other completed events.
    return undefined;
  }
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function addUsage(summary: WorkerAuditSummary, usage?: JsonObject): void {
  if (!usage) return;
  summary.inputTokens += tokens(usage.input_tokens ?? usage.inputTokens ?? usage.promptTokenCount);
  summary.cachedInputTokens += tokens(
    usage.cached_input_tokens ??
      usage.cache_read_input_tokens ??
      usage.cachedInputTokens ??
      usage.cachedContentTokenCount,
  );
  summary.outputTokens += tokens(
    usage.output_tokens ?? usage.outputTokens ?? usage.candidatesTokenCount,
  );
  summary.reasoningTokens += tokens(
    usage.reasoning_output_tokens ??
      usage.reasoning_tokens ??
      usage.reasoningTokens ??
      usage.thoughtsTokenCount,
  );
}

const browser =
  /\b(?:chrome|chromium|msedge|firefox|brave|playwright|puppeteer)\b|--(?:headless|remote-debugging-port)\b/i;
const server =
  /\b(?:http[.-]server|createServer|vite(?!\s+(?:build|optimize)\b)|next\s+(?:dev|start)|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview)|npx\s+serve|uvicorn|node\s+\S*server\.[cm]?js)\b/i;
const externalToolchains =
  /(?:AppData|LOCALAPPDATA|pnpm[\\/]store|Microsoft VS Code).*?(?:typescript|node_modules|react)/is;

function auditCommand(command: string, hits: Set<string>): void {
  if (/MEMORY\.md|memories-logs|memory-and-audit/i.test(command))
    hits.add("access:memory_or_audit");
  if (browser.test(command) || server.test(command)) hits.add("spawn:browser_or_server");
  if (externalToolchains.test(command)) hits.add("scan:external_toolchains");
}

function auditCodexEvent(
  event: JsonObject,
  summary: WorkerAuditSummary,
  allowedMcpIds: Set<string>,
  hits: Set<string>,
): void {
  if (event.type === "turn.completed") addUsage(summary, asObject(event.usage));
  if (event.type !== "item.completed") return;
  const item = asObject(event.item);
  if (item?.type === "command_execution") {
    summary.commandCount++;
    if (item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0)) {
      summary.failedCommandCount++;
    }
    if (typeof item.command === "string") auditCommand(item.command, hits);
  } else if (item?.type === "mcp_tool_call") {
    summary.mcpCallCount++;
    const serverId = typeof item.server === "string" ? item.server : "unknown";
    const tool = typeof item.tool === "string" ? item.tool : "unknown";
    if (!allowedMcpIds.has(serverId)) hits.add(`unexpected_mcp:${serverId}/${tool}`);
  }
}

const CLAUDE_INTERACTIVE_TOOL_NAMES = new Set([
  "AskUserQuestion",
  "request_user_input",
  "EnterPlanMode",
  "ExitPlanMode",
]);

function auditClaudeOutput(
  stdout: string,
  summary: WorkerAuditSummary,
  allowedMcpIds: Set<string>,
  hits: Set<string>,
): void {
  const trimmed = stdout.trim();
  const envelope = parseEvent(trimmed);
  const legacyResult = asObject(envelope?.result);
  let resultUsage =
    envelope?.type === "assistant"
      ? undefined
      : (asObject(envelope?.usage) ?? asObject(legacyResult?.usage));
  const assistantUsages: JsonObject[] = [];
  for (const line of envelope ? [trimmed] : trimmed.split(/\r?\n/)) {
    const event = envelope ?? parseEvent(line.trim());
    if (event?.type === "result") {
      resultUsage = asObject(event.usage);
      if (Array.isArray(event.permission_denials)) {
        for (const entry of event.permission_denials) {
          const obj = asObject(entry);
          const toolName =
            typeof obj?.tool_name === "string"
              ? obj.tool_name
              : typeof obj?.tool === "string"
                ? obj.tool
                : undefined;
          if (toolName?.trim()) hits.add(`permission_denied:${toolName.trim()}`);
        }
      }
      continue;
    }
    if (event?.type !== "assistant") continue;
    const message = asObject(event.message);
    const usage = asObject(message?.usage);
    if (usage) assistantUsages.push(usage);
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      const block = asObject(item);
      if (block?.type !== "tool_use" || typeof block.name !== "string") continue;
      if (CLAUDE_INTERACTIVE_TOOL_NAMES.has(block.name)) {
        hits.add(`interactive_tool:${block.name}`);
      }
      const [, serverId, tool] = /^mcp__(.+?)__(.+)$/.exec(block.name) ?? [];
      if (!serverId || !tool) continue;
      summary.mcpCallCount++;
      if (!allowedMcpIds.has(serverId)) hits.add(`unexpected_mcp:${serverId}/${tool}`);
    }
  }
  for (const usage of resultUsage ? [resultUsage] : assistantUsages) addUsage(summary, usage);
}

function relativePath(raw: string): string | undefined {
  if (!raw || raw.split(/[\\/]/).includes("..")) return undefined;
  const normalized = path.posix.normalize(raw.replaceAll("\\", "/")).replace(/\/$/, "");
  if (!normalized || /^(?:\/|[a-z]:)/i.test(normalized)) return undefined;
  return normalized;
}

export function auditWorkerRun(input: {
  kind: "codex_cli" | "claude_cli" | "agy_cli" | "builtin_api" | "deterministic_local";
  stdout: string;
  stderr?: string;
  exitCode: number | null;
  durationMs: number;
  allowedMcpIds?: string[];
  changedFiles?: string[];
  allowedWritePrefixes?: string[];
}): WorkerAuditSummary {
  const summary: WorkerAuditSummary = {
    exitCode: input.exitCode,
    durationMs: input.durationMs,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    commandCount: 0,
    failedCommandCount: 0,
    mcpCallCount: 0,
    suspiciousHits: [],
    changedFiles: [...(input.changedFiles ?? [])],
  };
  const hits = new Set<string>();
  if (input.kind === "claude_cli") {
    auditClaudeOutput(input.stdout, summary, new Set(input.allowedMcpIds), hits);
  } else if (input.kind === "codex_cli" || input.kind === "agy_cli") {
    const allowed = new Set(input.allowedMcpIds);
    for (const line of input.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const event = parseEvent(line.trim());
      if (!event) continue;
      if (input.kind === "codex_cli") {
        auditCodexEvent(event, summary, allowed, hits);
      } else {
        const result = asObject(event.result);
        addUsage(
          summary,
          asObject(event.usage ?? result?.usage ?? event.usageMetadata ?? result?.usageMetadata) ??
            result ??
            event,
        );
      }
    }
  }
  if (input.allowedWritePrefixes) {
    const prefixes = input.allowedWritePrefixes.map(relativePath).filter((p) => p !== undefined);
    for (const file of summary.changedFiles) {
      const relative = relativePath(file);
      if (
        !relative ||
        !prefixes.some((p) => p === "." || relative === p || relative.startsWith(`${p}/`))
      ) {
        hits.add(`out_of_scope_write:${file}`);
      }
    }
  }
  summary.suspiciousHits = [...hits].sort();
  return summary;
}
