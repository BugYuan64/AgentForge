import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../../platform/config/runtimeContext.js";
import type {
  AdapterEnvironmentProbe,
  AdapterProbeOptions,
  AdapterTaskContext,
  AdapterTaskExecutionResult,
  CheckResult,
  CreationProject,
  DomainAdapter,
  DomainPatchOperation,
  PlanTaskRecord,
  StagedOutputFile,
} from "../../../../../platform/contracts/index.js";
import { sha256Buffer } from "../../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../../platform/core/paths.js";
import { workspaceClaimKey } from "../../../../../platform/core/workspaceRegistry.js";
import { chromiumToolDriver } from "../../../../../platform/drivers/chromiumDriver.js";
import { ffmpegToolDriver } from "../../../../../platform/drivers/ffmpegDriver.js";
import { defaultVisualReviewerRolePort } from "../../../../../platform/roles/index.js";
import { webH5ToolDriver } from "../../drivers/webH5Driver.js";
import { resolveExplicitWorkspaceRoot, resolveGameWorkspace } from "../../gameWorkspace.js";
import { evaluateGameApprovalPolicy } from "../../roleProfiles.js";
import {
  classifyGameAssetKind,
  GAME_ASSET_DIRS,
  validateGameAssetMagic,
} from "../../shared/assetPipeline.js";
import {
  buildWebH5OfflineBundle,
  runWebH5Playtest,
  WebH5PlaytestParametersSchema,
} from "./webH5PlaytestDriver.js";
import { WEB_H5_RESOURCE_SET_IDS as ids, webH5Capabilities } from "./webH5Providers.js";
import { validateWebH5PatchFiles } from "./webH5Sandbox.js";
import {
  readWebH5Workspace,
  validateWebH5Workspace,
  WebH5PatchSchema,
  type WebH5ProjectPatch,
} from "./webH5Workspace.js";

const workspaceLint = "game.web_h5.workspace_lint";
const patchKind = "web_h5_project_patch";
const assetParams = z.object({ inputKey: z.string().optional(), filename: z.string().optional() });
const exportParams = z.object({
  singleFile: z.boolean().optional(),
  bundleBudgetKb: z.number().int().positive().optional(),
});
const patchParameters = WebH5PatchSchema.omit({ patchKind: true });
const scaffoldParameters = patchParameters.omit({
  writeFiles: true,
  deleteFiles: true,
  registerAssets: true,
  registerScenes: true,
  registerScripts: true,
  registerTests: true,
});
const captureData = z.object({
  schemaVersion: z.literal(1),
  jobId: z.string(),
  workspaceRevision: z.number(),
  verdict: z.enum(["passed", "failed", "unavailable"]),
  hasHitboxOverlay: z.boolean().optional(),
  frames: z.array(z.object({ relativePath: z.string() })),
  motionStrip: z.string().optional(),
  contactSheet: z.string().optional(),
  telemetry: z.string(),
});
type CheckInput = Parameters<NonNullable<DomainAdapter["runCheck"]>>[0];

function workspaceId(project: CreationProject, task: PlanTaskRecord): string {
  return (
    task.workspaceId ??
    project.workspaceRefs.find(({ kind }) => kind === "game")?.workspaceId ??
    "game"
  );
}

function stage(
  context: AdapterTaskContext,
  name: string,
  kind: string,
  content: string | Buffer,
  mimeType?: string,
): StagedOutputFile {
  const root = resolveExplicitWorkspaceRoot(context.stagingDir);
  atomicWritePlatformFile(root, resolveContainedPlatformPath(root, name), content);
  return {
    stagedRelativePath: name,
    filename: path.posix.basename(name),
    kind,
    mimeType,
    metadata: {},
  };
}

function stageJson(context: AdapterTaskContext, name: string, kind: string, data: unknown) {
  return stage(context, name, kind, JSON.stringify(data, null, 2) + "\n", "application/json");
}

function submission(
  context: AdapterTaskContext,
  summary: string,
  outputs: StagedOutputFile[],
  patches: DomainPatchOperation[] = [],
): AdapterTaskExecutionResult {
  return {
    submission: {
      taskId: context.task.id,
      attemptId: context.attempt.attemptId,
      summary: summary.slice(0, 1000),
      outputs,
      patches,
      selfChecks: [],
    },
  };
}

