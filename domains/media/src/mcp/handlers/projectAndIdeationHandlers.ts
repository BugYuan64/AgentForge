import fs from "node:fs";
import path from "node:path";
import { readDiffusionDefaults } from "../../../../../platform/config/diffusionDefaultsStore.js";
import { isToolDisabled } from "../../../../../platform/config/runtimeContext.js";
import {
  CREATION_MODE_ADVISORY,
  CreativeProposalBundleSchema,
  DiffusionReusableParamsPatchSchema,
  DiffusionReusableParamsSchema,
  DirectorModeSchema,
  evaluateProposalBundleRichness,
} from "../../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../../platform/core/projectRoots.js";
import { dispatchPlatformDirector } from "../../../../../platform/orchestration/index.js";
import { buildRoleExecutionRoster } from "../../../../../platform/workers/index.js";
import { StoryboardSchema, type VideoCategory } from "../../shared/contracts/index.js";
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
  loadJsonArg,
  type MediaHandlerContext,
  type MediaToolOutcome,
} from "./context.js";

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
        const proposalBundleId =
          typeof args.proposalBundleId === "string" && args.proposalBundleId.trim()
            ? args.proposalBundleId.trim()
            : undefined;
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
          effectiveDiffusionDefaults !== undefined
        ) {
          workspace.updateStoryboard(created.id, {
            ...created.storyboard,
            ...(customWidth !== undefined ? { width: customWidth } : {}),
            ...(customHeight !== undefined ? { height: customHeight } : {}),
            ...(hasThemeOverrides ? { themeOverrides: effectiveThemeOverrides as any } : {}),
            ...(effectiveDiffusionDefaults !== undefined
              ? { diffusionDefaults: effectiveDiffusionDefaults }
              : {}),
          });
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
                mod.discoverCapabilities(provider, process.env, { includeAccount: true }),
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
        return {
          data: {
            projectKind,
            project: compactProjectEnvelope(reloaded, args.includeEnvelope === true),
            ...(providerWarnings.length > 0 ? { providerWarnings } : {}),
            ...(roleHealthWarnings.length > 0 ? { roleHealthWarnings } : {}),
            ...(selectedOption
              ? {
                  inheritedFromProposal: {
                    bundleId: proposalBundleId,
                    optionId: selectedOption.id,
                    ...(inheritedTheme ? { recommendedTheme: inheritedTheme } : {}),
                    ...(inheritedThemeOverrides ? { themeOverrides: inheritedThemeOverrides } : {}),
                    ...(inheritedDiffusionDefaults
                      ? { diffusionDefaults: inheritedDiffusionDefaults }
                      : {}),
                  },
                }
              : {}),
            ...(creationMode ? {} : { creationModeAdvisory: CREATION_MODE_ADVISORY }),
          },
        };
      }
      if (action === "get") {
        const project = workspace.loadProject(String(args.projectId ?? ""));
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
                ? { deduplicatedDiffusionClips: args.deduplicatedDiffusionClips }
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

    media_ideation: async (args) => {
      const action = String(args.action ?? "list");
      if (action === "save") {
        const raw = loadJsonArg<Record<string, unknown>>(
          args.bundle,
          args.bundleFilePath,
          "bundle",
        );
        const domain = raw.domain === "image" ? "image" : "video";
        let bundle = CreativeProposalBundleSchema.parse({ ...raw, domain });
        const videoProviders = readLegacyConfig().videoProviders;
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
        const saved = store.saveProposalBundle({
          id: typeof args.bundleId === "string" ? args.bundleId : undefined,
          projectId: String(args.projectId ?? "media-default"),
          title: typeof args.title === "string" ? args.title : undefined,
          bundle,
        });
        const roleExecutionRoster = buildRoleExecutionRoster({
          repoRoot,
          configPath: options.legacyPluginsConfigPath,
        });
        const diffusionRoster = getDiffusionRoster();
        return {
          data: { ...saved, richnessAudit, roleExecutionRoster, diffusionRoster },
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
        return {
          data: {
            bundles: store.listProposalBundles({
              projectId: typeof args.projectId === "string" ? args.projectId : undefined,
              domain,
            }),
          },
        };
      }
      if (action === "select") {
        return {
          data: store.selectProposalOption(
            String(args.bundleId ?? ""),
            String(args.selectedProposalId ?? ""),
            { notes: typeof args.notes === "string" ? args.notes : undefined },
          ),
        };
      }
      if (action === "dispatch_director") {
        const targetProjectId = String(args.projectId ?? "media-default");
        const autoContextFiles: Record<string, string> = {};
        if (targetProjectId && workspace.projectExists(targetProjectId)) {
          const { projectDir } = workspace.getProjectPaths(targetProjectId);
          const sbPath = path.join(projectDir, "storyboard.json");
          if (fs.statSync(sbPath, { throwIfNoEntry: false })?.isFile()) {
            autoContextFiles["storyboard.json"] = sbPath;
          }
          const audioDir = path.join(projectDir, "audio-analysis");
          if (fs.statSync(audioDir, { throwIfNoEntry: false })?.isDirectory()) {
            const audioFiles = fs
              .readdirSync(audioDir)
              .filter((f) => f.endsWith(".json"))
              .sort();
            const latestAudio = audioFiles.at(-1);
            if (latestAudio) {
              autoContextFiles["audio-analysis.json"] = path.join(audioDir, latestAudio);
            }
          }
          const proj = workspace.loadProject(targetProjectId);
          if (proj.storyboard.lyricsAssetId) {
            try {
              const lyricPath = workspace.resolveAssetAbsolutePath(
                targetProjectId,
                proj.storyboard.lyricsAssetId,
              );
              if (fs.statSync(lyricPath, { throwIfNoEntry: false })?.isFile()) {
                autoContextFiles["lyrics.json"] = lyricPath;
              }
            } catch {
              // Optional lyrics asset.
            }
          }
        }
        const directorResult = await dispatchPlatformDirector({
          repoRoot,
          dataRoot,
          projectId: targetProjectId,
          domain: "media",
          mode: DirectorModeSchema.parse(args.directorMode ?? "ideation"),
          brief: String(args.brief ?? args.notes ?? ""),
          userStyleNotes: typeof args.userStyleNotes === "string" ? args.userStyleNotes : undefined,
          candidateId: typeof args.candidateId === "string" ? args.candidateId : undefined,
          executorId: typeof args.executorId === "string" ? args.executorId : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          effort: typeof args.effort === "string" ? args.effort : undefined,
          skills: Array.isArray(args.skills)
            ? args.skills.filter((s): s is string => typeof s === "string")
            : undefined,
          contextFiles: Object.keys(autoContextFiles).length > 0 ? autoContextFiles : undefined,
          skillSearchRoots: [
            "host/skills",
            "domains/media/skills/builtin",
            "domains/media/skills/styles",
          ],
          dryRun: args.dryRun === true,
        });
        return { data: directorResult };
      }
      throw new Error(`Unknown media_ideation action '${action}'`);
    },
  };
}
