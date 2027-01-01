import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import type { CheckResult, CreationProject } from "../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../platform/core/hash.js";
import { defaultToolDriverRegistry } from "../../../../platform/plugins/toolDriver.js";
import {
  classifyGodotFailure,
  godotTemplatesToolDriver,
  godotToolDriver,
} from "../drivers/godotDriver.js";
import { readWebH5Workspace } from "../engines/webH5/webH5Workspace.js";
import {
  type GodotExportPresetInput,
  GodotWorkspaceDriver,
  listExportPresetNames,
  readGameWorkspace,
  resolveGamePath,
  upsertExportPresetConfig,
} from "../gameWorkspace.js";
import {
  type CleanupGameOptionsSchema,
  cleanupGameProject,
  type GameCleanupReport,
} from "./gameCleanup.js";
import {
  computeGameJobCacheKey,
  computeGameWorkspaceContentHash,
  GameJobLedger,
  type GameJobRecord,
  resolveGameStateDir,
  type VerifiedSliceReceipt,
} from "./gameJobLedger.js";
import { showGameQc } from "./gameQc.js";
import { buildGameReport, type GameReportPackage, showGameReport } from "./gameReport.js";
import { readGameVisualReviews } from "./gameReviewService.js";
import {
  activeJobControllers,
  assertGameEnabled,
  buildGodotSlot,
  digestFileArtifact,
  type GodotRuntimeProbeOptions,
  getLatestCurrentHeadlessOutcome,
  probeGodotViaDriver,
} from "./gameVerifyService.js";

export function approveGameSlice(input: {
  projectRoot: string;
  jobId: string;
  verdict: "approved" | "rejected";
  expectedContentHash?: string;
  expectedSha256Map?: Record<string, string>;
  notes?: string;
  approvedBy?: string;
  headlessPassed?: boolean;
  allowVisualUnverified?: boolean;
  visualReviewId?: string;
  visualReviewVerdict?: "approve" | "revise" | "needs_brain_visual_review";
}): { job: GameJobRecord; receipt: VerifiedSliceReceipt } {
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const liveHash = computeGameWorkspaceContentHash(input.projectRoot);
  return ledger.approveSlice({
    jobId: input.jobId,
    verdict: input.verdict,
    expectedContentHash: input.expectedContentHash ?? liveHash,
    expectedSha256Map: input.expectedSha256Map,
    artifactBaseDir: stateDir,
    notes: input.notes,
    approvedBy: input.approvedBy,
    headlessPassed: input.headlessPassed,
    allowVisualUnverified: input.allowVisualUnverified,
    visualReviewId: input.visualReviewId,
    visualReviewVerdict: input.visualReviewVerdict,
    ...(input.verdict === "approved"
      ? {
          verifyReviewExists: (reviewId: string) => {
            const review = readGameVisualReviews(input.projectRoot).find(
              (entry) => entry.reviewId === reviewId,
            );
            return { exists: review !== undefined, verdict: review?.verdict };
          },
          qcEffectiveState: showGameQc(input.projectRoot)?.effectiveState,
          latestHeadlessPassed: getLatestCurrentHeadlessOutcome(input.projectRoot)?.passed,
        }
      : {}),
  });
}

export function checkGameExportReadiness(input: {
  projectRoot?: string;
  preset?: string;
  probeOptions?: GodotRuntimeProbeOptions;
}): Pick<CheckResult, "verdict" | "summary" | "metrics"> {
  const probe = probeGodotViaDriver(input.probeOptions);
  if (!probe.godot.available) {
    return { verdict: "unavailable", summary: probe.godot.detail, metrics: {} };
  }
  if (!probe.exportTemplates.available || !probe.versionMatch) {
    return { verdict: "unavailable", summary: probe.exportTemplates.detail, metrics: {} };
  }
  let presets: string[] = [];
  if (input.projectRoot) {
    presets = listExportPresetNames(input.projectRoot);
    if (input.preset && !presets.includes(input.preset)) {
      return {
        verdict: "failed",
        summary: `Export preset '${input.preset}' not found in export_presets.cfg (found: [${presets.join(", ")}]).`,
        metrics: { version: probe.godot.version, versionMatch: probe.versionMatch, presets },
      };
    }
  }
  return {
    verdict: "passed",
    summary: `Godot export template preflight passed. ${probe.exportTemplates.detail}`,
    metrics: {
      version: probe.godot.version,
      versionMatch: probe.versionMatch,
      presets,
      templatesProbe: godotTemplatesToolDriver.id,
    },
  };
}