function readCaptures(root: string, revision: number) {
  const prefix = ".vc-game/captures";
  const directory = resolveContainedPlatformPath(root, prefix);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((dir) => dir.isDirectory())
    .flatMap(({ name }) => {
      const relative = prefix + "/" + name;
      const filename = resolveContainedPlatformPath(root, relative + "/capture-manifest.json");
      if (!fs.existsSync(filename)) return [];
      const manifest = captureData.parse(JSON.parse(fs.readFileSync(filename, "utf8")));
      return manifest.workspaceRevision === revision
        ? [{ manifest, relative, time: fs.statSync(filename).mtimeMs }]
        : [];
    })
    .sort((a, b) => b.time - a.time);
}

function summarizeTelemetry(telemetryRaw: string): string | undefined {
  try {
    const raw = JSON.parse(telemetryRaw) as Record<string, unknown>;
    const samples = Array.isArray(raw.samples) ? raw.samples : [];
    return JSON.stringify({
      verdict: raw.verdict,
      summary: raw.summary,
      startupTiming: raw.startupTiming,
      warnings: raw.warnings,
      sampleCount: samples.length,
      samplesPreview: samples.slice(0, 6),
    }).slice(0, 2400);
  } catch {
    return undefined;
  }
}

export class WebH5GameDomainAdapter implements DomainAdapter {
  readonly id = "game-web-h5";
  readonly workspaceKind = "game" as const;

  constructor(private readonly deps: { repoRoot: string; dataRoot: string }) {}

  probe(options?: AdapterProbeOptions): AdapterEnvironmentProbe {
    const ctx = { repoRoot: this.deps.repoRoot };
    const runtime = webH5ToolDriver.probe(undefined);
    const unwrapSync = (
      result:
        | ReturnType<typeof chromiumToolDriver.probe>
        | ReturnType<typeof ffmpegToolDriver.probe>,
      fallbackToolId: string,
    ) => {
      if ("then" in result) {
        return {
          toolId: fallbackToolId,
          available: false,
          detail: "Probe requires async execution.",
        };
      }
      return {
        toolId: result.toolId,
        available: result.available,
        resolvedPath: result.resolvedPath,
        version: result.version,
        detail: result.detail,
      };
    };
    const browser = unwrapSync(chromiumToolDriver.probe(undefined, ctx), "chromium");
    const needs = (id: string) => options?.requiredTools?.includes(id) === true;
    const tools = [
      {
        toolId: runtime.toolId,
        available: runtime.available,
        resolvedPath: runtime.resolvedPath,
        version: runtime.version,
        detail: runtime.detail,
      },
      browser,
      ...(needs("ffmpeg") ? [unwrapSync(ffmpegToolDriver.probe(undefined, ctx), "ffmpeg")] : []),
    ].map((probe) => ({
      ...probe,
      available: runtime.available && probe.available,
      required: probe.toolId === webH5ToolDriver.id || needs(probe.toolId),
    }));
    return {
      adapterId: this.id,
      workspaceKind: this.workspaceKind,
      available: tools.every((tool) => !tool.required || tool.available),
      tools,
      capabilities: this.capabilities(),
      notes: runtime.detail,
    };
  }

  capabilities() {
    return webH5Capabilities();
  }

  resolveRequiredWriteClaims(project: CreationProject, task: PlanTaskRecord): string[] {
    const capability = this.capabilities().find((entry) => entry.capability === task.capability);
    return capability?.mutatesWorkspace
      ? [workspaceClaimKey(project.id, "game", workspaceId(project, task))]
      : [];
  }

  getCheckScope(checkerId: string) {
    return [workspaceLint, ids.playtestVerify, ids.visualCapture].includes(checkerId)
      ? ("workspace" as const)
      : ("artifact" as const);
  }

  private assertEnabled() {
    if (isToolDisabled(webH5ToolDriver.id))
      throw new ResourceDisabledError("gameTools", webH5ToolDriver.id);
  }

