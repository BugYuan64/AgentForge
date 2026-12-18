import { z } from "zod";
import {
  AspectPresetSchema,
  AssetRecordSchema,
  allDomainTools,
  ProjectIdSchema,
  ShotIdSchema,
  ShotSchema,
  StoryboardSchema,
  ThemeIdSchema,
  totalStoryboardFrames,
  VideoCategorySchema,
} from "../../video/contracts/index.js";
import {
  analyzeAudioTrack,
  CliTtsProvider,
  DeterministicTtsProvider,
  EdgeTtsProvider,
  OpenAiCompatibleTtsProvider,
  syncAudioTimeline,
  type TtsProvider,
} from "../../video/core/audio.js";
import { captureUiPage, recordWebScene } from "../../video/core/capture.js";
import { cleanupProjectBuild, clearCache } from "../../video/core/cleanup.js";
import { analyzeStoryboardDirection } from "../../video/core/directorAdvisories.js";
import { assertScopeAccess } from "../../video/mcp/policy.js";
import {
  captureActionSchema,
  captureWaitSchema,
  fpsSchema,
  type HostMcpContext,
  projectShotView,
} from "./context.js";

export function registerProjectTools(host: HostMcpContext): void {
  const {
    register,
    ctx,
    boundProjectId,
    boundShotId,
    dataRoot,
    repoRoot,
    workspace,
    renderer,
    getRegistryConfig,
    trackDirectArtifact,
    projectInput,
    shotInput,
  } = host;

  // Project & Storyboard CRUD
  register(
    "create_project",
    "Create a video project from a template or a supplied storyboard.",
    {
      id: ProjectIdSchema.optional().describe(
        "Lowercase slug project ID (auto-generated if omitted).",
      ),
      name: z.string().min(1).max(120).describe("Human-readable project title."),
      templateId: z
        .string()
        .min(1)
        .optional()
        .describe("Optional starter template ID from list_templates."),
      category: VideoCategorySchema.optional().describe(
        "Project genre (supports commercial, explainer, narrative_story, cultural_explainer, cinematic_short).",
      ),
      theme: ThemeIdSchema.optional().describe(
        "Base theme ID (customizable via storyboard.themeOverrides).",
      ),
      aspect: AspectPresetSchema.optional().describe(
        "Target aspect ratio: '16:9', '9:16', or '1:1'.",
      ),
      fps: fpsSchema.optional().describe("Frame rate between 15 and 60 (default 30)."),
      storyboard: StoryboardSchema.optional().describe(
        "Optional complete initial storyboard JSON.",
      ),
    },
    (input) => {
      const id = input.id ?? boundProjectId;
      assertScopeAccess(ctx, id);
      return workspace.createProject({ ...input, id });
    },
  );
  register(
    "get_project_state",
    "Read a project's state (including references & comparisons) or the state for a single shot.",
    {
      ...projectInput,
      shotId: ShotIdSchema.optional(),
    },
    ({ projectId, shotId = boundShotId }) => {
      assertScopeAccess(ctx, projectId, shotId);
      const project = workspace.loadProject(projectId);
      return shotId === undefined ? project : projectShotView(project, shotId);
    },
  );
  register(
    "update_storyboard",
    "Replace the project's full storyboard with strict Zod validation and optional optimistic revision check. Returns a compact receipt by default (pass compact=false for full project state).",
    {
      ...projectInput,
      storyboard: StoryboardSchema.describe(
        "Validated storyboard (supports themeOverrides, styleBible, emphasisGradients, showProgressBar, sfxCues.startFrame alias).",
      ),
      expectedRevision: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Optional optimistic concurrency guard."),
      compact: z
        .boolean()
        .optional()
        .describe("Return compact receipt by default (set false for full ProjectState)."),
    },
    ({ projectId, storyboard, expectedRevision, compact = true }) => {
      assertScopeAccess(ctx, projectId);
      const project = workspace.updateStoryboard(projectId, storyboard, expectedRevision);
      return compact
        ? {
            ok: true,
            projectId: project.id,
            revision: project.revision,
            contentHash: project.contentHash,
            status: project.status,
            shotCount: project.storyboard.shots.length,
            totalFrames: totalStoryboardFrames(project.storyboard),
          }
        : project;
    },
  );
  register(
    "upsert_shot",
    "Insert or update a single shot in the project's storyboard. Returns a compact receipt by default (pass compact=false for full project state).",
    {
      ...projectInput,
      shot: ShotSchema,
      index: z.number().int().nonnegative().optional(),
      expectedRevision: z.number().int().positive().optional(),
      compact: z.boolean().optional(),
    },
    ({ projectId, shot, index, expectedRevision, compact = true }) => {
      assertScopeAccess(ctx, projectId, shot.id);
      const project = workspace.upsertShot(projectId, shot, { index, expectedRevision });
      return compact
        ? {
            ok: true,
            projectId: project.id,
            shotId: shot.id,
            revision: project.revision,
            contentHash: project.contentHash,
            shotCount: project.storyboard.shots.length,
          }
        : project;
    },
  );
  register(
    "delete_shot",
    "Remove a shot from the project's storyboard (at least one shot must remain). Returns a compact receipt by default (pass compact=false for full project state).",
    {
      ...shotInput,
      expectedRevision: z.number().int().positive().optional(),
      compact: z.boolean().optional(),
    },
    ({ projectId, shotId, expectedRevision, compact = true }) => {
      assertScopeAccess(ctx, projectId, shotId);
      const project = workspace.deleteShot(projectId, shotId, expectedRevision);
      return compact
        ? {
            ok: true,
            projectId: project.id,
            deletedShotId: shotId,
            revision: project.revision,
            contentHash: project.contentHash,
            shotCount: project.storyboard.shots.length,
          }
        : project;
    },
  );
  register(
    "validate_storyboard",
    "Validate a supplied storyboard or the project's saved storyboard and return non-blocking director pacing, composition, and reference advisories (directorAdvisories).",
    {
      projectId: ProjectIdSchema.optional().describe(
        "Project whose saved storyboard should be validated.",
      ),
      storyboard: z
        .unknown()
        .optional()
        .describe("Optional candidate storyboard JSON to validate before saving."),
    },
    ({ projectId = boundProjectId, storyboard }) => {
      assertScopeAccess(ctx, projectId);
      if (storyboard === undefined && projectId === undefined)
        throw new Error("Provide a projectId or storyboard.");
      const project = projectId === undefined ? undefined : workspace.loadProject(projectId);
      const result = StoryboardSchema.safeParse(
        storyboard === undefined ? project?.storyboard : storyboard,
      );
      return result.success
        ? {
            ok: true,
            storyboard: result.data,
            directorAdvisories: project
              ? analyzeStoryboardDirection(result.data, { projectReferences: project.references })
              : analyzeStoryboardDirection(result.data),
          }
        : { ok: false, issues: result.error.issues };
    },
  );

  // Deterministic Assets, Audio & UI Capture
  register(
    "import_asset",
    "Import a local file (image, audio, video, ui_capture, .glb model_3d, .svg svg_blueprint, or .json captions) into project assets with SHA-256 hashing. Returns a compact receipt by default (pass compact=false for full project state).",
    {
      ...projectInput,
      sourcePath: z.string().min(1),
      kind: AssetRecordSchema.shape.kind,
      assetId: z.string().min(1).max(64).optional(),
      filename: z.string().min(1).optional(),
      compact: z.boolean().optional(),
    },
    ({ projectId, sourcePath, kind, assetId, filename, compact = true }) => {
      assertScopeAccess(ctx, projectId);
      const out = workspace.registerAssetFromFile(projectId, sourcePath, {
        id: assetId,
        kind,
        filename,
      });
      return compact
        ? {
            ok: true,
            projectId,
            asset: out.asset,
            revision: out.project.revision,
            contentHash: out.project.contentHash,
          }
        : out;
    },
  );
  register(
    "delete_asset",
    "Delete a project asset from disk and project metadata (refuses referenced assets unless force=true).",
    {
      ...projectInput,
      assetId: z.string().min(1).max(64),
      force: z.boolean().optional(),
      expectedRevision: z.number().int().positive().optional(),
    },
    ({ projectId, assetId, force, expectedRevision }) => {
      assertScopeAccess(ctx, projectId);
      return workspace.deleteAsset(projectId, assetId, { force, expectedRevision });
    },
  );
  register(
    "prune_unused_assets",
    "Remove unreferenced project assets from disk and project state while preserving storyboard, reference, and custom-shot referenced files.",
    {
      ...projectInput,
      expectedRevision: z.number().int().positive().optional(),
    },
    ({ projectId, expectedRevision }) => {
      assertScopeAccess(ctx, projectId);
      return workspace.pruneUnusedAssets(projectId, expectedRevision);
    },
  );
  register(
    "clear_cache",
    "Clear platform build caches (node_modules/.cache/webpack, <dataRoot>/.bundles + in-memory bundle map, optional vitest cache or stale worker runs) without touching projects, presets, or local media tools. Supports dryRun=true.",
    {
      webpackCache: z.boolean().optional(),
      vitestCache: z.boolean().optional(),
      remotionBundles: z.boolean().optional(),
      workerRuns: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    (input) => {
      assertScopeAccess(ctx);
      return clearCache({ repoRoot, dataRoot, renderer }, input);
    },
  );
  register(
    "cleanup_project_build",
    "Clean disposable build artifacts after a project completes (.tmp, .cache, renders/shots, renders/stills, superseded final renders, and optional comparisons, unusedAssets, Remotion bundles, and Webpack cache) while strictly preserving latestFinalRender, storyboard.json, shots, assets, latest QC, and review reports without marking the project stale. Supports dryRun=true.",
    {
      ...projectInput,
      tempFiles: z.boolean().optional(),
      shotPreviews: z.boolean().optional(),
      shotStills: z.boolean().optional(),
      supersededFinalRenders: z.boolean().optional(),
      comparisons: z.boolean().optional(),
      unusedAssets: z.boolean().optional(),
      remotionBundles: z.boolean().optional(),
      webpackCache: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    ({ projectId, ...cleanupOptions }) => {
      assertScopeAccess(ctx, projectId);
      return cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId, cleanupOptions);
    },
  );
  register(
    "analyze_audio_track",
    "Deterministically analyze an imported project audio asset with FFmpeg PCM energy/onset flux and silence detection. Returns objective beatFrames, dropFrames, estimatedBpm, silenceRanges, and persists audio-analysis/<assetId>.json.",
    {
      ...projectInput,
      assetId: z.string().min(1).max(64),
      fps: z.number().int().min(15).max(60).optional(),
      sensitivity: z.number().finite().positive().max(10).optional(),
    },
    ({ projectId, assetId, fps, sensitivity }) => {
      assertScopeAccess(ctx, projectId);
      return analyzeAudioTrack(workspace, projectId, assetId, { fps, sensitivity });
    },
  );
  register(
    "sync_audio_timeline",
    "Align shots to narration or music beats and synthesize missing narration audio. Supports ttsToolId ('deterministic' | 'edge-tts' | 'openai-tts' | any enabled category='tts' tool slot), per-shot voiceConfig overrides, speed/instructions/responseFormat, [tone:word] subtitle markup stripping & caption color mapping, timingMode preservation (never crushes silent visual shots), and snapToBeats via beatFrames or audioAnalysisAssetId.",
    {
      ...projectInput,
      paddingSec: z.number().finite().nonnegative().optional(),
      generateMissingForNarration: z.boolean().optional(),
      generateCaptions: z.boolean().optional(),
      generateSubtitleCues: z.boolean().optional(),
      maxCueChars: z.number().int().min(8).max(80).optional(),
      overwriteSubtitleCues: z.boolean().optional(),
      ttsToolId: z.string().min(1).max(64).optional(),
      voice: z.string().min(1).max(120).optional(),
      rate: z.string().min(2).max(16).optional(),
      pitch: z.string().min(2).max(16).optional(),
      speed: z.number().min(0.25).max(4).optional(),
      instructions: z.string().max(400).optional(),
      responseFormat: z.enum(["wav", "mp3", "opus", "flac"]).optional(),
      snapToBeats: z.boolean().optional(),
      beatFrames: z.array(z.number().int().nonnegative()).max(5000).optional(),
      audioAnalysisAssetId: z.string().min(1).max(64).optional(),
      compact: z.boolean().optional(),
    },
    async ({
      projectId,
      ttsToolId,
      voice,
      rate,
      pitch,
      speed,
      instructions,
      responseFormat,
      snapToBeats,
      beatFrames,
      audioAnalysisAssetId,
      compact = true,
      ...audioOptions
    }) => {
      assertScopeAccess(ctx, projectId);
      const reg = getRegistryConfig().config;
      const buildProvider = (toolId: string): TtsProvider => {
        if (toolId === "deterministic") return new DeterministicTtsProvider();
        const slot = allDomainTools(reg).find((t) => t.id === toolId);
        if (slot && !slot.enabled) {
          throw new Error(`Tool slot '${toolId}' is disabled in videocreator.plugins.json.`);
        }
        if (toolId === "edge-tts") {
          return new EdgeTtsProvider({
            command: slot?.command,
            defaultVoice: voice ?? slot?.defaultVoice,
            defaultRate: rate,
            defaultPitch: pitch,
          });
        }
        if (toolId === "openai-tts" || slot?.baseUrlEnv || slot?.apiKeyEnv) {
          return new OpenAiCompatibleTtsProvider({
            apiBaseUrl: slot?.baseUrlEnv ? process.env[slot.baseUrlEnv] : undefined,
            apiKey: slot?.apiKeyEnv ? process.env[slot.apiKeyEnv] : undefined,
            model: slot?.modelEnv ? process.env[slot.modelEnv] : undefined,
            responseFormat: responseFormat ?? slot?.responseFormat,
            supportsInstructions: slot?.supportsInstructions,
          });
        }
        if (slot?.category === "tts" && slot.command?.trim()) {
          return new CliTtsProvider({
            name: slot.id,
            command: slot.command,
            args: slot.args,
            defaultVoice: voice ?? slot.defaultVoice,
          });
        }
        throw new Error(`Unknown or unconfigured TTS tool '${toolId}'.`);
      };
      const ttsProvider = ttsToolId ? buildProvider(ttsToolId) : undefined;
      let resolvedBeatFrames = beatFrames;
      if (!resolvedBeatFrames?.length && audioAnalysisAssetId) {
        const analysis = analyzeAudioTrack(workspace, projectId, audioAnalysisAssetId);
        resolvedBeatFrames = analysis.beatFrames;
      }
      const out = await syncAudioTimeline(workspace, projectId, {
        ...audioOptions,
        ttsProvider,
        resolveTtsProvider: buildProvider,
        voice,
        rate,
        pitch,
        speed,
        instructions,
        snapToBeats,
        beatFrames: resolvedBeatFrames,
      });
      return compact
        ? {
            ok: true,
            projectId,
            syncedShots: out.syncedShots,
            revision: out.project.revision,
            contentHash: out.project.contentHash,
            totalFrames: totalStoryboardFrames(out.project.storyboard),
          }
        : out;
    },
  );
  register(
    "capture_ui_page",
    "Capture a web page or supplied HTML as a PNG project asset.",
    {
      ...projectInput,
      url: z
        .string()
        .url()
        .regex(/^(?:https?:|data:)/i, "Capture URL must use HTTP, HTTPS, or data")
        .optional(),
      htmlContent: z.string().optional(),
      assetId: z.string().min(1).max(64).optional(),
      filename: z.string().min(1).optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      waitForSelector: z.string().min(1).optional(),
      waitMs: captureWaitSchema.optional(),
      fullPage: z.boolean().optional(),
      actions: z.array(captureActionSchema).max(10).optional(),
    },
    async ({ projectId, ...captureOptions }) => {
      assertScopeAccess(ctx, projectId);
      const output = await captureUiPage(workspace, projectId, captureOptions);
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(projectId, abs, "ui_capture", {
        tool: "capture_ui_page",
        assetId: output.asset.id,
      });
      return output;
    },
  );
  register(
    "record_web_scene",
    "Record URL, inline HTML, localDir or a libraryItemId into a project MP4. frameMode=renderAt awaits window.renderAt(seconds) on every frame. Library 02, 03, 36 default to clean deterministic capture. clean=true isolates the presentation canvas.",
    {
      ...projectInput,
      url: z
        .string()
        .url()
        .regex(/^(?:https?:|data:)/i, "Capture URL must use HTTP, HTTPS, or data")
        .optional(),
      htmlContent: z.string().optional(),
      localDir: z.string().min(1).optional(),
      libraryItemId: z.string().min(1).max(120).optional(),
      clean: z.boolean().optional(),
      frameMode: z.enum(["realtime", "renderAt"]).optional(),
      entryFile: z.string().min(1).optional(),
      assetId: z.string().min(1).max(64).optional(),
      filename: z.string().min(1).optional(),
      width: z.number().int().min(2).max(3840).optional(),
      height: z.number().int().min(2).max(2160).optional(),
      fps: z.number().min(5).max(60).optional(),
      durationSec: z.number().min(0.5).max(30).optional(),
      waitForSelector: z.string().min(1).optional(),
      waitMs: captureWaitSchema.optional(),
      actions: z.array(captureActionSchema).max(10).optional(),
    },
    async ({ projectId, ...recordOptions }) => {
      assertScopeAccess(ctx, projectId);
      getRegistryConfig();
      const output = await recordWebScene(workspace, projectId, { ...recordOptions, repoRoot });
      const abs = workspace.resolveAssetAbsolutePath(projectId, output.asset.id);
      trackDirectArtifact(projectId, abs, "video_clip", {
        tool: "record_web_scene",
        assetId: output.asset.id,
      });
      return output;
    },
  );
}
