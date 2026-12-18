import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import * as config from "../../platform/config/index.js";
import { PlatformStore } from "../../platform/core/store.js";
import { AssetPackPluginSchema, ToolchainPluginSchema } from "../../video/contracts/index.js";
import { ControlPlaneStore } from "../../video/core/controlStore.js";
import * as legacyEnvCheck from "../../video/core/envCheck.js";
import * as legacyEnvLoader from "../../video/core/envLoader.js";
import * as pluginRegistry from "../../video/core/pluginRegistry.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const otherRoot = path.join(repoRoot, "other-project");
const assetPack = AssetPackPluginSchema.parse({
  id: "phase4-pack",
  name: "Phase 4 pack",
  rootPath: "presets",
  categories: ["models"],
});
const tool = ToolchainPluginSchema.parse({
  id: "chromium",
  name: "Phase 4 Chromium",
  category: "browser_runtime",
  command: " ./package.json ",
  args: ["--headless"],
});

afterEach(() => {
  config.defaultPlatformConfigContext.reset();
  vi.unstubAllEnvs();
});

it("isolates tool and pack state between config contexts", () => {
  const first = config.createPlatformConfigContext();
  const second = config.createPlatformConfigContext();
  first.setActiveTools([tool]);
  first.setActiveAssetPacks(repoRoot, [assetPack]);

  expect(second.getActiveToolConfig(tool.id)).toBeUndefined();
  expect(second.getActiveAssetPacks()).toBeUndefined();
  expect(config.getActiveToolConfig(tool.id)).toBeUndefined();
  expect(config.getActiveAssetPacks()).toBeUndefined();

  second.setActiveTools([tool]);
  second.setActiveAssetPacks(otherRoot, [assetPack]);
  config.defaultPlatformConfigContext.setActiveTools([tool]);
  config.defaultPlatformConfigContext.setActiveAssetPacks(otherRoot, [assetPack]);
  first.getActiveToolConfig(tool.id)?.args?.push("--fixture");
  first.getActiveAssetPacks(repoRoot)?.[0]?.categories.push("luts");
  expect(second.getActiveToolConfig(tool.id)).toEqual(tool);
  expect(second.getActiveAssetPacks(otherRoot)).toEqual([assetPack]);
  expect(config.getActiveToolConfig(tool.id)).toEqual(tool);
  expect(config.getActiveAssetPacks(otherRoot)).toEqual([assetPack]);

  first.resetActiveAssetPacks(otherRoot);
  expect(first.getActiveAssetPacks(repoRoot)).toHaveLength(1);
  first.reset();
  expect(first.getActiveToolConfig(tool.id)).toBeUndefined();
  expect(first.getActiveAssetPacks()).toBeUndefined();
  expect(second.getActiveAssetPacks(otherRoot)).toEqual([assetPack]);
  expect(config.getActiveAssetPacks(otherRoot)).toEqual([assetPack]);
});

it("re-exports the canonical environment functions through the legacy shims", () => {
  expect(legacyEnvLoader.loadProjectEnv).toBe(config.loadProjectEnv);
  expect(legacyEnvLoader.normalizeApiBaseUrl).toBe(config.normalizeApiBaseUrl);
  expect(legacyEnvCheck.findBrowserExecutable).toBe(config.findBrowserExecutable);
  expect(legacyEnvCheck.resolveCommandOnPath).toBe(config.resolveCommandOnPath);
  expect(legacyEnvCheck.findGodotTemplateVersions).toBe(config.findGodotTemplateVersions);
  expect(legacyEnvCheck.runEnvDoctor).toBe(config.runEnvDoctor);
});

