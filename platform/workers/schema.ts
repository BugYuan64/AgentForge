import { z } from "zod";

const count = z.number().int().nonnegative();

export const WorkerAuditSummarySchema = z.object({
  exitCode: z.number().int().nullable(),
  durationMs: z.number().finite().nonnegative(),
  inputTokens: count,
  cachedInputTokens: count,
  outputTokens: count,
  reasoningTokens: count,
  commandCount: count,
  failedCommandCount: count,
  mcpCallCount: count,
  suspiciousHits: z.array(z.string()),
  changedFiles: z.array(z.string()),
});
export type WorkerAuditSummary = z.infer<typeof WorkerAuditSummarySchema>;
