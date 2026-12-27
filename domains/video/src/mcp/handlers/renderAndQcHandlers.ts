import fs from "node:fs";
import path from "node:path";
import { PlatformVisualEvidenceBundleSchema } from "../../../../../platform/contracts/index.js";
import {
  defaultBrainGatePort,
  defaultVisualReviewerRolePort,
} from "../../../../../platform/roles/index.js";
import { totalStoryboardFrames, VisualReviewReportSchema } from "../../shared/contracts/index.js";
import { shortId } from "../../shared/hash.js";
import { resolveContainedPath } from "../../shared/paths.js";
import { runBatchRender } from "../../video-code/batch.js";
import { cleanupProjectBuild } from "../../video-code/cleanup.js";
import type { PreviewSheetOptions } from "../../video-code/renderer.js";
import { DiffusionJobLedger } from "../../video-diffusion/jobLedger.js";
import {
  getReadyRoleExecutors,
  type MediaHandlerContext,
  type MediaToolOutcome,
} from "./context.js";

export function createRenderAndQcHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { repoRoot, dataRoot, workspace, renderer, qcVerifier, reportBuilder, readLegacyConfig } =
    ctx;
  return {
    render_media: async (args) => {
      const action = String(args.action ?? "still");
      const projectId = String(args.projectId ?? "");
      if (action === "still") {
        const shotId = String(args.shotId ?? "").trim();
        const rendered = await renderer.renderShotStill(projectId, shotId, {
          repoRoot,
          frame: typeof args.frame === "number" ? args.frame : undefined,
          scale: typeof args.scale === "number" ? args.scale : undefined,
          imageFormat: "png",
        });
        return {
          data: rendered,
          inlineImages:
            args.returnImage !== false
              ? [{ path: rendered.absolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "preview_sheet") {
        const previewOpts: PreviewSheetOptions = {
          repoRoot,
          scale: typeof args.scale === "number" ? args.scale : 0.45,
          sampleMode:
            args.sampleMode === "mid" || args.sampleMode === "tri" || args.sampleMode === "seam"
              ? args.sampleMode
              : undefined,
          columns: typeof args.columns === "number" ? args.columns : undefined,
          maxShots: typeof args.maxShots === "number" ? args.maxShots : undefined,
          lutId: typeof args.lutId === "string" ? args.lutId : undefined,
          force: args.force === true,
        };
        if (args.async === true) {
          return {
            data: { async: true, job: renderer.startPreviewSheetJob(projectId, previewOpts) },
          };
        }
        const rendered = await renderer.renderStoryboardPreviewSheet(projectId, previewOpts);
        return {
          data: rendered,
          inlineImages:
            args.returnImage !== false
              ? [{ path: rendered.absolutePath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "shot") {
        return {
          data: await renderer.renderShotPreview(projectId, String(args.shotId ?? ""), {
            repoRoot,
            scale: typeof args.scale === "number" ? args.scale : undefined,
            lutId: typeof args.lutId === "string" ? args.lutId : undefined,
          }),
        };
      }
      if (action === "final") {
        const opts = {
          repoRoot,
          scale: typeof args.scale === "number" ? args.scale : undefined,
          concurrency: typeof args.concurrency === "number" ? args.concurrency : undefined,
          ensureAudioTrack:
            typeof args.ensureAudioTrack === "boolean" ? args.ensureAudioTrack : undefined,
          codec: typeof args.codec === "string" ? (args.codec as any) : undefined,
          normalizeLoudness: args.normalizeLoudness === true,
          lutId: typeof args.lutId === "string" ? args.lutId : undefined,
          requireVerifiedPreview: args.requireVerifiedPreview === true,
          requiredSampleMode:
            args.requiredSampleMode === "mid" ||
            args.requiredSampleMode === "tri" ||
            args.requiredSampleMode === "seam"
              ? (args.requiredSampleMode as "mid" | "tri" | "seam")
              : undefined,
          expectedPreviewHash:
            typeof args.expectedPreviewHash === "string" ? args.expectedPreviewHash : undefined,
          segmented:
            args.segmented === "auto"
              ? ("auto" as const)
              : typeof args.segmented === "boolean"
                ? args.segmented
                : undefined,
        };
        const totalFrames = workspace.projectExists(projectId)
          ? totalStoryboardFrames(workspace.loadProject(projectId).storyboard)
          : 0;
        const autoSwitchedToAsync = args.async === undefined && totalFrames > 1800;
        if (args.async === true || autoSwitchedToAsync) {
          return {
            data: {
              async: true,
              ...(autoSwitchedToAsync
                ? {
                    autoSwitchedToAsync: true,
                    totalFrames,
                    reason: `Long-form storyboard (${totalFrames} frames > 1800) automatically switched to async rendering to avoid gateway timeouts. Pass async=false explicitly to force synchronous rendering.`,
                  }
                : {}),
              job: renderer.startFinalRenderJob(projectId, opts),
            },
          };
        }
        return { data: await renderer.renderFinal(projectId, opts) };
      }
      if (action === "status") {
        if (typeof args.jobId === "string" && args.jobId.trim()) {
          const job = renderer.getRenderJob(args.jobId);
          if (!job) throw new Error(`Unknown render job '${args.jobId}'`);
          return { data: { job } };
        }
        return { data: { jobs: renderer.listRenderJobs(projectId || undefined) } };
      }
      if (action === "cancel") {
        return { data: { job: renderer.cancelRenderJob(String(args.jobId ?? "")) } };
      }
      if (action === "batch") {
        return {
          data: await runBatchRender(workspace, renderer, qcVerifier, args as any),
        };
      }
      throw new Error(`Unknown render_media action '${action}'`);
    },

    qc_and_report: async function handleQcAndReport(
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<MediaToolOutcome> {
      const action = String(args.action ?? "verify_qc");
      const projectId = String(args.projectId ?? "");
      if (action === "verify_qc") {
        const includeTripleSheets =
          args.includeTripleSheets !== false &&
          (args.includeTripleSheets === true ||
            args.strictDelivery === true ||
            workspace.loadProject(projectId).storyboard.productionTrack === "diffusion_cinema");
        const report = qcVerifier.verifyProject(projectId, {
          sampleMode: (args.sampleMode as any) ?? "per_shot",
          includeTripleSheets,
          requireAudio: typeof args.requireAudio === "boolean" ? args.requireAudio : undefined,
          strictDelivery:
            typeof args.strictDelivery === "boolean" ? args.strictDelivery : undefined,
        });
        const sheetPath = path.join(
          workspace.getProjectPaths(projectId).projectDir,
          report.contactSheetRelativePath,
        );
        return {
          data: report,
          inlineImages:
            args.returnImage !== false && fs.existsSync(sheetPath)
              ? [{ path: sheetPath, mimeType: "image/png" }]
              : undefined,
        };
      }
      if (action === "show_qc") {
        return { data: qcVerifier.showQc(projectId) };
      }
      if (action === "keyframes") {
        const shown = qcVerifier.showQc(projectId);
        const dir = workspace.getProjectPaths(projectId).projectDir;
        const sheet = path.join(dir, shown.report.contactSheetRelativePath);
        const tripleSheets = shown.report.tripleReviewSheets;
        const extraInline: Array<{ path: string; mimeType: "image/png" }> = [];
        const resolvedTriple: Record<string, string> = {};
        if (tripleSheets) {
          for (const [key, rel] of Object.entries(tripleSheets)) {
            if (!rel) continue;
            const abs = path.join(dir, rel);
            if (fs.existsSync(abs)) {
              resolvedTriple[key] = abs;
              extraInline.push({ path: abs, mimeType: "image/png" });
            }
          }
        }
        return {
          data: {
            contactSheet: sheet,
            keyframes: shown.report.keyframeRelativePaths.map((p: string) => path.join(dir, p)),
            ...(Object.keys(resolvedTriple).length > 0
              ? { tripleReviewSheets: resolvedTriple }
              : {}),
          },
          inlineImages:
            args.returnImage !== false
              ? [
                  ...(fs.existsSync(sheet)
                    ? [{ path: sheet, mimeType: "image/png" as const }]
                    : []),
                  ...extraInline,
                ]
              : undefined,
        };
      }
      if (action === "submit_review") {
        const raw =
          args.review && typeof args.review === "object" && !Array.isArray(args.review)
            ? (args.review as Record<string, unknown>)
            : (args as Record<string, unknown>);
        const rawVerdict = String(raw.verdict ?? "approve")
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, "_");
        const normalizedVerdict =
          rawVerdict === "approve" ||
          rawVerdict === "approved" ||
          rawVerdict === "pass" ||
          rawVerdict === "passed" ||
          rawVerdict === "ok"
            ? "approve"
            : rawVerdict === "revise" ||
                rawVerdict === "fail" ||
                rawVerdict === "failed" ||
                rawVerdict === "reject" ||
                rawVerdict === "rejected" ||
                rawVerdict === "changes_requested"
              ? "revise"
              : raw.verdict;
        const existingReviews = workspace.listVisualReviews(projectId);
        const existingMaxRound = existingReviews.reduce(
          (max, item) => Math.max(max, item.round),
          0,
        );
        const rawAffected = Array.isArray(raw.affectedShotIds)
          ? raw.affectedShotIds.map((id) => String(id).trim()).filter(Boolean)
          : undefined;
        const validCategories = new Set([
          "layout",
          "legibility",
          "timing",
          "brand",
          "content",
          "other",
        ]);
        const normalizedIssues = Array.isArray(raw.issues)
          ? raw.issues.map((entry) => {
              const item =
                entry && typeof entry === "object" && !Array.isArray(entry)
                  ? (entry as Record<string, unknown>)
                  : { message: String(entry ?? "") };
              const msg = String(item.message ?? item.description ?? "Visual issue noted")
                .trim()
                .slice(0, 300);
              const rawSev = String(item.severity ?? "suggestion")
                .trim()
                .toLowerCase();
              const severity =
                rawSev === "blocking" || rawSev === "error" || rawSev === "critical"
                  ? "blocking"
                  : "suggestion";
              const rawCat = String(item.category ?? "other")
                .trim()
                .toLowerCase();
              const category = validCategories.has(rawCat) ? rawCat : "other";
              const shotId =
                typeof item.shotId === "string" && item.shotId.trim()
                  ? item.shotId.trim()
                  : (rawAffected?.[0] ?? "project");
              const suggestedFix = String(
                item.suggestedFix ?? item.fix ?? (msg || "Adjust shot framing or styling"),
              )
                .trim()
                .slice(0, 300);
              return {
                shotId,
                severity,
                category,
                message: msg || "Visual issue noted",
                suggestedFix: suggestedFix || "Adjust shot framing or styling",
              };
            })
          : [];
        const derivedAffectedShotIds = rawAffected ?? [
          ...new Set(normalizedIssues.map((i) => i.shotId).filter((id) => id !== "project")),
        ];
        const summaryText =
          typeof raw.summary === "string" && raw.summary.trim()
            ? raw.summary.trim().slice(0, 600)
            : normalizedVerdict === "approve"
              ? "Visual review approved."
              : "Visual review requested revisions.";
        const reviewInput = {
          reviewId:
            typeof raw.reviewId === "string" && raw.reviewId.trim()
              ? raw.reviewId.trim()
              : shortId("review"),
          projectId:
            typeof raw.projectId === "string" && raw.projectId.trim()
              ? raw.projectId.trim()
              : projectId,
          round:
            typeof raw.round === "number" && Number.isInteger(raw.round) && raw.round >= 1
              ? raw.round
              : existingMaxRound + 1,
          reviewerExecutor:
            typeof raw.reviewerExecutor === "string" && raw.reviewerExecutor.trim()
              ? raw.reviewerExecutor.trim()
              : typeof raw.reviewer === "string" && raw.reviewer.trim()
                ? raw.reviewer.trim()
                : "external_brain",
          contentHash:
            typeof raw.contentHash === "string" && raw.contentHash.length === 64
              ? raw.contentHash
              : workspace.computeLiveContentHash(projectId),
          verdict: normalizedVerdict,
          ...(raw.aestheticScorecard && typeof raw.aestheticScorecard === "object"
            ? { aestheticScorecard: raw.aestheticScorecard }
            : {}),
          summary: summaryText,
          issues: normalizedIssues,
          affectedShotIds: derivedAffectedShotIds,
          createdAt:
            typeof raw.createdAt === "string" && raw.createdAt.trim()
              ? raw.createdAt.trim()
              : new Date().toISOString(),
        };
        const review = VisualReviewReportSchema.parse(reviewInput);
        const externalBrain = review.reviewerExecutor === "external_brain";
        const reviewerState = externalBrain
          ? getReadyRoleExecutors(readLegacyConfig(), "visualReviewer")
          : { enabled: true, readyExecutorIds: [review.reviewerExecutor] };
        const readyReviewers = externalBrain ? reviewerState.readyExecutorIds : [];
        const selfReviewReason =
          typeof raw.selfReviewReason === "string" && raw.selfReviewReason.trim()
            ? raw.selfReviewReason.trim()
            : typeof args.selfReviewReason === "string" && args.selfReviewReason.trim()
              ? args.selfReviewReason.trim()
              : undefined;
        const bypassReason =
          selfReviewReason ??
          (typeof args.bypassRoleReason === "string" && args.bypassRoleReason.trim()
            ? args.bypassRoleReason.trim()
            : undefined);
        const failedRunId =
          typeof raw.failedRunId === "string" && raw.failedRunId.trim()
            ? raw.failedRunId.trim()
            : typeof args.failedRunId === "string" && args.failedRunId.trim()
              ? args.failedRunId.trim()
              : undefined;
        const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
          role: "visual_reviewer",
          action: "qc_and_report(submit_review)",
          roleEnabled: reviewerState.enabled,
          readyExecutorIds: reviewerState.readyExecutorIds,
          usedPlatformRole: !externalBrain,
          executorId: review.reviewerExecutor,
          ...(externalBrain ? { bypassReason, failedRunId } : { runId: review.reviewId }),
        });
        const visualReviewerAdvisory =
          readyReviewers.length > 0 && !selfReviewReason
            ? `An independent multimodal visualReviewer executor (${readyReviewers.join(", ")}) is enabled and ready on this host. Prefer qc_and_report(action="visual_review") for heterogeneous review, or pass selfReviewReason when submitting an external_brain self-review.`
            : undefined;
        let reviewToSave = review;
        if (review.aestheticScorecard) {
          const lowAxes = Object.entries(review.aestheticScorecard)
            .filter(([, score]) => score < 6)
            .map(([axis, score]) => `${axis}=${score}`);
          if (lowAxes.length > 0) {
            reviewToSave = VisualReviewReportSchema.parse({
              ...review,
              verdict: review.verdict === "approve" ? "revise" : review.verdict,
              issues: [
                ...review.issues,
                {
                  shotId: derivedAffectedShotIds[0] ?? "project",
                  severity: "blocking" as const,
                  category: "other" as const,
                  message: `Aesthetic scorecard below floor (<6/10): ${lowAxes.join(", ")}.`,
                  suggestedFix: "Rework flagged shots and re-verify all 3 review sheets.",
                },
              ],
            });
          }
        }
        const saved = workspace.saveVisualReview(projectId, reviewToSave);
        workspace.recordRoleProvenance?.(projectId, gateRes.provenance);
        return {
          data: {
            ...saved,
            roleProvenance: gateRes.provenance,
            ...(gateRes.advisory ? { roleDispatchAdvisory: gateRes.advisory } : {}),
            ...(visualReviewerAdvisory
              ? { visualReviewerAdvisory, readyVisualReviewers: readyReviewers }
              : {}),
          },
        };
      }
      if (action === "build_report") {
        const report = reportBuilder.buildReport(projectId);
        if (args.cleanupBuild === true) {
          return {
            data: {
              ...report,
              buildCleanup: cleanupProjectBuild({ workspace, repoRoot, renderer }, projectId),
            },
          };
        }
        return { data: report };
      }
      if (action === "show_report") {
        return { data: reportBuilder.showReport(projectId) };
      }
      if (action === "visual_review") {
        if (args.async === true && args.dryRun !== true) {
          const queued = ctx.jobManager.createJob({
            projectId,
            domain: "media",
            role: "visual_reviewer",
            executorId: typeof args.executorId === "string" ? args.executorId : "auto",
          });
          const job = ctx.jobManager.startJob(queued, async (signal) => {
            const { data } = await handleQcAndReport({ ...args, async: false }, signal);
            return { outputMeta: { result: data } };
          });
          return { data: { async: true, job } };
        }
        const project = workspace.loadProject(projectId);
        const dir = workspace.getProjectPaths(projectId).projectDir;
        const visualBibleLock = project.visualBibleLock ?? project.storyboard.visualBibleLock;
        const defaultImages: Array<{ path: string; kind: "contact_sheet" | "keyframe" }> = [];
        let defaultQcPassed: boolean | undefined;
        try {
          const shown = qcVerifier.showQc(projectId);
          defaultQcPassed = shown.report.state === "passed";
          const sheetPath = path.join(dir, shown.report.contactSheetRelativePath);
          if (fs.existsSync(sheetPath)) {
            defaultImages.push({ path: sheetPath, kind: "contact_sheet" });
          }
          const triple = shown.report.tripleReviewSheets;
          if (triple) {
            for (const rel of [
              triple.openingStripRelativePath,
              triple.continuitySheetRelativePath,
              triple.dropClimaxStripRelativePath,
            ]) {
              if (!rel) continue;
              const abs = path.join(dir, rel);
              if (fs.existsSync(abs)) {
                defaultImages.push({ path: abs, kind: "contact_sheet" });
              }
            }
          }
        } catch {
          // Allow caller-supplied evidence images before full QC exists.
        }
        if (typeof args.jobId === "string" && args.jobId.trim()) {
          const diffLedgerPath = path.join(dir, "diffusion", "jobs.json");
          if (fs.statSync(diffLedgerPath, { throwIfNoEntry: false })?.isFile()) {
            const job = new DiffusionJobLedger(path.join(dir, "diffusion")).get(args.jobId.trim());
            if (job?.verifySummary?.stripPath && fs.existsSync(job.verifySummary.stripPath)) {
              defaultImages.push({ path: job.verifySummary.stripPath, kind: "contact_sheet" });
            }
          }
        }
        if (Array.isArray(args.evidencePaths)) {
          for (const rawPath of args.evidencePaths) {
            if (typeof rawPath !== "string" || !rawPath.trim()) continue;
            const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(dir, rawPath);
            if (fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
              const lower = path.basename(resolved).toLowerCase();
              defaultImages.push({
                path: resolved,
                kind:
                  lower.includes("strip") || lower.includes("sheet") ? "contact_sheet" : "keyframe",
              });
            }
          }
        }
        const styleFidelityChecks: string[] = Array.isArray(args.styleFidelityChecks)
          ? args.styleFidelityChecks.filter((s): s is string => typeof s === "string")
          : [];
        if (styleFidelityChecks.length === 0) {
          try {
            const specFile = resolveContainedPath(dir, "prompts/compiled-spec.json");
            if (fs.statSync(specFile, { throwIfNoEntry: false })?.isFile()) {
              const parsedSpec = JSON.parse(fs.readFileSync(specFile, "utf8")) as {
                executionTokens?: {
                  forVisualReviewer?:
                    | string[]
                    | {
                        styleFidelityChecks?: string[];
                        mustRejectArtifacts?: string[];
                      };
                };
              };
              const revTokens = parsedSpec.executionTokens?.forVisualReviewer;
              if (Array.isArray(revTokens)) {
                styleFidelityChecks.push(
                  ...revTokens.filter(
                    (entry): entry is string =>
                      typeof entry === "string" && entry.trim().length > 0,
                  ),
                );
              } else if (revTokens) {
                if (revTokens.styleFidelityChecks?.length) {
                  styleFidelityChecks.push(...revTokens.styleFidelityChecks);
                }
                if (revTokens.mustRejectArtifacts?.length) {
                  styleFidelityChecks.push(
                    ...revTokens.mustRejectArtifacts.map((a) => `Reject artifact: ${a}`),
                  );
                }
              }
            }
          } catch {
            // Optional compiled-spec.json enrichment for visual reviewer.
          }
        }
        const suppliedEvidence = (args.evidence as Record<string, unknown> | undefined) ?? {};
        const referenceImagePaths = new Set<string>();
        if (suppliedEvidence.referenceImagePaths === undefined && visualBibleLock) {
          const refIds = [
            visualBibleLock.identityTruthRefId,
            visualBibleLock.styleReferenceRefId,
            ...(visualBibleLock.entityTruths?.map(({ refId }) => refId) ?? []),
          ];
          for (const refId of new Set(refIds)) {
            if (!refId) continue;
            const ref = project.references.find(
              ({ id, mediaKind }) => id === refId && mediaKind === "image",
            );
            if (!ref) continue;
            const refPath = resolveContainedPath(dir, ref.relativePath);
            if (fs.statSync(refPath, { throwIfNoEntry: false })?.isFile()) {
              referenceImagePaths.add(refPath);
              if (referenceImagePaths.size === 6) break;
            }
          }
        }
        const evidence = PlatformVisualEvidenceBundleSchema.parse({
          domain: "media",
          projectId,
          evidenceImages: defaultImages,
          qcPassed: typeof args.qcPassed === "boolean" ? args.qcPassed : defaultQcPassed,
          styleFidelityChecks,
          ...suppliedEvidence,
          ...(referenceImagePaths.size ? { referenceImagePaths: [...referenceImagePaths] } : {}),
        });
        const storyReviewBrief = {
          projectId,
          title: project.storyboard.title,
          category: project.storyboard.category,
          productionTrack: project.storyboard.productionTrack,
          fps: project.storyboard.fps,
          width: project.storyboard.width,
          height: project.storyboard.height,
          visualBibleLock,
          styleBible: project.storyboard.styleBible,
          openingPlan: project.storyboard.openingPlan,
          ...(project.storyboard.storyBlueprint
            ? { storyBlueprint: project.storyboard.storyBlueprint }
            : {}),
          ...(project.storyboard.worldEngineSpec
            ? { worldEngineSpec: project.storyboard.worldEngineSpec }
            : {}),
          ...(project.storyboard.motionDesignBible
            ? { motionDesignBible: project.storyboard.motionDesignBible }
            : {}),
          ...(project.storyboard.pacingBlueprint
            ? { pacingBlueprint: project.storyboard.pacingBlueprint }
            : {}),
          shots: project.storyboard.shots.map((shot) => ({
            id: shot.id,
            title: shot.title,
            kind: shot.kind,
            durationInFrames: shot.durationInFrames,
            durationSec: Number(
              (shot.durationInFrames / Math.max(1, project.storyboard.fps)).toFixed(2),
            ),
            visualDriver: shot.visualDriver,
            transition: shot.transition,
            entityIds: shot.entityIds,
            shotScale: shot.shotScale,
            cameraAngle: shot.cameraAngle,
            cameraMove: shot.cameraMove,
            shotRole: shot.shotRole,
            framingDevice: shot.framingDevice,
            matchCutAxis: shot.matchCutAxis,
            sceneGroup: shot.sceneGroup,
            continuityProps: shot.continuityProps,
            internalPhases: shot.internalPhases,
            diffusionStaging: shot.diffusionStaging,
            ...(shot.rhythmIntent ? { rhythmIntent: shot.rhythmIntent } : {}),
            ...(shot.narrativeSpec ? { narrativeSpec: shot.narrativeSpec } : {}),
            ...(shot.sceneDetail ? { sceneDetail: shot.sceneDetail } : {}),
            ...(shot.subtitle ? { subtitle: shot.subtitle } : {}),
            ...(shot.narrationText ? { narrationText: shot.narrationText } : {}),
            ...(shot.notes ? { notes: shot.notes } : {}),
          })),
        };
        const reviewResult = await defaultVisualReviewerRolePort.review({
          repoRoot,
          dataRoot,
          evidence,
          contextFiles: {
            "story-review-brief.json": {
              kind: "inline",
              content: `${JSON.stringify(storyReviewBrief, null, 2)}\n`,
            },
          },
          brief:
            typeof args.brief === "string"
              ? args.brief
              : `Audit video deliverables for project '${project.name}' (${project.storyboard.title}). Inspect context/story-review-brief.json alongside all attached contact & triple review sheets, verify narrative arc and shared-world continuity, and score all 7 axes of aestheticScorecard (including narrativeArc).`,
          executorId: typeof args.executorId === "string" ? args.executorId : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          effort: typeof args.effort === "string" ? args.effort : undefined,
          styleSkills: Array.isArray(args.styleSkills)
            ? args.styleSkills.filter((s): s is string => typeof s === "string")
            : undefined,
          dryRun: args.dryRun === true,
        });
        signal?.throwIfAborted();
        const report = reviewResult.mode === "executed" ? reviewResult.report : undefined;
        const roleProvenance = report
          ? defaultBrainGatePort.evaluateRoleDispatchGate({
              role: "visual_reviewer",
              roleInstance: reviewResult.roleInstance,
              action: "qc_and_report(visual_review)",
              roleEnabled: true,
              readyExecutorIds: reviewResult.selectedExecutorId
                ? [reviewResult.selectedExecutorId]
                : [],
              usedPlatformRole: true,
              executorId: reviewResult.selectedExecutorId,
              model: reviewResult.effectiveModel,
              runId: report.reviewId,
            }).provenance
          : undefined;
        let savedVisualReview: ReturnType<typeof workspace.saveVisualReview> | undefined;
        if (args.autoSubmit !== false && report?.multimodalVerified) {
          const rpt = report;
          const mappedCategory = (cat: string) =>
            cat === "layout" ||
            cat === "legibility" ||
            cat === "timing" ||
            cat === "brand" ||
            cat === "content"
              ? cat
              : "other";
          const existingMaxRound = workspace
            .listVisualReviews(projectId)
            .reduce((max, item) => Math.max(max, item.round), 0);
          const mediaReview = VisualReviewReportSchema.parse({
            reviewId: rpt.reviewId,
            projectId,
            round: Math.max(rpt.round, existingMaxRound + 1),
            reviewerExecutor: rpt.reviewerExecutor,
            contentHash: workspace.computeLiveContentHash(projectId),
            verdict: rpt.verdict,
            ...(rpt.aestheticScorecard ? { aestheticScorecard: rpt.aestheticScorecard } : {}),
            summary: rpt.summary.slice(0, 2000),
            issues: rpt.issues.map((iss) => ({
              shotId: iss.targetId || "project",
              severity: iss.severity,
              category: mappedCategory(iss.category),
              message: iss.message.slice(0, 2000),
              suggestedFix: iss.suggestedFix.slice(0, 2000),
            })),
            affectedShotIds: rpt.affectedTargetIds,
            createdAt: rpt.createdAt,
          });
          savedVisualReview = workspace.saveVisualReview(projectId, mediaReview);
        }
        if (roleProvenance) {
          workspace.recordRoleProvenance?.(projectId, roleProvenance);
        }
        return {
          data: {
            ...reviewResult,
            ...(savedVisualReview ? { savedVisualReview } : {}),
            ...(roleProvenance ? { roleProvenance } : {}),
          },
        };
      }
      throw new Error(`Unknown qc_and_report action '${action}'`);
    },
  };
}
