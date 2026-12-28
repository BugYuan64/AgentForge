import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import {
  buildRoleExecutionRoster,
  loadPlatformRoleSlotConfig,
  resolveWorkerAllocationSet,
} from "../../platform/roles/shared/slotConfig.js";
import { dispatchWorkerPoolBatch } from "../../platform/roles/worker/poolDispatcher.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-worker-fb-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(
  dir: string,
  overrides?: {
    disableCodex?: boolean;
    disableAgy?: boolean;
    disableClaude?: boolean;
    useLegacyHomogeneousArray?: boolean;
    slotMaxConcurrency?: number;
  },
): string {
  const cfgPath = path.join(dir, "agentforge.resources.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 5,
      mode: "headless_pluggable",
      resources: [],
      executors: {
        "codex-cli": {
          kind: "codex_cli",
          enabled: !overrides?.disableCodex,
          binary: "codex",
          currentModel: "fuhua/gpt-6.2-sol",
          currentEffort: "high",
        },
        "agy-cli": {
          kind: "agy_cli",
          enabled: !overrides?.disableAgy,
          binary: "agy",
          currentModel: "gemini-4-neon-xhigh",
          currentEffort: "xhigh",
        },
        "claude-cli": {
          kind: "claude_cli",
          enabled: !overrides?.disableClaude,
          binary: "claude",
          currentModel: "apc-cpa/kimi-k3.1-pro[1m]",
          currentEffort: "max",
        },
      },
      roles: {
        workers: {
          enabled: true,
          primary: "codex-cli",
          primaryCandidateId: "codex-cli",
          fallback: "agy-cli",
          fallbackCandidateId: "agy-cli",
          adapters: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: !overrides?.disableCodex,
              currentModel: "fuhua/gpt-6.2-sol",
              currentEffort: "high",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: !overrides?.disableAgy,
              currentModel: "gemini-4-neon-xhigh",
              currentEffort: "xhigh",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: !overrides?.disableClaude,
              currentModel: "apc-cpa/kimi-k3.1-pro[1m]",
              currentEffort: "max",
            },
          ],
          lastUsed: overrides?.useLegacyHomogeneousArray
            ? {
                concurrency: 4,
                allocationSet: [0, 1, 2, 3].map((slotIndex) => ({
                  slotIndex,
                  adapterId: "codex-cli",
                  candidateId: "codex-cli",
                  model: "fuhua/gpt-6.2-sol",
                  effort: "high",
                })),
              }
            : {
                adapterId: "codex-cli",
                candidateId: "codex-cli",
                model: "fuhua/gpt-6.2-sol",
                effort: "high",
              },
          slots: {
            shot_coder: {
              enabled: true,
              primary: "codex-cli",
              fallback: "agy-cli",
              fallbackCandidateId: "agy-cli",
              ...(overrides?.slotMaxConcurrency !== undefined
                ? { maxConcurrency: overrides.slotMaxConcurrency }
                : {}),
              timeoutSec: 240,
            },
          },
        },
      },
    }),
    "utf8",
  );
  return cfgPath;
}

