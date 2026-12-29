import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControlMcpServer } from "../../adapters/controlMcp.js";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { loadRootPluginRegistry } from "../../platform/config/index.js";
import {
  type CreationProject,
  CreationProjectSchema,
  type DomainPatchOperation,
  type Plan,
  type PlanTaskInput,
  WorkerSubmissionSchema,
} from "../../platform/contracts/index.js";
import type { AutomaticCheckerFn } from "../../platform/core/checkRegistry.js";
import { PlatformLeaseLostError, PlatformStore } from "../../platform/core/store.js";
import { snapshotWorkspaceDirectory } from "../../platform/core/workspaceRegistry.js";
import { PLATFORM_WORKER_TOOLS } from "../../platform/mcp/policy.js";
import {
  buildDefaultCliWorkerCommand,
  buildTaskAttemptBundle,
  DagScheduler,
  type ExternalWorkerExecutor,
  isProcessAlive,
  PlatformCoordinator,
  type PlatformRuntime,
  sanitizeWorkerEnv,
  terminateProcessTree,
} from "../../platform/orchestration/index.js";

const repoRoot = process.cwd();
const tempDirs: string[] = [];
const runOptions = { pollMs: 10, timeoutMs: 10_000 };

function tempDir() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "vc-hardening-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function withRuntime(
  test: (runtime: PlatformRuntime, videoWorkspace: VideoWorkspace) => Promise<void>,
  options: Pick<
    Parameters<typeof createDefaultPlatformRuntime>[0],
    | "workerExecutor"
    | "resolveWorkerCommand"
    | "godotProbeOptions"
    | "executorLimits"
    | "ownerId"
    | "getPluginRegistryConfig"
  > = {},
  dataRoot = tempDir(),
) {
  const videoWorkspace = new VideoWorkspace(dataRoot);
  const runtime = createDefaultPlatformRuntime({
    repoRoot,
    dataRoot,
    videoWorkspace,
    renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
    qcVerifier: new QcVerifier(videoWorkspace),
    ...options,
  });
  try {
    await test(runtime, videoWorkspace);
  } finally {
    await runtime.close();
  }
}

function createProject(
  runtime: PlatformRuntime,
  workspaceKinds: CreationProject["workspaceKinds"],
) {
  const now = new Date().toISOString();
  return runtime.workspaces.ensureProjectWorkspaces(
    CreationProjectSchema.parse({
      id: "hardening",
      name: "Platform hardening",
      goal: "Verify workspace and artifact isolation",
      workspaceKinds,
      createdAt: now,
      updatedAt: now,
    }),
  );
}

function createPlan(runtime: PlatformRuntime, project: CreationProject, tasks: PlanTaskInput[]) {
  return runtime.planService.createPlan({
    projectId: project.id,
    title: "Hardening checks",
    activate: true,
    tasks,
  }).plan;
}

function task(id: string, overrides: Partial<PlanTaskInput> = {}): PlanTaskInput {
  return {
    id,
    title: id,
    objective: `Produce the ${id} output`,
    workspaceKind: "custom",
    capability: "custom.report",
    executorPolicy: { mode: "worker" },
    outputSpec: { kind: "report", autoAccept: false },
    budget: { maxAttempts: 1 },
    ...overrides,
  };
}

function proceduralModel() {
  return task("build-model", {
    workspaceKind: "modeling",
    capability: "modeling.generate_glb",
    executorPolicy: { mode: "adapter" },
    parameters: { source: "procedural", outputFilename: "hero.glb" },
    outputSpec: { kind: "model_3d", autoAccept: false },
    checks: [{ checkerId: "modeling.glb_verify", required: true }],
  });
}

function scaffold(id = "scaffold"): PlanTaskInput {
  return task(id, {
    workspaceKind: "game",
    capability: "game.godot.scaffold",
    executorPolicy: { mode: "adapter" },
    outputSpec: { kind: "godot_scene_manifest" },
  });
}

function workspaceRef(project: CreationProject, kind: CreationProject["workspaceKinds"][number]) {
  const ref = project.workspaceRefs.find((ref) => ref.kind === kind);
  if (!ref) throw new Error(`Missing ${kind} workspace`);
  return ref;
}

function snapshotTree(root: string) {
  const snapshot = new Map<string, Buffer | "directory">();
  function visit(relativePath: string) {
    for (const entry of fs.readdirSync(path.join(root, relativePath), { withFileTypes: true })) {
      const filename = path.posix.join(relativePath, entry.name);
      if (entry.isDirectory()) {
        snapshot.set(filename, "directory");
        visit(filename);
      } else {
        snapshot.set(filename, fs.readFileSync(path.join(root, filename)));
      }
    }
  }
  visit("");
  return snapshot;
}

function failingCheck(checkerId: string): AutomaticCheckerFn {
  return ({ project }) => ({
    projectId: project.id,
    checkerId,
    kind: "automatic",
    verdict: "failed",
    blocking: true,
    summary: "Intentional required-check failure",
    metrics: {},
    evidence: [],
  });
}

function customPatch(baseRevision: number, payload: Record<string, unknown>): DomainPatchOperation {
  return {
    workspaceKind: "custom",
    workspaceId: "custom",
    patchKind: "metadata.merge",
    baseRevision,
    payload,
    summary: "Merge test metadata",
  };
}

function stagedReport(
  { unit, bundle }: Parameters<ExternalWorkerExecutor>[0],
  patches: DomainPatchOperation[] = [],
) {
  const filename = `${unit.task.id}.txt`;
  fs.writeFileSync(path.join(bundle.stagingDir, filename), unit.task.id);
  return {
    submission: WorkerSubmissionSchema.parse({
      taskId: unit.task.id,
      attemptId: unit.attempt.attemptId,
      outputs: [{ stagedRelativePath: filename, kind: "report" }],
      patches,
    }),
  };
}

function scheduler(runtime: PlatformRuntime) {
  return new DagScheduler({ ...runtime, ownerId: runtime.coordinator.ownerId });
}

