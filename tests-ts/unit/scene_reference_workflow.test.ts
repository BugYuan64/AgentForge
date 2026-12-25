import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateAgyImage } from "../../domains/video/src/image/agyImage.js";
import { listAvailableTtsVoices } from "../../domains/video/src/shared/audio.js";
import {
  DiffusionProviderPluginSchema,
  PluginRegistryConfigSchema,
  ReferenceProtocolRequestSchema,
  type Shot,
  StoryboardSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../domains/video/src/shared/directorAdvisories.js";
import {
  generateReference,
  importReference,
  renderReferenceSheet,
  resolveActiveDiffusionProvider,
} from "../../domains/video/src/shared/reference.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { ResourceDisabledError } from "../../platform/config/runtimeContext.js";
import { validateTaskDag } from "../../platform/orchestration/planService.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    execFile: (...[command, args, options, callback]: Parameters<typeof original.execFile>) =>
      original.execFile(
        command.startsWith("mock-agy:") ? process.execPath : command,
        command.startsWith("mock-agy:")
          ? [command.slice("mock-agy:".length), ...(args ?? [])]
          : args,
        options,
        callback,
      ),
  };
});

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const dirs: string[] = [];
const projectId = "scene-reference-test";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vc-scene-references-"));
  dirs.push(root);
  return root;
}

function storyboard(shots: Array<Pick<Shot, "id" | "visualDriver" | "referenceId">>) {
  return StoryboardSchema.parse({
    title: "Scene references",
    category: "narrative_story",
    shots: shots.map((shot) => ({
      ...shot,
      kind: "custom",
      title: shot.id,
      customFile: `shots/${shot.id}.tsx`,
      durationInFrames: 90,
    })),
  });
}

function projectWorkspace(root: string) {
  const workspace = new VideoWorkspace(path.join(root, "projects"));
  workspace.createProject({
    id: projectId,
    name: "Scene references",
    templateId: "tpl-product-promo",
  });
  return workspace;
}

function ffmpeg(args: string[]) {
  return execFileSync("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", ...args], {
    windowsHide: true,
  });
}

const codex = { id: "codex-image", name: "Codex Image", kind: "codex_cli" };
const legacy = {
  id: "openai-compatible-image",
  name: "OpenAI Image",
  kind: "openai_compatible_image",
};
const comfy = { id: "comfyui-mcp", name: "ComfyUI", kind: "mcp_tool" };

