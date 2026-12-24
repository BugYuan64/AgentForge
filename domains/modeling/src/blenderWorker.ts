import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isSkillDisabled, ResourceDisabledError } from "../../../platform/config/runtimeContext.js";
import type { WorkerAllocationSlot } from "../../../platform/contracts/expertSlots.js";
import { platformShortId } from "../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../platform/core/paths.js";
import { defaultToolDriverRegistry } from "../../../platform/plugins/toolDriver.js";
import {
  formatSkillDesignationSection,
  type StagedSkillRecord,
  stageDesignatedSkills,
} from "../../../platform/skills/staging.js";
import {
  assertExpertSlotEnabled,
  buildSafeSpawnInvocation,
  defaultRoleExecutorRegistry,
  loadPlatformRoleSlotConfig,
  type ResolvedWorkerAllocationSlot,
  type RoleExecutorRegistry,
  resolveWorkerAllocationSet,
  runRoleExecutor,
  sanitizeWorkerEnv,
  terminateProcessTree,
  type WorkerAuditSummary,
  type WorkerEffortLevel,
  withRenderLock,
} from "../../../platform/workers/index.js";
import { type BlenderScriptVerifyReport, verifyBlenderScript } from "./blenderVerify.js";
import { blenderModelingCommand, probeModelingTool } from "./providerRegistry.js";
import { formatBlenderExecutionGuidance, loadCompiledModelingSpec } from "./shared/promptBridge.js";

export interface BlenderSceneWorkerBundle {
  workerId: string;
  sceneId: string;
  workerDir: string;
  outputDir: string;
  scriptOutputPath: string;
  agentsMdPath: string;
  common3dPath: string;
  storyboardSnapshotPath?: string;
  stagedSkills: StagedSkillRecord[];
  skillPaths: string[];
  briefPath: string;
}

export interface BlenderSmokeResult {
  ok: boolean;
  renderedFrames: string[];
  renderLogs: string;
  verify: BlenderScriptVerifyReport;
}

export interface BlenderSceneWorkerResult {
  ok: boolean;
  mode: "dry_run" | "executed";
  sceneId: string;
  workerId: string;
  selectedExecutorId?: string;
  executorKind?: string;
  isolatedWorkDir: string;
  scriptPath?: string;
  skillPaths: string[];
  profileName?: string;
  attempts: number;
  smoke?: BlenderSmokeResult;
  audit?: WorkerAuditSummary;
  error?: string;
}

const DEFAULT_COMMON_3D_PY = `"""Shared Blender 4.2+ / 5.3+ scene helpers staged read-only for modeling workers."""
import os
import sys

_HELPER_DIR = os.environ.get("AGENTFORGE_BLENDER_HELPER_DIR", "")
if _HELPER_DIR and _HELPER_DIR not in sys.path:
    sys.path.insert(0, _HELPER_DIR)

try:
    from blender_helper import (
        configure_cycles_device,
        configure_eevee_safe_defaults,
        setup_compositor_glare,
    )
except ImportError:
    configure_cycles_device = None
    configure_eevee_safe_defaults = None
    setup_compositor_glare = None
`;

function safeId(value: string, fallback: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : fallback;
}