describe("platform audit hardening", () => {
  it("keeps the video workspace byte-for-byte unchanged when showcase staging fails a required check", async () => {
    await withRuntime(async (runtime, videoWorkspace) => {
      const project = createProject(runtime, ["modeling", "video"]);
      const ref = workspaceRef(project, "video");
      const root = path.join(runtime.dataRoot, ref.rootRelativePath);
      const before = snapshotTree(root);
      const initialState = videoWorkspace.loadProject(ref.workspaceId);
      const model = proceduralModel();
      const checkerId = "test.always_fail";
      let observed: ReturnType<typeof snapshotTree> | undefined;
      runtime.checks.registerChecker(checkerId, (context) => {
        observed = snapshotTree(root);
        return failingCheck(checkerId)(context);
      });
      const plan = createPlan(runtime, project, [
        model,
        task("showcase", {
          workspaceKind: "video",
          capability: "video.import_model_showcase",
          executorPolicy: { mode: "adapter" },
          parameters: { inputKey: "model", shotId: "hero-3d", assetId: "hero-model" },
          dependsOn: [model.id],
          inputArtifacts: [{ artifactId: model.id, alias: "model" }],
          outputSpec: { kind: "scene_manifest" },
          checks: [{ checkerId, required: true }],
        }),
      ]);
      const result = await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
      expect(result.tasks).toMatchObject([
        { id: model.id, status: "succeeded" },
        { id: "showcase", status: "failed" },
      ]);
      const glb = result.artifacts.find((artifact) => artifact.producerTaskId === model.id)!;
      expect(glb).toMatchObject({ kind: "model_3d", status: "verified" });
      expect(
        fs.readFileSync(runtime.artifacts.resolveCasAbsolutePath(glb)).subarray(0, 4).toString(),
      ).toBe("glTF");
      expect(result.checks).toContainEqual(
        expect.objectContaining({ checkerId, verdict: "failed", blocking: true }),
      );
      const outputs = result.artifacts.filter((artifact) => artifact.producerTaskId === "showcase");
      expect(outputs.length).toBeGreaterThan(0);
      expect(outputs.every(({ status }) => status === "rejected")).toBe(true);
      const after = videoWorkspace.loadProject(ref.workspaceId);
      expect(after.assets.filter(({ kind }) => kind === "model_3d")).toEqual([]);
      expect(after.storyboard.shots).toEqual(initialState.storyboard.shots);
      expect(after.revision).toBe(initialState.revision);
      expect(workspaceRef(runtime.store.requireCreationProject(project.id), "video")).toEqual(ref);
      expect(observed).toEqual(before);
      expect(snapshotTree(root)).toEqual(before);
    });
  });

  it("preserves the formal Godot workspace while a required checker inspects the candidate import", async () => {
    await withRuntime(async (runtime) => {
      const project = createProject(runtime, ["modeling", "game"]);
      const model = proceduralModel();
      const setup = createPlan(runtime, project, [scaffold(), model]);
      const setupResult = await runtime.coordinator.runPlanUntilSettled(setup.id, runOptions);
      expect(setupResult.plan.status).toBe("completed");
      const glb = setupResult.artifacts.find((artifact) => artifact.producerTaskId === model.id)!;
      const ref = workspaceRef(runtime.store.requireCreationProject(project.id), "game");
      const root = path.join(runtime.dataRoot, ref.rootRelativePath);
      const before = snapshotTree(root);
      expect(before.get("project.godot")).toBeInstanceOf(Buffer);
      expect(before.get("scenes")).toBe("directory");
      const checkerId = "game.godot.workspace_lint";
      let candidateRoot: string | undefined;
      runtime.checks.registerChecker(checkerId, (context) => {
        candidateRoot = context.workspaceRootOverride;
        expect(snapshotTree(root)).toEqual(before);
        if (!candidateRoot) throw new Error("Godot checker did not receive a candidate root");
        expect(path.relative(root, candidateRoot)).not.toBe("");
        expect(fs.statSync(candidateRoot).isDirectory()).toBe(true);
        const candidate = snapshotTree(candidateRoot);
        expect(candidate.get("assets/models/hero.glb")).toEqual(
          fs.readFileSync(runtime.artifacts.resolveCasAbsolutePath(glb)),
        );
        expect(candidate.get("scenes/hero.tscn")).toBeInstanceOf(Buffer);
        expect(JSON.parse(candidate.get("workspace.json")?.toString() ?? "null")).toMatchObject({
          revision: ref.revision + 1,
        });
        return failingCheck(checkerId)(context);
      });
      const plan = createPlan(runtime, project, [
        task("import-model", {
          workspaceKind: "game",
          capability: "game.godot.import_asset",
          executorPolicy: { mode: "adapter" },
          parameters: { inputKey: "model", filename: "hero.glb", sceneName: "hero" },
          inputArtifacts: [{ artifactId: glb.id, alias: "model" }],
          outputSpec: { kind: "godot_scene_manifest" },
          checks: [{ checkerId, required: true }],
        }),
      ]);
      const result = await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
      expect(result.tasks).toMatchObject([{ id: "import-model", status: "failed" }]);
      expect(result.checks).toContainEqual(
        expect.objectContaining({
          checkerId,
          verdict: "failed",
          blocking: true,
          summary: "Intentional required-check failure",
        }),
      );
      expect(result.artifacts).toMatchObject([
        { producerTaskId: "import-model", status: "rejected" },
        { producerTaskId: "import-model", status: "rejected" },
      ]);
      expect(snapshotTree(root)).toEqual(before);
      expect(candidateRoot).toBeDefined();
      expect(fs.existsSync(candidateRoot!)).toBe(false);
      expect(workspaceRef(runtime.store.requireCreationProject(project.id), "game")).toEqual(ref);
      expect(runtime.workspaces.get("game")?.getRevision(project, ref.workspaceId)).toBe(
        ref.revision,
      );
    });
  });

  it("rolls back the first worker patch when the second conflicts and keeps the CAS candidate", async () => {
    await withRuntime(
      async (runtime) => {
        const project = createProject(runtime, ["custom"]);
        const ref = workspaceRef(project, "custom");
        const root = path.join(runtime.dataRoot, ref.rootRelativePath);
        const before = snapshotTree(root);
        const plan = createPlan(runtime, project, [
          task("patch-worker", {
            writeClaims: [`workspace:custom:${project.id}:${ref.workspaceId}`],
          }),
        ]);
        const batch = vi.spyOn(runtime.workspaces, "applyDomainPatchBatch");
        const result = await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
        expect(batch).toHaveBeenCalledTimes(1);
        expect(await batch.mock.results[0]?.value).toMatchObject({
          ok: false,
          rolledBack: true,
          failedPatchIndex: 1,
          conflict: { code: "revision_conflict", expectedRevision: 99, actualRevision: 2 },
        });
        expect(result.tasks).toMatchObject([{ id: "patch-worker", status: "failed" }]);
        expect(snapshotTree(root)).toEqual(before);
        expect(workspaceRef(runtime.store.requireCreationProject(project.id), "custom")).toEqual(
          ref,
        );
        expect(runtime.workspaces.get("custom")?.getRevision(project, ref.workspaceId)).toBe(1);
        expect(result.artifacts).toMatchObject([{ status: "conflict", verified: false }]);
        const artifact = result.artifacts[0]!;
        expect(runtime.artifacts.verifyIntegrity(artifact.id)).toMatchObject({ ok: true });
        expect(fs.readFileSync(runtime.artifacts.resolveCasAbsolutePath(artifact), "utf8")).toBe(
          "patch-worker",
        );
        expect(runtime.store.listPlatformEvents({ planId: plan.id })).toContainEqual(
          expect.objectContaining({
            type: "task.patch_conflict",
            payload: expect.objectContaining({
              candidateArtifactIds: [artifact.id],
              rolledBack: true,
              failedPatchIndex: 1,
            }),
          }),
        );
      },
      {
        workerExecutor: async (context) =>
          stagedReport(context, [
            customPatch(1, { provisional: true }),
            customPatch(99, { stale: true }),
          ]),
      },
    );
  });

  it("records direct artifacts as unverified, verifies checked outputs, and gates scheduler inputs by status", async () => {
    await withRuntime(
      async (runtime) => {
        const project = createProject(runtime, ["custom"]);
        const direct = runtime.artifacts.registerDirectArtifact({
          projectId: project.id,
          kind: "report",
          filename: "direct.txt",
          buffer: Buffer.from("direct content"),
        });
        expect(direct.artifact).toMatchObject({
          sourceMode: "direct",
          status: "recorded",
          verified: false,
        });
        expect(direct.projectRevision).toBe(project.revision + 1);
        expect(runtime.store.requireCreationProject(project.id).revision).toBe(
          direct.projectRevision,
        );
        const producer = task("producer", {
          checks: [{ checkerId: "core.artifact_integrity", required: true }],
        });
        const plan = createPlan(runtime, project, [
          producer,
          task("consumer", {
            dependsOn: [producer.id],
            inputArtifacts: [{ artifactId: producer.id, alias: "report" }],
          }),
        ]);
        const result = await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
        expect(result.plan.status).toBe("completed");
        const verified = result.artifacts.find(
          ({ producerTaskId }) => producerTaskId === producer.id,
        )!;
        expect(verified).toMatchObject({ status: "verified", verified: true });
        expect(result.checks).toContainEqual(
          expect.objectContaining({
            taskId: producer.id,
            checkerId: "core.artifact_integrity",
            verdict: "passed",
            blocking: true,
          }),
        );
        expect(runtime.store.listAttempts({ planId: plan.id, taskId: "consumer" })).toMatchObject([
          { status: "succeeded", inputHashes: { [verified.id]: verified.sha256 } },
        ]);
        const statuses = ["staged", "conflict", "rejected"] as const;
        const blocked = statuses.map((status) =>
          runtime.artifacts.commitFile({
            projectId: project.id,
            sourcePath: runtime.artifacts.resolveCasAbsolutePath(direct.artifact),
            filename: `${status}.txt`,
            kind: "report",
            status,
          }),
        );
        expect(blocked.map(({ status }) => status)).toEqual(statuses);
        const blockedPlan = createPlan(
          runtime,
          project,
          blocked.map((artifact) =>
            task(`use-${artifact.status}`, {
              inputArtifacts: [{ artifactId: artifact.id }],
            }),
          ),
        );
        const tick = scheduler(runtime).schedulePlanTick(blockedPlan.id);
        expect(tick.scheduled).toEqual([]);
        expect(tick.skipped).toEqual(
          expect.arrayContaining(
            blocked.map((artifact) => ({
              taskId: `use-${artifact.status}`,
              reason: `input_artifact_unavailable:${artifact.id}`,
            })),
          ),
        );
        expect(runtime.store.listAttempts({ planId: blockedPlan.id })).toEqual([]);
      },
      { workerExecutor: async (context) => stagedReport(context) },
    );
  });

  it("derives mandatory game workspace claims for both tasks and fences a revoked attempt", async () => {
    await withRuntime(async (runtime) => {
      const project = createProject(runtime, ["game"]);
      const ref = workspaceRef(project, "game");
      const root = path.join(runtime.dataRoot, ref.rootRelativePath);
      const before = snapshotTree(root);
      const plan = createPlan(
        runtime,
        project,
        ["game-a", "game-b"].map((id) =>
          task(id, {
            workspaceKind: "game",
            capability: "game.godot.import_asset",
            executorPolicy: { mode: "adapter" },
            parameters: { sceneName: id },
            outputSpec: { kind: "godot_scene_manifest" },
            workspaceId: ref.workspaceId,
            writeClaims: [],
          }),
        ),
      );
      const claimKey = `workspace:game:${project.id}:${ref.workspaceId}`;
      const tasks = runtime.store.listTasks(plan.id);
      expect(tasks.map(({ writeClaims }) => writeClaims)).toEqual([[], []]);
      for (const entry of tasks) {
        expect(runtime.adapters.deriveRequiredWriteClaims(project, entry)).toEqual([
          `game:scene:${entry.id}`,
          claimKey,
        ]);
      }
      const tick = scheduler(runtime).schedulePlanTick(plan.id);
      expect(tick.scheduled).toHaveLength(1);
      expect(tick.skipped).toEqual([{ taskId: "game-b", reason: "claim_busy" }]);
      const { attempt, claimKeys, task: scheduledTask } = tick.scheduled[0]!;
      expect(scheduledTask.id).toBe("game-a");
      expect(claimKeys).toContain(claimKey);
      expect(runtime.store.listResourceClaims(project.id)).toContainEqual(
        expect.objectContaining({ attemptId: attempt.attemptId, claimKey }),
      );
      expect(runtime.claims.releaseAttempt(attempt.attemptId, attempt.ownerId)).toMatchObject({
        releasedClaims: claimKeys.length,
        releasedExecutorLeases: 1,
      });
      await expect(
        runtime.workspaces.applyDomainPatchBatch({
          projectId: project.id,
          attemptId: attempt.attemptId,
          ownerId: attempt.ownerId,
          verifyAttemptClaims: true,
          patches: [
            {
              workspaceKind: "game",
              workspaceId: ref.workspaceId,
              patchKind: "godot_project_patch",
              baseRevision: ref.revision,
              payload: {
                writeFiles: [
                  { relativePath: "scenes/fenced.tscn", content: "[gd_scene format=3]\n" },
                ],
              },
              summary: "Write fenced scene",
            },
          ],
        }),
      ).rejects.toBeInstanceOf(PlatformLeaseLostError);
      expect(snapshotTree(root)).toEqual(before);
      expect(runtime.store.requireCreationProject(project.id)).toEqual(
        expect.objectContaining({ workspaceRefs: project.workspaceRefs }),
      );
    });
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function writeCliWorker() {
  const require = createRequire(import.meta.url);
  const script = path.join(tempDir(), "worker.cjs");
  // Resolve the installed SDK from the repository before writing the worker into os.tmpdir().
  fs.writeFileSync(
    script,
    `
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { Client } = require(${JSON.stringify(require.resolve("@modelcontextprotocol/sdk/client/index.js"))});
const { StdioClientTransport } = require(${JSON.stringify(require.resolve("@modelcontextprotocol/sdk/client/stdio.js"))});

async function run() {
  const { mcpServers } = JSON.parse(fs.readFileSync("mcp-config.json", "utf8"));
  const transport = new StdioClientTransport(mcpServers.videocreator);
  const client = new Client({ name: "hardening-cli-worker", version: "1.0.0" });
  async function call(name, args = {}) {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, JSON.stringify(response.content));
    return JSON.parse(response.content[0].text);
  }
  try {
    await client.connect(transport);
    const contract = await call("worker_get_task_contract");
    assert.equal(contract.task.id, "external-worker");
    assert.equal(contract.attempt.workerPid, process.pid);
    assert.equal(contract.inputArtifacts.length, 1);
    const { id } = contract.inputArtifacts[0];
    const input = await call("worker_read_input_artifact", { artifactId: id });
    assert.equal(input.artifact.id, id);
    assert.equal(input.truncated, false);
    assert.equal(input.content, "declared CLI input");
    const stagedRelativePath = "report.txt";
    await call("worker_stage_output", { stagedRelativePath, contentUtf8: "Read: " + input.content });
    await call("worker_submit_result", {
      summary: "Real worker submission",
      outputs: [{ stagedRelativePath, kind: "report" }],
    });
    console.log("Stored worker PID: " + contract.attempt.workerPid);
  } finally {
    await client.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`,
  );
  return script;
}

function mockGodot(diagnostic: string) {
  const root = tempDir();
  const windows = process.platform === "win32";
  const godotCommand = path.join(root, windows ? "godot.cmd" : "godot.sh");
  const script = windows
    ? `@echo off\r\nif "%~1"=="--version" (\r\n  echo 4.3.stable.official.77dcf97d8\r\n  exit /b 0\r\n)\r\necho ${diagnostic} 1>&2\r\nexit /b 1\r\n`
    : `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo 4.3.stable.official.77dcf97d8\n  exit 0\nfi\necho '${diagnostic}' >&2\nexit 1\n`;
  fs.writeFileSync(godotCommand, script, { mode: 0o755 });
  return { godotCommand, exportTemplatesDir: root, hasDisplaySession: true };
}

describe("platform worker and recovery hardening", () => {
  it("executes a real external worker over the worker-only MCP CLI and verifies its submission", async () => {
    const cliWorkerScript = writeCliWorker();
    await withRuntime(
      async (runtime) => {
        const project = createProject(runtime, ["custom"]);
        const { artifact: input } = runtime.artifacts.registerDirectArtifact({
          projectId: project.id,
          kind: "report",
          filename: "input.txt",
          buffer: Buffer.from("declared CLI input"),
        });
        const worker = task("external-worker", {
          inputArtifacts: [{ artifactId: input.id }],
          checks: [{ checkerId: "core.artifact_integrity", required: true }],
        });
        const plan = createPlan(runtime, project, [worker]);
        const result = await runtime.coordinator.runPlanUntilSettled(plan.id, {
          ...runOptions,
          timeoutMs: 30_000,
        });
        expect(result.tasks, result.tasks[0]?.lastError).toMatchObject([
          { id: worker.id, status: "succeeded" },
        ]);
        expect(result.plan.status).toBe("completed");
        const attempt = runtime.store.listAttempts({ planId: plan.id, taskId: worker.id })[0]!;
        expect(attempt).toMatchObject({
          status: "succeeded",
          inputHashes: { [input.id]: input.sha256 },
        });
        expect(attempt.workerPid).toBeUndefined();
        expect(fs.readFileSync(path.join(attempt.stagingDir, "report.txt"), "utf8")).toBe(
          "Read: declared CLI input",
        );
        expect(fs.readFileSync(attempt.logPath!, "utf8")).toMatch(/Stored worker PID: [1-9]\d*/);
        expect(
          WorkerSubmissionSchema.parse(
            JSON.parse(
              fs.readFileSync(
                path.join(path.dirname(attempt.stagingDir), "submission.json"),
                "utf8",
              ),
            ),
          ),
        ).toMatchObject({
          attemptId: attempt.attemptId,
          taskId: worker.id,
          outputs: [{ stagedRelativePath: "report.txt", kind: "report" }],
        });
        expect(result.checks).toContainEqual(
          expect.objectContaining({
            checkerId: "core.artifact_integrity",
            verdict: "passed",
            blocking: true,
          }),
        );
        expect(result.artifacts).toMatchObject([{ status: "verified", verified: true }]);
        expect(
          fs.readFileSync(runtime.artifacts.resolveCasAbsolutePath(result.artifacts[0]!), "utf8"),
        ).toBe("Read: declared CLI input");
      },
      {
        resolveWorkerCommand: () => ({ command: process.execPath, args: [cliWorkerScript] }),
        getPluginRegistryConfig: () => {
          const baseCfg = loadRootPluginRegistry(repoRoot, { hydrateContext: false }).config;
          return { ...baseCfg, workers: { ...baseCfg.workers, enabled: true } };
        },
      },
    );
  });

  it("serializes overlapping patches from independent runtimes sharing file-backed SQLite", async () => {
    await withRuntime(
      async (rtA) => {
        await withRuntime(
          async (rtB) => {
            const project = createProject(rtA, ["custom"]);
            const ref = workspaceRef(project, "custom");
            const filename = path.join(rtA.dataRoot, ref.rootRelativePath, "workspace.json");
            // Both writes start before either result is awaited, using separate SQLite connections.
            const [first, second] = await Promise.all([
              rtA.workspaces.applyDomainPatch(project.id, customPatch(1, { first: true })),
              rtB.workspaces.applyDomainPatch(project.id, customPatch(1, { second: true })),
            ]);
            expect(first).toMatchObject({ ok: true, newRevision: 2 });
            expect(second).toMatchObject({
              ok: false,
              conflict: { code: "revision_conflict", expectedRevision: 1, actualRevision: 2 },
            });
            const { revision, metadata } = JSON.parse(fs.readFileSync(filename, "utf8"));
            expect(revision).toBe(2);
            expect(metadata).toEqual({ first: true });
            expect(
              workspaceRef(rtB.store.requireCreationProject(project.id), "custom").revision,
            ).toBe(2);
          },
          { ownerId: "runtime-b" },
          rtA.dataRoot,
        );
      },
      { ownerId: "runtime-a" },
    );
  });

  it("recovers a pending commit and restores backed-up workspace files after a simulated crash", async () => {
    await withRuntime(async (rtA) => {
      const project = createProject(rtA, ["custom"]);
      const ref = workspaceRef(project, "custom");
      const root = path.join(rtA.dataRoot, ref.rootRelativePath);
      fs.writeFileSync(path.join(root, "keep.txt"), "pre-crash data");
      const before = snapshotTree(root);
      const commitId = "interrupted-commit";
      const backupRelativePath = snapshotWorkspaceDirectory(
        rtA.dataRoot,
        commitId,
        "custom",
        ref.workspaceId,
        ref.rootRelativePath,
      );
      const now = new Date().toISOString();
      rtA.store.saveWorkspaceCommit({
        commitId,
        projectId: project.id,
        workspaceKind: "custom",
        workspaceId: ref.workspaceId,
        ownerId: "crashed-owner",
        baseRevision: 1,
        targetRevision: 2,
        status: "pending",
        backupRelativePath,
        patchesCount: 1,
        createdAt: now,
        updatedAt: now,
      });
      fs.writeFileSync(
        path.join(root, "workspace.json"),
        JSON.stringify({ revision: 2, metadata: { interrupted: true } }),
      );
      fs.unlinkSync(path.join(root, "keep.txt"));
      fs.writeFileSync(path.join(root, "partial.txt"), "incomplete write");
      await withRuntime(
        async (rtB) => {
          expect(rtB.coordinator.recoverOrphanedState().rolledBackCommitIds).toEqual([commitId]);
          expect(rtA.store.getWorkspaceCommit(commitId)).toMatchObject({ status: "rolled_back" });
          expect(snapshotTree(root)).toEqual(before);
          expect(workspaceRef(rtB.store.requireCreationProject(project.id), "custom")).toEqual(ref);
        },
        {},
        rtA.dataRoot,
      );
    });
  });

  it("aborts a running task when its heartbeat reads cancellation from another SQLite connection", async () => {
    await withRuntime(
      async (rtA) => {
        await withRuntime(
          async (rtB) => {
            const project = createProject(rtA, ["custom"]);
            const slow = task("slow-task", { budget: { timeoutSec: 30 } });
            const plan = createPlan(rtA, project, [slow]);
            const started = deferred();
            let abortReason: unknown;
            // Use the real coordinator loop with a short lease to exercise the real heartbeat promptly.
            const coordinator = new PlatformCoordinator({
              ...rtA,
              ownerId: rtA.coordinator.ownerId,
              leaseTtlSec: 3,
              workerExecutor: ({ signal }) =>
                new Promise<never>((_, reject) => {
                  signal.addEventListener(
                    "abort",
                    () => {
                      abortReason = signal.reason;
                      reject(signal.reason);
                    },
                    { once: true },
                  );
                  started.resolve();
                }),
            });
            try {
              const run = coordinator.runPlanUntilSettled(plan.id, {
                pollMs: 10,
                timeoutMs: 5_000,
              });
              await Promise.race([started.promise, run]);
              expect(rtB.planService.cancelTask(plan.id, slow.id)).toMatchObject({
                wasRunning: true,
                task: { status: "cancelled" },
              });
              const result = await run;
              expect(abortReason).toMatchObject({
                message: "Task cancelled or superseded in another process",
              });
              expect(result.tasks).toMatchObject([{ status: "cancelled" }]);
              expect(rtB.store.listAttempts({ planId: plan.id })).toMatchObject([
                { status: "cancelled" },
              ]);
              expect(rtB.store.listExecutorLeases()).toEqual([]);
              expect(result.artifacts).toEqual([]);
            } finally {
              await coordinator.stop();
            }
          },
          { ownerId: "runtime-b" },
          rtA.dataRoot,
        );
      },
      { ownerId: "runtime-a" },
    );
  });

  it("stalls on producer failure, then supersedes its unaccepted conflict artifact during replanning", async () => {
    await withRuntime(
      async (runtime) => {
        const project = createProject(runtime, ["custom"]);
        const producer = task("bad-producer", {
          writeClaims: [`workspace:custom:${project.id}:custom`],
        });
        const consumer = task("dependent", {
          dependsOn: [producer.id],
          inputArtifacts: [{ artifactId: producer.id, alias: "report" }],
        });
        const plan = createPlan(runtime, project, [producer, consumer]);
        const stalled = await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
        expect(stalled.plan.status).toBe("stalled");
        expect(stalled.tasks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: producer.id, status: "failed" }),
            expect.objectContaining({
              id: consumer.id,
              status: "queued",
              readiness: "blocked",
              blockedByTaskIds: [producer.id],
            }),
          ]),
        );
        expect(stalled.artifacts).toMatchObject([
          { producerTaskId: producer.id, status: "conflict" },
        ]);
        const [old] = stalled.artifacts;
        const replacement = task("replacement");
        const change = runtime.planService.replacePendingPlan(plan.id, {
          tasks: [
            replacement,
            {
              ...consumer,
              dependsOn: [replacement.id],
              inputArtifacts: [{ artifactId: replacement.id, alias: "report" }],
            },
            task("try-old-output", { inputArtifacts: [{ artifactId: old!.id }] }),
          ],
        });
        expect(change).toMatchObject({
          plan: { status: "active", revision: 2 },
          invalidatedTaskIds: [producer.id],
          supersededArtifactIds: [old!.id],
        });
        expect(runtime.artifacts.getArtifact(old!.id)).toMatchObject({ status: "superseded" });
        expect(runtime.artifacts.verifyIntegrity(old!.id).ok).toBe(true);
        const tick = scheduler(runtime).schedulePlanTick(plan.id);
        expect(tick.scheduled.map(({ task }) => task.id)).toEqual([replacement.id]);
        expect(tick.skipped).toContainEqual({
          taskId: "try-old-output",
          reason: `input_artifact_unavailable:${old!.id}`,
        });
        for (const { attempt } of tick.scheduled)
          runtime.claims.releaseAttempt(attempt.attemptId, attempt.ownerId);
      },
      {
        workerExecutor: async (context) =>
          stagedReport(context, [customPatch(99, { stale: true })]),
      },
    );
  });

  it.each([
    {
      diagnostic: "ERROR: Cannot open display / Unable to initialize Video driver",
      verdict: "unavailable",
    },
    { diagnostic: "SCRIPT ERROR: Capture scene failed", verdict: "failed" },
  ])(
    "reports Godot visual capture as $verdict for $diagnostic",
    async ({ diagnostic, verdict }) => {
      await withRuntime(
        async (runtime) => {
          const project = createProject(runtime, ["game"]);
          const plan = createPlan(runtime, project, [scaffold()]);
          const result = await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
          expect(result.plan.status).toBe("completed");
          const record = runtime.store.getTask(plan.id, "scaffold")!;
          const attempt = runtime.store.listAttempts({ planId: plan.id, taskId: record.id })[0]!;
          const adapter = runtime.adapters.resolveForTask(record)!;
          const check = await adapter.runCheck!({
            checkerId: "game.godot.visual_capture",
            project,
            task: record,
            attempt,
          });
          expect(check).toMatchObject({ verdict, summary: expect.stringContaining(diagnostic) });
          if (verdict === "failed") expect(check.metrics).toMatchObject({ exitCode: 1 });
        },
        { godotProbeOptions: mockGodot(diagnostic) },
      );
    },
  );

  it("launches a detached background coordinator daemon that completes an active plan after caller closes and exits on idle", async () => {
    const dataRoot = tempDir();
    const videoWorkspace = new VideoWorkspace(dataRoot);
    const runtime = createDefaultPlatformRuntime({
      repoRoot,
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
      qcVerifier: new QcVerifier(videoWorkspace),
    });
    let daemonPid: number | undefined;
    let planId = "";
    let projectId = "";
    try {
      try {
        const project = createProject(runtime, ["modeling"]);
        projectId = project.id;
        const plan = createPlan(runtime, project, [
          {
            id: "daemon-glb",
            title: "Daemon procedural GLB",
            objective: "Generate a verified GLB from the detached daemon",
            workspaceKind: "modeling",
            capability: "modeling.generate_glb",
            parameters: { source: "procedural" },
            outputSpec: { kind: "model_3d", autoAccept: true },
            checks: [{ checkerId: "modeling.glb_verify", required: true }],
          },
        ]);
        planId = plan.id;
        const launch = await runtime.coordinator.ensureBackgroundCoordinator({
          detach: true,
          idleTimeoutMs: 1_200,
        });
        daemonPid = launch.pid;
        expect(launch.mode).toBe("detached_daemon");
        expect(launch.pid).toBeGreaterThan(0);
        expect(launch.holder).toMatchObject({ pid: launch.pid });
      } finally {
        await runtime.close();
      }

      const observer = new PlatformStore(dataRoot);
      try {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (observer.getPlan(planId)?.status === "completed") break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(observer.getPlan(planId)?.status).toBe("completed");
        expect(observer.getTask(planId, "daemon-glb")?.status).toBe("succeeded");
        expect(observer.listArtifacts({ projectId })).toContainEqual(
          expect.objectContaining({
            producerTaskId: "daemon-glb",
            kind: "model_3d",
            status: "accepted",
            verified: true,
          }),
        );

        // Verify the detached daemon exits cleanly on idle and releases its singleton lease.
        const exitDeadline = Date.now() + 10_000;
        while (Date.now() < exitDeadline) {
          if (
            observer.getCoordinatorLease() === undefined &&
            daemonPid !== undefined &&
            !isProcessAlive(daemonPid)
          ) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(observer.getCoordinatorLease()).toBeUndefined();
        expect(daemonPid !== undefined && isProcessAlive(daemonPid)).toBe(false);
      } finally {
        observer.close();
      }
    } finally {
      if (daemonPid !== undefined && isProcessAlive(daemonPid)) terminateProcessTree(daemonPid);
    }
  }, 35_000);
});

async function connectControlMcp(dataRoot: string) {
  const { server, platform } = createControlMcpServer({
    dataRoot,
    repoRoot,
  });
  const client = new Client({ name: "platform-hardening", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  async function close() {
    try {
      await client.close();
    } finally {
      try {
        await server.close();
      } finally {
        await platform.close();
      }
    }
  }
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return { client, platform, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function callControl<T>(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  if (!Array.isArray(result.content) || result.content[0]?.type !== "text") {
    throw new Error(`Expected JSON text from ${name}`);
  }
  return JSON.parse(result.content[0].text) as T;
}

function snapshotTreeWithMtimes(root: string) {
  const entries = snapshotTree(root);
  const mtimes = new Map(
    ["", ...entries.keys()].map((relative) => [
      relative,
      fs.statSync(path.join(root, relative), { bigint: true }).mtimeNs,
    ]),
  );
  return { entries, mtimes };
}

describe("platform audit closure", () => {
  it("keeps formal modeling and video workspaces intact until the batch check resolves", async () => {
    await withRuntime(async (runtime, videoWorkspace) => {
      const project = createProject(runtime, ["modeling", "video"]);
      const model = workspaceRef(project, "modeling");
      const video = workspaceRef(project, "video");
      const storyboard = videoWorkspace.loadProject(video.workspaceId).storyboard;
      const workspaces = [model, video].map((ref) => {
        const root = path.join(runtime.dataRoot, ref.rootRelativePath);
        return {
          key: `${ref.kind}:${ref.workspaceId}`,
          root,
          before: snapshotTreeWithMtimes(root),
        };
      });
      const candidates = new Map<
        string,
        { root: string; entries: ReturnType<typeof snapshotTree> }
      >();
      const preCommitCheck = vi.fn(async (roots: Record<string, string>) => {
        for (const { key, root, before } of workspaces) {
          expect(snapshotTreeWithMtimes(root)).toEqual(before);
          const candidateRoot = roots[key];
          if (!candidateRoot) throw new Error(`Missing candidate root for ${key}`);
          expect(path.relative(root, candidateRoot)).not.toBe("");
          candidates.set(key, { root: candidateRoot, entries: snapshotTree(candidateRoot) });
        }
        expect(
          JSON.parse(
            fs.readFileSync(
              path.join(roots[`modeling:${model.workspaceId}`]!, "scene.json"),
              "utf8",
            ),
          ),
        ).toMatchObject({
          revision: model.revision + 1,
          renderSettings: { samples: 37 },
        });
        expect(
          JSON.parse(
            fs.readFileSync(
              path.join(roots[`video:${video.workspaceId}`]!, "storyboard.json"),
              "utf8",
            ),
          ),
        ).toMatchObject({ title: "Verified candidate" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        for (const { root, before } of workspaces) {
          expect(snapshotTreeWithMtimes(root)).toEqual(before);
        }
      });
      const result = await runtime.workspaces.applyDomainPatchBatch({
        projectId: project.id,
        patches: [
          {
            workspaceKind: "modeling",
            workspaceId: model.workspaceId,
            baseRevision: model.revision,
            patchKind: "modeling_scene_patch",
            payload: { renderSettings: { samples: 37 } },
            summary: "Change render samples",
          },
          {
            workspaceKind: "video",
            workspaceId: video.workspaceId,
            baseRevision: video.revision,
            patchKind: "storyboard_patch",
            payload: { storyboard: { ...storyboard, title: "Verified candidate" } },
            summary: "Change storyboard title",
          },
        ],
        preCommitCheck,
      });
      expect(preCommitCheck).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        ok: true,
        results: [{ newRevision: model.revision + 1 }, { newRevision: video.revision + 1 }],
      });
      for (const { key, root } of workspaces) {
        const candidate = candidates.get(key)!;
        expect(snapshotTree(root)).toEqual(candidate.entries);
        expect(fs.existsSync(candidate.root)).toBe(false);
      }
    });
  });

  it("starts a detached MCP coordinator by default and finishes the plan after disconnect", async () => {
    const dataRoot = tempDir();
    const conn = await connectControlMcp(dataRoot);
    let pid: number | undefined;
    try {
      const tick = vi.spyOn(conn.platform.coordinator, "tick");
      const model = proceduralModel();
      let projectId: string;
      let planId: string;
      let launch: {
        background: { mode: string; pid: number; holder: { pid: number; ownerId: string } };
        launchedAttemptIds: string[];
      };
      try {
        const { project } = await callControl<{ project: CreationProject }>(
          conn.client,
          "creation_project",
          {
            action: "create",
            projectId: "mcp-daemon",
            name: "Detached MCP plan",
            goal: "Generate and accept a procedural GLB",
            workspaceKinds: ["modeling"],
          },
        );
        projectId = project.id;
        const { plan } = await callControl<{ plan: Plan }>(conn.client, "plan_manage", {
          action: "create",
          projectId,
          title: "Detached GLB generation",
          tasks: [{ ...model, outputSpec: { kind: "model_3d", autoAccept: true } }],
        });
        planId = plan.id;
        expect(plan.status).toBe("draft");
        launch = await callControl(conn.client, "run_control", { action: "start", planId });
        pid = launch.background.pid;
      } finally {
        await conn.close();
      }
      expect(["detached_daemon", "existing_lease"]).toContain(launch.background.mode);
      expect(pid).toBeGreaterThan(0);
      expect(pid).not.toBe(process.pid);
      expect(launch.background.holder).toMatchObject({ pid, ownerId: expect.stringMatching(/\S/) });
      expect(launch.launchedAttemptIds).toEqual([]);
      expect(tick).not.toHaveBeenCalled();

      const observer = new PlatformStore(dataRoot);
      try {
        await expect
          .poll(() => observer.getPlan(planId)?.status, { timeout: 15_000, interval: 100 })
          .toBe("completed");
        expect(observer.getTask(planId, model.id)?.status).toBe("succeeded");
        expect(observer.listArtifacts({ projectId })).toMatchObject([
          { producerTaskId: model.id, kind: "model_3d", status: "accepted", verified: true },
        ]);
        expect(observer.listCheckResults({ planId })).toContainEqual(
          expect.objectContaining({
            checkerId: "modeling.glb_verify",
            verdict: "passed",
            blocking: true,
          }),
        );
        await expect
          .poll(() => ({ lease: observer.getCoordinatorLease(), alive: isProcessAlive(pid!) }), {
            timeout: 40_000,
            interval: 100,
          })
          .toEqual({ lease: undefined, alive: false });
      } finally {
        observer.close();
      }
    } finally {
      if (pid !== undefined && isProcessAlive(pid)) terminateProcessTree(pid);
    }
  }, 70_000);

  it("terminates a cross-process local worker immediately and reports remote cancellation", async () => {
    await withRuntime(async (rtOwner) => {
      const local = task("local-worker");
      const remote = task("remote-worker");
      const project = createProject(rtOwner, ["custom"]);
      const plan = createPlan(rtOwner, project, [local, remote]);
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: "ignore",
      });
      try {
        await once(child, "spawn");
        const pid = child.pid!;
        for (const [entry, hostname, workerPid] of [
          [local, os.hostname(), pid],
          [remote, "remote-host-99", 999999],
        ] as const) {
          const attemptId = `${entry.id}-attempt`;
          const now = new Date().toISOString();
          rtOwner.store.saveTask({
            ...rtOwner.store.getTask(plan.id, entry.id)!,
            status: "running",
            activeAttemptId: attemptId,
            attemptCount: 1,
            updatedAt: now,
          });
          rtOwner.store.saveAttempt({
            attemptId,
            planId: plan.id,
            projectId: project.id,
            taskId: entry.id,
            planRevision: plan.revision,
            attemptNumber: 1,
            ownerId: `${hostname}-other-coord`,
            ownerHostname: hostname,
            workerPid,
            executorId: "codex",
            stagingDir: rtOwner.dataRoot,
            status: "running",
            inputHashes: {},
            outputArtifactIds: [],
            checkIds: [],
            summary: "",
            startedAt: now,
            selectionReasons: [],
          });
        }
        await withRuntime(
          async (rtCancel) => {
            expect(isProcessAlive(pid)).toBe(true);
            const start = performance.now();
            expect(
              await rtCancel.coordinator.cancelTask(plan.id, local.id, "user cancelled"),
            ).toMatchObject({
              task: { status: "cancelled" },
              abortedInFlight: false,
              terminatedLocalWorkerPids: [pid],
            });
            await expect
              .poll(() => isProcessAlive(pid), { timeout: 2_000, interval: 20 })
              .toBe(false);
            expect(performance.now() - start).toBeLessThan(2_000);
            expect(
              await rtCancel.coordinator.cancelTask(plan.id, remote.id, "user cancelled"),
            ).toMatchObject({
              task: { status: "cancelled" },
              terminatedLocalWorkerPids: [],
              remoteCancellationNote: expect.stringMatching(/heartbeat.*lease expiry/i),
            });
          },
          { ownerId: "cancelling-coordinator" },
          rtOwner.dataRoot,
        );
      } finally {
        if (child.pid !== undefined && isProcessAlive(child.pid)) terminateProcessTree(child.pid);
      }
    });
  });

  it("reports enforced and advisory budgets consistently across MCP tool and resource", async () => {
    const conn = await connectControlMcp(tempDir());
    try {
      const expected = {
        enforced: ["timeoutSec", "maxAttempts", "maxOutputBytes"],
        advisory: ["maxMemoryMb"],
      };
      const tool = await callControl<{ budgets: unknown }>(conn.client, "platform_capabilities");
      expect(tool.budgets).toEqual(expected);
      const { contents } = await conn.client.readResource({
        uri: "videocreator://platform-capabilities",
      });
      const resource = contents[0];
      if (!resource || !("text" in resource))
        throw new Error("Expected a JSON capability resource");
      expect(JSON.parse(resource.text).budgets).toEqual(expected);
    } finally {
      await conn.close();
    }
  });

  it("isolates default Codex and Claude workers and removes Windows Store aliases from their PATH", async () => {
    await withRuntime(async (runtime) => {
      const project = createProject(runtime, ["custom"]);
      const plan = createPlan(runtime, project, [task("cli-worker")]);
      const [unit] = scheduler(runtime).schedulePlanTick(plan.id).scheduled;
      if (!unit) throw new Error("Expected a scheduled worker");
      const bundle = buildTaskAttemptBundle({
        repoRoot,
        dataRoot: runtime.dataRoot,
        project,
        plan,
        task: unit.task,
        attempt: unit.attempt,
        resolvedInputs: {},
        artifactRegistry: runtime.artifacts,
      });
      const configRoot = tempDir();
      fs.writeFileSync(
        path.join(configRoot, "config.toml"),
        [
          "[mcp_servers.unrelated]",
          'command = "example"',
          '[mcp_servers."extra.tools"]',
          'command = "example"',
          "[mcp_servers.videocreator_worker]",
          'command = "example"',
        ].join("\n"),
      );
      const command = (executorId: string) =>
        buildDefaultCliWorkerCommand(
          {
            ...unit,
            task: {
              ...unit.task,
              executorPolicy: { ...unit.task.executorPolicy, executorId, effort: "ultra" },
            },
          },
          bundle,
        );
      const workerTools = [
        "worker_get_task_contract",
        "worker_read_input_artifact",
        "worker_stage_output",
        "worker_submit_result",
      ];
      expect([...PLATFORM_WORKER_TOOLS].sort()).toEqual([...workerTools].sort());
      vi.stubEnv("CODEX_HOME", configRoot);
      try {
        const codex = command("codex");
        try {
          expect(codex.command).toBe("codex");
          expect(codex.args).toEqual(
            expect.arrayContaining(["--ephemeral", "--skip-git-repo-check", "--json"]),
          );
          expect(codex.args[codex.args.indexOf("-s") + 1]).toBe("workspace-write");
          const profileName = codex.args[codex.args.indexOf("-p") + 1]!;
          expect(profileName).toMatch(/^agentforge-worker-[a-f0-9]{10}$/);
          expect(codex.args).not.toContain('approval_policy="never"');
          const profilePath = path.join(configRoot, `${profileName}.config.toml`);
          const profileToml = fs.readFileSync(profilePath, "utf8");
          expect(profileToml).toContain('approval_policy = "never"');
          expect(profileToml).toContain("memories = false");
          expect(profileToml).toContain("omit_skill_descriptions = true");
          expect(profileToml).toContain("[mcp_servers.unrelated]\nenabled = false");
          expect(profileToml).toContain('[mcp_servers."extra.tools"]\nenabled = false');
          expect(profileToml).toContain("[mcp_servers.videocreator_worker]\nenabled = true");
          for (const name of workerTools) {
            expect(profileToml).toContain(
              `[mcp_servers.videocreator_worker.tools.${name}]\napproval_mode = "approve"`,
            );
          }
          expect(profileToml).not.toContain("[mcp_servers.videocreator_worker]\nenabled = false");
        } finally {
          codex.cleanup?.();
        }
      } finally {
        vi.unstubAllEnvs();
      }
      const claude = command("claude");
      expect(claude.command).toBe("claude");
      expect(claude.args).toEqual(
        expect.arrayContaining([
          "-p",
          "--no-session-persistence",
          "--disable-slash-commands",
          "--strict-mcp-config",
          "--verbose",
        ]),
      );
      for (const [flag, value] of Object.entries({
        "--output-format": "stream-json",
        "--mcp-config": path.join(bundle.workDir, "claude-mcp-config.json"),
        "--tools": "",
        "--permission-mode": "dontAsk",
        "--effort": "max",
      })) {
        expect(claude.args).toContain(flag);
        expect(claude.args[claude.args.indexOf(flag) + 1]).toBe(value);
      }
      expect(claude.args).toContain("--allowedTools");
      expect(claude.args[claude.args.indexOf("--allowedTools") + 1]?.split(",").sort()).toEqual(
        workerTools.map((name) => `mcp__videocreator__${name}`).sort(),
      );

      if (process.platform === "win32") {
        const env = sanitizeWorkerEnv({
          PATH: 'tools;"packages\\WindowsApps\\aliases";tools\\windowsapps;bin',
        });
        const pathEntries = Object.entries(env).filter(([key]) => key.toUpperCase() === "PATH");
        expect(pathEntries.map(([, value]) => value)).toEqual(["tools;bin"]);
      }
    });
  });
});
