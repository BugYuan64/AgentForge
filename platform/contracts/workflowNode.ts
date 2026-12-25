import { z } from "zod";
import { CapabilityNameSchema, EntityIdSchema } from "./ids.js";

export const CreationModeSchema = z.enum(["direct_generate", "guided_debug"]);
export type CreationMode = z.infer<typeof CreationModeSchema>;

export const CREATION_MODE_ADVISORY =
  "creationMode was not specified. Ask the user to choose 'direct_generate' (autonomous selection across enabled resources and end-to-end delivery) or 'guided_debug' (plan workflow first and confirm options at each controllable decision node) before full production." as const;

export const ENGINE_SELECTION_POLICY = "single_engine_per_workspace_confirm_with_user" as const;

export const WorkflowNodeDomainSchema = z.enum([
  "video",
  "image",
  "modeling",
  "game",
  "cross_domain",
]);
export type WorkflowNodeDomain = z.infer<typeof WorkflowNodeDomainSchema>;

export const WorkflowNodeStageSchema = z.enum([
  "ideation",
  "setup",
  "reference",
  "authoring",
  "audio",
  "preview",
  "render",
  "qc",
  "delivery",
]);
export type WorkflowNodeStage = z.infer<typeof WorkflowNodeStageSchema>;

export const WorkflowNodeKindSchema = z.enum(["decision_gate", "task", "hybrid"]);
export type WorkflowNodeKind = z.infer<typeof WorkflowNodeKindSchema>;

export const WorkflowOptionSourceSchema = z.enum([
  "proposals_bundle",
  "resource_pool",
  "artifact_review",
  "custom_choices",
]);
export type WorkflowOptionSource = z.infer<typeof WorkflowOptionSourceSchema>;

export const WorkflowAutoStrategySchema = z.enum([
  "recommended_proposal",
  "highest_priority_enabled",
  "first_enabled",
  "auto_approve_if_qc_pass",
  "use_default_option",
]);
export type WorkflowAutoStrategy = z.infer<typeof WorkflowAutoStrategySchema>;

export const ControlGateStatusSchema = z.enum(["pending", "approved", "auto_resolved", "skipped"]);
export type ControlGateStatus = z.infer<typeof ControlGateStatusSchema>;

export const ControlGateOptionSchema = z.object({
  id: z.string().min(1).max(120),
  label: z.string().min(1).max(160),
  description: z.string().max(400).optional(),
  poolKey: z.string().min(1).max(64).optional(),
  resourceId: z.string().min(1).max(64).optional(),
  providerId: EntityIdSchema.optional(),
  adapterId: EntityIdSchema.optional(),
  skillId: z.string().min(1).max(64).optional(),
  recommended: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type ControlGateOption = z.infer<typeof ControlGateOptionSchema>;

export const ControlGateTagQuerySchema = z.object({
  allTags: z.array(z.string().min(1).max(80)).optional(),
  anyTags: z.array(z.string().min(1).max(80)).optional(),
  noneTags: z.array(z.string().min(1).max(80)).optional(),
  adapterIds: z.array(z.string().min(1).max(80)).optional(),
  onlyEnabled: z.boolean().optional(),
});
export type ControlGateTagQuery = z.infer<typeof ControlGateTagQuerySchema>;

export const WorkflowNodeControlGateSpecSchema = z.object({
  optionSource: WorkflowOptionSourceSchema,
  poolKey: z.string().min(1).max(64).optional(),
  toolCategory: z.string().min(1).max(64).optional(),
  tagQuery: ControlGateTagQuerySchema.optional(),
  selectionCardinality: z.enum(["single", "multi"]).default("single"),
  autoStrategy: WorkflowAutoStrategySchema.default("highest_priority_enabled"),
  promptHint: z.string().max(300).optional(),
  defaultOptions: z.array(ControlGateOptionSchema).optional(),
});
export type WorkflowNodeControlGateSpec = z.infer<typeof WorkflowNodeControlGateSpecSchema>;

export const TaskControlGateSchema = z.object({
  controllable: z.boolean().default(true),
  nodeTypeId: EntityIdSchema.optional(),
  optionSource: WorkflowOptionSourceSchema.default("custom_choices"),
  poolKey: z.string().min(1).max(64).optional(),
  toolCategory: z.string().min(1).max(64).optional(),
  tagQuery: ControlGateTagQuerySchema.optional(),
  selectionCardinality: z.enum(["single", "multi"]).default("single"),
  autoStrategy: WorkflowAutoStrategySchema.default("highest_priority_enabled"),
  promptHint: z.string().max(300).optional(),
  status: ControlGateStatusSchema.default("pending"),
  options: z.array(ControlGateOptionSchema).default([]),
  selectedOptionIds: z.array(z.string().min(1).max(120)).default([]),
  userNotes: z.string().max(600).optional(),
  resolvedAt: z.string().optional(),
  resolvedBy: z.string().max(80).optional(),
});
export type TaskControlGate = z.infer<typeof TaskControlGateSchema>;
export type TaskControlGateInput = z.input<typeof TaskControlGateSchema>;

export const WorkflowNodeDefinitionSchema = z
  .object({
    id: EntityIdSchema,
    name: z.string().min(1).max(120),
    description: z.string().max(500).default(""),
    domain: WorkflowNodeDomainSchema,
    stage: WorkflowNodeStageSchema,
    enabled: z.boolean().default(true),
    kind: WorkflowNodeKindSchema,
    controllable: z.boolean().default(false),
    controlGate: WorkflowNodeControlGateSpecSchema.optional(),
    capability: CapabilityNameSchema.optional(),
    resourceSetId: EntityIdSchema.optional(),
    requiredPools: z.array(z.string().min(1).max(64)).default([]),
    defaultSkills: z.array(z.string().min(1).max(64)).default([]),
    inputKinds: z.array(z.string().min(1).max(64)).default([]),
    outputKinds: z.array(z.string().min(1).max(64)).default([]),
    defaultBudget: z
      .object({
        timeoutSec: z.number().int().min(5).max(3600).default(300),
        maxAttempts: z.number().int().min(1).max(10).default(2),
      })
      .optional(),
    tags: z.array(z.string().min(1).max(64)).default([]),
    source: z.enum(["builtin", "local_override", "runtime_plugin"]).default("builtin"),
  })
  .superRefine((node, ctx) => {
    if (node.controllable && !node.controlGate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["controlGate"],
        message: `Controllable workflow node '${node.id}' must define a controlGate specification`,
      });
    }
  });
