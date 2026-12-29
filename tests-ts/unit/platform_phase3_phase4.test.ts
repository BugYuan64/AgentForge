import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControlMcpServer } from "../../adapters/controlMcp.js";
import {
  createDefaultPlatformRuntime,
  GameDomainAdapter,
  type GodotProbeOptions,
  gameResourceSets,
  probeGodotEnvironment,
} from "../../adapters/index.js";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { createGatewayMcpServer } from "../../gateway/src/server.js";
import { loadRootPluginRegistry } from "../../platform/config/index.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import {
  type Artifact,
  type CreationProject,
  CreationProjectSchema,
  type DeliverableSpec,
  type DomainPatchOperation,
  type Plan,
  type PlanTaskInput,
  WorkerSubmissionSchema,
} from "../../platform/contracts/index.js";
import { sha256Buffer } from "../../platform/core/hash.js";
import { PLATFORM_CONTROL_TOOLS, PLATFORM_WORKER_TOOLS } from "../../platform/mcp/index.js";
import type { TaskScopeContext } from "../../platform/mcp/policy.js";
import { createStandaloneWorkerMcpServer } from "../../platform/mcp/workerCli.js";
import type {
  ExternalWorkerExecutor,
  PlatformRuntime,
} from "../../platform/orchestration/index.js";
import { ResourceSetRegistry } from "../../platform/orchestration/resourceSetRegistry.js";

