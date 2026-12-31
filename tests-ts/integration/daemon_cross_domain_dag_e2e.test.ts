import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import {
  CreationProjectSchema,
  PluginRegistryConfigSchema,
} from "../../platform/contracts/index.js";
import { ArtifactRegistry } from "../../platform/core/artifactRegistry.js";
import {
  killProcessSignal,
  sanitizeWorkerEnv,
  terminateProcessTree,
} from "../../platform/core/processUtils.js";
import { PlatformStore } from "../../platform/core/store.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

function runDaemon(repoRoot: string, dataRoot: string, pluginsConfigPath: string): Promise<void> {
  const tsxCli = path.resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
  const daemonEntry = path.resolve(repoRoot, "adapters/daemon.ts");
  const child = spawn(
    process.execPath,
    [
      tsxCli,
      daemonEntry,
      "--repo-root",
      repoRoot,
      "--data-root",
      dataRoot,
      "--plugins-config",
      pluginsConfigPath,
      "--idle-timeout-ms",
      "2500",
      "--poll-interval-ms",
      "100",
    ],
    {
      cwd: repoRoot,
      // tsx starts its own Node child. Give the timeout a process group on POSIX.
      detached: process.platform !== "win32",
      env: sanitizeWorkerEnv({ TSX_DISABLE_CACHE: "1" }),
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      const failure = `Daemon did not exit within 60 seconds. ${stderr.trim()}`;
      try {
        if (child.pid !== undefined) {
          if (process.platform === "win32") terminateProcessTree(child.pid);
          else killProcessSignal(-child.pid, "SIGKILL");
        }
        reject(new Error(failure));
      } catch (error) {
        reject(new Error(failure, { cause: error }));
      } finally {
        child.stderr.destroy();
        child.unref();
      }
    }, 60_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (code === 0 && signal === null) resolve();
      else reject(new Error(`Daemon exited with ${signal ?? code}. ${stderr.trim()}`));
    });
  });
}

it("runs a queued Modeling-to-Video DAG in the daemon and persists the GLB handoff", async () => {
  const repoRoot = process.cwd();
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agentforge-daemon-dag-"));
  tempDirs.push(dataRoot);
  const pluginsConfigPath = path.join(dataRoot, "plugins.test.json");
  const config = PluginRegistryConfigSchema.parse({
    workers: { enabled: false },
    imageProviders: [
      {
        id: "external-agent-import",
        name: "External Agent Import",
        kind: "external_agent_import",
        enabled: false,
      },
    ],
  });
  fs.writeFileSync(pluginsConfigPath, JSON.stringify(config));

  const videoWorkspace = new VideoWorkspace(dataRoot, { repoRoot });
  const runtime = createDefaultPlatformRuntime({
    repoRoot,
    dataRoot,
    videoWorkspace,
    renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
    qcVerifier: new QcVerifier(videoWorkspace),
    pluginsConfigPath,
    getPluginRegistryConfig: () => config,
  });
  const projectId = "daemon-cross-domain";
  const templateId = "dag-cross-domain-3d-to-video-and-game";
  const modelTaskId = "stage1-generate-shared-glb";
  const showcaseTaskId = "stage2a-video-showcase";
  let planId: string;
  try {
    const now = new Date().toISOString();
    runtime.workspaces.ensureProjectWorkspaces(
      CreationProjectSchema.parse({
        id: projectId,
        name: "Daemon cross-domain test",
        goal: "Pass a procedural GLB from Modeling into a Video showcase manifest",
        workspaceKinds: ["modeling", "video"],
        createdAt: now,
        updatedAt: now,
      }),
    );
    // Use the template's GLB producer and manifest-only consumer. Neither renders media.
    const template = runtime.store.getPlanTemplate(templateId);
    const model = template?.tasks.find(({ id }) => id === modelTaskId);
    const showcase = template?.tasks.find(({ id }) => id === showcaseTaskId);
    if (!model || !showcase) throw new Error("Missing built-in GLB showcase tasks");
    const { plan, tasks } = runtime.planService.createPlan({
      projectId,
      title: "Procedural GLB to Video showcase manifest",
      templateId,
      activate: true,
      tasks: [
        {
          ...model,
          parameters: { ...model.parameters, source: "procedural", outputFilename: "hero.glb" },
          executorPolicy: {
            ...model.executorPolicy,
            providerId: "builtin-procedural",
            allowFallback: false,
          },
        },
        {
          ...showcase,
          parameters: { ...showcase.parameters, inputKey: "model", renderMode: "none" },
        },
      ],
    });
    planId = plan.id;
    expect(plan.status).toBe("active");
    expect(tasks.map(({ status }) => status)).toEqual(["queued", "queued"]);
    expect(runtime.store.listAttempts({ planId })).toEqual([]);
    expect(runtime.store.getCoordinatorLease()).toBeUndefined();
  } finally {
    await runtime.close();
  }

  await runDaemon(repoRoot, dataRoot, pluginsConfigPath);

  const store = new PlatformStore(dataRoot);
  try {
    const tasks = store.listTasks(planId);
    expect(
      store.getPlan(planId)?.status,
      JSON.stringify(tasks.map(({ id, status, lastError }) => ({ id, status, lastError }))),
    ).toBe("completed");
    expect(tasks.map(({ id, status }) => [id, status])).toEqual([
      [modelTaskId, "succeeded"],
      [showcaseTaskId, "succeeded"],
    ]);
    expect(store.getCoordinatorLease()).toBeUndefined();

    const events = store.listPlatformEvents({ planId });
    expect(
      events.filter(({ type }) => type === "task.succeeded").map(({ taskId }) => taskId),
    ).toEqual([modelTaskId, showcaseTaskId]);
    const artifacts = new ArtifactRegistry(store);
    const model = store.listArtifacts({
      projectId,
      producerTaskId: modelTaskId,
      kind: "model_3d",
    })[0];
    const manifest = store.listArtifacts({
      projectId,
      producerTaskId: showcaseTaskId,
      kind: "scene_manifest",
    })[0];
    if (!model || !manifest) throw new Error("Daemon did not persist both DAG artifacts");
    expect(model).toMatchObject({ filename: "hero.glb", status: "verified", verified: true });
    expect(artifacts.verifyIntegrity(model.id)).toMatchObject({ ok: true });
    expect(manifest.inputArtifactHashes).toEqual({ [model.id]: model.sha256 });
    expect(store.listAttempts({ planId, taskId: showcaseTaskId })).toMatchObject([
      { status: "succeeded", inputHashes: { [model.id]: model.sha256 } },
    ]);
    const contents: unknown = JSON.parse(
      fs.readFileSync(artifacts.resolveCasAbsolutePath(manifest), "utf8"),
    );
    expect(contents).toMatchObject({
      inputArtifactId: model.id,
      asset: { sha256: model.sha256 },
      shot: { componentId: "model_3d_showcase" },
      renders: [],
    });
  } finally {
    store.close();
  }
}, 75_000);
