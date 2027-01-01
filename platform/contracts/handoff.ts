import { z } from "zod";
import { EntityIdSchema } from "./ids.js";

export const HANDOFF_SCHEMA_VERSION = "agentforge.handoff.v1" as const;

export const HandoffDomainSchema = z.enum(["image", "video", "modeling", "game", "custom"]);
export type HandoffDomain = z.infer<typeof HandoffDomainSchema>;

export const HandoffAssetKindSchema = z.enum([
  "model_3d",
  "image",
  "video",
  "audio",
  "script",
  "scene",
  "shader",
  "document",
  "archive",
  "other",
]);
export type HandoffAssetKind = z.infer<typeof HandoffAssetKindSchema>;

export const HandoffCheckReceiptSchema = z.object({
  checkerId: z.string().min(1).max(120),
  verdict: z.enum(["passed", "failed", "unavailable"]),
  summary: z.string().max(600).default(""),
  checkedAt: z.string().optional(),
  metrics: z.record(z.string(), z.unknown()).default({}),
});
export type HandoffCheckReceipt = z.infer<typeof HandoffCheckReceiptSchema>;

export const HandoffAssetEntrySchema = z.object({
  id: EntityIdSchema,
  kind: HandoffAssetKindSchema,
  filename: z.string().min(1).max(180),
  relativePath: z.string().min(1).max(260),
  mimeType: z.string().min(1).max(120),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  license: z.string().max(160).optional(),
  provenance: z.string().max(400).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type HandoffAssetEntry = z.infer<typeof HandoffAssetEntrySchema>;

export const HandoffProducerSchema = z.object({
  domain: HandoffDomainSchema,
  projectId: z.string().min(1).max(120),
  toolVersion: z.string().min(1).max(40).default("0.1.0"),
  taskId: z.string().min(1).max(120).optional(),
});
export type HandoffProducer = z.infer<typeof HandoffProducerSchema>;

export const HandoffManifestSchema = z.object({
  schemaVersion: z.literal(HANDOFF_SCHEMA_VERSION).default(HANDOFF_SCHEMA_VERSION),
  bundleId: EntityIdSchema,
  title: z.string().min(1).max(160).optional(),
  notes: z.string().max(1000).optional(),
  createdAt: z.string(),
  producer: HandoffProducerSchema,
  assets: z.array(HandoffAssetEntrySchema).min(1).max(64),
  checks: z.array(HandoffCheckReceiptSchema).max(32).default([]),
});
export type HandoffManifest = z.infer<typeof HandoffManifestSchema>;

/**
 * Optional standardized 3D delivery metadata carried inside `HandoffAssetEntry.metadata`
 * when exporting `model_3d` assets across domains (modeling -> video / game).
 */
export const ModelingHandoffMetadataSchema = z
  .object({
    units: z.enum(["m", "cm", "mm"]).optional(),
    upAxis: z.enum(["Y", "Z"]).optional(),
    bounds: z
      .object({
        min: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
        max: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
      })
      .optional(),
    polycount: z.number().int().nonnegative().optional(),
    animations: z.array(z.string().min(1)).optional(),
    lodPaths: z.array(z.string().min(1)).optional(),
    collisionShape: z.enum(["none", "box", "sphere", "capsule", "convex", "trimesh"]).optional(),
    dracoCompressed: z.boolean().optional(),
    blueprintRelPath: z.string().min(1).optional(),
    bodyMaterialName: z.string().min(1).optional(),
    materialId: z.string().min(1).optional(),
  })
  .passthrough();
export type ModelingHandoffMetadata = z.infer<typeof ModelingHandoffMetadataSchema>;

/**
 * Optional standardized Image delivery metadata carried inside `HandoffAssetEntry.metadata`
 * when exporting `image` assets across domains (image -> video / modeling / game).
 */
export const ImageHandoffMetadataSchema = z
  .object({
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    aspectRatio: z.string().min(1).max(24).optional(),
    dominantColors: z.array(z.string().min(4).max(16)).max(12).optional(),
    suggestedBackgroundHex: z.string().min(4).max(16).optional(),
    suggestedAccentHex: z.string().min(4).max(16).optional(),
    focalRegion: z.string().min(1).max(32).optional(),
    role: z.string().min(1).max(48).optional(),
    providerId: z.string().min(1).max(64).optional(),
    promptHash: z.string().min(8).max(64).optional(),
    seed: z.number().int().optional(),
    styleAnchorId: z.string().min(1).max(80).optional(),
    transparentAlpha: z.boolean().optional(),
    parallaxLayers: z
      .object({
        foreground: z.string().min(1).optional(),
        midground: z.string().min(1).optional(),
        background: z.string().min(1).optional(),
      })
      .optional(),
  })
  .passthrough();
export type ImageHandoffMetadata = z.infer<typeof ImageHandoffMetadataSchema>;

/**
 * Optional standardized Game delivery metadata carried inside `HandoffAssetEntry.metadata`
 * when exporting playable game packages, telemetry, or captures across domains.
 */
export const GameHandoffMetadataSchema = z
  .object({
    engineId: z.string().min(1).max(64).optional(),
    dimension: z.enum(["2d", "3d"]).optional(),
    targetPlatforms: z.array(z.string().min(1).max(48)).max(8).optional(),
    viewportSize: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
    bundleBytes: z.number().int().nonnegative().optional(),
    offlineClean: z.boolean().optional(),
    playtestPassed: z.boolean().optional(),
    qcPassed: z.boolean().optional(),
    visualReviewVerdict: z.enum(["approve", "revise", "needs_brain_visual_review"]).optional(),
    gameScorecard: z.record(z.string(), z.number().min(0).max(10)).optional(),
    contentHash: z.string().min(8).max(64).optional(),
  })
  .passthrough();
export type GameHandoffMetadata = z.infer<typeof GameHandoffMetadataSchema>;
