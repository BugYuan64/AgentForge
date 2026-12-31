import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import type { AssetPackPlugin } from "../../domains/video/src/shared/contracts/index.js";
import {
  buildDefaultAssetPacks,
  loadOrCreatePluginRegistry,
  patchPluginRegistry,
  resetActiveAssetPacks,
  savePluginRegistry,
} from "../../domains/video/src/shared/pluginRegistry.js";
import {
  findPreset,
  loadPresets,
  type PresetSource,
  presetInventory,
  searchPresets,
} from "../../domains/video/src/shared/presetCatalog.js";
import {
  importLibraryAsset,
  resolvePresetPreviewFile,
  searchResourceLibrary,
} from "../../domains/video/src/shared/resourceLibrary.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { PluginRegistryConfigSchema } from "../../platform/contracts/pluginRegistry.js";
import { createStandaloneWorkerMcpServer } from "../../platform/mcp/workerCli.js";
import { pluginRegistryToUnifiedResources } from "../../platform/resources/migration.js";

const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const png = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, "videocreator-asset-packs-"));
  tempDirs.push(dir);
  return dir;
}

function writeFixture(filename: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, content);
}

function writeJson(filename: string, value: unknown): void {
  writeFixture(filename, `${JSON.stringify(value, null, 2)}\n`);
}