it("shares the default tool and pack settings with the legacy plugin registry", () => {
  pluginRegistry.syncActiveToolchain([tool], repoRoot);
  const command = path.join(repoRoot, "package.json");
  expect(config.getActiveToolConfig(tool.id)).toEqual({ ...tool, command });
  expect(pluginRegistry.getActiveToolConfig(tool.id)).toBe(config.getActiveToolConfig(tool.id));
  expect(config.resolveRuntimeToolCommand(tool.id, "fallback")).toBe(command);
  expect(pluginRegistry.resolveRuntimeToolCommand(tool.id, "fallback")).toBe(command);
  expect(config.resolveConfiguredBrowserExecutable()).toBe(command);
  expect(pluginRegistry.resolveConfiguredBrowserExecutable()).toBe(command);

  config.defaultPlatformConfigContext.setActiveTools([
    { ...tool, command: repoRoot },
    { ...tool, id: "disabled", enabled: false },
  ]);
  vi.stubEnv("VIDEOCREATOR_BROWSER_PATH", process.execPath);
  expect(pluginRegistry.resolveRuntimeToolCommand(tool.id, "fallback")).toBe("fallback");
  expect(pluginRegistry.getActiveToolConfig("disabled")).toBeUndefined();
  expect(pluginRegistry.resolveConfiguredBrowserExecutable()).toBe(process.execPath);

  pluginRegistry.syncActiveAssetPacks([assetPack], repoRoot);
  expect(config.getActiveAssetPacks(repoRoot)).toEqual([assetPack]);
  expect(pluginRegistry.getActiveAssetPacks()).toBe(config.getActiveAssetPacks(repoRoot));
  expect(config.getActiveAssetPacks(otherRoot)).toBeUndefined();
  config.resetActiveAssetPacks(repoRoot);
  expect(pluginRegistry.getActiveAssetPacks()).toBeUndefined();

  config.defaultPlatformConfigContext.setActiveAssetPacks(otherRoot, [assetPack]);
  expect(pluginRegistry.getActiveAssetPacks(otherRoot)).toEqual([assetPack]);
  pluginRegistry.resetActiveAssetPacks();
  expect(config.getActiveAssetPacks()).toBeUndefined();
});

it("keeps the game adapter and platform config free of video imports", () => {
  const configDir = path.join(repoRoot, "platform", "config");
  const files = fs
    .readdirSync(configDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => path.join(configDir, entry.name));
  files.push(path.join(repoRoot, "adapters", "game", "gameAdapter.ts"));

  for (const filename of files) {
    const { importedFiles } = ts.preProcessFile(fs.readFileSync(filename, "utf8"), true, true);
    const videoImports = importedFiles.filter(({ fileName }) => {
      const resolved = path.relative(repoRoot, path.resolve(path.dirname(filename), fileName));
      return resolved.split(path.sep)[0] === "video" || fileName.startsWith("video/");
    });
    expect(videoImports, path.relative(repoRoot, filename)).toEqual([]);
  }
});

it("persists legacy events and mirrors them to the platform store on the same SQLite file", () => {
  const tempRoot = path.resolve(os.tmpdir());
  const dataRoot = fs.mkdtempSync(path.join(tempRoot, "videocreator-phase4-"));
  if (path.dirname(path.resolve(dataRoot)) !== tempRoot) {
    throw new Error(`Unexpected test directory: ${dataRoot}`);
  }
  const projectId = "phase4-project";
  const runId = "phase4-run";
  try {
    const platform = new PlatformStore(dataRoot);
    try {
      const control = new ControlPlaneStore(dataRoot, { platformMirror: platform });
      try {
        const started = control.appendEvent({
          projectId,
          runId,
          type: "pipeline_started",
          payload: { brief: "Test event mirroring" },
        });
        control.attachPlatformMirror(undefined);
        const detached = control.appendEvent({ projectId, type: "detached", payload: {} });
        control.attachPlatformMirror(platform);
        const stage = control.appendEvent({
          projectId,
          runId,
          type: "stage_started",
          payload: { stage: "render" },
        });
        const finished = control.appendEvent({
          projectId,
          runId,
          type: "pipeline_finished",
          payload: { status: "succeeded" },
        });

        expect(platform.listPlatformEvents({ projectId })).toMatchObject(
          [started, stage, finished].map(({ type, seq, payload }) => ({
            projectId,
            type: `legacy_video.${type}`,
            payload: { runId, seq, ...payload },
          })),
        );

        const mirrorError = vi.fn(() => {
          throw new Error("Mirror unavailable");
        });
        control.attachPlatformMirror({ appendPlatformEvent: mirrorError });
        const subscriber = vi.fn();
        control.subscribe(subscriber);
        const stillSaved = control.appendEvent({ projectId, type: "still_saved", payload: {} });
        expect(mirrorError).toHaveBeenCalledOnce();
        expect(subscriber).toHaveBeenCalledWith(stillSaved);

        expect(fs.existsSync(path.join(dataRoot, "control-plane.sqlite"))).toBe(true);
        const reopened = new ControlPlaneStore(dataRoot);
        try {
          expect(reopened.listEvents({ projectId })).toEqual([
            started,
            detached,
            stage,
            finished,
            stillSaved,
          ]);
        } finally {
          reopened.close();
        }
      } finally {
        control.close();
      }
    } finally {
      platform.close();
    }
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
