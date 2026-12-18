import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  AspectPresetSchema,
  ProjectIdSchema,
  StillImageFormatSchema,
  ThemeIdSchema,
  VisualReviewReportSchema,
} from "../../video/contracts/index.js";
import { runBatchRender } from "../../video/core/batch.js";
import { cleanupProjectBuild } from "../../video/core/cleanup.js";
import { assertScopeAccess } from "../../video/mcp/policy.js";
import {
  fpsSchema,
  type HostMcpContext,
  jsonText,
  propsSchema,
  readContainedImage,
  readImageFile,
  renderOptions,
  scaleSchema,
} from "./context.js";

export function registerRenderAndReviewTools(host: HostMcpContext): void {
  const {
    register,
    ctx,
    boundProjectId,
    boundShotId,
    repoRoot,
    workspace,
    renderer,
    qcVerifier,
    reportBuilder,
    getRegistryConfig,
    trackDirectArtifact,
    assertShotMutationAccess,
    projectInput,
    shotInput,
  } = host;

  register(
    "render_shot_still",
    "Fast render one or more PNG/JPEG/WebP still frames of a shot (seconds instead of full MP4) and return the primary image directly.",
    {
      ...shotInput,
      frame: z.number().int().nonnegative().optional(),
      frames: z.array(z.number().int().nonnegative()).min(1).max(8).optional(),
      scale: scaleSchema.optional(),
      force: z.boolean().optional(),
      imageFormat: StillImageFormatSchema.optional(),
      transparent: z.boolean().optional(),
    },
    async ({ projectId, shotId, ...stillOptions }) => {
      assertShotMutationAccess(projectId, shotId);
      const rendered = await renderer.renderShotStill(projectId, shotId, stillOptions);
      trackDirectArtifact(projectId, rendered.absolutePath, "shot_still", {
        tool: "render_shot_still",
        shotId,
      });
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, rendered.artifact.relativePath);
      return { rendered, image };
    },
    ({ rendered, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(rendered) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "render_storyboard_preview_sheet",
    "Render a fast multi-shot contact sheet PNG across the entire storyboard in one Remotion bundle/browser pass (sampleMode='mid' renders 1 representative frame per shot; 'tri' renders open/mid/end). Returns shot-frame coordinates and the viewable PNG image block for rapid visual inspection before render_final.",
    {
      ...projectInput,
      sampleMode: z.enum(["mid", "tri"]).optional(),
      scale: scaleSchema.optional(),
      columns: z.number().int().min(1).max(8).optional(),
      maxShots: z.number().int().min(1).max(48).optional(),
      force: z.boolean().optional(),
    },
    async ({ projectId, sampleMode, scale, columns, maxShots, force }) => {
      assertScopeAccess(ctx, projectId);
      const rendered = await renderer.renderStoryboardPreviewSheet(projectId, {
        sampleMode,
        scale,
        columns,
        maxShots,
        force,
        repoRoot,
      });
      const image = readImageFile(rendered.absolutePath);
      return { rendered, image };
    },
    ({ rendered, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(rendered) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "render_shot_preview",
    "Render a single shot with optional H.264 lutId and narration. Pass async=true to launch a non-blocking job and poll with get_render_status.",
    {
      ...shotInput,
      ...renderOptions,
    },
    async ({ projectId, shotId, async: runAsync, ...renderConfig }) => {
      assertShotMutationAccess(projectId, shotId);
      if (runAsync) {
        return {
          async: true,
          job: renderer.startShotPreviewJob(projectId, shotId, {
            ...renderConfig,
            onJobCompleted: (completed) => {
              trackDirectArtifact(projectId, completed.absolutePath, "video_clip", {
                tool: "render_shot_preview",
                shotId,
                async: true,
                jobId: completed.jobId,
              });
            },
          }),
        };
      }
      const rendered = await renderer.renderShotPreview(projectId, shotId, renderConfig);
      trackDirectArtifact(projectId, rendered.absolutePath, "video_clip", {
        tool: "render_shot_preview",
        shotId,
      });
      return rendered;
    },
  );
  register(
    "render_final",
    "Render the full project. Choose lutId from luts for H.264 grading and normalizeLoudness=true for two-pass -14 LUFS audio. Pass cleanupBuild=true on synchronous renders to clean disposable build artifacts after completion while keeping the final render intact. For long or 3D renders pass async=true and poll get_render_status with the jobId.",
    {
      ...projectInput,
      ...renderOptions,
      cleanupBuild: z.boolean().optional(),
    },
    async ({ projectId, async: runAsync, cleanupBuild, ...renderConfig }) => {
      assertScopeAccess(ctx, projectId);
      getRegistryConfig();
      if (runAsync) {
        return {
          async: true,
          job: renderer.startFinalRenderJob(projectId, {
            ...renderConfig,
            onJobCompleted: (completed) => {
              trackDirectArtifact(projectId, completed.absolutePath, "video_mp4", {
                tool: "render_final",
                async: true,
                jobId: completed.jobId,
              });
            },
          }),
        };
      }
      const rendered = await renderer.renderFinal(projectId, renderConfig);
      trackDirectArtifact(projectId, rendered.absolutePath, "video_mp4", { tool: "render_final" });
      if (!cleanupBuild) return rendered;
      const buildCleanup = cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId);
      return { ...rendered, buildCleanup };
    },
  );
  register(
    "get_render_status",
    "Inspect live progress, phase, rendered frames, ETA, and completed artifact for an async render job (or list jobs for a project).",
    {
      jobId: z.string().min(1).max(64).optional(),
      projectId: ProjectIdSchema.optional(),
    },
    ({ jobId, projectId = boundProjectId }) => {
      if (jobId) {
        const job = renderer.getRenderJob(jobId);
        if (!job) throw new Error(`Unknown render job '${jobId}'`);
        assertScopeAccess(ctx, job.projectId, job.shotId);
        return { job };
      }
      if (projectId !== undefined) {
        assertScopeAccess(ctx, projectId);
      } else {
        assertScopeAccess(ctx);
      }
      return { jobs: renderer.listRenderJobs(projectId) };
    },
  );
  register(
    "cancel_render",
    "Cancel an active async render job cleanly.",
    {
      jobId: z.string().min(1).max(64),
    },
    ({ jobId }) => {
      const existing = renderer.getRenderJob(jobId);
      if (!existing) throw new Error(`Unknown render job '${jobId}'`);
      assertScopeAccess(ctx, existing.projectId, existing.shotId);
      return { job: renderer.cancelRenderJob(jobId) };
    },
  );
  register(
    "verify_qc",
    "Run independent machine QC (ffprobe + blackframe + silence + contact sheet) on the final render. Pass sampleMode='per_shot' for an adaptive grid sampling every shot, or 'even' (default) for a 3x2 uniform grid.",
    {
      ...projectInput,
      requireAudio: z.boolean().optional(),
      maxBlackFrameRatio: z.number().min(0).max(1).optional(),
      durationToleranceSec: z.number().finite().nonnegative().optional(),
      sampleMode: z.enum(["even", "per_shot"]).optional(),
    },
    ({ projectId, ...qcOptions }) => {
      assertScopeAccess(ctx, projectId);
      return qcVerifier.verifyProject(projectId, qcOptions);
    },
  );
  register(
    "show_qc",
    "Read the most recent QC report and its current hash validity.",
    projectInput,
    ({ projectId }) => {
      assertScopeAccess(ctx, projectId);
      return qcVerifier.showQc(projectId);
    },
  );
  register(
    "get_keyframes",
    "Read the latest QC keyframes and view their 3x2 contact sheet.",
    projectInput,
    ({ projectId }) => {
      assertScopeAccess(ctx, projectId);
      const { report, validForCurrentProject, staleReason } = qcVerifier.showQc(projectId);
      const { projectDir } = workspace.getProjectPaths(projectId);
      const image = readContainedImage(projectDir, report.contactSheetRelativePath);
      const result = {
        projectId,
        qcId: report.qcId,
        validForCurrentProject,
        staleReason,
        keyframeRelativePaths: report.keyframeRelativePaths,
        contactSheetRelativePath: report.contactSheetRelativePath,
      };
      return { result, image };
    },
    ({ result, image }) => {
      const content: CallToolResult["content"] = [{ type: "text", text: jsonText(result) }];
      if (image) content.push(image);
      return { content };
    },
  );
  register(
    "submit_review",
    "Record a visual review for the project.",
    {
      ...projectInput,
      review: VisualReviewReportSchema,
    },
    ({ projectId, review }) => {
      if (boundShotId === undefined) {
        assertScopeAccess(ctx, projectId);
      } else {
        const shotIds = [...review.affectedShotIds, ...review.issues.map(({ shotId }) => shotId)];
        assertScopeAccess(ctx, projectId, shotIds[0]);
        for (const shotId of shotIds) assertScopeAccess(ctx, projectId, shotId);
      }
      return workspace.saveVisualReview(projectId, review);
    },
  );
  register(
    "build_report",
    "Build a tamper-evident review report and collect project evidence. Pass cleanupBuild=true to automatically clean disposable build artifacts (.tmp, .cache, shot previews/stills, superseded final renders, Remotion/Webpack caches) right after the report is finalized while keeping the final render and report evidence intact.",
    {
      ...projectInput,
      cleanupBuild: z.boolean().optional(),
    },
    ({ projectId, cleanupBuild }) => {
      assertScopeAccess(ctx, projectId);
      const report = reportBuilder.buildReport(projectId);
      if (!cleanupBuild) return report;
      const buildCleanup = cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId);
      return { ...report, buildCleanup };
    },
  );
  register(
    "show_report",
    "Read the latest review report and verify its evidence hashes.",
    projectInput,
    ({ projectId }) => {
      assertScopeAccess(ctx, projectId);
      return reportBuilder.showReport(projectId);
    },
  );
  register(
    "batch_render",
    "Create and render one video per input row using a template preset.",
    {
      templateId: z.string().min(1),
      rows: z.array(propsSchema),
      concurrency: z.number().int().positive().optional(),
      runQc: z.boolean().optional(),
      theme: ThemeIdSchema.optional(),
      aspect: AspectPresetSchema.optional(),
      fps: fpsSchema.optional(),
      scale: scaleSchema.optional(),
    },
    (input) => {
      assertScopeAccess(ctx);
      return runBatchRender(workspace, renderer, qcVerifier, input);
    },
  );
}
