import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readDiffusionDefaults } from "../../../../../platform/config/diffusionDefaultsStore.js";
import { isToolDisabled } from "../../../../../platform/config/runtimeContext.js";
import {
  CreativeProposalBundleSchema,
  DiffusionReusableParamsPatchSchema,
  DiffusionReusableParamsSchema,
  DirectorModeSchema,
  evaluateProposalBundleRichness,
  type ProposalBundleRecord,
} from "../../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import { PlatformPathError } from "../../../../../platform/core/paths.js";
import { resolveDomainOutputRoot } from "../../../../../platform/core/projectRoots.js";
import {
  buildRoleExecutionRoster,
  defaultBrainGatePort,
  defaultDirectorRolePort,
} from "../../../../../platform/roles/index.js";
import {
  markJobCommitted,
  tryBeginJobCommit,
} from "../../../../../platform/roles/shared/asyncJobs.js";
import {
  type ProjectState,
  StoryboardSchema,
  type VideoCategory,
} from "../../shared/contracts/index.js";
import { buildStoryboardSchemaHints } from "../../shared/storyboardSchemaHints.js";
import { cleanupProjectBuild, clearCache } from "../../video-code/cleanup.js";
import {
  buildDiffusionProviderRoster,
  mergeDiffusionConfigPatch,
  resolveEffectiveDiffusionParams,
  resolvePreferredProviderId,
  validateDiffusionParamsForProvider,
} from "../../video-diffusion/diffusionDefaults.js";
import { defaultVideoGenProviderRegistry } from "../../video-diffusion/videoGenRegistry.js";
import {
  collectRoleHealthWarnings,
  compactProjectEnvelope,
  getReadyRoleExecutors,
  loadJsonArg,
  type MediaHandlerContext,
  type MediaToolOutcome,
} from "./context.js";

function summarizeProposalBundle({ bundle, ...record }: ProposalBundleRecord) {
  return {
    ...record,
    proposalCount: bundle.proposals.length,
    proposals: bundle.proposals.map(({ id, title, productionTrack }) => ({
      id,
      title,
      productionTrack,
    })),
  };
}

export function buildCompactMediaProjectContext(
  workspace: MediaHandlerContext["workspace"],
  projectId: string,
  options?: { forIdeation?: boolean },
) {
  if (!workspace.projectExists(projectId)) return {};

  const { projectDir } = workspace.getProjectPaths(projectId);
  const storyboardPath = path.join(projectDir, "storyboard.json");
  const storyboard = fs.statSync(storyboardPath, { throwIfNoEntry: false })?.isFile()
    ? loadJsonArg<ProjectState["storyboard"]>(undefined, storyboardPath, "storyboard")
    : undefined;
  const { audioEnergyEnvelope, ...storyboardFields } = storyboard ?? {};
  const compactStoryboardJson = storyboard
    ? options?.forIdeation
      ? {
          title: storyboard.title,
          category: storyboard.category,
          theme: storyboard.theme,
          width: storyboard.width,
          height: storyboard.height,
          fps: storyboard.fps,
          backgroundAudioAssetId: storyboard.backgroundAudioAssetId,
          lyricsAssetId: storyboard.lyricsAssetId,
          shotCount: storyboard.shots.length,
          shotsPreview: storyboard.shots.slice(0, 24).map((shot) => ({
            id: shot.id,
            title: shot.title,
            kind: shot.kind,
            durationInFrames: shot.durationInFrames,
          })),
          omittedShotPropsForIdeation: true,
        }
      : {
          ...storyboardFields,
          audioEnergyEnvelopeFrames: audioEnergyEnvelope?.rms?.length ?? 0,
        }
    : undefined;

  const audioDir = path.join(projectDir, "audio-analysis");
  const latestAudio = fs.statSync(audioDir, { throwIfNoEntry: false })?.isDirectory()
    ? fs
        .readdirSync(audioDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => {
          const file = path.join(audioDir, entry.name);
          return {
            file,
            modifiedAt: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0,
          };
        })
        .sort((a, b) => b.modifiedAt - a.modifiedAt || b.file.localeCompare(a.file))[0]
    : undefined;
  const audio = latestAudio
    ? loadJsonArg<Record<string, unknown>>(undefined, latestAudio.file, "audio analysis")
    : undefined;
  const compactAudioJson = audio
    ? {
        assetId: audio.assetId,
        durationSec: audio.durationSec,
        fps: audio.fps,
        estimatedBpm: audio.estimatedBpm,
        bpmConfidence: audio.bpmConfidence,
        beatPhaseSec: audio.beatPhaseSec,
        dropFrames: audio.dropFrames,
        sections: audio.sections,
        integratedLufs: audio.integratedLufs,
        audioMasteringRecommendation: audio.audioMasteringRecommendation,
        recommendedBackgroundVolume: audio.recommendedBackgroundVolume,
        beatGridCount:
          typeof audio.beatGridCount === "number"
            ? audio.beatGridCount
            : Array.isArray(audio.beatGridFrames)
              ? audio.beatGridFrames.length
              : Array.isArray(audio.beatGrid)
                ? audio.beatGrid.length
                : Array.isArray(audio.beatFrames)
                  ? audio.beatFrames.length
                  : 0,
        envelopeOmitted: true,
      }
    : undefined;

  let compactLyricsJson: { totalCues: number; previewLines: unknown[] } | undefined;
  if (storyboard?.lyricsAssetId) {
    try {
      const lyricPath = workspace.resolveAssetAbsolutePath(projectId, storyboard.lyricsAssetId);
      if (fs.statSync(lyricPath, { throwIfNoEntry: false })?.isFile()) {
        const lyrics = loadJsonArg<unknown[] | { cues?: unknown[]; captions?: unknown[] }>(
          undefined,
          lyricPath,
          "lyrics",
        );
        const cues = Array.isArray(lyrics) ? lyrics : (lyrics?.captions ?? lyrics?.cues);
        if (Array.isArray(cues)) {
          const previewLines = options?.forIdeation
            ? cues.slice(0, 40)
            : cues.slice(0, 240).map((entry) => {
                if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
                const { startMs, endMs, text } = entry as Record<string, unknown>;
                return { startMs, endMs, text };
              });
          compactLyricsJson = { totalCues: cues.length, previewLines };
        }
      }
    } catch {
      // The lyrics asset is optional and may no longer be available.
    }
  }

  const audioBriefSummary = compactAudioJson && {
    assetId: compactAudioJson.assetId,
    durationSec: compactAudioJson.durationSec,
    estimatedBpm: compactAudioJson.estimatedBpm,
    bpmConfidence: compactAudioJson.bpmConfidence,
    beatGridCount: compactAudioJson.beatGridCount,
    dropFrames: compactAudioJson.dropFrames,
    sectionCount: Array.isArray(compactAudioJson.sections) ? compactAudioJson.sections.length : 0,
    integratedLufs: compactAudioJson.integratedLufs,
    ...(compactLyricsJson ? { lyricsCueCount: compactLyricsJson.totalCues } : {}),
  };
  return {
    audioBriefSummary,
    compactAudioJson,
    compactStoryboardJson,
    compactLyricsJson,
  };
}