const repoRoot = process.cwd();
const tempDirs: string[] = [];
const runOptions = { pollMs: 10, timeoutMs: 5_000 };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function tempDir() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "vc-phase34-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function withRuntime(
  test: (runtime: PlatformRuntime, videoWorkspace: VideoWorkspace) => Promise<void>,
  options: Pick<
    Parameters<typeof createDefaultPlatformRuntime>[0],
    "workerExecutor" | "godotProbeOptions" | "executorLimits" | "getPluginRegistryConfig"
  > = {},
) {
  const dataRoot = tempDir();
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

async function withServer(
  server: { connect: (t: InMemoryTransport) => Promise<void>; close: () => Promise<void> },
  test: (client: Client) => Promise<void>,
) {
  const client = new Client({ name: "phase34-acceptance", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await test(client);
  } finally {
    try {
      await client.close();
    } finally {
      await server.close();
    }
  }
}

async function withWorkerMcp(
  options: { dataRoot: string; taskScope: TaskScopeContext },
  test: (client: Client) => Promise<void>,
) {
  const { server } = createStandaloneWorkerMcpServer(options);
  await withServer(server, test);
}

async function withControlMcp(
  options: { repoRoot: string; dataRoot: string },
  test: (client: Client) => Promise<void>,
) {
  const { server } = createControlMcpServer(options);
  await withServer(server, test);
}

async function callJson<T>(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  const content = result.content;
  if (!Array.isArray(content) || content[0]?.type !== "text") {
    throw new Error(`Expected a JSON text response from ${name}`);
  }
  return JSON.parse(content[0].text) as T;
}

async function expectTools(client: Client, expected: readonly string[]) {
  const { tools, nextCursor } = await client.listTools();
  expect(nextCursor).toBeUndefined();
  expect(tools.map(({ name }) => name).sort()).toEqual([...expected].sort());
}

function createProject(
  runtime: PlatformRuntime,
  input: Pick<CreationProject, "id" | "workspaceKinds"> & {
    deliverables?: Pick<DeliverableSpec, "id" | "title" | "kind">[];
  },
) {
  const now = new Date().toISOString();
  return runtime.workspaces.ensureProjectWorkspaces(
    CreationProjectSchema.parse({
      name: "Phase 3 and 4 acceptance",
      goal: "Verify platform orchestration across domains",
      createdAt: now,
      updatedAt: now,
      ...input,
    }),
  );
}

function createPlan(runtime: PlatformRuntime, project: CreationProject, tasks: PlanTaskInput[]) {
  return runtime.planService.createPlan({
    projectId: project.id,
    title: "Acceptance plan",
    activate: true,
    tasks,
  }).plan;
}

function workerTask(id: string, overrides: Partial<PlanTaskInput> = {}): PlanTaskInput {
  return {
    id,
    title: id,
    objective: `Produce the ${id} output`,
    workspaceKind: "modeling",
    capability: "modeling.generate_glb",
    executorPolicy: { mode: "worker" },
    outputSpec: { kind: "report" },
    ...overrides,
  };
}

function stagedResult(
  { unit, bundle }: Parameters<ExternalWorkerExecutor>[0],
  patches: DomainPatchOperation[] = [],
) {
  const filename = `${unit.task.id}.txt`;
  fs.writeFileSync(path.join(bundle.stagingDir, filename), unit.task.id);
  return {
    submission: WorkerSubmissionSchema.parse({
      taskId: unit.task.id,
      attemptId: unit.attempt.attemptId,
      outputs: [{ stagedRelativePath: filename, kind: unit.task.outputSpec.kind }],
      patches,
    }),
  };
}

function modelingPatch(workspaceId: string, modelId: string): DomainPatchOperation {
  return {
    workspaceKind: "modeling",
    workspaceId,
    patchKind: "modeling_scene_patch",
    baseRevision: 1,
    payload: { models: { [modelId]: { relativePath: `models/${modelId}.glb` } } },
    summary: `Register ${modelId}`,
  };
}

function proceduralTask(id: string, outputSpec: PlanTaskInput["outputSpec"]): PlanTaskInput {
  return {
    id,
    title: "Build a procedural GLB",
    objective: "Generate a portable GLB model",
    workspaceKind: "modeling",
    capability: "modeling.generate_glb",
    parameters: { source: "procedural", outputFilename: "hero.glb", modelKey: "hero" },
    outputSpec,
  };
}

function readJson(filename: string): unknown {
  return JSON.parse(fs.readFileSync(filename, "utf8"));
}

describe("Phase 3 orchestration and MCP", () => {
  it("scopes worker tools, input artifacts, staging writes, and result submission", async () => {
    await withRuntime(async (runtime) => {
      const { artifacts, store } = runtime;
      const project = createProject(runtime, {
        id: "worker-project",
        workspaceKinds: ["modeling"],
      });
      const other = createProject(runtime, { id: "other-project", workspaceKinds: ["modeling"] });
      const input = (projectId: string, content: string) =>
        artifacts.registerDirectArtifact({
          projectId,
          kind: "report",
          filename: `${content}.txt`,
          buffer: Buffer.from(content),
        }).artifact;
      const allowed = input(project.id, "declared");
      const undeclared = input(project.id, "undeclared");
      const foreign = input(other.id, "foreign");
      const task = workerTask("scoped-worker", { inputArtifacts: [{ artifactId: allowed.id }] });
      const plan = createPlan(runtime, project, [task]);
      const workDir = path.join(runtime.dataRoot, "worker-attempt");
      const stagingDir = path.join(workDir, "staging");
      fs.mkdirSync(stagingDir, { recursive: true });
      const attempt = store.saveAttempt({
        attemptId: "scoped-attempt",
        projectId: project.id,
        planId: plan.id,
        taskId: task.id,
        planRevision: plan.revision,
        attemptNumber: 1,
        ownerId: "test-worker",
        executorId: "worker",
        inputHashes: { [allowed.id]: allowed.sha256 },
        stagingDir,
        status: "running",
        startedAt: new Date().toISOString(),
        outputArtifactIds: [],
        checkIds: [],
        summary: "",
        selectionReasons: [],
      });
      await withWorkerMcp(
        {
          dataRoot: runtime.dataRoot,
          taskScope: {
            projectId: project.id,
            planId: plan.id,
            taskId: task.id,
            attemptId: attempt.attemptId,
            capabilities: [task.capability],
            // Include the foreign ID to exercise the project boundary independently.
            allowedInputArtifactIds: [allowed.id, foreign.id],
            stagingDir,
          },
        },
        async (client) => {
          expect(PLATFORM_WORKER_TOOLS).toHaveLength(4);
          await expectTools(client, PLATFORM_WORKER_TOOLS);
          expect(await callJson(client, "worker_get_task_contract")).toMatchObject({
            task: { id: task.id },
            attempt: { attemptId: attempt.attemptId },
            inputArtifacts: [{ id: allowed.id, sha256: allowed.sha256 }],
          });
          expect(
            await callJson(client, "worker_read_input_artifact", { artifactId: allowed.id }),
          ).toMatchObject({
            artifact: { id: allowed.id, sha256: allowed.sha256 },
            content: "declared",
            truncated: false,
          });
          for (const artifactId of [undeclared.id, foreign.id]) {
            expect(
              await client.callTool({
                name: "worker_read_input_artifact",
                arguments: { artifactId },
              }),
            ).toMatchObject({ isError: true });
          }

          const absoluteEscape = path.join(workDir, "absolute-escape.txt");
          for (const stagedRelativePath of ["../escape.txt", absoluteEscape]) {
            expect(
              await client.callTool({
                name: "worker_stage_output",
                arguments: { stagedRelativePath, contentUtf8: "escape" },
              }),
            ).toMatchObject({ isError: true });
          }
          expect(fs.existsSync(absoluteEscape)).toBe(false);
          expect(fs.existsSync(path.join(workDir, "escape.txt"))).toBe(false);

          const stagedRelativePath = "reports/result.txt";
          const stagedFile = path.join(stagingDir, stagedRelativePath);
          expect(
            await callJson(client, "worker_stage_output", {
              stagedRelativePath,
              contentUtf8: "worker result",
            }),
          ).toMatchObject({ absolutePath: stagedFile, sha256: sha256Buffer("worker result") });
          expect(fs.readFileSync(stagedFile, "utf8")).toBe("worker result");
          const summary = "Scoped worker result";
          const submissionPath = path.join(workDir, "submission.json");
          expect(
            await callJson(client, "worker_submit_result", {
              summary,
              outputs: [{ stagedRelativePath, kind: "report" }],
            }),
          ).toEqual({
            attemptId: attempt.attemptId,
            taskId: task.id,
            submissionPath,
            outputCount: 1,
          });
          expect(WorkerSubmissionSchema.parse(readJson(submissionPath))).toEqual({
            attemptId: attempt.attemptId,
            taskId: task.id,
            summary,
            outputs: [{ stagedRelativePath, kind: "report", metadata: {} }],
            patches: [],
            selfChecks: [],
          });
        },
      );
    });
  });

  it("runs disjoint modeling workers concurrently and preserves both workspace writes and CAS outputs", async () => {
    const started = new Set<string>();
    const bothStarted = deferred();
    const release = deferred();
    const modelIds = { "model-a": "hero-a", "model-b": "hero-b" };
    await withRuntime(
      async (runtime) => {
        const project = createProject(runtime, {
          id: "parallel-project",
          workspaceKinds: ["modeling"],
        });
        const tasks = Object.entries(modelIds).map(([id, modelId]) =>
          workerTask(id, { workspaceId: modelId, writeClaims: [`model:${modelId}`] }),
        );
        const plan = createPlan(runtime, project, tasks);
        const run = runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
        try {
          await Promise.race([bothStarted.promise, run]);
          expect([...started].sort()).toEqual(["model-a", "model-b"]);
          for (const { id } of tasks)
            expect(runtime.store.getTask(plan.id, id)?.status).toBe("running");
        } finally {
          release.resolve();
          await run;
        }
        const result = await run;
        expect(result.plan.status).toBe("completed");
        expect(result.tasks.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
        expect(result.artifacts).toHaveLength(2);
        for (const [id, modelId] of Object.entries(modelIds)) {
          const artifact = result.artifacts.find(({ producerTaskId }) => producerTaskId === id);
          const ref = runtime.store
            .requireCreationProject(project.id)
            .workspaceRefs.find(
              ({ kind, workspaceId }) => kind === "modeling" && workspaceId === modelId,
            );
          expect(artifact).toBeDefined();
          expect(ref).toBeDefined();
          if (!artifact || !ref) throw new Error(`Missing output for ${id}`);
          expect(artifact.sha256).toBe(sha256Buffer(id));
          expect(runtime.artifacts.verifyIntegrity(artifact.id).ok).toBe(true);
          expect(fs.readFileSync(runtime.artifacts.resolveCasAbsolutePath(artifact), "utf8")).toBe(
            id,
          );
          expect(
            readJson(path.join(runtime.dataRoot, ref.rootRelativePath, "scene.json")),
          ).toMatchObject({
            revision: 2,
            models: { [modelId]: { relativePath: `models/${modelId}.glb` } },
          });
        }
        expect(new Set(result.artifacts.map(({ id }) => id)).size).toBe(2);
        expect(new Set(result.artifacts.map(({ casRelativePath }) => casRelativePath)).size).toBe(
          2,
        );
      },
      {
        executorLimits: { worker: 2 },
        workerExecutor: async (context) => {
          const { id, workspaceId } = context.unit.task;
          if (!workspaceId) throw new Error(`Missing workspace for ${id}`);
          started.add(id);
          if (started.size === 2) bothStarted.resolve();
          await release.promise;
          return stagedResult(context, [modelingPatch(workspaceId, workspaceId)]);
        },
      },
    );
  });

  it("records a structured stale-patch conflict and preserves the candidate artifact as conflict", async () => {
    await withRuntime(
      async (runtime) => {
        const project = createProject(runtime, {
          id: "stale-project",
          workspaceKinds: ["modeling"],
        });
        expect(
          await runtime.workspaces.applyDomainPatch(
            project.id,
            modelingPatch("modeling", "current"),
          ),
        ).toMatchObject({ ok: true, newRevision: 2 });
        const plan = createPlan(runtime, project, [workerTask("stale-worker")]);
        const result = await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
        expect(result.plan.status).toBe("stalled");
        expect(result.tasks).toMatchObject([{ id: "stale-worker", status: "failed" }]);
        expect(result.artifacts).toMatchObject([
          { producerTaskId: "stale-worker", status: "conflict", verified: false },
        ]);
        expect(
          runtime.store.listPlatformEvents({ planId: plan.id, taskId: "stale-worker" }),
        ).toContainEqual(
          expect.objectContaining({
            type: "task.patch_conflict",
            payload: expect.objectContaining({
              conflict: expect.objectContaining({
                code: "revision_conflict",
                workspaceKind: "modeling",
                workspaceId: "modeling",
                expectedRevision: 1,
                actualRevision: 2,
              }),
              rolledBack: true,
              candidateArtifactIds: [result.artifacts[0]!.id],
            }),
          }),
        );
        expect(runtime.workspaces.get("modeling")?.getRevision(project, "modeling")).toBe(2);
      },
      {
        workerExecutor: async (context) =>
          stagedResult(context, [modelingPatch("modeling", "stale")]),
      },
    );
  });

  it("derives blocked readiness from failure and unblocks the queued dependent after replanning", async () => {
    await withRuntime(
      async (runtime) => {
        const project = createProject(runtime, {
          id: "retry-project",
          workspaceKinds: ["modeling"],
        });
        const first = workerTask("step-1", { parameters: { fail: true } });
        const second = workerTask("step-2", { dependsOn: [first.id] });
        const plan = createPlan(runtime, project, [first, second]);
        await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
        expect(runtime.store.getTask(plan.id, first.id)).toMatchObject({
          status: "failed",
          lastError: "Expected step-1 failure",
        });
        expect(runtime.store.getTask(plan.id, second.id)).toMatchObject({
          status: "queued",
          attemptCount: 0,
        });
        const dependent = () =>
          runtime.planService.getPlanView(plan.id).tasks.find(({ id }) => id === second.id);
        expect(dependent()).toMatchObject({ readiness: "blocked", blockedByTaskIds: [first.id] });

        runtime.planService.replacePendingPlan(plan.id, {
          tasks: [{ ...first, parameters: { fail: false } }, second],
        });
        expect(dependent()).toMatchObject({
          status: "queued",
          readiness: "waiting",
          waitingOnTaskIds: [first.id],
          blockedByTaskIds: [],
        });
        const result = await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
        expect(result.tasks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: first.id, status: "succeeded", planRevision: 2 }),
            expect.objectContaining({ id: second.id, status: "succeeded", planRevision: 2 }),
          ]),
        );
      },
      {
        workerExecutor: async (context) => {
          if (context.unit.task.parameters.fail) throw new Error("Expected step-1 failure");
          return stagedResult(context);
        },
      },
    );
  });

  it("preserves late superseded output in CAS and refuses its acceptance after replanning", async () => {
    const entered = deferred();
    const release = deferred();
    await withRuntime(
      async (runtime) => {
        const project = createProject(runtime, {
          id: "replan-project",
          workspaceKinds: ["modeling"],
        });
        const plan = createPlan(runtime, project, [
          workerTask("slow-a", { outputSpec: { kind: "report", autoAccept: true } }),
        ]);
        const run = runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
        try {
          await Promise.race([entered.promise, run]);
          expect(runtime.store.getTask(plan.id, "slow-a")?.status).toBe("running");
          const change = runtime.planService.replacePendingPlan(plan.id, {
            tasks: [workerTask("fast-b")],
          });
          expect(change.supersededTaskIds).toEqual(["slow-a"]);
          expect(runtime.store.getTask(plan.id, "slow-a")?.status).toBe("superseded");
          expect(change.plan.revision).toBe(2);
        } finally {
          release.resolve();
          await run;
        }
        const result = await run;
        const late = result.artifacts.find(({ producerTaskId }) => producerTaskId === "slow-a");
        if (!late) throw new Error("The superseded attempt did not preserve its output");
        expect(late).toMatchObject({
          status: "superseded",
          planRevision: 1,
          sha256: sha256Buffer("slow-a"),
        });
        expect(runtime.artifacts.verifyIntegrity(late.id).ok).toBe(true);
        expect(fs.readFileSync(runtime.artifacts.resolveCasAbsolutePath(late), "utf8")).toBe(
          "slow-a",
        );
        expect(() => runtime.artifacts.acceptArtifact(late.id)).toThrow(/superseded/i);
        expect(runtime.artifacts.getArtifact(late.id)?.status).toBe("superseded");
        expect(runtime.store.listAttempts({ planId: plan.id, taskId: "slow-a" })).toMatchObject([
          { status: "superseded", outputArtifactIds: [late.id] },
        ]);
        expect(result.tasks).toContainEqual(
          expect.objectContaining({
            id: "fast-b",
            status: "succeeded",
            planRevision: 2,
          }),
        );
        expect(result.artifacts).toContainEqual(
          expect.objectContaining({
            producerTaskId: "fast-b",
            planRevision: 2,
          }),
        );
      },
      {
        workerExecutor: async (context) => {
          if (context.unit.task.id === "slow-a") {
            entered.resolve();
            await release.promise;
          }
          return stagedResult(context);
        },
      },
    );
  });

  it("exposes exact standalone domain/gateway/control MCP surfaces and drives a plan over control MCP", async () => {
    const dataRoot = tempDir();
    const controlTools = [...PLATFORM_CONTROL_TOOLS, "get_server_info", "preflight_check"];
    expect(PLATFORM_CONTROL_TOOLS).toHaveLength(6);

    const media = createMediaMcpServer({ repoRoot, dataRoot });
    await withServer(media.server, async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(15);
    });
    const modeling = createModelingMcpServer({ repoRoot, dataRoot });
    await withServer(modeling.server, async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(11);
    });
    const game = createGameMcpServer({ repoRoot, dataRoot });
    await withServer(game.server, async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(10);
    });
    const gateway = createGatewayMcpServer({ repoRoot });
    await withServer(gateway.server, async (client) => {
      await expectTools(client, [
        "domain_discover",
        "domain_call",
        "domain_resource",
        "domain_skill",
      ]);
    });

    await withControlMcp({ repoRoot, dataRoot }, async (client) => {
      await expectTools(client, controlTools);
      const serverInfo = await callJson<{ registeredToolCount: number; name: string }>(
        client,
        "get_server_info",
      );
      expect(serverInfo.name).toBe("agentforge-control");
      expect(serverInfo.registeredToolCount).toBe(controlTools.length);
      expect(
        await callJson(client, "platform_capabilities", { workspaceKind: "modeling" }),
      ).toMatchObject({
        workspaceKinds: ["modeling"],
        capabilities: expect.arrayContaining([
          expect.objectContaining({ capability: "modeling.generate_glb" }),
        ]),
      });
      const { project } = await callJson<{ project: CreationProject }>(client, "creation_project", {
        action: "create",
        projectId: "mcp-project",
        name: "Control MCP",
        goal: "Produce and review a GLB",
        workspaceKinds: ["modeling"],
      });
      expect(project).toMatchObject({ id: "mcp-project", workspaceKinds: ["modeling"] });
      const { plan } = await callJson<{ plan: Plan }>(client, "plan_manage", {
        action: "create",
        projectId: project.id,
        title: "Control MCP plan",
        tasks: [proceduralTask("build-model", { kind: "model_3d" })],
      });
      expect(plan).toMatchObject({ projectId: project.id, status: "draft" });
      expect(
        await callJson(client, "run_control", {
          action: "run_until_settled",
          planId: plan.id,
          timeoutMs: runOptions.timeoutMs,
        }),
      ).toMatchObject({
        plan: { status: "completed" },
        tasks: [{ id: "build-model", status: "succeeded" }],
      });
      const { artifacts } = await callJson<{ artifacts: Artifact[] }>(client, "artifact_manage", {
        action: "list",
        projectId: project.id,
      });
      expect(artifacts).toMatchObject([
        { kind: "model_3d", status: "verified", verified: true, producerTaskId: "build-model" },
      ]);
      const [artifact] = artifacts;
      if (!artifact) throw new Error("Missing MCP plan artifact");
      const artifactScope = { projectId: project.id, artifactId: artifact.id };
      expect(
        await callJson(client, "artifact_manage", {
          action: "accept",
          ...artifactScope,
          expectedPlanRevision: plan.revision,
        }),
      ).toMatchObject({ artifact: { id: artifact.id, status: "accepted" } });
      expect(
        await callJson(client, "artifact_manage", {
          action: "record_review",
          ...artifactScope,
          reviewer: "Acceptance reviewer",
          verdict: "passed",
          summary: "Approved the generated model",
        }),
      ).toMatchObject({ check: { artifactId: artifact.id, kind: "creative", verdict: "passed" } });
      const patchResult = await callJson(client, "patch_submit", {
        projectId: project.id,
        patch: {
          ...modelingPatch(
            project.workspaceRefs.find((ref) => ref.kind === "modeling")!.workspaceId,
            "hero",
          ),
          baseRevision: 2,
        },
      });
      expect(patchResult, JSON.stringify(patchResult)).toMatchObject({
        ok: true,
        newRevision: 3,
      });
    });
  });
});

