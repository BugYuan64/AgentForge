import { z } from "zod";
import { DomainPatchOperationSchema } from "./creation.js";
import { EntityIdSchema, Sha256Schema } from "./ids.js";

export const ArtifactStatusSchema = z.enum([
  "staged",
  "candidate",
  "verified",
  "recorded",
  "accepted",
  "rejected",
  "superseded",
  "conflict",
]);
export type ArtifactStatus = z.infer<typeof ArtifactStatusSchema>;

export const ArtifactSchema = z.object({
  id: EntityIdSchema,
  projectId: EntityIdSchema,
  kind: z.string().min(1).max(64),
  filename: z.string().min(1).max(180),
  relativePath: z.string().min(1).max(300),
  casRelativePath: z.string().min(1).max(300),
  sha256: Sha256Schema,
  size: z.number().int().nonnegative(),
  mimeType: z.string().max(120).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  producerTaskId: EntityIdSchema.optional(),
  producerAttemptId: EntityIdSchema.optional(),
  planId: EntityIdSchema.optional(),
  planRevision: z.number().int().min(1).optional(),
  inputArtifactHashes: z.record(z.string(), Sha256Schema).default({}),
  sourceMode: z.enum(["planned", "direct"]).default("planned"),
  status: ArtifactStatusSchema.default("candidate"),
  verified: z.boolean().default(false),
  supersedesArtifactId: EntityIdSchema.optional(),
  decisionNote: z.string().max(400).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const StagedOutputFileSchema = z.object({
  stagedRelativePath: z.string().min(1).max(260),
  kind: z.string().min(1).max(64),
  filename: z.string().min(1).max(180).optional(),
  targetRelativePath: z.string().min(1).max(260).optional(),
  mimeType: z.string().max(120).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type StagedOutputFile = z.infer<typeof StagedOutputFileSchema>;

export const WorkerSubmissionSchema = z.object({
  attemptId: EntityIdSchema,
  taskId: EntityIdSchema,
  summary: z.string().max(1000).default(""),
  outputs: z.array(StagedOutputFileSchema).default([]),
  patches: z.array(DomainPatchOperationSchema).default([]),
  selfChecks: z
    .array(
      z.object({
        name: z.string().min(1).max(80),
        passed: z.boolean(),
        detail: z.string().max(400).default(""),
      }),
    )
    .default([]),
});
export type WorkerSubmission = z.infer<typeof WorkerSubmissionSchema>;