describe("independent image providers", () => {
  it("rejects disabled providers, including aliases, and resolves defaults within the enabled media pool", () => {
    const registry = PluginRegistryConfigSchema.parse({
      imageProviders: [
        { ...codex, enabled: false, isDefault: true },
        { ...comfy, enabled: false },
        {
          id: "video-only",
          name: "Video",
          kind: "cli_agent",
          mediaKinds: ["video"],
          isDefault: true,
        },
        { id: "external-import", name: "Import", kind: "external_agent_import" },
        { id: "brain", name: "Brain", kind: "external_brain_agent" },
      ],
    });
    for (const providerId of [codex.id, comfy.id, legacy.id]) {
      expect(() => resolveActiveDiffusionProvider(registry, { providerId })).toThrow(
        ResourceDisabledError,
      );
      expect(() => resolveActiveDiffusionProvider(registry, { providerId })).toThrow(
        /disabled.*explicit approval/i,
      );
    }
    expect(resolveActiveDiffusionProvider(registry, {}).id).toBe("brain");
    expect(resolveActiveDiffusionProvider(registry, { mediaKind: "video" }).id).toBe("video-only");
    const disabledOnly = PluginRegistryConfigSchema.parse({
      imageProviders: [{ ...codex, enabled: false }],
    });
    expect(() => resolveActiveDiffusionProvider(disabledOnly, {})).toThrow(
      /No enabled image provider/,
    );
  });

  it("resolves either name when only one alias is registered and prefers an exact match", () => {
    const v3 = PluginRegistryConfigSchema.parse({ imageProviders: [codex] });
    const v2 = PluginRegistryConfigSchema.parse({ schemaVersion: 2, diffusionProviders: [legacy] });
    expect(resolveActiveDiffusionProvider(v3, { providerId: legacy.id }).id).toBe(codex.id);
    expect(resolveActiveDiffusionProvider(v2, { providerId: codex.id }).id).toBe(legacy.id);
    const both = PluginRegistryConfigSchema.parse({ imageProviders: [codex, legacy] });
    expect(resolveActiveDiffusionProvider(both, { providerId: legacy.id }).kind).toBe(
      "openai_compatible_image",
    );
  });

  it("calls the embedded stdio tool without registry.mcps and supports an enabled legacy MCP link", async () => {
    const root = tempRoot();
    const workspace = projectWorkspace(root);
    const script = path.join(root, "image-mcp.cjs");
    fs.writeFileSync(
      script,
      `
      const assert = require('node:assert/strict');
      const readline = require('node:readline');
      readline.createInterface({ input: process.stdin }).on('line', (line) => {
        const request = JSON.parse(line);
        if (request.id === undefined) return;
        let result;
        if (request.method === 'initialize') {
          result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'image-mock', version: '1' } };
        } else {
          assert.equal(request.method, 'tools/call');
          assert.equal(request.params.name, 'generate_image');
          assert.deepEqual(request.params.arguments, { prompt: 'Paint a lighthouse' });
          assert.equal(process.env.VC_MOCK_MCP, 'enabled');
          assert.equal(process.env.VC_MCP_ALLOWED_TOKEN, 'explicit-test-value');
          assert.equal(process.env.VC_MCP_PRIVATE_TOKEN, undefined);
          result = { content: [{ type: 'image', mimeType: 'image/png', data: ${JSON.stringify(png.toString("base64"))} }] };
        }
        console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
      });
    `,
    );
    vi.stubEnv("VC_MCP_ALLOWED_TOKEN", "explicit-test-value");
    vi.stubEnv("VC_MCP_PRIVATE_TOKEN", "host-test-value");
    const mcpTransport = {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: { VC_MOCK_MCP: "enabled" },
      passEnv: ["VC_MCP_ALLOWED_TOKEN"],
    };
    const provider = { ...comfy, mcpToolName: "generate_image" };
    const embedded = PluginRegistryConfigSchema.parse({
      imageProviders: [{ ...provider, ...mcpTransport }],
    });
    expect(embedded.mcps).toBeUndefined();
    const linked = { ...provider, mcpServerId: "comfy-server" };
    const server = { ...mcpTransport, id: "comfy-server", name: "Comfy Server", enabled: true };
    const legacyRegistry = PluginRegistryConfigSchema.parse({
      schemaVersion: 2,
      diffusionProviders: [linked],
      mcps: [server],
    });
    const input = { providerId: comfy.id, prompt: "Paint a lighthouse" };
    for (const registry of [embedded, legacyRegistry]) {
      const reference = await generateReference(workspace, registry, projectId, input);
      expect(reference).toMatchObject({
        providerId: comfy.id,
        mediaKind: "image",
        visualTokens: { width: 1, height: 1 },
      });
    }
    const disabledLink = PluginRegistryConfigSchema.parse({
      imageProviders: [linked],
      mcps: [{ ...server, enabled: false }],
    });
    await expect(
      generateReference(workspace, disabledLink, projectId, input),
    ).rejects.toMatchObject({
      code: "RESOURCE_DISABLED",
      resourceId: server.id,
    });
  });
});

it("discovers TTS tools in the audioTools domain pool", () => {
  const ids = ["edge-tts", "kokoro-local", "openai-tts"];
  const registry = PluginRegistryConfigSchema.parse({
    audioTools: ids.map((id) => ({ id, name: id, category: "tts", voices: [`${id}-test-voice`] })),
  });
  expect(
    listAvailableTtsVoices(registry).configuredTools.map(({ id, voices }) => [id, voices]),
  ).toEqual(ids.map((id) => [id, [`${id}-test-voice`]]));
});