function mockGodot(): Pick<
  Required<GodotProbeOptions>,
  "godotCommand" | "exportTemplatesDir" | "hasDisplaySession"
> {
  const root = tempDir();
  const windows = process.platform === "win32";
  const godotCommand = path.join(root, windows ? "godot.cmd" : "godot.sh");
  const script = windows
    ? '@echo off\r\nif "%~1"=="--version" (\r\n  echo 4.3.stable.official.77dcf97d8\r\n  exit /b 0\r\n)\r\nif "%~1"=="--headless" exit /b 0\r\nexit /b 1\r\n'
    : '#!/bin/sh\ncase "$1" in\n  --version) echo 4.3.stable.official.77dcf97d8 ;;\n  --headless) exit 0 ;;\n  *) exit 1 ;;\nesac\n';
  fs.writeFileSync(godotCommand, script, { mode: 0o755 });
  const exportTemplatesDir = path.join(root, "templates");
  fs.mkdirSync(exportTemplatesDir);
  return { godotCommand, exportTemplatesDir, hasDisplaySession: false };
}

async function withGodotChecks(
  godotProbeOptions: GodotProbeOptions,
  test: (runCheck: (checkerId: string) => Promise<unknown>) => Promise<void>,
) {
  await withRuntime(
    async (runtime) => {
      const project = createProject(runtime, { id: "godot-project", workspaceKinds: ["game"] });
      const plan = createPlan(runtime, project, [
        {
          id: "scaffold",
          title: "Scaffold Godot",
          objective: "Create a minimal Godot 4 project for checker verification",
          workspaceKind: "game",
          capability: "game.godot.scaffold",
          outputSpec: { kind: "godot_scene_manifest" },
        },
      ]);
      await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
      const task = runtime.store.getTask(plan.id, "scaffold");
      const [attempt] = runtime.store.listAttempts({ planId: plan.id, taskId: "scaffold" });
      const adapter = task && runtime.adapters.resolveForTask(task);
      if (!task || !attempt || !adapter?.runCheck) throw new Error("Missing Godot checker context");
      expect(task.status).toBe("succeeded");
      await test((checkerId) => adapter.runCheck!({ checkerId, project, task, attempt }));
    },
    { godotProbeOptions },
  );
}

