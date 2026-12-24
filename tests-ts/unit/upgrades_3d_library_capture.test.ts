import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordWebScene } from "../../domains/media/src/image/capture.js";
import { StoryboardSchema } from "../../domains/media/src/shared/contracts/index.js";
import { sha256String } from "../../domains/media/src/shared/hash.js";
import {
  getAllowedCustomShotImports,
  loadOrCreatePluginRegistry,
  probePluginRegistry,
} from "../../domains/media/src/shared/pluginRegistry.js";
import {
  findPreset,
  presetPath,
  searchPresets,
} from "../../domains/media/src/shared/presetCatalog.js";
import { applyShotPreset } from "../../domains/media/src/shared/productionPresets.js";
import {
  importLibraryAsset,
  listPresetCatalogs,
  searchResourceLibrary,
} from "../../domains/media/src/shared/resourceLibrary.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import {
  validateCustomShotSource,
  writeCustomShot,
} from "../../domains/media/src/video-code/customShotSandbox.js";
import { buildCodexExecArgs } from "../../domains/media/src/video-code/orchestration/executors/cliAdapters.js";
import type { RoleExecutionRequest } from "../../domains/media/src/video-code/orchestration/executors/types.js";
import { buildMuxAudioArgs } from "../../domains/media/src/video-code/renderer.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vc-upgrades-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("3D, VideoClip, Resource Library, HDRI, Audio & Isolation Upgrades", () => {
  it("validates video_clip and upgraded model_3d_showcase props in StoryboardSchema", () => {
    const parsed = StoryboardSchema.safeParse({
      schemaVersion: 1,
      title: "3D & Video Showcase",
      category: "product_promo",
      theme: "cobalt-tech",
      fps: 30,
      width: 1920,
      height: 1080,
      shots: [
        {
          kind: "template",
          id: "hero-3d",
          title: "Animated GLB with HDRI",
          componentId: "model_3d_showcase",
          durationInFrames: 90,
          transition: "fade",
          props: {
            title: "Precision 3D Rig",
            modelAssetId: "asset-glb",
            hdriAssetId: "asset-hdr",
            hdriIntensity: 1.25,
            cameraStartDeg: 25,
            cameraOrbitDeg: 140,
            animationClip: 0,
            animationSpeed: 1,
            enableShadows: true,
            showStageGrid: true,
            screenMeshName: "Display",
          },
        },
        {
          kind: "template",
          id: "clip-webgl",
          title: "Recorded WebGL Scene",
          componentId: "video_clip",
          durationInFrames: 90,
          transition: "fade",
          props: {
            kicker: "WEBGL RECORDING",
            title: "Live Procedural Scene",
            videoAssetId: "asset-mp4",
            frameStyle: "cinema",
            overlayPosition: "bottom_left",
            trimStartSec: 0.5,
            playbackRate: 1,
            muted: true,
          },
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("searches curated resource library, lists HDRI/Audio presets, and imports safely", () => {
    const repoRoot = process.cwd();
    const glbResults = searchResourceLibrary(repoRoot, { hasGlb: true, commercialSafeOnly: true });
    expect(glbResults.totalProjects).toBe(40);
    expect(glbResults.matchedCount).toBeGreaterThanOrEqual(2);
    expect(glbResults.items.every((item) => item.commercialSafe && item.glbFiles.length > 0)).toBe(
      true,
    );

    const presets = listPresetCatalogs(repoRoot);
    expect(presets.hdri.length).toBeGreaterThanOrEqual(6);
    expect(presets.audio.length).toBeGreaterThanOrEqual(30);

    const root = makeTempDir();
    const ws = new VideoWorkspace(root);
    ws.createProject({
      id: "lib-test",
      name: "Library Test",
      templateId: "tpl-3d-hardware-showcase",
    });

    const hdriRes = importLibraryAsset(ws, repoRoot, "lib-test", {
      source: "hdri",
      itemId: "studio-softbox",
    });
    expect(hdriRes.asset.kind).toBe("env_hdr");
    expect(hdriRes.commercialSafe).toBe(true);

    const audioRes = importLibraryAsset(ws, repoRoot, "lib-test", {
      source: "audio",
      itemId: "cinematic-boom",
    });
    expect(audioRes.asset.kind).toBe("audio");
    expect(audioRes.asset.durationSec).toBeGreaterThan(1);

    const glbRes = importLibraryAsset(ws, repoRoot, "lib-test", {
      source: "library",
      itemId: "40-orbital-core-showcase",
    });
    expect(glbRes.asset.kind).toBe("model_3d");
    expect(glbRes.commercialSafe).toBe(true);

    // Reject path traversal
    expect(() =>
      importLibraryAsset(ws, repoRoot, "lib-test", {
        source: "library",
        itemId: "40-orbital-core-showcase",
        relativeFile: "../../../../package.json",
      }),
    ).toThrow();
  });

  it("keeps same-named Top 40 previews separate and reuses the selected project's asset", () => {
    const ws = new VideoWorkspace(makeTempDir());
    ws.createProject({ id: "previews", name: "Preview collection" });
    const preview = (itemId: string) =>
      importLibraryAsset(ws, process.cwd(), "previews", { source: "library", itemId });
    const first = preview("02");
    const second = preview("03");
    expect(first.asset.id).not.toBe(second.asset.id);
    expect(preview("02").asset.id).toBe(first.asset.id);
    for (const item of [first, second]) {
      const imported = ws.resolveAssetAbsolutePath("previews", item.asset.id);
      expect(fs.readFileSync(imported).equals(fs.readFileSync(item.sourcePath))).toBe(true);
    }
    expect(preview("24").commercialSafe).toBe(false);
  });

  it("pages through presets, returning source only for a selected recipe and respecting dependency licenses", () => {
    const root = process.cwd();
    const page = searchPresets(root, { source: "shots", limit: 2, includeSource: true });
    expect(page.items[0]).not.toHaveProperty("code");
    expect(page.nextOffset).toBe(2);
    const next = searchPresets(root, { source: "shots", offset: page.nextOffset, limit: 1 });
    expect(next.items[0]).toEqual(searchPresets(root, { source: "shots", limit: 3 }).items[2]);
    const recipe = searchPresets(root, { source: "models", itemId: "gear", includeSource: true });
    expect(recipe.items[0]).toMatchObject({ code: expect.stringContaining("gear(teeth") });
    const workflow = searchPresets(root, {
      source: "workflows",
      query: "z_image_turbo_bf16.safetensors",
    });
    expect(workflow.items[0]).toMatchObject({
      id: "comfy-image-z-image-turbo",
      commercialSafe: false,
    });
    expect(searchPresets(root, { source: "workflows", commercialSafeOnly: true }).items).toEqual(
      [],
    );
    for (const itemId of ["17", "18", "19", "24", "37"]) {
      expect(searchResourceLibrary(root, { itemId }).items[0]).toMatchObject({
        license: "MIT",
        commercialSafe: false,
      });
      expect(searchResourceLibrary(root, { itemId, commercialSafeOnly: true }).matchedCount).toBe(
        0,
      );
    }
    expect(() => presetPath(root, "models", "../fonts/catalog.json")).toThrow();
  });

  it("embeds PBR textures and shares the ORM texture while retaining the replaceable screen", () => {
    const root = process.cwd();
    const ws = new VideoWorkspace(makeTempDir());
    ws.createProject({ id: "surface", name: "Surface" });
    const result = importLibraryAsset(ws, root, "surface", {
      source: "models",
      itemId: "phone",
      materialId: "brushed-metal",
      assetId: "device",
    });
    expect(result.asset.kind).toBe("model_3d");
    const glb = fs.readFileSync(ws.resolveAssetAbsolutePath("surface", "device"));
    const jsonEnd = 20 + glb.readUInt32LE(12);
    expect(glb.readUInt32LE(8)).toBe(glb.length);
    const doc = JSON.parse(glb.toString("utf8", 20, jsonEnd));
    expect(doc.nodes).toContainEqual(expect.objectContaining({ name: "Screen" }));
    const body = doc.materials.find((m: { name: string }) => m.name === "Body");
    expect(body.occlusionTexture).toEqual(body.pbrMetallicRoughness.metallicRoughnessTexture);
    const maps = findPreset(root, "materials", "brushed-metal").maps!;
    for (const [channel, texture] of Object.entries({
      baseColor: body.pbrMetallicRoughness.baseColorTexture,
      normal: body.normalTexture,
      orm: body.occlusionTexture,
    })) {
      const image = doc.images[doc.textures[texture.index].source];
      const view = doc.bufferViews[image.bufferView];
      const start = jsonEnd + 8 + view.byteOffset;
      const expected = fs.readFileSync(
        presetPath(root, "materials", maps[channel as keyof typeof maps]!),
      );
      expect(glb.subarray(start, start + view.byteLength).equals(expected)).toBe(true);
    }
  });

  it("keeps edits on retry, resets unrelated props on preset switches, and rolls back failed TSX", async () => {
    const root = process.cwd();
    const ws = new VideoWorkspace(makeTempDir());
    const id = "cards";
    ws.createProject({ id, name: "Cards" });
    const allowedImports = getAllowedCustomShotImports(loadOrCreatePluginRegistry(root).config);
    const input = { shotId: "card", presetId: "bento-grid", allowedImports };
    const added = await applyShotPreset(ws, root, id, {
      ...input,
      durationInFrames: 87,
      props: { title: "Custom" },
    });
    expect(added.ok, added.diagnostics.join("\n")).toBe(true);
    const retry = await applyShotPreset(ws, root, id, { ...input, props: { subtitle: "Updated" } });
    expect(retry.project?.storyboard.shots.at(-1)?.props).toMatchObject({
      title: "Custom",
      subtitle: "Updated",
    });
    const changed = await applyShotPreset(ws, root, id, { ...input, presetId: "terminal-focus" });
    const shot = changed.project!.storyboard.shots.at(-1)!;
    expect(shot.durationInFrames).toBe(87);
    expect(shot.props).toEqual(findPreset(root, "shots", "terminal-focus").defaultProps);
    if (shot.kind !== "custom") throw new Error("Expected a custom shot");
    const stale = await applyShotPreset(ws, root, id, {
      ...input,
      expectedRevision: added.project!.revision,
    });
    expect(stale.diagnostics.join("")).toMatch(/revision conflict/i);
    const failure = await writeCustomShot(
      ws,
      id,
      shot.id,
      "export const CustomShot = () => <div>{missingValue}</div>",
      {
        repoRoot: root,
        allowedImports,
        presetShot: { ...shot, title: "Invalid" },
      },
    );
    expect(failure.ok).toBe(false);
    expect(failure.diagnostics.join("")).toContain("missingValue");
    expect(ws.loadProject(id)).toEqual(changed.project);
    const file = path.join(ws.getProjectPaths(id).projectDir, shot.customFile);
    expect(sha256String(fs.readFileSync(file))).toBe(changed.sha256);
  });

  it("tracks project fonts and custom image pairs during unused asset collection", () => {
    const ws = new VideoWorkspace(makeTempDir());
    const project = ws.createProject({ id: "references", name: "References" });
    for (const id of ["display", "mono", "first", "second", "unused"]) {
      const font = id === "display" || id === "mono";
      ws.writeAssetBuffer(project.id, Buffer.from(id), {
        id,
        filename: `${id}.${font ? "ttf" : "png"}`,
        kind: font ? "font" : "image",
      });
    }
    ws.updateStoryboard(project.id, {
      ...project.storyboard,
      fontAssetId: "display",
      monoFontAssetId: "mono",
      shots: [
        {
          id: "switch",
          title: "Transition",
          durationInFrames: 30,
          transition: "cut",
          kind: "custom",
          customFile: "shots/switch.tsx",
          props: { fromAssetId: "first", toAssetId: "second", title: "unused" },
        },
      ],
    });
    expect(ws.listReferencedAssetIds(project.id)).toEqual(
      new Set(["display", "mono", "first", "second"]),
    );
  });

  it("rejects unbuilt Vite sources before launching a recorder", async () => {
    const repoRoot = makeTempDir();
    const ws = new VideoWorkspace(repoRoot);
    const folder = path.join(repoRoot, "domains/media/presets/library");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(folder, "catalog.json"),
      JSON.stringify({
        projects: [{ id: "demo", techStack: ["Vite 8"], entryPoint: "source/index.html" }],
      }),
    );
    await expect(recordWebScene(ws, "unused", { repoRoot, libraryItemId: "demo" })).rejects.toThrow(
      ".local/vite-scenes/demo/dist/index.html",
    );
  });

  it("exposes resolveAssetMediaUrls without 16 MiB cap for video/glb/hdr while keeping captions inline", () => {
    const root = makeTempDir();
    const ws = new VideoWorkspace(root);
    ws.createProject({ id: "media-url-test", name: "Media URL Test" });
    ws.writeAssetBuffer("media-url-test", Buffer.from([1, 2, 3, 4]), {
      id: "clip-1",
      filename: "clip.mp4",
      kind: "video",
    });
    ws.writeAssetBuffer("media-url-test", Buffer.from("#?RADIANCE\n"), {
      id: "hdr-1",
      filename: "studio.hdr",
      kind: "env_hdr",
    });
    ws.writeAssetBuffer(
      "media-url-test",
      Buffer.from(JSON.stringify([{ text: "hi", startMs: 0, endMs: 500 }])),
      {
        id: "cap-1",
        filename: "cap.json",
        kind: "captions",
      },
    );

    const urls = ws.resolveAssetMediaUrls(
      "media-url-test",
      (rel, sha) => `/media/p/${rel}?v=${sha.slice(0, 8)}`,
    );
    expect(urls["clip-1"]).toMatch(/^\/media\/p\/assets\/clip\.mp4\?v=/);
    expect(urls["hdr-1"]).toMatch(/^\/media\/p\/assets\/studio\.hdr\?v=/);
    expect(urls["cap-1"]).toMatch(/^data:application\/json;base64,/);
  });

  it("allows benign property names and TS type annotations in customShotSandbox while blocking real forbidden globals", () => {
    const allowedCode = `
      import React from "react";
      type Callback = Function;
      interface SceneConfig { process: number; fetch: string; }
      export const CustomShot: React.FC = () => {
        const cfg: SceneConfig = { process: 1, fetch: "ok" };
        const fn: Callback = () => cfg.process + cfg.fetch.length;
        return <div>{String(fn())}</div>;
      };
    `;
    expect(validateCustomShotSource(allowedCode)).toEqual([]);

    const blockedGlobalFetch = `
      import React from "react";
      export const CustomShot: React.FC = () => {
        void fetch("https://example.com");
        return <div />;
      };
    `;
    expect(validateCustomShotSource(blockedGlobalFetch).length).toBeGreaterThan(0);

    const blockedWindowFetch = `
      import React from "react";
      export const CustomShot: React.FC = () => {
        void window.fetch("https://example.com");
        return <div />;
      };
    `;
    expect(validateCustomShotSource(blockedWindowFetch).length).toBeGreaterThan(0);
  });

  it("isolates Codex workers with features.memories=false and enforces strict HTTP MCP diffusion probes", () => {
    const req = {
      role: "shot_coder",
      projectId: "demo",
      shotId: "s1",
      brief: "test",
      timeoutSec: 60,
      bundle: {
        workerId: "w1",
        role: "shot_coder",
        workerDir: makeTempDir(),
        agentsMdPath: "",
        skillPaths: [],
        mcpConfigPath: "",
        mcpArgs: ["tsx", "domains/media/src/mcp/cli.ts"],
        companionMcpIds: ["sculta-mcp"],
        companionMcps: [
          {
            id: "sculta-mcp",
            name: "Sculta",
            enabled: true,
            transport: "stdio",
            command: "sculta-mcp",
            args: [],
            env: {},
            purpose: "",
            recommendedFor: [],
          },
        ],
      },
    } as unknown as RoleExecutionRequest;

    const fakeCodexHome = makeTempDir();
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = fakeCodexHome;
    try {
      const args = buildCodexExecArgs(req, {
        enabled: true,
        kind: "codex_cli",
        binary: "codex",
        model: "example-provider/test-model",
        effort: "ultra",
        tier: "high",
        maxConcurrency: 6,
        capabilities: [],
        recommendedRoles: ["shot_coder"],
        notes: "",
        extraArgs: [],
      });
      const profileName = args[args.indexOf("-p") + 1]!;
      expect(profileName).toMatch(/^agentforge-worker-[a-f0-9]{10}$/);
      const profileToml = fs.readFileSync(
        path.join(fakeCodexHome, `${profileName}.config.toml`),
        "utf8",
      );
      expect(profileToml).toContain("memories = false");
      expect(profileToml).toContain("omit_skill_descriptions = true");
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }

    const reg = loadOrCreatePluginRegistry(process.cwd());
    const testConfig = structuredClone(reg.config);
    testConfig.imageProviders.push(
      {
        id: "http-mcp-diff",
        name: "HTTP MCP Diffusion",
        kind: "mcp_tool",
        enabled: true,
        isDefault: false,
        optional: true,
        protocolVersion: "videocreator.reference.v1",
        mediaKinds: ["image"],
        transport: "http",
        url: "https://example.local/mcp",
        mcpToolName: "generate",
        args: [],
        timeoutSec: 60,
        notes: "",
      },
      {
        id: "http-mcp-diff-invalid",
        name: "HTTP MCP Diffusion Missing URL",
        kind: "mcp_tool",
        enabled: true,
        isDefault: false,
        optional: true,
        protocolVersion: "videocreator.reference.v1",
        mediaKinds: ["image"],
        transport: "http",
        mcpToolName: "generate",
        args: [],
        timeoutSec: 60,
        notes: "",
      },
    );
    const probes = probePluginRegistry(process.cwd(), testConfig);
    const httpDiffProbe = probes.find(
      (p) => p.category === "imageProviders" && p.id === "http-mcp-diff",
    );
    expect(httpDiffProbe?.available).toBe(true);
    expect(httpDiffProbe?.status).toBe("ready");
    const invalidHttpProbe = probes.find(
      (p) => p.category === "imageProviders" && p.id === "http-mcp-diff-invalid",
    );
    expect(invalidHttpProbe?.available).toBe(false);
    expect(invalidHttpProbe?.status).toBe("optional_unconfigured");
  });

  it("measures audio once and applies the measurement and a catalog LUT on the encoding pass", () => {
    const input: Parameters<typeof buildMuxAudioArgs>[0] = {
      source: "in.mp4",
      destination: "out.mp4",
      clips: [{ kind: "narration", assetId: "a1", startFrame: 0, durationInFrames: 60, volume: 1 }],
      resolveAsset: () => "voice.wav",
      fps: 30,
      durationInFrames: 60,
      normalizeLoudness: true,
      lutPath: path.join(process.cwd(), "domains/media/presets/luts/film-print.cube"),
    };
    const measure = buildMuxAudioArgs({ ...input, loudnessPass: "measure" });
    expect(measure.join(" ")).toContain("print_format=json");
    expect(measure).not.toContain("-vf");
    expect(measure.slice(-3)).toEqual(["-f", "null", "-"]);
    const args = buildMuxAudioArgs({
      ...input,
      loudnessPass: { inputI: -22, inputTp: -6, inputLra: 3, threshold: -32, offset: 0.01 },
    });
    const filterIdx = args.indexOf("-filter_complex");
    expect(filterIdx).toBeGreaterThan(-1);
    expect(args[filterIdx + 1]).toContain("loudnorm=I=-14:TP=-1.5:LRA=11");
    expect(args[filterIdx + 1]).toContain(
      "measured_I=-22:measured_TP=-6:measured_LRA=3:measured_thresh=-32:offset=0.01:linear=true",
    );
    expect(args[filterIdx + 1]).not.toContain("alimiter");
    expect(args).toContain("lut3d=file=film-print.cube:interp=tetrahedral");
    expect(() => buildMuxAudioArgs({ ...input, lutPath: "film,scale=120.cube" })).toThrow(
      "Invalid LUT",
    );
  });

  it("lists curated library and preset catalogs directly in headless mode", () => {
    const libRes = searchResourceLibrary(process.cwd(), {
      hasGlb: true,
      commercialSafeOnly: true,
    });
    expect(libRes.totalProjects).toBe(40);
    expect(libRes.items.length).toBeGreaterThanOrEqual(2);

    const presetsRes = listPresetCatalogs(process.cwd());
    expect(presetsRes.hdri.length).toBeGreaterThanOrEqual(6);
    expect(presetsRes.audio.length).toBeGreaterThanOrEqual(30);
  });
});
