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
import { createMediaMcpServer } from "../../domains/media/src/mcp/server.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { createGatewayMcpServer, type GatewayDomain } from "../../gateway/src/server.js";
import {
  checkMagpieAlignment,
  syncMagpieTargetsToLocalConfigs,
} from "../../platform/config/magpieSync.js";
import { loadDomainPluginConfig } from "../../platform/config/registryCore.js";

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
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Milestone 2B: Three Independent Domain MCPs & ~800-tok 4-Tool Gateway", () => {
  it("Gateway exposes exactly 4 tools under 800 tokens, routes media/modeling/game/control, forwards PNGs & resources, and supports evict + Magpie alignment", async () => {
    const fakePngBase64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
    ]).toString("base64");
    let spawnCount = 0;

    const gw = createGatewayMcpServer({
      repoRoot,
      idleTtlMs: 80,
      magpieReadOptions: {
        execShow: (name) => ({
          ok: true,
          magpieAvailable: true,
          stdout: JSON.stringify({
            name,
            transport: "stdio",
            command: "npx",
            args: ["-y", `${name}-mcp`],
            agents: [],
          }),
        }),
      },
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

      // 1. Discover domains (media, modeling, game, control) without spawning children
      const listDomainsRes = await client.callTool({ name: "domain_discover", arguments: {} });
      const listJson = JSON.parse((listDomainsRes.content as Array<{ text: string }>)[0]!.text);
      expect(listJson.domains.map((d: { domain: string }) => d.domain)).toEqual([
        "media",
        "modeling",
        "game",
        "control",
      ]);
      expect(spawnCount).toBe(0);

      // 1b. Magpie alignment check runs in-process without spawning children
      const magpieRes = await client.callTool({
        name: "domain_discover",
        arguments: { action: "magpie_status" },
      });
      const magpieJson = JSON.parse((magpieRes.content as Array<{ text: string }>)[0]!.text);
      expect(magpieJson.magpieAvailable).toBe(true);
      expect(magpieJson.totalCount).toBe(4);
      expect(spawnCount).toBe(0);

      // 2. Discover tools inside media -> spawns once and caches warm child
      const mediaDisc = await client.callTool({
        name: "domain_discover",
        arguments: { domain: "media" },
      });
      const mediaDiscJson = JSON.parse((mediaDisc.content as Array<{ text: string }>)[0]!.text);
      expect(mediaDiscJson.toolCount).toBe(1);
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
      expect(gw.getActiveDomains()).toEqual(["media"]);

      // 6. Idle TTL evicts remaining warm child cleanly
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(gw.getActiveDomains()).toEqual([]);
    } finally {
      await client.close();
      await gw.server.close();
    }
  });

  it("syncs Magpie MCP endpoints into domain *.plugins.local.json while enforcing Option B enabled lock", () => {
    const tmp = makeTmpDir("af-magpie-sync-");
    const cfgPath = path.join(tmp, "modeling.plugins.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          domain: "modeling",
          pools: {
            modelingTools: [
              {
                id: "sculta-mcp",
                name: "Sculta",
                enabled: false,
                transport: "stdio",
                command: "npx",
                args: ["-y", "sculta-mcp"],
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    const targets = [
      {
        domain: "modeling",
        configPath: cfgPath,
        pool: "modelingTools",
        resourceId: "sculta-mcp",
        magpieName: "sculta",
      },
    ];
    const mockMagpie = {
      execShow: () => ({
        ok: true,
        magpieAvailable: true,
        stdout: JSON.stringify({
          name: "sculta",
          transport: "stdio",
          command: "D:\\Node.js\\node.exe",
          args: ["D:\\Node.js\\sculta-mcp.mjs"],
          agents: [],
        }),
      }),
    };

    expect(checkMagpieAlignment(targets, mockMagpie).items[0]?.status).toBe("command_mismatch");

    // Sync without approval updates command/args but preserves enabled=false
    syncMagpieTargetsToLocalConfigs(targets, { ...mockMagpie });
    const afterSync = loadDomainPluginConfig(cfgPath);
    expect(afterSync.hasLocalOverride).toBe(true);
    expect(afterSync.config.pools.modelingTools?.[0]).toMatchObject({
      id: "sculta-mcp",
      enabled: false,
      command: "D:\\Node.js\\node.exe",
      args: ["D:\\Node.js\\sculta-mcp.mjs"],
    });
    expect(checkMagpieAlignment(targets, mockMagpie).items[0]?.status).toBe("aligned_disabled");

    // Sync with explicit approval enables resource and logs audit entry
    syncMagpieTargetsToLocalConfigs(targets, {
      ...mockMagpie,
      approveEnableIds: ["sculta-mcp"],
      reason: "Unit test approval",
      auditDir: tmp,
    });
    expect(loadDomainPluginConfig(cfgPath).config.pools.modelingTools?.[0]?.enabled).toBe(true);
    expect(checkMagpieAlignment(targets, mockMagpie).items[0]?.status).toBe("aligned");
    expect(fs.existsSync(path.join(tmp, "registry-audit.jsonl"))).toBe(true);
  });

  it("runs end-to-end Modeling -> Handoff Bundle -> Game & Media across 3 independent domain MCP servers with low token overhead", async () => {
    const modelingData = makeTmpDir("af-mod-mcp-");
    const gameData = makeTmpDir("af-game-mcp-");
    const mediaData = makeTmpDir("af-media-mcp-");

    const modelingSrv = createModelingMcpServer({ repoRoot, dataRoot: modelingData });
    const gameSrv = createGameMcpServer({ repoRoot, dataRoot: gameData });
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
      expect(modTools.tools.length).toBe(10);
      expect(gameTools.tools.length).toBe(9);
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
