import path from "node:path";
import { z } from "zod";
import {
  ModelingHtmlHudModeSchema,
  ModelingPurposeModeSchema,
  PlatformFindingResolutionSchema,
} from "../../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../../../platform/core/paths.js";
import {
  createFailedRunVerifier,
  defaultBrainGatePort,
} from "../../../../../platform/roles/index.js";
import { smokeVerifyBlenderScene } from "../../blenderWorker.js";
import { scultaToolDriver } from "../../drivers/scultaDriver.js";
import { inspectGlbFile } from "../../shared/glbInspect.js";
import { verifyHtmlShowcaseWebgl } from "../../shared/htmlShowcase.js";
import {
  dispatchModelingVisualReview,
  inspectBlenderModelInfoViaDriver,
  loadModelingRoleProvenance,
  recordModelingRoleProvenance,
  resolveReadyModelingRoleExecutors,
  submitModelingReview,
  updateModelingProjectState,
  verifyBlenderScriptViaDriver,
} from "../../shared/modelingService.js";
import {
  composeModelingPreviewStrip,
  verifyModelingPreviewReceipt,
} from "../../shared/previewInspect.js";
import { ModelingQcReportSchema, runModelingQc, showModelingQc } from "../../shared/qc.js";
import {
  booleanOption,
  firstNonEmptyString,
  type ModelingHandlerContext,
  type ModelingToolHandler,
  numberOption,
  readOptionBag,
  stringOption,
} from "./context.js";

const MODELING_REVIEW_KNOWN_KEYS = new Set([
  "verdict",
  "summary",
  "modelingScorecard",
  "evidenceImagePaths",
  "framePaths",
  "issues",
  "styleFidelityFindings",
  "affectedTargetIds",
  "round",
  "reviewerExecutor",
  "fallbackReason",
  "bypassReason",
  "bypassRoleReason",
  "selfReviewReason",
  "failedRunId",
  "compiledSpecPath",
  "referenceImagePaths",
  "findingResolutions",
  "domainAssessment",
  "hudCleanGalleryPassed",
]);

