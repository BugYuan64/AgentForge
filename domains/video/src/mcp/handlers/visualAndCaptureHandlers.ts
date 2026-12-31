import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  ResourceDisabledError,
  ResourceFallbackExhaustedError,
} from "../../../../../platform/config/runtimeContext.js";
import {
  ImageGenerationStageSchema,
  ImageQualitySchema,
  ImageResolutionTierSchema,
  PromptSpecInputSchema,
} from "../../../../../platform/contracts/index.js";
import { compilePromptSpec } from "../../../../../platform/prompt/compiler.js";
import { captureUiPage, recordWebScene } from "../../image/capture.js";
import {
  PromptBlueprintInputSchema,
  ReferenceImageInputSchema,
  ReferenceReplicationSegmentAnnotationSchema,
  ReferenceRoleSchema,
  ReferenceScopeSchema,
  TargetModelModeSchema,
} from "../../shared/contracts/index.js";
import { VisualBibleLockSchema } from "../../shared/contracts/project.js";
import { probeMedia } from "../../shared/mediaProbe.js";
import { resolveContainedPath } from "../../shared/paths.js";
import { findPreset, resolvePresetFile } from "../../shared/presetCatalog.js";
import { styleBibleToProjectBible } from "../../shared/promptBridge.js";
import {
  chainShotAnchor,
  executeReferenceGenerationNode,
  importReference,
  inspectReference,
  lockVisualBible,
  promoteReferenceToAsset,
  renderReferenceSheet,
} from "../../shared/reference.js";
import { buildReplicationDraft } from "../../shared/replicationDraft.js";
import { compareVideoSequences } from "../../shared/sequenceCompare.js";
import { analyzeReferenceVideo, loadReferenceBreakdown } from "../../shared/videoBreakdown.js";
import { compareShotWithReference } from "../../shared/visualCompare.js";
import {
  compactProjectEnvelope,
  type MediaHandlerContext,
  type MediaToolOutcome,
  mapCompiledReferenceBindings,
  summarizeProjectMutation,
} from "./context.js";

const ReferenceGenerationInputSchema = z.object({
  scope: ReferenceScopeSchema.optional(),
  shotId: z.string().optional(),
  providerId: z.string().optional(),
  role: ReferenceRoleSchema.optional(),
  prompt: z.string().optional(),
  model: z.string().optional(),
  seed: z.number().optional(),
  notes: z.string().optional(),
  promoteToAsset: z.boolean().optional(),
  assetId: z.string().optional(),
  bindToShotProp: z.string().optional(),
  autoBindShot: z.boolean().optional(),
  negativePrompt: z.string().optional(),
  blueprint: PromptBlueprintInputSchema.optional(),
  referenceImages: z.array(ReferenceImageInputSchema).optional(),
  entityIds: z.array(z.string()).optional(),
  shotPairId: z.string().optional(),
  inheritStyleBible: z.boolean().optional(),
  inheritProjectReferences: z.boolean().optional(),
  allowLintErrors: z.boolean().optional(),
  allowFallback: z.boolean().optional(),
  targetModelMode: TargetModelModeSchema.optional(),
  mediaKind: z.enum(["image", "video"]).optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  stage: ImageGenerationStageSchema.optional(),
  resolutionTier: ImageResolutionTierSchema.optional(),
  quality: ImageQualitySchema.optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
});

const CapturePageOptionsSchema = z.object({
  url: z.string().optional(),
  htmlContent: z.string().optional(),
  assetId: z.string().optional(),
  filename: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  waitForSelector: z.string().optional(),
  waitMs: z.number().optional(),
  browserExecutablePath: z.string().optional(),
  actions: z
    .array(
      z.object({
        type: z.enum(["click", "fill", "wait"]),
        selector: z.string().optional(),
        text: z.string().optional(),
        ms: z.number().optional(),
      }),
    )
    .optional(),
});

const CaptureStillOptionsSchema = CapturePageOptionsSchema.extend({
  fullPage: z.boolean().optional(),
  kind: z.enum(["ui_capture", "image"]).optional(),
});