it("renders a real sheet in storyboard order and reports missing visual shots", () => {
  const root = tempRoot();
  const workspace = projectWorkspace(root);
  workspace.updateStoryboard(
    projectId,
    storyboard([
      { id: "bridge", visualDriver: "plate_animated" },
      { id: "harbor", visualDriver: "reference_guided_code" },
      { id: "forest" },
      { id: "titles", visualDriver: "code_only" },
      { id: "linked", referenceId: "explicit-reference" },
    ]),
  );
  expect(() => renderReferenceSheet(workspace, projectId)).toThrow(/Generate or import/);
  function image(color: string, size: string) {
    const filename = path.join(root, `${color}.png`);
    ffmpeg([
      "-f",
      "lavfi",
      "-i",
      `color=${color}:s=${size}`,
      "-frames:v",
      "1",
      "-threads",
      "1",
      "-update",
      "1",
      filename,
    ]);
    return filename;
  }
  const harbor = importReference(workspace, projectId, {
    shotId: "harbor",
    sourcePath: image("blue", "42x28"),
    role: "first_frame",
  });
  const master = importReference(workspace, projectId, {
    sourcePath: image("red", "28x42"),
    role: "style_reference",
    providerId: codex.id,
  });
  const bridge = importReference(workspace, projectId, {
    shotId: "bridge",
    sourcePath: image("lime", "48x28"),
    role: "identity_truth",
  });
  const { projectDir } = workspace.getProjectPaths(projectId);
  workspace.recordReference(projectId, { ...master, id: "explicit-reference", mediaKind: "video" });
  const dimensions = { tileWidth: 48, tileHeight: 28 };
  const sheet = renderReferenceSheet(workspace, projectId, dimensions);
  expect(sheet).toMatchObject({
    width: 132,
    height: 92,
    columns: 2,
    rows: 2,
    totalReferences: 3,
    missingShotIds: ["forest"],
  });
  expect(sheet.relativePath).toMatch(/^renders\/stills\/reference-sheet-[a-f0-9]{12}\.png$/);
  expect(sheet.absolutePath).toBe(path.join(projectDir, sheet.relativePath));
  expect(sheet.items).toStrictEqual(
    [master, bridge, harbor].map((ref) => ({
      referenceId: ref.id,
      scope: ref.scope,
      ...(ref.shotId ? { shotId: ref.shotId } : {}),
      role: ref.role,
      providerId: ref.providerId,
      relativePath: ref.relativePath,
    })),
  );
  const data = fs.readFileSync(sheet.absolutePath);
  expect(data.subarray(0, 8)).toEqual(png.subarray(0, 8));
  expect([data.readUInt32BE(16), data.readUInt32BE(20)]).toEqual([sheet.width, sheet.height]);
  const rgb = ffmpeg([
    "-i",
    sheet.absolutePath,
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "pipe:1",
  ]);
  const pixel = (x: number, y: number) => [
    ...rgb.subarray((y * sheet.width + x) * 3, (y * sheet.width + x) * 3 + 3),
  ];
  const border = [16, 16, 20];
  expect(pixel(0, 0)).toEqual(border);
  expect(pixel(13, 26)).toEqual(border);
  expect(pixel(36, 26)[0]).toBeGreaterThan(245);
  expect(pixel(96, 26)[1]).toBeGreaterThan(245);
  expect(pixel(36, 66)[2]).toBeGreaterThan(245);
  expect(pixel(96, 66)).toEqual(border);

  const filtered = renderReferenceSheet(workspace, projectId, {
    ...dimensions,
    scope: "shot",
    shotIds: ["harbor"],
  });
  expect(filtered.items).toEqual([sheet.items[2]]);
  expect(filtered.missingShotIds).toEqual(["forest"]);
  expect(
    renderReferenceSheet(workspace, projectId, { ...dimensions, scope: "project" }).items,
  ).toEqual([sheet.items[0]]);
});

it("advises on missing references for narrative shots when project references are supplied", () => {
  const board = storyboard([
    { id: "bridge", visualDriver: "plate_animated" },
    { id: "harbor", visualDriver: "reference_guided_code", referenceId: "master" },
    { id: "diagram", visualDriver: "code_only" },
  ]);
  const missing = (
    references?: Array<{ id: string; scope?: string; shotId?: string; mediaKind?: string }>,
  ) =>
    analyzeStoryboardDirection(board, { projectReferences: references }).find(
      ({ code }) => code === "missing_scene_reference",
    );
  expect(missing()).toBeUndefined();
  expect(missing([])).toMatchObject({ severity: "suggestion", shotIds: ["bridge", "harbor"] });
  const master = { id: "master", scope: "project", mediaKind: "image" };
  expect(
    missing([master, { id: "clip", scope: "shot", shotId: "bridge", mediaKind: "video" }]),
  ).toMatchObject({
    shotIds: ["bridge"],
  });
  expect(
    missing([master, { id: "bridge-image", scope: "shot", shotId: "bridge", mediaKind: "image" }]),
  ).toBeUndefined();
});

