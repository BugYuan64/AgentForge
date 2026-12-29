import { type SpawnOptions, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { ReportBuilder } from "../../domains/video/src/video-code/report.js";
import {
  validateAgentsConfig,
  workerProcessEnv,
} from "../../domains/video/src/workers/discovery.js";
import type {
  IRoleExecutor,
  RoleExecutionResult,
} from "../../domains/video/src/workers/executors/types.js";
import { PipelineOrchestrator } from "../../domains/video/src/workers/orchestrator.js";
import { runPreflightCheck } from "../../domains/video/src/workers/preflight.js";
import { PlanTaskRecordSchema, TaskAttemptSchema } from "../../platform/contracts/index.js";
import type { PlatformStore } from "../../platform/core/store.js";
import {
  classifyUpstreamWorkerFailure,
  defaultWorkerCircuitBreaker,
  WorkerCircuitBreaker,
} from "../../platform/executors/circuitBreaker.js";
import { isSensitiveEnvKey, sanitizeWorkerEnv } from "../../platform/executors/processUtils.js";
import { createCliWorkerExecutor } from "../../platform/orchestration/cliWorkerExecutor.js";
import type { ScheduledWorkUnit } from "../../platform/orchestration/scheduler.js";

const cliStubs = vi.hoisted(() => ({
  spawn: vi.fn(),
  version: vi.fn(),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    spawn: (...args: Parameters<typeof original.spawn>) =>
      cliStubs.spawn(...args) ?? original.spawn(...args),
    spawnSync: (...args: Parameters<typeof original.spawnSync>) =>
      cliStubs.version(...args) ?? original.spawnSync(...args),
  };
});

const tempRoot = path.resolve(os.tmpdir());
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, "vc-resilience-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  defaultWorkerCircuitBreaker.reset();
  cliStubs.spawn.mockReset();
  cliStubs.version.mockReset();
  for (const dir of tempDirs.splice(0)) {
    if (path.dirname(dir) === tempRoot) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("worker environment isolation", () => {
  const secrets = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GITHUB_TOKEN",
    "CUSTOM_SECRET_KEY",
    "DB_PASSWORD",
    "AWS_ACCESS_KEY_ID",
    "app_session_token",
  ];

  it("strips sensitive host values and keeps runtime variables", () => {
    const runtimeEnv = { PATH: "worker-bin", HOME: "user", CODEX_HOME: "codex", NODE_ENV: "test" };
    const baseEnv = { ...runtimeEnv, ...Object.fromEntries(secrets.map((key) => [key, "secret"])) };
    for (const key of secrets) expect(isSensitiveEnvKey(key)).toBe(true);
    for (const key of Object.keys(runtimeEnv)) expect(isSensitiveEnvKey(key)).toBe(false);
    expect(sanitizeWorkerEnv(undefined, { baseEnv })).toEqual(runtimeEnv);
    expect(
      sanitizeWorkerEnv(
        { DB_PASSWORD: "worker-specific", OTHER_SECRET: "explicit" },
        {
          baseEnv,
          passEnv: [" openai_api_key "],
        },
      ),
    ).toEqual({
      ...runtimeEnv,
      OPENAI_API_KEY: "secret",
      DB_PASSWORD: "worker-specific",
      OTHER_SECRET: "explicit",
    });
  });

  it("lets callers pass selected host variables and explicit overrides to CLI processes", () => {
    vi.stubEnv("OPENAI_API_KEY", "provider-test-key");
    vi.stubEnv("GITHUB_TOKEN", "unrelated-test-token");
    expect(workerProcessEnv()).not.toHaveProperty("OPENAI_API_KEY");
    expect(workerProcessEnv()).not.toHaveProperty("GITHUB_TOKEN");
    const env = workerProcessEnv(
      { CUSTOM_SECRET_KEY: "explicit" },
      { passEnv: ["OPENAI_API_KEY"] },
    );
    expect(env).toMatchObject({
      OPENAI_API_KEY: "provider-test-key",
      CUSTOM_SECRET_KEY: "explicit",
    });
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(workerProcessEnv(undefined, { stripSecrets: false }).GITHUB_TOKEN).toBe(
      "unrelated-test-token",
    );
  });
});

describe("worker circuit breaker", () => {
  it.each([
    ["client_not_allowed", "http_403_auth", 300_000],
    ["403 Forbidden", "http_403_auth", 300_000],
    ["HTTP 429 Too Many Requests", "http_429_rate_limit", 60_000],
    ["rate_limit", "http_429_rate_limit", 60_000],
  ])("classifies %s and applies a model-scoped cooldown", (text, kind, cooldownMs) => {
    let now = 10_000;
    const breaker = new WorkerCircuitBreaker(() => now);
    expect(classifyUpstreamWorkerFailure(text)).toMatchObject({
      kind,
      shouldTripCircuit: true,
      cooldownMs,
    });
    expect(breaker.recordFailure("primary", text, "Model-A").tripped).toBe(true);
    expect(breaker.check("primary", "model-a")).toMatchObject({
      open: true,
      kind,
      remainingMs: cooldownMs,
      cooldownUntil: new Date(now + cooldownMs).toISOString(),
    });
    expect(breaker.check("primary", "model-b").open).toBe(false);
    now += cooldownMs;
    expect(breaker.check("primary", "model-a").open).toBe(false);
  });

  it("leaves syntax errors alone and clears cooldown after success", () => {
    const breaker = new WorkerCircuitBreaker();
    expect(
      breaker.recordFailure("primary", "source.ts(14,19): error TS1005: ',' expected").tripped,
    ).toBe(false);
    expect(breaker.check("primary").open).toBe(false);
    breaker.recordFailure("primary", "HTTP 429");
    expect(breaker.check("primary", "model-a").open).toBe(true);
    breaker.recordSuccess("primary", "model-a");
    expect(breaker.snapshot()).toEqual([]);
  });
});

function mockOrchestrator(primary: IRoleExecutor["execute"]) {
  const workspace = new VideoWorkspace(tempDir());
  const repoRoot = process.cwd();
  const project = workspace.createProject({
    id: "resilience",
    name: "Resilience",
    templateId: "tpl-product-promo",
  });
  const breaker = new WorkerCircuitBreaker();
  const fallback = vi.fn<IRoleExecutor["execute"]>(async (req) => ({
    ok: true,
    executorId: "fallback",
    summary: "Fallback storyboard",
    durationMs: 1,
    storyboard: req.project.storyboard,
  }));
  const orchestrator = new PipelineOrchestrator({
    workspace,
    renderer: new VideoRenderer(workspace, { repoRoot }),
    qcVerifier: new QcVerifier(workspace),
    reportBuilder: new ReportBuilder(workspace),
    repoRoot,
    circuitBreaker: breaker,
    config: validateAgentsConfig({
      executors: {
        primary: { kind: "builtin_api", model: "configured-model" },
        fallback: { kind: "deterministic_local" },
      },
      workers: {
        director: { primary: "primary", fallback: "fallback", maxRetries: 2 },
        template_filler: { primary: "fallback" },
        shot_coder: { primary: "fallback" },
        visual_reviewer: { primary: "fallback" },
      },
    }),
    executorOverrides: {
      primary: { id: "primary", kind: "builtin_api", isAvailable: () => true, execute: primary },
      fallback: {
        id: "fallback",
        kind: "deterministic_local",
        isAvailable: () => true,
        execute: fallback,
      },
    },
  });
  const dispatch = (overrides?: { fallbackExecutorId: string | null }) =>
    orchestrator.dispatchWorker({
      projectId: project.id,
      role: "director",
      brief: "Draft a storyboard",
      triggeredBy: "external_brain",
      model: "requested-model",
      autoApply: false,
      ...overrides,
    });
  return { breaker, fallback, dispatch };
}

function workerFailure(error: string): RoleExecutionResult {
  return { ok: false, executorId: "primary", summary: "Worker failed", error, durationMs: 1 };
}

describe("pipeline fallback", () => {
  it.each([
    ["HTTP 403 client_not_allowed", "http_403_auth"],
    ["HTTP 429 Too Many Requests", "http_429_rate_limit"],
  ])(
    "falls back immediately on %s and skips the primary on subsequent calls",
    async (error, kind) => {
      const primary = vi.fn<IRoleExecutor["execute"]>().mockResolvedValue(workerFailure(error));
      const { breaker, fallback, dispatch } = mockOrchestrator(primary);
      const expectedAttempt = { executorId: "fallback", usedFallback: true, status: "succeeded" };
      expect((await dispatch()).attempt).toMatchObject(expectedAttempt);
      expect(primary).toHaveBeenCalledTimes(1);
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(breaker.check("primary", "requested-model")).toMatchObject({ open: true, kind });
      expect(breaker.check("primary", "configured-model").open).toBe(false);
      expect((await dispatch()).attempt).toMatchObject(expectedAttempt);
      expect(primary).toHaveBeenCalledTimes(1);
      expect(fallback).toHaveBeenCalledTimes(2);

      await expect(dispatch({ fallbackExecutorId: null })).rejects.toThrow(
        /circuit is open .* until .*No fallback/,
      );
      breaker.recordFailure("fallback", "HTTP 429");
      await expect(dispatch()).rejects.toThrow(/Executor 'fallback' circuit is open/);
      expect(fallback).toHaveBeenCalledTimes(2);
    },
  );

  it("uses the configured retry count for ordinary worker failures", async () => {
    const primary = vi
      .fn<IRoleExecutor["execute"]>()
      .mockResolvedValue(workerFailure("Invalid TS syntax"));
    const { breaker, dispatch } = mockOrchestrator(primary);
    expect((await dispatch()).attempt).toMatchObject({ usedFallback: true, status: "succeeded" });
    expect(primary).toHaveBeenCalledTimes(3);
    expect(breaker.snapshot()).toEqual([]);
  });
});

interface CliOutput {
  stdout?: string;
  stderr?: string;
  code?: number;
  hang?: boolean;
  submission?: { attemptId: string; taskId: string; summary: string };
}

function recordInvocation(
  log: string,
  args: string[],
  prompt: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  fs.writeFileSync(
    log,
    JSON.stringify({
      args,
      prompt,
      cwd,
      allowed: env.OPENAI_API_KEY,
      unrelated: env.GITHUB_TOKEN,
    }),
  );
}

const subprocessAvailable = !spawnSync(process.execPath, ["--version"]).error;

function mockCli(root: string, id: string, output: CliOutput) {
  const script = path.join(root, `${id}.cjs`);
  const log = path.join(root, `${id}.json`);
  const launcher = path.join(root, process.platform === "win32" ? `${id}.cmd` : id);
  fs.writeFileSync(
    script,
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args.includes("--version") || args.includes("--help")) {
      console.log("mock-cli 1.0.0");
    } else {
      fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({
        args, prompt: fs.readFileSync(0, "utf8"), cwd: process.cwd(),
        allowed: process.env.OPENAI_API_KEY, unrelated: process.env.GITHUB_TOKEN,
      }));
      const output = ${JSON.stringify(output)};
      if (output.stdout) console.log(output.stdout);
      if (output.stderr) console.error(output.stderr);
      if (output.submission) fs.writeFileSync("submission.json", JSON.stringify(output.submission));
      if (output.hang) setInterval(() => {}, 10_000);
      process.exitCode = output.code ?? 0;
    }
  `,
  );
  fs.writeFileSync(
    launcher,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o700 },
  );
  return { launcher, log, output };
}

function stubRestrictedProcessLaunch(clis: ReturnType<typeof mockCli>[]) {
  if (subprocessAvailable) return;
  const resolveMock = (command: string, args: string[]) =>
    clis.find(({ launcher }) => command === launcher || args[4]?.startsWith(`""${launcher}"`));
  cliStubs.version.mockImplementation((command: string, args: string[]) => {
    if (!resolveMock(command, args) || !/--(?:version|help)/.test(args.join(" "))) return undefined;
    return { status: 0, stdout: "mock-cli 1.0.0\n", stderr: "" };
  });
  cliStubs.spawn.mockImplementation((command: string, args: string[], options: SpawnOptions) => {
    const cli = resolveMock(command, args);
    if (!cli) return undefined;
    const cliArgs =
      command === cli.launcher
        ? args
        : [...(args[4] ?? "").slice(1, -1).matchAll(/"([^"]*)"/g)]
            .slice(1)
            .map((match) => match[1]!);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const prompt: Buffer[] = [];
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        prompt.push(chunk);
        callback();
      },
    });
    const child = Object.assign(new EventEmitter(), { stdout, stderr, stdin });
    stdin.on("finish", () => {
      recordInvocation(
        cli.log,
        cliArgs,
        Buffer.concat(prompt).toString("utf8"),
        String(options.cwd),
        options.env ?? {},
      );
      if (cli.output.stdout) stdout.write(cli.output.stdout);
      if (cli.output.stderr) stderr.write(cli.output.stderr);
      if (cli.output.submission) {
        fs.writeFileSync(
          path.join(String(options.cwd), "submission.json"),
          JSON.stringify(cli.output.submission),
        );
      }
      if (!cli.output.hang) {
        stdout.end();
        stderr.end();
        child.emit("close", cli.output.code ?? 0, null);
      }
    });
    if (cli.output.hang) stdout.on("close", () => child.emit("close", null, "SIGKILL"));
    return child;
  });
}

