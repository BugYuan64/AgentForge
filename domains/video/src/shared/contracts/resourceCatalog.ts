import { z } from "zod";
import { CreativeDomainSchema } from "../../../../../platform/contracts/proposals.js";

export const ResourceDomainSchema = CreativeDomainSchema;
export type ResourceDomain = z.infer<typeof ResourceDomainSchema>;

export const ResourceTierSchema = z.enum(["tier1_preset", "tier2_library", "tier3_external_pack"]);
export type ResourceTier = z.infer<typeof ResourceTierSchema>;

export const ResourceReuseModeSchema = z.enum([
  "inspect_pattern",
  "extract_glb_or_svg",
  "record_web_scene",
  "capture_ui_page",
  "reference_style",
  "run_workflow",
]);
export type ResourceReuseMode = z.infer<typeof ResourceReuseModeSchema>;

export const LibraryDomainCategorySchema = z.enum([
  "3d-modeling",
  "video-motion",
  "image-gen-templates",
  "web-games-interactive",
  "creative-ui-showcase",
]);
export type LibraryDomainCategory = z.infer<typeof LibraryDomainCategorySchema>;

export const AudioEnergyCurveSchema = z.enum([
  "ambient",
  "steady",
  "gradual_build",
  "build_drop",
  "percussive_pulse",
  "one_shot",
]);
export type AudioEnergyCurve = z.infer<typeof AudioEnergyCurveSchema>;

export const ResourceModuleMapEntrySchema = z.object({
  module: z.string().trim().min(1).max(80),
  role: z.string().trim().min(1).max(240),
  files: z.array(z.string().trim().min(1).max(220)).min(1).max(16),
});
export type ResourceModuleMapEntry = z.infer<typeof ResourceModuleMapEntrySchema>;

/**
 * Craft-intelligence metadata required for curated Tier 2 showcase projects so Agents
 * understand WHY a project shines, HOW its modules are arranged, and WHAT patterns transfer.
 */
export const LibraryCraftMetadataSchema = z.object({
  whyItShines: z.array(z.string().trim().min(6).max(240)).min(2).max(6),
  moduleMap: z.array(ResourceModuleMapEntrySchema).min(1).max(12),
  extractablePatterns: z.array(z.string().trim().min(6).max(240)).min(2).max(8),
  reuseModes: z.array(ResourceReuseModeSchema).min(1).max(6),
  searchKeywordsZh: z.array(z.string().trim().min(1).max(48)).min(3).max(24),
  domains: z.array(ResourceDomainSchema).min(1).max(4).optional(),
});
export type LibraryCraftMetadata = z.infer<typeof LibraryCraftMetadataSchema>;

/**
 * Craft metadata for Tier 1 atomic production presets across all 14 preset categories.
 */
export const PresetCraftMetadataSchema = z.object({
  summary: z.string().trim().min(4).max(240),
  whyGood: z.string().trim().min(4).max(240),
  tagsZh: z.array(z.string().trim().min(1).max(48)).min(1).max(16),
  domains: z.array(ResourceDomainSchema).min(1).max(4),
  previewImage: z.string().trim().min(1).max(260).optional(),
  bpm: z.number().min(30).max(260).optional(),
  mood: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
  energyCurve: AudioEnergyCurveSchema.optional(),
});
export type PresetCraftMetadata = z.infer<typeof PresetCraftMetadataSchema>;

export const ResourceValidationSeveritySchema = z.enum(["error", "warning"]);
export type ResourceValidationSeverity = z.infer<typeof ResourceValidationSeveritySchema>;

export const ResourceValidationGateSchema = z.enum([
  "license_commercial",
  "hygiene_security",
  "path_integrity",
  "syntax_media",
  "craft_metadata",
  "dedupe_sync",
]);
export type ResourceValidationGate = z.infer<typeof ResourceValidationGateSchema>;

export const ResourceValidationIssueSchema = z.object({
  gate: ResourceValidationGateSchema,
  severity: ResourceValidationSeveritySchema,
  packId: z.string().min(1),
  source: z.string().min(1),
  itemId: z.string().optional(),
  path: z.string().optional(),
  message: z.string().min(1),
});
export type ResourceValidationIssue = z.infer<typeof ResourceValidationIssueSchema>;

export const ResourceValidationReportSchema = z.object({
  ok: z.boolean(),
  strict: z.boolean(),
  checkedAt: z.string(),
  packsChecked: z.number().int().nonnegative(),
  libraryProjectsChecked: z.number().int().nonnegative(),
  presetsChecked: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  issues: z.array(ResourceValidationIssueSchema),
});
export type ResourceValidationReport = z.infer<typeof ResourceValidationReportSchema>;
