import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INTERACTIVE_PROMPT_ERROR_CODE } from "../../platform/contracts/executorRuntime.js";
import { ROLE_NEEDS_INPUT_FILENAME } from "../../platform/contracts/roles.js";
import { auditWorkerRun } from "../../platform/executors/audit.js";
import { claudeCliExecutorPlugin } from "../../platform/executors/builtin/claudeCli.js";
import { WorkerCircuitBreaker } from "../../platform/executors/circuitBreaker.js";
import {
  buildAgyIsolationSettings,
  buildClaudeIsolationBundle,
} from "../../platform/executors/isolation.js";
import { type RoleExecutorPlugin, RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import { runRoleExecutor } from "../../platform/executors/runner.js";
import { dispatchPlatformDirector } from "../../platform/roles/director/dispatcher.js";
import { assembleWorkerBundle } from "../../platform/roles/shared/bundleAssembler.js";
import { executePlatformRoleTask } from "../../platform/roles/shared/roleKernel.js";
import { SingleInstanceSlotLock } from "../../platform/roles/shared/singleInstanceLock.js";
import { dispatchWorkerPoolBatch } from "../../platform/roles/worker/poolDispatcher.js";
import { WorkerRoleSlotRegistry } from "../../platform/roles/worker/slotRegistry.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const tempDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTinyPng(filePath: string): string {
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
    "base64",
  );
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, pngBytes);
  return filePath;
}

function getFlagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Route A — Layer 1: Non-interactive executor isolation flags", () => {
  it("adds --permission-prompts none to buildClaudeIsolationBundle", () => {
    const workDir = makeTmpDir("af-route-a-claude-iso-");
    const bundle = buildClaudeIsolationBundle(
      { model: "claude-sonnet-4-5", allowedMcps: [] },
      workDir,
    );
    expect(getFlagValue(bundle.args, "--permission-mode")).toBe("dontAsk");
    expect(getFlagValue(bundle.args, "--permission-prompts")).toBe("none");
  });

  it("disallows interactive prompt tools across all non-empty-tool Claude modes", async () => {
    const workDir = makeTmpDir("af-route-a-claude-modes-");
    const img = makeTinyPng(path.join(workDir, "frame.png"));
    const cases: Array<{
      name: string;
      sandbox: "read-only" | "workspace-write";
      attachments?: string[];
      claudeEmptyTools?: boolean;
    }> = [
      { name: "read-only", sandbox: "read-only" },
      { name: "workspace-write", sandbox: "workspace-write" },
      { name: "attachments", sandbox: "workspace-write", attachments: [img] },
      { name: "empty-tools", sandbox: "read-only", claudeEmptyTools: true },
    ];

    for (const c of cases) {
      const launch = await claudeCliExecutorPlugin.prepareCliLaunch!({
        executorId: "claude-cli",
        def: { id: "claude-cli", kind: "claude_cli", binary: process.execPath },
        workDir: path.join(workDir, c.name),
        prompt: "Test prompt",
        sandbox: c.sandbox,
        attachments: c.attachments,
        claudeEmptyTools: c.claudeEmptyTools,
      });
      expect(getFlagValue(launch.args, "--permission-prompts")).toBe("none");
      if (c.claudeEmptyTools) {
        expect(getFlagValue(launch.args, "--tools")).toBe("");
      } else {
        const disallowed = (getFlagValue(launch.args, "--disallowedTools") ?? "").split(",");
        expect(disallowed).toEqual(
          expect.arrayContaining(["AskUserQuestion", "EnterPlanMode", "ExitPlanMode"]),
        );
      }
    }
  });

  it("removes toolPermission request-review from agy read-only and supports printTimeoutSec", () => {
    const ro = buildAgyIsolationSettings({
      model: "gemini-4-neon-xhigh",
      sandbox: "read-only",
    });
    expect(ro.settings.toolPermission).toBeUndefined();
    expect((ro.settings.permissions as { deny: string[] }).deny).toContain("write_file(*)");
    expect(ro.args).not.toContain("--print-timeout");

    const timed = buildAgyIsolationSettings({
      model: "gemini-4-neon-xhigh",
      sandbox: "read-only",
      printTimeoutSec: 120,
    });
    expect(getFlagValue(timed.args, "--print-timeout")).toBe("120s");
  });
});