export function upsertGameExportPreset(input: {
  dataRoot: string;
  project: CreationProject;
  workspaceId: string;
  projectRoot: string;
  preset: GodotExportPresetInput;
  bypassDisabledCheck?: boolean;
}) {
  assertGameEnabled(input.bypassDisabledCheck);
  const driver = new GodotWorkspaceDriver(input.dataRoot);
  driver.ensureWorkspace(input.project, input.workspaceId, input.projectRoot);
  const currentRev = readGameWorkspace(input.projectRoot)?.revision ?? 1;
  const configName = "export_presets.cfg";
  const configPath = resolveGamePath(input.projectRoot, configName);
  const stateDir = resolveGamePath(input.projectRoot, ".vc-game");
  fs.mkdirSync(stateDir, { recursive: true });
  const stagingRoot = fs.mkdtempSync(path.join(stateDir, "export-preset-"));
  try {
    if (fs.existsSync(configPath)) {
      fs.copyFileSync(configPath, path.join(stagingRoot, configName));
    }
    const updated = upsertExportPresetConfig(stagingRoot, input.preset);
    const patchRes = driver.applyPatch(
      input.project,
      {
        workspaceKind: "game",
        workspaceId: input.workspaceId,
        patchKind: "godot_project_patch",
        baseRevision: currentRev,
        summary: `Register export preset '${input.preset.name}'`,
        payload: {
          exportPresets: updated.presets,
          writeFiles: [
            { relativePath: configName, content: fs.readFileSync(updated.configPath, "utf8") },
          ],
        },
      },
      { workspaceRootOverride: input.projectRoot },
    );
    if (!patchRes.ok) {
      throw new Error(
        `Export preset '${input.preset.name}' patch conflict (${patchRes.conflict.code}): ${patchRes.conflict.message}`,
      );
    }
    return { ...updated, configPath };
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export async function exportGameProject(input: {
  projectRoot: string;
  repoRoot?: string;
  preset: string;
  filename: string;
  debug?: boolean;
  pack?: boolean;
  outputDir?: string;
  requireVisualVerified?: boolean;
  allowUnverifiedSlice?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  probeOptions?: GodotRuntimeProbeOptions;
}): Promise<{
  ok: boolean;
  verdict: "passed" | "failed" | "unavailable";
  summary: string;
  outputPath?: string;
  sha256?: string;
  bytes?: number;
  job: GameJobRecord;
}> {
  assertGameEnabled(Boolean(input.probeOptions?.godotCommand));
  if (
    input.allowUnverifiedSlice !== true &&
    showGameQc(input.projectRoot)?.effectiveState === "failed"
  ) {
    throw new Error(
      "Export blocked while game_qc is failed. Resolve the blocking checks and rerun game_qc.",
    );
  }
  const readiness = checkGameExportReadiness({
    projectRoot: input.projectRoot,
    preset: input.preset,
    probeOptions: input.probeOptions,
  });
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const workspace = readGameWorkspace(input.projectRoot);
  const workspaceRevision = workspace?.revision ?? 1;
  const contentHash = computeGameWorkspaceContentHash(input.projectRoot);
  const kind = input.debug ? "export_debug" : "export_release";
  const action = input.pack ? "export_pack" : kind;
  const cacheKey = computeGameJobCacheKey({
    kind,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    preset: input.preset,
    exportDebug: input.debug === true,
    ...(input.pack ? { mode: action } : {}),
  });

  if (readiness.verdict !== "passed") {
    const mappedVerdict: "failed" | "unavailable" =
      readiness.verdict === "unavailable" ? "unavailable" : "failed";
    const now = new Date().toISOString();
    const job = ledger.upsert({
      jobId: platformShortId("gexp"),
      kind,
      status: mappedVerdict,
      cacheKey,
      workspaceRevision,
      contentHash,
      engineId: "godot4",
      preset: input.preset,
      artifacts: [],
      errorCode:
        mappedVerdict === "unavailable" ? "TEMPLATE_VERSION_MISMATCH" : "EXPORT_PRESET_MISSING",
      error: readiness.summary,
      summary: readiness.summary,
      createdAt: now,
      updatedAt: now,
    });
    return { ok: false, verdict: mappedVerdict, summary: readiness.summary, job };
  }

  ledger.assertCanExport({
    expectedContentHash: contentHash,
    requireVisualVerified: input.requireVisualVerified,
    allowUnverifiedSlice: input.allowUnverifiedSlice,
  });

  const safeName = path.basename(input.filename.replaceAll("\\", "/")).trim();
  if (!/^[A-Za-z0-9_][A-Za-z0-9_. -]{0,159}$/.test(safeName)) {
    throw new Error(`Invalid Godot export output filename '${input.filename}'.`);
  }
  const exportDir = input.outputDir
    ? path.resolve(input.outputDir)
    : path.join(input.projectRoot, "exports");
  fs.mkdirSync(exportDir, { recursive: true });
  const outputPath = path.join(exportDir, safeName);
  const jobId = platformShortId("gexp");
  const now = new Date().toISOString();
  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;

  ledger.upsert({
    jobId,
    kind,
    status: "running",
    cacheKey,
    workspaceRevision,
    contentHash,
    engineId: "godot4",
    preset: input.preset,
    targetPath: outputPath,
    artifacts: [],
    summary: `Exporting '${input.preset}' (${input.debug ? "debug" : "release"})`,
    createdAt: now,
    updatedAt: now,
  });

  try {
    const slot = buildGodotSlot(input.probeOptions);
    const bypass = Boolean(input.probeOptions?.godotCommand);
    const invokeRes = bypass
      ? await godotToolDriver.invoke!(slot, {
          action,
          cwd: input.projectRoot,
          repoRoot: input.repoRoot,
          timeoutMs: input.timeoutMs ?? 180_000,
          signal,
          args: {
            projectDir: input.projectRoot,
            preset: input.preset,
            outputPath,
            bypassDisabledCheck: true,
            godotCommand: input.probeOptions?.godotCommand,
          },
        })
      : await defaultToolDriverRegistry.invoke("godot", slot, {
          action,
          cwd: input.projectRoot,
          repoRoot: input.repoRoot,
          timeoutMs: input.timeoutMs ?? 180_000,
          signal,
          args: { projectDir: input.projectRoot, preset: input.preset, outputPath },
        });
    if (!invokeRes.ok) {
      const classified = classifyGodotFailure({
        message: invokeRes.error,
        stdout: invokeRes.stdout,
        stderr: invokeRes.stderr,
        exitCode: invokeRes.exitCode,
        aborted: invokeRes.data?.aborted === true,
        timedOut: invokeRes.data?.timedOut === true,
      });
      const { job } = ledger.updateStatus(jobId, {
        status: classified.code === "CANCELLED" ? "cancelled" : "failed",
        errorCode: classified.code,
        error: classified.message,
        summary: classified.message,
      });
      return { ok: false, verdict: "failed", summary: classified.message, job };
    }
    const verify = await godotToolDriver.verifyArtifact!({
      filePath: outputPath,
      repoRoot: input.repoRoot,
    });
    if (!verify.ok) {
      const errText = verify.blockingIssues.join("; ");
      const { job } = ledger.updateStatus(jobId, {
        status: "failed",
        errorCode: "EXPORT_ARTIFACT_INVALID",
        error: errText,
        summary: errText,
      });
      return { ok: false, verdict: "failed", summary: errText, job };
    }
    const digest = digestFileArtifact(
      outputPath,
      input.pack ? "godot_export_pack" : "godot_export",
    );
    const { job } = ledger.updateStatus(jobId, {
      status: "completed",
      targetPath: outputPath,
      artifacts: [digest],
      summary: `Godot ${input.pack ? "pack" : input.debug ? "debug" : "release"} export verified (${safeName}, ${digest.bytes} bytes).`,
    });
    return {
      ok: true,
      verdict: "passed",
      summary: job.summary ?? "Godot export completed.",
      outputPath,
      sha256: digest.sha256,
      bytes: digest.bytes,
      job,
    };
  } finally {
    activeJobControllers.delete(jobId);
  }
}

export function buildGameDeliveryReport(input: {
  projectId: string;
  projectRoot: string;
  visualReviews?: Parameters<typeof buildGameReport>[0]["visualReviews"];
}): GameReportPackage {
  const webWs = readWebH5Workspace(input.projectRoot);
  const ws = webWs ?? readGameWorkspace(input.projectRoot);
  const storedReviews = input.visualReviews ?? readGameVisualReviews(input.projectRoot);
  return buildGameReport({
    projectId: input.projectId,
    projectRoot: input.projectRoot,
    stateDir: resolveGameStateDir(input.projectRoot),
    engineId: ws?.engine ?? "godot4",
    workspaceRevision: ws?.revision,
    visualReviews: storedReviews,
  });
}

export function showGameDeliveryReport(input: {
  projectId: string;
  projectRoot: string;
  reportId?: string;
}): GameReportPackage {
  return showGameReport({
    projectId: input.projectId,
    projectRoot: input.projectRoot,
    stateDir: resolveGameStateDir(input.projectRoot),
    ...(input.reportId ? { reportId: input.reportId } : {}),
  });
}

export function cleanupGameWorkspace(input: {
  projectId: string;
  projectRoot: string;
  options?: z.input<typeof CleanupGameOptionsSchema>;
  referencedAssetPaths?: readonly string[];
}): GameCleanupReport {
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const activeCount = ledger.list({ status: "running" }).length;
  return cleanupGameProject({
    projectId: input.projectId,
    projectRoot: input.projectRoot,
    stateDir,
    options: input.options,
    referencedAssetPaths: input.referencedAssetPaths,
    activeJobCount: activeCount,
  });
}
