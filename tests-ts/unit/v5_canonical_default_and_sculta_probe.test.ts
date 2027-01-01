import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadRootPluginRegistry } from "../../platform/config/registryKernel.js";
import {
  loadUnifiedResourceRegistry,
  unifiedResourcesToPluginRegistryConfig,
} from "../../platform/resources/index.js";

const repoRoot = process.cwd();
const canonicalConfigPath = "resources/registry/agentforge.resources.json";

describe("Canonical v5 resource registry", () => {
  it("loads the canonical v5 catalog by default and preserves the Sculta probe in v4", () => {
    const { configPath, sourceSchemaVersion, unified } = loadUnifiedResourceRegistry(repoRoot, {
      hydrateContext: false,
    });

    expect(sourceSchemaVersion).toBe(5);
    expect(configPath).toBe(path.join(repoRoot, canonicalConfigPath));
    const entries = Array.isArray(unified.skills) ? undefined : unified.skills?.entries;
    expect(entries).toHaveLength(91);

    const sculta = unified.resources.find((resource) => resource.id === "sculta-mcp");
    expect(sculta?.config.probeArgs).toEqual(["--version"]);

    const projected = unifiedResourcesToPluginRegistryConfig(unified);
    expect(projected.schemaVersion).toBe(4);
    expect(projected.modelingTools.find((tool) => tool.id === "sculta-mcp")?.probeArgs).toEqual([
      "--version",
    ]);
  });

  it("indexes every built-in skill on disk and preserves skill metadata in the projected config", () => {
    const { unified } = loadUnifiedResourceRegistry(repoRoot, { hydrateContext: false });
    const canonicalSkills = Array.isArray(unified.skills)
      ? unified.skills
      : (unified.skills?.entries ?? []);
    const projected = unifiedResourcesToPluginRegistryConfig(unified);
    for (const id of [
      "3d-webgl-html-showcase",
      "style-pixel-cinema-hd2d",
      "style-ink-wash-shanshui",
      "style-translucent-jelly-diorama",
      "style-colored-pencil-3d-world",
      "style-lit-25d-pixel-stage",
      "style-holographic-foil-card",
    ]) {
      const canonicalSkill = canonicalSkills.find((skill) => skill.id === id);
      expect(canonicalSkill).toBeDefined();
      expect(projected.skills.find((skill) => skill.id === id)).toEqual(canonicalSkill);
    }

    const skillPaths = [
      "host/skills",
      "domains/game/skills",
      "domains/image/skills",
      "domains/modeling/skills",
      "domains/video/skills",
    ]
      .flatMap((root) =>
        fs.readdirSync(path.join(repoRoot, root), { recursive: true, withFileTypes: true }),
      )
      .filter((entry) => entry.isFile() && entry.name === "SKILL.md")
      .map((entry) =>
        path.relative(repoRoot, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, "/"),
      );

    expect(canonicalSkills).toHaveLength(91);
    expect(canonicalSkills.map((skill) => skill.path).sort()).toEqual(skillPaths.sort());
  });

  it("requires the canonical v5 path for both default loaders even when a legacy file exists", () => {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agentforge-v5-default-"));
    const fixtureConfigPath = path.join(fixtureRoot, canonicalConfigPath);
    const legacyPath = path.join(fixtureRoot, "agentforge.plugins.json");
    try {
      fs.writeFileSync(legacyPath, JSON.stringify({ schemaVersion: 4 }));
      expect(() => loadUnifiedResourceRegistry(fixtureRoot, { hydrateContext: false })).toThrow(
        /agentforge[.]resources[.]json/,
      );
      expect(() => loadRootPluginRegistry(fixtureRoot, { hydrateContext: false })).toThrow(
        /agentforge[.]resources[.]json/,
      );

      fs.mkdirSync(path.dirname(fixtureConfigPath), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, canonicalConfigPath), fixtureConfigPath);

      const loaded = loadUnifiedResourceRegistry(fixtureRoot, { hydrateContext: false });

      expect(loaded.configPath).toBe(fixtureConfigPath);
      expect(loaded.sourceSchemaVersion).toBe(5);
      expect(loaded.unified.schemaVersion).toBe(5);
      expect(loadRootPluginRegistry(fixtureRoot, { hydrateContext: false }).configPath).toBe(
        fixtureConfigPath,
      );
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
