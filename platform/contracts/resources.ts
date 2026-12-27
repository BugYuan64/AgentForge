import { z } from "zod";
import { WorkspaceKindSchema } from "./creation.js";
import { CapabilityNameSchema, EntityIdSchema } from "./ids.js";

export const ResourceProviderKindSchema = z.enum(["adapter", "worker", "external"]);
export type ResourceProviderKind = z.infer<typeof ResourceProviderKindSchema>;

export const ResourceProviderCostSchema = z.enum(["low", "medium", "high"]);
export type ResourceProviderCost = z.infer<typeof ResourceProviderCostSchema>;

export const ResourceProviderSchema = z.object({
  id: EntityIdSchema,
  resourceSetId: EntityIdSchema,
  name: z.string().min(1).max(120),
  description: z.string().max(500).default(""),
  kind: ResourceProviderKindSchema.default("adapter"),
  adapterId: EntityIdSchema.optional(),
  executorId: EntityIdSchema.optional(),
  features: z.array(z.string().min(1).max(64)).default([]),
  outputKinds: z.array(z.string().min(1).max(64)).min(1),
  requiredTools: z.array(z.string().min(1).max(64)).default([]),
  optionalTools: z.array(z.string().min(1).max(64)).default([]),
  priority: z.number().int().min(0).max(1000).default(100),
  estimatedCost: ResourceProviderCostSchema.default("medium"),
  enabled: z.boolean().default(true),
  notes: z.string().max(600).default(""),
  setupHint: z.string().max(400).optional(),
  quickCapabilities: z.record(z.string(), z.unknown()).optional(),
});
export type ResourceProvider = z.infer<typeof ResourceProviderSchema>;

export const ResourceSetSchema = z
  .object({
    id: EntityIdSchema,
    name: z.string().min(1).max(120),
    description: z.string().max(500).default(""),
    capability: CapabilityNameSchema,
    workspaceKind: WorkspaceKindSchema.optional(),
    providers: z.array(ResourceProviderSchema).min(1),
  })
  .superRefine((set, ctx) => {
    const seen = new Set<string>();
    for (const [index, provider] of set.providers.entries()) {
      if (provider.resourceSetId !== set.id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["providers", index, "resourceSetId"],
          message: `Provider '${provider.id}' must reference resource set '${set.id}'`,
        });
      }
      if (seen.has(provider.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["providers", index, "id"],
          message: `Duplicate provider id '${provider.id}' in resource set '${set.id}'`,
        });
      }
      seen.add(provider.id);
    }
  });
export type ResourceSet = z.infer<typeof ResourceSetSchema>;

export const ResourceCandidateSchema = z.object({
  providerId: EntityIdSchema,
  eligible: z.boolean(),
  rank: z.number().int().nonnegative().optional(),
  score: z.number().finite().optional(),
  reasons: z.array(z.string().min(1).max(200)).default([]),
  missingFeatures: z.array(z.string()).default([]),
  missingTools: z.array(z.string()).default([]),
});
export type ResourceCandidate = z.infer<typeof ResourceCandidateSchema>;

export const ResourceSelectionDecisionSchema = z.object({
  resourceSetId: EntityIdSchema.optional(),
  providerId: EntityIdSchema,
  capability: CapabilityNameSchema,
  requestedProviderId: EntityIdSchema.optional(),
  reasons: z.array(z.string().min(1).max(200)).default([]),
  candidates: z.array(ResourceCandidateSchema).default([]),
});
export type ResourceSelectionDecision = z.infer<typeof ResourceSelectionDecisionSchema>;

export const ResourceSelectionRequestSchema = z.object({
  resourceSetId: EntityIdSchema.optional(),
  requestedProviderId: EntityIdSchema.optional(),
  requiredFeatures: z.array(z.string().min(1).max(64)).default([]),
  preferredProviders: z.array(EntityIdSchema).default([]),
  allowFallback: z.boolean().default(true),
});
export type ResourceSelectionRequest = z.infer<typeof ResourceSelectionRequestSchema>;