export function prepareBlenderSceneWorkerBundle(options: {
  repoRoot: string;
  dataRoot: string;
  runId?: string;
  sceneId: string;
  brief: string;
  common3dPath?: string;
  storyboardSnapshotPath?: string;
  skills?: string[];
  attachments?: string[];
  compiledSpecPath?: string;
}): BlenderSceneWorkerBundle {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot);
  const runId = safeId(options.runId ?? platformShortId("blendrun"), "blendrun");
  const sceneId = safeId(options.sceneId, "scene_01");
  const workerId = `${sceneId}-${platformShortId("w")}`;
  const workerDir = resolveContainedPlatformPath(dataRoot, `modeling-runs/${runId}/${workerId}`);
  const outputDir = path.join(workerDir, "output");
  const contextSharedDir = path.join(workerDir, "context", "shared");
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(contextSharedDir, { recursive: true });

  const driverRefs = defaultToolDriverRegistry.collectWorkerSkillRefs(["blender-3d"]);
  const requestedSkills = [
    ...new Set([
      ...(options.skills?.length ? options.skills : ["3d-blender-modeling"]),
      ...driverRefs.skillIds,
    ]),
  ];
  for (const skillId of requestedSkills) {
    if (isSkillDisabled(skillId)) {
      throw new ResourceDisabledError("skills", skillId);
    }
  }
  const stagedSkills = stageDesignatedSkills({
    repoRoot,
    targetDir: workerDir,
    skills: requestedSkills,
    skillSearchRoots: ["domains/modeling/skills", "host/skills"],
  });
  const skillPaths = stagedSkills.map((s) => s.stagedSkillPath);
  const driverHintLines = driverRefs.referenceHints.map((hint) =>
    hint.referencePath
      ? `- \`${hint.toolId}\`: read \`skills/${hint.skillId}/${hint.referencePath}\``
      : `- \`${hint.toolId}\`: read \`skills/${hint.skillId}/SKILL.md\``,
  );

  const common3dPath = path.join(contextSharedDir, "common_3d.py");
  if (
    options.common3dPath &&
    fs.statSync(path.resolve(options.common3dPath), { throwIfNoEntry: false })?.isFile()
  ) {
    fs.copyFileSync(path.resolve(options.common3dPath), common3dPath);
  } else {
    fs.writeFileSync(common3dPath, DEFAULT_COMMON_3D_PY, "utf8");
  }

  let storyboardSnapshotPath: string | undefined;
  if (
    options.storyboardSnapshotPath &&
    fs.statSync(path.resolve(options.storyboardSnapshotPath), { throwIfNoEntry: false })?.isFile()
  ) {
    storyboardSnapshotPath = path.join(workerDir, "context", "storyboard.snapshot.json");
    fs.copyFileSync(path.resolve(options.storyboardSnapshotPath), storyboardSnapshotPath);
  }

  const stagedAttachments: string[] = [];
  if (options.attachments?.length) {
    const attachDir = path.join(workerDir, "attachments");
    fs.mkdirSync(attachDir, { recursive: true });
    for (const [idx, raw] of options.attachments.entries()) {
      const abs = path.resolve(raw);
      if (!fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
      const base = path.basename(abs).replace(/[^a-zA-Z0-9._-]/g, "_");
      const dst = path.join(attachDir, `${String(idx + 1).padStart(2, "0")}-${base}`);
      fs.copyFileSync(abs, dst);
      stagedAttachments.push(dst);
    }
  }

  const scriptOutputPath = path.join(outputDir, "scene.py");
  const agentsMdPath = path.join(workerDir, "AGENTS.md");
  const agentsContent = [
    "# Blender Scene Coder Worker Charter (Zero-MCP Sandbox)",
    "",
    "You are an isolated Blender 5.3+ Python (`bpy`) scene coder operating under Write-Render Separation.",
    "",
    "## Hard Rules",
    "- Write your complete runnable Blender Python scene script ONLY to `output/scene.py`.",
    "- Do NOT run full 1080p renders yourself; the host runs low-res smoke checks and queues 1080p renders behind the cross-process `gpu_render` lock.",
    "- Use Blender 5.3+ compatible APIs: NEVER use removed `CompositorNodeComposite`, raw `glare_type = 'FOG_GLOW'`, or unguarded `action.fcurves`.",
    "- Import helpers from `context/shared/common_3d.py` (or `blender_helper.py` when run by host) for EEVEE shadow-pool safety (`shadow_pool_size='512'`, `shadow_resolution_scale=0.75`), Cycles GPU auto-detection, and compositor glare.",
    "- Zero-MCP mode: no external MCP servers, browsers, Git commands, or `MEMORY.md` reads.",
    "",
    formatSkillDesignationSection(stagedSkills),
    ...(driverHintLines.length > 0
      ? ["", "## Tool Driver Compatibility Guides", ...driverHintLines]
      : []),
    "",
    "## Staged Context (Read-Only)",
    "- `context/shared/common_3d.py` (shared 3D style/material/5.3 compatibility helpers)",
    ...(storyboardSnapshotPath
      ? ["- `context/storyboard.snapshot.json` (storyboard and shot continuity context)"]
      : []),
    ...stagedAttachments.map(
      (p) => `- \`${path.relative(workerDir, p).replaceAll("\\", "/")}\` (staged attachment)`,
    ),
    "",
    "## Output Delivery",
    "- Write `output/scene.py` and optionally verify syntax via `python -m py_compile output/scene.py`.",
    '- Return concise JSON: `{"summary":"...","outputFile":"output/scene.py"}`.',
  ].join("\n");
  fs.writeFileSync(agentsMdPath, `${agentsContent}\n`, "utf8");

  const briefPath = path.join(workerDir, "BRIEF.md");
  const compiledGuidance = formatBlenderExecutionGuidance(
    loadCompiledModelingSpec(options.compiledSpecPath),
  );
  const fullBrief = [options.brief.trim(), compiledGuidance].filter(Boolean).join("\n\n");
  fs.writeFileSync(briefPath, `${fullBrief}\n`, "utf8");

  return {
    workerId,
    sceneId,
    workerDir,
    outputDir,
    scriptOutputPath,
    agentsMdPath,
    common3dPath,
    storyboardSnapshotPath,
    stagedSkills,
    skillPaths,
    briefPath,
  };
}

