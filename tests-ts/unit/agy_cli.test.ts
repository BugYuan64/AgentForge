import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DiffusionProviderPluginSchema,
  ExecutorDefinitionSchema,
  PluginRegistryConfigSchema,
  ReferenceProtocolRequestSchema,
} from "../../video/contracts/index.js";
import { agyArtifact, generateAgyImage } from "../../video/core/agyImage.js";
import { loadOrCreatePluginRegistry } from "../../video/core/pluginRegistry.js";
import { executeReferenceGenerationNode } from "../../video/core/reference.js";
import { resolveExecutorRuntime } from "../../video/core/workerRuntime.js";
import { VideoWorkspace } from "../../video/core/workspace.js";
import { buildDefaultAgentsConfig } from "../../video/orchestration/discovery.js";
import { buildAgyCliArgs } from "../../video/orchestration/executors/cliAdapters.js";
import { ExecutorFactory } from "../../video/orchestration/executors/factory.js";
import { prepareIsolatedWorkerBundle } from "../../video/orchestration/injector.js";
import { createControlPlaneServer } from "../../video/server/app.js";

const modelProbe = vi.hoisted(() => vi.fn());
const imageCommand = vi.hoisted(() => vi.fn());

// Stand in for the two agy commands without requiring an account. The worker still
// launches a real child process with its own cwd, stdin, stdout and exit status.
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    execFile: imageCommand,
    spawnSync(command: string, args: string[], options: any) {
      if (args[0] !== "models") return original.spawnSync(command, args, options);
      modelProbe(command, options.env.VIDEOCREATOR_AGY_CHILD);
      if (command.endsWith("offline.exe")) {
        return { status: 1, stdout: "", stderr: "Please sign in to view available models." };
      }
      return {
        status: 0,
        stdout: [
          "Fetching available models...",
          "worker-test\tWorker Test",
          "gemini-4-neon-high\tGemini 4 Neon (High)",
          "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
          "gemini-4-carbon-high\tGemini 4 Carbon (High)",
        ].join("\n"),
        stderr: "",
      };
    },
    spawn(command: string, args: string[], options: any) {
      if (args[0] !== "--input-format") return original.spawn(command, args, options);
      expect(options.env.VIDEOCREATOR_AGY_CHILD).toBe("1");
      const script = `
        const prompt = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
        if (prompt.event !== 'user' || !prompt.message.content.includes('中文'.repeat(20000))) process.exit(1);
        if (prompt.message.content.includes('check effort')) {
          if (process.argv.includes('--effort')) process.exit(2);
          if (process.argv[process.argv.indexOf('--model') + 1] !== 'gemini-4-neon-xhigh') process.exit(3);
        }
        console.log(JSON.stringify({event: 'init'}));
        const status = prompt.message.content.includes('simulate failure') ? 'ERROR' : 'SUCCESS';
        const response = JSON.stringify({shotPropsPatch: {headline: '松庭'}});
        console.log(JSON.stringify({event: 'result', result: {status, response}}));
      `;
      return original.spawn(command, ["-e", script, "--", ...args], options);
    },
  };
});

