import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CreationProjectSchema,
  PlanTaskRecordSchema,
} from "../../../../../../platform/contracts/index.js";
import { platformShortId, sha256FileStream } from "../../../../../../platform/core/hash.js";
import { resolveDomainOutputRoot } from "../../../../../../platform/core/projectRoots.js";
import { verifyClipFile } from "../../../shared/clipVerify.js";
import { ShotSchema } from "../../../shared/contracts/index.js";
import { VideoDomainWorkspaceHandler } from "../../../video-code/videoWorkspace.js";
import { readCompiledShotPromptInfo } from "../../../video-diffusion/diffusionService.js";
import { DiffusionJobLedger } from "../../../video-diffusion/jobLedger.js";
import type { MediaToolOutcome } from "../context.js";
import type { MediaProduceHandlerContext } from "./shared.js";

export const BIND_CLIP_NESTED_PROP_KEYS = [
  "trimStartSec",
  "trimEndSec",
  "playbackRate",
  "muted",
  "volume",
  "subclips",
] as const;

export function assertNoMisplacedBindClipProps(args: Record<string, unknown>): void {
  const misplaced = BIND_CLIP_NESTED_PROP_KEYS.filter(
    (key) => Object.hasOwn(args, key) && args[key] !== undefined,
  );
  if (misplaced.length > 0) {
    throw new Error(
      misplaced
        .map(
          (key) =>
            `bind_clip received top-level '${key}' which would be ignored. Pass it inside 'props' (e.g. props: { ${key}: ... }).`,
        )
        .join(" "),
    );
  }
}