function makeMockRegistry(behavior: Record<string, "ok" | "fail">) {
  const calls: string[] = [];
  const registry = new RoleExecutorRegistry();
  for (const [id, kind] of [
    ["codex-cli", "codex_cli"],
    ["agy-cli", "agy_cli"],
    ["claude-cli", "claude_cli"],
  ] as const) {
    registry.register({
      kind,
      supportsMultimodal: true,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      parseOutput({ stdout }) {
        return { rawStdout: stdout, text: stdout };
      },
      classifyError() {
        return null;
      },
      async executeDirect(req) {
        calls.push(id);
        const mode = behavior[id] ?? "ok";
        if (mode === "fail") {
          return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: `${id} simulated failure`,
            error: `${id} simulated failure`,
          };
        }
        fs.mkdirSync(path.join(req.workDir, "output"), { recursive: true });
        fs.writeFileSync(
          path.join(req.workDir, "output", "shot.tsx"),
          "export default () => null;",
        );
        return {
          ok: true,
          exitCode: 0,
          stdout: "ok",
          text: "ok",
        };
      },
    });
  }
  return { registry, calls };
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Worker single-compute fallback chain (non-mixed pool)", () => {
  it("stores default worker config as single codex-cli option without length-4 array and inherits fallback", () => {
    const dir = makeTempDir();
    const cfgPath = writeConfig(dir);
    const roster = buildRoleExecutionRoster({ repoRoot, configPath: cfgPath });
    expect(roster.workers.primary).toBe("codex-cli");
    expect(roster.workers.lastUsed.allocationSet).toBeUndefined();
    expect(roster.workers.lastUsed.adapterId).toBe("codex-cli");
    expect(roster.workers.lastUsed.model).toBe("fuhua/gpt-6.2-sol");
    expect(roster.workers.lastUsed.effort).toBe("high");
    expect(roster.workers.allocationSummary).toBe("codex-cli (fuhua/gpt-6.2-sol / high) × auto");
    expect(roster.workers.fallback).toBe("agy-cli");
    expect(roster.workers.registeredAdapters.map((a) => a.adapterId)).toEqual([
      "codex-cli",
      "agy-cli",
      "claude-cli",
    ]);

    const worldArch = loadPlatformRoleSlotConfig({
      repoRoot,
      configPath: cfgPath,
      role: "video_world_architect",
    });
    expect(worldArch.primary).toBe("codex-cli");
    expect(worldArch.effectiveEffort).toBe("high");
    expect(worldArch.fallback).toBe("agy-cli");
    expect(worldArch.availableExecutorIds).toEqual(["codex-cli", "agy-cli", "claude-cli"]);
  });

  it("scales single-compute concurrency past 4 and past legacy 64 cap", () => {
    const dir = makeTempDir();
    const cfgPath = writeConfig(dir);
    const tenSlots = resolveWorkerAllocationSet({
      repoRoot,
      configPath: cfgPath,
      role: "shot_coder",
      maxConcurrencyOverride: 10,
    });
    expect(tenSlots.concurrency).toBe(10);
    expect(tenSlots.source).toBe("role_last_used");
    expect(
      tenSlots.allocationSet.every((s) => s.adapterId === "codex-cli" && s.effort === "high"),
    ).toBe(true);

    const hundredSlots = resolveWorkerAllocationSet({
      repoRoot,
      configPath: cfgPath,
      role: "shot_coder",
      maxConcurrencyOverride: 100,
    });
    expect(hundredSlots.concurrency).toBe(100);

    const autoScaled = resolveWorkerAllocationSet({
      repoRoot,
      configPath: cfgPath,
      role: "shot_coder",
      taskCount: 12,
    });
    expect(autoScaled.concurrency).toBe(12);

    const legacyDir = makeTempDir("af-worker-legacy-");
    const legacyCfg = writeConfig(legacyDir, { useLegacyHomogeneousArray: true });
    const expandedLegacy = resolveWorkerAllocationSet({
      repoRoot,
      configPath: legacyCfg,
      role: "shot_coder",
      maxConcurrencyOverride: 8,
    });
    expect(expandedLegacy.concurrency).toBe(8);
    expect(expandedLegacy.allocationSet.every((s) => s.adapterId === "codex-cli")).toBe(true);
  });

  it("degrades disabled primary single-compute option to next enabled fallback and isolates per-slot failover", async () => {
    const disabledPrimaryDir = makeTempDir("af-worker-disabled-primary-");
    const disabledPrimaryCfg = writeConfig(disabledPrimaryDir, { disableCodex: true });
    const resolved = resolveWorkerAllocationSet({
      repoRoot,
      configPath: disabledPrimaryCfg,
      role: "shot_coder",
      taskCount: 6,
    });
    expect(resolved.concurrency).toBe(6);
    expect(resolved.allocationSet.every((s) => s.adapterId === "agy-cli")).toBe(true);
    expect(resolved.allocationSet[0]?.model).toBe("gemini-4-neon-xhigh");
    expect(resolved.allocationSet[0]?.effort).toBe("xhigh");

    const dir = makeTempDir("af-worker-per-slot-");
    const cfgPath = writeConfig(dir);
    let codexCalls = 0;
    const callsByTask: Record<string, string[]> = {};
    const registry = new RoleExecutorRegistry();
    for (const [id, kind] of [
      ["codex-cli", "codex_cli"],
      ["agy-cli", "agy_cli"],
      ["claude-cli", "claude_cli"],
    ] as const) {
      registry.register({
        kind,
        supportsMultimodal: true,
        supportsZeroMcp: true,
        supportsStructuredJson: true,
        parseOutput({ stdout }) {
          return { rawStdout: stdout, text: stdout };
        },
        classifyError() {
          return null;
        },
        async executeDirect(req) {
          const isTask2 = req.prompt.includes("UNIQUE_TASK_2");
          const taskKey = isTask2 ? "t2" : "other";
          callsByTask[taskKey] = [...(callsByTask[taskKey] ?? []), id];
          if (id === "codex-cli") codexCalls += 1;
          if (id === "codex-cli" && isTask2) {
            return {
              ok: false,
              exitCode: 1,
              stdout: "",
              stderr: "codex slot 2 failed",
              error: "codex slot 2 failed",
            };
          }
          fs.mkdirSync(path.join(req.workDir, "output"), { recursive: true });
          fs.writeFileSync(
            path.join(req.workDir, "output", "shot.tsx"),
            "export default () => null;",
          );
          return { ok: true, exitCode: 0, stdout: "ok", text: "ok" };
        },
      });
    }

    const out = await dispatchWorkerPoolBatch(
      {
        repoRoot,
        dataRoot: path.join(dir, "data"),
        domain: "video",
        slotRole: "shot_coder",
        configPath: cfgPath,
        useCircuitBreaker: false,
        tasks: [1, 2, 3, 4, 5, 6].map((n) => ({
          id: `t${n}`,
          brief: `Write shot ${n} UNIQUE_TASK_${n}`,
        })),
      },
      { executorRegistry: registry },
    );
    expect(out.ok).toBe(true);
    expect(out.concurrency).toBe(6);
    expect(codexCalls).toBe(6);
    expect(out.results.filter((r) => r.executorId === "codex-cli")).toHaveLength(5);
    const failedOne = out.results.find((r) => r.taskId === "t2");
    expect(failedOne?.executorId).toBe("agy-cli");
    expect(failedOne?.model).toBe("gemini-4-neon-xhigh");
    expect(failedOne?.effort).toBe("xhigh");
    expect(callsByTask.t2).toEqual(["codex-cli", "agy-cli"]);
  });

  it("falls back from codex-cli -> agy-cli as single-compute executors on failure", async () => {
    const dir = makeTempDir();
    const cfgPath = writeConfig(dir);
    const { registry, calls } = makeMockRegistry({ "codex-cli": "fail", "agy-cli": "ok" });

    const out = await dispatchWorkerPoolBatch(
      {
        repoRoot,
        dataRoot: path.join(dir, "data"),
        domain: "video",
        slotRole: "shot_coder",
        configPath: cfgPath,
        useCircuitBreaker: false,
        tasks: [{ id: "t1", brief: "Write shot 1" }],
      },
      { executorRegistry: registry },
    );
    expect(out.ok).toBe(true);
    expect(calls).toEqual(["codex-cli", "agy-cli"]);
    expect(out.results[0]?.executorId).toBe("agy-cli");
    expect(out.results[0]?.attemptTrace).toHaveLength(2);
    expect(out.results[0]?.attemptTrace?.[0]?.ok).toBe(false);
    expect(out.results[0]?.attemptTrace?.[1]?.ok).toBe(true);
  });

  it("chains codex-cli -> agy-cli -> claude-cli when first two single-compute options fail", async () => {
    const dir = makeTempDir();
    const cfgPath = writeConfig(dir);
    const { registry, calls } = makeMockRegistry({
      "codex-cli": "fail",
      "agy-cli": "fail",
      "claude-cli": "ok",
    });

    const out = await dispatchWorkerPoolBatch(
      {
        repoRoot,
        dataRoot: path.join(dir, "data"),
        domain: "video",
        slotRole: "shot_coder",
        configPath: cfgPath,
        useCircuitBreaker: false,
        tasks: [{ id: "t1", brief: "Write shot 1" }],
      },
      { executorRegistry: registry },
    );
    expect(out.ok).toBe(true);
    expect(calls).toEqual(["codex-cli", "agy-cli", "claude-cli"]);
    expect(out.results[0]?.executorId).toBe("claude-cli");
    expect(out.results[0]?.attemptTrace).toHaveLength(3);
  });

  it("skips disabled fallback executors and honors maxFallbackHops=0", async () => {
    const dir = makeTempDir();
    const cfgPath = writeConfig(dir, { disableAgy: true });
    const { registry, calls } = makeMockRegistry({
      "codex-cli": "fail",
      "agy-cli": "ok",
      "claude-cli": "ok",
    });

    const out = await dispatchWorkerPoolBatch(
      {
        repoRoot,
        dataRoot: path.join(dir, "data"),
        domain: "video",
        slotRole: "shot_coder",
        configPath: cfgPath,
        useCircuitBreaker: false,
        tasks: [{ id: "t1", brief: "Write shot 1" }],
      },
      { executorRegistry: registry },
    );
    expect(out.ok).toBe(true);
    expect(calls).toEqual(["codex-cli", "claude-cli"]);
    expect(out.results[0]?.executorId).toBe("claude-cli");

    const callsNoFb = makeMockRegistry({ "codex-cli": "fail", "claude-cli": "ok" });
    const noFbOut = await dispatchWorkerPoolBatch(
      {
        repoRoot,
        dataRoot: path.join(dir, "data2"),
        domain: "video",
        slotRole: "shot_coder",
        configPath: cfgPath,
        useCircuitBreaker: false,
        maxFallbackHops: 0,
        tasks: [{ id: "t2", brief: "Write shot 2" }],
      },
      { executorRegistry: callsNoFb.registry },
    );
    expect(noFbOut.ok).toBe(false);
    expect(callsNoFb.calls).toEqual(["codex-cli"]);
  });

  it("stops fallback immediately when aborted via AbortSignal", async () => {
    const dir = makeTempDir();
    const cfgPath = writeConfig(dir);
    const controller = new AbortController();
    const calls: string[] = [];
    const registry = new RoleExecutorRegistry();
    for (const [id, kind] of [
      ["codex-cli", "codex_cli"],
      ["agy-cli", "agy_cli"],
    ] as const) {
      registry.register({
        kind,
        supportsMultimodal: true,
        supportsZeroMcp: true,
        supportsStructuredJson: true,
        parseOutput({ stdout }) {
          return { rawStdout: stdout, text: stdout };
        },
        classifyError() {
          return null;
        },
        async executeDirect() {
          calls.push(id);
          controller.abort();
          return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: "aborted",
            error: "aborted",
          };
        },
      });
    }

    const out = await dispatchWorkerPoolBatch(
      {
        repoRoot,
        dataRoot: path.join(dir, "data"),
        domain: "video",
        slotRole: "shot_coder",
        configPath: cfgPath,
        useCircuitBreaker: false,
        signal: controller.signal,
        tasks: [{ id: "t-abort", brief: "Abort test" }],
      },
      { executorRegistry: registry },
    );
    expect(out.ok).toBe(false);
    expect(calls).toEqual(["codex-cli"]);
  });
});