describe("Route A — Layer 3: Stream fast-fail & audit observability", () => {
  it("inspects Claude stream lines for interactive tool calls without stalling progress", () => {
    const inspect = claudeCliExecutorPlugin.inspectStreamLine!;
    expect(inspect("", {})).toEqual({ isProgress: false });
    expect(inspect(JSON.stringify({ type: "system", subtype: "init" }), {})).toEqual({
      isProgress: true,
    });
    expect(
      inspect(
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
        }),
        {},
      ),
    ).toEqual({ isProgress: true });
    expect(
      inspect(
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Working..." }] },
        }),
        {},
      ),
    ).toEqual({ isProgress: true });
    expect(inspect(JSON.stringify({ type: "result", result: "{}" }), {})).toEqual({
      isProgress: true,
    });

    const partialHit = inspect(
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_start",
          content_block: { type: "tool_use", name: "AskUserQuestion" },
        },
      }),
      {},
    );
    expect(partialHit.errorCode).toBe(INTERACTIVE_PROMPT_ERROR_CODE);
    expect(partialHit.tripCircuit).toBe(false);
    expect(partialHit.fatalError).toContain("AskUserQuestion");

    const assistantHit = inspect(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "AskUserQuestion", input: {} }] },
      }),
      {},
    );
    expect(assistantHit.errorCode).toBe(INTERACTIVE_PROMPT_ERROR_CODE);
    expect(assistantHit.tripCircuit).toBe(false);
    expect(assistantHit.fatalError).toContain("AskUserQuestion");
  });

  it("aborts runRoleExecutor immediately on AskUserQuestion without tripping WorkerCircuitBreaker", async () => {
    const workDir = makeTmpDir("af-route-a-fastfail-");
    const scriptPath = path.join(workDir, "fake-claude.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        `const evt = { type: "assistant", message: { content: [{ type: "tool_use", name: "AskUserQuestion", input: { question: "Pick one" } }] } };`,
        `process.stdout.write(JSON.stringify(evt) + "\\n");`,
        `setTimeout(() => process.exit(0), 30000);`,
      ].join("\n"),
      "utf8",
    );

    const testPlugin: RoleExecutorPlugin = {
      ...claudeCliExecutorPlugin,
      prepareCliLaunch: async () => ({
        binary: process.execPath,
        args: [scriptPath],
        allowedMcpIds: [],
      }),
    };
    const registry = new RoleExecutorRegistry();
    registry.register(testPlugin);
    const breaker = new WorkerCircuitBreaker();

    const result = await runRoleExecutor({
      registry,
      circuitBreaker: breaker,
      useCircuitBreaker: true,
      timeoutSec: 30,
      request: {
        executorId: "claude-cli-test-interactive",
        def: { id: "claude-cli-test-interactive", kind: "claude_cli", binary: process.execPath },
        workDir,
        prompt: "Run headless",
        sandbox: "read-only",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(INTERACTIVE_PROMPT_ERROR_CODE);
    expect(result.retryable).toBe(false);
    expect(result.failureClassification).toBeNull();
    expect(result.durationMs).toBeLessThan(10_000);
    expect(breaker.snapshot()).toEqual([]);
    expect(breaker.check("claude-cli-test-interactive").open).toBe(false);
  });

  it("records permission_denials and interactive tool calls in auditWorkerRun", () => {
    const ndjson = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", name: "AskUserQuestion", input: {} }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      }),
      JSON.stringify({
        type: "result",
        result: "denied",
        permission_denials: [{ tool_name: "Bash" }, { tool: "Write" }],
        usage: { input_tokens: 12, output_tokens: 6 },
      }),
    ].join("\n");

    const summary = auditWorkerRun({
      kind: "claude_cli",
      stdout: ndjson,
      exitCode: 0,
      durationMs: 250,
    });
    expect(summary.suspiciousHits).toEqual(
      expect.arrayContaining([
        "interactive_tool:AskUserQuestion",
        "permission_denied:Bash",
        "permission_denied:Write",
      ]),
    );
  });
});