afterEach(() => {
  resetActiveAssetPacks();
  for (const dir of tempDirs.splice(0)) {
    const resolved = path.resolve(dir);
    if (path.dirname(resolved) !== tempRoot) throw new Error(`Unexpected fixture path: ${dir}`);
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

function registryFixture() {
  const root = makeTempRoot();
  const configPath = path.join(root, "resources/registry/agentforge.resources.json");
  const localPath = path.join(path.dirname(configPath), "agentforge.resources.local.json");
  const config = PluginRegistryConfigSchema.parse({
    mediaTools: [
      { id: "ffmpeg", name: "Fixture FFmpeg", category: "media_processor", enabled: false },
      { id: "ffprobe", name: "Fixture FFprobe", category: "media_probe", enabled: false },
    ],
    skills: [
      { id: "platform", name: "Platform", path: "skills/platform/SKILL.md" },
      { id: "legacy", name: "Legacy", path: "skills/legacy/SKILL.md" },
    ],
    assetPacks: buildDefaultAssetPacks(),
    executors: { base: { kind: "deterministic_local", enabled: true } },
    roles: { workers: { enabled: false, notes: "Base worker notes" } },
  });
  writeJson(configPath, pluginRegistryToUnifiedResources(config));
  return { root, configPath, localPath, baseBytes: fs.readFileSync(configPath) };
}

describe("local plugin registry overrides", () => {
  it("merges sibling overrides by ID and validates the merged config", () => {
    const { root, configPath, localPath, baseBytes } = registryFixture();
    const base = loadOrCreatePluginRegistry(root, configPath);
    expect(base).toMatchObject({
      hasLocalOverride: false,
      effectiveWritePath: configPath,
      localOverridePath: localPath,
    });

    const override = {
      schemaVersion: 5,
      resources: [
        { id: "ffmpeg", binding: { command: "fixture-ffmpeg" } },
        { id: "ffprobe", $remove: true },
        { id: "builtin-production-presets", config: { priority: 175 } },
        { id: "builtin-library-top40", $remove: true },
      ],
      skills: [
        { id: "platform", name: "Platform", path: "skills/platform/SKILL.md", enabled: false },
        { id: "local-skill", name: "Local skill", path: "skills/local/SKILL.md" },
      ],
      executors: { local: { kind: "deterministic_local", enabled: true } },
      roles: { workers: { enabled: true, notes: "Base worker notes" } },
    };
    writeJson(localPath, override);
    const merged = loadOrCreatePluginRegistry(root, configPath);
    expect(merged).toMatchObject({
      hasLocalOverride: true,
      configPath,
      effectiveWritePath: localPath,
      localOverridePath: localPath,
    });
    expect(merged.config.mediaTools).toMatchObject([
      { id: "ffmpeg", name: "Fixture FFmpeg", command: "fixture-ffmpeg", enabled: false },
    ]);
    expect(merged.config.skills).toMatchObject([
      { id: "platform", path: "skills/platform/SKILL.md", enabled: false },
      { id: "local-skill", enabled: true },
    ]);
    expect(merged.config.assetPacks).toMatchObject([
      {
        id: "builtin-modeling-presets",
        priority: 100,
        rootPath: "domains/modeling/presets",
        enabled: true,
      },
      {
        id: "builtin-production-presets",
        priority: 175,
        rootPath: "domains/video/presets",
        enabled: true,
      },
      {
        id: "builtin-methodology-packs",
        priority: 50,
        rootPath: "domains/video/presets/methodology-packs",
        enabled: false,
      },
    ]);
    expect(merged.config.workers).toMatchObject({
      enabled: true,
      notes: "Base worker notes",
      executors: {
        base: { kind: "deterministic_local", enabled: true },
        local: { kind: "deterministic_local", enabled: true },
      },
    });

    writeJson(localPath, {
      schemaVersion: 5,
      resources: [{ id: "ffmpeg", config: { apiKeyEnv: "sk-fixture-fake-value-00000000" } }],
    });
    expect(() => loadOrCreatePluginRegistry(root, configPath)).toThrow(
      /Refusing plaintext secret in 'unifiedResources\.local\.resources\.ffmpeg\.config\.apiKeyEnv'/,
    );
    expect(fs.readFileSync(configPath)).toEqual(baseBytes);
  });

  it("persists sparse local deletions across auto saves and patches", () => {
    const { root, configPath, localPath, baseBytes } = registryFixture();
    const { config } = loadOrCreatePluginRegistry(root, configPath);
    const created = savePluginRegistry(
      root,
      configPath,
      { ...config, mediaTools: config.mediaTools.filter(({ id }) => id !== "ffmpeg") },
      { target: "local" },
    );
    expect(created).toMatchObject({ hasLocalOverride: true, effectiveWritePath: localPath });
    const readOverride = () => JSON.parse(fs.readFileSync(localPath, "utf8"));
    const ffmpegRemoval = { id: "ffmpeg", $remove: true };
    expect(readOverride()).toEqual({ schemaVersion: 5, resources: [ffmpegRemoval] });
    expect(fs.readFileSync(configPath)).toEqual(baseBytes);

    const autoSaved = savePluginRegistry(
      root,
      configPath,
      { ...created.config, skills: [] },
      { target: "auto" },
    );
    expect(readOverride()).toMatchObject({ schemaVersion: 5, resources: [ffmpegRemoval] });
    expect(loadOrCreatePluginRegistry(root, configPath).config).toEqual(autoSaved.config);
    expect(fs.readFileSync(configPath)).toEqual(baseBytes);
    const patched = patchPluginRegistry(root, configPath, {
      assetPacks: [],
      userApprovedEnableToggle: true,
      approvalNote: "test",
    });
    expect(patched).toMatchObject({ hasLocalOverride: true, effectiveWritePath: localPath });
    expect(readOverride()).not.toHaveProperty("mergeStrategy");
    expect(readOverride().resources).toContainEqual(ffmpegRemoval);
    expect(readOverride().resources).not.toContainEqual(expect.objectContaining({ id: "ffprobe" }));
    expect(fs.readFileSync(configPath)).toEqual(baseBytes);
    const reloaded = loadOrCreatePluginRegistry(root, configPath);
    expect(reloaded.config).toEqual(patched.config);
    expect(reloaded.config).toMatchObject({
      mediaTools: [{ id: "ffprobe" }],
      skills: [],
      assetPacks: [],
    });
  });
});

function writeCatalog(
  directory: string,
  category: PresetSource,
  items: { id: string; relativePath: string; name?: string }[],
) {
  writeJson(path.join(directory, "catalog.json"), { category, license: "CC0-1.0", assets: items });
}

function makeGlb(): Buffer {
  const gltf = Buffer.from('{"asset":{"version":"2.0"}} ');
  const header = Buffer.alloc(20);
  header.write("glTF");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + gltf.length, 8);
  header.writeUInt32LE(gltf.length, 12);
  header.write("JSON", 16);
  return Buffer.concat([header, gltf]);
}

function makeWav(): Buffer {
  const wav = Buffer.alloc(46);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(2, 40);
  return wav;
}

function assetPackFixture() {
  const root = makeTempRoot();
  const externalRoot = makeTempRoot();
  const multiRoot = path.join(externalRoot, "multi");
  const priorityRoot = path.join(externalRoot, "priority");
  const modelsDir = path.join(multiRoot, "models");
  const styleDir = path.join(multiRoot, "style-anchors");
  const audioDir = path.join(multiRoot, "audio");
  const preview = path.join(styleDir, "anchor.png");
  const priorityModel = path.join(priorityRoot, "priority.glb");
  const glb = makeGlb();

  writeCatalog(modelsDir, "models", [
    { id: "shared-model", relativePath: "model.glb", name: "Base fixture model" },
  ]);
  writeFixture(path.join(modelsDir, "model.glb"), glb);
  writeCatalog(styleDir, "style-anchors", [
    { id: "external-anchor", relativePath: "anchor.png" },
    { id: "traversal-anchor", relativePath: "../outside.png" },
  ]);
  writeFixture(preview, png);
  writeFixture(path.join(multiRoot, "outside.png"), png);
  writeCatalog(audioDir, "audio", [{ id: "external-audio", relativePath: "tone.wav" }]);
  writeFixture(path.join(audioDir, "tone.wav"), makeWav());
  writeCatalog(priorityRoot, "models", [
    { id: "shared-model", relativePath: "priority.glb", name: "Priority fixture model" },
  ]);
  writeFixture(priorityModel, glb);

  writeCatalog(path.join(root, "domains", "modeling", "presets", "models"), "models", [
    { id: "builtin-model", relativePath: "builtin.glb" },
  ]);
  writeJson(path.join(root, "domains", "video", "presets", "library", "catalog.json"), {
    projects: [{ id: "builtin-project", title: "Built-in fixture project" }],
  });

  const multiPack: AssetPackPlugin = {
    id: "external-multi",
    name: "External multi-category assets",
    source: "external_pack",
    rootPath: multiRoot,
    categories: ["models", "style-anchors", "audio"],
    enabled: true,
    priority: 200,
    notes: "",
  };
  const priorityPack: AssetPackPlugin = {
    ...multiPack,
    id: "external-priority",
    name: "External priority models",
    rootPath: priorityRoot,
    categories: ["models"],
    priority: 300,
  };
  const assetPacks = [...buildDefaultAssetPacks(), multiPack, priorityPack];
  const configPath = path.join(root, "resources/registry/agentforge.resources.json");
  writeJson(
    configPath,
    pluginRegistryToUnifiedResources(PluginRegistryConfigSchema.parse({ assetPacks })),
  );
  return { root, configPath, multiPack, priorityPack, preview, priorityModel, glb };
}

describe("external asset packs", () => {
  it("searches, loads, finds and inventories enabled presets in pack priority order", () => {
    const { root, configPath, multiPack, priorityPack } = assetPackFixture();
    loadOrCreatePluginRegistry(root, configPath);
    expect(loadPresets(root, "models")).toMatchObject([
      { id: "shared-model", packId: priorityPack.id, packName: priorityPack.name },
      { id: "builtin-model", packId: "builtin-modeling-presets" },
    ]);
    expect(findPreset(root, "models", "shared-model")).toMatchObject({
      relativePath: "priority.glb",
      packId: priorityPack.id,
    });
    expect(loadPresets(root, "audio")).toMatchObject([
      { id: "external-audio", packId: multiPack.id, packName: multiPack.name },
    ]);
    expect(presetInventory(root)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "models", count: 2 }),
        expect.objectContaining({ source: "style-anchors", count: 2 }),
        expect.objectContaining({ source: "audio", count: 1 }),
      ]),
    );
    const detail = searchPresets(root, { source: "models", itemId: "shared-model" });
    expect(detail.items).toMatchObject([
      {
        id: "shared-model",
        name: "Priority fixture model",
        packId: priorityPack.id,
        packName: priorityPack.name,
      },
    ]);
    expect(JSON.stringify(detail)).not.toContain('"_packRoot"');
    expect(JSON.stringify(loadPresets(root, "models"))).not.toContain('"_packRoot"');

    const current = loadOrCreatePluginRegistry(root, configPath);
    patchPluginRegistry(root, configPath, {
      userApprovedEnableToggle: true,
      approvalNote: "test",
      assetPacks: current.config.assetPacks.map((pack) =>
        pack.id === priorityPack.id ? { ...pack, enabled: false } : pack,
      ),
    });
    expect(findPreset(root, "models", "shared-model")).toMatchObject({
      relativePath: "model.glb",
      packId: multiPack.id,
      packName: multiPack.name,
    });
  });

  it("disables the built-in library and production presets independently of external imports", () => {
    const { root, configPath, priorityPack, priorityModel, glb } = assetPackFixture();
    const initial = loadOrCreatePluginRegistry(root, configPath);
    expect(searchResourceLibrary(root)).toMatchObject({
      matchedCount: 1,
      items: [{ id: "builtin-project", packId: "builtin-library-top40" }],
    });
    const withoutLibrary = patchPluginRegistry(root, configPath, {
      userApprovedEnableToggle: true,
      approvalNote: "test",
      assetPacks: initial.config.assetPacks.map((pack) =>
        pack.id === "builtin-library-top40" ? { ...pack, enabled: false } : pack,
      ),
    });
    expect(searchResourceLibrary(root)).toMatchObject({
      totalProjects: 0,
      matchedCount: 0,
      items: [],
    });
    expect(findPreset(root, "models", "builtin-model").packId).toBe("builtin-modeling-presets");

    patchPluginRegistry(root, configPath, {
      userApprovedEnableToggle: true,
      approvalNote: "test",
      assetPacks: withoutLibrary.config.assetPacks.map((pack) =>
        pack.id === "builtin-modeling-presets" ? { ...pack, enabled: false } : pack,
      ),
    });
    expect(searchPresets(root, { source: "models", itemId: "builtin-model" }).items).toEqual([]);
    expect(searchPresets(root, { source: "models", packId: priorityPack.id }).items).toMatchObject([
      { id: "shared-model", packId: priorityPack.id, packName: priorityPack.name },
    ]);
    const workspace = new VideoWorkspace(path.join(root, "workspace"));
    const project = workspace.createProject({ id: "pack-import", name: "Pack import" });
    const imported = importLibraryAsset(workspace, root, project.id, {
      source: "models",
      itemId: "shared-model",
      assetId: "fixture-model",
    });
    expect(imported).toMatchObject({
      sourcePath: priorityModel,
      asset: { id: "fixture-model", kind: "model_3d", relativePath: "assets/priority.glb" },
      commercialSafe: true,
      license: "CC0-1.0",
    });
    expect(
      fs.readFileSync(workspace.resolveAssetAbsolutePath(project.id, imported.asset.id)),
    ).toEqual(glb);
  });

  it("resolves pack-filtered style anchors and PNG previews while rejecting catalog traversal", () => {
    const { root, configPath, multiPack, priorityPack, preview } = assetPackFixture();
    loadOrCreatePluginRegistry(root, configPath);
    expect(resolvePresetPreviewFile(root, "style-anchors", "external-anchor")).toBe(preview);
    expect(resolvePresetPreviewFile(root, "style-anchors", "traversal-anchor")).toBeUndefined();
    const multiFiltered = searchPresets(root, {
      source: "style-anchors",
      packId: multiPack.id,
      assetPacks: [multiPack, priorityPack],
    });
    expect(multiFiltered).toMatchObject({
      matchedCount: 2,
      items: [
        { id: "external-anchor", packId: multiPack.id, packName: multiPack.name },
        { id: "traversal-anchor", packId: multiPack.id, packName: multiPack.name },
      ],
    });
    const priorityFiltered = searchPresets(root, {
      source: "style-anchors",
      packId: priorityPack.id,
      assetPacks: [multiPack, priorityPack],
    });
    expect(priorityFiltered).toMatchObject({ matchedCount: 0, items: [] });
  });
});