it("adds the scene reference gate before animation and final QC in the built-in DAG", () => {
  const template = BUILT_IN_PLAN_TEMPLATES.find(({ id }) => id === "dag-scene-reference-to-code");
  expect(template?.name).toBe("Scene-Reference-First -> Code-Animated Video Workflow");
  const tasks = template!.tasks;
  expect(() => validateTaskDag(tasks)).not.toThrow();
  expect(tasks.map(({ id, dependsOn }) => [id, dependsOn])).toEqual([
    ["stage1a-master-style-reference", []],
    ["stage1b-scene-reference-sheet", ["stage1a-master-style-reference"]],
    ["stage2-code-driven-scenes", ["stage1b-scene-reference-sheet"]],
    ["stage3-final-mix-and-qc", ["stage2-code-driven-scenes"]],
  ]);
});

it("stages agy reference images in cwd, filters credentials, and cleans up even on failure", async () => {
  const root = tempRoot();
  vi.spyOn(os, "homedir").mockReturnValue(root);
  vi.stubEnv("OPENAI_API_KEY", "dummy-host-key");
  vi.stubEnv("VC_AGY_ALLOWED_TOKEN", "explicit-test-value");
  const directory = path.join(root, "worker");
  fs.mkdirSync(directory);
  const source = path.join(root, "master.PNG");
  fs.writeFileSync(source, png);
  const conversationId = "scene-reference-agy";
  const brain = path.join(root, ".gemini", "antigravity-cli", "brain", conversationId);
  fs.mkdirSync(brain, { recursive: true });
  const script = path.join(root, "agy.cjs");
  fs.writeFileSync(
    script,
    `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(process.env.VC_AGY_ALLOWED_TOKEN, 'explicit-test-value');
    assert.equal(process.env.VIDEOCREATOR_AGY_CHILD, '1');
    assert.ok(process.argv.includes('--sandbox'));
    const event = JSON.parse(fs.readFileSync(0, 'utf8'));
    assert.equal(event.event, 'user');
    const [instruction, json] = event.message.content.split('\\n');
    assert.ok(instruction.includes('Read the staged reference images listed under refs/'));
    const { prompt, referenceImages } = JSON.parse(json);
    assert.deepEqual(referenceImages, [
      { path: 'refs/01-style_reference.png', role: 'style_reference', label: 'Master style', gridCell: '03' },
      { path: 'refs/02-identity_truth.png', role: 'identity_truth', notes: 'Keep the lighthouse silhouette' },
    ]);
    const bytes = Buffer.from(${JSON.stringify(png.toString("base64"))}, 'base64');
    for (const ref of referenceImages) assert.deepEqual(fs.readFileSync(ref.path), bytes);
    if (prompt === 'simulate failure') process.exit(2);
    fs.writeFileSync(${JSON.stringify(path.join(brain, "art.png"))}, bytes);
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: ${JSON.stringify(conversationId)} } }));
  `,
  );
  const provider = DiffusionProviderPluginSchema.parse({
    id: "agy-image",
    name: "Antigravity",
    kind: "agy_cli",
    command: `mock-agy:${script}`,
    passEnv: ["VC_AGY_ALLOWED_TOKEN"],
  });
  const request = ReferenceProtocolRequestSchema.parse({
    projectId,
    prompt: "Paint a lighthouse",
    outputPath: path.join(directory, "source.png"),
    referenceImages: [
      { sourcePath: source, role: "style_reference", label: "Master style", gridCell: "03" },
      { sourcePath: source, role: "identity_truth", notes: "Keep the lighthouse silhouette" },
      { sourcePath: path.join(root, "missing.png"), role: "first_frame", label: "Missing frame" },
    ],
  });
  const response = await generateAgyImage(provider, request);
  expect(response.metadata).toMatchObject({
    appliedReferences: [
      { role: "style_reference", resolvedPath: source, label: "Master style", gridCell: "03" },
      { role: "identity_truth", resolvedPath: source },
    ],
    droppedReferences: [
      { role: "first_frame", label: "Missing frame", reason: expect.stringMatching(/missing/) },
    ],
  });
  expect(fs.readFileSync(request.outputPath)).toEqual(png);
  expect(fs.existsSync(path.join(directory, "refs"))).toBe(false);
  await expect(
    generateAgyImage(provider, { ...request, prompt: "simulate failure" }),
  ).rejects.toThrow(/failed \(2\)/);
  expect(fs.existsSync(path.join(directory, "refs"))).toBe(false);
});