  async executeTask(context: AdapterTaskContext): Promise<AdapterTaskExecutionResult> {
    this.assertEnabled();
    context.signal.throwIfAborted();
    const { project, task, signal } = context;
    const id = workspaceId(project, task);
    const root = resolveGameWorkspace(this.deps.dataRoot, project.id, id);
    const state = readWebH5Workspace(root);
    const parameters = task.parameters;
    const patch = (payload: WebH5ProjectPatch, summary: string): DomainPatchOperation => ({
      workspaceKind: "game",
      workspaceId: id,
      baseRevision: state?.revision ?? 1,
      patchKind,
      payload,
      summary,
    });
    const authoringResult = (payload: WebH5ProjectPatch, summary: string) =>
      submission(
        context,
        summary,
        [
          stageJson(context, "web-h5-manifest.json", "web_h5_manifest", {
            schemaVersion: 1,
            engine: "web_h5",
            workspaceId: id,
            baseRevision: state?.revision ?? 1,
            changes: {
              ...payload,
              writeFiles: payload.writeFiles?.map(({ relativePath }) => relativePath),
            },
          }),
        ],
        [patch(payload, summary)],
      );
    switch (task.capability) {
      case ids.scaffold:
        return authoringResult(
          scaffoldParameters.parse(parameters),
          "Initialize Web/H5 game workspace.",
        );
      case ids.author: {
        const candidate = parameters.patch ?? parameters;
        const payload = patchParameters.parse(candidate);
        if (!Object.values(payload).some((value) => value !== undefined))
          throw new Error(
            "Web/H5 authoring requires a workspace patch with source files or settings.",
          );
        const lint = validateWebH5PatchFiles(payload.writeFiles ?? [], {
          forbiddenLiteralCopy: payload.forbiddenLiteralCopy ?? state?.forbiddenLiteralCopy,
        });
        if (!lint.ok)
          throw new Error(
            lint.blockingIssues
              .map((issue) => issue.relativePath + ": " + issue.code + " " + issue.message)
              .join("\n"),
          );
        return authoringResult(payload, "Update Web/H5 game modules.");
      }
      case ids.importAsset:
        return authoringResult(
          this.prepareImports(context, root),
          "Import verified Web/H5 assets.",
        );
      case ids.playtestVerify:
      case ids.visualCapture:
      case ids.captureSheet: {
        const result = await runWebH5Playtest({
          ...WebH5PlaytestParametersSchema.parse(parameters),
          projectRoot: root,
          repoRoot: this.deps.repoRoot,
          signal,
        });
        signal.throwIfAborted();
        const outputs = [
          stage(
            context,
            "playtest-telemetry.json",
            "web_h5_playtest_report",
            fs.readFileSync(result.telemetryPath),
            "application/json",
          ),
          stage(
            context,
            "capture-manifest.json",
            "web_h5_capture_manifest",
            fs.readFileSync(result.captureManifestPath),
            "application/json",
          ),
        ];
        for (const frame of result.frames)
          outputs.push(
            stage(
              context,
              path.basename(frame.path),
              "web_h5_capture",
              fs.readFileSync(frame.path),
              "image/png",
            ),
          );
        for (const montage of [result.motionStripPath, result.contactSheetPath]) {
          if (montage)
            outputs.push(
              stage(
                context,
                path.basename(montage),
                "web_h5_capture_sheet",
                fs.readFileSync(montage),
                "image/png",
              ),
            );
        }
        const primary =
          task.capability === ids.visualCapture
            ? "capture-manifest.json"
            : task.capability === ids.captureSheet
              ? "contact-sheet.png"
              : "playtest-telemetry.json";
        outputs.sort((a, b) => Number(b.filename === primary) - Number(a.filename === primary));
        if (result.verdict === "failed") throw new Error(result.summary);
        return submission(context, result.summary, outputs);
      }
      case ids.visualReview:
        return this.visualReview(context, root, state?.revision);
      case ids.exportBundle: {
        const result = await buildWebH5OfflineBundle({
          ...exportParams.parse(parameters),
          projectRoot: root,
          repoRoot: this.deps.repoRoot,
          outputDir: "exports/" + context.attempt.attemptId,
          signal,
        });
        const ordered = [...result.files].sort(
          (a, b) =>
            Number(b.relativePath === result.entryHtml) -
            Number(a.relativePath === result.entryHtml),
        );
        const outputs: StagedOutputFile[] = ordered.map(({ relativePath, sha256 }) => {
          const content = fs.readFileSync(
            resolveContainedPlatformPath(result.outputDir, relativePath),
          );
          if (sha256Buffer(content) !== sha256)
            throw new Error("Export artifact SHA-256 mismatch: " + relativePath);
          const entry = relativePath === result.entryHtml;
          return {
            ...stage(
              context,
              relativePath,
              entry ? "web_h5_bundle" : "web_h5_export_asset",
              content,
              entry ? "text/html" : undefined,
            ),
            targetRelativePath: relativePath,
            metadata: { sha256, offlineClean: true },
          };
        });
        outputs.push(
          stage(
            context,
            "export-manifest.json",
            "web_h5_export_manifest",
            fs.readFileSync(result.manifestPath),
            "application/json",
          ),
        );
        return submission(
          context,
          "Exported offline Web/H5 project (" + result.totalBytes + " bytes).",
          outputs,
        );
      }
      case ids.report: {
        const lint = validateWebH5Workspace(root);
        const captures = state
          ? readCaptures(root, state.revision).map(({ manifest }) => manifest)
          : [];
        return submission(context, "Recorded Web/H5 workspace and playtest status.", [
          stageJson(context, "web-h5-report.json", "web_h5_report", {
            schemaVersion: 1,
            engine: "web_h5",
            workspace: state,
            lint,
            captures,
          }),
        ]);
      }
      default:
        throw new Error("Unsupported Web/H5 capability '" + task.capability + "'.");
    }
  }