export function createProduceClipGateAndBindHandlers(
  ctx: Pick<MediaProduceHandlerContext, "repoRoot" | "dataRoot" | "workspace" | "videoAdapter">,
): Record<string, (projectId: string, args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { repoRoot, dataRoot, workspace, videoAdapter } = ctx;
  return {
    verify_clip: async (projectId, args) => {
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const outDir = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(verify_clip)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: registeredDir,
        subDir: "diffusion",
      }).rootDir;
      const ledger = new DiffusionJobLedger(outDir);
      const requestedJobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      const targetJob = requestedJobId ? ledger.get(requestedJobId) : undefined;
      if (requestedJobId && !targetJob) {
        throw new Error(`verify_clip could not find diffusion job '${requestedJobId}' in ledger.`);
      }
      const clipPath =
        typeof args.clipPath === "string" && args.clipPath.trim()
          ? path.resolve(args.clipPath.trim())
          : targetJob?.outputPath;
      if (!clipPath) {
        throw new Error("verify_clip requires 'clipPath' or a 'jobId' with an outputPath.");
      }
      if (!fs.statSync(clipPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`verify_clip clip file not found: '${clipPath}'.`);
      }
      const clipSha256 = sha256FileStream(clipPath).sha256;
      if (targetJob) {
        if (targetJob.outputSha256 && clipSha256 !== targetJob.outputSha256) {
          throw new Error(
            `verify_clip rejected '${clipPath}': SHA-256 does not match job '${targetJob.jobId}' outputSha256.`,
          );
        }
        if (
          !targetJob.outputSha256 &&
          targetJob.outputPath &&
          (process.platform === "win32" || process.platform === "darwin"
            ? path.resolve(clipPath).toLowerCase() !==
              path.resolve(targetJob.outputPath).toLowerCase()
            : path.resolve(clipPath) !== path.resolve(targetJob.outputPath))
        ) {
          throw new Error(
            `verify_clip rejected '${clipPath}': path does not match job '${targetJob.jobId}' outputPath.`,
          );
        }
      }
      const effectiveShotId =
        typeof args.shotId === "string" && args.shotId.trim()
          ? args.shotId.trim()
          : targetJob?.shotId;
      const loadedProj =
        projectId && workspace.projectExists(projectId)
          ? workspace.loadProject(projectId)
          : undefined;
      const shotObj = effectiveShotId
        ? loadedProj?.storyboard.shots.find((s) => s.id === effectiveShotId)
        : undefined;
      const compiledInfo =
        registeredDir && effectiveShotId
          ? readCompiledShotPromptInfo(registeredDir, effectiveShotId)?.info
          : undefined;
      const resolveOptionalRef = (
        explicit: unknown,
        role: "first_frame" | "last_frame",
      ): string | undefined => {
        const isFirst = role === "first_frame";
        const jobRef = isFirst ? targetJob?.firstFrameRefPath : targetJob?.lastFrameRefPath;
        const compiledRef = compiledInfo?.referenceBindings?.[role];
        const shotRefId = isFirst ? shotObj?.referenceId : shotObj?.endReferenceId;
        const shotRef = loadedProj?.references.find((entry) => entry.id === shotRefId);
        const candidates = [
          typeof explicit === "string" && explicit.trim()
            ? path.resolve(explicit.trim())
            : undefined,
          jobRef ? path.resolve(registeredDir ?? path.dirname(outDir), jobRef) : undefined,
          compiledRef && registeredDir ? path.resolve(registeredDir, compiledRef) : undefined,
          shotRef && registeredDir ? path.resolve(registeredDir, shotRef.relativePath) : undefined,
        ];
        return candidates.find(
          (candidate) => candidate && fs.statSync(candidate, { throwIfNoEntry: false })?.isFile(),
        );
      };
      const expectedDurationSec =
        typeof args.expectedDurationSec === "number"
          ? args.expectedDurationSec
          : (targetJob?.durationSec ??
            (shotObj && loadedProj
              ? shotObj.durationInFrames / loadedProj.storyboard.fps
              : undefined));
      const expectedFps = typeof args.expectedFps === "number" ? args.expectedFps : undefined;
      const firstFrameRefPath = resolveOptionalRef(args.firstFrameRefPath, "first_frame");
      const lastFrameRefPath = resolveOptionalRef(args.lastFrameRefPath, "last_frame");
      const report = await verifyClipFile({
        clipPath,
        expectedDurationSec,
        expectedWidth: typeof args.expectedWidth === "number" ? args.expectedWidth : undefined,
        expectedHeight: typeof args.expectedHeight === "number" ? args.expectedHeight : undefined,
        expectedFps,
        requireAudio: args.requireAudio === true,
        requireSingleTake:
          typeof args.requireSingleTake === "boolean" ? args.requireSingleTake : undefined,
        strictFirstFrameAnchor:
          typeof args.strictFirstFrameAnchor === "boolean"
            ? args.strictFirstFrameAnchor
            : targetJob?.stage === "final" || args.stage === "final",
        cameraMove:
          typeof args.cameraMove === "string" && args.cameraMove.trim()
            ? args.cameraMove.trim()
            : (shotObj?.cameraDirection?.cameraMove ?? shotObj?.cameraMove),
        motionAwareAnchorCheck:
          typeof args.motionAwareAnchorCheck === "boolean"
            ? args.motionAwareAnchorCheck
            : undefined,
        firstFrameRefPath,
        lastFrameRefPath,
        outputDir: path.join(outDir, "verify-strips"),
        skipStrip: args.skipStrip === true,
      });
      if (targetJob?.stage === "final" && targetJob.refHashes?.first_frame && !firstFrameRefPath) {
        const message = `The first-frame anchor file for final diffusion job '${targetJob.jobId}' could not be resolved, so first-frame anchorAlignment could not be verified. Pass firstFrameRefPath to verify the anchor.`;
        if (args.strictFirstFrameAnchor === false) {
          report.warnings.push(message);
        } else {
          report.blockingIssues.push(message);
          report.passed = false;
        }
      }
      let resolutionDowngraded = false;
      if (targetJob?.resolution && typeof args.expectedHeight !== "number") {
        const resHeightMap: Record<string, number> = {
          "480p": 480,
          "720p": 720,
          "1080p": 1080,
          "2k": 1440,
          "4k": 2160,
        };
        const reqMinH = resHeightMap[targetJob.resolution.toLowerCase()];
        if (reqMinH && report.probe.height > 0 && report.probe.height < Math.round(reqMinH * 0.9)) {
          resolutionDowngraded = true;
          const message = `Provider returned ${report.probe.width}×${report.probe.height} despite requested resolution '${targetJob.resolution}' (not native ${targetJob.resolution}).`;
          if (
            (targetJob.stage === "final" && args.strictResolution !== false) ||
            args.strictResolution === true
          ) {
            report.blockingIssues.push(message);
            report.passed = false;
          } else {
            report.warnings.push(message);
          }
        }
      }
      if (targetJob) {
        ledger.attachVerifyReport(targetJob.jobId, {
          passed: report.passed,
          blockingIssues: report.blockingIssues,
          warnings: report.warnings,
          jitterAlert: report.temporal.jitterAlert,
          flickerAlert: report.temporal.flickerAlert,
          firstFrameFidelityScore: report.firstFrameFidelityScore,
          anchorAlignmentCount: report.anchorAlignment.length,
          ...(report.stripPath ? { stripPath: report.stripPath } : {}),
          clipSha256,
          checkedAt: report.checkedAt,
        });
      }
      return {
        data: {
          passed: report.passed,
          width: report.probe.width,
          height: report.probe.height,
          durationSec: report.probe.durationSec,
          ...(report.audioMeanDb !== undefined ? { audioMeanDb: report.audioMeanDb } : {}),
          ...(report.audioMaxDb !== undefined ? { audioMaxDb: report.audioMaxDb } : {}),
          ...(report.firstFrameFidelityScore !== undefined
            ? {
                firstFrameFidelityScore: report.firstFrameFidelityScore,
                anchorDropped: report.anchorDropped ?? false,
              }
            : {}),
          warnings: report.warnings,
          blockingIssues: report.blockingIssues,
          report,
          ...(targetJob ? { jobId: targetJob.jobId } : {}),
          ...(resolutionDowngraded ? { resolutionDowngraded: true } : {}),
        },
        ...(args.returnImage !== false && report.stripPath
          ? { inlineImages: [{ path: report.stripPath }] }
          : {}),
      };
    },
    approve_draft: async (projectId, args) => {
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const outDir = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(approve_draft)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: registeredDir,
        subDir: "diffusion",
      }).rootDir;
      const ledger = new DiffusionJobLedger(outDir);
      const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      if (!jobId) throw new Error("approve_draft requires 'jobId'.");
      if (
        args.verdict !== "approved" &&
        args.verdict !== "rejected" &&
        args.verdict !== "pending"
      ) {
        throw new Error(
          "approve_draft requires explicit 'verdict' ('approved', 'rejected', or 'pending').",
        );
      }
      const verdict = args.verdict;
      const notes = typeof args.notes === "string" ? args.notes : undefined;
      const existingJob = ledger.get(jobId);
      let stripSha256 =
        typeof args.stripSha256 === "string" && /^[a-f0-9]{64}$/i.test(args.stripSha256)
          ? args.stripSha256.toLowerCase()
          : undefined;
      if (
        !stripSha256 &&
        existingJob?.verifySummary?.stripPath &&
        fs.statSync(existingJob.verifySummary.stripPath, { throwIfNoEntry: false })?.isFile()
      ) {
        stripSha256 = sha256FileStream(existingJob.verifySummary.stripPath).sha256;
      }
      const visualReviewRef =
        typeof args.visualReviewId === "string" || stripSha256
          ? {
              ...(typeof args.visualReviewId === "string" && args.visualReviewId.trim()
                ? { reviewId: args.visualReviewId.trim() }
                : {}),
              ...(stripSha256 ? { stripSha256 } : {}),
              ...(notes ? { notes } : {}),
              reviewedAt: new Date().toISOString(),
            }
          : undefined;
      const updated = ledger.updateDraftVerdict(jobId, verdict, notes, visualReviewRef);
      return { data: { job: updated } };
    },
    approve_final: async (projectId, args) => {
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const outDir = resolveDomainOutputRoot({
        dataRoot,
        repoRoot,
        toolName: "media_produce(approve_final)",
        projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
        outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
        registeredProjectDir: registeredDir,
        subDir: "diffusion",
      }).rootDir;
      const ledger = new DiffusionJobLedger(outDir);
      const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      if (!jobId) throw new Error("approve_final requires 'jobId'.");
      if (
        args.verdict !== "approved" &&
        args.verdict !== "rejected" &&
        args.verdict !== "pending"
      ) {
        throw new Error(
          "approve_final requires explicit 'verdict' ('approved', 'rejected', or 'pending').",
        );
      }
      const existingJob = ledger.get(jobId);
      const notes = typeof args.notes === "string" ? args.notes : undefined;
      const waiverReason =
        typeof args.waiverReason === "string" ? args.waiverReason.trim() || undefined : undefined;
      let stripSha256 =
        typeof args.stripSha256 === "string" && /^[a-f0-9]{64}$/i.test(args.stripSha256)
          ? args.stripSha256.toLowerCase()
          : undefined;
      if (
        !stripSha256 &&
        existingJob?.verifySummary?.stripPath &&
        fs.statSync(existingJob.verifySummary.stripPath, { throwIfNoEntry: false })?.isFile()
      ) {
        stripSha256 = sha256FileStream(existingJob.verifySummary.stripPath).sha256;
      }
      const visualReviewRef =
        typeof args.visualReviewId === "string" || stripSha256
          ? {
              ...(typeof args.visualReviewId === "string" && args.visualReviewId.trim()
                ? { reviewId: args.visualReviewId.trim() }
                : {}),
              ...(stripSha256 ? { stripSha256 } : {}),
              ...(notes ? { notes } : {}),
              reviewedAt: new Date().toISOString(),
            }
          : undefined;
      const updated = ledger.updateFinalApproval(jobId, {
        verdict: args.verdict,
        notes,
        waiverReason,
        userApproved: args.userApproved === true,
        visualReviewRef,
      });
      return { data: { job: updated } };
    },
    bind_clip: async (projectId, args) => {
      assertNoMisplacedBindClipProps(args);
      const registeredDir =
        projectId && workspace.projectExists(projectId)
          ? workspace.getProjectPaths(projectId).projectDir
          : undefined;
      const explicitJobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
      const explicitClipPath =
        typeof args.clipPath === "string" && args.clipPath.trim()
          ? path.resolve(args.clipPath.trim())
          : undefined;
      const diffDir = registeredDir
        ? path.join(registeredDir, "diffusion")
        : !explicitClipPath && explicitJobId
          ? resolveDomainOutputRoot({
              dataRoot,
              repoRoot,
              toolName: "media_produce(bind_clip)",
              projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
              outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
              subDir: "diffusion",
            }).rootDir
          : undefined;
      const ledger =
        diffDir && fs.statSync(path.join(diffDir, "jobs.json"), { throwIfNoEntry: false })?.isFile()
          ? new DiffusionJobLedger(diffDir)
          : undefined;
      const explicitJob = explicitJobId ? ledger?.get(explicitJobId) : undefined;
      const clipPath =
        explicitClipPath ?? (explicitJob?.outputPath && path.resolve(explicitJob.outputPath));
      if (!clipPath) {
        throw new Error("bind_clip requires 'clipPath' or a 'jobId' with an existing outputPath.");
      }
      if (!fs.statSync(clipPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`bind_clip clip file not found: '${clipPath}'.`);
      }
      const actualClipSha256 = sha256FileStream(clipPath).sha256;
      const shotId = String(args.shotId ?? platformShortId("clip"));
      const allowUnverified = args.allowUnverified === true;
      let diffusionProvenance: Record<string, unknown> | undefined;
      if (diffDir) {
        if (explicitJobId && !ledger) {
          throw new Error(
            `bind_clip could not find diffusion/jobs.json for job '${explicitJobId}'.`,
          );
        }
        if (ledger) {
          const matchedJob = explicitJobId
            ? explicitJob
            : ledger
                .list()
                .find(
                  (j) =>
                    j.outputPath &&
                    path.resolve(j.outputPath).toLowerCase() === clipPath.toLowerCase(),
                );
          if (explicitJobId && !matchedJob) {
            throw new Error(`bind_clip could not find diffusion job '${explicitJobId}' in ledger.`);
          }
          if (matchedJob) {
            if (!allowUnverified) {
              if (matchedJob.status === "cancelled") {
                throw new Error(
                  `Refusing to bind cancelled diffusion job '${matchedJob.jobId}'. Pass allowUnverified=true to override.`,
                );
              }
              if (matchedJob.outputSha256 && actualClipSha256 !== matchedJob.outputSha256) {
                throw new Error(
                  `Refusing to bind '${clipPath}': SHA-256 does not match job '${matchedJob.jobId}' outputSha256.`,
                );
              }
              if (
                matchedJob.verifySummary?.clipSha256 &&
                actualClipSha256 !== matchedJob.verifySummary.clipSha256
              ) {
                throw new Error(
                  `Refusing to bind '${clipPath}': SHA-256 does not match verified clipSha256 for job '${matchedJob.jobId}'.`,
                );
              }
              if (
                explicitJobId &&
                !matchedJob.outputSha256 &&
                !matchedJob.verifySummary?.clipSha256 &&
                (!matchedJob.outputPath ||
                  (process.platform === "win32" || process.platform === "darwin"
                    ? path.resolve(clipPath).toLowerCase() !==
                      path.resolve(matchedJob.outputPath).toLowerCase()
                    : path.resolve(clipPath) !== path.resolve(matchedJob.outputPath)))
              ) {
                throw new Error(
                  `Refusing to bind '${clipPath}': path does not match job '${matchedJob.jobId}' outputPath.`,
                );
              }
              if (matchedJob.stage === "draft" && !matchedJob.verifySummary?.passed) {
                throw new Error(
                  `Refusing to bind unverified draft clip '${matchedJob.jobId}'. Run media_produce(action='verify_clip', jobId='${matchedJob.jobId}') first or pass allowUnverified=true.`,
                );
              }
              if (
                matchedJob.stage === "final" &&
                matchedJob.consistencySummary &&
                !matchedJob.consistencySummary.consistent &&
                matchedJob.finalVerdict !== "approved"
              ) {
                throw new Error(
                  `Refusing to bind inconsistent final diffusion clip '${matchedJob.jobId}' (${matchedJob.consistencySummary.blockingIssues.join("; ")}). Pass allowUnverified=true or approve via approve_final to override.`,
                );
              }
            }
            diffusionProvenance = {
              jobId: matchedJob.jobId,
              providerId: matchedJob.providerId,
              model: matchedJob.model,
              mode: matchedJob.mode,
              stage: matchedJob.stage,
              resolution: matchedJob.resolution,
              seed: matchedJob.seed,
              workRef: matchedJob.workRef,
              sourceDraftJobId: matchedJob.sourceDraftJobId,
              clipSha256: actualClipSha256,
              verifyPassed: matchedJob.verifySummary?.passed,
              consistent: matchedJob.consistencySummary?.consistent,
              ...(matchedJob.finalVerdict ? { finalVerdict: matchedJob.finalVerdict } : {}),
              ...(matchedJob.finalWaiverReason
                ? { finalWaiverReason: matchedJob.finalWaiverReason }
                : {}),
            };
          }
        }
      }
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-media-bind-"));
      const inputsDir = path.join(workDir, "inputs");
      const stagingDir = path.join(workDir, "staging");
      fs.mkdirSync(inputsDir, { recursive: true });
      fs.mkdirSync(stagingDir, { recursive: true });
      try {
        const stagedIn = path.join(inputsDir, path.basename(clipPath));
        fs.copyFileSync(clipPath, stagedIn);
        const now = new Date().toISOString();
        const project = CreationProjectSchema.parse({
          id: projectId,
          name: projectId,
          goal: "Bind clip",
          workspaceKinds: ["video"],
          createdAt: now,
          updatedAt: now,
        });
        const task = PlanTaskRecordSchema.parse({
          id: platformShortId("task"),
          planId: "plan-direct",
          projectId,
          planRevision: 1,
          title: "video.bind_clip",
          objective: "Bind video clip to shot",
          workspaceKind: "video",
          workspaceId: projectId,
          capability: "video.bind_clip",
          parameters: {
            shotId,
            assetId: typeof args.assetId === "string" ? args.assetId : undefined,
            title: typeof args.title === "string" ? args.title : undefined,
            durationInFrames:
              typeof args.durationInFrames === "number" ? args.durationInFrames : undefined,
            ...(typeof args.preserveShotTiming === "boolean"
              ? { preserveShotTiming: args.preserveShotTiming }
              : {}),
            props:
              args.props && typeof args.props === "object"
                ? (args.props as Record<string, unknown>)
                : undefined,
            normalizeStream: args.normalizeStream === true,
            skipStrictProbe: args.skipStrictProbe === true,
            diffusionProvenance,
          },
          outputSpec: { kind: "video_clip" },
          status: "running",
          attemptCount: 1,
          createdAt: now,
          updatedAt: now,
        });
        const res = await videoAdapter.executeTask({
          repoRoot,
          dataRoot,
          project,
          task,
          attempt: {
            attemptId: platformShortId("att"),
            projectId,
            planId: "plan-direct",
            planRevision: 1,
            taskId: task.id,
            attemptNumber: 1,
            ownerId: "media-mcp",
            executorId: videoAdapter.id,
            status: "running",
            summary: "",
            inputHashes: {},
            outputArtifactIds: [],
            checkIds: [],
            stagingDir,
            selectionReasons: [],
            startedAt: now,
          },
          workDir,
          inputsDir,
          stagingDir,
          inputArtifacts: {
            clip: {
              artifactId: platformShortId("art"),
              kind: "video_clip",
              filename: path.basename(clipPath),
              sha256: sha256FileStream(stagedIn).sha256,
              stagedInputPath: stagedIn,
              metadata: {},
            },
          },
          signal: new AbortController().signal,
        });
        const handler = new VideoDomainWorkspaceHandler(workspace, repoRoot);
        for (const patch of res.submission.patches) {
          const applied = await handler.applyPatch(project, patch);
          if (!applied.ok) throw new Error(applied.conflict.message);
        }
        const bindPatch = res.submission.patches.find(
          (patch) => patch.patchKind === "attach_asset_and_upsert_shot_patch",
        );
        const shot = ShotSchema.parse(bindPatch?.payload.shot);
        const asset = workspace
          .loadProject(projectId)
          .assets.find((entry) => entry.id === shot.props.videoAssetId);
        return {
          data: {
            bound: true,
            shotId,
            effectiveDurationInFrames: shot.durationInFrames,
            effectiveProps: shot.props,
            ...(asset?.diffusionProvenance
              ? { diffusionProvenance: asset.diffusionProvenance }
              : {}),
            submission: res.submission,
          },
        };
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    },
  };
}