export function createInspectAndReviewHandlers(
  ctx: ModelingHandlerContext,
): Record<string, ModelingToolHandler> {
  const {
    repoRoot,
    dataRoot,
    workerConfigPath,
    asyncJobManager,
    runRoleAction,
    resolveEffectiveProjectId,
    resolveProjectDir,
    resolveOptionalProjectDir,
    resolveModelingOutputDir,
  } = ctx;

  return {
    inspect_glb: async (args) => {
      const action = typeof args.action === "string" ? args.action : undefined;
      if (action === "visual_review") {
        return runRoleAction(args, "visual_reviewer", async (signal, jobId, hooks) => {
          signal?.throwIfAborted();
          const optProjectDir = resolveOptionalProjectDir(args);
          const rawFramePaths = Array.isArray(args.framePaths)
            ? args.framePaths.filter((p): p is string => typeof p === "string")
            : [];
          const rawReferenceImagePaths = Array.isArray(args.referenceImagePaths)
            ? args.referenceImagePaths.filter((p): p is string => typeof p === "string")
            : undefined;
          const result = await dispatchModelingVisualReview({
            repoRoot,
            dataRoot,
            configPath: workerConfigPath,
            projectId: resolveEffectiveProjectId(args, optProjectDir),
            projectDir: optProjectDir,
            runId: jobId,
            compiledSpecPath:
              typeof args.compiledSpecPath === "string" ? args.compiledSpecPath : undefined,
            framePaths: rawFramePaths,
            referenceImagePaths: rawReferenceImagePaths,
            round: typeof args.round === "number" ? args.round : undefined,
            previousIssues: Array.isArray(args.previousIssues)
              ? args.previousIssues.filter((s): s is string => typeof s === "string")
              : undefined,
            skills: Array.isArray(args.skills)
              ? args.skills.filter((s): s is string => typeof s === "string")
              : undefined,
            styleSkills: Array.isArray(args.styleSkills)
              ? args.styleSkills.filter((s): s is string => typeof s === "string")
              : undefined,
            autoMatchStyles:
              typeof args.autoMatchStyles === "boolean" ? args.autoMatchStyles : undefined,
            frameKinds:
              args.frameKinds &&
              typeof args.frameKinds === "object" &&
              !Array.isArray(args.frameKinds)
                ? (args.frameKinds as Record<
                    string,
                    | "still"
                    | "turnaround"
                    | "closeup"
                    | "clay_vs_render"
                    | "webgl_preview"
                    | "contact_sheet"
                    | "other"
                  >)
                : undefined,
            renderLogs: typeof args.renderLogs === "string" ? args.renderLogs : undefined,
            qcPassed: typeof args.qcPassed === "boolean" ? args.qcPassed : undefined,
            requireQcPass: args.requireQcPass !== false,
            brief: typeof args.brief === "string" ? args.brief : undefined,
            styleFidelityChecks: Array.isArray(args.styleFidelityChecks)
              ? args.styleFidelityChecks.filter((s): s is string => typeof s === "string")
              : undefined,
            evidenceOverrides: (args.evidence as Record<string, unknown> | undefined) ?? undefined,
            executorId: typeof args.executorId === "string" ? args.executorId : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: typeof args.effort === "string" ? args.effort : undefined,
            dryRun: args.dryRun === true,
            signal,
            onSpawn: hooks?.updatePid,
            onActivity: hooks?.touchActivity,
          });
          return {
            ok: result.mode === "dry_run" || Boolean(result.report),
            data: result,
            logPath: result.streamLogPaths?.at(-1),
          };
        });
      }
      if (action === "submit_review") {
        const { projectDir, projectId } = resolveProjectDir("inspect_glb(submit_review)", args);
        const rev =
          args.review && typeof args.review === "object" && !Array.isArray(args.review)
            ? (args.review as Record<string, unknown>)
            : {};
        const rawVerdict = String(rev.verdict ?? args.verdict ?? "revise");
        if (
          rawVerdict !== "approve" &&
          rawVerdict !== "revise" &&
          rawVerdict !== "needs_brain_visual_review"
        ) {
          throw new Error(
            `Invalid review verdict '${rawVerdict}'. Expected approve, revise, or needs_brain_visual_review.`,
          );
        }
        const rawScorecard = rev.modelingScorecard ?? args.modelingScorecard;
        const scorecard =
          rawScorecard && typeof rawScorecard === "object" && !Array.isArray(rawScorecard)
            ? (rawScorecard as Record<string, number>)
            : {};
        const rawEvidenceSrc =
          rev.evidenceImagePaths ?? args.evidenceImagePaths ?? rev.framePaths ?? args.framePaths;
        const rawEvidence = Array.isArray(rawEvidenceSrc)
          ? rawEvidenceSrc.filter((p): p is string => typeof p === "string")
          : [];
        const rawIssues = rev.issues ?? args.issues;
        const rawStyleFindings = rev.styleFidelityFindings ?? args.styleFidelityFindings;
        const rawAffected = rev.affectedTargetIds ?? args.affectedTargetIds;
        const rawRound = rev.round ?? args.round;
        const rawExec = rev.reviewerExecutor ?? args.reviewerExecutor;
        const rawFallback = rev.fallbackReason ?? args.fallbackReason;
        const rawBypass = firstNonEmptyString(
          rev.bypassReason,
          rev.bypassRoleReason,
          rev.selfReviewReason,
          rev.fallbackReason,
          args.bypassReason,
          args.bypassRoleReason,
          args.selfReviewReason,
          args.fallbackReason,
        );
        const rawFailedRun = firstNonEmptyString(rev.failedRunId, args.failedRunId);
        const rawRefImages = z
          .array(z.string())
          .optional()
          .parse(rev.referenceImagePaths ?? args.referenceImagePaths);
        const ignoredFields = Object.keys(rev).filter(
          (key) => !MODELING_REVIEW_KNOWN_KEYS.has(key),
        );
        const warnings: string[] = [];
        if (ignoredFields.length > 0) {
          warnings.push(`Ignored these review fields: ${ignoredFields.join(", ")}.`);
          if (ignoredFields.includes("evidenceBasis")) {
            warnings.push(
              'The evidenceBasis field is computed from referenceImagePaths. Pass referenceImagePaths to get referenceBasis="staged_ref_images".',
            );
          }
          if (ignoredFields.includes("reviewerSource")) {
            warnings.push("For reviewerSource, identify the reviewer with reviewerExecutor.");
          }
          if (ignoredFields.includes("purposeMode") || ignoredFields.includes("targetDelivery")) {
            warnings.push(
              "purposeMode and targetDelivery are derived from compiledSpecPath and domainAssessment.",
            );
          }
        }
        const submitted = submitModelingReview({
          projectDir,
          projectId,
          verdict: rawVerdict,
          summary: String(rev.summary ?? args.summary ?? "External Brain visual review submission"),
          modelingScorecard: scorecard,
          evidenceImagePaths: rawEvidence,
          issues: Array.isArray(rawIssues) ? (rawIssues as any) : undefined,
          styleFidelityFindings: Array.isArray(rawStyleFindings)
            ? rawStyleFindings.filter((s): s is string => typeof s === "string")
            : undefined,
          affectedTargetIds: Array.isArray(rawAffected)
            ? rawAffected.filter((s): s is string => typeof s === "string")
            : undefined,
          round: typeof rawRound === "number" ? rawRound : undefined,
          reviewerExecutor: typeof rawExec === "string" ? rawExec : undefined,
          fallbackReason: typeof rawFallback === "string" ? rawFallback : undefined,
          compiledSpecPath: stringOption(rev.compiledSpecPath ?? args.compiledSpecPath),
          referenceImagePaths: rawRefImages,
          findingResolutions: z
            .array(PlatformFindingResolutionSchema)
            .optional()
            .parse(rev.findingResolutions ?? args.findingResolutions),
          domainAssessment: z
            .record(z.string(), z.unknown())
            .optional()
            .parse(rev.domainAssessment ?? args.domainAssessment),
          hudCleanGalleryPassed: booleanOption(
            rev.hudCleanGalleryPassed ?? args.hudCleanGalleryPassed,
          ),
        });
        const reviewerState = resolveReadyModelingRoleExecutors(
          repoRoot,
          "visual_reviewer",
          workerConfigPath,
        );
        const reviewGate = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId,
          role: "visual_reviewer",
          roleInstance: "modeling_lookdev_critic",
          action: "inspect_glb(submit_review)",
          roleEnabled: reviewerState.enabled,
          readyExecutorIds: reviewerState.readyExecutorIds,
          usedPlatformRole: false,
          failedRunId: rawFailedRun,
          bypassReason: rawBypass,
          verifyFailedRunId: createFailedRunVerifier({
            domain: "modeling",
            projectId,
            jobManager: asyncJobManager,
            loadProvenance: () => loadModelingRoleProvenance(projectDir),
          }),
        });
        recordModelingRoleProvenance(projectDir, reviewGate.provenance);
        return {
          data: {
            ...submitted,
            roleProvenance: reviewGate.provenance,
            ...(ignoredFields.length > 0 ? { ignoredFields, warnings } : {}),
            ...(reviewGate.advisory ? { roleDispatchAdvisory: reviewGate.advisory } : {}),
          },
        };
      }
      if (action === "verify_html_webgl") {
        const opts = readOptionBag(args, "htmlOptions");
        const htmlPath = path.resolve(String(args.htmlPath ?? opts.htmlPath ?? ""));
        const outDir = resolveModelingOutputDir("inspect_glb(verify_html_webgl)", args, "renders");
        const rawDelays = opts.sampleDelaysMs ?? args.sampleDelaysMs;
        const rawWidth = opts.width ?? args.width;
        const rawHeight = opts.height ?? args.height;
        const rawMinDelta = opts.minMotionDelta ?? args.minMotionDelta;
        const rawTimeout = opts.timeoutMs ?? args.timeoutMs;
        const verified = await verifyHtmlShowcaseWebgl({
          repoRoot,
          projectDir: resolveOptionalProjectDir(args),
          htmlPath,
          outputDir: path.join(outDir, platformShortId("webgl")),
          width: typeof rawWidth === "number" ? rawWidth : undefined,
          height: typeof rawHeight === "number" ? rawHeight : undefined,
          sampleDelaysMs: Array.isArray(rawDelays)
            ? rawDelays.filter((n): n is number => typeof n === "number")
            : undefined,
          requireMotionDelta: (opts.requireMotionDelta ?? args.requireMotionDelta) === true,
          minMotionDelta: typeof rawMinDelta === "number" ? rawMinDelta : undefined,
          timeoutMs: typeof rawTimeout === "number" ? rawTimeout : undefined,
          presetIds: z
            .array(z.string())
            .optional()
            .parse(opts.presetIds ?? args.presetIds),
          requireOffline: booleanOption(opts.requireOffline ?? args.requireOffline),
          expectedPresets: z
            .array(z.string())
            .optional()
            .parse(opts.expectedPresets ?? args.expectedPresets),
          requireParityStrict: booleanOption(opts.requireParityStrict ?? args.requireParityStrict),
          expectedHudMode: ModelingHtmlHudModeSchema.optional().parse(
            opts.expectedHudMode ?? args.expectedHudMode,
          ),
          cyclesComparisonPairs: z
            .array(z.object({ cyclesImagePath: z.string(), presetId: z.string() }))
            .optional()
            .parse(opts.cyclesComparisonPairs ?? args.cyclesComparisonPairs),
          cyclesComparePairs: z
            .array(z.object({ cyclesImagePath: z.string(), presetId: z.string() }))
            .optional()
            .parse(opts.cyclesComparePairs ?? args.cyclesComparePairs),
          paritySheetPath: stringOption(opts.paritySheetPath ?? args.paritySheetPath),
        });
        const inlineImages = [verified.screenshotPaths[0], verified.paritySheetPath]
          .filter((imagePath): imagePath is string => Boolean(imagePath))
          .map((imagePath) => ({ path: imagePath, mimeType: "image/png" }));
        return {
          data: verified,
          inlineImages:
            args.returnImage !== false && inlineImages.length ? inlineImages : undefined,
        };
      }
      if (action === "info") {
        const inputPath = path.resolve(String(args.glbPath ?? args.inputGlbPath ?? ""));
        return {
          data: await inspectBlenderModelInfoViaDriver({ repoRoot, inputPath }),
        };
      }
      if (action === "sculta_verify") {
        const targetPath = path.resolve(
          String(args.blueprintSvgPath ?? args.glbPath ?? args.scriptPath ?? ""),
        );
        const verify = scultaToolDriver.verifyArtifact?.({
          repoRoot,
          filePath: targetPath,
        });
        return { data: verify };
      }
      if (action === "preview_sheet") {
        const framePaths = Array.isArray(args.framePaths)
          ? args.framePaths.filter((p): p is string => typeof p === "string")
          : [];
        const outDir = resolveModelingOutputDir("inspect_glb(preview_sheet)", args, "renders");
        const stripOut = resolveContainedPlatformPath(
          outDir,
          typeof args.outputFilename === "string" && args.outputFilename.trim()
            ? args.outputFilename.trim()
            : "preview-strip.png",
        );
        const report = composeModelingPreviewStrip({
          framePaths,
          outputStripPath: stripOut,
          projectDir: resolveOptionalProjectDir(args),
          sourcePath: typeof args.glbPath === "string" ? args.glbPath : undefined,
          contentHash: typeof args.contentHash === "string" ? args.contentHash : undefined,
        });
        return {
          data: report,
          inlineImages:
            args.returnImage !== false && report.stripPath
              ? [{ path: report.stripPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "verify_preview_receipt") {
        const { projectDir } = resolveProjectDir("inspect_glb(verify_preview_receipt)", args);
        return {
          data: verifyModelingPreviewReceipt(
            projectDir,
            typeof args.contentHash === "string" ? args.contentHash : undefined,
          ),
        };
      }
      if (action === "qc") {
        const projectDir = resolveOptionalProjectDir(args);
        const projectId = resolveEffectiveProjectId(args, projectDir);
        const qcOpts = readOptionBag(args, "qcOptions");
        const report = runModelingQc({
          projectDir,
          projectId,
          compiledSpecPath:
            stringOption(qcOpts.compiledSpecPath) ??
            stringOption(args.compiledSpecPath) ??
            projectDir,
          purposeMode: ModelingPurposeModeSchema.optional().parse(
            qcOpts.purposeMode ?? args.purposeMode,
          ),
          lightingProvenance: ModelingQcReportSchema.shape.lightingProvenance.parse(
            qcOpts.lightingProvenance ?? args.lightingProvenance,
          ),
          htmlHudAudit: z
            .object({
              expectedMode: z.string().optional(),
              overlayAreaRatio: z.number().optional(),
              overlapsHeroCenter: z.boolean().optional(),
              telemetryTextMatches: z.array(z.string()).optional(),
              cleanGalleryPassed: z.boolean().optional(),
            })
            .optional()
            .parse(qcOpts.htmlHudAudit ?? args.htmlHudAudit),
          contentHash: typeof args.contentHash === "string" ? args.contentHash : undefined,
          glbPath: typeof args.glbPath === "string" ? args.glbPath : undefined,
          blueprintSvgPath:
            typeof args.blueprintSvgPath === "string" ? args.blueprintSvgPath : undefined,
          framePaths: Array.isArray(args.framePaths)
            ? args.framePaths.filter((p): p is string => typeof p === "string")
            : undefined,
          polycountBudget:
            typeof args.polycountBudget === "number" ? args.polycountBudget : undefined,
          maxTextureDimensionBudget:
            typeof args.maxTextureDimensionBudget === "number"
              ? args.maxTextureDimensionBudget
              : undefined,
          requireUv: typeof args.requireUv === "boolean" ? args.requireUv : undefined,
          requireTextures:
            typeof args.requireTextures === "boolean" ? args.requireTextures : undefined,
          requireBlueprintSvg: args.requireBlueprintSvg === true,
          composeContactSheet: args.composeContactSheet !== false,
          videoPath: stringOption(qcOpts.videoPath ?? args.videoPath),
          expectedDurationSec: numberOption(qcOpts.expectedDurationSec ?? args.expectedDurationSec),
          expectedFps: numberOption(qcOpts.expectedFps ?? args.expectedFps),
          durationToleranceSec: numberOption(
            qcOpts.durationToleranceSec ?? args.durationToleranceSec,
          ),
          expectedGroundZ: numberOption(qcOpts.expectedGroundZ ?? args.expectedGroundZ),
          groundTolerance: numberOption(qcOpts.groundTolerance ?? args.groundTolerance),
        });
        if (projectDir) {
          updateModelingProjectState(projectDir, {
            projectId,
            latestQcId: report.qcId,
            latestQcState: report.state,
          });
        }
        return {
          data: report,
          inlineImages:
            args.returnImage !== false && report.contactSheetPath
              ? [{ path: report.contactSheetPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "show_qc") {
        const { projectDir } = resolveProjectDir("inspect_glb(show_qc)", args);
        return {
          data: showModelingQc(
            projectDir,
            typeof args.contentHash === "string" ? args.contentHash : undefined,
          ),
        };
      }
      if (
        action === "verify_blender_script" ||
        (!action && (typeof args.scriptPath === "string" || typeof args.scriptCode === "string"))
      ) {
        if (args.smokeRender === true && typeof args.scriptPath === "string") {
          const smokeOutDir = resolveModelingOutputDir("inspect_glb(smoke)", args, "renders");
          const smoke = await smokeVerifyBlenderScene({
            repoRoot,
            scriptPath: path.resolve(args.scriptPath),
            smokeOutDir: path.join(smokeOutDir, platformShortId("smoke")),
            frames: Array.isArray(args.frames)
              ? args.frames.filter((n): n is number => typeof n === "number")
              : undefined,
            width: typeof args.width === "number" ? args.width : 640,
            height: typeof args.height === "number" ? args.height : 360,
            samples: typeof args.samples === "number" ? args.samples : 8,
            engine: args.engine === "CYCLES" || args.engine === "EEVEE" ? args.engine : undefined,
            device:
              args.device === "auto" || args.device === "gpu" || args.device === "cpu"
                ? args.device
                : "auto",
            runSmokeRender: true,
          });
          return {
            data: smoke,
            inlineImages:
              args.returnImage !== false && smoke.renderedFrames[0]
                ? [{ path: smoke.renderedFrames[0], mimeType: "image/png" }]
                : undefined,
          };
        }
        const report = verifyBlenderScriptViaDriver({
          scriptPath: typeof args.scriptPath === "string" ? args.scriptPath : undefined,
          scriptCode: typeof args.scriptCode === "string" ? args.scriptCode : undefined,
          framePaths: Array.isArray(args.framePaths)
            ? args.framePaths.filter((p): p is string => typeof p === "string")
            : undefined,
          renderLogs: typeof args.renderLogs === "string" ? args.renderLogs : undefined,
          repoRoot,
        });
        return { data: report };
      }
      const glbPath = path.resolve(String(args.glbPath ?? ""));
      const report = inspectGlbFile(glbPath, {
        polycountBudget:
          typeof args.polycountBudget === "number" ? args.polycountBudget : undefined,
        maxTextureDimensionBudget:
          typeof args.maxTextureDimensionBudget === "number"
            ? args.maxTextureDimensionBudget
            : undefined,
        requireUv: args.requireUv === true,
      });
      return { data: { glbPath, report } };
    },
  };
}
