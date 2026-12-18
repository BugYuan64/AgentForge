import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { z } from "zod";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import {
  CreationProjectSchema,
  type DomainPatchOperation,
  type PlanTaskInput,
  WorkerSubmissionSchema,
} from "../../platform/contracts/index.js";
import { ArtifactRegistry } from "../../platform/core/artifactRegistry.js";
import { PlatformStore } from "../../platform/core/store.js";
import { WorkspaceRegistry } from "../../platform/core/workspaceRegistry.js";
import {
  createPlatformRuntime,
  DagScheduler,
  PlanService,
  PlanValidationError,
} from "../../platform/orchestration/index.js";
import { PipelineRunStateSchema } from "../../video/contracts/index.js";
import { ControlPlaneStore } from "../../video/core/controlStore.js";
import { QcVerifier } from "../../video/core/qc.js";
import { VideoRenderer } from "../../video/core/renderer.js";
import { VideoWorkspace } from "../../video/core/workspace.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const projectId = "acceptance-project";
let dataRoot: string;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "platform-acceptance-"));
});

afterEach(() => {
  const tempRoot = path.resolve(os.tmpdir());
  const resolvedRoot = path.resolve(dataRoot);
  if (
    path.dirname(resolvedRoot) !== tempRoot ||
    !path.basename(resolvedRoot).startsWith("platform-acceptance-")
  ) {
    throw new Error(`Unexpected acceptance test directory: ${resolvedRoot}`);
  }
  fs.rmSync(resolvedRoot, { recursive: true, force: true });
});