describe("live preflight", () => {
  it("keeps fast mode local and reports live 403, 429, and success from the CLI", async () => {
    const root = tempDir();
    const codexHome = path.join(root, "codex-home");
    fs.mkdirSync(codexHome);
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      'model = "model-from-home"\n[mcp_servers.test]\ncommand = "never-start"\n',
    );
    vi.stubEnv("OPENAI_API_KEY", "explicit-provider-test-key");
    vi.stubEnv("GITHUB_TOKEN", "unrelated-test-token");
    const rejected = mockCli(root, "rejected", { stderr: "HTTP 403 client_not_allowed", code: 1 });
    const limited = mockCli(root, "limited", { stdout: "HTTP 429 Too Many Requests", code: 1 });
    const ready = mockCli(root, "ready", { stdout: "OK" });
    stubRestrictedProcessLaunch([rejected, limited, ready]);
    const configPath = path.join(root, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        schemaVersion: 5,
        executors: {
          rejected: { kind: "codex_cli", binary: rejected.launcher },
          limited: { kind: "claude_cli", binary: limited.launcher, model: "test-model" },
          ready: {
            kind: "codex_cli",
            binary: ready.launcher,
            passEnv: ["OPENAI_API_KEY"],
            model: "model-override",
          },
        },
      }),
    );
    const options = { repoRoot: root, codexHome, targets: ["rejected", "limited", "ready"] };
    const fast = await runPreflightCheck(options);
    expect(fast).toMatchObject({ probeMode: "fast", ok: true });
    expect(
      fast.results.every(
        (target) => target.status === "ready" && target.liveHandshake === undefined,
      ),
    ).toBe(true);
    for (const cli of [rejected, limited, ready]) expect(fs.existsSync(cli.log)).toBe(false);
    expect(defaultWorkerCircuitBreaker.snapshot()).toEqual([]);

    const success = vi.spyOn(defaultWorkerCircuitBreaker, "recordSuccess");
    const live = await runPreflightCheck({ ...options, probeMode: "live" });
    expect(live).toMatchObject({ probeMode: "live", ok: false });
    expect(live.results).toMatchObject([
      {
        status: "blocked",
        effectiveModel: "model-from-home",
        circuitState: { open: true, kind: "http_403_auth" },
        fallbackHint: expect.any(String),
        liveHandshake: { attempted: true, ok: false, detail: "HTTP 403 client_not_allowed" },
      },
      {
        status: "degraded",
        circuitState: { open: true, kind: "http_429_rate_limit" },
        fallbackHint: expect.any(String),
        liveHandshake: { attempted: true, ok: false, detail: "HTTP 429 Too Many Requests" },
      },
      { status: "ready", liveHandshake: { attempted: true, ok: true, detail: "OK" } },
    ]);
    expect(defaultWorkerCircuitBreaker.check("rejected", "model-from-home").open).toBe(true);
    expect(defaultWorkerCircuitBreaker.check("limited", "test-model").open).toBe(true);
    expect(success).toHaveBeenCalledWith("ready", "model-override");
    const first = JSON.parse(fs.readFileSync(rejected.log, "utf8"));
    expect(first).toMatchObject({
      args: [
        "exec",
        "--profile",
        "agentforge-worker",
        "--sandbox",
        "read-only",
        "--ephemeral",
        "--skip-git-repo-check",
        "--color",
        "never",
        "--model",
        "model-from-home",
        "-",
      ],
      prompt: "Reply with OK",
    });
    expect(first).not.toHaveProperty("allowed");
    expect(
      fs.readFileSync(path.join(codexHome, "agentforge-worker.config.toml"), "utf8"),
    ).toContain("[mcp_servers.test]\nenabled = false");
    const passed = JSON.parse(fs.readFileSync(ready.log, "utf8"));
    expect(passed.allowed).toBe("explicit-provider-test-key");
    expect(passed).not.toHaveProperty("unrelated");
    const claude = JSON.parse(fs.readFileSync(limited.log, "utf8"));
    expect(claude.args).toEqual(
      expect.arrayContaining([
        "--permission-mode",
        "dontAsk",
        "--permission-prompts",
        "none",
        "--strict-mcp-config",
      ]),
    );
    for (const probe of [first, passed, claude]) {
      expect(path.basename(probe.cwd)).toMatch(/^vc-preflight-/);
      expect(fs.existsSync(probe.cwd)).toBe(false);
    }

    const repeat = await runPreflightCheck({ ...options, targets: ["rejected", "limited"] });
    expect(repeat.results).toMatchObject([
      { status: "blocked", circuitState: { open: true, cooldownUntil: expect.any(String) } },
      { status: "degraded", circuitState: { open: true, cooldownUntil: expect.any(String) } },
    ]);
    expect(repeat.results.every((target) => target.liveHandshake === undefined)).toBe(true);
  });

  it("bounds a hung handshake and removes its temporary work directory", async () => {
    const root = tempDir();
    const hung = mockCli(root, "hung", { hang: true });
    stubRestrictedProcessLaunch([hung]);
    const configPath = path.join(root, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        schemaVersion: 5,
        executors: { hung: { kind: "claude_cli", binary: hung.launcher } },
      }),
    );
    const live = await runPreflightCheck({
      repoRoot: root,
      targets: ["hung"],
      probeMode: "live",
      liveProbeTimeoutMs: 800,
    });
    expect(live.results[0]).toMatchObject({
      status: "degraded",
      liveHandshake: {
        attempted: true,
        ok: false,
        detail: "Live handshake timed out after 800 ms",
      },
    });
    const probe = JSON.parse(fs.readFileSync(hung.log, "utf8"));
    expect(fs.existsSync(probe.cwd)).toBe(false);
    expect(defaultWorkerCircuitBreaker.snapshot()).toEqual([]);
  });
});