const definition = ExecutorDefinitionSchema.parse({
  kind: "agy_cli",
  binary: process.execPath,
  model: "worker-test",
  effort: "ultra",
});

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  modelProbe.mockClear();
  imageCommand.mockReset();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Antigravity CLI worker", () => {
  it("loads the catalog once on a cold dispatch without an earlier MCP discovery", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-agy-dispatch-"));
    dirs.push(root);
    const binary = path.join(root, "cold.exe");
    fs.writeFileSync(binary, "");
    const config = buildDefaultAgentsConfig([]);
    config.executors["agy-cli"] = { ...definition, binary };
    const worker = new ExecutorFactory(config).getExecutor("agy-cli");
    expect(modelProbe).not.toHaveBeenCalled();
    expect(worker.isAvailable()).toBe(true);
    expect(worker.isAvailable()).toBe(true);
    expect(modelProbe).toHaveBeenCalledExactlyOnceWith(binary, "1");
  });

  it("never starts agy during a registry read or a nested MCP discovery", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-agy-registry-"));
    dirs.push(root);
    const fresh = { ...definition, binary: path.join(root, "nested.exe") };
    fs.writeFileSync(
      path.join(root, "videocreator.plugins.json"),
      JSON.stringify({ workers: { enabled: true, executors: { "agy-cli": fresh } } }),
    );
    const passive = loadOrCreatePluginRegistry(root).workerRuntimes[0]!;
    expect(passive.available).toBe(false);
    expect(passive.notes).toContain("detect_agents");
    expect(passive.effectiveModel).toBe("worker-test");
    vi.stubEnv("VIDEOCREATOR_AGY_CHILD", "1");
    const nested = loadOrCreatePluginRegistry(root, undefined, { probeAgy: true })
      .workerRuntimes[0]!;
    expect(nested.available).toBe(false);
    expect(modelProbe).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
    const live = loadOrCreatePluginRegistry(root, undefined, { probeAgy: true }).workerRuntimes[0]!;
    expect(live.available).toBe(true);
    expect(loadOrCreatePluginRegistry(root).workerRuntimes[0]).toEqual(live);
    expect(modelProbe).toHaveBeenCalledExactlyOnceWith(fresh.binary, "1");
  });

  it("refreshes an MCP-configured agy worker in an already running Studio", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-agy-studio-"));
    dirs.push(root);
    const pluginsConfigPath = path.join(root, "plugins.json");
    fs.writeFileSync(pluginsConfigPath, JSON.stringify({ workers: { executors: {} } }));
    const server = createControlPlaneServer({
      repoRoot: process.cwd(),
      dataRoot: root,
      pluginsConfigPath,
      port: 0,
    });
    try {
      const base = await server.listen();
      const worker = { ...definition, binary: path.join(root, "studio.exe") };
      const workers = { enabled: true, executors: { "agy-cli": worker } };
      fs.writeFileSync(pluginsConfigPath, JSON.stringify({ workers }));
      expect(modelProbe).not.toHaveBeenCalled();
      const response = await fetch(`${base}/api/plugins/probe`, { method: "POST" });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.workerRuntimes).toMatchObject([
        { executorId: "agy-cli", available: true, effectiveModel: "worker-test" },
      ]);
      const persisted = await (await fetch(`${base}/api/plugins`)).json();
      expect(persisted.workerRuntimes).toEqual(result.workerRuntimes);
      expect(modelProbe).toHaveBeenCalledExactlyOnceWith(worker.binary, "1");
    } finally {
      await server.close();
    }
  });

  it("keeps the live catalog distinct from configured IDs and logged-out installations", () => {
    const runtime = resolveExecutorRuntime("agy-cli", definition, undefined, { probeAgy: true });
    expect(runtime.available).toBe(true);
    expect(runtime.availableModels).toHaveLength(4);
    expect(runtime.availableModels).toContain("worker-test");
    expect(runtime.effectiveEffort).toBe("max");
    const missing = resolveExecutorRuntime("agy-cli", definition, { modelOverride: "retired" });
    expect(missing.available).toBe(false);
    expect(missing.availableModels).not.toContain("retired");
    const offline = resolveExecutorRuntime(
      "agy-cli",
      {
        ...definition,
        binary: path.resolve("offline.exe"),
      },
      undefined,
      { probeAgy: true },
    );
    expect(offline.available).toBe(false);
    expect(offline.availableModels).toEqual([]);
    expect(offline.notes).toContain("Sign in");
  });

  it("resolves max to the highest effort encoded by the selected model family", () => {
    resolveExecutorRuntime("agy-cli", definition, undefined, { probeAgy: true });
    const neon = { ...definition, model: "gemini-4-neon-xhigh", effort: "max" as const };
    expect(resolveExecutorRuntime("agy-cli", neon)).toMatchObject({
      configuredEffort: "max",
      effectiveEffort: "xhigh",
      effectiveModel: "gemini-4-neon-xhigh",
      available: true,
    });
    expect(
      resolveExecutorRuntime("agy-cli", neon, { modelOverride: "gemini-4-neon-high" }),
    ).toMatchObject({
      effectiveModel: "gemini-4-neon-xhigh",
      effectiveEffort: "xhigh",
    });
    expect(
      resolveExecutorRuntime("agy-cli", neon, { modelOverride: "gemini-4-carbon-high" }),
    ).toMatchObject({
      effectiveModel: "gemini-4-carbon-high",
      effectiveEffort: "high",
    });
  });

  it("executes a single read-only NDJSON prompt and rejects unsuccessful terminal events", async () => {
    resolveExecutorRuntime("agy-cli", definition, undefined, { probeAgy: true });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-agy-"));
    dirs.push(root);
    const project = new VideoWorkspace(root).createProject({
      id: "agy-demo",
      name: "Agy test",
      templateId: "tpl-product-promo",
    });
    const task = {
      role: "template_filler" as const,
      projectId: "agy-demo",
      shotId: "intro",
      brief: `Title\n${"中文".repeat(20_000)}`,
    };
    const bundle = prepareIsolatedWorkerBundle({
      ...task,
      repoRoot: process.cwd(),
      dataRoot: root,
      runId: "test-run",
      skills: [],
      taskBrief: task.brief,
    });
    const req = { ...task, project, bundle, timeoutSec: 10, round: 1 };
    const args = buildAgyCliArgs({ ...req, modelOverride: "override" }, definition);
    expect(args).toContain("override");
    expect(args).toContain("max");
    expect(args).toContain("--sandbox");
    expect(args).toContain("--disable-slash-commands");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args.join(" ").length).toBeLessThan(2048);
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining(["command(*)", "write_file(*)", "mcp(*)"]),
    );

    const config = buildDefaultAgentsConfig([]);
    config.executors["agy-cli"] = definition;
    const worker = new ExecutorFactory(config).getExecutor("agy-cli");
    expect(worker.isAvailable()).toBe(true);
    expect(await worker.execute(req)).toMatchObject({
      ok: true,
      shotPropsPatch: { headline: "松庭" },
    });
    const failed = await worker.execute({ ...req, brief: `simulate failure\n${task.brief}` });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("terminal result");
    const highest = await worker.execute({
      ...req,
      modelOverride: "gemini-4-neon-high",
      effortOverride: "max",
      brief: `check effort\n${task.brief}`,
    });
    expect(highest.ok).toBe(true);
  });
});

