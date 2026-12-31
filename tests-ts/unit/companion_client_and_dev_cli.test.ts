import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadProjectEnv, normalizeApiBaseUrl } from "../../platform/config/envLoader.js";
import { ResourceDisabledError } from "../../platform/config/runtimeContext.js";
import { withPidFileLock, withPidFileLockAsync } from "../../platform/core/fileLock.js";
import { builtinApiExecutorPlugin } from "../../platform/executors/builtin/builtinApi.js";
import {
  CompanionMcpEndpointSchema,
  callCompanionMcpTool,
  withCompanionMcpClient,
} from "../../platform/mcp/companionClient.js";
import { type DomainToolSpec, runDomainCli } from "../../platform/mcp/domainCliRunner.js";
import {
  extractOpenFindingsFromReviewHistory,
  resolveReadyDomainRoleExecutors,
} from "../../platform/roles/shared/domainRoleHelpers.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentforge-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("companion MCP client validation", () => {
  const endpoint = CompanionMcpEndpointSchema.parse({
    id: "test-companion",
    enabled: true,
    transport: "http",
    url: "https://companion.example.invalid/mcp",
  });

  function preventConnections() {
    return vi
      .spyOn(Client.prototype, "connect")
      .mockRejectedValue(new Error("Unexpected connection"));
  }

  it("rejects disabled endpoints with ResourceDisabledError", async () => {
    const connect = preventConnections();
    const run = vi.fn(async () => null);

    await expect(withCompanionMcpClient({ ...endpoint, enabled: false }, run)).rejects.toThrow(
      ResourceDisabledError,
    );
    expect(run).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "stdio without command",
      transport: "stdio",
      url: undefined,
      error: /Missing command for stdio/,
    },
    { name: "HTTP without URL", transport: "http", url: undefined, error: /Missing URL for HTTP/ },
    {
      name: "HTTP with FTP URL",
      transport: "http",
      url: "ftp://companion.example.invalid",
      error: /Expected http\(s\) URL/,
    },
  ] as const)("rejects $name", async ({ transport, url, error }) => {
    const connect = preventConnections();
    const run = vi.fn(async () => null);

    await expect(withCompanionMcpClient({ ...endpoint, transport, url }, run)).rejects.toThrow(
      error,
    );
    expect(run).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("rejects an empty tool name before connecting", async () => {
    const connect = preventConnections();

    await expect(callCompanionMcpTool(endpoint, "", {})).rejects.toThrow(/Missing toolName/);
    expect(connect).not.toHaveBeenCalled();
  });

  it("propagates a pre-aborted signal before connecting", async () => {
    const connect = preventConnections();
    const controller = new AbortController();
    controller.abort();

    await expect(
      callCompanionMcpTool(endpoint, "test_tool", {}, { signal: controller.signal }),
    ).rejects.toBe(controller.signal.reason);
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("project environment loading", () => {
  it.each([
    [" http://example.invalid/// ", "http://example.invalid/v1"],
    ["example.invalid/api", "https://example.invalid/api/v1"],
    ["https://example.invalid/v4", "https://example.invalid/v4"],
  ])("normalizes API base URL %s", (input, expected) => {
    expect(normalizeApiBaseUrl(input)).toBe(expected);
  });

  it("loads .env values while preserving a key already in process.env", () => {
    const repoRoot = makeTempDir();
    const existing = "AGENTFORGE_UNIT_ENV_EXISTING";
    const added = "AGENTFORGE_UNIT_ENV_ADDED";
    vi.stubEnv(existing, "from-process");
    vi.stubEnv(added, undefined);
    fs.writeFileSync(path.join(repoRoot, ".env"), `${existing}=from-file\n${added}=loaded\n`);

    expect(loadProjectEnv(repoRoot)).toBe(true);
    expect(process.env[existing]).toBe("from-process");
    expect(process.env[added]).toBe("loaded");
  });

  it("returns false when .env is absent", () => {
    expect(loadProjectEnv(makeTempDir())).toBe(false);
  });
});

describe("PID file locks", () => {
  const lockModes = [
    {
      name: "sync",
      acquire: (
        lockPath: string,
        run: () => string,
        options?: Parameters<typeof withPidFileLock>[2],
      ) => Promise.resolve().then(() => withPidFileLock(lockPath, run, options)),
    },
    {
      name: "async",
      acquire: (
        lockPath: string,
        run: () => string,
        options?: Parameters<typeof withPidFileLockAsync>[2],
      ) => withPidFileLockAsync(lockPath, async () => run(), options),
    },
  ];

  describe.each(lockModes)("$name locks", ({ acquire }) => {
    it("returns the callback result and releases the lock file", async () => {
      const lockPath = path.join(makeTempDir(), "run.lock");

      await expect(
        acquire(lockPath, () => {
          expect(JSON.parse(fs.readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid });
          return "completed";
        }),
      ).resolves.toBe("completed");
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it("releases the lock file when the callback throws", async () => {
      const lockPath = path.join(makeTempDir(), "run.lock");
      const failure = new Error("callback failed");

      await expect(
        acquire(lockPath, () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it.each(["dead PID", "old createdAt", "old mtime"])(
      "reclaims a lock with %s",
      async (staleBy) => {
        const lockPath = path.join(makeTempDir(), "run.lock");
        const fresh = Date.now();
        const old = fresh - 120_000;
        fs.writeFileSync(
          lockPath,
          JSON.stringify({
            pid: staleBy === "dead PID" ? 99_999_999 : process.pid,
            createdAt: staleBy === "old createdAt" ? old : fresh,
            token: "previous-owner",
          }),
        );
        if (staleBy === "old mtime") fs.utimesSync(lockPath, new Date(fresh), new Date(old));

        await expect(
          acquire(
            lockPath,
            () => {
              const record = JSON.parse(fs.readFileSync(lockPath, "utf8"));
              expect(record).toMatchObject({ pid: process.pid });
              expect(record.token).not.toBe("previous-owner");
              return "reclaimed";
            },
            { staleMs: 30_000, timeoutMs: 100 },
          ),
        ).resolves.toBe("reclaimed");
        expect(fs.existsSync(lockPath)).toBe(false);
      },
    );

    it("times out on a fresh live lock and reports its label and path", async () => {
      const lockPath = path.join(makeTempDir(), "run.lock");
      const held = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "live-owner" });
      fs.writeFileSync(lockPath, held);
      const run = vi.fn(() => "unexpected acquisition");

      await expect(acquire(lockPath, run, { timeoutMs: 10, label: "fixture" })).rejects.toThrow(
        `Timed out after 10ms waiting for fixture lock at '${lockPath}'.`,
      );
      expect(run).not.toHaveBeenCalled();
      expect(fs.readFileSync(lockPath, "utf8")).toBe(held);
    });
  });

  it("allows synchronous reentry while the outer callback holds the lock", () => {
    const lockPath = path.join(makeTempDir(), "run.lock");
    const result = withPidFileLock(lockPath, () => {
      const inner = withPidFileLock(lockPath, () => "nested", { reentrant: true, timeoutMs: 0 });
      expect(fs.existsSync(lockPath)).toBe(true);
      return inner;
    });

    expect(result).toBe("nested");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("allows asynchronous reentry while the outer callback holds the lock", async () => {
    const lockPath = path.join(makeTempDir(), "run.lock");
    const result = await withPidFileLockAsync(lockPath, async () => {
      const inner = await withPidFileLockAsync(lockPath, async () => "nested", {
        reentrant: true,
        timeoutMs: 0,
      });
      expect(fs.existsSync(lockPath)).toBe(true);
      return inner;
    });

    expect(result).toBe("nested");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("serializes competing async callbacks", async () => {
    const lockPath = path.join(makeTempDir(), "run.lock");
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstCanFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = withPidFileLockAsync(lockPath, async () => {
      order.push("first entered");
      await firstCanFinish;
      order.push("first finished");
    });
    const second = withPidFileLockAsync(
      lockPath,
      async () => {
        order.push("second entered");
      },
      { timeoutMs: 1_000 },
    );

    releaseFirst();
    await Promise.all([first, second]);

    expect(order).toEqual(["first entered", "first finished", "second entered"]);
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});

describe("builtin API executor", () => {
  const filename = "reports/summary.txt";
  const contents = "示例 résumé\n";

  function executeWithStagedFiles(workDir: string, stagedFiles: unknown) {
    const keyEnv = "AGENTFORGE_UNIT_BUILTIN_API_KEY";
    vi.stubEnv(keyEnv, "unit-test-key");
    const response = Response.json({
      choices: [{ message: { content: JSON.stringify({ stagedFiles }) } }],
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const executorId = "builtin-api";
    return builtinApiExecutorPlugin.executeDirect({
      executorId,
      def: {
        id: executorId,
        kind: "builtin_api",
        apiKeyEnv: keyEnv,
        apiBaseUrl: "https://executor.example.invalid/v1",
        model: "fixture-model",
      },
      workDir,
      prompt: "Save a UTF-8 report.",
    });
  }

  it("does not support shell execution", () => {
    expect(builtinApiExecutorPlugin.supportsShell).toBe(false);
  });

  it.each([
    { form: "array", stagedFiles: [{ path: filename, content: contents }] },
    { form: "record", stagedFiles: { [filename]: contents } },
  ])("writes UTF-8 files under output for the $form form", async ({ stagedFiles }) => {
    const workDir = makeTempDir();
    const outputFile = path.join(workDir, "output", filename);

    const result = await executeWithStagedFiles(workDir, stagedFiles);

    expect(result).toMatchObject({ ok: true, exitCode: 0, stagedFilePaths: [outputFile] });
    expect(fs.readFileSync(outputFile)).toEqual(Buffer.from(contents, "utf8"));
    expect(fs.readdirSync(workDir)).toEqual(["output"]);
  });

  it.each(["parent traversal", "absolute path"])(
    "rejects %s before writing any files",
    async (kind) => {
      const workDir = makeTempDir();
      const invalidPath =
        kind === "parent traversal" ? "../escape.txt" : path.join(workDir, "escape.txt");

      const result = await executeWithStagedFiles(workDir, [
        { path: filename, content: contents },
        { path: invalidPath, content: "outside output" },
      ]);

      expect(result).toMatchObject({
        ok: false,
        exitCode: 1,
        error: expect.stringContaining(invalidPath),
      });
      expect(result).not.toHaveProperty("stagedFilePaths");
      expect(fs.readdirSync(workDir)).toEqual([]);
    },
  );
});

describe("domain CLI runner", () => {
  const inputSchema = z.object({
    action: z.enum(["list", "save"]),
    projectDir: z.string().optional(),
    title: z.string().describe("Report title").optional(),
    preview: z.boolean().default(true),
  });

  function captureStream() {
    let text = "";
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        text += chunk.toString("utf8");
        callback();
      },
    });
    return { stream, read: () => text };
  }

  async function runCli(argv: string[], handler: DomainToolSpec["handler"] = (data) => ({ data })) {
    const stdout = captureStream();
    const stderr = captureStream();
    const exitCode = await runDomainCli({
      domain: "fixture",
      cliName: "vc:fixture",
      argv,
      tools: [
        { name: "report", description: "Manage reports", inputSchema, handler },
        { name: "ping", description: "Check readiness", inputSchema: z.object({}), handler },
      ],
      stdout: stdout.stream,
      stderr: stderr.stream,
    });
    return { exitCode, stdout: stdout.read(), stderr: stderr.read() };
  }

  it("lists available tools for --help", async () => {
    const handler = vi.fn();
    const result = await runCli(["--help"], handler);

    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      domain: "fixture",
      tools: ["report", "ping"],
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("derives tool help actions and parameter metadata from its Zod schema", async () => {
    const result = await runCli(["report", "--help"]);

    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      tool: "report",
      actionField: "action",
      actions: inputSchema.shape.action.options,
      keyParameters: Object.keys(inputSchema.shape),
      parameters: {
        action: { type: "enum", required: true, enum: ["list", "save"] },
        projectDir: { type: "string", required: false },
        title: { type: "string", required: false, description: "Report title" },
        preview: { type: "boolean", required: false, default: true },
      },
    });
  });

  it("reads a BOM-prefixed JSON file and injects projectDir before validation", async () => {
    const projectDir = makeTempDir();
    const inputFile = path.join(projectDir, "input.json");
    const input = { action: "save", title: "示例" };
    fs.writeFileSync(inputFile, `\uFEFF${JSON.stringify(input)}`, "utf8");

    const result = await runCli(["report", "--file", inputFile, "--project-dir", projectDir]);

    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      data: { ...input, projectDir, preview: true },
    });
  });

  it("uses exit code 1 for a semantic failure returned by the tool", async () => {
    const data = { ok: false, reason: "report unavailable" };
    const result = await runCli(["ping"], () => ({ data }));

    expect(result).toMatchObject({ exitCode: 1, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({ ok: false, domain: "fixture", tool: "ping", data });
  });

  it("writes a structured MCP error envelope to stderr for a thrown error", async () => {
    const result = await runCli(["ping"], () => {
      throw new ResourceDisabledError("companions", "test-companion", "Companion unavailable");
    });

    expect(result).toMatchObject({ exitCode: 1, stdout: "" });
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      domain: "fixture",
      tool: "ping",
      code: "RESOURCE_DISABLED",
      error: "Companion unavailable",
      category: "companions",
      resourceId: "test-companion",
      details: { category: "companions", resourceId: "test-companion", approvalRequired: true },
    });
  });
});

describe("domain role helpers", () => {
  type SampleReport = {
    styleFidelityFindings?: string[];
    findingResolutions?: Array<{ findingId: string; status: string }>;
  };
  const firstRound: { round: number; report: SampleReport } = {
    round: 1,
    report: { styleFidelityFindings: ["[fail] Missing label", "[partial] Weak contrast"] },
  };
  const firstFindingId = "r1_finding_1";
  const secondFindingId = "r1_finding_2";

  it("closes resolved findings and keeps still_open findings", () => {
    const open = extractOpenFindingsFromReviewHistory([
      firstRound,
      {
        round: 2,
        report: {
          findingResolutions: [
            { findingId: firstFindingId, status: "fixed" },
            { findingId: secondFindingId, status: "still_open" },
          ],
        },
      },
    ]);

    expect(open.map(({ findingId }) => findingId)).toEqual([secondFindingId]);
  });

  it("uses the custom closeFindings hook to decide which finding remains open", () => {
    const report = { findingResolutions: [{ findingId: firstFindingId, status: "fixed" }] };
    const open = extractOpenFindingsFromReviewHistory([firstRound, { round: 2, report }], {
      closeFindings(findings, closed, currentReport) {
        if (currentReport !== report) return;
        closed.add(secondFindingId);
        findings.delete(secondFindingId);
      },
    });

    expect(open.map(({ findingId }) => findingId)).toEqual([firstFindingId]);
  });

  it("returns a disabled result when the requested role config is missing", () => {
    const repoRoot = makeTempDir();
    expect(
      resolveReadyDomainRoleExecutors({ repoRoot, role: "director", configPath: "absent.json" }),
    ).toEqual({
      enabled: false,
      readyExecutorIds: [],
    });
  });

  it("returns no ready executors when a configured role is disabled", () => {
    const repoRoot = makeTempDir();
    const configPath = path.join(repoRoot, "roles.json");
    const director = {
      enabled: true,
      primary: "fixture-api",
      adapters: [{ executorId: "fixture-api", enabled: true }],
    };
    const config = {
      executors: { "fixture-api": { kind: "builtin_api", enabled: true } },
      roles: { director },
    };
    const options = { repoRoot, role: "director", configPath };
    fs.writeFileSync(configPath, JSON.stringify(config));
    expect(resolveReadyDomainRoleExecutors(options)).toEqual({
      enabled: true,
      readyExecutorIds: ["fixture-api"],
    });

    director.enabled = false;
    fs.writeFileSync(configPath, JSON.stringify(config));
    expect(resolveReadyDomainRoleExecutors(options)).toEqual({
      enabled: false,
      readyExecutorIds: [],
    });
  });
});
