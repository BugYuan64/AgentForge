import { z } from "zod";

export const ProjectLockSchema = z.object({
  projectId: z.string().min(1),
  owner: z.string().min(1),
  acquiredAt: z.string(),
  expiresAt: z.string(),
});
export type ProjectLock = z.infer<typeof ProjectLockSchema>;

export const StreamEventSchema = z.object({
  seq: z.number().int().positive(),
  projectId: z.string().min(1),
  runId: z.string().optional(),
  type: z.string().min(1),
  timestamp: z.string(),
  payload: z.record(z.string(), z.unknown()),
});
export type StreamEvent = z.infer<typeof StreamEventSchema>;
