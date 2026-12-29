import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readDiffusionDefaults } from "../../../../../platform/config/diffusionDefaultsStore.js";
import { DiffusionReusableParamsPatchSchema } from "../../../../../platform/contracts/diffusionDefaults.js";
import type { RoleProvenanceEntry } from "../../../../../platform/contracts/roles.js";
import { platformShortId, sha256FileStream } from "../../../../../platform/core/hash.js";
import { defaultToolDriverRegistry } from "../../../../../platform/plugins/toolDriver.js";
import {
  createFailedRunVerifier,
  defaultBrainGatePort,
} from "../../../../../platform/roles/index.js";
import {
  analyzeAudioTrack,
  importLyricCaptionsAsset,
  planAutoSfxCues,
  syncAudioTimeline,
} from "../../shared/audio.js";
import {
  AssetRecordSchema,
  computeShotTimeline,
  type LyricStylePreset,
  ShotSchema,
  type Storyboard,
  StoryboardSchema,
  totalStoryboardFrames,
} from "../../shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../shared/directorAdvisories.js";
import {
  assembleMasterTimeline,
  buildSilenceDuckingCues,
  MasterSlicePlanSchema,
  SilenceRangeSchema,
} from "../../shared/masterAssembler.js";
import {
  colorMatchAsset,
  concatSeamlessVideoClipsAsset,
  cropImageAsset,
  extractAudioFromVideoAsset,
  extractVideoFrameAsset,
  sliceAudioAsset,
  speedRampVideoAsset,
  transcribeAudioAssetAsr,
  trimVideoAsset,
  upscaleImageAsset,
} from "../../shared/mediaEdit.js";
import { probeMedia } from "../../shared/mediaProbe.js";
import { resolveContainedPath } from "../../shared/paths.js";
import { getAllowedCustomShotImports } from "../../shared/pluginRegistry.js";
import { applyShotPreset } from "../../shared/productionPresets.js";
import { importLibraryAsset } from "../../shared/resourceLibrary.js";
import { buildStoryboardSchemaHints } from "../../shared/storyboardSchemaHints.js";
import { defaultTtsProviderRegistry } from "../../shared/ttsRegistry.js";
import { withProjectDirLock } from "../../shared/workspace.js";
import {
  writeCustomShot,
  writeCustomShotsBatch,
  writeSharedShotModule,
} from "../../video-code/customShotSandbox.js";
import {
  mergeDiffusionConfigPatch,
  resolvePreferredProviderId,
  validateDiffusionParamsForProvider,
} from "../../video-diffusion/diffusionDefaults.js";
import { DiffusionJobLedger } from "../../video-diffusion/jobLedger.js";
import {
  compactProjectEnvelope,
  getReadyRoleExecutors,
  loadJsonArg,
  type MediaHandlerContext,
  type MediaToolOutcome,
  summarizeProjectMutation,
} from "./context.js";

const LYRIC_STYLE_PRESETS = new Set([
  "paper_ticket",
  "karaoke_poster",
  "verse_clean",
  "cinema_letterbox",
  "bilingual_anime",
]);

const AssetMasterSliceSchema = MasterSlicePlanSchema.extend({
  sourcePath: MasterSlicePlanSchema.shape.sourcePath.optional(),
  sourceAssetId: z.string().trim().min(1).optional(),
}).refine((slice) => Boolean(slice.sourcePath) !== Boolean(slice.sourceAssetId), {
  message: "Each slice requires exactly one of sourcePath or sourceAssetId",
});

const SilenceRangesSchema = z.array(SilenceRangeSchema).max(64);

function compactStoryboardSchemaHints() {
  const { storyboard, shots, category } = buildStoryboardSchemaHints();
  return {
    storyboardRequired: storyboard.required,
    category,
    shotDiscriminator: shots.discriminator,
    shotRequired: shots.shared.required,
    shotVariants: Object.fromEntries(
      Object.entries(shots.variants).map(([kind, fields]) => [kind, fields.required]),
    ),
  };
}

function storyboardValidationSummary({
  projectId,
  revision = null,
  storyboardPath = null,
  storyboard,
  warnings = [],
  issues = [],
}: {
  projectId: string;
  revision?: number | null;
  storyboardPath?: string | null;
  storyboard?: Storyboard;
  warnings?: string[];
  issues?: Array<{ path: Array<string | number>; message: string }>;
}) {
  const totalFrames = storyboard ? totalStoryboardFrames(storyboard) : null;
  const valid = issues.length === 0;
  return {
    ok: valid,
    projectId: projectId || null,
    revision,
    shotCount: storyboard?.shots.length ?? null,
    totalFrames,
    durationSec: storyboard && totalFrames !== null ? totalFrames / storyboard.fps : null,
    valid,
    warnings,
    issues,
    storyboardPath,
  };
}

function isLyricStylePreset(value: unknown): value is LyricStylePreset {
  return typeof value === "string" && LYRIC_STYLE_PRESETS.has(value);
}