describe("Antigravity image provider", () => {
  const provider = DiffusionProviderPluginSchema.parse({
    id: "agy-image",
    name: "Antigravity image",
    kind: "agy_cli",
    command: "mock-agy",
    defaultModel: "gemini-4-neon-xhigh",
    timeoutSec: 30,
  });

  function imageFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-agy-image-"));
    dirs.push(root);
    vi.spyOn(os, "homedir").mockReturnValue(root);
    const id = "test-conversation";
    const directory = path.join(root, ".gemini", "antigravity-cli", "brain", id);
    fs.mkdirSync(directory, { recursive: true });
    const source = path.join(directory, "artwork.png");
    const request = ReferenceProtocolRequestSchema.parse({
      projectId: "agy-test",
      shotId: "intro",
      prompt: "松庭\n晨光",
      negativePrompt: "文字",
      outputPath: path.join(root, "source.png"),
    });
    return { root, directory, source, request, result: { conversation_id: id, status: "SUCCESS" } };
  }

  function returnImageResult(result: object) {
    const stdin = new PassThrough();
    imageCommand.mockImplementationOnce((_command, _args, _options, callback) => {
      const terminal = JSON.stringify({ event: "result", result });
      stdin.once("finish", () => callback(null, `{"event":"init"}\r\n${terminal}\r\n`));
      return { stdin };
    });
    return stdin;
  }

  it("imports the conversation image through the reference node and binds it to the shot", async () => {
    const { root, source, request, result } = imageFixture();
    const workspace = new VideoWorkspace(root);
    workspace.createProject({
      id: request.projectId,
      name: "Agy image",
      templateId: "tpl-product-promo",
    });
    const registry = PluginRegistryConfigSchema.parse({ diffusionProviders: [provider] });
    vi.stubEnv("VIDEOCREATOR_DIFFUSION_MODEL", "unrelated-http-model");
    const stdin = returnImageResult(result);
    fs.writeFileSync(
      source,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const generated = await executeReferenceGenerationNode(workspace, registry, request.projectId, {
      shotId: request.shotId,
      prompt: request.prompt,
      negativePrompt: request.negativePrompt,
      promoteToAsset: true,
      bindToShotProp: "auto",
    });
    expect(generated).toMatchObject({
      status: "completed",
      path: "external_cli",
      providerId: provider.id,
      reference: {
        model: provider.defaultModel,
        mediaKind: "image",
        visualTokens: { width: 1, height: 1 },
      },
      boundShotProp: "backdropAssetId",
    });
    const [command, args, options] = imageCommand.mock.calls[0]!;
    expect(command).toBe(provider.command);
    expect(options.timeout).toBe(30_000);
    expect(options.env.VIDEOCREATOR_AGY_CHILD).toBe("1");
    expect(args).toContain(provider.defaultModel);
    expect(args).not.toContain("--effort");
    expect(args).toContain("--sandbox");
    const event = JSON.parse(stdin.read().toString());
    expect(event.event).toBe("user");
    expect(JSON.parse(event.message.content.split("\n").at(-1))).toMatchObject({
      prompt: request.prompt,
      avoid: request.negativePrompt,
    });
    expect(fs.readFileSync(path.join(options.cwd, "source.png"))).toEqual(fs.readFileSync(source));
  });

  it("rejects unsuccessful or invalid conversation results even when a file exists", async () => {
    const { source, request, result } = imageFixture();
    fs.writeFileSync(source, "image");
    for (const rejected of [
      { ...result, status: "ERROR" },
      { ...result, error: "tool failed" },
      { ...result, conversation_id: "../elsewhere" },
    ]) {
      returnImageResult(rejected);
      await expect(generateAgyImage(provider, request)).rejects.toThrow(
        /terminal result|conversation ID/,
      );
    }
    expect(fs.existsSync(request.outputPath)).toBe(false);
  });

  it("requires one new, nonempty image and preserves existing output", async () => {
    const { source, directory, request, result } = imageFixture();
    const started = Date.now();
    fs.writeFileSync(path.join(directory, "notes.txt"), "description");
    fs.writeFileSync(path.join(directory, "empty.jpg"), "");
    const stale = path.join(directory, "old.png");
    fs.writeFileSync(stale, "stale");
    fs.utimesSync(stale, new Date(0), new Date(0));
    expect(agyArtifact(directory, started)).toBeUndefined();
    fs.writeFileSync(source, "first");
    expect(agyArtifact(directory, started)).toBe(source);
    fs.writeFileSync(request.outputPath, "existing");
    returnImageResult(result);
    await expect(generateAgyImage(provider, request)).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.readFileSync(request.outputPath, "utf8")).toBe("existing");
    fs.writeFileSync(path.join(directory, "extra.webp"), "second");
    returnImageResult(result);
    await expect(generateAgyImage(provider, request)).rejects.toThrow("single new image");
  });
});