function projectFixture(overrides: Partial<z.input<typeof CreationProjectSchema>> = {}) {
  const now = new Date().toISOString();
  return CreationProjectSchema.parse({
    id: projectId,
    name: "Acceptance project",
    goal: "Exercise the platform contracts",
    workspaceKinds: ["custom"],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

function taskFixture(id: string, dependsOn: string[] = []): PlanTaskInput {
  return {
    id,
    title: id,
    objective: `Execute ${id}`,
    capability: "custom.write_text",
    dependsOn,
    outputSpec: { kind: "text" },
  };
}

it("preserves the legacy control-plane data and all 13 platform tables in the same SQLite file", () => {
  const control = new ControlPlaneStore(dataRoot);
  try {
    const run = PipelineRunStateSchema.parse({
      runId: "legacy-run",
      projectId,
      triggeredBy: "cli",
      brief: "Exercise the existing pipeline",
      status: "succeeded",
      currentStage: "finished",
      revisionRound: 0,
      workerCallsUsed: 0,
      budget: {},
      startedAt: new Date().toISOString(),
    });
    control.saveRun(run);
    const event = control.appendEvent({
      projectId,
      runId: run.runId,
      type: "pipeline.finished",
      payload: { status: run.status },
    });
    const lock = control.acquireLock(projectId, "legacy-owner", 300);
    expect(lock.ok).toBe(true);

    const platform = new PlatformStore(dataRoot);
    try {
      const project = platform.saveCreationProject(projectFixture());
      const reopenedControl = new ControlPlaneStore(dataRoot);
      try {
        expect(reopenedControl.getRun(run.runId)).toEqual(run);
        expect(reopenedControl.listEvents({ projectId })).toEqual([event]);
        expect(reopenedControl.getLock(projectId)).toMatchObject({ owner: "legacy-owner" });
        expect(platform.requireCreationProject(projectId)).toEqual(project);

        const db = new DatabaseSync(path.join(dataRoot, "control-plane.sqlite"), {
          readOnly: true,
        });
        try {
          const tables = db
            .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
            .all()
            .map(({ name }) => name);
          expect(tables).toEqual(
            expect.arrayContaining([
              "pipeline_runs",
              "events",
              "project_locks",
              "creation_projects",
              "plans",
              "plan_revisions",
              "tasks",
              "task_dependencies",
              "task_attempts",
              "artifacts",
              "resource_claims",
              "executor_leases",
              "coordinator_leases",
              "check_results",
              "platform_events",
              "plan_templates",
            ]),
          );
        } finally {
          db.close();
        }
      } finally {
        reopenedControl.close();
      }
    } finally {
      platform.close();
    }
  } finally {
    control.close();
  }
});

it.each([
  {
    name: "a missing dependency",
    tasks: [taskFixture("A", ["missing"])],
    message: "Task 'A' has missing dependency 'missing'",
  },
  {
    name: "a self-dependency",
    tasks: [taskFixture("A", ["A"])],
    message: "Task 'A' depends on itself",
  },
  {
    name: "a directed cycle",
    tasks: [taskFixture("A", ["B"]), taskFixture("B", ["C"]), taskFixture("C", ["A"])],
    message: "A -> B -> C -> A",
  },
])("rejects $name when creating a plan", ({ tasks, message }) => {
  const store = new PlatformStore(dataRoot);
  try {
    const project = store.saveCreationProject(projectFixture());
    const planService = new PlanService(store);
    const create = () => planService.createPlan({ projectId, title: "Invalid DAG", tasks });
    expect(create).toThrow(PlanValidationError);
    expect(create).toThrow(message);
    expect(store.listPlans(projectId)).toEqual([]);
    expect(store.requireCreationProject(projectId)).toEqual(project);
  } finally {
    store.close();
  }
});

it("persists plan revisions and instantiates a saved DAG template", () => {
  const store = new PlatformStore(dataRoot);
  try {
    store.saveCreationProject(projectFixture());
    const planService = new PlanService(store);
    const initial = planService.createPlan({
      projectId,
      title: "Original plan",
      tasks: [taskFixture("A")],
    });
    const revised = planService.appendTasks(initial.plan.id, {
      tasks: [taskFixture("B", ["A"])],
      author: "planner",
      reason: "Add the dependent task",
    });
    expect(revised.revision).toMatchObject({ revision: 2, taskIds: ["A", "B"], author: "planner" });
    const template = planService.savePlanAsTemplate(initial.plan.id, { name: "Reusable DAG" });

    const reopenedStore = new PlatformStore(dataRoot);
    try {
      expect(reopenedStore.listPlanRevisions(initial.plan.id)).toEqual([
        initial.revision,
        revised.revision,
      ]);
      expect(reopenedStore.getPlanTemplate(template.id)).toEqual(template);
      const instance = new PlanService(reopenedStore).instantiateTemplate(template.id, {
        projectId,
        parameterOverrides: { B: { text: "instance output" } },
      });
      expect(instance.plan).toMatchObject({ templateId: template.id, revision: 1 });
      expect(instance.plan.id).not.toBe(initial.plan.id);
      expect(instance.revision.taskIds).toEqual(["A", "B"]);
      expect(instance.tasks).toEqual([
        expect.objectContaining({ id: "A", readiness: "ready" }),
        expect.objectContaining({
          id: "B",
          dependsOn: ["A"],
          readiness: "waiting",
          parameters: { text: "instance output" },
        }),
      ]);
    } finally {
      reopenedStore.close();
    }
  } finally {
    store.close();
  }
});

it("stages a worker copy that cannot mutate CAS and refuses to stage corrupted bytes", () => {
  const store = new PlatformStore(dataRoot);
  try {
    store.saveCreationProject(projectFixture());
    const artifacts = new ArtifactRegistry(store);
    const sourcePath = path.join(dataRoot, "input.txt");
    const original = Buffer.from("original bytes");
    fs.writeFileSync(sourcePath, original);
    const artifact = artifacts.commitFile({ projectId, sourcePath, kind: "text" });
    const casPath = artifacts.resolveCasAbsolutePath(artifact);
    const destPath = path.join(dataRoot, "worker", "inputs", "input.txt");
    expect(artifacts.stageInputCopy(artifact, destPath)).toEqual({
      sha256: artifact.sha256,
      size: original.length,
    });
    expect(fs.readFileSync(destPath)).toEqual(original);

    const edited = Buffer.from("modified bytes");
    fs.writeFileSync(destPath, edited);
    expect(fs.readFileSync(destPath)).toEqual(edited);
    expect(fs.readFileSync(casPath)).toEqual(original);
    expect(artifacts.verifyIntegrity(artifact.id)).toMatchObject({ ok: true });

    // Keep the size unchanged so the digest must detect the corruption.
    fs.writeFileSync(casPath, Buffer.alloc(original.length, 0x58));
    expect(artifacts.verifyIntegrity(artifact.id)).toMatchObject({
      ok: false,
      reason: "CAS digest mismatch",
    });
    const rejectedPath = path.join(dataRoot, "worker", "inputs", "corrupt.txt");
    expect(() => artifacts.stageInputCopy(artifact, rejectedPath)).toThrow(
      /integrity check failed/i,
    );
    expect(fs.existsSync(rejectedPath)).toBe(false);
  } finally {
    store.close();
  }
});

it("records a direct artifact as unverified recorded state and publishes the project revision with it", () => {
  const store = new PlatformStore(dataRoot);
  try {
    const project = store.saveCreationProject(projectFixture());
    const artifacts = new ArtifactRegistry(store);
    const buffer = Buffer.from("direct output");
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const reader = new PlatformStore(dataRoot);
    try {
      const { artifact, projectRevision } = artifacts.registerDirectArtifact({
        projectId,
        kind: "text",
        filename: "direct.txt",
        buffer,
      });
      expect(reader.getArtifact(artifact.id)).toEqual(artifact);
      expect(artifact).toMatchObject({
        sourceMode: "direct",
        status: "recorded",
        verified: false,
        sha256,
      });
      expect(fs.readFileSync(artifacts.resolveCasAbsolutePath(artifact))).toEqual(buffer);
      expect(artifacts.verifyIntegrity(artifact.id)).toMatchObject({
        ok: true,
        actualSha256: sha256,
      });
      expect(projectRevision).toBe(project.revision + 1);
      expect(reader.requireCreationProject(projectId).revision).toBe(projectRevision);

      const db = new DatabaseSync(path.join(dataRoot, "control-plane.sqlite"));
      try {
        db.exec(`
          CREATE TRIGGER reject_project_revision_update
          BEFORE UPDATE OF revision ON creation_projects
          BEGIN
            SELECT RAISE(ABORT, 'reject project revision update');
          END;
        `);
        expect(() =>
          artifacts.registerDirectArtifact({
            projectId,
            kind: "text",
            filename: "retry.txt",
            buffer,
          }),
        ).toThrow("reject project revision update");
        expect(reader.listArtifacts({ projectId })).toEqual([artifact]);
        expect(reader.requireCreationProject(projectId).revision).toBe(projectRevision);
      } finally {
        db.close();
      }
    } finally {
      reader.close();
    }
  } finally {
    store.close();
  }
});

it("applies a custom metadata patch and rejects a stale workspace revision", async () => {
  const store = new PlatformStore(dataRoot);
  try {
    const workspaces = new WorkspaceRegistry(store);
    const project = workspaces.ensureProjectWorkspaces(projectFixture());
    const [workspace] = project.workspaceRefs;
    expect(workspace?.revision).toBe(1);
    const patch: DomainPatchOperation = {
      workspaceId: workspace!.workspaceId,
      workspaceKind: "custom",
      patchKind: "metadata.merge",
      baseRevision: 1,
      payload: { color: "red" },
      summary: "Choose red",
    };
    expect(await workspaces.applyDomainPatch(projectId, patch)).toMatchObject({
      ok: true,
      newRevision: 2,
    });
    expect(
      await workspaces.applyDomainPatch(projectId, { ...patch, payload: { color: "blue" } }),
    ).toMatchObject({
      ok: false,
      conflict: { code: "revision_conflict", expectedRevision: 1, actualRevision: 2 },
    });
    expect(store.requireCreationProject(projectId).workspaceRefs[0]?.revision).toBe(2);
    const workspaceState = path.join(dataRoot, workspace!.rootRelativePath, "workspace.json");
    expect(JSON.parse(fs.readFileSync(workspaceState, "utf8"))).toMatchObject({
      revision: 2,
      metadata: { color: "red" },
    });
  } finally {
    store.close();
  }
});

it("acquires claims atomically across SQLite connections and enforces the executor quota", () => {
  const storeA = new PlatformStore(dataRoot);
  try {
    const storeB = new PlatformStore(dataRoot);
    try {
      const lease = {
        projectId,
        executorId: "video",
        maxConcurrency: 2,
        ttlSec: 60,
        nowMs: Date.now(),
      };
      expect(
        storeA.tryAcquireTaskExecutionLeases({
          ...lease,
          taskId: "task-a",
          attemptId: "attempt-a",
          ownerId: "owner-a",
          claimKeys: ["video:shot:b", "video:shot:a"],
        }),
      ).toMatchObject({ acquired: true });
      const second = { ...lease, taskId: "task-b", attemptId: "attempt-b", ownerId: "owner-b" };
      expect(
        storeB.tryAcquireTaskExecutionLeases({
          ...second,
          claimKeys: ["video:shot:a", "video:shot:c"],
        }),
      ).toEqual({ acquired: false, reason: "claim_busy", conflictingClaims: ["video:shot:a"] });
      expect(storeA.listResourceClaims(projectId).map(({ claimKey }) => claimKey)).toEqual([
        "video:shot:a",
        "video:shot:b",
      ]);
      expect(storeA.listExecutorLeases("video")).toHaveLength(1);
      expect(
        storeB.tryAcquireTaskExecutionLeases({
          ...second,
          claimKeys: ["video:shot:c"],
        }),
      ).toMatchObject({ acquired: true });
      expect(storeA.listExecutorLeases("video")).toHaveLength(2);
      expect(
        storeA.tryAcquireTaskExecutionLeases({
          ...lease,
          taskId: "task-c",
          attemptId: "attempt-c",
          ownerId: "owner-a",
          claimKeys: ["video:shot:d"],
        }),
      ).toEqual({ acquired: false, reason: "executor_saturated", activeExecutorCount: 2 });
      expect(storeB.listResourceClaims(projectId).map(({ claimKey }) => claimKey)).toEqual([
        "video:shot:a",
        "video:shot:b",
        "video:shot:c",
      ]);
    } finally {
      storeB.close();
    }
  } finally {
    storeA.close();
  }
});

it("runs parallel FFmpeg clips before composing and accepting the verified MP4", async ({
  skip,
}) => {
  const videoWorkspace = new VideoWorkspace(dataRoot);
  const runtime = createDefaultPlatformRuntime({
    repoRoot,
    dataRoot,
    videoWorkspace,
    renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
    qcVerifier: new QcVerifier(videoWorkspace),
    executorLimits: { video: 2 },
  });
  try {
    const videoAdapter = runtime.adapters.get("video");
    expect(videoAdapter).toBeDefined();
    const probe = videoAdapter!.probe();
    const unavailable = probe.tools.filter(({ available }) => !available);
    if (
      unavailable.length > 0 &&
      unavailable.every(({ detail }) => /\b(?:ENOENT|EPERM)\b/.test(detail))
    ) {
      skip(unavailable.map(({ detail }) => detail).join(", "));
    }
    expect(probe.available, unavailable.map(({ detail }) => detail).join(", ")).toBe(true);

    runtime.workspaces.ensureProjectWorkspaces(
      projectFixture({
        workspaceKinds: ["video"],
        deliverables: [{ id: "final-video", title: "Final video", kind: "video_mp4" }],
      }),
    );
    const geometry = { width: 160, height: 90, fps: 30 };
    const clips = [
      { id: "clip-a", color: "red" },
      { id: "clip-b", color: "blue" },
    ];
    const clipTasks: PlanTaskInput[] = clips.map(({ id, color }) => ({
      ...taskFixture(id),
      workspaceKind: "video",
      capability: "video.generate_clip_ffmpeg",
      writeClaims: [`video:shot:${id}`],
      parameters: { ...geometry, durationSec: 0.6, color },
      outputSpec: { kind: "video_clip", autoAccept: true },
    }));
    const { plan } = runtime.planService.createPlan({
      projectId,
      title: "Parallel clips and composition",
      tasks: [
        ...clipTasks,
        {
          ...taskFixture("compose-final", ["clip-a", "clip-b"]),
          workspaceKind: "video",
          capability: "video.compose_ffmpeg",
          inputArtifacts: clips.map(({ id }) => ({ artifactId: id, alias: id })),
          writeClaims: ["video:timeline"],
          parameters: { ...geometry, inputOrder: ["clip-a", "clip-b"] },
          outputSpec: { kind: "video_mp4", deliverableId: "final-video", autoAccept: true },
          checks: [{ checkerId: "video.ffprobe_qc", required: true }],
        },
      ],
    });
    const result = await runtime.coordinator.runPlanUntilSettled(plan.id, { timeoutMs: 30_000 });
    const attempts = runtime.store.listAttempts({ planId: plan.id });
    expect(
      result.plan.status,
      JSON.stringify(attempts.map(({ taskId, error }) => ({ taskId, error }))),
    ).toBe("completed");
    expect(Object.fromEntries(result.tasks.map(({ id, status }) => [id, status]))).toEqual({
      "clip-a": "succeeded",
      "clip-b": "succeeded",
      "compose-final": "succeeded",
    });
    const events = runtime.store.listPlatformEvents({ planId: plan.id });
    const scheduled = events.filter(({ type }) => type === "task.scheduled");
    const succeeded = events.filter(({ type }) => type === "task.succeeded");
    expect(scheduled).toHaveLength(3);
    expect(succeeded).toHaveLength(3);
    const composeStart = scheduled.find(({ taskId }) => taskId === "compose-final");
    const lastClipStart = Math.max(
      ...scheduled.filter(({ taskId }) => taskId !== "compose-final").map(({ seq }) => seq),
    );
    for (const { id } of clips) {
      expect(scheduled.find(({ taskId }) => taskId === id)).toBeDefined();
      const clipFinish = succeeded.find(({ taskId }) => taskId === id);
      expect(clipFinish?.seq).toBeGreaterThan(lastClipStart);
      expect(composeStart?.seq).toBeGreaterThan(clipFinish!.seq);
    }

    const final = result.artifacts.find(({ producerTaskId }) => producerTaskId === "compose-final");
    expect(final).toMatchObject({ kind: "video_mp4", mimeType: "video/mp4", status: "accepted" });
    const casPath = runtime.artifacts.resolveCasAbsolutePath(final!);
    expect(fs.statSync(casPath).size).toBeGreaterThan(0);
    expect(runtime.artifacts.verifyIntegrity(final!.id)).toMatchObject({ ok: true });
    const qc = result.checks.find(({ checkerId }) => checkerId === "video.ffprobe_qc");
    expect(qc).toMatchObject({
      taskId: "compose-final",
      artifactId: final!.id,
      verdict: "passed",
      blocking: true,
    });
    expect(qc?.metrics.durationSec).toBeGreaterThanOrEqual(1.0);
    expect(
      runtime.store.requireCreationProject(projectId).deliverables[0]?.selectedArtifactId,
    ).toBe(final!.id);
  } finally {
    await runtime.close();
  }
});

it("takes over an expired coordinator lease and executes the re-queued orphaned task", async () => {
  const nowMs = Date.now();
  const crashedAt = nowMs - 60_000;
  const dead = createPlatformRuntime({ repoRoot, dataRoot, ownerId: "owner-dead" });
  let planId: string;
  let orphanedAttemptId: string;
  const taskId = "recover-task";
  const claimKey = "custom:output:recover-task";
  try {
    dead.store.saveCreationProject(projectFixture());
    const { plan } = dead.planService.createPlan({
      projectId,
      title: "Recover running task",
      activate: true,
      tasks: [{ ...taskFixture(taskId), writeClaims: [claimKey] }],
    });
    planId = plan.id;
    expect(
      dead.store.tryAcquireCoordinatorLease({
        ownerId: "owner-dead",
        pid: process.pid,
        hostname: os.hostname(),
        ttlSec: 1,
        nowMs: crashedAt,
      }),
    ).toMatchObject({ acquired: true });
    const scheduler = new DagScheduler({ ...dead, ownerId: "owner-dead", leaseTtlSec: 1 });
    const { scheduled } = scheduler.schedulePlanTick(plan.id, crashedAt);
    expect(scheduled).toHaveLength(1);
    orphanedAttemptId = scheduled[0]!.attempt.attemptId;
    expect(dead.store.getAttempt(orphanedAttemptId)).toMatchObject({ status: "running" });
    expect(dead.store.listResourceClaims(projectId)).toMatchObject([
      { claimKey, attemptId: orphanedAttemptId, ownerId: "owner-dead" },
    ]);
  } finally {
    // Close the SQLite connection without a graceful coordinator stop, which releases its lease.
    dead.store.close();
  }

  const alive = createPlatformRuntime({
    repoRoot,
    dataRoot,
    ownerId: "owner-alive",
    workerExecutor: async ({ unit }) => {
      const filename = "recovered.txt";
      fs.writeFileSync(path.join(unit.attempt.stagingDir, filename), "recovered output");
      return {
        submission: WorkerSubmissionSchema.parse({
          attemptId: unit.attempt.attemptId,
          taskId: unit.task.id,
          outputs: [{ stagedRelativePath: filename, kind: "text" }],
        }),
      };
    },
  });
  try {
    expect(alive.store.getCoordinatorLease(crashedAt)?.ownerId).toBe("owner-dead");
    expect(alive.coordinator.acquireSingletonLease(nowMs)).toMatchObject({
      acquired: true,
      lease: { ownerId: "owner-alive" },
    });
    expect(alive.store.getCoordinatorLease(nowMs)?.ownerId).toBe("owner-alive");
    expect(alive.coordinator.recoverOrphanedState(nowMs)).toMatchObject({
      reapedExpiredAttemptIds: [orphanedAttemptId],
      recoveredTaskIds: [taskId],
      failedTaskIds: [],
      rolledBackCommitIds: [],
      terminatedWorkerPids: [],
    });
    expect(alive.store.getAttempt(orphanedAttemptId)).toMatchObject({
      status: "failed",
      finishedAt: new Date(nowMs).toISOString(),
    });
    expect(alive.store.getTask(planId, taskId)).toMatchObject({
      status: "queued",
      attemptCount: 1,
    });
    expect(alive.store.getTask(planId, taskId)?.activeAttemptId).toBeUndefined();
    expect(alive.store.listResourceClaims(projectId)).toEqual([]);
    expect(alive.store.listExecutorLeases("worker")).toEqual([]);

    const result = await alive.coordinator.runPlanUntilSettled(planId, { timeoutMs: 10_000 });
    expect(result.plan.status).toBe("completed");
    expect(result.tasks).toMatchObject([{ id: taskId, status: "succeeded", attemptCount: 2 }]);
    expect(alive.store.listAttempts({ planId, status: "succeeded" })).toMatchObject([
      { taskId, attemptNumber: 2, ownerId: "owner-alive", status: "succeeded" },
    ]);
    expect(result.artifacts).toMatchObject([{ producerTaskId: taskId, filename: "recovered.txt" }]);
  } finally {
    await alive.close();
  }
});
