import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  HandoffCheckReceiptSchema,
  ImageHandoffMetadataSchema,
} from "../../../../../platform/contracts/handoff.js";
import {
  EntityIdSchema,
  PlatformImageScorecardSchema,
  PlatformVisualEvidenceBundleSchema,
} from "../../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../../platform/core/handoff.js";
import { platformShortId, sha256FileStream } from "../../../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../../../platform/core/paths.js";
import {
  isPathInsideDir,
  resolveUserProjectDir,
} from "../../../../../platform/core/projectRoots.js";
import { extractPlatformImageVisualTokens } from "../../../../../platform/media-utils/imageMetrics.js";
import {
  defaultBrainGatePort,
  defaultVisualReviewerRolePort,
} from "../../../../../platform/roles/index.js";
import {
  compareImages,
  composeContactSheet,
  compositeOverlayImage,
  cropOrResizeImage,
  extractParallaxLayers,
  fitAspectImage,
  ImageCompositeOptionsSchema,
  ImageContactSheetOptionsSchema,
  ImageCropResizeOptionsSchema,
  ImageFitAspectOptionsSchema,
  ImageParallaxOptionsSchema,
  ImageRemoveBackgroundOptionsSchema,
  ImageTrimBorderOptionsSchema,
  ImageUpscaleOptionsSchema,
  removeBackgroundImage,
  trimBorderImage,
  upscaleImage,
} from "../../imageEdit.js";
import { runImageMachineQc } from "../../imageQc.js";
import { ImageApprovalStatusSchema, recordImageRoleProvenance } from "../../imageWorkspace.js";
import { nonempty, reviewVerdict, roleDispatchArgs, schemas } from "../schemas.js";
import { type ImageHandler, type ImageHandlerContext, reviewHasBlockingIssues } from "./context.js";