export function createProjectAndIdeationHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { options, repoRoot, dataRoot, store, workspace, renderer, readLegacyConfig } = ctx;
  const getDiffusionRoster = () =>
    buildDiffusionProviderRoster({
      dataRoot,
      providers: readLegacyConfig().videoProviders,
    });
  return {
    media_project: async (args) => {
      const action = String(args.action ?? "list");
      if (action === "create") {
        const projectKind = args.projectKind === "image" ? "image" : "video";
        const proposalApprovalMode =
          args.proposalApprovalMode === "waived_by_user" ? "waived_by_user" : "required";
        const strictProposalGate = args.strictProposalGate === true;
        const proposalBundleId =
          typeof args.proposalBundleId === "string" && args.proposalBundleId.trim()
            ? args.proposalBundleId.trim()
            : undefined;
        const requiresProposalSelection =
          projectKind === "video" && !proposalBundleId && proposalApprovalMode !== "waived_by_user";
        if (requiresProposalSelection && strictProposalGate) {
          throw new Error(
            'Run media_ideation(dispatch_director|save), present 3–4 proposals to the user, and lock their choice with media_ideation(select). Then pass proposalBundleId and proposalOptionId, or pass proposalApprovalMode: "waived_by_user" if the user explicitly waived selection.',
          );
        }
        const requestedProjectId =
          typeof args.projectId === "string" && args.projectId.trim()
            ? args.projectId.trim()
            : platformShortId("project");
        const resolvedRoot = resolveDomainOutputRoot({
          dataRoot,
          repoRoot,
          toolName: "media_project(create)",
          projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        });
        const storyboard =
          args.storyboard || args.storyboardFilePath
            ? StoryboardSchema.parse(
                loadJsonArg(args.storyboard, args.storyboardFilePath, "storyboard"),
              )
            : undefined;
        const creationMode =
          args.creationMode === "direct_generate" || args.creationMode === "guided_debug"
            ? args.creationMode
            : undefined;
        const blankCustom = args.blankCustom === true;
        const proposalOptionId =
          typeof args.proposalOptionId === "string" && args.proposalOptionId.trim()
            ? args.proposalOptionId.trim()
            : undefined;
        const savedBundle = proposalBundleId
          ? store.getProposalBundle(proposalBundleId)
          : undefined;
        if (proposalBundleId && !savedBundle) {
          throw new Error(`Proposal bundle '${proposalBundleId}' not found.`);
        }
        const selectedOption = savedBundle
          ? savedBundle.bundle.proposals.find(
              (option) => option.id === (proposalOptionId ?? savedBundle.selectedProposalId),
            )
          : undefined;
        if (proposalOptionId && !selectedOption) {
          throw new Error(
            `Proposal option '${proposalOptionId}' not found in bundle '${proposalBundleId}'.`,
          );
        }
        const inheritedTheme = selectedOption?.recommendedTheme;
        const inheritedThemeOverrides = selectedOption?.themeOverrides;
        const inheritedProductionTrack =
          typeof args.productionTrack === "string" &&
          (args.productionTrack === "code_motion" || args.productionTrack === "diffusion_cinema")
            ? args.productionTrack
            : selectedOption?.productionTrack;
        const inheritedMotionDesignBible = selectedOption?.motionDesignBible;
        const inheritedPacingBlueprint = selectedOption?.pacingBlueprint;
        const inheritedStoryBlueprint = selectedOption?.storyBlueprint;
        const inheritedWorldEngineSpec = selectedOption?.worldEngineSpec;
        const inheritedDiffusionDefaults =
          selectedOption?.diffusionConfig ?? savedBundle?.bundle.diffusionConfig;
        const explicitDiffusionDefaults =
          args.diffusionDefaults && typeof args.diffusionDefaults === "object"
            ? DiffusionReusableParamsSchema.parse(args.diffusionDefaults)
            : undefined;
        const mergedDiffusionDefaults =
          inheritedDiffusionDefaults || explicitDiffusionDefaults
            ? DiffusionReusableParamsSchema.parse({
                ...(inheritedDiffusionDefaults ?? {}),
                ...(explicitDiffusionDefaults ?? {}),
              })
            : undefined;
        const created = workspace.createProject({
          id: requestedProjectId,
          projectDir: resolvedRoot.projectDir,
          name:
            typeof args.title === "string"
              ? args.title
              : typeof args.name === "string"
                ? args.name
                : projectKind === "image"
                  ? "Untitled Image Project"
                  : "Untitled Media Project",
          templateId: typeof args.templateId === "string" ? args.templateId : undefined,
          category:
            typeof args.category === "string"
              ? (args.category as VideoCategory)
              : typeof args.templateId === "string"
                ? undefined
                : projectKind === "image"
                  ? "motion_poster"
                  : blankCustom
                    ? "narrative_story"
                    : "product_promo",
          blankCustom,
          theme: typeof args.theme === "string" ? (args.theme as any) : (inheritedTheme as any),
          aspect: typeof args.aspect === "string" ? (args.aspect as any) : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          creationMode,
          storyboard,
        });
        const customWidth = typeof args.width === "number" ? args.width : undefined;
        const customHeight = typeof args.height === "number" ? args.height : undefined;
        const effectiveThemeOverrides =
          args.themeOverrides && typeof args.themeOverrides === "object"
            ? {
                ...(inheritedThemeOverrides ?? {}),
                ...(args.themeOverrides as Record<string, unknown>),
              }
            : inheritedThemeOverrides;
        const hasThemeOverrides =
          effectiveThemeOverrides && Object.keys(effectiveThemeOverrides).length > 0;
        const effectiveDiffusionDefaults = mergedDiffusionDefaults
          ? DiffusionReusableParamsSchema.parse({
              ...(created.storyboard.diffusionDefaults ?? {}),
              ...mergedDiffusionDefaults,
            })
          : undefined;
        if (
          customWidth !== undefined ||
          customHeight !== undefined ||
          hasThemeOverrides ||
          effectiveDiffusionDefaults !== undefined ||
          inheritedProductionTrack !== undefined ||
          inheritedMotionDesignBible !== undefined ||
          inheritedPacingBlueprint !== undefined ||
          selectedOption
        ) {
          workspace.updateStoryboard(created.id, {
            ...created.storyboard,
            ...(customWidth !== undefined ? { width: customWidth } : {}),
            ...(customHeight !== undefined ? { height: customHeight } : {}),
            ...(inheritedProductionTrack !== undefined
              ? { productionTrack: inheritedProductionTrack }
              : {}),
            ...(inheritedMotionDesignBible !== undefined
              ? { motionDesignBible: inheritedMotionDesignBible }
              : {}),
            ...(inheritedPacingBlueprint !== undefined
              ? { pacingBlueprint: inheritedPacingBlueprint }
              : {}),
            ...(inheritedStoryBlueprint !== undefined
              ? { storyBlueprint: inheritedStoryBlueprint }
              : {}),
            ...(inheritedWorldEngineSpec !== undefined
              ? { worldEngineSpec: inheritedWorldEngineSpec }
              : {}),
            ...(hasThemeOverrides ? { themeOverrides: effectiveThemeOverrides as any } : {}),
            ...(effectiveDiffusionDefaults !== undefined
              ? { diffusionDefaults: effectiveDiffusionDefaults }
              : {}),
            ...(selectedOption ? { proposalBundleId, proposalOptionId: selectedOption.id } : {}),
          });
        }
        if (savedBundle?.roleProvenance) {
          workspace.recordRoleProvenance?.(created.id, savedBundle.roleProvenance);
        }
        const reloaded = workspace.loadProject(created.id);
        const providerWarnings: string[] = [];
        if (args.checkAccounts !== false && !process.env.VITEST) {
          for (const provider of readLegacyConfig().videoProviders) {
            if (!provider.enabled || isToolDisabled(provider.id)) continue;
            const mod = defaultVideoGenProviderRegistry.resolveForProvider(provider);
            if (!mod.discoverCapabilities) continue;
            try {
              const cap = await Promise.race([
                mod.discoverCapabilities(provider, process.env, {
                  includeAccount: true,
                }),
                new Promise<null>((resolve) => {
                  const timer = setTimeout(() => resolve(null), 4_000);
                  timer.unref?.();
                }),
              ]);
              if (cap && typeof cap.credits === "number" && cap.credits <= 0) {
                providerWarnings.push(
                  `Enabled video provider '${provider.id}' reports ${cap.credits} remaining credits; consider switching to another enabled provider or topping up.`,
                );
              }
            } catch (error) {
              providerWarnings.push(
                `Could not verify account status for enabled provider '${provider.id}': ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        }
        const roleHealthWarnings = collectRoleHealthWarnings(readLegacyConfig());
        const brainProposalGate = defaultBrainGatePort.evaluateProposalGate({
          bundleId: proposalBundleId,
          selectedOptionId: selectedOption?.id,
          availableOptionIds: savedBundle?.bundle.proposals.map((option) => option.id),
          approvalMode: proposalApprovalMode,
        });
        const brainCreationModeGate = defaultBrainGatePort.evaluateCreationMode({ creationMode });
        const workflowGate =
          brainProposalGate.status === "waived_by_user"
            ? {
                status: "waived_by_user",
                requiresUserProposalConfirmation: false,
              }
            : brainProposalGate.status === "approved" && selectedOption
              ? {
                  status: "proposal_approved",
                  bundleId: proposalBundleId,
                  optionId: selectedOption.id,
                  requiresUserProposalConfirmation: false,
                }
              : requiresProposalSelection
                ? {
                    status: "proposal_not_selected",
                    requiresUserProposalConfirmation: true,
                    reason:
                      "New video project created without a user-selected Phase-1 proposal bundle.",
                    recommendedNextSteps: [
                      "Analyze audio via audio_manage(analyze) and import lyrics if supplied.",
                      "Generate 3-4 proposals via media_ideation(dispatch_director|save) with roleExecutionRoster and diffusionRoster.",
                      "Present proposals to the user and lock selection via media_ideation(select) before generating visual assets (unless explicitly waived).",
                    ],
                  }
                : undefined;
        return {
          data: {
            projectKind,
            project: compactProjectEnvelope(reloaded, args.includeEnvelope === true),
            ...(workflowGate ? { workflowGate } : {}),
            ...(providerWarnings.length > 0 ? { providerWarnings } : {}),
            ...(roleHealthWarnings.length > 0 ? { roleHealthWarnings } : {}),
            ...(selectedOption
              ? {
                  inheritedFromProposal: {
                    bundleId: proposalBundleId,
                    optionId: selectedOption.id,
                    ...(inheritedProductionTrack
                      ? { productionTrack: inheritedProductionTrack }
                      : {}),
                    ...(inheritedTheme ? { recommendedTheme: inheritedTheme } : {}),
                    ...(inheritedThemeOverrides ? { themeOverrides: inheritedThemeOverrides } : {}),
                    ...(inheritedMotionDesignBible
                      ? { motionDesignBible: inheritedMotionDesignBible }
                      : {}),
                    ...(inheritedPacingBlueprint
                      ? { pacingBlueprint: inheritedPacingBlueprint }
                      : {}),
                    ...(inheritedStoryBlueprint ? { storyBlueprint: inheritedStoryBlueprint } : {}),
                    ...(inheritedWorldEngineSpec
                      ? { worldEngineSpec: inheritedWorldEngineSpec }
                      : {}),
                    ...(inheritedDiffusionDefaults
                      ? { diffusionDefaults: inheritedDiffusionDefaults }
                      : {}),
                  },
                }
              : {}),
            ...(brainCreationModeGate.advisory
              ? { creationModeAdvisory: brainCreationModeGate.advisory }
              : {}),
          },
        };
      }
      if (action === "get") {
        const rawProjectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        if (!rawProjectId) {
          throw new Error(
            "media_project(get) requires 'projectId' (projectDir alone is not sufficient for action='get').",
          );
        }
        const project = workspace.loadProject(rawProjectId);
        if (typeof args.shotId === "string" && args.shotId.trim()) {
          const shot = project.storyboard.shots.find((s) => s.id === args.shotId);
          if (!shot) throw new Error(`Unknown shot '${args.shotId}' in project '${project.id}'.`);
          return {
            data: {
              ...project,
              storyboard: { ...project.storyboard, shots: [shot] },
              references: project.references.filter((r) => r.shotId === args.shotId),
              comparisons: project.comparisons.filter((c) => c.shotId === args.shotId),
            },
          };
        }
        return { data: project };
      }
      if (action === "list") {
        return { data: { projects: workspace.listProjects() } };
      }
      if (action === "cleanup") {
        return {
          data: cleanupProjectBuild(
            { workspace, repoRoot, renderer },
            String(args.projectId ?? ""),
            {
              dryRun: args.dryRun === true,
              ...(typeof args.tempFiles === "boolean" ? { tempFiles: args.tempFiles } : {}),
              ...(typeof args.shotPreviews === "boolean"
                ? { shotPreviews: args.shotPreviews }
                : {}),
              ...(typeof args.shotStills === "boolean" ? { shotStills: args.shotStills } : {}),
              ...(typeof args.supersededFinalRenders === "boolean"
                ? { supersededFinalRenders: args.supersededFinalRenders }
                : {}),
              ...(typeof args.comparisons === "boolean" ? { comparisons: args.comparisons } : {}),
              ...(typeof args.rejectedDraftClips === "boolean"
                ? { rejectedDraftClips: args.rejectedDraftClips }
                : {}),
              ...(typeof args.deduplicatedDiffusionClips === "boolean"
                ? {
                    deduplicatedDiffusionClips: args.deduplicatedDiffusionClips,
                  }
                : {}),
              ...(typeof args.orphanCustomShots === "boolean"
                ? { orphanCustomShots: args.orphanCustomShots }
                : {}),
              ...(typeof args.unusedAssets === "boolean"
                ? { unusedAssets: args.unusedAssets }
                : {}),
              ...(typeof args.remotionBundles === "boolean"
                ? { remotionBundles: args.remotionBundles }
                : {}),
              ...(typeof args.webpackCache === "boolean"
                ? { webpackCache: args.webpackCache }
                : {}),
            },
          ),
        };
      }
      if (action === "clear_cache") {
        return {
          data: clearCache(
            { repoRoot, dataRoot, renderer },
            {
              dryRun: args.dryRun === true,
              ...(typeof args.webpackCache === "boolean"
                ? { webpackCache: args.webpackCache }
                : {}),
              ...(typeof args.vitestCache === "boolean" ? { vitestCache: args.vitestCache } : {}),
              ...(typeof args.remotionBundles === "boolean"
                ? { remotionBundles: args.remotionBundles }
                : {}),
              ...(typeof args.workerRuns === "boolean" ? { workerRuns: args.workerRuns } : {}),
            },
          ),
        };
      }
      throw new Error(`Unknown media_project action '${action}'`);
    },

    media_ideation: async function handleMediaIdeation(
      args: Record<string, unknown>,
      signal?: AbortSignal,
      run?: {
        jobId?: string;
        onSpawn?: (pid: number | undefined) => void;
        onActivity?: () => void;
      },
    ): Promise<MediaToolOutcome> {
      const action = String(args.action ?? "list");
      if (action === "save") {
        const raw = loadJsonArg<Record<string, unknown>>(
          args.bundle,
          args.bundleFilePath,
          "bundle",
        );
        const domain = raw.domain === "image" ? "image" : "video";
        let bundle = CreativeProposalBundleSchema.parse({ ...raw, domain });
        const config = readLegacyConfig();
        const videoProviders = config.videoProviders;
        const defaultsData = readDiffusionDefaults(dataRoot);
        if (domain === "video") {
          const hydrateConfig = (
            explicit?: typeof bundle.diffusionConfig,
            fallback?: typeof bundle.diffusionConfig,
          ) => {
            const pref = resolvePreferredProviderId({
              providers: videoProviders,
              defaults: defaultsData,
              explicitProviderId: explicit?.providerId,
              proposalProviderId: fallback?.providerId,
            });
            const provider = pref.providerId
              ? videoProviders.find((entry) => entry.id === pref.providerId)
              : undefined;
            if (!provider) {
              return {
                config: explicit ?? fallback,
                sources: undefined,
              };
            }
            const resolved = resolveEffectiveDiffusionParams({
              provider,
              defaults: defaultsData,
              explicit,
              proposal: fallback,
            });
            return {
              config: resolved.effective,
              sources: resolved.paramSources as Record<string, any>,
            };
          };
          const hydratedBundle = hydrateConfig(bundle.diffusionConfig);
          bundle = CreativeProposalBundleSchema.parse({
            ...bundle,
            ...(hydratedBundle.config ? { diffusionConfig: hydratedBundle.config } : {}),
            ...(hydratedBundle.sources ? { diffusionConfigSource: hydratedBundle.sources } : {}),
            proposals: bundle.proposals.map((opt) => {
              const hydratedOpt = hydrateConfig(opt.diffusionConfig, bundle.diffusionConfig);
              return {
                ...opt,
                ...(hydratedOpt.config ? { diffusionConfig: hydratedOpt.config } : {}),
                ...(hydratedOpt.sources ? { diffusionConfigSource: hydratedOpt.sources } : {}),
              };
            }),
          });
        }
        const richnessAudit = evaluateProposalBundleRichness(bundle);
        if (args.strictRichness === true && !richnessAudit.passed) {
          throw new Error(
            `Media proposal bundle failed Phase-1 richness gate (score=${richnessAudit.score}/100): ${richnessAudit.warnings.join("; ")}`,
          );
        }
        const projectId = String(args.projectId ?? "media-default");
        const { audioBriefSummary } = buildCompactMediaProjectContext(workspace, projectId);
        const directorState = getReadyRoleExecutors(config, "director");
        const directorRunId =
          typeof args.directorRunId === "string" && args.directorRunId.trim()
            ? args.directorRunId.trim()
            : undefined;
        const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId,
          role: "director",
          action: "media_ideation(save)",
          roleEnabled: directorState.enabled,
          readyExecutorIds: directorState.readyExecutorIds,
          usedPlatformRole: Boolean(directorRunId),
          runId: directorRunId,
          bypassReason:
            typeof args.bypassRoleReason === "string" ? args.bypassRoleReason : undefined,
          failedRunId: typeof args.failedRunId === "string" ? args.failedRunId : undefined,
          verifyFailedRunId: (failedRunId, { role, roleInstance }) => {
            const failed = (outcome?: string) => outcome === "failed" || outcome === "timed_out";
            if (/^[\w-][\w.-]*$/.test(failedRunId)) {
              try {
                const job = ctx.jobManager.getJob(failedRunId);
                if (
                  job?.projectId === projectId &&
                  job.domain === "video" &&
                  job.role === (roleInstance ?? role) &&
                  failed(job.status)
                )
                  return true;
              } catch (error) {
                if (!(error instanceof PlatformPathError)) throw error;
              }
            }
            return (
              workspace.projectExists(projectId) &&
              workspace
                .listRoleProvenance(projectId)
                .some(
                  (entry) =>
                    entry.runId === failedRunId &&
                    entry.role === role &&
                    (!roleInstance || entry.roleInstance === roleInstance) &&
                    entry.authoredBy === "platform_role" &&
                    failed(entry.outcome),
                )
            );
          },
        });
        const saved = store.saveProposalBundle({
          id: typeof args.bundleId === "string" ? args.bundleId : undefined,
          projectId,
          title: typeof args.title === "string" ? args.title : undefined,
          bundle,
          directorRunId,
          roleProvenance: gateRes.provenance,
        });
        if (workspace.projectExists(projectId)) {
          workspace.recordRoleProvenance?.(projectId, gateRes.provenance);
        }
        const roleExecutionRoster = buildRoleExecutionRoster({
          repoRoot,
          configPath: options.legacyPluginsConfigPath,
        });
        const diffusionRoster = getDiffusionRoster();
        const pacingOverview = bundle.proposals.map((opt) => ({
          id: opt.id,
          title: opt.title,
          ...(opt.productionTrack ? { productionTrack: opt.productionTrack } : {}),
          ...(opt.pacingBlueprint
            ? {
                rhythmArchetype: opt.pacingBlueprint.rhythmArchetype,
                minShotSec: opt.pacingBlueprint.minShotSec,
                maxShotSec: opt.pacingBlueprint.maxShotSec,
                contrastRatio: opt.pacingBlueprint.contrastRatio,
                segmentCount: opt.pacingBlueprint.segments.length,
              }
            : { pacingBlueprintMissing: true }),
        }));
        const saveGate = defaultBrainGatePort.evaluateProposalGate({
          bundleId: saved.id,
          availableOptionIds: bundle.proposals.map((p) => p.id),
        });
        return {
          data: {
            ...saved,
            roleProvenance: gateRes.provenance,
            ...(gateRes.advisory ? { roleDispatchAdvisory: gateRes.advisory } : {}),
            richnessAudit,
            pacingOverview,
            roleExecutionRoster,
            diffusionRoster,
            ...(audioBriefSummary ? { audioBriefSummary } : {}),
            proposalGate: {
              status: saveGate.status,
              requiresUserConfirmation: saveGate.status === "awaiting_user_selection",
              bundleId: saved.id,
              optionIds: bundle.proposals.map((p) => p.id),
              nextStep:
                "Present all 3-4 proposals (including each option's per-segment duration table from pacingBlueprint) + roleExecutionRoster + diffusionRoster to the user and wait for explicit media_ideation(action='select') confirmation before generating visual assets.",
            },
          },
        };
      }
      if (action === "update") {
        const bundleId = String(args.bundleId ?? "");
        const existing = store.getProposalBundle(bundleId);
        if (!existing) throw new Error(`Proposal bundle '${bundleId}' not found`);
        if (
          typeof args.expectedUpdatedAt === "string" &&
          args.expectedUpdatedAt !== existing.updatedAt
        ) {
          throw new Error(
            `Proposal bundle '${bundleId}' update conflict: expected updatedAt='${args.expectedUpdatedAt}', actual='${existing.updatedAt}'.`,
          );
        }
        const optionId =
          typeof args.optionId === "string" && args.optionId.trim()
            ? args.optionId.trim()
            : typeof args.selectedProposalId === "string" && args.selectedProposalId.trim()
              ? args.selectedProposalId.trim()
              : undefined;
        const patchRaw = loadJsonArg<Record<string, unknown>>(
          args.diffusionConfig,
          undefined,
          "diffusionConfig",
        );
        const patch = DiffusionReusableParamsPatchSchema.parse(patchRaw);
        const videoProviders = readLegacyConfig().videoProviders;
        const defaultsData = readDiffusionDefaults(dataRoot);
        const validateMerged = (merged: ReturnType<typeof mergeDiffusionConfigPatch>) => {
          const pref = resolvePreferredProviderId({
            providers: videoProviders,
            defaults: defaultsData,
            explicitProviderId: merged.providerId,
          });
          const provider = pref.providerId
            ? videoProviders.find((entry) => entry.id === pref.providerId)
            : undefined;
          if (!provider) return { warnings: [] as string[], sources: undefined };
          const check = validateDiffusionParamsForProvider(provider, merged);
          if (!check.ok) {
            throw new Error(
              `Invalid diffusionConfig for proposal '${bundleId}': ${check.errors.join("; ")}`,
            );
          }
          const resolved = resolveEffectiveDiffusionParams({
            provider,
            defaults: defaultsData,
            explicit: merged,
          });
          return {
            warnings: check.warnings,
            sources: resolved.paramSources as Record<string, any>,
          };
        };

        let nextBundle = structuredClone(existing.bundle);
        let warnings: string[] = [];
        if (optionId) {
          const idx = nextBundle.proposals.findIndex(
            (p) => p.id.toLowerCase() === optionId.toLowerCase(),
          );
          if (idx < 0) {
            throw new Error(`Proposal option '${optionId}' not found in bundle '${bundleId}'.`);
          }
          const currentOpt = nextBundle.proposals[idx]!;
          const merged = mergeDiffusionConfigPatch(
            currentOpt.diffusionConfig ?? nextBundle.diffusionConfig,
            patch,
          );
          const validated = validateMerged(merged);
          warnings = validated.warnings;
          nextBundle.proposals[idx] = {
            ...currentOpt,
            diffusionConfig: merged,
            ...(validated.sources ? { diffusionConfigSource: validated.sources } : {}),
          };
        } else {
          const merged = mergeDiffusionConfigPatch(nextBundle.diffusionConfig, patch);
          const validated = validateMerged(merged);
          warnings = validated.warnings;
          nextBundle.diffusionConfig = merged;
          if (validated.sources) {
            nextBundle.diffusionConfigSource = validated.sources;
          }
        }
        nextBundle = CreativeProposalBundleSchema.parse(nextBundle);
        // Editing a proposal NEVER writes back global last-used defaults; write-back happens only on successful video generation.
        const saved = store.saveProposalBundle({
          id: existing.id,
          projectId: existing.projectId,
          title: typeof args.title === "string" ? args.title : existing.title,
          bundle: nextBundle,
          selectedProposalId: existing.selectedProposalId,
        });
        return {
          data: {
            ...saved,
            updatedScope: optionId ? "option" : "bundle",
            ...(optionId ? { optionId } : {}),
            defaultsWrittenBack: false,
            ...(warnings.length > 0 ? { warnings } : {}),
            diffusionRoster: getDiffusionRoster(),
          },
        };
      }
      if (action === "get") {
        const found = store.getProposalBundle(String(args.bundleId ?? ""));
        if (!found) throw new Error(`Proposal bundle '${String(args.bundleId)}' not found`);
        return { data: found };
      }
      if (action === "list") {
        const domain = args.domain === "image" || args.domain === "video" ? args.domain : undefined;
        const bundles = store.listProposalBundles({
          projectId: typeof args.projectId === "string" ? args.projectId : undefined,
          domain,
        });
        return {
          data: {
            bundles: args.detail === "summary" ? bundles.map(summarizeProposalBundle) : bundles,
          },
        };
      }
      if (action === "select") {
        const selected = store.selectProposalOption(
          String(args.bundleId ?? ""),
          String(args.selectedProposalId ?? ""),
          { notes: typeof args.notes === "string" ? args.notes : undefined },
        );
        const selectGate = defaultBrainGatePort.evaluateProposalGate({
          bundleId: selected.id,
          selectedOptionId: selected.selectedProposalId,
          availableOptionIds: selected.bundle.proposals.map((p) => p.id),
        });
        return {
          data: {
            ...(args.detail === "summary" ? summarizeProposalBundle(selected) : selected),
            proposalGate: {
              status: selectGate.status,
              requiresUserConfirmation: false,
              bundleId: selected.id,
              selectedProposalId: selected.selectedProposalId,
              readyForProduction: selectGate.status === "approved",
            },
          },
        };
      }
      if (action === "dispatch_director") {
        signal?.throwIfAborted();
        const targetProjectId = String(args.projectId ?? "media-default");
        if (args.async === true && args.dryRun !== true) {
          const queued = ctx.jobManager.createJob({
            projectId: targetProjectId,
            domain: "video",
            role: "director",
            executorId: typeof args.executorId === "string" ? args.executorId : "auto",
          });
          const job = ctx.jobManager.startJob(queued, async (jobSignal, onSpawn, onActivity) => {
            const { data } = await handleMediaIdeation({ ...args, async: false }, jobSignal, {
              jobId: queued.jobId,
              onSpawn,
              onActivity,
            });
            return { outputMeta: { result: data } };
          });
          return { data: { async: true, job } };
        }
        const directorMode = DirectorModeSchema.parse(args.directorMode ?? "ideation");
        const { audioBriefSummary, compactAudioJson, compactStoryboardJson, compactLyricsJson } =
          buildCompactMediaProjectContext(workspace, targetProjectId, {
            forIdeation: directorMode === "ideation",
          });
        let lockedProposal: Record<string, unknown> | undefined;
        if (directorMode !== "ideation" && workspace.projectExists(targetProjectId)) {
          const storyboard =
            compactStoryboardJson && "proposalBundleId" in compactStoryboardJson
              ? compactStoryboardJson
              : undefined;
          const lockedBundle =
            store
              .listProposalBundles({ projectId: targetProjectId })
              .find((b) => Boolean(b.selectedProposalId)) ??
            (storyboard?.proposalBundleId
              ? store.getProposalBundle(storyboard.proposalBundleId)
              : undefined);
          const selectedOptionId =
            lockedBundle?.selectedProposalId ??
            (lockedBundle?.id === storyboard?.proposalBundleId
              ? storyboard?.proposalOptionId
              : undefined);
          const option = lockedBundle?.bundle.proposals.find((p) => p.id === selectedOptionId);
          if (lockedBundle && option) {
            lockedProposal = {
              bundleId: lockedBundle.id,
              selectedProposalId: option.id,
              title: option.title,
              productionTrack: option.productionTrack,
              thematicLens: option.thematicLens,
              styleDirection: option.styleDirection,
              storyBlueprint: option.storyBlueprint,
              worldEngineSpec: option.worldEngineSpec,
              motionDesignBible: option.motionDesignBible,
              pacingBlueprint: option.pacingBlueprint,
              visualWorld: option.visualWorld,
              lookAndCraft: option.lookAndCraft,
              cinematography: option.cinematography,
              audioDirection: option.audioDirection,
              flowStructure: option.flowStructure,
              preservedUserConstraints: option.preservedUserConstraints,
              selectionNotes: lockedBundle.selectionNotes,
              userIntentAnchor: lockedBundle.bundle.userIntentAnchor,
            };
          }
        }
        const contextEntries = [
          ["storyboard-compact.json", compactStoryboardJson],
          ["audio-analysis-compact.json", compactAudioJson],
          ["lyrics-compact.json", compactLyricsJson],
          ["locked-proposal.json", lockedProposal],
          [
            "storyboard-schema-hints.json",
            directorMode === "storyboard" ? buildStoryboardSchemaHints() : undefined,
          ],
        ] as const;
        const autoContextFiles: Record<string, string> = {};
        let contextDir: string | undefined;
        try {
          for (const [fileName, content] of contextEntries) {
            if (!content) continue;
            contextDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "agentforge-director-context-"));
            const file = path.join(contextDir, fileName);
            autoContextFiles[fileName] = file;
            fs.writeFileSync(file, JSON.stringify(content), "utf8");
          }
          const directorResult = await defaultDirectorRolePort.dispatch({
            repoRoot,
            dataRoot,
            configPath: options.legacyPluginsConfigPath,
            projectId: targetProjectId,
            domain: "video",
            mode: directorMode,
            brief: String(args.brief ?? args.notes ?? ""),
            userStyleNotes:
              typeof args.userStyleNotes === "string" ? args.userStyleNotes : undefined,
            candidateId: typeof args.candidateId === "string" ? args.candidateId : undefined,
            executorId: typeof args.executorId === "string" ? args.executorId : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: typeof args.effort === "string" ? args.effort : undefined,
            timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : undefined,
            skills: Array.isArray(args.skills)
              ? args.skills.filter((s): s is string => typeof s === "string")
              : undefined,
            styleSkills: Array.isArray(args.styleSkills)
              ? args.styleSkills.filter((s): s is string => typeof s === "string")
              : undefined,
            contextFiles: contextDir ? autoContextFiles : undefined,
            skillSearchRoots: [
              "host/skills",
              "domains/video/skills/domain",
              "domains/video/skills/styles",
            ],
            dryRun: args.dryRun === true,
            signal,
            onSpawn: run?.onSpawn,
            onActivity: run?.onActivity,
          });
          signal?.throwIfAborted();
          const roleProvenance =
            directorResult.mode === "executed"
              ? defaultBrainGatePort.evaluateRoleDispatchGate({
                  role: "director",
                  roleInstance: directorResult.roleInstance,
                  action: `media_ideation(dispatch_director:${directorMode})`,
                  roleEnabled: true,
                  readyExecutorIds: directorResult.selectedExecutorId
                    ? [directorResult.selectedExecutorId]
                    : [],
                  usedPlatformRole: true,
                  executorId: directorResult.selectedExecutorId,
                  model: directorResult.effectiveModel,
                  runId: path.basename(directorResult.isolatedWorkDir),
                }).provenance
              : undefined;
          const jobId = run?.jobId;
          if (jobId && !tryBeginJobCommit(dataRoot, jobId).allowed) {
            throw new Error(`Director job '${jobId}' cannot commit its result`);
          }
          const savedBundle =
            roleProvenance &&
            directorMode === "ideation" &&
            directorResult.proposals &&
            args.autoSave !== false
              ? store.saveProposalBundle({
                  id: typeof args.bundleId === "string" ? args.bundleId : undefined,
                  projectId: targetProjectId,
                  title: typeof args.title === "string" ? args.title : undefined,
                  bundle: directorResult.proposals,
                  directorRunId: roleProvenance.runId,
                  roleProvenance,
                })
              : undefined;
          if (roleProvenance && workspace.projectExists(targetProjectId)) {
            workspace.recordRoleProvenance?.(targetProjectId, roleProvenance);
          }
          if (jobId) markJobCommitted(dataRoot, jobId);
          const directorPacingOverview = directorResult.proposals?.proposals.map((opt) => ({
            id: opt.id,
            title: opt.title,
            ...(opt.productionTrack ? { productionTrack: opt.productionTrack } : {}),
            ...(opt.pacingBlueprint
              ? {
                  rhythmArchetype: opt.pacingBlueprint.rhythmArchetype,
                  minShotSec: opt.pacingBlueprint.minShotSec,
                  maxShotSec: opt.pacingBlueprint.maxShotSec,
                  contrastRatio: opt.pacingBlueprint.contrastRatio,
                  segmentCount: opt.pacingBlueprint.segments.length,
                }
              : { pacingBlueprintMissing: true }),
          }));
          const ideationGate =
            directorMode === "ideation"
              ? defaultBrainGatePort.evaluateProposalGate({
                  bundleId: savedBundle?.id,
                  availableOptionIds: directorResult.proposals?.proposals.map((p) => p.id),
                })
              : undefined;
          return {
            data: {
              ...directorResult,
              ...(roleProvenance ? { roleProvenance } : {}),
              ...(savedBundle ? { bundleId: savedBundle.id, savedBundle } : {}),
              ...(directorPacingOverview ? { pacingOverview: directorPacingOverview } : {}),
              ...(audioBriefSummary ? { audioBriefSummary } : {}),
              ...(ideationGate
                ? {
                    proposalGate: {
                      status: ideationGate.status,
                      requiresUserConfirmation: ideationGate.status === "awaiting_user_selection",
                      ...(savedBundle ? { bundleId: savedBundle.id } : {}),
                      nextStep: `${savedBundle ? "Present" : "Save and present"} the 3-4 proposals (with per-segment duration tables from pacingBlueprint) + roleExecutionRoster + diffusionRoster to the user and wait for explicit media_ideation(select) confirmation.`,
                    },
                  }
                : {}),
            },
          };
        } finally {
          if (contextDir) {
            for (const file of Object.values(autoContextFiles)) {
              fs.rmSync(file, { force: true });
            }
            fs.rmdirSync(contextDir);
          }
        }
      }
      throw new Error(`Unknown media_ideation action '${action}'`);
    },
  };
}
