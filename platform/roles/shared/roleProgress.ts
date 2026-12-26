import path from "node:path";

function sanitizeLogToken(raw: string, fallback = "exec"): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  return cleaned || fallback;
}

export function buildRoleStreamLogPath(
  workerDir: string,
  attempt: number,
  executorId: string,
): string {
  return path.join(
    workerDir,
    "logs",
    `attempt-${attempt}-${sanitizeLogToken(executorId, "executor")}.jsonl`,
  );
}

/**
 * Emits compact single-line progress events to stderr for external CLI / MCP callers
 * without polluting stdout JSON envelopes or Vitest output.
 */
export function emitRoleProgress(
  role: "director" | "visual_reviewer" | "worker",
  stage: "start" | "heartbeat" | "fallback" | "done" | "failed",
  fields: Record<string, string | number | boolean | undefined>,
): void {
  if (process.env.AGENTFORGE_ROLE_PROGRESS === "0") return;
  if (process.env.VITEST && process.env.AGENTFORGE_ROLE_PROGRESS !== "1") return;
  const pairs = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${String(v).replace(/\s+/g, " ").slice(0, 180)}`);
  process.stderr.write(`[agentforge:${role}] ${stage} ${pairs.join(" ")}\n`);
}

/**
 * Starts a low-overhead periodic stderr heartbeat (`unref()`-ed so it never keeps
 * Node alive) during long-running external CLI role executions.
 */
export function startRoleHeartbeat(
  role: "director" | "visual_reviewer" | "worker",
  fields: Record<string, string | number | boolean | undefined>,
  intervalMs = 30_000,
): () => void {
  if (
    intervalMs <= 0 ||
    process.env.AGENTFORGE_ROLE_PROGRESS === "0" ||
    (process.env.VITEST && process.env.AGENTFORGE_ROLE_PROGRESS !== "1")
  ) {
    return () => {};
  }
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const elapsedSec = Math.round((Date.now() - startedAt) / 1_000);
    emitRoleProgress(role, "heartbeat", { ...fields, elapsedSec });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
