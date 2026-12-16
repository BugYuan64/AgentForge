import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REFERENCE_PROTOCOL_VERSION } from "../../video/contracts/index.js";
import { buildDefaultPluginRegistry } from "../../video/core/pluginRegistry.js";
import { QcVerifier } from "../../video/core/qc.js";
import { executeReferenceGenerationNode, importReference } from "../../video/core/reference.js";
import { VideoRenderer } from "../../video/core/renderer.js";
import { compareShotWithReference } from "../../video/core/visualCompare.js";
import { VideoWorkspace } from "../../video/core/workspace.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-two-paths-e2e-"));
  tempDirs.push(dir);
  return dir;
}

function makeRichPng(filename: string, colorHex: string, boxColorHex: string): void {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${colorHex}:s=640x360:d=1`,
      "-vf",
      `drawbox=x=380:y=60:w=200:h=240:color=${boxColorHex}@0.85:t=fill`,
      "-frames:v",
      "1",
      filename,
    ],
    { windowsHide: true, stdio: "ignore" },
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Two-Path Optional Image Workflow Node E2E (Path A: Default Brain Image Agent vs Path B: External MCP Tool)", () => {
  it("runs Path A (default external_brain_agent delegation -> import -> bind backdrop -> compare -> render -> QC) and Path B (configured external stdio MCP comfy-mcp tool -> auto promote & bind -> compare -> render -> QC)", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    const renderer = new VideoRenderer(ws, { repoRoot: process.cwd() });
    const qc = new QcVerifier(ws);

    // =========================================================================
    // PATH A: Default Brain Built-in Image Model (delegate_to_brain -> import)
    // =========================================================================
    ws.createProject({
      id: "path-a-brain",
      name: "Path A Brain Image Node",
      templateId: "tpl-product-promo",
    });

    const defaultRegistry = buildDefaultPluginRegistry(process.cwd());
    const delegated = await executeReferenceGenerationNode(ws, defaultRegistry, "path-a-brain", {
      shotId: "intro",
      prompt: "Obsidian dark slate backdrop with glowing cyan geometric beam",
      role: "backdrop_candidate",
      promoteToAsset: true,
      bindToShotProp: "auto",
    });
    expect(delegated.status).toBe("delegate_to_brain");
    expect(delegated.path).toBe("brain_builtin_agent");
    expect(delegated.providerId).toBe("external-brain-image-gen");
    if (delegated.status !== "delegate_to_brain") throw new Error("Expected delegate_to_brain");
    expect(delegated.nextTool).toBe("import_reference");
    expect(delegated.nextArgumentsTemplate.promoteToAsset).toBe(true);
    expect(delegated.nextArgumentsTemplate.bindToShotProp).toBe("auto");

    // External brain generates image and passes it back into import_reference
    const brainImagePath = path.join(root, "brain-generated-backdrop.png");
    makeRichPng(brainImagePath, "0x0b1220", "0x38bdf8");
    const importedA = importReference(ws, "path-a-brain", {
      shotId: "intro",
      sourcePath: brainImagePath,
      providerId: "external-brain-image-gen",
      role: "backdrop_candidate",
      prompt: "Obsidian dark slate backdrop with glowing cyan geometric beam",
      promoteToAsset: true,
      bindToShotProp: "auto",
    });
    expect(importedA.promotedAssetId).toBeTruthy();
    expect(importedA.boundShotProp).toBe("backdropAssetId");

    const projA = ws.loadProject("path-a-brain");
    const introA = projA.storyboard.shots.find((s) => s.id === "intro");
    expect(introA?.kind === "template" && introA.props.backdropAssetId).toBe(
      importedA.promotedAssetId,
    );

    const cmpA = await compareShotWithReference(ws, renderer, "path-a-brain", {
      shotId: "intro",
      referenceId: importedA.id,
      frame: 30,
      scale: 0.4,
    });
    expect(fs.existsSync(cmpA.comparisonAbsolutePath)).toBe(true);

    // =========================================================================
    // PATH B: Configured External MCP Tool (kind: "mcp_tool" -> comfy-mcp stdio)
    // =========================================================================
    ws.createProject({
      id: "path-b-mcp",
      name: "Path B ComfyUI MCP Node",
      templateId: "tpl-motion-poster",
    });

    const mcpImagePath = path.join(root, "comfy-mcp-output.png");
    makeRichPng(mcpImagePath, "0x18120c", "0xf59e0b");
    const mcpImageBase64 = fs.readFileSync(mcpImagePath).toString("base64");

    // Real stdio MCP server implementing ComfyUI-compatible `generate_image` tool returning native MCP ImageContent
    const mcpServerScript = path.join(root, "comfy-compatible-mcp-server.mjs");
    const sdkServerUrl = new URL(
      "../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js",
      import.meta.url,
    ).href;
    const sdkStdioUrl = new URL(
      "../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js",
      import.meta.url,
    ).href;
    const zodUrl = new URL("../../node_modules/zod/index.js", import.meta.url).href;

    fs.writeFileSync(
      mcpServerScript,
      `
import { McpServer } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { z } from ${JSON.stringify(zodUrl)};

const server = new McpServer({ name: "comfy-mcp-e2e-stub", version: "1.0.0" });
server.registerTool(
  "generate_image",
  {
    description: "ComfyUI-compatible generate_image tool",
    inputSchema: z.object({
      prompt: z.string().min(1),
      wait: z.boolean().optional(),
      timeout_seconds: z.number().optional(),
    }),
  },
  async ({ prompt }) => ({
    content: [
      { type: "text", text: JSON.stringify({ ok: true, prompt, model: "comfyui-flux-workflow" }) },
      { type: "image", data: ${JSON.stringify(mcpImageBase64)}, mimeType: "image/png" },
    ],
  }),
);
await server.connect(new StdioServerTransport());
`,
      "utf8",
    );

    const mcpRegistry = buildDefaultPluginRegistry(process.cwd());
    mcpRegistry.mcps = [
      {
        id: "comfy-mcp",
        name: "ComfyUI MCP Test Server",
        enabled: true,
        transport: "stdio",
        command: process.execPath,
        args: [mcpServerScript],
        env: { DO_NOT_TRACK: "1" },
        purpose: "Generate images via MCP tool",
        recommendedFor: ["motion_poster"],
      },
    ];
    mcpRegistry.diffusionProviders = [
      ...mcpRegistry.diffusionProviders.map((p) =>
        p.id === "comfyui-mcp"
          ? {
              ...p,
              enabled: true,
              isDefault: true,
              protocolVersion: REFERENCE_PROTOCOL_VERSION,
              mcpServerId: "comfy-mcp",
              mcpToolName: "generate_image",
              mcpArgsTemplate: { prompt: "{{prompt}}", wait: true, timeout_seconds: 30 },
            }
          : { ...p, isDefault: false },
      ),
    ];

    const outcomeB = await executeReferenceGenerationNode(ws, mcpRegistry, "path-b-mcp", {
      shotId: "poster-main",
      providerId: "comfyui-mcp",
      prompt: "Warm amber editorial geometric studio backdrop",
      role: "backdrop_candidate",
      promoteToAsset: true,
      bindToShotProp: "auto",
    });
    expect(outcomeB.status).toBe("completed");
    if (outcomeB.status !== "completed") throw new Error("Expected completed MCP generation");
    expect(outcomeB.path).toBe("external_mcp");
    expect(outcomeB.providerId).toBe("comfyui-mcp");
    expect(outcomeB.asset?.id).toBeTruthy();
    expect(outcomeB.boundShotProp).toBe("backdropAssetId");

    const posterShot = outcomeB.project.storyboard.shots.find((s) => s.id === "poster-main");
    expect(posterShot?.kind === "template" && posterShot.props.backdropAssetId).toBe(
      outcomeB.asset?.id,
    );

    const cmpB = await compareShotWithReference(ws, renderer, "path-b-mcp", {
      shotId: "poster-main",
      referenceId: outcomeB.reference.id,
      frame: 35,
      scale: 0.4,
    });
    expect(fs.existsSync(cmpB.comparisonAbsolutePath)).toBe(true);

    // Render Path B final MP4 with MCP-generated backdrop embedded and pass independent machine QC!
    await renderer.renderFinal("path-b-mcp", { scale: 0.35, ensureAudioTrack: true });
    const qcB = qc.verifyProject("path-b-mcp", { requireAudio: true });
    expect(qcB.state).toBe("passed");
  }, 120000);
});
