import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REFERENCE_PROTOCOL_VERSION } from "../../domains/video/src/shared/contracts/index.js";
import {
  buildDefaultPluginRegistry,
  getAllowedCustomShotImports,
  PluginRegistryError,
  patchPluginRegistry,
  probePluginRegistry,
  savePluginRegistry,
} from "../../domains/video/src/shared/pluginRegistry.js";
import {
  extractImageVisualTokens,
  generateReference,
  importReference,
  promoteReferenceToAsset,
} from "../../domains/video/src/shared/reference.js";
import { compareShotWithReference } from "../../domains/video/src/shared/visualCompare.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-plugins-ref-"));
  tempDirs.push(dir);
  return dir;
}

function makeTestImage(filename: string, color: string): void {
  execFileSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=1`, "-frames:v", "1", filename],
    { windowsHide: true, stdio: "ignore" },
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Pluggable Resource Registry & Optional Diffusion Reference Protocol", () => {
  it("requires non-empty release templates before reporting the Godot template slot ready", () => {
    const root = makeTempRoot();
    const version = path.join(root, "4.3.stable");
    fs.mkdirSync(version);
    const config = buildDefaultPluginRegistry(process.cwd());
    config.gameTools = config.gameTools.filter((tool) => tool.id === "godot-export-templates");
    config.gameTools[0] = { ...config.gameTools[0]!, enabled: true, command: root };
    const probe = () =>
      probePluginRegistry(process.cwd(), config).find(
        (item) => item.category === "gameTools" && item.id === "godot-export-templates",
      );
    expect(probe()).toMatchObject({ available: false, status: "optional_unconfigured" });
    fs.writeFileSync(path.join(version, "notes.txt"), "unrelated");
    fs.writeFileSync(path.join(version, "windows_release_x86_64.exe"), "");
    expect(probe()).toMatchObject({ available: false });
    fs.writeFileSync(path.join(version, "web_dlink_nothreads_release.zip"), "template");
    expect(probe()).toMatchObject({ available: true, status: "ready" });
    const androidVersion = path.join(root, "4.4.stable");
    fs.mkdirSync(androidVersion);
    fs.writeFileSync(path.join(androidVersion, "android_source.zip"), "template");
    expect(probe()?.detail).toContain("4.4.stable");
  });

  it("builds, probes, saves, and computes custom-shot import allowlists cleanly", () => {
    const root = makeTempRoot();
    const defaults = buildDefaultPluginRegistry(process.cwd());
    expect(defaults.schemaVersion).toBe(3);
    expect(defaults.mode).toBe("headless_pluggable");
    expect(defaults.workers.enabled).toBe(false);
    expect(defaults.imageProviders.every((p) => p.optional === true)).toBe(true);
    expect(defaults.imageProviders.some((p) => p.id === "muse-image" && p.isDefault === true)).toBe(
      true,
    );
    expect(
      defaults.imageProviders.some(
        (p) => p.id === "external-brain-image-gen" && p.enabled === true && p.isDefault === false,
      ),
    ).toBe(true);
    expect(defaults.imageProviders.find((p) => p.id === "comfyui-mcp")).toMatchObject({
      kind: "mcp_tool",
      transport: "stdio",
      mcpToolName: "generate_image",
    });
    expect(defaults.modelingTools.find((t) => t.id === "sculta-mcp")).toMatchObject({
      transport: "stdio",
    });
    expect(defaults.browserCapture.map((t) => t.id)).toEqual(["chromium"]);
    expect(defaults.mediaTools.some((t) => t.id === "ffmpeg" && t.required === true)).toBe(true);
    expect(defaults.mediaTools.some((t) => t.id === "ffprobe" && t.required === true)).toBe(true);
    expect(defaults.browserCapture.find((t) => t.id === "chromium")).toMatchObject({
      required: true,
    });
    expect(defaults.audioTools.some((t) => t.id === "edge-tts" && t.category === "tts")).toBe(true);
    // Truly unadapted L0 stubs remain excluded from default pools.
    const allToolEntries = [
      ...defaults.browserCapture,
      ...defaults.audioTools,
      ...defaults.mediaTools,
    ];
    for (const stubId of ["playwright-mcp", "yt-dlp", "python-audio"]) {
      expect(allToolEntries.map((t) => t.id)).not.toContain(stubId);
    }
    // Adapted optional Layer-2A drivers are explicitly present with enabled: false (Option B governed).
    for (const optInId of ["imagemagick", "sox", "asr-whisper"]) {
      expect(allToolEntries.some((t) => t.id === optInId && t.enabled === false)).toBe(true);
    }
    expect(defaults.gameTools.some((t) => t.id === "godot" && t.enabled === false)).toBe(true);

    const allowed = getAllowedCustomShotImports(defaults);
    expect(allowed).toContain("videocreator/primitives");
    expect(allowed).toContain("@remotion/transitions");
    expect(allowed).toContain("@remotion/captions");
    expect(allowed).toContain("@remotion/shapes");
    expect(allowed).toContain("lucide-react");
    expect(allowed).toContain("three");
    expect(allowed).toContain("@remotion/three");

    const saved = savePluginRegistry(process.cwd(), path.join(root, "plugins.json"), defaults);
    expect(saved.probes.length).toBeGreaterThan(5);
    const probes = probePluginRegistry(process.cwd(), saved.config);
    expect(probes.some((p) => p.category === "brains" && p.status === "ready")).toBe(true);

    const patched = patchPluginRegistry(process.cwd(), path.join(root, "plugins.json"), {
      userApprovedEnableToggle: true,
      approvalNote: "test",
      workers: {
        enabled: true,
        executors: {
          "claude-cli": {
            kind: "claude_cli",
            enabled: true,
            binary: "claude",
            extraArgs: [],
            tier: "fast",
            effort: "low",
            maxConcurrency: 4,
            capabilities: [],
            recommendedRoles: [],
            notes: "",
          },
          "codex-cli": {
            kind: "codex_cli",
            enabled: true,
            binary: "codex",
            extraArgs: [],
            tier: "balanced",
            effort: "medium",
            maxConcurrency: 3,
            capabilities: [],
            recommendedRoles: [],
            notes: "",
          },
        },
        slots: {
          director: {
            primary: "claude-cli",
            fallback: "codex-cli",
            timeoutSec: 180,
            maxRetries: 1,
            skills: ["product-promo"],
            mcps: [],
          },
          template_filler: {
            primary: "codex-cli",
            fallback: "claude-cli",
            timeoutSec: 180,
            maxRetries: 1,
            skills: ["marketing-batch"],
            mcps: [],
          },
          shot_coder: {
            primary: "codex-cli",
            fallback: "claude-cli",
            timeoutSec: 180,
            maxRetries: 1,
            skills: ["ui-demo"],
            mcps: [],
          },
          visual_reviewer: {
            primary: "claude-cli",
            fallback: "codex-cli",
            timeoutSec: 180,
            maxRetries: 1,
            skills: ["visual-qc-review"],
            mcps: [],
          },
        },
      },
    });
    expect(patched.config.workers.enabled).toBe(true);
    expect(Object.keys(patched.config.workers.executors).sort()).toEqual([
      "claude-cli",
      "codex-cli",
    ]);

    // Plaintext API secret in plugin registry must be rejected
    expect(() =>
      patchPluginRegistry(process.cwd(), path.join(root, "plugins.json"), {
        userApprovedEnableToggle: true,
        approvalNote: "test",
        modelingTools: [
          {
            id: "bad-secret-mcp",
            name: "Bad",
            category: "modeling_3d",
            enabled: true,
            required: false,
            transport: "stdio",
            command: "npx",
            args: [],
            env: { TOKEN: "sk-1234567890abcdefghijklmnop" },
            probeArgs: [],
            notes: "",
          },
        ],
      }),
    ).toThrow(PluginRegistryError);
  });

  it("extracts visual tokens, isolates reference hashes from contentHash, and runs a pluggable CLI diffusion agent via videocreator.reference.v1", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    const project = ws.createProject({
      id: "ref-proto-test",
      name: "Reference Protocol Test",
      templateId: "tpl-product-promo",
    });
    const hashBeforeRef = ws.computeLiveContentHash("ref-proto-test");

    // 1. Direct import from any external diffusion agent
    const refImg = path.join(root, "external-diffusion.png");
    makeTestImage(refImg, "0x0f172a");
    const tokens = extractImageVisualTokens(refImg);
    expect(tokens.width).toBe(320);
    expect(tokens.height).toBe(180);
    expect(tokens.polarity).toBe("dark");
    expect(tokens.dominantColors.length).toBeGreaterThanOrEqual(1);
    expect(tokens.compositionGrid3x3).toHaveLength(9);

    const imported = importReference(ws, "ref-proto-test", {
      shotId: "intro",
      sourcePath: refImg,
      role: "style_anchor",
      prompt: "Dark obsidian editorial styleframe",
    });
    expect(imported.providerId).toBe("external-brain-image-gen");
    // References must NOT invalidate deterministic code render contentHash!
    expect(ws.computeLiveContentHash("ref-proto-test")).toBe(hashBeforeRef);

    // 2. Pluggable CLI diffusion agent adhering to videocreator.reference.v1
    const mockAgentScript = path.join(root, "mock-diffusion-agent.mjs");
    const mockImageBytes = fs.readFileSync(refImg).toString("base64");
    fs.writeFileSync(
      mockAgentScript,
      `
      import fs from "node:fs";
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (req.protocol !== ${JSON.stringify(REFERENCE_PROTOCOL_VERSION)}) {
        process.stdout.write(JSON.stringify({ protocol: ${JSON.stringify(REFERENCE_PROTOCOL_VERSION)}, ok: false, error: "bad protocol" }));
        process.exit(0);
      }
      fs.writeFileSync(req.outputPath, Buffer.from(${JSON.stringify(mockImageBytes)}, "base64"));
      process.stdout.write(JSON.stringify({
        protocol: ${JSON.stringify(REFERENCE_PROTOCOL_VERSION)},
        ok: true,
        outputPath: req.outputPath,
        model: "mock-diffusion-v1",
        seed: 42
      }));
      `,
      "utf8",
    );

    const registry = buildDefaultPluginRegistry(process.cwd());
    registry.imageProviders = [
      {
        id: "mock-cli-agent",
        name: "Mock CLI Diffusion Agent",
        kind: "cli_agent",
        enabled: true,
        isDefault: false,
        optional: true,
        protocolVersion: REFERENCE_PROTOCOL_VERSION,
        mediaKinds: ["image"],
        command: process.execPath,
        args: [mockAgentScript],
        timeoutSec: 30,
        notes: "Test protocol agent",
      },
    ];

    const generated = await generateReference(ws, registry, "ref-proto-test", {
      shotId: "intro",
      providerId: "mock-cli-agent",
      prompt: "Studio lit minimalist tech hero",
      role: "backdrop_candidate",
    });
    expect(generated.providerId).toBe("mock-cli-agent");
    expect(generated.model).toBe("mock-diffusion-v1");
    expect(generated.seed).toBe(42);

    // 3. Side-by-side comparison using stubbed still renderer
    const codeStill = path.join(root, "code-still.png");
    makeTestImage(codeStill, "0x111827");
    const compared = await compareShotWithReference(
      ws,
      {
        async renderShotStill(_pid, shotId) {
          return {
            absolutePath: codeStill,
            artifact: {
              renderId: "still_mock",
              kind: "shot_still",
              shotId,
              frame: 30,
              relativePath: "renders/stills/mock.png",
              sha256: "a".repeat(64),
              bytes: fs.statSync(codeStill).size,
              durationMs: 10,
              cacheHit: false,
              inputHash: "b".repeat(64),
              width: 320,
              height: 180,
              fps: 30,
              createdAt: new Date().toISOString(),
            },
          };
        },
      },
      "ref-proto-test",
      { shotId: "intro", referenceId: generated.id, frame: 30 },
    );
    expect(fs.existsSync(compared.comparisonAbsolutePath)).toBe(true);
    expect(compared.comparison.metrics.colorHarmonyScore).toBeGreaterThanOrEqual(0);
    expect(compared.comparison.metrics.layoutSimilarity).toBeGreaterThanOrEqual(0);
    expect(["strong", "moderate", "divergent"]).toContain(
      compared.comparison.metrics.overallAlignmentHint,
    );

    // 4. Promoting reference to project asset DOES update tracked assets & contentHash
    const promoted = promoteReferenceToAsset(ws, "ref-proto-test", generated.id, {
      assetId: "backdrop-hero",
    });
    expect(promoted.asset.id).toBe("backdrop-hero");
    expect(promoted.reference.promotedAssetId).toBe("backdrop-hero");
    expect(ws.computeLiveContentHash("ref-proto-test")).not.toBe(hashBeforeRef);
    expect(project.id).toBe("ref-proto-test");
  });
});
