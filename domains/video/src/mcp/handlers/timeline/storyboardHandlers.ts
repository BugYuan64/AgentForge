import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readDiffusionDefaults } from "../../../../../../platform/config/diffusionDefaultsStore.js";
import { DiffusionReusableParamsPatchSchema } from "../../../../../../platform/contracts/diffusionDefaults.js";
import type { RoleProvenanceEntry } from "../../../../../../platform/contracts/roles.js";
import {
  computeShotTimeline,
  ShotSchema,
  type Storyboard,
  StoryboardSchema,
  totalStoryboardFrames,
} from "../../../shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../../shared/directorAdvisories.js";
import { resolveContainedPath } from "../../../shared/paths.js";
import { buildStoryboardSchemaHints } from "../../../shared/storyboardSchemaHints.js";
import {
  mergeDiffusionConfigPatch,
  resolvePreferredProviderId,
  validateDiffusionParamsForProvider,
} from "../../../video-diffusion/diffusionDefaults.js";
import {
  compactProjectEnvelope,
  loadJsonArg,
  type MediaHandlerContext,
  type MediaToolOutcome,
} from "../context.js";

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

export function createStoryboardHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { workspace, dataRoot, readLegacyConfig } = ctx;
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
  };
}
