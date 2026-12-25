import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { createGatewayMcpServer, type GatewayDomain } from "../../gateway/src/server.js";
import {
  loadDomainSliceRegistry,
  saveDomainSliceRegistry,
} from "../../platform/config/registryKernel.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { ResourceEnableApprovalError } from "../../platform/contracts/pluginRegistry.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function connectInMemory(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Milestone 2B: Three Independent Domain MCPs & ~800-tok 4-Tool Gateway", () => {
  it("Gateway exposes exactly 4 tools under 800 tokens, routes media/modeling/game/control, forwards PNGs & resources, and supports evict", async () => {
    const fakePngBase64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
    ]).toString("base64");
    let spawnCount = 0;

    const gw = createGatewayMcpServer({
      repoRoot,
      idleTtlMs: 80,
      spawnDomainChild: async (domain: GatewayDomain) => {
        spawnCount += 1;
        const childServer = new McpServer({ name: `mock-${domain}`, version: "0.1.0" });
        childServer.registerTool(
          "render_preview",
          {
            description: "Returns JSON + inline PNG image block",
            inputSchema: z.object({ label: z.string().optional() }),
          },
          async ({ label }) => ({
            content: [
              { type: "text", text: JSON.stringify({ domain, label: label ?? "ok" }) },
              { type: "image", data: fakePngBase64, mimeType: "image/png" },
            ],
          }),
        );
        childServer.registerResource(
          "status",
          `videocreator://${domain}-status`,
          { mimeType: "application/json" },
          (uri) => ({
            contents: [
              {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify({ domain, ok: true }),
              },
            ],
          }),
        );
        const childClient = await connectInMemory(childServer);
        return {
          client: childClient,
          async close() {
            await childClient.close().catch(() => {});
            await childServer.close().catch(() => {});
          },
        };
      },
    });

    const client = await connectInMemory(gw.server);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "domain_call",
        "domain_discover",
        "domain_resource",
        "domain_skill",
      ]);

      const schemaBytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
      const instructionsBytes = Buffer.byteLength(client.getInstructions() ?? "", "utf8");
      const approxTokens = Math.round((schemaBytes + instructionsBytes) / 4);
      expect(approxTokens).toBeLessThanOrEqual(800);

      // 1. Discover domains (image, video, modeling, game, control) without spawning children
      const listDomainsRes = await client.callTool({ name: "domain_discover", arguments: {} });
      const listJson = JSON.parse((listDomainsRes.content as Array<{ text: string }>)[0]!.text);
      expect(listJson.domains.map((d: { domain: string }) => d.domain)).toEqual([
        "image",
        "video",
        "modeling",
        "game",
        "control",
      ]);
      expect(spawnCount).toBe(0);

      // 2. Discover tools inside media alias -> canonicalizes to video, spawns once and caches warm child
      const mediaDisc = await client.callTool({
        name: "domain_discover",
        arguments: { domain: "media" },
      });
      const mediaDiscJson = JSON.parse((mediaDisc.content as Array<{ text: string }>)[0]!.text);
      expect(mediaDiscJson.toolCount).toBe(1);
      expect(spawnCount).toBe(1);

      // 2b. Discover tools inside canonical video -> reuses the exact same warm child without double-spawning!
      const videoDisc = await client.callTool({
        name: "domain_discover",
        arguments: { domain: "video" },
      });
      const videoDiscJson = JSON.parse((videoDisc.content as Array<{ text: string }>)[0]!.text);
      expect(videoDiscJson.toolCount).toBe(1);
      expect(spawnCount).toBe(1);

      // 3. Call tool -> reuses warm child AND forwards native inline ImageContent PNG verbatim!
      const callRes = await client.callTool({
        name: "domain_call",
        arguments: { domain: "media", tool: "render_preview", args: { label: "hero-still" } },
      });
      expect(spawnCount).toBe(1);
      const blocks = callRes.content as Array<{ type: string; data?: string; mimeType?: string }>;
      expect(blocks.some((b) => b.type === "image" && b.data === fakePngBase64)).toBe(true);

      // 3b. Read resources via domain_resource (including routed control plane!)
      const listRes = await client.callTool({
        name: "domain_resource",
        arguments: { domain: "control" },
      });
      const listResJson = JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text);
      expect(listResJson.count).toBe(1);
      expect(listResJson.resources[0].uri).toBe("videocreator://control-status");

      const readRes = await client.callTool({
        name: "domain_resource",
        arguments: { domain: "control", uri: "videocreator://control-status" },
      });
      const readResJson = JSON.parse((readRes.content as Array<{ text: string }>)[0]!.text);
      expect(JSON.parse(readResJson.contents[0].text)).toEqual({ domain: "control", ok: true });

      // 4. domain_skill works in-process for control & game without spawning new children
      const skillsRes = await client.callTool({
        name: "domain_skill",
        arguments: { domain: "control" },
      });
      const skillsJson = JSON.parse((skillsRes.content as Array<{ text: string }>)[0]!.text);
      expect(skillsJson.skills.some((s: { id: string }) => s.id === "videocreator-platform")).toBe(
        true,
      );
      expect(spawnCount).toBe(2);

      // 5. Explicit evict releases targeted child immediately
      const evictRes = await client.callTool({
        name: "domain_discover",
        arguments: { action: "evict", domain: "control" },
      });
      const evictJson = JSON.parse((evictRes.content as Array<{ text: string }>)[0]!.text);
      expect(evictJson.evicted).toEqual(["control"]);
      expect(gw.getActiveDomains()).toEqual(["video"]);

      // 6. Idle TTL evicts remaining warm child cleanly
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(gw.getActiveDomains()).toEqual([]);
    } finally {
      await client.close();
      await gw.server.close();
    }
  });

  it("projects Plan A single-source root registry slices per domain, hydrates PlatformConfigContext, and enforces Option B approval", () => {
    const tmp = makeTmpDir("af-plan-a-slice-");
    const rootCfgPath = path.join(tmp, "agentforge.plugins.json");
    fs.copyFileSync(path.join(repoRoot, "agentforge.plugins.json"), rootCfgPath);

    const modSlice = loadDomainSliceRegistry({ repoRoot: tmp, domain: "modeling" });
    expect(modSlice.sourceMode).toBe("root_single_source");
    expect(Object.keys(modSlice.config.pools)).toEqual(["modelingTools"]);
    expect(defaultPlatformConfigContext.isToolDisabled("blender-3d")).toBe(true);
    expect(defaultPlatformConfigContext.isToolDisabled("godot")).toBe(true);

    // Unapproved toggle through modeling slice must throw ResourceEnableApprovalError
    const nextMod = structuredClone(modSlice.config);
    const sculta = nextMod.pools.modelingTools!.find((t) => t.id === "sculta-mcp")!;
    sculta.enabled = true;
    expect(() =>
      saveDomainSliceRegistry({
        repoRoot: tmp,
        domain: "modeling",
        nextConfig: nextMod,
        auditDir: tmp,
      }),
    ).toThrow(ResourceEnableApprovalError);

    // Approved toggle writes to root agentforge.plugins.local.json, logs audit, and hydrates context
    const saved = saveDomainSliceRegistry({
      repoRoot: tmp,
      domain: "modeling",
      nextConfig: nextMod,
      userApprovedEnableToggle: true,
      approvalNote: "Unit test Plan A single-source approval",
      auditDir: tmp,
    });
    expect(saved.sourceMode).toBe("root_single_source");
    expect(saved.savedPath).toBe(path.join(tmp, "agentforge.plugins.local.json"));
    expect(defaultPlatformConfigContext.isToolDisabled("sculta-mcp")).toBe(false);
    expect(fs.existsSync(path.join(tmp, "registry-audit.jsonl"))).toBe(true);
  });

  it("runs end-to-end Modeling -> Handoff Bundle -> Game & Media across 3 independent domain MCP servers with low token overhead", async () => {
    const modelingData = makeTmpDir("af-mod-mcp-");
    const gameData = makeTmpDir("af-game-mcp-");
    const mediaData = makeTmpDir("af-media-mcp-");
    const gameCfgDir = makeTmpDir("af-game-cfg-");
    const gameCfgPath = path.join(gameCfgDir, "game.plugins.json");
    fs.writeFileSync(
      gameCfgPath,
      JSON.stringify({
        schemaVersion: 1,
        domain: "game",
        pools: {
          gameTools: [
            {
              id: "godot",
              name: "Godot 4.x",
              category: "game_engine",
              engineId: "godot4",
              enabled: true,
              required: false,
              command: "godot",
            },
          ],
        },
        assetPacks: [],
      }),
      "utf8",
    );

    const modelingSrv = createModelingMcpServer({ repoRoot, dataRoot: modelingData });
    const gameSrv = createGameMcpServer({
      repoRoot,
      dataRoot: gameData,
      configPath: gameCfgPath,
    });
    const mediaSrv = createMediaMcpServer({ repoRoot, dataRoot: mediaData });

    const modClient = await connectInMemory(modelingSrv.server);
    const gameClient = await connectInMemory(gameSrv.server);
    const mediaClient = await connectInMemory(mediaSrv.server);

    try {
      // Check lean tool counts & low token budgets on all 3 domain MCPs
      const [modTools, gameTools, mediaTools] = await Promise.all([
        modClient.listTools(),
        gameClient.listTools(),
        mediaClient.listTools(),
      ]);
      expect(modTools.tools.length).toBe(11);
      expect(gameTools.tools.length).toBe(10);
      expect(mediaTools.tools.length).toBe(15);

      const modTok = Math.round(Buffer.byteLength(JSON.stringify(modTools.tools), "utf8") / 4);
      const gameTok = Math.round(Buffer.byteLength(JSON.stringify(gameTools.tools), "utf8") / 4);
      const mediaTok = Math.round(Buffer.byteLength(JSON.stringify(mediaTools.tools), "utf8") / 4);
      expect(modTok).toBeLessThan(3500);
      expect(gameTok).toBeLessThan(3500);
      expect(mediaTok).toBeLessThan(6500);

      // 1. Modeling: apply PBR material to phone preset (Body!) & export handoff bundle
      const matRes = await modClient.callTool({
        name: "apply_material",
        arguments: { presetModelId: "phone", materialId: "brushed-metal" },
      });
      expect(matRes.isError).not.toBe(true);
      const matJson = JSON.parse((matRes.content as Array<{ text: string }>)[0]!.text);
      expect(matJson.inspection.valid).toBe(true);

      const exportRes = await modClient.callTool({
        name: "handoff_bundle",
        arguments: {
          action: "export",
          glbPath: matJson.outputPath,
          projectId: "mod-phone-01",
          title: "Brushed Metal Phone",
        },
      });
      const exportJson = JSON.parse((exportRes.content as Array<{ text: string }>)[0]!.text);
      expect(exportJson.manifest.schemaVersion).toBe("agentforge.handoff.v1");

      // 2. Game: scaffold + import Modeling handoff bundle + verify workspace_lint passes
      const scafRes = await gameClient.callTool({
        name: "godot_scaffold",
        arguments: { projectId: "game-phone-01", title: "Phone Showcase Game" },
      });
      expect(scafRes.isError).not.toBe(true);
      const impGameRes = await gameClient.callTool({
        name: "godot_import_asset",
        arguments: {
          projectId: "game-phone-01",
          handoffBundlePath: exportJson.bundleDir,
        },
      });
      expect(impGameRes.isError).not.toBe(true);
      const impGameJson = JSON.parse((impGameRes.content as Array<{ text: string }>)[0]!.text);
      expect(impGameJson.lint.verdict).toBe("passed");

      // 3. Media: create pure image project + import Modeling handoff bundle + evaluate prompt
      const mediaProjRes = await mediaClient.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "media-phone-01",
          projectKind: "image",
          title: "Phone Launch Poster",
        },
      });
      expect(mediaProjRes.isError).not.toBe(true);
      const impMediaRes = await mediaClient.callTool({
        name: "worker_and_handoff",
        arguments: {
          action: "import_handoff",
          projectId: "media-phone-01",
          bundlePath: exportJson.bundleDir,
        },
      });
      expect(impMediaRes.isError).not.toBe(true);
      const impMediaJson = JSON.parse((impMediaRes.content as Array<{ text: string }>)[0]!.text);
      expect(impMediaJson.registeredAssets).toHaveLength(1);
    } finally {
      await Promise.all([modClient.close(), gameClient.close(), mediaClient.close()]);
      await Promise.all([
        modelingSrv.server.close(),
        gameSrv.server.close(),
        mediaSrv.server.close(),
      ]);
    }
  });
});