describe("Route A — Layer 2: Structured needs_input escalation & draft-preserving resume", () => {
  it("short-circuits executePlatformRoleTask on output/needs-input.json with zero repair retries", async () => {
    const workerDir = makeTmpDir("af-route-a-kernel-");
    const outputDir = path.join(workerDir, "output");
    fs.mkdirSync(outputDir, { recursive: true });
    const validatorSpy = vi.fn(() => ({ ok: true, blockingIssues: [] }));
    const executeSpy = vi.fn(async () => {
      fs.writeFileSync(
        path.join(outputDir, ROLE_NEEDS_INPUT_FILENAME),
        JSON.stringify({
          status: "needs_input",
          summary: "Need user choice on visual aspect ratio before generating plan.",
          blockingQuestions: [
            {
              id: "aspect_ratio",
              question: "Which aspect ratio should be targeted?",
              options: ["16:9", "9:16"],
              defaultOption: "16:9",
            },
          ],
        }),
        "utf8",
      );
      return { ok: true, rawText: "{}" };
    });

    const outcome = await executePlatformRoleTask({
      task: { id: "t1" },
      workerDir,
      outputDir,
      basePrompt: "Draft output",
      initialAttachments: [],
      maxRepairAttempts: 2,
      executeAttempt: executeSpy,
      validator: { validate: validatorSpy },
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe("needs_input");
    expect(outcome.attempts).toBe(1);
    expect(outcome.needsInput?.blockingQuestions[0]?.id).toBe("aspect_ratio");
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(validatorSpy).not.toHaveBeenCalled();
  });

  it("escalates needs_input from Director and restores drafts + resolved answers on resume", async () => {
    const dataRoot = makeTmpDir("af-route-a-director-");
    const lock = new SingleInstanceSlotLock();

    const first = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot,
      projectId: "proj-director-needs-input",
      domain: "image",
      mode: "ideation",
      brief: "Create a product launch poster.",
      slotLock: lock,
      executorOverride: {
        id: "stub-director",
        kind: "deterministic_local",
        async execute(req) {
          const outDir = path.dirname(req.outputFilePath);
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(path.join(outDir, "draft-notes.txt"), "kept-director-draft", "utf8");
          fs.writeFileSync(
            path.join(outDir, ROLE_NEEDS_INPUT_FILENAME),
            JSON.stringify({
              status: "needs_input",
              summary: "Need brand tone before proposing concepts.",
              blockingQuestions: [
                {
                  id: "brand_tone",
                  question: "Select visual tone",
                  options: ["Minimal editorial", "Bold neon"],
                  defaultOption: "Minimal editorial",
                },
              ],
            }),
            "utf8",
          );
          return { ok: true, rawText: "{}" };
        },
      },
    });

    expect(first.status).toBe("needs_input");
    expect(first.blockingQuestions).toHaveLength(1);
    expect(first.resumeWorkDir).toBe(first.isolatedWorkDir);
    expect(fs.existsSync(path.join(first.resumeWorkDir!, "output", "draft-notes.txt"))).toBe(true);

    let resumedPrompt = "";
    let restoredContent = "";
    let resolvedAnswersJson = "";
    let leakedNeedsInputFile = true;

    const resumed = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot,
      projectId: "proj-director-needs-input",
      domain: "image",
      mode: "ideation",
      brief: "Create a product launch poster.",
      resumeFromWorkDir: first.resumeWorkDir,
      resolvedAnswers: { brand_tone: "Minimal editorial" },
      slotLock: lock,
      executorOverride: {
        id: "stub-director",
        kind: "deterministic_local",
        async execute(req) {
          resumedPrompt = req.prompt;
          const outDir = path.dirname(req.outputFilePath);
          restoredContent = fs.readFileSync(path.join(outDir, "draft-notes.txt"), "utf8");
          leakedNeedsInputFile = fs.existsSync(path.join(outDir, ROLE_NEEDS_INPUT_FILENAME));
          resolvedAnswersJson = fs.readFileSync(
            path.join(req.workerDir, "context", "resolved-answers.json"),
            "utf8",
          );
          const payload = {
            schemaVersion: 1,
            domain: "image",
            briefSummary: "Minimal editorial product launch poster",
            proposals: [
              {
                id: "opt-a",
                title: "Swiss Grid Poster",
                styleDirection: "Minimal editorial typography",
                flowStructure: ["Hero product frame", "Asymmetric typographic footer"],
                differentiators: ["Clean hierarchy", "Strict baseline grid"],
                toolingAndAssets: ["HTML template"],
                tradeoffs: "Lower ornament density",
              },
              {
                id: "opt-b",
                title: "Studio Shadow Poster",
                styleDirection: "Soft architectural shadow study",
                flowStructure: ["Centered pedestal silhouette", "Bottom spec band"],
                differentiators: ["Tactile lighting", "Deep shadow falloff"],
                toolingAndAssets: ["HTML template"],
                tradeoffs: "Requires crisp silhouette",
              },
              {
                id: "opt-c",
                title: "Monochrome Print Poster",
                styleDirection: "High-contrast matte print look",
                flowStructure: ["Full-bleed split headline", "Edge-aligned seal mark"],
                differentiators: ["Strong focal contrast", "Matte ink grain"],
                toolingAndAssets: ["HTML template"],
                tradeoffs: "Minimal color variance",
              },
            ],
            recommendedProposalId: "opt-a",
            comparisonSummary: "Three minimal editorial launch concepts.",
          };
          fs.writeFileSync(req.outputFilePath, JSON.stringify(payload, null, 2), "utf8");
          return { ok: true, output: payload, rawText: JSON.stringify(payload) };
        },
      },
    });

    expect(resumed.status).toBe("completed");
    expect(resumedPrompt).toContain("## Resolved User Decisions (Authoritative)");
    expect(resumedPrompt).toContain("Minimal editorial");
    expect(restoredContent).toBe("kept-director-draft");
    expect(leakedNeedsInputFile).toBe(false);
    expect(JSON.parse(resolvedAnswersJson)).toEqual({
      schemaVersion: 1,
      answers: { brand_tone: "Minimal editorial" },
    });
  });

  it("preserves workerDir drafts on needs_input even when cleanupWorkerDir is true, and resumes cleanly", async () => {
    const dataRoot = makeTmpDir("af-route-a-worker-");
    const configPath = path.join(dataRoot, "workers.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          schemaVersion: 5,
          executors: {
            "stub-worker": { kind: "deterministic_local", enabled: true },
          },
          roles: {
            workers: {
              enabled: true,
              maxConcurrency: 1,
              adapters: [{ id: "stub-worker", executorId: "stub-worker", enabled: true }],
              lastUsed: {
                allocationSet: [{ slotIndex: 0, adapterId: "stub-worker" }],
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const slotRegistry = new WorkerRoleSlotRegistry();
    slotRegistry.register({
      role: "test_route_a_worker",
      domain: "image",
      description: "Test slot for needs_input escalation",
      defaultSkills: [],
      defaultMaxConcurrency: 1,
      defaultTimeoutSec: 30,
    });

    const executorRegistry = new RoleExecutorRegistry();
    const resumeState = { observedDraft: "", observedAnswers: "" };
    executorRegistry.register({
      kind: "deterministic_local",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      async executeDirect(req) {
        const outDir = path.join(req.workDir, "output");
        fs.mkdirSync(outDir, { recursive: true });
        if (req.metadata?.phase === "ask") {
          fs.writeFileSync(path.join(outDir, "partial.txt"), "worker-partial-draft", "utf8");
          fs.writeFileSync(
            path.join(outDir, ROLE_NEEDS_INPUT_FILENAME),
            JSON.stringify({
              status: "needs_input",
              summary: "Need target format confirmation.",
              blockingQuestions: [
                {
                  id: "format",
                  question: "Choose output format",
                  options: ["PNG", "WEBP"],
                  defaultOption: "PNG",
                },
              ],
            }),
            "utf8",
          );
          return { ok: true, stdout: "{}", exitCode: 0, text: "{}" };
        }
        resumeState.observedDraft = fs.readFileSync(path.join(outDir, "partial.txt"), "utf8");
        resumeState.observedAnswers = fs.readFileSync(
          path.join(req.workDir, "context", "resolved-answers.json"),
          "utf8",
        );
        fs.writeFileSync(path.join(outDir, "final.txt"), "done", "utf8");
        return { ok: true, stdout: '{"done":true}', exitCode: 0, text: '{"done":true}' };
      },
      parseOutput: ({ stdout }) => ({ text: stdout, rawStdout: stdout }),
      classifyError: () => null,
      listModels: (def) => ({ executorId: def.id, kind: def.kind, available: true, models: [] }),
      validateModel: () => ({
        ok: true,
        supportsMultimodal: false,
        detail: "ok",
        availableModels: [],
      }),
      probe: async () => ({ available: true, status: "ready", detail: "ok" }),
    });

    const firstBatch = await dispatchWorkerPoolBatch(
      {
        repoRoot: REPO_ROOT,
        dataRoot,
        domain: "image",
        slotRole: "test_route_a_worker",
        configPath,
        cleanupWorkerDir: true,
        maxFallbackHops: 0,
        tasks: [
          {
            id: "task-1",
            brief: "Produce asset",
            metadata: { phase: "ask" },
          },
        ],
      },
      { executorRegistry, slotRegistry },
    );

    expect(firstBatch.ok).toBe(false);
    expect(firstBatch.needsInputCount).toBe(1);
    const firstItem = firstBatch.results[0]!;
    expect(firstItem.status).toBe("needs_input");
    expect(firstItem.blockingQuestions?.[0]?.id).toBe("format");
    expect(firstItem.resumeWorkDir).toBe(firstItem.workerDir);
    expect(fs.existsSync(path.join(firstItem.resumeWorkDir!, "output", "partial.txt"))).toBe(true);

    const resumedBatch = await dispatchWorkerPoolBatch(
      {
        repoRoot: REPO_ROOT,
        dataRoot,
        domain: "image",
        slotRole: "test_route_a_worker",
        configPath,
        cleanupWorkerDir: true,
        maxFallbackHops: 0,
        tasks: [
          {
            id: "task-1",
            brief: "Produce asset",
            resumeFromWorkDir: firstItem.resumeWorkDir,
            resolvedAnswers: { format: "PNG" },
            metadata: { phase: "resume" },
          },
        ],
      },
      { executorRegistry, slotRegistry },
    );

    expect(resumedBatch.ok).toBe(true);
    expect(resumedBatch.needsInputCount).toBeUndefined();
    expect(resumedBatch.results[0]?.status).toBe("completed");
    expect(resumeState.observedDraft).toBe("worker-partial-draft");
    expect(JSON.parse(resumeState.observedAnswers)).toEqual({
      schemaVersion: 1,
      answers: { format: "PNG" },
    });
    expect(fs.existsSync(resumedBatch.results[0]!.workerDir)).toBe(false);
  });

  it("ignores needs-input.json and .bak files when restoring previous drafts in assembleWorkerBundle", () => {
    const prevDir = makeTmpDir("af-route-a-prev-");
    const nextDir = makeTmpDir("af-route-a-next-");
    fs.mkdirSync(path.join(prevDir, "output", "nested"), { recursive: true });
    fs.writeFileSync(path.join(prevDir, "output", "nested", "scene.ts"), "export const x = 1;");
    fs.writeFileSync(path.join(prevDir, "output", "draft.json.attempt-1.bak"), "{}");
    fs.writeFileSync(path.join(prevDir, "output", ROLE_NEEDS_INPUT_FILENAME), "{}");

    const bundle = assembleWorkerBundle({
      repoRoot: REPO_ROOT,
      workerDir: nextDir,
      agentsMd: "# Test",
      taskBrief: "Resume work",
      resumeFromWorkDir: prevDir,
      resolvedAnswers: { theme: "Warm ink" },
    });

    expect(bundle.restoredDraftPaths).toEqual(["output/nested/scene.ts"]);
    expect(fs.existsSync(path.join(nextDir, "output", "nested", "scene.ts"))).toBe(true);
    expect(fs.existsSync(path.join(nextDir, "output", "draft.json.attempt-1.bak"))).toBe(false);
    expect(fs.existsSync(path.join(nextDir, "output", ROLE_NEEDS_INPUT_FILENAME))).toBe(false);
    expect(bundle.fullBrief).toContain("## Resolved User Decisions (Authoritative)");
    expect(bundle.fullBrief).toContain("## Restored Draft Artifacts (Previous Run)");
  });
});