  private prepareImports(context: AdapterTaskContext, root: string): WebH5ProjectPatch {
    const { inputKey, filename } = assetParams.parse(context.task.parameters);
    const inputs = Object.entries(context.inputArtifacts).filter(
      ([key]) => inputKey === undefined || key === inputKey,
    );
    if (!inputs.length) throw new Error("Web/H5 asset import requires a staged input artifact.");
    if (filename && inputs.length !== 1)
      throw new Error("A filename override requires exactly one input asset.");
    const registerAssets: NonNullable<WebH5ProjectPatch["registerAssets"]> = [];
    const writeFiles: NonNullable<WebH5ProjectPatch["writeFiles"]> = [];
    const destinations = new Set<string>();
    for (const [, input] of inputs) {
      const name = filename ?? input.filename;
      if (!/^[a-z0-9_][a-z0-9_. -]{0,159}$/i.test(name) || /[. ]$/.test(name))
        throw new Error("Invalid Web/H5 asset filename '" + name + "'.");
      const bytes = fs.readFileSync(input.stagedInputPath);
      if (sha256Buffer(bytes) !== input.sha256)
        throw new Error("Immutable input asset SHA-256 mismatch: " + input.artifactId);
      const kind = classifyGameAssetKind(name, input.kind);
      validateGameAssetMagic(bytes, name, kind);
      const relativePath = GAME_ASSET_DIRS[kind] + "/" + name;
      const key = relativePath.toLowerCase();
      if (destinations.has(key))
        throw new Error("Duplicate Web/H5 asset destination: " + relativePath);
      destinations.add(key);
      const target = resolveContainedPlatformPath(root, relativePath);
      if (fs.existsSync(target)) {
        if (sha256Buffer(fs.readFileSync(target)) !== input.sha256)
          throw new Error(
            "Web/H5 asset destination already contains different bytes: " + relativePath,
          );
      } else
        writeFiles.push({ relativePath, content: bytes.toString("base64"), encoding: "base64" });
      const { bundleId, license } = input.metadata;
      registerAssets.push({
        relativePath,
        kind,
        sha256: input.sha256,
        artifactId: input.artifactId,
        bundleId: typeof bundleId === "string" ? bundleId : undefined,
        license: typeof license === "string" ? license : undefined,
      });
    }
    return { registerAssets, writeFiles };
  }

