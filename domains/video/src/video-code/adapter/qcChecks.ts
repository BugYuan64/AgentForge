import fs from "node:fs";
import path from "node:path";
import type {
  AdapterTaskContext,
  CheckResult,
  DomainAdapter,
  StagedOutputFile,
} from "../../../../../platform/contracts/index.js";
import {
  atomicWritePlatformFile,
  copyFileSafeCow,
  resolveContainedPlatformPath,
} from "../../../../../platform/core/paths.js";
import type { QcReport } from "../../shared/contracts/index.js";
import { probeMedia } from "../../shared/mediaProbe.js";
import { QcVerifier } from "../qc.js";
import { withCandidateVideoWorkspace } from "../videoWorkspace.js";
import { probeTool } from "./probe.js";
import {
  errorMessage,
  inputKey,
  inputPath,
  isMissingTool,
  isVideoInput,
  qcParams,
  selectInput,
  stagedOutput,
  type VideoAdapterContext,
  videoWorkspaceId,
} from "./shared.js";

export function formatQcCheckResult(
  dataRoot: string,
  base: Omit<CheckResult, "id" | "createdAt">,
  projectDir: string,
  report: QcReport,
): Omit<CheckResult, "id" | "createdAt"> {
  const failed = report.checks.filter((check) => !check.passed && check.severity !== "warning");
  const evidence: CheckResult["evidence"] = [];
  if (report.keyframeRelativePaths.length > 0) {
    const sheetPath = resolveContainedPlatformPath(projectDir, report.contactSheetRelativePath);
    const relative = path.relative(path.resolve(dataRoot), sheetPath).replaceAll("\\", "/");
    evidence.push({
      label: "QC contact sheet",
      sha256: report.contactSheetSha256,
      relativePath: relative.startsWith("..") || path.isAbsolute(relative) ? undefined : relative,
      detail: "Generated from the verified video",
    });
  }
  return {
    ...base,
    verdict:
      report.state === "error" ? "unavailable" : report.state === "stale" ? "failed" : report.state,
    summary:
      report.state === "passed"
        ? "Video passed storyboard QC"
        : `Video QC failed: ${failed.map((check) => check.name).join(", ")}`.slice(0, 600),
    metrics: {
      ...report.probe,
      qcId: report.qcId,
      blackFrameRatio: report.blackFrameRatio,
      checks: report.checks,
    },
    evidence,
  };
}

export async function executeVerifyQcTask(
  ctx: VideoAdapterContext,
  context: AdapterTaskContext,
): Promise<StagedOutputFile> {
  const { project, task, signal } = context;
  const params = task.parameters;
  const id = videoWorkspaceId(project, task, params);
  const key = inputKey.optional().parse(params.inputKey);
  const input = key
    ? selectInput(context, key, isVideoInput, "video")
    : Object.values(context.inputArtifacts).find(isVideoInput);
  const target = stagedOutput(context, "qc_report", "qc.json", "application/json");
  const report = await ctx.withShadowWorkspace(context, id, (workspace) => {
    const qc = new QcVerifier(workspace).verifyProject(id, {
      ...qcParams.parse(params),
      videoPath: input && inputPath(context, input),
    });
    const { projectDir } = workspace.getProjectPaths(id);
    for (const relative of [...qc.keyframeRelativePaths, qc.contactSheetRelativePath]) {
      const source = resolveContainedPlatformPath(projectDir, relative);
      if (fs.existsSync(source)) {
        const destination = resolveContainedPlatformPath(context.stagingDir, relative);
        if (destination === target.absolutePath)
          throw new Error(`QC output conflicts with '${relative}'`);
        copyFileSafeCow(source, destination);
      }
    }
    return qc;
  });
  signal.throwIfAborted();
  atomicWritePlatformFile(
    context.stagingDir,
    target.absolutePath,
    `${JSON.stringify(report, null, 2)}\n`,
  );
  target.output.metadata = { workspaceId: id, qcId: report.qcId, state: report.state };
  return target.output;
}

export async function runVideoCheck(
  ctx: VideoAdapterContext,
  input: Parameters<NonNullable<DomainAdapter["runCheck"]>>[0],
): Promise<Omit<CheckResult, "id" | "createdAt">> {
  const { checkerId, project, task, attempt, artifactPath } = input;
  const base: Omit<CheckResult, "id" | "createdAt"> = {
    checkerId,
    projectId: project.id,
    planId: task.planId,
    taskId: task.id,
    attemptId: attempt.attemptId,
    kind: "automatic",
    verdict: "unavailable",
    blocking: true,
    summary: "",
    metrics: {},
    evidence: [],
  };
  if (checkerId !== "video.ffprobe_qc" && checkerId !== "video.verify_qc") {
    return { ...base, summary: `Unknown video check '${checkerId}'`.slice(0, 600) };
  }
  try {
    const probe = probeTool("ffprobe");
    if (!probe.available)
      return { ...base, summary: `FFprobe unavailable: ${probe.detail}`.slice(0, 600) };
    if (checkerId === "video.ffprobe_qc") {
      if (!artifactPath)
        return { ...base, verdict: "failed", summary: "Video artifact is missing" };
      const metrics = probeMedia(artifactPath);
      const valid =
        metrics.fileBytes > 0 &&
        metrics.videoCodec !== "unknown" &&
        metrics.width > 0 &&
        metrics.height > 0 &&
        metrics.fps > 0 &&
        metrics.durationSec > 0;
      return {
        ...base,
        metrics,
        verdict: valid ? "passed" : "failed",
        summary: valid
          ? `Verified ${metrics.width}×${metrics.height} ${metrics.videoCodec} video at ${metrics.fps} fps for ${metrics.durationSec}s`
          : "Video stream, dimensions, frame rate, or duration is invalid",
      };
    }
    const ffmpeg = probeTool("ffmpeg");
    if (!ffmpeg.available)
      return { ...base, summary: `FFmpeg unavailable: ${ffmpeg.detail}`.slice(0, 600) };
    const params = { ...task.parameters, ...input.params };
    const workspaceId = videoWorkspaceId(project, task, params);
    const options = { ...qcParams.parse(params), videoPath: artifactPath };
    // The pre-commit runner can supply a primary video artifact to a workspace check.
    if (input.workspaceRootOverride && (!artifactPath || input.candidateWorkspaceRoots)) {
      const root = path.resolve(input.workspaceRootOverride);
      const report = withCandidateVideoWorkspace(root, workspaceId, (workspace) =>
        new QcVerifier(workspace).verifyProject(workspaceId, options),
      );
      return formatQcCheckResult(ctx.deps.dataRoot, base, root, report);
    }
    const report = ctx.deps.qcVerifier.verifyProject(workspaceId, options);
    const { projectDir } = ctx.deps.videoWorkspace.getProjectPaths(workspaceId);
    return formatQcCheckResult(ctx.deps.dataRoot, base, projectDir, report);
  } catch (error) {
    return {
      ...base,
      verdict: isMissingTool(error) ? "unavailable" : "failed",
      summary: errorMessage(error).slice(0, 600),
    };
  }
}
