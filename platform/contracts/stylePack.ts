import { z } from "zod";

export const VideoSubdomainSchema = z.enum(["video_code", "video_diffusion", "hybrid"]);
export type VideoSubdomain = z.infer<typeof VideoSubdomainSchema>;

export const StylePackDomainSchema = z.enum([
  "video_code",
  "video_diffusion",
  "hybrid",
  "image",
  "modeling",
  "game",
]);
export type StylePackDomain = z.infer<typeof StylePackDomainSchema>;

export const StylePackVisualRulesSchema = z.object({
  medium: z.string().min(1).max(200),
  surfaceFinish: z.string().min(1).max(200).optional(),
  paletteStrategy: z.string().min(1).max(400),
  lightingStrategy: z.string().min(1).max(400),
  safeMargins: z.string().max(240).optional(),
  negativeSpaceRatio: z.string().max(120).optional(),
});
export type StylePackVisualRules = z.infer<typeof StylePackVisualRulesSchema>;

export const StylePackCameraRulesSchema = z.object({
  defaultLens: z.string().max(200).optional(),
  angleRange: z.string().max(200).optional(),
  allowedMoves: z.array(z.string().min(1).max(80)).max(20).default([]),
  noZoomCuts: z.boolean().default(true),
  heroMinFrameShare: z.string().max(120).optional(),
  transitionGrammar: z.string().max(500).optional(),
});
export type StylePackCameraRules = z.infer<typeof StylePackCameraRulesSchema>;

export const StylePackPacingRulesSchema = z.object({
  defaultFps: z.number().int().min(12).max(60).default(24),
  stepOnFrames: z.number().int().min(1).max(4).default(1),
  typicalDurationSec: z.tuple([z.number().positive(), z.number().positive()]).optional(),
  maxStaticHoldSec: z.number().positive().max(30).default(6),
  maxNarrationShare: z.number().min(0).max(1).optional(),
  minActiveMotionLayers: z.number().int().min(1).max(6).default(3),
  beatRules: z.array(z.string().min(1).max(240)).max(12).default([]),
});
export type StylePackPacingRules = z.infer<typeof StylePackPacingRulesSchema>;

export const StylePackAudioProfileSchema = z.object({
  foleyFocus: z.array(z.string().min(1).max(80)).max(16).default([]),
  musicRole: z.string().max(240).optional(),
  preDropSilenceSec: z.tuple([z.number().min(0), z.number().min(0)]).optional(),
  narrationRateLimit: z.string().max(120).optional(),
});
export type StylePackAudioProfile = z.infer<typeof StylePackAudioProfileSchema>;

export const StylePackTransitionSpecSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  trigger: z.string().min(1).max(240),
  steps: z.array(z.string().min(1).max(200)).max(8).default([]),
  skipWhen: z.string().max(240).optional(),
});
export type StylePackTransitionSpec = z.infer<typeof StylePackTransitionSpecSchema>;

export const StylePackSpecSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  nameZh: z.string().min(1).max(120).optional(),
  version: z.string().min(1).max(32).default("1.0.0"),
  subdomain: StylePackDomainSchema,
  license: z.string().min(1).max(120).default("User-Supplied"),
  attribution: z.string().max(300).optional(),
  skillId: z.string().min(1).max(64).optional(),
  oneLiner: z.string().min(1).max(240),
  goodFor: z.array(z.string().min(1).max(120)).min(1).max(16),
  badFor: z.array(z.string().min(1).max(120)).max(16).default([]),
  visualRules: StylePackVisualRulesSchema,
  cameraRules: StylePackCameraRulesSchema.default({}),
  pacingRules: StylePackPacingRulesSchema.default({}),
  audioProfile: StylePackAudioProfileSchema.default({}),
  transitions: z.array(StylePackTransitionSpecSchema).max(12).default([]),
  domainExtensions: z.record(z.string(), z.unknown()).default({}),
  bannedPatterns: z.array(z.string().min(1).max(180)).max(24).default([]),
  promptDirectives: z.array(z.string().min(1).max(300)).max(24).default([]),
  verificationChecks: z.array(z.string().min(1).max(240)).max(24).default([]),
});
export type StylePackSpec = z.infer<typeof StylePackSpecSchema>;

/**
 * User-supplied style pack contract. The platform ships zero mandatory preset aesthetics;
 * callers attach their own style definition at runtime to guide prompt enrichment.
 */
export const UserStylePackSchema = StylePackSpecSchema.extend({
  origin: z.enum(["user_supplied", "example_reference", "custom_inline"]).default("user_supplied"),
});
export type UserStylePack = z.infer<typeof UserStylePackSchema>;