  private async visualReview(context: AdapterTaskContext, root: string, revision?: number) {
    const latest =
      revision === undefined
        ? undefined
        : readCaptures(root, revision).find(
            ({ manifest }) => manifest.verdict === "passed" && manifest.frames.length > 0,
          );
    if (!latest)
      return submission(
        context,
        "Visual review requires a passing browser capture for the current revision.",
        [
          stageJson(context, "visual-review-report.json", "visual_review_report", {
            verdict: "unavailable",
            workspaceRevision: revision,
          }),
        ],
      );
    const { relative, manifest } = latest;
    const captureRoot = resolveContainedPlatformPath(root, relative);
    const overlayFrame = manifest.frames.find((frame) =>
      /hitbox/i.test(path.basename(frame.relativePath)),
    );
    const hasHitboxOverlay = manifest.hasHitboxOverlay === true || overlayFrame !== undefined;
    const evidenceFrames = manifest.frames.slice(0, 12);
    if (overlayFrame && !evidenceFrames.includes(overlayFrame)) evidenceFrames[11] = overlayFrame;
    const evidenceImages = [
      ...[manifest.contactSheet, manifest.motionStrip].flatMap((name) =>
        name ? [resolveContainedPlatformPath(captureRoot, name)] : [],
      ),
      ...evidenceFrames.map((frame) => {
        if (!frame.relativePath.startsWith(relative + "/"))
          throw new Error("Invalid Web/H5 capture manifest path.");
        return resolveContainedPlatformPath(
          captureRoot,
          frame.relativePath.slice(relative.length + 1),
        );
      }),
    ].map((filename) => ({ path: filename, kind: "keyframe" as const }));
    const telemetryRaw = fs.readFileSync(
      resolveContainedPlatformPath(captureRoot, manifest.telemetry),
      "utf8",
    );
    const telemetrySummary = summarizeTelemetry(telemetryRaw);
    const review = await defaultVisualReviewerRolePort.review({
      ...this.deps,
      projectDir: root,
      evidence: {
        domain: "game",
        projectId: context.project.id,
        round: 1,
        previousIssues: [],
        openFindings: [],
        styleFidelityChecks: [],
        graphicalSessionAvailable: true,
        evidenceFlags: {
          hasHitboxOverlay,
          headlessPassed: true,
          requireSevenAxis: true,
        },
        evidenceImages,
        telemetrySummary,
      },
      contextFiles: {
        "playtest-telemetry.json": {
          kind: "inline",
          content: telemetryRaw,
        },
      },
      skillSearchRoots: ["host/skills", "domains/game/skills/domain", "domains/game/skills/styles"],
      dryRun: context.task.parameters.dryRun === true,
      signal: context.signal,
    });
    context.signal.throwIfAborted();
    const report =
      review.report &&
      evaluateGameApprovalPolicy(review.report, {
        graphicalSessionAvailable: true,
        hasHitboxOverlay,
        openFindings: [],
        captureCount: review.evidenceImagePaths.length,
      });
    return submission(
      context,
      "Visual review verdict: " + (report?.verdict ?? "needs_brain_visual_review"),
      [
        stageJson(context, "visual-review-report.json", "visual_review_report", {
          ...review,
          report,
        }),
      ],
    );
  }

  async runCheck(input: CheckInput): Promise<Omit<CheckResult, "id" | "createdAt">> {
    const { project, task, attempt, checkerId } = input;
    let outcome: Pick<CheckResult, "verdict" | "summary" | "metrics">;
    try {
      this.assertEnabled();
      const root = input.workspaceRootOverride
        ? resolveExplicitWorkspaceRoot(input.workspaceRootOverride)
        : resolveGameWorkspace(this.deps.dataRoot, project.id, workspaceId(project, task));
      if (checkerId === workspaceLint) outcome = validateWebH5Workspace(root);
      else if (checkerId === ids.playtestVerify || checkerId === ids.visualCapture) {
        const result = await runWebH5Playtest({
          ...WebH5PlaytestParametersSchema.parse({ ...task.parameters, ...input.params }),
          projectRoot: root,
          repoRoot: this.deps.repoRoot,
        });
        outcome = {
          verdict: result.verdict,
          summary: result.summary,
          metrics: {
            jobId: result.jobId,
            captureManifestPath: result.captureManifestPath,
            telemetryPath: result.telemetryPath,
            motionStripPath: result.motionStripPath,
            contactSheetPath: result.contactSheetPath,
            passedFiles: result.nodeTests?.data.passedFiles,
            failedFiles: result.nodeTests?.data.failedFiles,
          },
        };
      } else throw new Error("Unsupported Web/H5 checker '" + checkerId + "'.");
    } catch (error) {
      outcome = {
        verdict: error instanceof ResourceDisabledError ? "unavailable" : "failed",
        summary: error instanceof Error ? error.message : String(error),
        metrics: {},
      };
    }
    return {
      projectId: project.id,
      planId: task.planId,
      taskId: task.id,
      attemptId: attempt.attemptId,
      checkerId,
      kind: "automatic",
      blocking: true,
      evidence: [],
      ...outcome,
      summary: outcome.summary.slice(0, 600),
    };
  }
}
