import { z } from "zod";
import { EntityIdSchema } from "./ids.js";
import { CreationModeSchema } from "./workflowNode.js";

export const WorkspaceKindSchema = z.enum([
  "video",
  "image",
  "media",
  "modeling",
  "game",
  "custom",
]);
export type WorkspaceKind = z.infer<typeof WorkspaceKindSchema>;

export const CreationProjectStatusSchema = z.enum(["active", "paused", "completed", "archived"]);
export type CreationProjectStatus = z.infer<typeof CreationProjectStatusSchema>;

export const WorkspaceRefSchema = z.object({
  kind: WorkspaceKindSchema,
  workspaceId: EntityIdSchema,
  rootRelativePath: z.string().min(1).max(260),
  revision: z.number().int().min(1).default(1),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type WorkspaceRef = z.infer<typeof WorkspaceRefSchema>;

export const DeliverableSpecSchema = z.object({
  id: EntityIdSchema,
  title: z.string().min(1).max(120),
  kind: z.string().min(1).max(64),
  description: z.string().max(400).default(""),
  required: z.boolean().default(true),
  selectedArtifactId: EntityIdSchema.optional(),
  acceptedAt: z.string().optional(),
  acceptedBy: z.string().max(80).optional(),
});
export type DeliverableSpec = z.infer<typeof DeliverableSpecSchema>;

export const CreationProjectSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  id: EntityIdSchema,
  name: z.string().min(1).max(120),
  goal: z.string().min(1).max(2000),
  workspaceKinds: z.array(WorkspaceKindSchema).min(1),
  workspaceRefs: z.array(WorkspaceRefSchema).default([]),
  deliverables: z.array(DeliverableSpecSchema).default([]),
  planRefs: z.array(EntityIdSchema).default([]),
  activePlanId: EntityIdSchema.optional(),
  activeRunId: EntityIdSchema.optional(),
  revision: z.number().int().min(1).default(1),
  status: CreationProjectStatusSchema.default("active"),
  creationMode: CreationModeSchema.optional(),
  /** Absolute path to the user's project working directory where build artifacts and deliverables live. */
  projectDir: z.string().min(1).max(500).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CreationProject = z.infer<typeof CreationProjectSchema>;

export const DomainPatchOperationSchema = z.object({
  workspaceKind: WorkspaceKindSchema,
  workspaceId: EntityIdSchema,
  patchKind: z.string().min(1).max(80),
  baseRevision: z.number().int().min(1),
  payload: z.record(z.string(), z.unknown()),
  summary: z.string().max(300).default(""),
});
export type DomainPatchOperation = z.infer<typeof DomainPatchOperationSchema>;

export const DomainPatchConflictSchema = z.object({
  code: z.enum(["revision_conflict", "schema_invalid", "unsupported_patch", "scope_violation"]),
  workspaceKind: WorkspaceKindSchema,
  workspaceId: EntityIdSchema,
  expectedRevision: z.number().int().min(1),
  actualRevision: z.number().int().min(1),
  message: z.string().min(1),
  details: z.record(z.string(), z.unknown()).default({}),
});
export type DomainPatchConflict = z.infer<typeof DomainPatchConflictSchema>;

export const DomainPatchResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    workspaceKind: WorkspaceKindSchema,
    workspaceId: EntityIdSchema,
    newRevision: z.number().int().min(1),
    changedPaths: z.array(z.string()).default([]),
    summary: z.string().default(""),
  }),
  z.object({
    ok: z.literal(false),
    conflict: DomainPatchConflictSchema,
  }),
]);
export type DomainPatchResult = z.infer<typeof DomainPatchResultSchema>;

export const WorkspaceCommitStatusSchema = z.enum(["pending", "committed", "rolled_back"]);
export type WorkspaceCommitStatus = z.infer<typeof WorkspaceCommitStatusSchema>;

export const WorkspaceCommitRecordSchema = z.object({
  commitId: EntityIdSchema,
  projectId: EntityIdSchema,
  workspaceKind: WorkspaceKindSchema,
  workspaceId: EntityIdSchema,
  attemptId: EntityIdSchema.optional(),
  ownerId: z.string().min(1).max(120),
  baseRevision: z.number().int().min(1),
  targetRevision: z.number().int().min(1).optional(),
  status: WorkspaceCommitStatusSchema,
  backupRelativePath: z.string().min(1).max(300).optional(),
  patchesCount: z.number().int().min(0).default(0),
  error: z.string().max(500).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkspaceCommitRecord = z.infer<typeof WorkspaceCommitRecordSchema>;

export type DomainPatchBatchResult =
  | {
      ok: true;
      commitId: string;
      results: Extract<DomainPatchResult, { ok: true }>[];
      finalRevisions: Record<string, number>;
    }
  | {
      ok: false;
      commitId: string;
      conflict: DomainPatchConflict;
      failedPatchIndex: number;
      rolledBack: boolean;
    };
