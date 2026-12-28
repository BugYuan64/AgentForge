import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import {
  AssetPackPluginSchema,
  ToolchainPluginSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import * as pluginRegistry from "../../domains/video/src/shared/pluginRegistry.js";
import * as config from "../../platform/config/index.js";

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

it("exposes the canonical environment functions from platform/config", () => {
  expect(typeof config.loadProjectEnv).toBe("function");
  expect(typeof config.normalizeApiBaseUrl).toBe("function");
  expect(typeof config.findBrowserExecutable).toBe("function");
  expect(typeof config.resolveCommandOnPath).toBe("function");
  expect(typeof config.findGodotTemplateVersions).toBe("function");
  expect(typeof config.runEnvDoctor).toBe("function");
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
  files.push(path.join(repoRoot, "domains", "game", "src", "gameAdapter.ts"));

  for (const filename of files) {
    const { importedFiles } = ts.preProcessFile(fs.readFileSync(filename, "utf8"), true, true);
    const videoImports = importedFiles.filter(({ fileName }) => {
      const resolved = path.relative(repoRoot, path.resolve(path.dirname(filename), fileName));
      return (
        resolved.split(path.sep)[0] === "video" ||
        fileName.startsWith("video/") ||
        resolved.split(path.sep).slice(0, 2).join("/") === "domains/video"
      );
    });
    expect(videoImports, path.relative(repoRoot, filename)).toEqual([]);
  }
});