export function createTimelineHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { repoRoot, dataRoot, workspace, readLegacyConfig } = ctx;
  return {
    storyboard_manage: async (args) => {
      const action = String(args.action ?? "get");
      const projectId = String(args.projectId ?? "");
      if (action === "schema") {
        return { data: buildStoryboardSchemaHints() };
      }
      if (action === "get") {
        const sb = workspace.loadProject(projectId).storyboard;
        if (args.compact === true && args.includeEnvelope !== true && sb.audioEnergyEnvelope) {
          const { audioEnergyEnvelope: _omitted, ...rest } = sb;
          return {
            data: {
              ...rest,
              audioEnergyEnvelopeFrames: sb.audioEnergyEnvelope.rms.length,
            },
          };
        }
        return { data: sb };
      }
      if (action === "replace") {
        const parsed = StoryboardSchema.safeParse(
          loadJsonArg(args.storyboard, args.storyboardFilePath, "storyboard"),
        );
        if (!parsed.success) {
          const schemaHints = compactStoryboardSchemaHints();
          if (args.detail === "summary") {
            const project = workspace.loadProject(projectId);
            const { storyboardFile } = workspace.getProjectPaths(projectId);
            return {
              data: {
                ...storyboardValidationSummary({
                  projectId,
                  revision: project.revision,
                  storyboardPath: storyboardFile,
                  issues: parsed.error.issues,
                }),
                schemaHints,
              },
            };
          }
          const [first, ...remaining] = parsed.error.issues;
          throw new z.ZodError([
            first!,
            {
              code: "custom",
              path: ["schemaHints"],
              message: JSON.stringify(schemaHints),
            },
            ...remaining,
          ]);
        }
        let storyboard = parsed.data;
        let compensatedOverlapFrames = 0;
        if (args.compensateTransitionOverlaps === true && storyboard.shots.length > 1) {
          const timeline = computeShotTimeline(storyboard);
          const adjustedShots = storyboard.shots.map((shot) => ({ ...shot }));
          for (let i = 1; i < timeline.length; i++) {
            const overlap = timeline[i]!.overlapWithPrev;
            if (overlap > 0) {
              adjustedShots[i - 1]!.durationInFrames += overlap;
              compensatedOverlapFrames += overlap;
            }
          }
          if (compensatedOverlapFrames > 0) {
            storyboard = StoryboardSchema.parse({ ...storyboard, shots: adjustedShots });
          }
        }
        const directorEnabled =
          storyboard.shots.length > 1 &&
          typeof workspace.recordRoleProvenance === "function" &&
          readLegacyConfig?.()?.roles?.director?.enabled === true;
        let saved = workspace.updateStoryboard(projectId, storyboard);
        const { projectDir, storyboardFile } = workspace.getProjectPaths(projectId);
        const warnings: string[] = [];
        let roleDispatchAdvisory: string | undefined;
        if (directorEnabled) {
          const roleInstance = "video_storyboard_architect";
          const bypassReason =
            typeof args.bypassRoleReason === "string" ? args.bypassRoleReason.trim() : "";
          const failedRunId = typeof args.failedRunId === "string" ? args.failedRunId.trim() : "";
          const covered = saved.roleProvenance?.some((entry) => {
            if (entry.role !== "director" || entry.roleInstance !== roleInstance) return false;
            if (entry.authoredBy === "platform_role") {
              return entry.outcome === undefined || entry.outcome === "succeeded";
            }
            return (
              entry.bypassSeverity === "justified_fallback" &&
              Boolean(entry.bypassReason && entry.failedRunId) &&
              (!bypassReason || entry.bypassReason === bypassReason) &&
              (!failedRunId || entry.failedRunId === failedRunId)
            );
          });
          if (!covered) {
            roleDispatchAdvisory =
              "Manual storyboard override recorded without a matching director run or justified fallback.";
            const provenance: RoleProvenanceEntry = {
              role: "director",
              roleInstance,
              action: "storyboard_manage(replace)",
              authoredBy: "external_brain",
              bypassReason: "manual_override",
              bypassSeverity: "unjustified_bypass",
              recordedAt: new Date().toISOString(),
            };
            saved = workspace.recordRoleProvenance?.(projectId, provenance) ?? saved;
            warnings.push(roleDispatchAdvisory);
          }
        }
        const shotsDir = path.join(projectDir, "shots");
        const orphanShotFiles: string[] = [];
        const prunedOrphanShotFiles: string[] = [];
        if (fs.statSync(shotsDir, { throwIfNoEntry: false })?.isDirectory()) {
          const referenced = new Set(
            storyboard.shots
              .filter(
                (shot): shot is Extract<typeof shot, { kind: "custom" }> => shot.kind === "custom",
              )
              .map((shot) => shot.customFile.replaceAll("\\", "/").toLowerCase()),
          );
          for (const entry of fs.readdirSync(shotsDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith(".tsx")) continue;
            const rel = `shots/${entry.name}`;
            if (!referenced.has(rel.toLowerCase())) {
              orphanShotFiles.push(rel);
              if (args.pruneOrphanShots === true) {
                fs.unlinkSync(path.join(shotsDir, entry.name));
                prunedOrphanShotFiles.push(rel);
              }
            }
          }
          orphanShotFiles.sort();
          prunedOrphanShotFiles.sort();
        }
        const orphanWarning =
          orphanShotFiles.length === 0
            ? undefined
            : prunedOrphanShotFiles.length > 0
              ? `Pruned ${prunedOrphanShotFiles.length} unreferenced shot file(s).`
              : `Detected ${orphanShotFiles.length} unreferenced shot file(s) under shots/. Pass pruneOrphanShots=true or cleanup(orphanCustomShots=true) to remove.`;
        if (args.detail === "summary") {
          if (orphanWarning) warnings.push(orphanWarning);
          return {
            data: storyboardValidationSummary({
              projectId,
              revision: saved.revision,
              storyboardPath: storyboardFile,
              storyboard,
              warnings,
            }),
          };
        }
        return {
          data: {
            ...compactProjectEnvelope(saved, args.includeEnvelope === true),
            ...(roleDispatchAdvisory ? { roleDispatchAdvisory } : {}),
            ...(compensatedOverlapFrames > 0 ? { compensatedOverlapFrames } : {}),
            ...(orphanWarning ? { orphanShotFiles, orphanWarning } : {}),
            ...(prunedOrphanShotFiles.length > 0 ? { prunedOrphanShotFiles } : {}),
          },
        };
      }
      if (action === "upsert_shot") {
        const shot = ShotSchema.parse(loadJsonArg(args.shot, args.shotFilePath, "shot"));
        return {
          data: compactProjectEnvelope(
            workspace.upsertShot(
              projectId,
              shot,
              typeof args.insertIndex === "number" ? { index: args.insertIndex } : undefined,
            ),
            args.includeEnvelope === true,
          ),
        };
      }
      if (action === "delete_shot") {
        return {
          data: compactProjectEnvelope(
            workspace.deleteShot(projectId, String(args.shotId ?? "")),
            args.includeEnvelope === true,
          ),
        };
      }
      if (action === "set_props") {
        const project = workspace.loadProject(projectId);
        const shotId = String(args.shotId ?? "");
        const shot = project.storyboard.shots.find((s) => s.id === shotId);
        if (!shot) throw new Error(`Unknown shot '${shotId}'`);
        const updated = ShotSchema.parse({
          ...shot,
          props: { ...shot.props, ...(args.props as Record<string, unknown>) },
        });
        const videoAssetId = updated.props.videoAssetId;
        const replacementAsset =
          shot.visualDriver?.startsWith("diffusion_") &&
          typeof videoAssetId === "string" &&
          videoAssetId !== shot.props.videoAssetId
            ? project.assets.find((asset) => asset.id === videoAssetId)
            : undefined;
        const provenanceWarning =
          replacementAsset && !replacementAsset.diffusionProvenance
            ? `Replacement video asset '${videoAssetId}' has no diffusion provenance for shot '${shotId}'.`
            : undefined;
        const saved = workspace.upsertShot(projectId, updated);
        if (args.compact === true) {
          return {
            data: {
              ok: true,
              projectId: saved.id,
              shotId,
              revision: saved.revision,
              contentHash: saved.contentHash,
              ...(provenanceWarning ? { provenanceWarning } : {}),
            },
          };
        }
        return {
          data: {
            ...compactProjectEnvelope(saved, args.includeEnvelope === true),
            ...(provenanceWarning ? { provenanceWarning } : {}),
          },
        };
      }
      if (action === "set_diffusion_params") {
        const project = workspace.loadProject(projectId);
        const patchRaw = loadJsonArg<Record<string, unknown>>(
          args.diffusionParams,
          undefined,
          "diffusionParams",
        );
        const patch = DiffusionReusableParamsPatchSchema.parse(patchRaw);
        const shotId =
          typeof args.shotId === "string" && args.shotId.trim() ? args.shotId.trim() : undefined;
        const videoProviders = readLegacyConfig().videoProviders;
        const defaultsData = readDiffusionDefaults(dataRoot);
        const validateMerged = (
          merged: ReturnType<typeof mergeDiffusionConfigPatch>,
          fallbackProviderId?: string,
        ) => {
          const pref = resolvePreferredProviderId({
            providers: videoProviders,
            defaults: defaultsData,
            explicitProviderId: merged.providerId,
            storyboardProviderId: fallbackProviderId,
          });
          const provider = pref.providerId
            ? videoProviders.find((entry) => entry.id === pref.providerId)
            : undefined;
          if (!provider) return [] as string[];
          const check = validateDiffusionParamsForProvider(provider, merged);
          if (!check.ok) {
            throw new Error(`Invalid diffusionParams: ${check.errors.join("; ")}`);
          }
          return check.warnings;
        };

        if (shotId) {
          const shot = project.storyboard.shots.find((s) => s.id === shotId);
          if (!shot) throw new Error(`Unknown shot '${shotId}'`);
          const merged = mergeDiffusionConfigPatch(shot.diffusionParams, patch);
          const warnings = validateMerged(merged, project.storyboard.diffusionDefaults?.providerId);
          const updated = ShotSchema.parse({
            ...shot,
            diffusionParams: Object.keys(merged).length > 0 ? merged : undefined,
          });
          const saved = workspace.upsertShot(projectId, updated);
          return {
            data: {
              ok: true,
              scope: "shot",
              shotId,
              diffusionParams: merged,
              defaultsWrittenBack: false,
              ...(warnings.length > 0 ? { warnings } : {}),
              project: compactProjectEnvelope(saved, args.includeEnvelope === true),
            },
          };
        }

        const merged = mergeDiffusionConfigPatch(project.storyboard.diffusionDefaults, patch);
        const warnings = validateMerged(merged);
        const saved = workspace.updateStoryboard(projectId, {
          ...project.storyboard,
          diffusionDefaults: Object.keys(merged).length > 0 ? merged : undefined,
        });
        return {
          data: {
            ok: true,
            scope: "storyboard",
            diffusionDefaults: merged,
            defaultsWrittenBack: false,
            ...(warnings.length > 0 ? { warnings } : {}),
            project: compactProjectEnvelope(saved, args.includeEnvelope === true),
          },
        };
      }
      if (action === "validate") {
        const project = projectId ? workspace.loadProject(projectId) : undefined;
        const candidate =
          args.storyboard !== undefined || typeof args.storyboardFilePath === "string"
            ? loadJsonArg(args.storyboard, args.storyboardFilePath, "storyboard")
            : project?.storyboard;
        const parsed = StoryboardSchema.safeParse(candidate);
        const summaryContext = {
          projectId,
          revision: project?.revision,
          storyboardPath:
            typeof args.storyboardFilePath === "string" && args.storyboardFilePath.trim()
              ? path.resolve(args.storyboardFilePath)
              : project && args.detail === "summary"
                ? workspace.getProjectPaths(projectId).storyboardFile
                : undefined,
        };
        if (!parsed.success) {
          const issues = parsed.error.issues;
          const schemaHints = compactStoryboardSchemaHints();
          return {
            data: {
              ...(args.detail === "summary"
                ? storyboardValidationSummary({ ...summaryContext, issues })
                : { ok: false, issues }),
              schemaHints,
            },
          };
        }
        const storyboard = parsed.data;
        if (project) {
          const assetsById = new Map(project.assets.map((asset) => [asset.id, asset]));
          const { projectDir } = workspace.getProjectPaths(projectId);
          const missingAssets: Array<{ field: string; assetId: string; message: string }> = [];
          const checkAsset = (field: string, assetId: string | undefined) => {
            if (assetId === undefined) return;
            const asset = assetsById.get(assetId);
            if (!asset) {
              missingAssets.push({
                field,
                assetId,
                message: `Asset '${assetId}' is not registered in project '${projectId}'.`,
              });
              return;
            }
            try {
              const assetPath = resolveContainedPath(projectDir, asset.relativePath);
              if (fs.statSync(assetPath, { throwIfNoEntry: false })?.isFile()) return;
            } catch {
              // An unresolvable asset path cannot be used for rendering.
            }
            missingAssets.push({
              field,
              assetId,
              message: `Asset '${assetId}' has no accessible backing file in project '${projectId}'.`,
            });
          };
          checkAsset("backgroundAudioAssetId", storyboard.backgroundAudioAssetId);
          checkAsset("lyricsAssetId", storyboard.lyricsAssetId);
          checkAsset("fontAssetId", storyboard.fontAssetId);
          checkAsset("sansFontAssetId", storyboard.sansFontAssetId);
          checkAsset("monoFontAssetId", storyboard.monoFontAssetId);
          storyboard.musicTracks?.forEach((track, i) => {
            checkAsset(`musicTracks[${i}].assetId`, track.assetId);
          });
          storyboard.sfxCues?.forEach((cue, i) => {
            checkAsset(`sfxCues[${i}].assetId`, cue.assetId);
          });
          storyboard.shots.forEach((shot, i) => {
            checkAsset(`shots[${i}].audioAssetId`, shot.audioAssetId);
            checkAsset(`shots[${i}].captionAssetId`, shot.captionAssetId);
            checkAsset(
              `shots[${i}].voiceConfig.referenceAudioAssetId`,
              shot.voiceConfig?.referenceAudioAssetId,
            );
          });
          if (missingAssets.length > 0) {
            const issues = missingAssets.map(({ field, message }) => ({ path: [field], message }));
            return {
              data:
                args.detail === "summary"
                  ? storyboardValidationSummary({ ...summaryContext, storyboard, issues })
                  : {
                      ok: false,
                      issues,
                      missingAssets,
                      shotCount: storyboard.shots.length,
                      storyboard,
                    },
            };
          }
        }
        const directorAdvisories = analyzeStoryboardDirection(storyboard, {
          projectReferences: project?.references,
          videoProviders: readLegacyConfig().videoProviders,
        });
        return {
          data:
            args.detail === "summary"
              ? storyboardValidationSummary({
                  ...summaryContext,
                  storyboard,
                  warnings: directorAdvisories.map(({ message }) => message),
                })
              : { ok: true, shotCount: storyboard.shots.length, storyboard, directorAdvisories },
        };
      }
      throw new Error(`Unknown storyboard_manage action '${action}'`);
    },

    shot_code: async (args) => {
      const action = String(args.action ?? "write_shot");
      const projectId = String(args.projectId ?? "");
      const resolveInlineOrFileCode = (src: Record<string, unknown>): string => {
        if (typeof src.codeFilePath === "string" && src.codeFilePath.trim()) {
          return fs.readFileSync(path.resolve(src.codeFilePath), "utf8");
        }
        if (typeof src.code === "string") return src.code;
        if (typeof src.tsxCode === "string") return src.tsxCode;
        return "";
      };
      const recordWriteProvenance = <T extends { ok: boolean }>(result: T) => {
        if (result.ok !== true) return result;
        const workerState = getReadyRoleExecutors(readLegacyConfig(), "workers");
        const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId,
          role: "worker",
          roleInstance: action === "write_shared" ? "video_world_architect" : "video_shot_coder",
          action: `shot_code(${action})`,
          roleEnabled: workerState.enabled,
          readyExecutorIds: workerState.readyExecutorIds,
          usedPlatformRole: false,
          bypassReason:
            typeof args.bypassRoleReason === "string" ? args.bypassRoleReason : undefined,
          failedRunId: typeof args.failedRunId === "string" ? args.failedRunId : undefined,
          verifyFailedRunId: createFailedRunVerifier({
            domain: "video",
            projectId,
            jobManager: ctx.jobManager,
            loadProvenance: () =>
              workspace.projectExists(projectId) ? workspace.listRoleProvenance(projectId) : [],
          }),
        });
        workspace.recordRoleProvenance?.(projectId, gateRes.provenance);
        return {
          ...result,
          roleProvenance: gateRes.provenance,
          ...(gateRes.advisory ? { roleDispatchAdvisory: gateRes.advisory } : {}),
        };
      };
      if (action === "write_shot" || action === "write") {
        const code = resolveInlineOrFileCode(args);
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        const result = await writeCustomShot(
          workspace,
          projectId,
          String(args.shotId ?? ""),
          code,
          {
            repoRoot,
            allowedImports,
          },
        );
        return { data: recordWriteProvenance(result) };
      }
      if (action === "write_shared") {
        const code = resolveInlineOrFileCode(args);
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        const result = await writeSharedShotModule(
          workspace,
          projectId,
          String(args.moduleName ?? ""),
          code,
          {
            repoRoot,
            allowedImports,
          },
        );
        return { data: recordWriteProvenance(result) };
      }
      if (action === "write_batch") {
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        const normalizedEntries = Array.isArray(args.shots)
          ? (args.shots as Array<Record<string, unknown>>).map((entry) => ({
              ...entry,
              shotId: String(entry.shotId ?? ""),
              tsxCode: resolveInlineOrFileCode(entry),
            }))
          : [];
        const batchOut = await writeCustomShotsBatch(
          workspace,
          projectId,
          normalizedEntries as any[],
          {
            repoRoot,
            allowedImports,
          },
        );
        const result = recordWriteProvenance(batchOut);
        if (args.detail === "summary" && result.project) {
          const { project: proj, ...rest } = result;
          return { data: { ...rest, ...summarizeProjectMutation(proj) } };
        }
        return {
          data: result.project
            ? {
                ...result,
                project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
              }
            : result,
        };
      }
      if (action === "apply_preset") {
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        const presetOut = applyShotPreset(workspace, repoRoot, projectId, {
          presetId: String(args.presetId ?? ""),
          shotId: String(args.shotId ?? ""),
          title: typeof args.title === "string" ? args.title : undefined,
          durationInFrames:
            typeof args.durationInFrames === "number" ? args.durationInFrames : undefined,
          props:
            args.props && typeof args.props === "object" && !Array.isArray(args.props)
              ? (args.props as Record<string, unknown>)
              : undefined,
          allowedImports,
        });
        if (
          args.detail === "summary" &&
          presetOut &&
          typeof presetOut === "object" &&
          "project" in presetOut &&
          presetOut.project
        ) {
          const { project: proj, ...rest } = presetOut as Record<string, unknown>;
          return { data: { ...rest, ...summarizeProjectMutation(proj as any) } };
        }
        return {
          data:
            presetOut &&
            typeof presetOut === "object" &&
            "project" in presetOut &&
            presetOut.project
              ? {
                  ...presetOut,
                  project: compactProjectEnvelope(
                    presetOut.project as any,
                    args.includeEnvelope === true,
                  ),
                }
              : presetOut,
        };
      }
      throw new Error(`Unknown shot_code action '${action}'`);
    },

    asset_manage: async (args) => {
      const action = String(args.action ?? "import");
      const projectId = String(args.projectId ?? "");
      if (action === "assemble_masters") {
        const { projectDir } = workspace.getProjectPaths(projectId);
        if (typeof args.projectDir === "string" && path.relative(projectDir, args.projectDir)) {
          throw new Error("projectDir must match the registered project's directory.");
        }
        const { storyboard } = workspace.loadProject(projectId);
        const { fps, width, height } = z
          .object({ fps: z.number(), width: z.number(), height: z.number() })
          .parse({
            fps: args.fps ?? storyboard.fps,
            width: args.width ?? storyboard.width,
            height: args.height ?? storyboard.height,
          });
        const slices = z.array(AssetMasterSliceSchema).min(1).parse(args.slices);
        const silenceRanges = SilenceRangesSchema.optional().parse(args.silenceRanges);
        const musicAssetId = z.string().trim().min(1).optional().parse(args.musicAssetId);
        const musicPath = z.string().trim().min(1).optional().parse(args.musicAssetPath);
        if (musicAssetId && musicPath) {
          throw new Error("Specify either musicAssetId or musicAssetPath.");
        }
        const result = await assembleMasterTimeline({
          slices: slices.map(({ sourceAssetId, sourcePath, ...slice }) => ({
            ...slice,
            sourcePath: sourceAssetId
              ? workspace.resolveAssetAbsolutePath(projectId, sourceAssetId)
              : path.resolve(projectDir, sourcePath!),
          })),
          outputDir: resolveContainedPath(projectDir, "assets/derived"),
          stagingRoot: resolveContainedPath(projectDir, ".tmp"),
          fps,
          width,
          height,
          silenceRanges,
          musicAssetPath: musicAssetId
            ? workspace.resolveAssetAbsolutePath(projectId, musicAssetId)
            : musicPath && path.resolve(projectDir, musicPath),
        });

        const register = (file: string, metadata: Partial<z.input<typeof AssetRecordSchema>>) => {
          const { sha256, size } = sha256FileStream(file);
          return AssetRecordSchema.parse({
            id: platformShortId("asset"),
            relativePath: path.relative(projectDir, file).split(path.sep).join("/"),
            sha256,
            bytes: size,
            editOperation: "assemble_masters",
            createdAt: new Date().toISOString(),
            ...metadata,
          });
        };
        const outputDir = path.dirname(result.actClips[0]!.path);
        try {
          const actClips = result.actClips.map((clip, i) => {
            const asset = register(clip.path, {
              kind: "video",
              durationSec: clip.durationInFrames / fps,
              width,
              height,
              sampleAspectRatio: "1:1",
              pixFmt: "yuv420p",
              colorSpace: "bt709",
              colorPrimaries: "bt709",
              colorTransfer: "bt709",
              derivedFromAssetId: slices[i]!.sourceAssetId,
              editParams: {
                sourceInSec: clip.sourceInSec,
                durationInFrames: clip.durationInFrames,
                fps,
              },
            });
            return { ...clip, assetId: asset.id, asset };
          });
          const masterAudioAsset = result.masterAudioPath
            ? register(result.masterAudioPath, {
                kind: "audio",
                durationSec: result.expectedDurationSec,
                derivedFromAssetId: musicAssetId,
              })
            : undefined;
          const project = withProjectDirLock(projectDir, () => {
            const current = workspace.loadProject(projectId);
            current.assets.push(...actClips.map((clip) => clip.asset));
            if (masterAudioAsset) current.assets.push(masterAudioAsset);
            return workspace.saveProject(current, true);
          });
          return {
            data: {
              ...result,
              actClips,
              ...(masterAudioAsset ? { masterAudioAsset } : {}),
              suggestedShots: result.suggestedShots.map(({ props, ...shot }, i) => ({
                ...shot,
                props: {
                  videoAssetId: actClips[i]!.assetId,
                  muted: props.muted,
                  dimOpacity: props.dimOpacity,
                },
              })),
              project: compactProjectEnvelope(project, args.includeEnvelope === true),
            },
          };
        } catch (error) {
          const relativeDir = path.relative(projectDir, outputDir).split(path.sep).join("/");
          fs.rmSync(resolveContainedPath(projectDir, relativeDir), {
            recursive: true,
            force: true,
          });
          throw error;
        }
      }
      if (action === "import") {
        const resolvedSource = path.resolve(String(args.sourcePath ?? ""));
        const kind = AssetRecordSchema.shape.kind.parse(args.kind ?? "image");
        const requestedId =
          typeof args.assetId === "string" && args.assetId.trim()
            ? args.assetId.trim()
            : typeof args.id === "string" && args.id.trim()
              ? args.id.trim()
              : undefined;
        let width: number | undefined;
        let height: number | undefined;
        let durationSec: number | undefined;
        if (kind === "image" || kind === "video" || kind === "audio") {
          try {
            const p = probeMedia(resolvedSource);
            if (p.width > 0) width = p.width;
            if (p.height > 0) height = p.height;
            if (p.durationSec > 0) durationSec = p.durationSec;
          } catch {
            // Optional ffprobe metadata enrichment on import.
          }
        }
        const nativeWidthArg =
          typeof args.nativeWidth === "number" && args.nativeWidth > 0
            ? Math.round(args.nativeWidth)
            : undefined;
        const nativeHeightArg =
          typeof args.nativeHeight === "number" && args.nativeHeight > 0
            ? Math.round(args.nativeHeight)
            : undefined;
        const derivedFromJobId =
          typeof args.derivedFromJobId === "string" && args.derivedFromJobId.trim()
            ? args.derivedFromJobId.trim()
            : undefined;
        let importDiffusionProvenance: Record<string, unknown> | undefined;
        let derivedNativeWidth = nativeWidthArg;
        let derivedNativeHeight = nativeHeightArg;
        if (derivedFromJobId && kind === "video") {
          const { projectDir } = workspace.getProjectPaths(projectId);
          const ledgerPath = path.join(projectDir, "diffusion", "jobs.json");
          if (fs.statSync(ledgerPath, { throwIfNoEntry: false })?.isFile()) {
            const job = new DiffusionJobLedger(path.join(projectDir, "diffusion")).get(
              derivedFromJobId,
            );
            if (job) {
              importDiffusionProvenance = {
                jobId: job.jobId,
                providerId: job.providerId,
                model: job.model,
                mode: job.mode,
                stage: job.stage,
                resolution: job.resolution,
                seed: job.seed,
                workRef: job.workRef,
                sourceDraftJobId: job.sourceDraftJobId,
                clipSha256: job.outputSha256,
                verifyPassed: job.verifySummary?.passed,
              };
              if (
                job.outputPath &&
                fs.statSync(job.outputPath, { throwIfNoEntry: false })?.isFile()
              ) {
                try {
                  const srcProbe = probeMedia(job.outputPath);
                  if (!derivedNativeWidth && srcProbe.width > 0)
                    derivedNativeWidth = srcProbe.width;
                  if (!derivedNativeHeight && srcProbe.height > 0) {
                    derivedNativeHeight = srcProbe.height;
                  }
                } catch {
                  // Optional probe on source diffusion clip.
                }
              }
            }
          }
        }
        const upscaledFromResolution =
          derivedNativeWidth &&
          derivedNativeHeight &&
          height !== undefined &&
          height > Math.round(derivedNativeHeight * 1.1)
            ? `${derivedNativeWidth}x${derivedNativeHeight}`
            : undefined;
        const importedBase = workspace.registerAssetFromFile(projectId, resolvedSource, {
          kind,
          id: requestedId,
          filename: typeof args.filename === "string" ? args.filename : undefined,
          origin: derivedFromJobId ? "generated_ai" : "user_import",
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(durationSec !== undefined ? { durationSec } : {}),
        });
        let project = importedBase.project;
        let asset = importedBase.asset;
        if (
          importDiffusionProvenance ||
          derivedNativeWidth ||
          derivedNativeHeight ||
          upscaledFromResolution
        ) {
          const { projectDir } = workspace.getProjectPaths(projectId);
          const enriched = withProjectDirLock(projectDir, () => {
            const current = workspace.loadProject(projectId);
            const nextAsset = {
              ...asset,
              ...(importDiffusionProvenance
                ? { diffusionProvenance: importDiffusionProvenance }
                : {}),
              ...(derivedNativeWidth ? { nativeWidth: derivedNativeWidth } : {}),
              ...(derivedNativeHeight ? { nativeHeight: derivedNativeHeight } : {}),
              ...(upscaledFromResolution ? { upscaledFromResolution } : {}),
            };
            const saved = workspace.saveProject({
              ...current,
              assets: current.assets.map((entry) =>
                entry.id === nextAsset.id ? nextAsset : entry,
              ),
            });
            return { project: saved, asset: nextAsset };
          });
          project = enriched.project;
          asset = enriched.asset;
        }
        const imported = { asset };
        return {
          data: {
            ...imported,
            assetId: imported.asset.id,
            ...(args.detail === "summary"
              ? {}
              : { project: compactProjectEnvelope(project, args.includeEnvelope === true) }),
          },
        };
      }
      if (action === "import_library") {
        const libImported = importLibraryAsset(workspace, repoRoot, projectId, {
          source: String(args.source ?? "vectors") as any,
          itemId: String(args.itemId ?? args.id ?? ""),
          assetId: typeof args.assetId === "string" ? args.assetId : undefined,
        } as any);
        return {
          data: {
            ...libImported,
            project: compactProjectEnvelope(libImported.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "delete") {
        const deleted = workspace.deleteAsset(projectId, String(args.assetId ?? ""));
        return {
          data: {
            ...deleted,
            project: compactProjectEnvelope(deleted.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "prune") {
        const pruned = workspace.pruneUnusedAssets(projectId);
        return {
          data: {
            ...pruned,
            project: compactProjectEnvelope(pruned.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "trim_video") {
        const result = await trimVideoAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          startSec: typeof args.startSec === "number" ? args.startSec : undefined,
          endSec: typeof args.endSec === "number" ? args.endSec : undefined,
          durationSec: typeof args.durationSec === "number" ? args.durationSec : undefined,
          cropRect: args.cropRect as any,
          focalPoint: args.focalPoint as any,
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          mute: args.mute === true,
          flipX: args.flipX === true,
          flipY: args.flipY === true,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "crop_image") {
        const result = await cropImageAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          cropRect: args.cropRect as any,
          focalPoint: args.focalPoint as any,
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          format:
            args.format === "png" || args.format === "jpg" || args.format === "webp"
              ? args.format
              : undefined,
          engine:
            args.engine === "auto" || args.engine === "ffmpeg" || args.engine === "imagemagick"
              ? args.engine
              : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        const cropMime = /\.png$/i.test(result.absolutePath)
          ? "image/png"
          : /\.webp$/i.test(result.absolutePath)
            ? "image/webp"
            : /\.jpe?g$/i.test(result.absolutePath)
              ? "image/jpeg"
              : undefined;
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
          inlineImages:
            args.returnImage !== false && cropMime
              ? [{ path: result.absolutePath, mimeType: cropMime }]
              : undefined,
        };
      }
      if (action === "slice_audio") {
        const result = await sliceAudioAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          startSec: typeof args.startSec === "number" ? args.startSec : undefined,
          endSec: typeof args.endSec === "number" ? args.endSec : undefined,
          durationSec: typeof args.durationSec === "number" ? args.durationSec : undefined,
          fadeInSec: typeof args.fadeInSec === "number" ? args.fadeInSec : undefined,
          fadeOutSec: typeof args.fadeOutSec === "number" ? args.fadeOutSec : undefined,
          gainDb: typeof args.gainDb === "number" ? args.gainDb : undefined,
          normalize: args.normalize === true,
          format: args.format === "wav" || args.format === "mp3" ? args.format : undefined,
          engine:
            args.engine === "auto" || args.engine === "ffmpeg" || args.engine === "sox"
              ? args.engine
              : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "extract_audio") {
        const result = await extractAudioFromVideoAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          format: args.format === "mp3" ? "mp3" : "wav",
          sampleRate: typeof args.sampleRate === "number" ? args.sampleRate : undefined,
          channels: args.channels === 2 ? 2 : args.channels === 1 ? 1 : undefined,
          startSec: typeof args.startSec === "number" ? args.startSec : undefined,
          endSec: typeof args.endSec === "number" ? args.endSec : undefined,
          durationSec: typeof args.durationSec === "number" ? args.durationSec : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "extract_frame") {
        const result = await extractVideoFrameAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          timestampSec: typeof args.timestampSec === "number" ? args.timestampSec : undefined,
          fromEndSec: typeof args.fromEndSec === "number" ? args.fromEndSec : undefined,
          frame: typeof args.frame === "number" ? args.frame : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          cropRect: args.cropRect as any,
          focalPoint: args.focalPoint as any,
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
          inlineImages:
            args.returnImage !== false
              ? [{ path: result.absolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "speed_ramp_video") {
        const result = await speedRampVideoAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          preset:
            args.speedPreset === "drop_slam" ||
            args.speedPreset === "beat_whip_out" ||
            args.speedPreset === "pulse_ramp" ||
            args.speedPreset === "ambient_slowmo" ||
            args.speedPreset === "custom"
              ? args.speedPreset
              : undefined,
          segments: Array.isArray(args.speedSegments) ? (args.speedSegments as any[]) : undefined,
          fps: typeof args.fps === "number" ? args.fps : undefined,
          smoothOpticalFlow: args.smoothOpticalFlow === true,
          mute: typeof args.mute === "boolean" ? args.mute : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "concat_clips") {
        const sourceAssetIds = Array.isArray(args.sourceAssetIds)
          ? args.sourceAssetIds.filter(
              (id): id is string => typeof id === "string" && id.trim().length > 0,
            )
          : [];
        const result = concatSeamlessVideoClipsAsset(workspace, projectId, {
          sourceAssetIds,
          outputAssetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
          crossfadeSec: typeof args.crossfadeSec === "number" ? args.crossfadeSec : undefined,
          targetWidth: typeof args.width === "number" ? args.width : undefined,
          targetHeight: typeof args.height === "number" ? args.height : undefined,
          targetFps: typeof args.fps === "number" ? args.fps : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "color_match") {
        const result = await colorMatchAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          referenceAssetId:
            typeof args.referenceAssetId === "string" ? args.referenceAssetId : undefined,
          paletteHex: Array.isArray(args.paletteHex)
            ? args.paletteHex.filter((v): v is string => typeof v === "string")
            : undefined,
          strength: typeof args.strength === "number" ? args.strength : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        const imgMime = /\.png$/i.test(result.absolutePath) ? "image/png" : undefined;
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
          inlineImages:
            args.returnImage !== false && imgMime
              ? [{ path: result.absolutePath, mimeType: imgMime }]
              : undefined,
        };
      }
      if (action === "upscale_image") {
        const result = await upscaleImageAsset(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          repoRoot,
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          sharpen: typeof args.sharpen === "boolean" ? args.sharpen : undefined,
          format:
            args.format === "png" || args.format === "jpg" || args.format === "webp"
              ? args.format
              : undefined,
          engine:
            args.engine === "auto" || args.engine === "ffmpeg" || args.engine === "imagemagick"
              ? args.engine
              : undefined,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        const imgMime = /\.png$/i.test(result.absolutePath)
          ? "image/png"
          : /\.webp$/i.test(result.absolutePath)
            ? "image/webp"
            : /\.jpe?g$/i.test(result.absolutePath)
              ? "image/jpeg"
              : undefined;
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
          inlineImages:
            args.returnImage !== false && imgMime
              ? [{ path: result.absolutePath, mimeType: imgMime }]
              : undefined,
        };
      }
      throw new Error(`Unknown asset_manage action '${action}'`);
    },

    audio_manage: async (args) => {
      const action = String(args.action ?? "analyze");
      const projectId = String(args.projectId ?? "");
      if (action === "plan_silence_ducking") {
        const project = workspace.loadProject(projectId);
        const silenceRanges = SilenceRangesSchema.parse(args.silenceRanges);
        const audioDuckingCues = buildSilenceDuckingCues(silenceRanges, project.storyboard.fps);
        const saved = workspace.updateStoryboard(
          projectId,
          { ...project.storyboard, audioDuckingCues },
          project.revision,
        );
        return { data: { audioDuckingCues, appliedToStoryboard: true, revision: saved.revision } };
      }
      if (action === "analyze") {
        const analysis = analyzeAudioTrack(workspace, projectId, String(args.assetId ?? ""), {
          fps: typeof args.fps === "number" ? args.fps : undefined,
          sensitivity: typeof args.sensitivity === "number" ? args.sensitivity : undefined,
          includeEnvelope: args.includeEnvelope !== false,
        });
        if (args.applyBeatGridToStoryboard === true) {
          const project = workspace.loadProject(projectId);
          const sb = project.storyboard;
          const isMusicDriven = sb.category === "music_video" || sb.timingMode === "music_beats";
          const hasNarration = sb.shots.some(
            (shot) => Boolean(shot.audioAssetId) || Boolean(shot.narrationText?.trim()),
          );
          const saved = workspace.updateStoryboard(projectId, {
            ...sb,
            ...(analysis.estimatedBpm > 0 ? { beatBpm: analysis.estimatedBpm } : {}),
            ...(analysis.beatPhaseSec !== undefined ? { beatPhaseSec: analysis.beatPhaseSec } : {}),
            beatFrames: analysis.beatGridFrames?.length
              ? analysis.beatGridFrames
              : analysis.beatFrames,
            ...(analysis.sections?.length ? { musicSections: analysis.sections } : {}),
            ...(analysis.frameEnergyEnvelope
              ? { audioEnergyEnvelope: analysis.frameEnergyEnvelope }
              : {}),
            ...(!sb.audioMasteringMode && isMusicDriven && analysis.audioMasteringRecommendation
              ? { audioMasteringMode: analysis.audioMasteringRecommendation }
              : {}),
            ...(sb.backgroundAudioVolume === undefined &&
            isMusicDriven &&
            !hasNarration &&
            analysis.recommendedBackgroundVolume !== undefined
              ? { backgroundAudioVolume: analysis.recommendedBackgroundVolume }
              : {}),
          });
          return {
            data: { ...analysis, appliedToStoryboard: true, revision: saved.revision },
          };
        }
        return { data: analysis };
      }
      if (action === "sync_timeline") {
        const reg = readLegacyConfig();
        const voice = typeof args.voice === "string" ? args.voice : undefined;
        const rate = typeof args.rate === "string" ? args.rate : undefined;
        const pitch = typeof args.pitch === "string" ? args.pitch : undefined;
        const speed = typeof args.speed === "number" ? args.speed : undefined;
        const instructions = typeof args.instructions === "string" ? args.instructions : undefined;
        const responseFormat =
          args.responseFormat === "wav" ||
          args.responseFormat === "mp3" ||
          args.responseFormat === "opus" ||
          args.responseFormat === "flac"
            ? args.responseFormat
            : undefined;
        const ttsToolId =
          typeof args.ttsToolId === "string"
            ? args.ttsToolId
            : typeof args.ttsProvider === "string"
              ? args.ttsProvider
              : undefined;
        const buildProvider = (toolId: string) =>
          defaultTtsProviderRegistry.resolveProvider(reg, toolId, {
            voice,
            rate,
            pitch,
            speed,
            instructions,
            responseFormat,
            repoRoot,
          });
        let ttsProvider = ttsToolId ? buildProvider(ttsToolId) : undefined;
        if (!ttsProvider && args.generateMissingForNarration === true) {
          const preferredIds = ["kokoro-local", "edge-tts", "openai-tts"];
          const enabledReal = preferredIds.find((candidateId) => {
            const slot = reg.audioTools.find((t) => t.id === candidateId && t.enabled);
            if (!slot) return false;
            try {
              const driver = defaultToolDriverRegistry.get(candidateId);
              if (!driver) return false;
              const probe = driver.probe(
                {
                  id: slot.id,
                  enabled: slot.enabled,
                  command: slot.command,
                  args: slot.args,
                  probeArgs: slot.probeArgs,
                  env: slot.env,
                },
                { repoRoot },
              );
              return !(probe instanceof Promise) && probe.available;
            } catch {
              return false;
            }
          });
          if (enabledReal) {
            try {
              ttsProvider = buildProvider(enabledReal);
            } catch {
              // Fall back cleanly if provider construction fails in offline environments.
            }
          }
        }
        let resolvedBeatFrames = Array.isArray(args.beatFrames)
          ? (args.beatFrames as number[])
          : undefined;
        if (!resolvedBeatFrames?.length && typeof args.audioAnalysisAssetId === "string") {
          const analysis = analyzeAudioTrack(workspace, projectId, args.audioAnalysisAssetId);
          resolvedBeatFrames = analysis.beatFrames;
        }
        const out = await syncAudioTimeline(workspace, projectId, {
          paddingSec: typeof args.paddingSec === "number" ? args.paddingSec : undefined,
          generateMissingForNarration:
            typeof args.generateMissingForNarration === "boolean"
              ? args.generateMissingForNarration
              : undefined,
          generateCaptions:
            typeof args.generateCaptions === "boolean" ? args.generateCaptions : undefined,
          generateSubtitleCues:
            typeof args.generateSubtitleCues === "boolean" ? args.generateSubtitleCues : undefined,
          maxCueChars: typeof args.maxCueChars === "number" ? args.maxCueChars : undefined,
          overwriteSubtitleCues:
            typeof args.overwriteSubtitleCues === "boolean"
              ? args.overwriteSubtitleCues
              : undefined,
          ttsProvider,
          resolveTtsProvider: buildProvider,
          voice,
          rate,
          pitch,
          speed,
          instructions,
          snapToBeats: typeof args.snapToBeats === "boolean" ? args.snapToBeats : undefined,
          beatFrames: resolvedBeatFrames,
        });
        const compact = args.compact === true;
        return {
          data: compact
            ? {
                ok: true,
                projectId,
                syncedShots: out.syncedShots,
                revision: out.project.revision,
                contentHash: out.project.contentHash,
                totalFrames: totalStoryboardFrames(out.project.storyboard),
              }
            : {
                ...out,
                project: compactProjectEnvelope(out.project, args.includeEnvelope === true),
              },
        };
      }
      if (action === "transcribe_asr") {
        const result = await transcribeAudioAssetAsr(workspace, projectId, {
          sourceAssetId: String(args.sourceAssetId ?? args.assetId ?? ""),
          repoRoot,
          model: typeof args.model === "string" ? args.model : undefined,
          language: typeof args.language === "string" ? args.language : undefined,
          device: typeof args.device === "string" ? args.device : undefined,
          computeType: typeof args.computeType === "string" ? args.computeType : undefined,
          separateVocals: args.separateVocals === true,
          musicMode: args.musicMode === true,
          assetId: typeof args.outputAssetId === "string" ? args.outputAssetId : undefined,
        });
        return {
          data: {
            ...result,
            project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "import_lyrics") {
        const sourcePath = path.resolve(String(args.sourcePath ?? ""));
        const fmt =
          args.format === "lrc" ||
          args.format === "srt" ||
          args.format === "vtt" ||
          args.format === "auto"
            ? args.format
            : "auto";
        let resolvedBeatFrames = Array.isArray(args.beatFrames)
          ? (args.beatFrames as number[])
          : undefined;
        if (
          args.snapToBeats === true &&
          !resolvedBeatFrames?.length &&
          typeof args.audioAnalysisAssetId === "string"
        ) {
          const analysis = analyzeAudioTrack(workspace, projectId, args.audioAnalysisAssetId, {
            includeEnvelope: false,
          });
          resolvedBeatFrames = analysis.beatGridFrames?.length
            ? analysis.beatGridFrames
            : analysis.beatFrames;
        }
        const result = importLyricCaptionsAsset(workspace, projectId, sourcePath, {
          format: fmt,
          assetId:
            typeof args.outputAssetId === "string"
              ? args.outputAssetId
              : typeof args.assetId === "string"
                ? args.assetId
                : undefined,
          applyToStoryboard: args.applyToStoryboard === true,
          snapToBeats: args.snapToBeats === true,
          beatFrames: resolvedBeatFrames,
          leadFrames: typeof args.leadFrames === "number" ? args.leadFrames : undefined,
        });
        let boundProject = result.project;
        if (args.bindToStoryboard !== false) {
          const lyricStylePreset = isLyricStylePreset(args.lyricStylePreset)
            ? args.lyricStylePreset
            : boundProject.storyboard.lyricStylePreset;
          boundProject = workspace.updateStoryboard(projectId, {
            ...boundProject.storyboard,
            lyricsAssetId: result.asset.id,
            ...(lyricStylePreset ? { lyricStylePreset } : {}),
          });
        }
        return {
          data: {
            ...result,
            lyricsAssetId: result.asset.id,
            project: compactProjectEnvelope(boundProject, args.includeEnvelope === true),
          },
        };
      }
      if (action === "apply_lyrics") {
        const currentProj = workspace.loadProject(projectId);
        const lyricsAssetId =
          typeof args.assetId === "string" && args.assetId.trim()
            ? args.assetId.trim()
            : currentProj.storyboard.lyricsAssetId;
        if (!lyricsAssetId) {
          throw new Error(
            "audio_manage(apply_lyrics) requires 'assetId' or an existing storyboard.lyricsAssetId.",
          );
        }
        const lyricsPath = workspace.resolveAssetAbsolutePath(projectId, lyricsAssetId);
        const rawLyrics = JSON.parse(fs.readFileSync(lyricsPath, "utf8")) as {
          captions?: Array<{ text: string; startMs: number; endMs: number }>;
        };
        const captions = Array.isArray(rawLyrics.captions) ? rawLyrics.captions : [];
        const sb = currentProj.storyboard;
        const fps = sb.fps;
        const beatFrames = Array.isArray(args.beatFrames)
          ? (args.beatFrames as number[])
          : (sb.beatFrames ?? []);
        const snapToBeats = args.snapToBeats !== false && beatFrames.length > 0;
        const leadFrames = typeof args.leadFrames === "number" ? args.leadFrames : 0;
        const timeline = computeShotTimeline(sb);
        const snapFrame = (frame: number): { frame: number; snapped: boolean } => {
          if (!snapToBeats) return { frame, snapped: false };
          let best = frame;
          let bestDiff = Infinity;
          for (const bf of beatFrames) {
            const diff = Math.abs(bf - frame);
            if (diff < bestDiff) {
              bestDiff = diff;
              best = bf;
            }
          }
          const maxSnapFrames = Math.max(1, Math.round(fps * 0.08));
          return bestDiff <= maxSnapFrames
            ? { frame: best, snapped: true }
            : { frame, snapped: false };
        };
        let cuesApplied = 0;
        let snappedCues = 0;
        const nextShots = timeline.map(({ shot, startFrame }) => {
          const shotEnd = startFrame + shot.durationInFrames;
          const cues = [];
          for (const cap of captions) {
            const rawStart = Math.max(0, Math.round((cap.startMs / 1000) * fps) + leadFrames);
            const rawEnd = Math.max(
              rawStart + 1,
              Math.round((cap.endMs / 1000) * fps) + leadFrames,
            );
            if (rawEnd <= startFrame || rawStart >= shotEnd) continue;
            const snappedStart = snapFrame(rawStart);
            if (snappedStart.snapped) snappedCues++;
            const localStart = Math.max(0, snappedStart.frame - startFrame);
            const localEnd = Math.min(
              shot.durationInFrames,
              Math.max(localStart + 1, rawEnd - startFrame),
            );
            cues.push({ startFrame: localStart, endFrame: localEnd, text: cap.text });
            cuesApplied++;
          }
          return cues.length > 0 ? { ...shot, subtitleCues: cues } : shot;
        });
        const lyricStylePreset = isLyricStylePreset(args.lyricStylePreset)
          ? args.lyricStylePreset
          : sb.lyricStylePreset;
        const updated = workspace.updateStoryboard(projectId, {
          ...sb,
          lyricsAssetId,
          ...(lyricStylePreset ? { lyricStylePreset } : {}),
          shots: nextShots,
        });
        return {
          data: {
            ok: true,
            projectId,
            lyricsAssetId,
            captionCount: captions.length,
            cuesApplied,
            snappedCues,
            project: compactProjectEnvelope(updated, args.includeEnvelope === true),
          },
        };
      }
      if (action === "auto_sfx_plan") {
        return {
          data: planAutoSfxCues(workspace, projectId, {
            repoRoot,
            replaceExisting: args.replaceExisting === true,
            volumeScale: typeof args.volumeScale === "number" ? args.volumeScale : undefined,
            includeTransitions: args.includeTransitions !== false,
            includeDrops: args.includeDrops !== false,
            applyToStoryboard: args.applyToStoryboard === true,
          }),
        };
      }
      throw new Error(`Unknown audio_manage action '${action}'`);
    },
  };
}