export type WorkflowNodeDefinition = z.infer<typeof WorkflowNodeDefinitionSchema>;
export type WorkflowNodeDefinitionInput = z.input<typeof WorkflowNodeDefinitionSchema>;

export const WorkflowNodeOverrideEntrySchema = z.object({
  id: EntityIdSchema,
  enabled: z.boolean().optional(),
  controllable: z.boolean().optional(),
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(500).optional(),
  controlGate: WorkflowNodeControlGateSpecSchema.optional(),
  defaultSkills: z.array(z.string().min(1).max(64)).optional(),
  tags: z.array(z.string().min(1).max(64)).optional(),
  $remove: z.boolean().optional(),
});
export type WorkflowNodeOverrideEntry = z.infer<typeof WorkflowNodeOverrideEntrySchema>;

export const WorkflowNodeOverrideFileSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  nodes: z.array(WorkflowNodeDefinitionSchema).default([]),
  overrides: z.array(WorkflowNodeOverrideEntrySchema).default([]),
});
export type WorkflowNodeOverrideFile = z.infer<typeof WorkflowNodeOverrideFileSchema>;

export const GameEngineDescriptorSchema = z.object({
  engineId: EntityIdSchema,
  toolId: EntityIdSchema,
  name: z.string().min(1).max(120),
  enabled: z.boolean(),
  available: z.boolean(),
  adapterId: EntityIdSchema,
  skillId: z.string().min(1).max(64),
  resourceSetIds: z.array(EntityIdSchema).default([]),
  addonToolIds: z.array(EntityIdSchema).default([]),
  planTemplateIds: z.array(EntityIdSchema).default([]),
  detail: z.string().max(400).optional(),
  notes: z.string().max(400).optional(),
});
export type GameEngineDescriptor = z.infer<typeof GameEngineDescriptorSchema>;

export const WorkflowNodeEnableChangeSchema = z.object({
  category: z.literal("workflowNodes"),
  id: z.string().min(1),
  action: z.enum(["toggled", "added_enabled", "removed"]),
  previousEnabled: z.boolean().nullable(),
  requestedEnabled: z.boolean().nullable(),
});
export type WorkflowNodeEnableChange = z.infer<typeof WorkflowNodeEnableChangeSchema>;

export class WorkflowNodeEnableApprovalError extends Error {
  readonly code = "RESOURCE_ENABLE_APPROVAL_REQUIRED" as const;

  constructor(
    readonly pendingApproval: WorkflowNodeEnableChange[],
    message?: string,
  ) {
    const summary = pendingApproval
      .map(
        (item) =>
          `${item.category}.${item.id} (${String(item.previousEnabled)} -> ${String(item.requestedEnabled)})`,
      )
      .join(", ");
    super(
      message ??
        `Modifying workflow node 'enabled' flags requires explicit user approval (${summary}). Ask the user first; only pass userApprovedEnableToggle=true with approvalNote after explicit user confirmation.`,
    );
    this.name = "WorkflowNodeEnableApprovalError";
  }
}