describe("platform CLI worker", () => {
  it("trips on upstream failures, skips an open executor, and honors passEnv on another model", async () => {
    const root = tempDir();
    const workDir = path.join(root, "worker");
    fs.mkdirSync(workDir);
    const identity = { planId: "plan", projectId: "project", planRevision: 1 };
    const now = new Date().toISOString();
    const task = PlanTaskRecordSchema.parse({
      ...identity,
      id: "task",
      title: "Task",
      objective: "Submit result",
      capability: "custom.report",
      outputSpec: { kind: "report" },
      createdAt: now,
      updatedAt: now,
      executorPolicy: { mode: "worker", model: "rejected-model" },
    });
    const attempt = TaskAttemptSchema.parse({
      ...identity,
      attemptId: "attempt",
      taskId: task.id,
      attemptNumber: 1,
      ownerId: "test-owner",
      executorId: "mock-cli",
      status: "running",
      stagingDir: path.join(workDir, "staging"),
      startedAt: now,
    });
    // The CLI runner only uses the scheduled task, attempt, executor and claim keys.
    const unit = {
      task,
      attempt,
      executorId: attempt.executorId,
      claimKeys: [],
    } as unknown as ScheduledWorkUnit;
    const store = {
      transaction: (callback: () => void) => callback(),
      assertAttemptLeaseHeld: vi.fn(),
      updateAttemptWorkerPid: vi.fn(),
      getAttempt: () => attempt,
    } as unknown as PlatformStore;
    const bundle = {
      workDir,
      stagingDir: attempt.stagingDir,
      inputsDir: path.join(workDir, "inputs"),
      contractPath: path.join(workDir, "task.md"),
      mcpConfigPath: path.join(workDir, "mcp.json"),
      logPath: path.join(workDir, "worker.log"),
      stagedInputs: {},
    };
    const failed = mockCli(root, "platform-rejected", {
      stderr: "HTTP 429 Too Many Requests",
      code: 1,
    });
    const ready = mockCli(root, "platform-ready", {
      submission: { attemptId: attempt.attemptId, taskId: task.id, summary: "Complete" },
    });
    // Platform commands and preflight share the safe Windows batch invocation format.
    stubRestrictedProcessLaunch([failed, ready]);
    vi.stubEnv("OPENAI_API_KEY", "allowed-test-key");
    vi.stubEnv("GITHUB_TOKEN", "unrelated-test-token");
    const succeeded = vi.spyOn(defaultWorkerCircuitBreaker, "recordSuccess");
    const execute = createCliWorkerExecutor({
      store,
      resolveCommand: ({ unit: work }) => ({
        command:
          work.task.executorPolicy.model === "rejected-model" ? failed.launcher : ready.launcher,
        args: [],
        passEnv: ["OPENAI_API_KEY"],
      }),
    });
    const signal = new AbortController().signal;
    await expect(execute({ unit, bundle, signal })).rejects.toThrow(/HTTP 429 Too Many Requests/);
    expect(defaultWorkerCircuitBreaker.check(unit.executorId, "rejected-model").open).toBe(true);
    const failedLog = fs.readFileSync(failed.log, "utf8");
    fs.writeFileSync(failed.log, "unchanged");
    await expect(execute({ unit, bundle, signal })).rejects.toThrow(/circuit is open .* until /);
    expect(fs.readFileSync(failed.log, "utf8")).toBe("unchanged");
    expect(JSON.parse(failedLog)).not.toHaveProperty("unrelated");

    unit.task.executorPolicy.model = "ready-model";
    await expect(execute({ unit, bundle, signal })).resolves.toMatchObject({
      submission: { summary: "Complete" },
    });
    expect(succeeded).toHaveBeenCalledWith(unit.executorId, "ready-model");
    const invocation = JSON.parse(fs.readFileSync(ready.log, "utf8"));
    expect(invocation.allowed).toBe("allowed-test-key");
    expect(invocation).not.toHaveProperty("unrelated");
  });
});
