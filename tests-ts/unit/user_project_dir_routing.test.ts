import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import {
  ProjectRootRegistry,
  resolveDomainOutputRoot,
  resolveUserProjectDir,
} from "../../platform/core/projectRoots.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function connectInMemory(server: McpServer) {
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  await server.connect(sT);
  const client = new Client({ name: "proj-dir-test", version: "0.1.0" });
  await client.connect(cT);
  return client;
}

function parseText(result: unknown): Record<string, unknown> {
  const blocks = ((result as { content?: unknown }).content ?? []) as Array<{
    type: string;
    text?: string;
  }>;
  return JSON.parse(blocks[0]?.text ?? "{}") as Record<string, unknown>;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("User projectDir build & output directory routing", () => {
  it("rejects relative paths, paths inside the platform repo, and missing projectDir on repo dataRoot", () => {
    expect(() => resolveUserProjectDir("./relative-proj", { repoRoot })).toThrow(/absolute path/i);
    expect(() =>
      resolveUserProjectDir(path.join(repoRoot, "domains", "video"), { repoRoot }),
    ).toThrow(/outside the platform repository/i);
    expect(() =>
      resolveDomainOutputRoot({
        dataRoot: path.join(repoRoot, "domains", "video", ".local"),
        repoRoot,
        toolName: "media_project(create)",
      }),
    ).toThrow(/Missing required 'projectDir'/i);
  });

  it("persists external projectDir in VideoWorkspace and allows reusing an existing user folder", () => {
    const dataRoot = makeTmpDir("af-ws-meta-");
    const userProjectDir = makeTmpDir("af-user-video-");
    const ws = new VideoWorkspace(dataRoot, { repoRoot });
    const created = ws.createProject({
      id: "user-promo",
      name: "User Promo",
      category: "product_promo",
      projectDir: userProjectDir,
    });
    const canonicalUserDir = fs.realpathSync(userProjectDir);
    expect(created.projectDir).toBe(canonicalUserDir);
    expect(ws.getProjectPaths("user-promo").projectDir).toBe(canonicalUserDir);
    expect(fs.existsSync(path.join(canonicalUserDir, "state.json"))).toBe(true);
    expect(fs.existsSync(path.join(canonicalUserDir, "renders"))).toBe(true);
    expect(fs.existsSync(path.join(dataRoot, "projects", "user-promo"))).toBe(false);

    // A fresh VideoWorkspace pointing at the same dataRoot discovers the external project cleanly.
    const wsReloaded = new VideoWorkspace(dataRoot, { repoRoot });
    expect(wsReloaded.listProjects().map((p) => p.id)).toContain("user-promo");
    expect(wsReloaded.loadProject("user-promo").projectDir).toBe(canonicalUserDir);
    expect(new ProjectRootRegistry(dataRoot).get("user-promo")).toBe(canonicalUserDir);
  });

  it("routes Video, Modeling, and Game MCP outputs strictly to the user's projectDir and enforces repo-root guard", async () => {
    const metaMedia = makeTmpDir("af-meta-media-");
    const metaModeling = makeTmpDir("af-meta-modeling-");
    const metaGame = makeTmpDir("af-meta-game-");
    const userMediaDir = makeTmpDir("af-out-media-");
    const userModelDir = makeTmpDir("af-out-model-");
    const userGameDir = makeTmpDir("af-out-game-");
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

    const media = createMediaMcpServer({ repoRoot, dataRoot: metaMedia });
    const modeling = createModelingMcpServer({ repoRoot, dataRoot: metaModeling });
    const game = createGameMcpServer({
      repoRoot,
      dataRoot: metaGame,
      configPath: gameCfgPath,
    });

    const mediaClient = await connectInMemory(media.server);
    const modelClient = await connectInMemory(modeling.server);
    const gameClient = await connectInMemory(game.server);

    try {
      // Guard: repo-internal projectDir rejected across all 3 domains.
      const badMedia = await mediaClient.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "bad-media",
          projectDir: path.join(repoRoot, "tmp-forbidden"),
        },
      });
      expect(badMedia.isError).toBe(true);

      const badModel = await modelClient.callTool({
        name: "generate_glb",
        arguments: {
          projectDir: path.join(repoRoot, "tmp-forbidden"),
          name: "Box",
          size: [1, 1, 1],
        },
      });
      expect(badModel.isError).toBe(true);

      const badGame = await gameClient.callTool({
        name: "game_scaffold",
        arguments: {
          projectId: "bad-game",
          engineId: "godot4",
          projectDir: path.join(repoRoot, "tmp-forbidden"),
        },
      });
      expect(badGame.isError).toBe(true);

      // Media: project state + dirs created inside userMediaDir, NOT metaMedia/projects.
      const mediaCreated = await mediaClient.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "ext-media",
          projectDir: userMediaDir,
          title: "External Media",
        },
      });
      expect(mediaCreated.isError).not.toBe(true);
      expect(fs.existsSync(path.join(userMediaDir, "state.json"))).toBe(true);
      expect(fs.existsSync(path.join(metaMedia, "projects", "ext-media"))).toBe(false);

      // Modeling: GLB created inside userModelDir/outputs, NOT metaModeling/outputs.
      const glbRes = await modelClient.callTool({
        name: "generate_glb",
        arguments: {
          projectId: "ext-model",
          projectDir: userModelDir,
          name: "Cube",
          size: [1, 1, 1],
          outputFilename: "cube.glb",
        },
      });
      expect(glbRes.isError).not.toBe(true);
      const glbPath = String(parseText(glbRes).outputPath);
      expect(glbPath).toBe(path.join(fs.realpathSync(userModelDir), "outputs", "cube.glb"));
      expect(fs.existsSync(glbPath)).toBe(true);
      expect(fs.existsSync(path.join(metaModeling, "outputs"))).toBe(false);

      // Game: Godot workspace created inside userGameDir, and subsequent game_author reuses it without repeating projectDir.
      const scaffoldRes = await gameClient.callTool({
        name: "game_scaffold",
        arguments: {
          projectId: "ext-game",
          engineId: "godot4",
          projectDir: userGameDir,
          title: "External Game",
        },
      });
      expect(scaffoldRes.isError).not.toBe(true);
      expect(fs.existsSync(path.join(userGameDir, "project.godot"))).toBe(true);
      expect(fs.existsSync(path.join(metaGame, "workspaces"))).toBe(false);

      const authorRes = await gameClient.callTool({
        name: "game_author",
        arguments: {
          projectId: "ext-game",
          writeFiles: [{ relativePath: "scripts/hello.gd", content: "extends Node\n" }],
        },
      });
      expect(authorRes.isError).not.toBe(true);
      expect(fs.existsSync(path.join(userGameDir, "scripts", "hello.gd"))).toBe(true);
    } finally {
      await mediaClient.close();
      await modelClient.close();
      await gameClient.close();
      await media.server.close();
      await modeling.server.close();
      await game.server.close();
    }
  });
});