const MAX_BLENDER_LOG_CHARS = 8 * 1024 * 1024;
const BLENDER_LOG_TRUNCATION_PREFIX = "[...output truncated...]\n";

function appendBoundedTail(current: string, chunk: string, maxChars: number): string {
  const output = current + chunk;
  if (output.length <= maxChars) return output;
  const tailLength = maxChars - BLENDER_LOG_TRUNCATION_PREFIX.length;
  return BLENDER_LOG_TRUNCATION_PREFIX + output.slice(-tailLength);
}

async function runBlenderHelperProcess(options: {
  repoRoot: string;
  args: string[];
  lockName: "preview_render" | "gpu_render";
  maxConcurrency?: number;
  label: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const blenderCmd = blenderModelingCommand();
  const resolvedExists =
    Boolean(blenderCmd.resolvedPath) &&
    fs.statSync(blenderCmd.resolvedPath, { throwIfNoEntry: false })?.isFile();
  if (!resolvedExists && !probeModelingTool("blender-3d", blenderCmd).available) {
    throw new Error("Tool unavailable: blender-3d");
  }
  const helperPath = resolveContainedPlatformPath(
    options.repoRoot,
    "domains/modeling/tools/blender_helper.py",
  );
  const fullArgs = [
    "--background",
    "--factory-startup",
    "--disable-autoexec",
    "--python-exit-code",
    "1",
    "--python",
    helperPath,
    "--",
    ...options.args,
  ];
  return withRenderLock(
    {
      lockName: options.lockName,
      maxConcurrency: options.maxConcurrency ?? (options.lockName === "gpu_render" ? 1 : 2),
      repoRoot: options.repoRoot,
      label: options.label,
      signal: options.signal,
    },
    () =>
      new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve, reject) => {
        const invocation = buildSafeSpawnInvocation(blenderCmd.filename, [
          ...blenderCmd.args,
          ...fullArgs,
        ]);
        const child = spawn(invocation.command, invocation.args, {
          cwd: options.repoRoot,
          windowsHide: true,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          stdio: ["ignore", "pipe", "pipe"],
          env: sanitizeWorkerEnv({
            AGENTFORGE_BLENDER_HELPER_DIR: path.dirname(helperPath),
          }),
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          if (child.pid) terminateProcessTree(child.pid);
          reject(new Error(`Blender process timed out after ${options.timeoutMs ?? 300_000}ms`));
        }, options.timeoutMs ?? 300_000);
        const onAbort = () => {
          if (child.pid) terminateProcessTree(child.pid);
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout = appendBoundedTail(stdout, chunk, MAX_BLENDER_LOG_CHARS);
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr = appendBoundedTail(stderr, chunk, MAX_BLENDER_LOG_CHARS);
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          reject(err);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          resolve({ stdout, stderr, exitCode: code ?? 1 });
        });
      }),
  );
}

