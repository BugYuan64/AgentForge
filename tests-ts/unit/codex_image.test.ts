import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codexArtifact, generateCodexImage } from "../../domains/video/src/image/codexImage.js";
import {
  DiffusionProviderPluginSchema,
  ReferenceProtocolRequestSchema,
} from "../../domains/video/src/shared/contracts/index.js";

const command = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, execFile: command };
});

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  command.mockReset();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-codex-image-"));
  dirs.push(root);
  const codexHome = path.join(root, "codex-home");
  const threadId = "test-thread-123";
  const generated = path.join(codexHome, "generated_images", threadId);
  fs.mkdirSync(generated, { recursive: true });
  vi.stubEnv("CODEX_HOME", codexHome);
  const source = path.join(generated, "generated.png");
  const request = ReferenceProtocolRequestSchema.parse({
    projectId: "codex-test",
    shotId: "intro",
    prompt: "松庭 晨光",
    negativePrompt: "文字",
    outputPath: path.join(root, "source.png"),
  });
  return { root, codexHome, threadId, generated, source, request };
}

function returnOutput(output: string, stderr = "") {
  const stdin = new PassThrough();
  command.mockImplementationOnce((_file, _args, _options, callback) => {
    void _options;
    stdin.once("finish", () => callback(null, output, stderr));
    setTimeout(() => stdin.resume(), 0);
    return { stdin };
  });
  return stdin;
}

const provider = DiffusionProviderPluginSchema.parse({
  id: "codex-image",
  name: "Codex image",
  kind: "codex_cli",
  command: "mock-codex.exe",
  defaultModel: "test-model",
  timeoutSec: 30,
});

describe("Codex CLI image provider", () => {
  it("discovers one new image from the Codex thread directory and passes the expected CLI flags", async () => {
    const { source, request, threadId } = fixture();
    fs.writeFileSync(source, "png");
    const stdin = returnOutput(
      `${JSON.stringify({ type: "thread.started", thread_id: threadId })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
    );
    await generateCodexImage(provider, { ...request, model: "test-model" });
    const [file, args, options] = command.mock.calls[0]!;
    expect(file).toMatch(/mock-codex\.exe$/i);
    expect(args[0]).toBe("exec");
    expect(args.join(" ")).toContain("--ephemeral");
    expect(args.join(" ")).toContain("--enable image_generation");
    expect(args.join(" ")).toContain("approval_policy");
    const sandboxFlags = args.filter((arg: string) => arg === "-s" || arg === "--sandbox");
    expect(sandboxFlags).toHaveLength(1);
    expect(args[args.indexOf(sandboxFlags[0]) + 1]).toBe("read-only");
    expect(args.join(" ")).toContain("--json");
    expect(args.join(" ")).toContain("--model test-model");
    expect(args.join(" ")).toContain(" -C ");
    expect(options.timeout).toBe(30_000);
    const sent = stdin.read().toString();
    expect(sent).toContain(request.prompt);
    expect(sent).toContain(request.negativePrompt);
    expect(fs.readFileSync(request.outputPath, "utf8")).toBe("png");
  });

  it("supports the compatibility provider ID and falls back to the global generated_images root", async () => {
    const compatibilityProvider = DiffusionProviderPluginSchema.parse({
      ...provider,
      id: "openai-compatible-image",
    });
    expect(compatibilityProvider.kind).toBe("codex_cli");
    const { codexHome, request } = fixture();
    fs.rmSync(path.join(codexHome, "generated_images", "test-thread-123"), { recursive: true });
    const legacy = path.join(codexHome, "generated_images", "legacy.png");
    fs.writeFileSync(legacy, "legacy");
    returnOutput(JSON.stringify({ type: "turn.completed" }));
    await generateCodexImage(compatibilityProvider, request);
    expect(fs.readFileSync(request.outputPath, "utf8")).toBe("legacy");
  });

  it("finds only nonempty new regular image artifacts", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-codex-artifact-"));
    dirs.push(root);
    const started = Date.now();
    fs.writeFileSync(path.join(root, "notes.txt"), "x");
    fs.writeFileSync(path.join(root, "empty.jpg"), "");
    expect(codexArtifact(root, started)).toBeUndefined();
    const png = path.join(root, "image.png");
    fs.writeFileSync(png, "png");
    expect(codexArtifact(root, started)).toBe(png);
    fs.writeFileSync(path.join(root, "image2.jpg"), "jpg");
    expect(codexArtifact(root, started)).toBeUndefined();
  });
});
