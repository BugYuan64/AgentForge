import { z } from "zod";
import { ProjectIdSchema, ShotIdSchema } from "./ids.js";
import { ReferenceArtifactSchema, VisualComparisonReportSchema } from "./reference.js";
import {
  ComponentIdSchema,
  ThemeIdSchema,
  VideoCategorySchema,
  validateComponentProps,
} from "./templates.js";

export { ProjectIdSchema, ShotIdSchema };

export const AspectPresetSchema = z.enum(["16:9", "9:16", "1:1"]);
export type AspectPreset = z.infer<typeof AspectPresetSchema>;

export const ASPECT_DIMENSIONS: Record<AspectPreset, { width: number; height: number }> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
};

export const TransitionTypeSchema = z.enum(["cut", "fade", "slide_left", "zoom"]);
export type TransitionType = z.infer<typeof TransitionTypeSchema>;

export const SfxCueSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  assetId: z.string().min(1),
  frame: z.number().int().nonnegative(),
  volume: z.number().min(0).max(2).optional(),
  durationSec: z.number().positive().max(30).optional(),
});
export type SfxCue = z.infer<typeof SfxCueSchema>;

export const SubtitleStyleSchema = z.object({
  mode: z.enum(["bar", "overlay", "hidden"]).optional(),
  fontSize: z.number().min(14).max(72).optional(),
  bottomOffset: z.number().min(0).max(240).optional(),
  highlightColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
});
export type SubtitleStyle = z.infer<typeof SubtitleStyleSchema>;

const ShotBaseSchema = z.object({
  id: ShotIdSchema,
  title: z.string().min(1).max(100),
  durationInFrames: z.number().int().min(15).max(3600),
  audioAssetId: z.string().min(1).optional(),
  captionAssetId: z.string().min(1).optional(),
  narrationText: z.string().max(600).optional(),
  subtitle: z.string().max(180).optional(),
  transition: TransitionTypeSchema.default("fade"),
  transitionDurationInFrames: z.number().int().min(0).max(60).optional(),
  notes: z.string().max(400).optional(),
});

export const TemplateShotSchema = ShotBaseSchema.extend({
  kind: z.literal("template"),
  componentId: ComponentIdSchema,
  props: z.record(z.string(), z.unknown()),
});

export const CustomShotSchema = ShotBaseSchema.extend({
  kind: z.literal("custom"),
  customFile: z
    .string()
    .regex(/^shots\/[a-z0-9][a-z0-9_-]{0,47}\.tsx$/, "customFile must match shots/<shot_id>.tsx"),
  props: z.record(z.string(), z.unknown()).default({}),
});

export const ShotSchema = z.discriminatedUnion("kind", [TemplateShotSchema, CustomShotSchema]);
export type Shot = z.infer<typeof ShotSchema>;
export type TemplateShot = z.infer<typeof TemplateShotSchema>;
export type CustomShot = z.infer<typeof CustomShotSchema>;

export const StoryboardSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    title: z.string().min(1).max(120),
    category: VideoCategorySchema,
    theme: ThemeIdSchema.default("obsidian-editorial"),
    fps: z.number().int().min(15).max(60).default(30),
    width: z.number().int().min(320).max(3840).default(1920),
    height: z.number().int().min(320).max(3840).default(1080),
    fontAssetId: z.string().min(1).max(64).optional(),
    monoFontAssetId: z.string().min(1).max(64).optional(),
    backgroundAudioAssetId: z.string().min(1).optional(),
    backgroundAudioLoop: z.boolean().optional(),
    backgroundAudioVolume: z.number().min(0).max(2).optional(),
    backgroundAudioDuckingDb: z.number().min(-40).max(0).optional(),
    sfxCues: z.array(SfxCueSchema).max(120).optional(),
    enableCompositionAudio: z.boolean().optional(),
    subtitleStyle: SubtitleStyleSchema.optional(),
    shots: z.array(ShotSchema).min(1).max(40),
  })
  .superRefine((sb, ctx) => {
    const seen = new Set<string>();
    for (let idx = 0; idx < sb.shots.length; idx++) {
      const shot = sb.shots[idx]!;
      if (seen.has(shot.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["shots", idx, "id"],
          message: `Duplicate shot id: ${shot.id}`,
        });
      }
      seen.add(shot.id);

      if (shot.kind === "template") {
        const result = validateComponentProps(shot.componentId, shot.props);
        if (!result.ok) {
          for (const issue of result.issues) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["shots", idx, "props"],
              message: `[${shot.componentId}] ${issue}`,
            });
          }
        }
      } else {
        const expectedFile = `shots/${shot.id}.tsx`;
        if (shot.customFile !== expectedFile) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["shots", idx, "customFile"],
            message: `customFile must be ${expectedFile}`,
          });
        }
      }
    }
  });
export type Storyboard = z.infer<typeof StoryboardSchema>;

export const VideoCodecSchema = z.enum(["h264", "vp9", "prores", "gif"]);
export type VideoCodec = z.infer<typeof VideoCodecSchema>;