describe("Phase 4 cross-domain orchestration and Godot boundaries", () => {
  it("imports the same accepted GLB into parallel video and Godot deliverables", async () => {
    defaultPlatformConfigContext.reset();
    const baseCfg = loadRootPluginRegistry(repoRoot, { hydrateContext: false }).config;
    const godotEnabledCfg = {
      ...baseCfg,
      gameTools: baseCfg.gameTools.map((tool) =>
        tool.id === "godot" ? { ...tool, enabled: true } : tool,
      ),
    };
    await withRuntime(
      async (runtime, videoWorkspace) => {
        const project = createProject(runtime, {
          id: "cross-domain-project",
          workspaceKinds: ["modeling", "video", "game"],
          deliverables: [
            { id: "hero-glb", title: "Hero GLB", kind: "model_3d" },
            { id: "video-showcase", title: "Video showcase", kind: "scene_manifest" },
            { id: "godot-scene", title: "Godot scene", kind: "godot_scene_manifest" },
          ],
        });
        const model = {
          ...proceduralTask("build-hero-glb", {
            kind: "model_3d",
            autoAccept: true,
            deliverableId: "hero-glb",
          }),
          checks: [{ checkerId: "modeling.glb_verify", required: true }],
        };
        const consumers = {
          dependsOn: [model.id],
          inputArtifacts: [{ artifactId: model.id, alias: "model" }],
        };
        const plan = createPlan(runtime, project, [
          model,
          {
            ...consumers,
            id: "video-showcase",
            title: "Showcase the hero in video",
            objective: "Import the GLB into a 3D showcase shot",
            workspaceKind: "video",
            capability: "video.import_model_showcase",
            parameters: { inputKey: "model", shotId: "hero-3d", assetId: "hero-model" },
            writeClaims: ["video:shot:hero-3d"],
            outputSpec: {
              kind: "scene_manifest",
              autoAccept: true,
              deliverableId: "video-showcase",
            },
          },
          {
            ...consumers,
            id: "godot-import",
            title: "Import the hero into Godot",
            objective: "Package the GLB and create a Godot 4 scene",
            workspaceKind: "game",
            capability: "game.godot.import_asset",
            parameters: { inputKey: "model", filename: "hero.glb", sceneName: "hero" },
            writeClaims: ["game:scene:hero"],
            checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
            outputSpec: {
              kind: "godot_scene_manifest",
              autoAccept: true,
              deliverableId: "godot-scene",
            },
          },
        ]);
        const result = await runtime.coordinator.runPlanUntilSettled(plan.id, runOptions);
        expect(result.plan.status).toBe("completed");
        expect(Object.fromEntries(result.tasks.map(({ id, status }) => [id, status]))).toEqual({
          "build-hero-glb": "succeeded",
          "video-showcase": "succeeded",
          "godot-import": "succeeded",
        });
        const verification = result.checks.find(
          ({ checkerId }) => checkerId === "modeling.glb_verify",
        );
        expect(verification).toMatchObject({
          verdict: "passed",
          metrics: { valid: true, hasBounds: true },
        });
        expect(verification?.metrics.meshCount).toBeGreaterThanOrEqual(1);
        const bounds = verification?.metrics.bounds as { min: number[]; max: number[] } | undefined;
        if (!bounds) throw new Error("Missing GLB bounds");
        expect(bounds.min).toHaveLength(3);
        expect(bounds.max).toHaveLength(3);
        for (const [axis, min] of bounds.min.entries()) {
          const max = bounds.max[axis];
          expect(Number.isFinite(min) && Number.isFinite(max)).toBe(true);
          expect(max).toBeGreaterThan(min);
        }
        expect(result.checks).toContainEqual(
          expect.objectContaining({
            taskId: "godot-import",
            checkerId: "game.godot.workspace_lint",
            verdict: "passed",
          }),
        );

        const glb = result.artifacts.find(({ producerTaskId }) => producerTaskId === model.id);
        if (!glb) throw new Error("Missing GLB artifact");
        expect(glb).toMatchObject({ kind: "model_3d", status: "accepted" });
        expect(runtime.artifacts.verifyIntegrity(glb.id).ok).toBe(true);
        for (const taskId of ["video-showcase", "godot-import"]) {
          expect(runtime.store.listAttempts({ planId: plan.id, taskId })).toMatchObject([
            { status: "succeeded", inputHashes: { [glb.id]: glb.sha256 } },
          ]);
          const outputs = result.artifacts.filter(
            ({ producerTaskId }) => producerTaskId === taskId,
          );
          expect(outputs.length).toBeGreaterThan(0);
          for (const artifact of outputs)
            expect(artifact.inputArtifactHashes).toEqual({ [glb.id]: glb.sha256 });
        }
        const events = runtime.store.listPlatformEvents({ planId: plan.id });
        const eventIndex = (taskId: string, type: string) =>
          events.findIndex((event) => event.taskId === taskId && event.type === type);
        const modelDone = eventIndex(model.id, "task.succeeded");
        expect(modelDone).toBeGreaterThanOrEqual(0);
        for (const taskId of ["video-showcase", "godot-import"]) {
          const scheduled = eventIndex(taskId, "task.scheduled");
          expect(scheduled).toBeGreaterThan(modelDone);
          expect(scheduled).toBeLessThan(eventIndex("video-showcase", "task.succeeded"));
          expect(scheduled).toBeLessThan(eventIndex("godot-import", "task.succeeded"));
        }

        const updatedProject = runtime.store.requireCreationProject(project.id);
        for (const [id, producer] of [
          ["hero-glb", model.id],
          ["video-showcase", "video-showcase"],
          ["godot-scene", "godot-import"],
        ]) {
          const deliverable = updatedProject.deliverables.find((entry) => entry.id === id);
          expect(
            result.artifacts.find(({ id }) => id === deliverable?.selectedArtifactId),
          ).toMatchObject({ producerTaskId: producer, status: "accepted" });
        }
        const videoRef = updatedProject.workspaceRefs.find(({ kind }) => kind === "video");
        const gameRef = updatedProject.workspaceRefs.find(({ kind }) => kind === "game");
        if (!videoRef || !gameRef) throw new Error("Missing video or Godot workspace");
        const video = videoWorkspace.loadProject(videoRef.workspaceId);
        expect(video.assets).toContainEqual(
          expect.objectContaining({
            id: "hero-model",
            kind: "model_3d",
            relativePath: "assets/hero-model.glb",
            sha256: glb.sha256,
          }),
        );
        expect(video.storyboard.shots).toContainEqual(
          expect.objectContaining({
            id: "hero-3d",
            componentId: "model_3d_showcase",
            props: expect.objectContaining({ modelAssetId: "hero-model" }),
          }),
        );
        const importedVideo = fs.readFileSync(
          videoWorkspace.resolveAssetAbsolutePath(videoRef.workspaceId, "hero-model"),
        );
        expect(sha256Buffer(importedVideo)).toBe(glb.sha256);

        const gameRoot = path.join(runtime.dataRoot, gameRef.rootRelativePath);
        expect(fs.readFileSync(path.join(gameRoot, "project.godot"), "utf8")).toMatch(
          /^config_version=5\r?$/m,
        );
        const importedGodot = fs.readFileSync(path.join(gameRoot, "assets/models/hero.glb"));
        expect(importedGodot.subarray(0, 4).toString("ascii")).toBe("glTF");
        expect(sha256Buffer(importedGodot)).toBe(glb.sha256);
        expect(fs.readFileSync(path.join(gameRoot, "scenes/hero.tscn"), "utf8")).toContain(
          'path="res://assets/models/hero.glb"',
        );
      },
      { getPluginRegistryConfig: () => godotEnabledCfg },
    );
  });

  it("reports Godot and headless checking unavailable for a missing binary", async () => {
    const root = tempDir();
    const options = {
      godotCommand: path.join(root, "missing-godot"),
      exportTemplatesDir: root,
      hasDisplaySession: false,
    };
    expect(probeGodotEnvironment(options).godot.available).toBe(false);
    await withGodotChecks(options, async (runCheck) => {
      expect(await runCheck("game.godot.headless_check")).toMatchObject({ verdict: "unavailable" });
    });
  });

  it("requires an exact Godot export template version", async () => {
    const options = mockGodot();
    const templates = options.exportTemplatesDir;
    fs.mkdirSync(path.join(templates, "4.2.2.stable"));
    fs.writeFileSync(
      path.join(templates, "4.2.2.stable", "windows_release_x86_64.exe"),
      "template",
    );
    await withGodotChecks(options, async (runCheck) => {
      expect(probeGodotEnvironment(options)).toMatchObject({
        godot: { available: true, version: "4.3.stable" },
        versionMatch: false,
        exportTemplates: { available: false },
      });
      expect(await runCheck("game.godot.export_readiness")).toMatchObject({
        verdict: "unavailable",
        summary: expect.stringMatching(
          /Expected template '4\.3\.stable', found \[4\.2\.2\.stable\]/,
        ),
      });
      fs.mkdirSync(path.join(templates, "4.3.stable"));
      expect(probeGodotEnvironment(options).exportTemplates.available).toBe(false);
      const template = path.join(templates, "4.3.stable", "windows_release_x86_64.exe");
      fs.writeFileSync(template, "");
      fs.writeFileSync(path.join(templates, "4.3.stable", "notes.txt"), "unrelated");
      expect(probeGodotEnvironment(options).exportTemplates.available).toBe(false);
      expect(await runCheck("game.godot.export_readiness")).toMatchObject({
        verdict: "unavailable",
      });
      fs.writeFileSync(template, "template");
      expect(probeGodotEnvironment(options)).toMatchObject({
        versionMatch: true,
        exportTemplates: { available: true, version: "4.3.stable" },
      });
      expect(await runCheck("game.godot.export_readiness")).toMatchObject({
        verdict: "passed",
        metrics: { version: "4.3.stable", versionMatch: true },
      });
    });
  });

  it("passes headless checks and reports graphical capture unavailable without a display session", async () => {
    const options = mockGodot();
    await withGodotChecks(options, async (runCheck) => {
      expect(probeGodotEnvironment(options)).toMatchObject({
        godot: { available: true },
        hasGraphicalSession: false,
      });
      expect(await runCheck("game.godot.headless_check")).toMatchObject({
        verdict: "passed",
        metrics: { exitCode: 0 },
      });
      expect(await runCheck("game.godot.visual_capture")).toMatchObject({
        verdict: "unavailable",
        summary: expect.stringMatching(/missing graphics display session/i),
      });
    });
  });

  it("selects ordinary game tasks without a graphics probe and rechecks graphics for visual tasks", () => {
    const options = mockGodot();
    const graphics = vi.fn(() => ({ available: true, detail: "Verified graphics context" }));
    const adapter = new GameDomainAdapter({
      repoRoot,
      dataRoot: tempDir(),
      probeOptions: { ...options, hasDisplaySession: true, probeGraphicalContext: graphics },
    });
    const registry = new ResourceSetRegistry(() => adapter, gameResourceSets());
    for (const capability of [
      "game.godot.scaffold",
      "game.godot.import_asset",
      "game.godot.write_script",
      "game.godot.headless_check",
    ]) {
      expect(registry.resolve({ capability }).adapter).toBe(adapter);
    }
    expect(graphics).not.toHaveBeenCalled();
    expect(registry.resolve({ capability: "game.godot.visual_capture" }).provider.id).toBe(
      "godot4-visual",
    );
    expect(graphics).toHaveBeenCalledTimes(1);
    graphics.mockReturnValue({ available: false, detail: "Graphics session disconnected" });
    expect(() => registry.resolve({ capability: "game.godot.visual_capture" })).toThrow(
      /No eligible provider/,
    );
    expect(graphics).toHaveBeenCalledTimes(2);
  });
});
