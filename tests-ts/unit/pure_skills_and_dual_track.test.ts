import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { manimToolDriver } from "../../domains/video/src/drivers/manimDriver.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { loadOrCreatePluginRegistry } from "../../domains/video/src/shared/pluginRegistry.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import {
  CreativeProposalBundleSchema,
  CreativeProposalOptionSchema,
  evaluateProposalBundleRichness,
} from "../../platform/contracts/proposals.js";
import { PlatformStore } from "../../platform/core/store.js";
import { UnifiedResourceRegistryFileSchema } from "../../platform/resources/contracts.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-pure-skills-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Pure skill-based styles, proposal theme inheritance, dual-track compile & Manim timeout", () => {
  it("#1 discovers all 24 built-in + style skills, tags styles, keeps promptPacks retired, and keeps godot-export-templates disabled", () => {
    const baseCfg = path.join(makeTempDir("vc-reg-"), "agentforge.resources.json");
    fs.copyFileSync(path.join(repoRoot, "resources/registry/agentforge.resources.json"), baseCfg);
    const raw = JSON.parse(fs.readFileSync(baseCfg, "utf8")) as Record<string, unknown>;
    expect(raw.promptPacks).toBeUndefined();

    const { config } = loadOrCreatePluginRegistry(repoRoot, baseCfg, { skipProbes: true });
    expect("promptPacks" in config).toBe(false);
    expect(config.skills.length).toBeGreaterThanOrEqual(38);

    const styleSkills = config.skills.filter((skill) =>
      skill.path.startsWith("domains/video/skills/styles/"),
    );
    expect(styleSkills.map((s) => s.id).sort()).toEqual(
      expect.arrayContaining([
        "style-craft-stopmotion-hybrid",
        "style-guofeng-craft-macro",
        "style-papercraft-3d",
      ]),
    );
    for (const skill of styleSkills) {
      expect(skill.tags).toContain("style");
    }

    const videoDomainSkills = config.skills.filter((skill) =>
      skill.path.startsWith("domains/video/skills/domain/"),
    );
    expect(videoDomainSkills).toHaveLength(19);
    expect(videoDomainSkills.map((s) => s.id)).toEqual(
      expect.arrayContaining(["video-story-architecture", "procedural-world-craft"]),
    );

    const godotTemplates = config.gameTools.find((tool) => tool.id === "godot-export-templates");
    expect(godotTemplates?.enabled).toBe(false);

    expect(fs.existsSync(path.join(repoRoot, "examples/style-packs/style-packs"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, "examples/style-packs/skills"))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, "examples/style-packs/cinematic-motion"))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "examples/style-packs/static-visual"))).toBe(true);
  });

  it("#2 validates recommendedTheme/themeOverrides, emits non-blocking warning when omitted, and inherits into media_project(create)", async () => {
    const baseOption = {
      id: "opt-1",
      title: "Lantern Workshop",
      visualWorld: {
        medium: "Layered cotton paper theater",
        typographyVoice: "Editorial serif with crisp micro labels",
      },
      audioDirection: {
        musicRole: "Felt piano leaving quiet breath gaps",
        foleyCues: ["soft paper crease"],
      },
      styleDirection: "Tactile matte cardstock miniature with raking tungsten light",
      flowStructure: ["Opening lantern hook", "Mechanism reveal", "Warm settle"],
      differentiators: ["Cohesive craft world", "High tactile lighting contrast"],
      toolingAndAssets: ["Remotion custom shot", "Layered cardstock plate"],
      tradeoffs: "Requires careful shadow tuning across folds",
    };

    const parsedWithoutTheme = CreativeProposalOptionSchema.parse(baseOption);
    expect(parsedWithoutTheme.recommendedTheme).toBeUndefined();

    const bundleWithoutTheme = CreativeProposalBundleSchema.parse({
      domain: "video",
      briefSummary: "30s craft launch film",
      recommendedProposalId: "opt-1",
      comparisonSummary: "Distinct craft aesthetics and lighting arcs",
      proposals: [
        baseOption,
        {
          ...baseOption,
          id: "opt-2",
          title: "Cyanotype Lab",
          styleDirection: "Architectural cyanotype blueprint ink on cold cotton rag",
          flowStructure: ["Blueprint grid sweep", "Keyline assembly", "Clean hero hold"],
        },
        {
          ...baseOption,
          id: "opt-3",
          title: "Porcelain Studio",
          styleDirection: "Glazed celadon ceramic studio macro under diffused skylight",
          flowStructure: ["Glaze close-up", "Rim light rotation", "Minimal mark reveal"],
        },
      ],
    });
    const reportMissing = evaluateProposalBundleRichness(bundleWithoutTheme);
    expect(reportMissing.warnings.some((w) => w.includes("recommendedTheme"))).toBe(true);

    const bundleWithTheme = CreativeProposalBundleSchema.parse({
      ...bundleWithoutTheme,
      proposals: [
        {
          ...baseOption,
          recommendedTheme: "cobalt-tech",
          themeOverrides: { accent: "#E06D3B", bg: "#141A22" },
        },
        {
          ...bundleWithoutTheme.proposals[1]!,
          recommendedTheme: "ivory-press",
        },
        {
          ...bundleWithoutTheme.proposals[2]!,
          recommendedTheme: "amber-studio",
        },
      ],
    });
    const reportWithTheme = evaluateProposalBundleRichness(bundleWithTheme);
    expect(reportWithTheme.warnings.some((w) => w.includes("recommendedTheme"))).toBe(false);

    const dataRoot = makeTempDir("vc-prop-data-");
    const cfgDir = makeTempDir("vc-prop-cfg-");
    const projectDir = makeTempDir("vc-prop-proj-");
    const overrideDir = makeTempDir("vc-prop-override-");
    const pluginsFile = path.join(cfgDir, "agentforge.resources.json");
    fs.copyFileSync(
      path.join(repoRoot, "resources/registry/agentforge.resources.json"),
      pluginsFile,
    );

    const store = new PlatformStore(dataRoot);
    try {
      store.saveProposalBundle({
        id: "bundle-theme-test",
        projectId: "proj-inherited",
        selectedProposalId: "opt-1",
        bundle: bundleWithTheme,
      });
    } finally {
      store.close();
    }

    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
      legacyPluginsConfigPath: pluginsFile,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "proposal-theme-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const inheritedRes = await client.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "proj-inherited",
          projectDir,
          title: "Inherited Theme Film",
          proposalBundleId: "bundle-theme-test",
          proposalOptionId: "opt-1",
        },
      });
      expect(inheritedRes.isError).not.toBe(true);
      const inheritedJson = JSON.parse((inheritedRes.content as Array<{ text: string }>)[0]!.text);
      expect(inheritedJson.project.storyboard.theme).toBe("cobalt-tech");
      expect(inheritedJson.project.storyboard.themeOverrides).toEqual({
        accent: "#E06D3B",
        bg: "#141A22",
      });
      expect(inheritedJson.inheritedFromProposal).toMatchObject({
        bundleId: "bundle-theme-test",
        optionId: "opt-1",
        recommendedTheme: "cobalt-tech",
      });

      const overrideRes = await client.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "proj-explicit-override",
          projectDir: overrideDir,
          title: "Explicit Override Film",
          proposalBundleId: "bundle-theme-test",
          proposalOptionId: "opt-1",
          theme: "emerald-pulse",
          themeOverrides: { accent: "#22AA77" },
        },
      });
      expect(overrideRes.isError).not.toBe(true);
      const overrideJson = JSON.parse((overrideRes.content as Array<{ text: string }>)[0]!.text);
      expect(overrideJson.project.storyboard.theme).toBe("emerald-pulse");
      expect(overrideJson.project.storyboard.themeOverrides).toEqual({
        accent: "#22AA77",
        bg: "#141A22",
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("#3 dual-tracks compile_storyboard between video_code and video_diffusion and persists compiled-diffusion-shots.json", async () => {
    const dataRoot = makeTempDir("vc-dual-data-");
    const cfgDir = makeTempDir("vc-dual-cfg-");
    const projectDir = makeTempDir("vc-dual-proj-");
    const baseCfg = UnifiedResourceRegistryFileSchema.parse(
      JSON.parse(
        fs.readFileSync(
          path.join(repoRoot, "resources/registry/agentforge.resources.json"),
          "utf8",
        ),
      ),
    );
    const resources = baseCfg.resources.map((resource) =>
      resource.id === "kling-cli" ? { ...resource, enabled: true } : resource,
    );
    const pluginsFile = path.join(cfgDir, "agentforge.resources.json");
    fs.writeFileSync(pluginsFile, JSON.stringify({ ...baseCfg, resources }, null, 2));

    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
      legacyPluginsConfigPath: pluginsFile,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "dual-track-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const createRes = await client.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "proj-dual",
          projectDir,
          title: "Dual Track Film",
          blankCustom: true,
          fps: 24,
        },
      });
      expect(createRes.isError).not.toBe(true);
      const created = JSON.parse((createRes.content as Array<{ text: string }>)[0]!.text);
      const refPath = path.join(dataRoot, "anchor.png");
      fs.writeFileSync(
        refPath,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      const impRes = await client.callTool({
        name: "reference_manage",
        arguments: {
          action: "import",
          projectId: "proj-dual",
          scope: "project",
          sourcePath: refPath,
          role: "first_frame",
          notes: "Opening lantern frame",
        },
      });
      expect(impRes.isError, JSON.stringify(impRes.content)).not.toBe(true);
      const impJson = JSON.parse((impRes.content as Array<{ text: string }>)[0]!.text);
      const refId = impJson.reference?.id ?? impJson.id;

      const sbRes = await client.callTool({
        name: "storyboard_manage",
        arguments: {
          action: "replace",
          projectId: "proj-dual",
          storyboard: {
            ...created.project.storyboard,
            styleBible: {
              worldMedium: "matte paper theater",
              forbiddenPatterns: ["glossy plastic shine"],
            },
            shots: [
              {
                id: "shot-code",
                kind: "custom",
                customFile: "shots/shot-code.tsx",
                title: "Typography Card",
                durationInFrames: 48,
                visualDriver: "code_only",
                shotScale: "wide",
                beatIntent: "hook",
                notes: "Minimal kinetic title reveal over warm paper grain",
              },
              {
                id: "shot-diff",
                kind: "custom",
                customFile: "shots/shot-diff.tsx",
                title: "Lantern Lift",
                durationInFrames: 72,
                visualDriver: "diffusion_i2v",
                referenceId: refId,
                shotScale: "closeup",
                beatIntent: "payoff",
                notes: "Warm lantern gently lifts while dust motes drift across the beam",
              },
            ],
          },
        },
      });
      expect(sbRes.isError).not.toBe(true);

      const compileRes = await client.callTool({
        name: "prompt_manage",
        arguments: {
          action: "compile_storyboard",
          projectId: "proj-dual",
          persist: true,
        },
      });
      expect(compileRes.isError).not.toBe(true);
      const compiled = JSON.parse((compileRes.content as Array<{ text: string }>)[0]!.text);

      const codeEntry = compiled.routedShots["shot-code"];
      expect(codeEntry.route).toBe("video_code");
      expect(codeEntry.codePackage).toBeDefined();
      expect(codeEntry.diffusionPackage).toBeUndefined();
      expect(codeEntry.executionTokens?.forRemotion).toBeDefined();
      expect(codeEntry.executionTokens?.forDiffusion).toBeUndefined();

      const diffEntry = compiled.routedShots["shot-diff"];
      expect(diffEntry.route).toBe("video_diffusion");
      expect(diffEntry.diffusionPackage.track).toBe("cinematic_motion");
      expect(diffEntry.diffusionPackage.providerId).toBe("kling-cli");
      expect(diffEntry.codePackage).toBeUndefined();
      expect(diffEntry.executionTokens?.forDiffusion).toBeDefined();
      expect(diffEntry.executionTokens?.forRemotion).toBeUndefined();

      expect(compiled.persistedDiffusionShotsPath).toBeTruthy();
      expect(fs.existsSync(compiled.persistedDiffusionShotsPath)).toBe(true);
      const diffDisk = JSON.parse(fs.readFileSync(compiled.persistedDiffusionShotsPath, "utf8"));
      expect(diffDisk.track).toBe("cinematic_motion");
      expect(diffDisk.shots["shot-diff"].providerId).toBe("kling-cli");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("#4 respects context.timeoutMs in manimToolDriver.probe()", () => {
    const tmp = makeTempDir("vc-manim-timeout-");
    const slowScript = path.join(
      tmp,
      process.platform === "win32" ? "fake-manim.cmd" : "fake-manim.sh",
    );
    if (process.platform === "win32") {
      fs.writeFileSync(
        slowScript,
        "@echo off\r\nping -n 3 127.0.0.1 > nul\r\necho Manim Community v0.22.1\r\n",
      );
    } else {
      fs.writeFileSync(slowScript, "#!/bin/sh\nsleep 2\necho 'Manim Community v0.22.1'\n");
      fs.chmodSync(slowScript, 0o755);
    }

    const timedOut = manimToolDriver.probe({
      commandOverride: slowScript,
      ignoreDisabled: true,
      timeoutMs: 120,
    });
    expect(timedOut.available).toBe(false);
    expect(timedOut.status).not.toBe("disabled");
  });
});