export const StillImageFormatSchema = z.enum(["png", "jpeg", "webp"]);
export type StillImageFormat = z.infer<typeof StillImageFormatSchema>;

export const AssetRecordSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum([
    "image",
    "audio",
    "video",
    "ui_capture",
    "model_3d",
    "svg_blueprint",
    "captions",
    "env_hdr",
    "font",
  ]),
  relativePath: z.string().min(1),
  sha256: z.string().length(64),
  bytes: z.number().int().nonnegative(),
  durationSec: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  sourceUrl: z.string().optional(),
  createdAt: z.string(),
});
export type AssetRecord = z.infer<typeof AssetRecordSchema>;

export const RenderJobStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type RenderJobStatus = z.infer<typeof RenderJobStatusSchema>;

export const RenderJobPhaseSchema = z.enum([
  "queued",
  "bundling",
  "rendering",
  "muxing",
  "completed",
  "failed",
  "cancelled",
]);
export type RenderJobPhase = z.infer<typeof RenderJobPhaseSchema>;

export const RenderArtifactRecordSchema = z.object({
  renderId: z.string().min(1),
  kind: z.enum(["shot_preview", "shot_still", "final"]),
  shotId: z.string().optional(),
  frame: z.number().int().nonnegative().optional(),
  relativePath: z.string().min(1),
  sha256: z.string().length(64),
  bytes: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  cacheHit: z.boolean(),
  inputHash: z.string().length(64),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().int().positive(),
  createdAt: z.string(),
});
export type RenderArtifactRecord = z.infer<typeof RenderArtifactRecordSchema>;

export const RenderJobSchema = z.object({
  jobId: z.string().min(1),
  projectId: ProjectIdSchema,
  kind: z.enum(["final", "shot_preview"]),
  shotId: ShotIdSchema.optional(),
  status: RenderJobStatusSchema,
  phase: RenderJobPhaseSchema,
  progress: z.number().min(0).max(1),
  renderedFrames: z.number().int().nonnegative(),
  totalFrames: z.number().int().nonnegative(),
  etaSec: z.number().nonnegative().optional(),
  startedAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
  artifact: RenderArtifactRecordSchema.optional(),
  absolutePath: z.string().optional(),
  error: z.string().optional(),
});
export type RenderJob = z.infer<typeof RenderJobSchema>;

export const ProjectStatusSchema = z.enum([
  "draft",
  "validated",
  "rendering",
  "qc_passed",
  "qc_failed",
  "stale",
  "approved",
]);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const ProjectStateSchema = z.object({
  id: ProjectIdSchema,
  name: z.string().min(1).max(120),
  category: VideoCategorySchema,
  templateId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  revision: z.number().int().min(1),
  storyboardHash: z.string().length(64),
  contentHash: z.string().length(64),
  status: ProjectStatusSchema,
  storyboard: StoryboardSchema,
  assets: z.array(AssetRecordSchema).default([]),
  customShots: z
    .record(
      z.string(),
      z.object({
        relativePath: z.string(),
        sha256: z.string().length(64),
        updatedAt: z.string(),
      }),
    )
    .default({}),
  shotRenders: z.record(z.string(), RenderArtifactRecordSchema).default({}),
  shotStills: z.record(z.string(), RenderArtifactRecordSchema).default({}),
  latestFinalRender: RenderArtifactRecordSchema.optional(),
  references: z.array(ReferenceArtifactSchema).default([]),
  comparisons: z.array(VisualComparisonReportSchema).default([]),
  latestQcId: z.string().optional(),
  latestReportId: z.string().optional(),
});
export type ProjectState = z.infer<typeof ProjectStateSchema>;

export interface ShotTimelineEntry {
  shot: Shot;
  startFrame: number;
  overlapWithPrev: number;
}

export function effectiveTransitionOverlap(prevShot: Shot, shot: Shot): number {
  const requested = shot.transitionDurationInFrames ?? 0;
  if (requested <= 0 || shot.transition === "cut") return 0;
  const maxOverlap = Math.min(
    Math.floor(prevShot.durationInFrames / 2),
    Math.floor(shot.durationInFrames / 2),
  );
  return Math.max(0, Math.min(requested, maxOverlap));
}

export function computeShotTimeline(storyboard: Storyboard): ShotTimelineEntry[] {
  const entries: ShotTimelineEntry[] = [];
  let cursor = 0;
  for (let idx = 0; idx < storyboard.shots.length; idx++) {
    const shot = storyboard.shots[idx]!;
    const overlapWithPrev =
      idx === 0 ? 0 : effectiveTransitionOverlap(storyboard.shots[idx - 1]!, shot);
    const startFrame = Math.max(0, cursor - overlapWithPrev);
    entries.push({ shot, startFrame, overlapWithPrev });
    cursor = startFrame + shot.durationInFrames;
  }
  return entries;
}

export function totalStoryboardFrames(storyboard: Storyboard): number {
  const timeline = computeShotTimeline(storyboard);
  const last = timeline[timeline.length - 1];
  return last ? last.startFrame + last.shot.durationInFrames : 0;
}