async function connectMediaMcp(options: Parameters<typeof createMediaMcpServer>[0]) {
  const created = createMediaMcpServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await created.server.connect(serverTransport);
  const client = new Client({ name: "asset-packs-test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    ...created,
    client,
    close: async () => {
      await client.close();
      await created.server.close();
    },
  };
}

describe("MCP self-description, skill discovery & repo portability hygiene", () => {
  it("exposes MCP instructions, videocreator://skills, videocreator://asset-packs, and media_catalog(read_skill)", async () => {
    const dataRoot = makeTempRoot();
    const pluginsDir = makeTempRoot();
    const registryPath = "resources/registry/agentforge.resources.json";
    const pluginsConfigPath = path.join(pluginsDir, registryPath);
    writeFixture(pluginsConfigPath, fs.readFileSync(path.join(repoRoot, registryPath)));
    const conn = await connectMediaMcp({
      dataRoot,
      repoRoot,
      legacyPluginsConfigPath: pluginsConfigPath,
    });
    try {
      const instructions = conn.client.getInstructions() ?? "";
      expect(instructions).toContain("read_skill");
      expect(instructions).toContain("verify_qc");
      expect(instructions).toContain("cleanup");

      const skillsRes = await conn.client.readResource({ uri: "videocreator://skills" });
      const skillsPayload = JSON.parse(
        (skillsRes.contents[0] as { text?: string })?.text ?? "{}",
      ) as { skills: Array<{ id: string; enabled: boolean; available: boolean }> };
      expect(
        skillsPayload.skills.some((s) => s.id === "videocreator-platform" && s.available),
      ).toBe(true);

      const packsRes = await conn.client.readResource({ uri: "videocreator://asset-packs" });
      const packsPayload = JSON.parse(
        (packsRes.contents[0] as { text?: string })?.text ?? "{}",
      ) as { assetPacks: Array<{ id: string }> };
      expect(packsPayload.assetPacks.map((p) => p.id)).toContain("builtin-production-presets");
      expect(packsPayload.assetPacks.map((p) => p.id)).toContain("builtin-library-top40");

      const listed = await conn.client.callTool({
        name: "media_catalog",
        arguments: { action: "read_skill" },
      });
      expect(listed.isError).not.toBe(true);
      const listedJson = JSON.parse((listed.content as Array<{ text: string }>)[0]!.text) as {
        skills: Array<{ id: string }>;
      };
      expect(listedJson.skills.some((s) => s.id === "videocreator-platform")).toBe(true);

      const routerSkill = await conn.client.callTool({
        name: "media_catalog",
        arguments: { action: "read_skill", skillId: "videocreator-platform" },
      });
      expect(routerSkill.isError).not.toBe(true);
      const routerJson = JSON.parse((routerSkill.content as Array<{ text: string }>)[0]!.text) as {
        id: string;
        content: string;
      };
      expect(routerJson.id).toBe("videocreator-platform");
      expect(routerJson.content).toContain("Track 1");
      expect(routerJson.content).toContain("render_studio_still");

      const current = loadOrCreatePluginRegistry(repoRoot, pluginsConfigPath);
      const skill = current.config.skills.find((entry) => entry.id === "product-promo")!;
      const skillPatch = { skills: [{ ...skill, enabled: false }] };
      const unapproved = await conn.client.callTool({
        name: "media_env",
        arguments: { action: "configure", mergeMode: "merge", patch: skillPatch },
      });
      expect(unapproved.isError).toBe(true);
      const rejection = JSON.parse((unapproved.content as Array<{ text: string }>)[0]!.text);
      expect(rejection).toMatchObject({ code: "RESOURCE_ENABLE_APPROVAL_REQUIRED" });
      const approved = await conn.client.callTool({
        name: "media_env",
        arguments: {
          action: "configure",
          mergeMode: "merge",
          patch: skillPatch,
          userApprovedEnableToggle: true,
          approvalNote: "test",
        },
      });
      expect(approved.isError).not.toBe(true);
      const disabledRead = await conn.client.callTool({
        name: "media_catalog",
        arguments: { action: "read_skill", skillId: "product-promo" },
      });
      expect(disabledRead.isError).toBe(true);
      const forcedRead = await conn.client.callTool({
        name: "media_catalog",
        arguments: { action: "read_skill", skillId: "product-promo", includeDisabled: true },
      });
      expect(forcedRead.isError).toBe(true);
      expect(forcedRead.content).toEqual([
        { type: "text", text: expect.stringMatching(/RESOURCE_DISABLED|disabled/i) },
      ]);
      const includingDisabled = await conn.client.callTool({
        name: "media_catalog",
        arguments: { action: "read_skill", includeDisabled: true },
      });
      expect(includingDisabled.isError).not.toBe(true);
      const allSkills = JSON.parse(
        (includingDisabled.content as Array<{ text: string }>)[0]!.text,
      ) as {
        skills: Array<{ id: string; enabled: boolean }>;
      };
      const disabledSkill = allSkills.skills.find((entry) => entry.id === "product-promo");
      expect(disabledSkill).toMatchObject({ enabled: false });
      expect(disabledSkill).not.toHaveProperty("content");
    } finally {
      await conn.close();
    }

    // Scoped task workers must NOT have read_skill / media_catalog
    const worker = createStandaloneWorkerMcpServer({
      dataRoot,
      taskScope: {
        projectId: "proj-test",
        planId: "plan-test",
        taskId: "task-test",
        attemptId: "att-test",
        capabilities: [],
        allowedInputArtifactIds: [],
        stagingDir: path.join(dataRoot, "staging"),
      },
    });
    const [wClientTransport, wServerTransport] = InMemoryTransport.createLinkedPair();
    const wClient = new Client({ name: "worker-check", version: "1.0.0" });
    await Promise.all([worker.server.connect(wServerTransport), wClient.connect(wClientTransport)]);
    try {
      const tools = await wClient.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).not.toContain("read_skill");
      expect(names).not.toContain("media_catalog");
    } finally {
      await wClient.close();
      await worker.server.close();
    }
  });

  it("keeps tracked configs and built-in skills free of personal host paths or local tool overrides", () => {
    const forbidden =
      /(?:[A-Za-z]:[/\\]Users[/\\][^/\\\s"']+|\/Users\/[^/\s"']+|\/home\/[^/\s"']+|file:\/\/\/[A-Za-z]:\/|\.local\/media-tools)/;
    const skillRoots = [
      "host/skills",
      "host/skills/roles/brain",
      "host/skills/roles/director",
      "host/skills/roles/visual-reviewer",
      "host/skills/roles/worker",
      "domains/image/skills/domain",
      "domains/image/skills/styles",
      "domains/video/skills/domain",
      "domains/video/skills/styles",
      "domains/modeling/skills/domain",
      "domains/modeling/skills/styles",
      "domains/game/skills/domain",
      "domains/game/skills/styles",
    ];
    const trackedFiles = [
      path.join(repoRoot, "resources/registry/agentforge.resources.json"),
      path.join(repoRoot, ".env.example"),
      ...skillRoots.flatMap((rel) => {
        const dir = path.join(repoRoot, rel);
        if (!fs.existsSync(dir)) return [];
        return fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => path.join(dir, e.name, "SKILL.md"))
          .filter((file) => fs.existsSync(file));
      }),
    ];
    for (const file of trackedFiles) {
      const content = fs.readFileSync(file, "utf8");
      expect(content, `Personal/proxy literal leaked in ${file}`).not.toMatch(forbidden);
    }

    for (const mirrored of ["videocreator-platform", "brain-worker-orchestration"] as const) {
      const a = fs.readFileSync(
        path.join(repoRoot, "host", "skills", mirrored, "SKILL.md"),
        "utf8",
      );
      const b = fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", mirrored, "SKILL.md"),
        "utf8",
      );
      expect(b).toBe(a);
    }
  });
});