function parseBlenderJsonPayload(stdout: string): Record<string, unknown> | undefined {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const idx = line.indexOf("VIDEOCREATOR_BLENDER_JSON:");
    if (idx >= 0) {
      try {
        return JSON.parse(line.slice(idx + "VIDEOCREATOR_BLENDER_JSON:".length)) as Record<
          string,
          unknown
        >;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export async function smokeVerifyBlenderScene(options: {
  repoRoot: string;
  scriptPath: string;
  smokeOutDir: string;
  frames?: number[];
  width?: number;
  height?: number;
  samples?: number;
  engine?: "EEVEE" | "CYCLES";
  device?: "auto" | "gpu" | "cpu";
  runSmokeRender?: boolean;
  signal?: AbortSignal;
}): Promise<BlenderSmokeResult> {
  const staticCheck = verifyBlenderScript({
    scriptPath: options.scriptPath,
    repoRoot: options.repoRoot,
  });
  if (!staticCheck.ok || options.runSmokeRender === false) {
    return {
      ok: staticCheck.ok,
      renderedFrames: [],
      renderLogs: "",
      verify: staticCheck,
    };
  }

  fs.mkdirSync(options.smokeOutDir, { recursive: true });
  const framesArg = (options.frames?.length ? options.frames : [1]).join(",");
  const run = await runBlenderHelperProcess({
    repoRoot: options.repoRoot,
    lockName: "preview_render",
    maxConcurrency: 2,
    label: `blender-smoke:${path.basename(options.scriptPath)}`,
    args: [
      "run-script",
      "--script",
      path.resolve(options.scriptPath),
      "--out-dir",
      path.resolve(options.smokeOutDir),
      "--frames",
      framesArg,
      "--width",
      String(options.width ?? 640),
      "--height",
      String(options.height ?? 360),
      "--samples",
      String(options.samples ?? 8),
      ...(options.engine ? ["--engine", options.engine] : []),
      "--device",
      options.device ?? "auto",
    ],
    signal: options.signal,
  });

  const payload = parseBlenderJsonPayload(run.stdout);
  const renderedFrames = Array.isArray(payload?.renderedFiles)
    ? payload.renderedFiles.filter((f): f is string => typeof f === "string")
    : [];
  const combinedLogs = [run.stderr, run.stdout].filter(Boolean).join("\n");
  const verify = verifyBlenderScript({
    scriptPath: options.scriptPath,
    framePaths: renderedFrames,
    renderLogs: combinedLogs,
    repoRoot: options.repoRoot,
  });
  const ok = run.exitCode === 0 && renderedFrames.length > 0 && verify.ok;
  if (run.exitCode !== 0 && !verify.blockingIssues.some((msg) => msg.includes("exit"))) {
    verify.blockingIssues.push(`Blender smoke render exited with code ${run.exitCode}`);
    verify.ok = false;
  }
  return {
    ok,
    renderedFrames,
    renderLogs: combinedLogs.slice(-16_000),
    verify,
  };
}

export async function renderBlenderSceneFinal(options: {
  repoRoot: string;
  scriptPath: string;
  outDir: string;
  frames?: number[];
  width?: number;
  height?: number;
  samples?: number;
  engine?: "EEVEE" | "CYCLES";
  device?: "auto" | "gpu" | "cpu";
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  renderedFrames: string[];
  blenderVersion?: string;
  engine?: string;
  logs: string;
  verify: BlenderScriptVerifyReport;
}> {
  fs.mkdirSync(options.outDir, { recursive: true });
  const args = [
    "run-script",
    "--script",
    path.resolve(options.scriptPath),
    "--out-dir",
    path.resolve(options.outDir),
    "--width",
    String(options.width ?? 1920),
    "--height",
    String(options.height ?? 1080),
    ...(options.samples ? ["--samples", String(options.samples)] : []),
    ...(options.engine ? ["--engine", options.engine] : []),
    "--device",
    options.device ?? "auto",
    ...(options.frames?.length ? ["--frames", options.frames.join(",")] : []),
  ];
  const run = await runBlenderHelperProcess({
    repoRoot: options.repoRoot,
    lockName: "gpu_render",
    maxConcurrency: 1,
    label: `blender-final:${path.basename(options.scriptPath)}`,
    timeoutMs: 900_000,
    args,
    signal: options.signal,
  });
  const payload = parseBlenderJsonPayload(run.stdout);
  const renderedFrames = Array.isArray(payload?.renderedFiles)
    ? payload.renderedFiles.filter((f): f is string => typeof f === "string")
    : [];
  const combinedLogs = [run.stderr, run.stdout].filter(Boolean).join("\n");
  const verify = verifyBlenderScript({
    scriptPath: options.scriptPath,
    framePaths: renderedFrames.slice(0, 5),
    renderLogs: combinedLogs,
    repoRoot: options.repoRoot,
  });
  return {
    ok: run.exitCode === 0 && renderedFrames.length > 0 && verify.ok,
    renderedFrames,
    blenderVersion:
      typeof payload?.blenderVersion === "string" ? payload.blenderVersion : undefined,
    engine: typeof payload?.engine === "string" ? payload.engine : undefined,
    logs: combinedLogs.slice(-16_000),
    verify,
  };
}

async function runSingleBlenderWorkerPass(options: {
  registry: RoleExecutorRegistry;
  executorId: string;
  kind: string;
  binary?: string;
  extraArgs?: string[];
  passEnv?: string[];
  apiBaseUrl?: string;
  apiKeyEnv?: string;
  bundle: BlenderSceneWorkerBundle;
  prompt: string;
  model?: string;
  effort?: string;
  attachments?: string[];
  timeoutSec?: number;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  profileName?: string;
  audit: WorkerAuditSummary;
  error?: string;
}> {
  const lastMsgPath = path.join(options.bundle.outputDir, "last-message.txt");
  const run = await runRoleExecutor({
    registry: options.registry,
    request: {
      executorId: options.executorId,
      def: {
        id: options.executorId,
        kind: options.kind,
        binary: options.binary,
        model: options.model,
        effort: options.effort,
        extraArgs: options.extraArgs,
        passEnv: options.passEnv,
        apiBaseUrl: options.apiBaseUrl,
        apiKeyEnv: options.apiKeyEnv,
      },
      workDir: options.bundle.workerDir,
      prompt: options.prompt,
      sandbox: "workspace-write",
      model: options.model,
      effort: options.effort,
      attachments: options.attachments,
      outputLastMessagePath: lastMsgPath,
      allowedMcps: [],
    },
    timeoutSec: options.timeoutSec ?? 300,
    allowedWritePrefixes: ["output"],
    signal: options.signal,
    useCircuitBreaker: true,
  });
  return {
    ok: run.ok,
    exitCode: run.exitCode ?? 1,
    stdout: run.stdout,
    stderr: run.stderr,
    profileName: run.profileName,
    audit: run.audit,
    error: run.error,
  };
}

export async function dispatchBlenderSceneWorker(options: {
  repoRoot: string;
  dataRoot: string;
  runId?: string;
  sceneId: string;
  brief: string;
  outputScriptPath?: string;
  common3dPath?: string;
  storyboardSnapshotPath?: string;
  skills?: string[];
  attachments?: string[];
  compiledSpecPath?: string;
  executorId?: string;
  configPath?: string;
  executorRegistry?: RoleExecutorRegistry;
  model?: string;
  effort?: WorkerEffortLevel;
  timeoutSec?: number;
  smokeRender?: boolean;
  smokeFrames?: number[];
  maxSelfRepairs?: number;
  dryRun?: boolean;
  signal?: AbortSignal;
}): Promise<BlenderSceneWorkerResult> {
  const registry = options.executorRegistry ?? defaultRoleExecutorRegistry;
  const slot = loadPlatformRoleSlotConfig({
    repoRoot: options.repoRoot,
    role: "blender_scene_coder",
    configPath: options.configPath,
    executorOverride: options.executorId,
    skillsOverride: options.skills,
    timeoutSecOverride: options.timeoutSec,
    defaultPrimary: "codex-cli",
    defaultMaxConcurrency: 4,
    registry,
  });
  assertExpertSlotEnabled(slot, options.executorId);

  const bundle = prepareBlenderSceneWorkerBundle({
    repoRoot: options.repoRoot,
    dataRoot: options.dataRoot,
    runId: options.runId,
    sceneId: options.sceneId,
    brief: options.brief,
    common3dPath: options.common3dPath,
    storyboardSnapshotPath: options.storyboardSnapshotPath,
    skills: options.skills ?? (slot.skills.length > 0 ? slot.skills : undefined),
    attachments: options.attachments,
    compiledSpecPath: options.compiledSpecPath,
  });

  if (options.dryRun) {
    return {
      ok: true,
      mode: "dry_run",
      sceneId: bundle.sceneId,
      workerId: bundle.workerId,
      selectedExecutorId: slot.primary,
      executorKind: slot.primaryKind,
      isolatedWorkDir: bundle.workerDir,
      scriptPath: bundle.scriptOutputPath,
      skillPaths: bundle.skillPaths,
      attempts: 0,
    };
  }

  const maxRepairs = Math.max(0, Math.min(1, options.maxSelfRepairs ?? 1));
  let attempts = 0;
  let lastAudit: WorkerAuditSummary | undefined;
  let lastProfile: string | undefined;
  let lastSmoke: BlenderSmokeResult | undefined;
  let repairContext = "";
  let extraAttachments: string[] = [];

  let activeExecutorId = slot.primary;
  let activeExecutorKind = slot.primaryKind;
  let activeBinary = slot.primaryBinary;
  let activeExtraArgs = slot.primaryExtraArgs;
  let activePassEnv = slot.primaryPassEnv;
  let activeApiBaseUrl = slot.primaryApiBaseUrl;
  let activeApiKeyEnv = slot.primaryApiKeyEnv;
  let activeModel = options.model ?? slot.effectiveModel;
  let activeEffort = options.effort ?? slot.effectiveEffort;
  const fallbackIds = options.executorId
    ? []
    : [...new Set([slot.fallback, ...slot.availableExecutorIds])].filter((id): id is string =>
        Boolean(id && id !== slot.primary),
      );
  let fallbackCursor = 0;

  for (let round = 0; round <= maxRepairs; round++) {
    attempts++;
    const prompt = [
      "Read AGENTS.md, designated files under skills/, context/shared/common_3d.py, and BRIEF.md.",
      "Author the complete Blender 5.3+ Python scene script at `output/scene.py`.",
      repairContext,
    ]
      .filter(Boolean)
      .join("\n\n");

    let pass = await runSingleBlenderWorkerPass({
      registry,
      executorId: activeExecutorId,
      kind: activeExecutorKind,
      binary: activeBinary,
      extraArgs: activeExtraArgs,
      passEnv: activePassEnv,
      apiBaseUrl: activeApiBaseUrl,
      apiKeyEnv: activeApiKeyEnv,
      bundle,
      prompt,
      model: activeModel,
      effort: activeEffort,
      attachments: [...(options.attachments ?? []), ...extraAttachments],
      timeoutSec: options.timeoutSec ?? slot.timeoutSec,
      signal: options.signal,
    });
    while (!pass.ok && fallbackCursor < fallbackIds.length) {
      const nextId = fallbackIds[fallbackCursor++]!;
      const fbSlot = loadPlatformRoleSlotConfig({
        repoRoot: options.repoRoot,
        role: "blender_scene_coder",
        configPath: options.configPath,
        executorOverride: nextId,
        defaultPrimary: "codex-cli",
        defaultMaxConcurrency: 4,
        registry,
      });
      if (!fbSlot.primaryEnabled) continue;
      activeExecutorId = nextId;
      activeExecutorKind = fbSlot.primaryKind;
      activeBinary = fbSlot.primaryBinary;
      activeExtraArgs = fbSlot.primaryExtraArgs;
      activePassEnv = fbSlot.primaryPassEnv;
      activeApiBaseUrl = fbSlot.primaryApiBaseUrl;
      activeApiKeyEnv = fbSlot.primaryApiKeyEnv;
      activeModel = options.model ?? fbSlot.effectiveModel;
      activeEffort = options.effort ?? fbSlot.effectiveEffort;
      pass = await runSingleBlenderWorkerPass({
        registry,
        executorId: activeExecutorId,
        kind: activeExecutorKind,
        binary: activeBinary,
        extraArgs: activeExtraArgs,
        passEnv: activePassEnv,
        apiBaseUrl: activeApiBaseUrl,
        apiKeyEnv: activeApiKeyEnv,
        bundle,
        prompt,
        model: activeModel,
        effort: activeEffort,
        attachments: [...(options.attachments ?? []), ...extraAttachments],
        timeoutSec: options.timeoutSec ?? slot.timeoutSec,
        signal: options.signal,
      });
    }
    lastAudit = pass.audit;
    lastProfile = pass.profileName;

    if (!fs.statSync(bundle.scriptOutputPath, { throwIfNoEntry: false })?.isFile()) {
      if (round < maxRepairs) {
        repairContext =
          "REPAIR REQUIRED: output/scene.py was not created. Write the complete scene script strictly to `output/scene.py`.";
        continue;
      }
      return {
        ok: false,
        mode: "executed",
        sceneId: bundle.sceneId,
        workerId: bundle.workerId,
        selectedExecutorId: activeExecutorId,
        executorKind: activeExecutorKind,
        isolatedWorkDir: bundle.workerDir,
        skillPaths: bundle.skillPaths,
        profileName: lastProfile,
        attempts,
        audit: lastAudit,
        error: pass.error || "Blender worker did not produce output/scene.py",
      };
    }

    lastSmoke = await smokeVerifyBlenderScene({
      repoRoot: options.repoRoot,
      scriptPath: bundle.scriptOutputPath,
      smokeOutDir: path.join(bundle.workerDir, `smoke-round-${round + 1}`),
      frames: options.smokeFrames,
      runSmokeRender: options.smokeRender !== false,
      signal: options.signal,
    });
    if (lastSmoke.ok) {
      let finalScriptPath = bundle.scriptOutputPath;
      if (options.outputScriptPath) {
        finalScriptPath = path.resolve(options.outputScriptPath);
        fs.mkdirSync(path.dirname(finalScriptPath), { recursive: true });
        fs.copyFileSync(bundle.scriptOutputPath, finalScriptPath);
      }
      return {
        ok: true,
        mode: "executed",
        sceneId: bundle.sceneId,
        workerId: bundle.workerId,
        selectedExecutorId: activeExecutorId,
        executorKind: activeExecutorKind,
        isolatedWorkDir: bundle.workerDir,
        scriptPath: finalScriptPath,
        skillPaths: bundle.skillPaths,
        profileName: lastProfile,
        attempts,
        smoke: lastSmoke,
        audit: lastAudit,
      };
    }

    if (round < maxRepairs) {
      repairContext = [
        "HOST SMOKE CHECK FAILED — BOUNDED SELF-REPAIR (1/1):",
        ...lastSmoke.verify.blockingIssues.map((issue) => `- ${issue}`),
        "Fix output/scene.py and re-verify syntax.",
      ].join("\n");
      extraAttachments = lastSmoke.renderedFrames.slice(0, 1);
    }
  }

  return {
    ok: false,
    mode: "executed",
    sceneId: bundle.sceneId,
    workerId: bundle.workerId,
    selectedExecutorId: activeExecutorId,
    executorKind: activeExecutorKind,
    isolatedWorkDir: bundle.workerDir,
    scriptPath: bundle.scriptOutputPath,
    skillPaths: bundle.skillPaths,
    profileName: lastProfile,
    attempts,
    smoke: lastSmoke,
    audit: lastAudit,
    error: lastSmoke?.verify.blockingIssues.join("; ") || "Blender scene smoke verification failed",
  };
}

export async function dispatchBlenderSceneWorkers(options: {
  repoRoot: string;
  dataRoot: string;
  runId?: string;
  tasks: Array<{
    sceneId: string;
    brief: string;
    outputScriptPath?: string;
    common3dPath?: string;
    storyboardSnapshotPath?: string;
    skills?: string[];
    attachments?: string[];
    compiledSpecPath?: string;
    smokeFrames?: number[];
  }>;
  allocationSet?: WorkerAllocationSlot[];
  compiledSpecPath?: string;
  executorId?: string;
  configPath?: string;
  executorRegistry?: RoleExecutorRegistry;
  model?: string;
  effort?: WorkerEffortLevel;
  maxConcurrency?: number;
  smokeRender?: boolean;
  dryRun?: boolean;
  signal?: AbortSignal;
}): Promise<{
  runId: string;
  total: number;
  succeeded: number;
  failed: number;
  allocationSet?: Array<Pick<WorkerAllocationSlot, "slotIndex" | "adapterId" | "model" | "effort">>;
  results: BlenderSceneWorkerResult[];
}> {
  const runId = safeId(options.runId ?? platformShortId("blendbatch"), "blendbatch");
  let resolvedSlots: ResolvedWorkerAllocationSlot[] = [];
  try {
    const resolved = resolveWorkerAllocationSet({
      repoRoot: options.repoRoot,
      configPath: options.configPath,
      role: "blender_scene_coder",
      allocationOverride: options.allocationSet,
      maxConcurrencyOverride: options.maxConcurrency,
      registry: options.executorRegistry,
    });
    resolvedSlots = resolved.allocationSet;
  } catch (error) {
    if (options.allocationSet?.length) throw error;
    resolvedSlots = [];
  }

  const limit = Math.max(
    1,
    Math.min(8, options.maxConcurrency ?? (resolvedSlots.length > 0 ? resolvedSlots.length : 4)),
  );
  const results = new Array<BlenderSceneWorkerResult>(options.tasks.length);
  let cursor = 0;

  const runner = async (slotIdx: number) => {
    const slot =
      resolvedSlots.length > 0 ? resolvedSlots[slotIdx % resolvedSlots.length] : undefined;
    while (cursor < options.tasks.length) {
      const idx = cursor++;
      const task = options.tasks[idx]!;
      results[idx] = await dispatchBlenderSceneWorker({
        repoRoot: options.repoRoot,
        dataRoot: options.dataRoot,
        runId,
        ...task,
        compiledSpecPath: task.compiledSpecPath ?? options.compiledSpecPath,
        executorId: options.executorId ?? slot?.adapterId,
        configPath: options.configPath,
        executorRegistry: options.executorRegistry,
        model: options.model ?? slot?.model,
        effort: options.effort ?? (slot?.effort as WorkerEffortLevel | undefined),
        smokeRender: options.smokeRender,
        dryRun: options.dryRun,
        signal: options.signal,
      });
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(limit, options.tasks.length) }, (_, slotIdx) => runner(slotIdx)),
  );
  const succeeded = results.filter((r) => r.ok).length;
  return {
    runId,
    total: results.length,
    succeeded,
    failed: results.length - succeeded,
    ...(resolvedSlots.length > 0
      ? {
          allocationSet: resolvedSlots.map((s) => ({
            slotIndex: s.slotIndex,
            adapterId: s.adapterId,
            model: s.model ?? null,
            effort: (s.effort as WorkerAllocationSlot["effort"]) ?? null,
          })),
        }
      : {}),
    results,
  };
}