export function createQcEditAndHandoffHandlers(
  ctx: ImageHandlerContext,
): Pick<Record<keyof typeof schemas, ImageHandler>, "image_qc_and_handoff" | "image_edit"> {
  const image_qc_and_handoff: ImageHandler = async (raw) => {
    const args = schemas.image_qc_and_handoff.parse(raw);
    if (args.action === "inspect_tokens") {
      if (args.projectId) ctx.loadProject(args);
      const sourcePath = ctx.imageSource(args.projectId, args.assetId, args.imagePath);
      return { data: extractPlatformImageVisualTokens(sourcePath) };
    }
    const project = ctx.loadProject(args);
    const { projectId, projectDir } = project;
    switch (args.action) {
      case "verify_qc": {
        const report = runImageMachineQc(ctx.workspace, projectId, {
          assetIds: args.assetIds ?? (args.assetId ? [args.assetId] : undefined),
          expectedAspectRatio: args.expectedAspectRatio,
          aspectToleranceRatio: args.aspectToleranceRatio,
          minWidth: args.minWidth,
          minHeight: args.minHeight,
          checkBlackBorders: args.checkBlackBorders,
          requireAlpha: args.requireAlpha,
          checkSeries: args.checkSeries,
          persist: args.persist,
        });
        return { data: report };
      }
      case "submit_review": {
        let verdict = reviewVerdict.parse(args.verdict);
        const imageScorecard = PlatformImageScorecardSchema.safeParse(
          args.imageScorecard ?? args.scores,
        ).data;
        const blockingIssues = [...(args.blockingIssues ?? [])];
        if (verdict === "approve") {
          const failingAxes = Object.entries(imageScorecard ?? {})
            .filter(([, score]) => score < 6)
            .map(([axis]) => axis);
          if (!imageScorecard) {
            verdict = "revise";
            blockingIssues.push(
              `Approval requires all five image scorecard axes (0–10): ${Object.keys(PlatformImageScorecardSchema.shape).join(", ")}.`,
            );
          } else if (failingAxes.length > 0) {
            verdict = "revise";
            blockingIssues.push(`Image scorecard axes below 6/10: ${failingAxes.join(", ")}.`);
          } else if (blockingIssues.length > 0) {
            verdict = "revise";
          }
        }
        const record = {
          reviewId: platformShortId("review"),
          reviewer: args.reviewer ?? "external_brain",
          verdict,
          ...(args.summary ? { summary: args.summary } : {}),
          ...(args.scores ? { scores: args.scores } : {}),
          ...(imageScorecard || args.imageScorecard
            ? { imageScorecard: imageScorecard ?? args.imageScorecard }
            : {}),
          blockingIssues,
          warnings: args.warnings ?? [],
          assetIds: args.assetIds ?? (args.assetId ? [args.assetId] : []),
          ...(args.notes ? { notes: args.notes } : {}),
          submittedAt: new Date().toISOString(),
        };
        const updated = ctx.workspace.saveReview(projectId, record);
        const reviewerState = ctx.resolveReadyImageRoleExecutors("visual_reviewer");
        const reviewGate = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId,
          role: "visual_reviewer",
          roleInstance: "image_critic",
          action: "image_qc_and_handoff(submit_review)",
          roleEnabled: reviewerState.enabled,
          readyExecutorIds: reviewerState.readyExecutorIds,
          usedPlatformRole: false,
          bypassReason: args.bypassReason,
          failedRunId: args.failedRunId,
          verifyFailedRunId: ctx.makeImageFailedRunVerifier(projectId, projectDir),
        });
        recordImageRoleProvenance(projectDir, reviewGate.provenance);
        return {
          data: {
            projectId,
            review: record,
            totalReviews: updated.reviews.length,
            roleProvenance: reviewGate.provenance,
            ...(reviewGate.advisory ? { roleDispatchAdvisory: reviewGate.advisory } : {}),
          },
        };
      }
      case "approve_asset": {
        const assetId = EntityIdSchema.parse(args.assetId);
        const status = ImageApprovalStatusSchema.parse(
          args.approvalStatus ??
            (args.verdict === "approve" ? "approved" : args.verdict) ??
            "approved",
        );
        const result = ctx.workspace.approveAsset(projectId, assetId, status, args.notes);
        return {
          data: {
            projectId,
            asset: result.asset,
            ...(result.project.series ? { series: result.project.series } : {}),
          },
        };
      }
      case "visual_review": {
        if (args.async === true && !args.dryRun) {
          return ctx.enqueueAsyncImageRoleJob(
            "image_critic",
            projectId,
            args.executorId,
            async () => (await image_qc_and_handoff({ ...raw, async: false })).data,
          );
        }
        const evidenceImages =
          args.assetIds?.map((assetId) => ({
            path: ctx.workspace.resolveAssetPath(projectId, assetId),
            label: assetId,
            kind: "still",
          })) ??
          (args.assetId || args.imagePath
            ? [
                {
                  path: ctx.imageSource(projectId, args.assetId, args.imagePath),
                  kind: "still",
                },
              ]
            : undefined);
        const latestQc = project.qcReports?.at(-1);
        const baseEvidence = args.evidence ?? {};
        const evidence = PlatformVisualEvidenceBundleSchema.parse({
          ...baseEvidence,
          ...(baseEvidence.qcPassed === undefined && latestQc ? { qcPassed: latestQc.passed } : {}),
          ...(evidenceImages && { evidenceImages }),
          domain: "image",
          projectId,
        });
        const imageReviewBrief = {
          projectId,
          title: project.title,
          width: project.width,
          height: project.height,
          ...(project.visualBible ? { visualBible: project.visualBible } : {}),
          ...(project.series ? { series: project.series } : {}),
          ...(latestQc ? { latestQc } : {}),
        };
        const result = await defaultVisualReviewerRolePort.review({
          ...roleDispatchArgs.parse(args),
          repoRoot: ctx.repoRoot,
          dataRoot: projectDir,
          evidence,
          contextFiles: {
            "image-review-brief.json": {
              kind: "inline",
              content: `${JSON.stringify(imageReviewBrief, null, 2)}\n`,
            },
          },
          skillSearchRoots: ctx.skillSearchRoots,
          brief: args.brief,
          requireQcPass: args.requireQcPass,
        });
        if (result.mode === "needs_input") return { data: result };
        if (result.report && !args.dryRun) ctx.workspace.saveReview(projectId, result.report);
        if (!args.dryRun) {
          const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId,
            role: "visual_reviewer",
            roleInstance: "image_critic",
            action: "image_qc_and_handoff(visual_review)",
            roleEnabled: true,
            readyExecutorIds: [],
            usedPlatformRole: true,
            outcome: result.report ? "succeeded" : "failed",
            executorId: result.selectedExecutorId,
            model: result.effectiveModel,
            runId: result.report?.reviewId,
          });
          recordImageRoleProvenance(projectDir, gateRes.provenance);
        }
        return { data: result };
      }
      case "export_handoff": {
        // Auto-resolve registered projectDir when omitted; still verify repo containment.
        const resolvedProjectDir = args.projectDir
          ? resolveUserProjectDir(args.projectDir, { repoRoot: ctx.repoRoot })
          : resolveUserProjectDir(projectDir, { repoRoot: ctx.repoRoot });
        const outputDir = args.outputDir
          ? resolveUserProjectDir(args.outputDir, { repoRoot: ctx.repoRoot, label: "outputDir" })
          : resolveContainedPlatformPath(resolvedProjectDir, "handoffs");
        if (!isPathInsideDir(outputDir, resolvedProjectDir))
          throw new Error("outputDir must be inside projectDir");
        const assetIds =
          args.assetIds ??
          (args.assetId ? [args.assetId] : project.assets.map((asset) => asset.assetId));
        if (
          !assetIds.length ||
          assetIds.length > 64 ||
          new Set(assetIds).size !== assetIds.length
        ) {
          throw new Error("Select between 1 and 64 unique image assets to export");
        }
        const metadataOverrides = ImageHandoffMetadataSchema.parse(args.metadata ?? {});
        const selectedAssets = assetIds.map((id) => {
          const asset = project.assets.find((item) => item.assetId === id);
          if (!asset) throw new Error(`Unknown image asset: ${id}`);
          const approvalStatus = asset.approvalStatus ?? "draft";
          if (!args.allowUnapproved && approvalStatus !== "approved") {
            throw new Error(
              `Cannot export ${approvalStatus} image asset '${id}'. Pass allowUnapproved: true to override.`,
            );
          }
          return asset;
        });
        if (!args.allowUnapproved) {
          const { report } = ctx.workspace.buildProjectReport(projectId);
          if (
            report.deliveryGateStatus !== "delivery_approved" &&
            report.deliveryGateStatus !== "approved_with_role_bypass_warning"
          ) {
            throw new Error(
              `Cannot export handoff with delivery gate status '${report.deliveryGateStatus}'. Pass allowUnapproved: true to override.`,
            );
          }
        }
        const assets = selectedAssets.map((asset) => {
          const id = asset.assetId;
          const sourcePath = ctx.workspace.resolveAssetPath(projectId, id);
          const current = sha256FileStream(sourcePath);
          if (current.sha256 !== asset.sha256 || current.size !== asset.size) {
            throw new Error(`Image asset changed since import: ${id}`);
          }
          const metadata = ImageHandoffMetadataSchema.parse({
            ...ImageHandoffMetadataSchema.strip().parse(asset),
            ...metadataOverrides,
          });
          return { id, sourcePath, kind: "image" as const, metadata };
        });
        const latestQc = project.qcReports?.at(-1);
        const autoChecks = [...(args.checks ?? [])];
        const latestReview = project.reviews.at(-1);
        if (!args.checks && latestQc) {
          autoChecks.push(
            HandoffCheckReceiptSchema.parse({
              checkerId: "image.verify_qc",
              verdict: latestQc.passed ? "passed" : "failed",
              summary: latestQc.passed
                ? `Machine QC passed (${latestQc.assetChecks.length} asset(s))`
                : `Machine QC failed: ${latestQc.blockingIssues.join("; ").slice(0, 300)}`,
              checkedAt: latestQc.checkedAt,
            }),
          );
        }
        if (!args.checks && latestReview) {
          const scorecard = PlatformImageScorecardSchema.safeParse(
            latestReview.imageScorecard ?? latestReview.scores,
          ).data;
          const minAxisScore = scorecard && Math.min(...Object.values(scorecard));
          const passed =
            latestReview.verdict === "approve" &&
            !reviewHasBlockingIssues(latestReview) &&
            minAxisScore !== undefined &&
            minAxisScore >= 6;
          const checkedAt = latestReview.submittedAt ?? latestReview.createdAt;
          autoChecks.push(
            HandoffCheckReceiptSchema.parse({
              checkerId: "image.visual_review",
              verdict: passed ? "passed" : "failed",
              summary:
                typeof latestReview.summary === "string" && latestReview.summary.trim()
                  ? latestReview.summary.slice(0, 600)
                  : `Visual review ${passed ? "passed" : "did not meet approval criteria"}.`,
              checkedAt: typeof checkedAt === "string" ? checkedAt : undefined,
              metrics: { ...(scorecard ? { imageScorecard: scorecard, minAxisScore } : {}) },
            }),
          );
        }
        const bundleId = args.bundleId ?? platformShortId("handoff");
        fs.mkdirSync(outputDir, { recursive: true });
        // Reserve the directory so a concurrent export cannot overwrite an existing bundle.
        fs.mkdirSync(resolveContainedPlatformPath(outputDir, bundleId));
        const result = exportHandoffBundle({
          outputDir,
          bundleId,
          title: args.title,
          notes: args.notes,
          checks: autoChecks,
          producer: { domain: "image", projectId },
          assets,
        });
        importHandoffBundle(result.manifestPath, { expectedKinds: ["image"] });
        return { data: result };
      }
      case "import_handoff": {
        const bundle = importHandoffBundle(nonempty.parse(args.bundlePath), {
          expectedKinds: ["image"],
          requirePassedChecks: args.requirePassedChecks,
        });
        const sources = bundle.assets.map(({ entry, absolutePath }) => {
          if (!/\.(png|jpe?g|webp|gif|bmp|tiff?|avif)$/i.test(absolutePath) || entry.bytes === 0) {
            throw new Error(`Unsupported handoff image: ${entry.filename}`);
          }
          const parsedMeta =
            bundle.manifest.producer.domain === "image"
              ? ImageHandoffMetadataSchema.parse(entry.metadata)
              : (() => {
                  const safe = ImageHandoffMetadataSchema.strip()
                    .partial()
                    .safeParse(entry.metadata);
                  return safe.success ? safe.data : {};
                })();
          return {
            entry,
            absolutePath,
            metadata: parsedMeta,
          };
        });
        const assets = sources.map(({ entry, absolutePath, metadata }) => {
          const assetId =
            "asset-" +
            createHash("sha256")
              .update(
                JSON.stringify([
                  bundle.manifest.producer,
                  bundle.manifest.bundleId,
                  entry.id,
                  entry.sha256,
                ]),
              )
              .digest("hex")
              .slice(0, 32);
          const imported = ctx.workspace
            .loadProject(projectId)
            .assets.find((asset) => asset.assetId === assetId);
          if (imported) {
            const existing = sha256FileStream(ctx.workspace.resolveAssetPath(projectId, assetId));
            if (existing.sha256 !== entry.sha256 || existing.size !== entry.bytes) {
              throw new Error(`Previously imported image changed: ${assetId}`);
            }
            return imported;
          }
          return ctx.workspace.importImageAsset(projectId, {
            ...metadata,
            assetId,
            sourcePath: absolutePath,
          });
        });
        return { data: { manifest: bundle.manifest, assets } };
      }
    }
  };

  return {
    image_qc_and_handoff,
    image_edit: async (raw, signal) => {
      const args = schemas.image_edit.parse(raw);
      const { projectId } = ctx.loadProject(args);
      switch (args.action) {
        case "crop": {
          const asset = await cropOrResizeImage(
            ctx.workspace,
            projectId,
            ImageCropResizeOptionsSchema.parse(args),
            signal,
          );
          return ctx.assetOutcome(projectId, args.returnImage, asset);
        }
        case "upscale": {
          const asset = await upscaleImage(
            ctx.workspace,
            projectId,
            ImageUpscaleOptionsSchema.parse(args),
            signal,
          );
          return ctx.assetOutcome(projectId, args.returnImage, asset);
        }
        case "fit_aspect": {
          const asset = await fitAspectImage(
            ctx.workspace,
            projectId,
            ImageFitAspectOptionsSchema.parse(args),
            signal,
          );
          return ctx.assetOutcome(projectId, args.returnImage, asset);
        }
        case "trim_border": {
          const result = await trimBorderImage(
            ctx.workspace,
            projectId,
            ImageTrimBorderOptionsSchema.parse(args),
            signal,
          );
          return ctx.assetOutcome(projectId, args.returnImage, result.asset, {
            trimmed: result.trimmed,
            detectedCrop: result.detectedCrop,
          });
        }
        case "remove_background": {
          const asset = await removeBackgroundImage(
            ctx.workspace,
            projectId,
            ImageRemoveBackgroundOptionsSchema.parse(args),
            signal,
          );
          return ctx.assetOutcome(projectId, args.returnImage, asset);
        }
        case "composite": {
          const asset = await compositeOverlayImage(
            ctx.workspace,
            projectId,
            ImageCompositeOptionsSchema.parse(args),
            signal,
          );
          return ctx.assetOutcome(projectId, args.returnImage, asset);
        }
        case "extract_parallax_layers": {
          const layers = await extractParallaxLayers(
            ctx.workspace,
            projectId,
            ImageParallaxOptionsSchema.parse(args),
            signal,
          );
          return ctx.withImages(
            layers,
            args.returnImage,
            args.returnImage === false
              ? []
              : Object.values(layers).map((asset) =>
                  ctx.workspace.resolveAssetPath(projectId, asset.assetId),
                ),
          );
        }
        case "contact_sheet": {
          const sheet = await composeContactSheet(
            ctx.workspace,
            projectId,
            ImageContactSheetOptionsSchema.parse(args),
            signal,
          );
          return ctx.withImages(sheet, args.returnImage, [sheet.outputPath]);
        }
        case "compare":
          return {
            data: compareImages(ctx.workspace, projectId, {
              assetIdA: EntityIdSchema.parse(args.assetIdA),
              assetIdB: EntityIdSchema.parse(args.assetIdB),
            }),
          };
      }
    },
  };
}