const RecordWebOptionsSchema = CapturePageOptionsSchema.extend({
  localDir: z.string().optional(),
  entryFile: z.string().optional(),
  libraryItemId: z.string().optional(),
  clean: z.boolean().optional(),
  frameMode: z.enum(["realtime", "renderAt"]).optional(),
  durationSec: z.number().optional(),
  fps: z.number().optional(),
});

function computeResolutionAdequacy(
  filePath: string | undefined,
  targetWidth: number,
  targetHeight: number,
):
  | {
      width: number;
      height: number;
      targetWidth: number;
      targetHeight: number;
      heightRatio: number;
      adequate: boolean;
      recommendation?: string;
    }
  | undefined {
  if (!filePath || !fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return undefined;
  try {
    const p = probeMedia(filePath);
    if (!(p.width > 0 && p.height > 0 && targetHeight > 0)) return undefined;
    const heightRatio = Number((p.height / targetHeight).toFixed(3));
    const adequate =
      p.height >= Math.round(targetHeight * 0.95) && p.width >= Math.round(targetWidth * 0.95);
    return {
      width: p.width,
      height: p.height,
      targetWidth,
      targetHeight,
      heightRatio,
      adequate,
      ...(adequate
        ? {}
        : {
            recommendation: `Image ${p.width}×${p.height} is below canvas ${targetWidth}×${targetHeight} (${Math.round(heightRatio * 100)}% height); run asset_manage(action="upscale_image") before rendering or animating at full canvas resolution.`,
          }),
    };
  } catch {
    return undefined;
  }
}

export function createVisualAndCaptureHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { repoRoot, store, workspace, renderer, readLegacyConfig, evaluateProjectPromptGate } = ctx;
  function prepareGenerationInput(projectId: string, args: Record<string, unknown>) {
    let prompt = typeof args.prompt === "string" ? args.prompt : undefined;
    let negativePrompt = typeof args.negativePrompt === "string" ? args.negativePrompt : undefined;
    let referenceImages: unknown[] | undefined = Array.isArray(args.referenceImages)
      ? args.referenceImages
      : undefined;
    if (!prompt && !args.blueprint && (args.promptSpec || typeof args.promptSpecId === "string")) {
      const saved =
        typeof args.promptSpecId === "string" ? store.getPromptSpec(args.promptSpecId) : undefined;
      if (typeof args.promptSpecId === "string" && !saved) {
        throw new Error(`Unknown prompt spec '${args.promptSpecId}'.`);
      }
      const rawSpec = args.promptSpec ? PromptSpecInputSchema.parse(args.promptSpec) : saved!.spec;
      const project = workspace.loadProject(projectId);
      const effectiveBible =
        saved?.bible ??
        (args.inheritStyleBible !== false
          ? styleBibleToProjectBible(project.storyboard.styleBible, {
              category: project.storyboard.category,
            })
          : undefined);
      const compiled = compilePromptSpec(rawSpec, { bible: effectiveBible });
      const errors = compiled.lintIssues.filter((issue) => issue.severity === "error");
      if (errors.length > 0 && args.allowLintErrors !== true) {
        throw new Error(
          `PromptSpec validation failed with ${errors.length} error(s): ${errors
            .map((issue) => `[${issue.code}] ${issue.message}`)
            .join("; ")} (fix the issue or pass allowLintErrors=true to override).`,
        );
      }
      const diffusionDirectives =
        compiled.executionTokens?.forDiffusion?.conciseStyleDirectives?.filter(Boolean) ?? [];
      prompt =
        diffusionDirectives.length > 0 && !compiled.positivePrompt.includes(diffusionDirectives[0]!)
          ? `${compiled.positivePrompt}\nStyle directives: ${diffusionDirectives.join(", ")}`
          : compiled.positivePrompt;
      const mergedNegatives = [
        ...new Set(
          [
            negativePrompt,
            compiled.negativePrompt,
            ...(compiled.executionTokens?.forDiffusion?.antiDriftNegatives ?? []),
          ]
            .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
            .flatMap((s) =>
              s
                .split(",")
                .map((p) => p.trim())
                .filter(Boolean),
            ),
        ),
      ];
      negativePrompt = mergedNegatives.length > 0 ? mergedNegatives.join(", ") : undefined;
      if (referenceImages === undefined) {
        const mapped = mapCompiledReferenceBindings(compiled.referenceBindings, rawSpec);
        if (mapped.length > 0) referenceImages = mapped;
      }
    }
    if (!prompt && !args.blueprint && typeof args.shotId === "string" && args.shotId.trim()) {
      try {
        const compiledSbPath = resolveContainedPath(
          workspace.getProjectPaths(projectId).projectDir,
          "prompts/compiled-storyboard.json",
        );
        if (fs.statSync(compiledSbPath, { throwIfNoEntry: false })?.isFile()) {
          const compiledSb = JSON.parse(fs.readFileSync(compiledSbPath, "utf8")) as {
            antiDriftNegatives?: string[];
            executionTokens?: { forDiffusion?: { conciseStyleDirectives?: string[] } };
            shots?: Record<
              string,
              {
                positivePrompt?: string;
                negativePrompt?: string;
                executionTokens?: { forDiffusion?: { conciseStyleDirectives?: string[] } };
              }
            >;
          };
          const shotEntry = compiledSb.shots?.[args.shotId.trim()];
          if (shotEntry?.positivePrompt) {
            const directives =
              shotEntry.executionTokens?.forDiffusion?.conciseStyleDirectives ??
              compiledSb.executionTokens?.forDiffusion?.conciseStyleDirectives ??
              [];
            prompt =
              directives.length > 0
                ? `${shotEntry.positivePrompt}\nStyle directives: ${directives.join(", ")}`
                : shotEntry.positivePrompt;
            const mergedNeg = [
              ...new Set(
                [
                  negativePrompt,
                  shotEntry.negativePrompt,
                  ...(compiledSb.antiDriftNegatives ?? []),
                ].filter((s): s is string => typeof s === "string" && s.trim().length > 0),
              ),
            ];
            negativePrompt = mergedNeg.length > 0 ? mergedNeg.join(", ") : undefined;
          }
        }
      } catch {
        // Optional fallback to compiled storyboard shot prompt.
      }
    }
    if (!prompt && !args.blueprint) {
      throw new Error(
        "reference_manage(generate) requires 'prompt', 'blueprint', 'promptSpec', or 'promptSpecId'.",
      );
    }
    return ReferenceGenerationInputSchema.parse({
      ...args,
      prompt,
      negativePrompt,
      referenceImages,
    });
  }

  return {
    reference_manage: async (args) => {
      const action = String(args.action ?? "inspect");
      const projectId = String(args.projectId ?? "");
      if (action === "generate") {
        const effectiveInput = prepareGenerationInput(projectId, args);
        const promptGate =
          args.promptGateMode === "strict" || args.promptGateMode === "advisory"
            ? evaluateProjectPromptGate(
                projectId,
                args.promptGateMode,
                args.allowGateOverride === true,
              )
            : undefined;
        const outcome = await executeReferenceGenerationNode(
          workspace,
          readLegacyConfig(),
          projectId,
          effectiveInput,
          repoRoot,
        );
        const previewPath =
          outcome.status !== "delegate_to_brain" && outcome.reference?.previewImageRelativePath
            ? resolveContainedPath(
                workspace.getProjectPaths(projectId).projectDir,
                outcome.reference.previewImageRelativePath,
              )
            : undefined;
        const projSb =
          outcome.status !== "delegate_to_brain" && outcome.project
            ? outcome.project.storyboard
            : workspace.loadProject(projectId).storyboard;
        const resolutionAdequacy = computeResolutionAdequacy(
          previewPath,
          projSb.width,
          projSb.height,
        );
        const sanitizedOutcome =
          outcome.status !== "delegate_to_brain" && outcome.project
            ? {
                ...outcome,
                ...(resolutionAdequacy ? { resolutionAdequacy } : {}),
                project: compactProjectEnvelope(outcome.project, args.includeEnvelope === true),
              }
            : outcome;
        return {
          data: promptGate ? { ...sanitizedOutcome, promptGate } : sanitizedOutcome,
          inlineImages:
            args.returnImage !== false && previewPath
              ? [{ path: previewPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "generate_batch") {
        const items = Array.isArray(args.items)
          ? (args.items as Array<Record<string, unknown>>)
          : [];
        if (items.length === 0) {
          throw new Error("reference_manage(generate_batch) requires a non-empty 'items' array.");
        }
        const concurrency = Math.max(
          1,
          Math.min(8, typeof args.concurrency === "number" ? Math.floor(args.concurrency) : 3),
        );
        const maxRetries = Math.max(
          0,
          Math.min(3, typeof args.maxRetries === "number" ? Math.floor(args.maxRetries) : 1),
        );
        const results: Array<{
          index: number;
          shotId?: string;
          ok: boolean;
          status?: string;
          providerId?: string;
          referenceId?: string;
          previewPath?: string;
          attempts: number;
          error?: string;
        }> = new Array(items.length);
        const approvalRequests: Array<unknown> = [];
        let cursor = 0;
        const runWorker = async () => {
          while (true) {
            const idx = cursor++;
            if (idx >= items.length) return;
            const item = items[idx]!;
            const shotId = typeof item.shotId === "string" ? item.shotId : undefined;
            const mergedInput: Record<string, unknown> = {
              providerId: args.providerId,
              allowFallback: args.allowFallback ?? true,
              width: args.width,
              height: args.height,
              role: args.role ?? "first_frame",
              promoteToAsset: args.promoteToAsset,
              inheritProjectReferences: args.inheritProjectReferences,
              inheritStyleBible: args.inheritStyleBible,
              blueprint: args.blueprint,
              promptSpec: args.promptSpec,
              promptSpecId: args.promptSpecId,
              autoBindShot: args.autoBindShot,
              // Item overrides include cast IDs, pair ID, frame role, and binding preference.
              ...item,
            };
            let lastErr: unknown;
            let attempts = 0;
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
              attempts = attempt + 1;
              try {
                const out = await executeReferenceGenerationNode(
                  workspace,
                  readLegacyConfig(),
                  projectId,
                  prepareGenerationInput(projectId, mergedInput),
                  repoRoot,
                );
                const ref = out.status !== "delegate_to_brain" ? out.reference : undefined;
                results[idx] = {
                  index: idx,
                  ...(shotId ? { shotId } : {}),
                  ok: true,
                  status: out.status,
                  providerId: out.providerId,
                  ...(ref
                    ? { referenceId: ref.id, previewPath: ref.previewImageRelativePath }
                    : {}),
                  attempts,
                };
                lastErr = undefined;
                break;
              } catch (err) {
                lastErr = err;
                if (
                  err instanceof ResourceDisabledError ||
                  err instanceof ResourceFallbackExhaustedError
                ) {
                  break;
                }
                const retryable =
                  (err as { retryable?: boolean })?.retryable === true ||
                  /429|rate[_\s-]?limit|timeout|fetch failed|econnreset|50[234]/i.test(
                    err instanceof Error ? err.message : String(err),
                  );
                if (!retryable || attempt >= maxRetries) break;
                await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
              }
            }
            if (lastErr !== undefined) {
              if (
                lastErr instanceof ResourceDisabledError ||
                lastErr instanceof ResourceFallbackExhaustedError
              ) {
                const maybePending = lastErr as {
                  pendingApproval?: unknown;
                  approvalCandidates?: unknown;
                };
                approvalRequests.push(
                  maybePending.pendingApproval ??
                    maybePending.approvalCandidates ??
                    lastErr.message,
                );
              }
              results[idx] = {
                index: idx,
                ...(shotId ? { shotId } : {}),
                ok: false,
                attempts,
                error: lastErr instanceof Error ? lastErr.message : String(lastErr),
              };
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker()),
        );
        const succeeded = results.filter((r) => r.ok).length;
        const failed = results.length - succeeded;
        return {
          data: {
            ok: failed === 0,
            projectId,
            concurrency,
            total: results.length,
            succeeded,
            failed,
            ...(approvalRequests.length > 0
              ? { approvalRequired: true, pendingApprovals: approvalRequests }
              : {}),
            results,
          },
        };
      }
      if (action === "import") {
        let sourcePath =
          typeof args.sourcePath === "string" && args.sourcePath.trim()
            ? path.resolve(args.sourcePath)
            : undefined;
        let anchorPrompt: string | undefined;
        let anchorProviderId: string | undefined;
        if (!sourcePath && typeof args.styleAnchorId === "string") {
          const anchor = findPreset(repoRoot, "style-anchors", args.styleAnchorId, {
            assetPacks: readLegacyConfig().assetPacks,
          });
          sourcePath = resolvePresetFile(repoRoot, "style-anchors", anchor);
          anchorPrompt = anchor.prompt;
          anchorProviderId = "style-anchors";
        }
        if (!sourcePath) {
          throw new Error("reference_manage(import) requires 'sourcePath' or 'styleAnchorId'.");
        }
        const reference = importReference(workspace, projectId, {
          sourcePath,
          scope: ReferenceScopeSchema.parse(
            args.scope ?? (typeof args.shotId === "string" ? "shot" : "project"),
          ),
          shotId: typeof args.shotId === "string" ? args.shotId : undefined,
          role: ReferenceRoleSchema.parse(args.role ?? "style_reference"),
          prompt: typeof args.prompt === "string" ? args.prompt : anchorPrompt,
          providerId: typeof args.providerId === "string" ? args.providerId : anchorProviderId,
          model: typeof args.model === "string" ? args.model : undefined,
          seed: typeof args.seed === "number" ? args.seed : undefined,
          notes: typeof args.notes === "string" ? args.notes : undefined,
          promoteToAsset:
            typeof args.promoteToAsset === "boolean" ? args.promoteToAsset : undefined,
          autoBindShot: args.autoBindShot === true,
          assetId: typeof args.assetId === "string" ? args.assetId : undefined,
          bindToShotProp: typeof args.bindToShotProp === "string" ? args.bindToShotProp : undefined,
        });
        const previewPath = resolveContainedPath(
          workspace.getProjectPaths(projectId).projectDir,
          reference.previewImageRelativePath,
        );
        const projSb = workspace.loadProject(projectId).storyboard;
        const resolutionAdequacy = computeResolutionAdequacy(
          previewPath,
          projSb.width,
          projSb.height,
        );
        return {
          data: resolutionAdequacy ? { ...reference, resolutionAdequacy } : reference,
          inlineImages:
            args.returnImage !== false && fs.existsSync(previewPath)
              ? [{ path: previewPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "inspect") {
        const found = inspectReference(workspace, projectId, String(args.referenceId ?? ""));
        return {
          data: found.reference,
          inlineImages:
            args.returnImage !== false && fs.existsSync(found.previewAbsolutePath)
              ? [{ path: found.previewAbsolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "sheet") {
        const res = renderReferenceSheet(workspace, projectId, {
          scope:
            args.scope == null || args.scope === "all"
              ? "all"
              : ReferenceScopeSchema.parse(args.scope),
        });
        return {
          data: res,
          inlineImages:
            args.returnImage !== false && res.absolutePath
              ? [{ path: res.absolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "compare") {
        const compared = await compareShotWithReference(workspace, renderer, projectId, {
          shotId: String(args.shotId ?? ""),
          referenceId: typeof args.referenceId === "string" ? args.referenceId : undefined,
          frame: typeof args.frame === "number" ? args.frame : undefined,
          scale: typeof args.scale === "number" ? args.scale : undefined,
        });
        const cmpPath = resolveContainedPath(
          workspace.getProjectPaths(projectId).projectDir,
          compared.comparison.comparisonImageRelativePath,
        );
        return {
          data: compared.comparison,
          inlineImages:
            args.returnImage !== false && fs.existsSync(cmpPath)
              ? [{ path: cmpPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "promote") {
        const promoted = promoteReferenceToAsset(
          workspace,
          projectId,
          String(args.referenceId ?? ""),
          {
            assetId: typeof args.assetId === "string" ? args.assetId : undefined,
            filename: typeof args.filename === "string" ? args.filename : undefined,
            bindToShotProp:
              typeof args.bindToShotProp === "string" ? args.bindToShotProp : undefined,
            targetShotId: typeof args.targetShotId === "string" ? args.targetShotId : undefined,
          },
        );
        if (args.detail === "summary") {
          const { project: proj, ...rest } = promoted;
          return { data: { ...rest, ...summarizeProjectMutation(proj) } };
        }
        return {
          data: {
            ...promoted,
            project: compactProjectEnvelope(promoted.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "lock_bible") {
        const { entityTruths, antiDriftNegatives } = VisualBibleLockSchema.parse({
          entityTruths: args.entityTruths,
          antiDriftNegatives: args.antiDriftNegatives,
        });
        const locked = lockVisualBible(workspace, projectId, {
          identityTruthRefId:
            typeof args.identityTruthRefId === "string" ? args.identityTruthRefId : undefined,
          styleReferenceRefId:
            typeof args.styleReferenceRefId === "string" ? args.styleReferenceRefId : undefined,
          characterDescription:
            typeof args.characterDescription === "string" ? args.characterDescription : undefined,
          worldStyleNotes:
            typeof args.worldStyleNotes === "string" ? args.worldStyleNotes : undefined,
          colorPaletteHex: Array.isArray(args.colorPaletteHex)
            ? args.colorPaletteHex.filter((c): c is string => typeof c === "string")
            : undefined,
          entityTruths,
          antiDriftNegatives,
          allowUnanchoredT2v:
            typeof args.allowUnanchoredT2v === "boolean" ? args.allowUnanchoredT2v : undefined,
          locked: args.unlocked !== true,
        });
        if (args.detail === "summary") {
          const { project: proj, ...rest } = locked;
          return { data: { ...rest, ...summarizeProjectMutation(proj) } };
        }
        return {
          data: {
            ...locked,
            project: compactProjectEnvelope(locked.project, args.includeEnvelope === true),
          },
        };
      }
      if (action === "anchor_chain") {
        const chained = await chainShotAnchor(workspace, projectId, {
          sourceShotId: typeof args.sourceShotId === "string" ? args.sourceShotId : undefined,
          sourceAssetId: typeof args.sourceAssetId === "string" ? args.sourceAssetId : undefined,
          targetShotId: String(args.targetShotId ?? args.shotId ?? ""),
          fromEndSec: typeof args.fromEndSec === "number" ? args.fromEndSec : undefined,
          role: typeof args.role === "string" ? ReferenceRoleSchema.parse(args.role) : undefined,
        });
        const previewPath = resolveContainedPath(
          workspace.getProjectPaths(projectId).projectDir,
          chained.reference.previewImageRelativePath,
        );
        return {
          data: chained,
          inlineImages:
            args.returnImage !== false && fs.existsSync(previewPath)
              ? [{ path: previewPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "analyze_video") {
        const res = await analyzeReferenceVideo(workspace, projectId, {
          sourceAssetId:
            typeof args.sourceAssetId === "string"
              ? args.sourceAssetId
              : typeof args.assetId === "string"
                ? args.assetId
                : undefined,
          sourcePath: typeof args.sourcePath === "string" ? args.sourcePath : undefined,
          sceneThreshold: typeof args.sceneThreshold === "number" ? args.sceneThreshold : undefined,
          minSegmentSec: typeof args.minSegmentSec === "number" ? args.minSegmentSec : undefined,
          maxSegments: typeof args.maxSegments === "number" ? args.maxSegments : undefined,
          analyzeAudio: args.analyzeAudio !== false,
          runAsr: args.runAsr === true,
          asrModel: typeof args.asrModel === "string" ? args.asrModel : undefined,
          asrLanguage: typeof args.asrLanguage === "string" ? args.asrLanguage : undefined,
          repoRoot,
          breakdownId: typeof args.breakdownId === "string" ? args.breakdownId : undefined,
        });
        return {
          data: res,
          inlineImages:
            args.returnImage !== false && fs.existsSync(res.contactSheetPath)
              ? [{ path: res.contactSheetPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "build_replication_draft") {
        const breakdown = loadReferenceBreakdown(
          workspace,
          projectId,
          typeof args.breakdownId === "string" ? args.breakdownId : undefined,
        );
        const mode =
          args.mode === "code" || args.mode === "diffusion" || args.mode === "hybrid"
            ? args.mode
            : "hybrid";
        const draft = await buildReplicationDraft(workspace, projectId, breakdown, {
          breakdownId: breakdown.breakdownId,
          mode,
          title: typeof args.title === "string" ? args.title : undefined,
          aspectPreset:
            args.aspectPreset === "16:9" ||
            args.aspectPreset === "9:16" ||
            args.aspectPreset === "1:1"
              ? args.aspectPreset
              : undefined,
          targetFps: typeof args.targetFps === "number" ? args.targetFps : undefined,
          targetDurationScale:
            typeof args.targetDurationScale === "number" ? args.targetDurationScale : undefined,
          snapToBeats: args.snapToBeats === true,
          autoSlicePacingVideos: args.autoSlicePacingVideos !== false,
          registerReferences: args.registerReferences !== false,
          providerId: typeof args.providerId === "string" ? args.providerId : undefined,
          segmentAnnotations: Array.isArray(args.segmentAnnotations)
            ? z.array(ReferenceReplicationSegmentAnnotationSchema).parse(args.segmentAnnotations)
            : undefined,
          applyToStoryboard: args.applyToStoryboard === true,
        });
        return { data: draft };
      }
      if (action === "compare_video") {
        const breakdown =
          typeof args.breakdownId === "string" && args.breakdownId.trim()
            ? loadReferenceBreakdown(workspace, projectId, args.breakdownId)
            : typeof args.referencePath !== "string" && typeof args.sourcePath !== "string"
              ? loadReferenceBreakdown(workspace, projectId)
              : undefined;
        const candidatePath =
          typeof args.candidatePath === "string" && args.candidatePath.trim()
            ? path.resolve(args.candidatePath)
            : typeof args.candidateAssetId === "string" && args.candidateAssetId.trim()
              ? workspace.resolveAssetAbsolutePath(projectId, args.candidateAssetId.trim())
              : "";
        if (!candidatePath) {
          throw new Error(
            "reference_manage(compare_video) requires 'candidatePath' or 'candidateAssetId'.",
          );
        }
        const projectPaths = workspace.getProjectPaths(projectId);
        const report = await compareVideoSequences({
          breakdown,
          referenceVideoPath:
            typeof args.referencePath === "string"
              ? args.referencePath
              : typeof args.sourcePath === "string"
                ? args.sourcePath
                : undefined,
          candidateVideoPath: candidatePath,
          outputDir: path.join(projectPaths.comparisonsDir, "sequences"),
          sampleCount: typeof args.sampleCount === "number" ? args.sampleCount : undefined,
          sceneThreshold: typeof args.sceneThreshold === "number" ? args.sceneThreshold : undefined,
        });
        return {
          data: report,
          inlineImages:
            args.returnImage !== false && fs.existsSync(report.comparisonStripPath)
              ? [{ path: report.comparisonStripPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      throw new Error(`Unknown reference_manage action '${action}'`);
    },

    web_capture: async (args) => {
      const action = String(args.action ?? "still");
      const projectId = String(args.projectId ?? "");
      if (action === "still") {
        const res = await captureUiPage(
          workspace,
          projectId,
          CaptureStillOptionsSchema.parse(args),
        );
        const abs = workspace.resolveAssetAbsolutePath(projectId, res.asset.id);
        return {
          data: res,
          inlineImages:
            args.returnImage !== false ? [{ path: abs, mimeType: "image/png" }] : undefined,
        };
      }
      if (action === "record") {
        return {
          data: await recordWebScene(workspace, projectId, {
            ...RecordWebOptionsSchema.parse(args),
            repoRoot,
          }),
        };
      }
      throw new Error(`Unknown web_capture action '${action}'`);
    },
  };
}
