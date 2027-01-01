import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createControlMcpServer } from "../../adapters/controlMcp.js";
import {
  createGameHandlers,
  createGameMcpServer,
  createGameToolSpecs,
} from "../../domains/game/src/mcp/server.js";
import { createImageHandlers, createImageToolSpecs } from "../../domains/image/src/mcp/server.js";
import {
  createModelingHandlers,
  createModelingToolSpecs,
  MODELING_TOOL_HELP,
} from "../../domains/modeling/src/mcp/server.js";
import { createMediaHandlers, createMediaToolSpecs } from "../../domains/video/src/mcp/server.js";
import {
  buildGatewayChildEnv,
  createGatewayMcpServer,
  type GatewayDomain,
  GatewayDomainSchema,
} from "../../gateway/src/server.js";
import {
  DEFAULT_PLATFORM_DATA_ROOT_REL,
  resolvePlatformDataRoot,
} from "../../platform/config/dataRoot.js";
import { ResourceEnableApprovalError } from "../../platform/contracts/pluginRegistry.js";
import { describeZodToolSchema, runDomainCli } from "../../platform/mcp/domainCliRunner.js";
import { parseCliFlag } from "../../platform/mcp/stdioLifecycle.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function connectInMemory(server: McpServer) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "entrypoint-audit-test", version: "1.0.0" });
  await client.connect(ct);
  return client;
}

function makeCaptureStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer | string) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  });
  return {
    stream,
    read: () => Buffer.concat(chunks).toString("utf8"),
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Platform Entrypoints, Gateway Hardening, DataRoot Unification & 4-Domain CLI/MCP Parity", () => {
  it("resolves unified dataRoot consistently across gateway, control, worker, and all 4 domains", () => {
    const fakeRepo = makeTmpDir("af-dataroot-");
    const unifiedDefault = path.resolve(fakeRepo, DEFAULT_PLATFORM_DATA_ROOT_REL);

    // 1. Default without env vars: every entrypoint converges to <repoRoot>/.local/agentforge
    for (const domain of [
      "gateway",
      "control",
      "worker",
      "image",
      "video",
      "modeling",
      "game",
    ] as const) {
      expect(resolvePlatformDataRoot({ repoRoot: fakeRepo, domain, env: {} })).toBe(unifiedDefault);
    }

    expect(GatewayDomainSchema.safeParse("media").success).toBe(false);

    // 2. Global AGENTFORGE_DATA_ROOT is honored by ALL domains (previously ignored by 4 domains!)
    const sharedDir = path.join(fakeRepo, "custom-shared");
    for (const domain of ["image", "video", "modeling", "game", "control", "worker"] as const) {
      expect(
        resolvePlatformDataRoot({
          repoRoot: fakeRepo,
          domain,
          env: { AGENTFORGE_DATA_ROOT: sharedDir },
        }),
      ).toBe(path.resolve(sharedDir));
    }

    // 3. Domain-specific override > global AGENTFORGE_DATA_ROOT, and --data-root CLI > everything
    const vidDir = path.join(fakeRepo, "vid-only");
    const cliDir = path.join(fakeRepo, "cli-explicit");
    expect(
      resolvePlatformDataRoot({
        repoRoot: fakeRepo,
        domain: "video",
        env: { AGENTFORGE_DATA_ROOT: sharedDir, AGENTFORGE_VIDEO_DATA_ROOT: vidDir },
      }),
    ).toBe(path.resolve(vidDir));
    expect(
      resolvePlatformDataRoot({
        repoRoot: fakeRepo,
        domain: "video",
        cliDataRoot: cliDir,
        env: { AGENTFORGE_DATA_ROOT: sharedDir, AGENTFORGE_VIDEO_DATA_ROOT: vidDir },
      }),
    ).toBe(path.resolve(cliDir));
  });

  it("forwards host session env in Gateway, protects in-flight calls from idle TTL eviction, and exposes accurate descriptions", async () => {
    // 1. buildGatewayChildEnv preserves host session vars (proxies, browser paths, CODEX_HOME, AGENTFORGE_*)
    const env = buildGatewayChildEnv({
      PATH: "/usr/bin",
      HTTP_PROXY: "http://127.0.0.1:7890",
      VIDEOCREATOR_BROWSER_PATH: "/opt/chrome/chrome",
      CODEX_HOME: "/home/user/.codex",
      AGENTFORGE_DATA_ROOT: "/data/af",
      BASH_FUNC_bad: "() { echo hacked; }",
    });
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.VIDEOCREATOR_BROWSER_PATH).toBe("/opt/chrome/chrome");
    expect(env.CODEX_HOME).toBe("/home/user/.codex");
    expect(env.AGENTFORGE_DATA_ROOT).toBe("/data/af");
    expect(env.BASH_FUNC_bad).toBeUndefined();

    // 2. Active long-running domain_call must NOT be evicted mid-flight when idleTtlMs < call duration
    let closedCount = 0;
    const gw = createGatewayMcpServer({
      repoRoot: REPO_ROOT,
      idleTtlMs: 40,
      spawnDomainChild: async (domain: GatewayDomain) => {
        const childServer = new McpServer({ name: `slow-${domain}`, version: "0.1.0" });
        childServer.registerTool(
          "slow_render",
          { description: "Simulates long render", inputSchema: z.object({ ms: z.number() }) },
          async ({ ms }) => {
            await new Promise((resolve) => setTimeout(resolve, ms));
            return { content: [{ type: "text", text: JSON.stringify({ finished: true, ms }) }] };
          },
        );
        const childClient = await connectInMemory(childServer);
        return {
          client: childClient,
          async close() {
            closedCount += 1;
            await childClient.close().catch(() => {});
            await childServer.close().catch(() => {});
          },
        };
      },
    });

    const client = await connectInMemory(gw.server);
    try {
      const { tools } = await client.listTools();
      const callDesc = tools.find((t) => t.name === "domain_call")?.description ?? "";
      const resDesc = tools.find((t) => t.name === "domain_resource")?.description ?? "";
      expect(callDesc).toContain("image");
      expect(callDesc).toContain("video");
      expect(resDesc).toContain("image");
      expect(resDesc).toContain("video");

      const listDomainsRes = await client.callTool({ name: "domain_discover", arguments: {} });
      const listJson = JSON.parse((listDomainsRes.content as Array<{ text: string }>)[0]!.text);
      const ctrlEntry = listJson.domains.find((d: { domain: string }) => d.domain === "control");
      expect(ctrlEntry?.cliCommand).toBe("npm run vc:control --");

      // Call lasts 120ms while idleTtlMs is 40ms -> must finish with zero premature eviction!
      const slowRes = await client.callTool({
        name: "domain_call",
        arguments: { domain: "video", tool: "slow_render", args: { ms: 120 } },
      });
      expect(slowRes.isError).not.toBe(true);
      expect(closedCount).toBe(0);
      expect(JSON.parse((slowRes.content as Array<{ text: string }>)[0]!.text)).toEqual({
        finished: true,
        ms: 120,
      });

      // After finishing and going idle > 40ms, child is cleanly evicted
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(gw.getActiveDomains()).toEqual([]);
      expect(closedCount).toBe(1);
    } finally {
      await client.close();
      await gw.server.close();
    }
  });

  it("parses CLI flags accurately, derives truthful Zod help, enforces prototype safety & unified error envelopes", async () => {
    // 1. parseCliFlag handles --flag value, --flag=value, --file -, and never swallows adjacent flags
    expect(parseCliFlag(["--data-root", "/tmp/a", "--json", "{}"], "--data-root")).toBe("/tmp/a");
    expect(parseCliFlag(["--data-root=/tmp/b"], "--data-root")).toBe("/tmp/b");
    expect(parseCliFlag(["--file", "-"], "--file")).toBe("-");
    expect(parseCliFlag(["--data-root", "--config", "c.json"], "--data-root")).toBeUndefined();

    // 2. MODELING_TOOL_HELP derived from live Zod schemas fixes previously drifted parameter names
    expect(MODELING_TOOL_HELP.modeling_ideation?.keyParameters).toContain("selectedProposalId");
    expect(MODELING_TOOL_HELP.modeling_ideation?.keyParameters).not.toContain("optionId");
    expect(MODELING_TOOL_HELP.modeling_catalog?.keyParameters).toContain("source");
    expect(MODELING_TOOL_HELP.modeling_catalog?.keyParameters).not.toContain("category");
    expect(MODELING_TOOL_HELP.modeling_env?.keyParameters).toContain("config");
    expect(MODELING_TOOL_HELP.modeling_env?.keyParameters).not.toContain("patch");

    // 3. runDomainCli rejects prototype keys ("toString"/"constructor"), applies Zod defaults,
    //    and preserves structured Option B approval envelopes on stderr
    const out1 = makeCaptureStream();
    const err1 = makeCaptureStream();
    const protoCode = await runDomainCli({
      domain: "test",
      cliName: "vc-test",
      argv: ["constructor"],
      tools: [
        {
          name: "ping",
          description: "Ping tool",
          inputSchema: z.object({ action: z.enum(["a", "b"]).default("a") }),
          handler: async (args) => ({ data: args }),
        },
      ],
      stdout: out1.stream,
      stderr: err1.stream,
    });
    expect(protoCode).toBe(1);
    expect(JSON.parse(err1.read()).error).toContain("Unknown test command");

    const out2 = makeCaptureStream();
    const err2 = makeCaptureStream();
    const approvalCode = await runDomainCli({
      domain: "modeling",
      cliName: "vc-modeling",
      argv: ["toggle", "--json={}"],
      tools: [
        {
          name: "toggle",
          description: "Toggle resource",
          inputSchema: z.object({ action: z.enum(["configure"]).default("configure") }),
          handler: async () => {
            throw new ResourceEnableApprovalError([
              {
                category: "modelingTools",
                id: "sculta-mcp",
                action: "toggled",
                previousEnabled: false,
                requestedEnabled: true,
              },
            ]);
          },
        },
      ],
      stdout: out2.stream,
      stderr: err2.stream,
    });
    expect(approvalCode).toBe(1);
    const errPayload = JSON.parse(err2.read()) as {
      code: string;
      pendingApproval?: Array<{ id: string }>;
    };
    expect(errPayload.code).toBe("RESOURCE_ENABLE_APPROVAL_REQUIRED");
    expect(errPayload.pendingApproval?.[0]?.id).toBe("sculta-mcp");
  });

  it("closes Modeling & Game host/skills parity, Modeling handoff_bundle default, Game submit_review, and Video includeEnvelope", async () => {
    const tmp = makeTmpDir("af-domain-parity-");
    const dataRoot = path.join(tmp, "data");

    // 1. Modeling & Game direct handlers now include host/skills (matching Gateway domain_skill)
    const modCtx = createModelingHandlers({ repoRoot: REPO_ROOT, dataRoot });
    const gameCtx = createGameHandlers({ repoRoot: REPO_ROOT, dataRoot });
    try {
      const modSkill = await modCtx.handlers.modeling_catalog!({
        action: "read_skill",
        skillId: "role-brain-core",
      });
      expect(String((modSkill.data as { content?: string }).content)).toContain("Brain");

      const gameSkill = await gameCtx.handlers.game_skills!({
        action: "read",
        skillId: "role-brain-core",
      });
      expect(String((gameSkill.data as { content?: string }).content)).toContain("Brain");

      // 2. Modeling & Game handoff_bundle both default to "export" via schema and CLI (runDomainCli)
      const modToolSpecs = createModelingToolSpecs(modCtx);
      const handoffSpec = modToolSpecs.find((t) => t.name === "handoff_bundle")!;
      expect(describeZodToolSchema(handoffSpec).parameters.action?.default).toBe("export");
      const gameHandoffSpec = createGameToolSpecs(gameCtx).find(
        (t) => t.name === "handoff_bundle",
      )!;
      expect(describeZodToolSchema(gameHandoffSpec).parameters.action?.default).toBe("export");
      const outErr = makeCaptureStream();
      const outStd = makeCaptureStream();
      const code = await runDomainCli({
        domain: "modeling",
        cliName: "vc-modeling",
        argv: ["handoff_bundle", "--json", "{}"],
        tools: modToolSpecs,
        stdout: outStd.stream,
        stderr: outErr.stream,
      });
      // Omitting action defaults to "export" (attempts GLB inspection rather than import manifest read)
      expect(code).toBe(1);
      expect(outErr.read()).not.toContain("handoff.manifest.json");
    } finally {
      modCtx.close();
      gameCtx.close();
    }

    // 3. Game godot_verify(check="submit_review") validates gameScorecard & auto-downgrades <6 axis
    const gameProjDir = path.join(tmp, "game-proj");
    const gameCfgPath = path.join(tmp, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(gameCfgPath), { recursive: true });
    fs.writeFileSync(
      gameCfgPath,
      JSON.stringify({
        schemaVersion: 5,
        resources: [
          {
            id: "godot",
            name: "Godot 4.x",
            adapterId: "godot_engine_binary",
            enabled: true,
            tags: ["category:game_tool", "capability:godot4", "domain:game", "transport:binary"],
            binding: { kind: "binary", command: "godot" },
            config: { category: "game_engine", engineId: "godot4" },
          },
        ],
      }),
      "utf8",
    );
    const gameSrv = createGameMcpServer({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "game-data"),
      configPath: gameCfgPath,
    });
    const gameClient = await connectInMemory(gameSrv.server);
    try {
      const scaf = await gameClient.callTool({
        name: "game_scaffold",
        arguments: {
          projectId: "game-rev-01",
          engineId: "godot4",
          title: "Review Gate Test",
          projectDir: gameProjDir,
        },
      });
      expect(scaf.isError).not.toBe(true);

      const revRes = await gameClient.callTool({
        name: "game_verify",
        arguments: {
          projectId: "game-rev-01",
          projectDir: gameProjDir,
          check: "submit_review",
          verdict: "approve",
          summary: "Readable HUD, spike collider off by 8px.",
          selfReviewReason: "Brain inspected live captures directly",
          gameScorecard: {
            figureGroundReadability: 8,
            hudSafeZones: 9,
            hitboxAlignment: 5,
            stateClarity: 8,
            visualCohesion: 8,
          },
        },
      });
      expect(revRes.isError).not.toBe(true);
      const revJson = JSON.parse((revRes.content as Array<{ text: string }>)[0]!.text) as {
        recorded: boolean;
        downgradedForScoreFloor: boolean;
        review: { verdict: string; blockingCount: number };
      };
      expect(revJson.recorded).toBe(true);
      expect(revJson.downgradedForScoreFloor).toBe(true);
      expect(revJson.review.verdict).toBe("revise");
      expect(revJson.review.blockingCount).toBeGreaterThanOrEqual(1);
    } finally {
      await gameClient.close();
      await gameSrv.server.close();
    }

    // 4. Video MCP schemas retain includeEnvelope across all 5 newly aligned tools
    const vidCtx = createMediaHandlers({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "vid-data"),
    });
    try {
      const vidSpecs = createMediaToolSpecs(vidCtx);
      for (const toolName of [
        "media_project",
        "shot_code",
        "asset_manage",
        "reference_manage",
        "web_capture",
      ]) {
        const spec = vidSpecs.find((t) => t.name === toolName)!;
        const parsed = spec.inputSchema.parse({
          projectId: "p1",
          includeEnvelope: true,
        }) as Record<string, unknown>;
        expect(parsed.includeEnvelope, `${toolName} should keep includeEnvelope`).toBe(true);
      }
    } finally {
      vidCtx.close();
    }

    // 5. Image, Game, and Control tool specs support live Zod --help (including check enum on godot_verify)
    const imgCtx = createImageHandlers({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "img-data"),
    });
    const g2Ctx = createGameHandlers({ repoRoot: REPO_ROOT, dataRoot: path.join(tmp, "g2") });
    const ctrlSrv = createControlMcpServer({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "ctrl-data"),
    });
    try {
      expect(createImageToolSpecs(imgCtx)).toHaveLength(8);
      const gameSpecs = createGameToolSpecs(g2Ctx);
      expect(gameSpecs).toHaveLength(11);
      const gameVerifyHelp = describeZodToolSchema(
        gameSpecs.find((t) => t.name === "game_verify")!,
      );
      expect(gameVerifyHelp.actionField).toBe("check");
      expect(gameVerifyHelp.actions).toContain("submit_review");
      expect(gameVerifyHelp.actions).toContain("playtest_verify");
      expect(ctrlSrv.toolSpecs).toHaveLength(8);
    } finally {
      imgCtx.close();
      g2Ctx.close();
      await ctrlSrv.server.close();
    }
  });

  it("wires vc:control, unified vc router, root .mcp.json, and permanently retires legacy video-code/cli.ts", () => {
    // 1. Legacy 826-line bypass CLI is physically removed
    expect(fs.existsSync(path.join(REPO_ROOT, "domains/video/src/video-code/cli.ts"))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, "adapters/devCli.ts"))).toBe(true);

    // 2. Root .mcp.json mounts agentforge-gateway via node + tsx cli.mjs
    const rootMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".mcp.json"), "utf8")) as {
      mcpServers: { "agentforge-gateway": { command: string; args: string[] } };
    };
    expect(rootMcp.mcpServers["agentforge-gateway"].command).toBe("node");
    expect(rootMcp.mcpServers["agentforge-gateway"].args).toContain("gateway/src/cli.ts");

    // 3. Live subprocess check: unified `vc` routes `control get_server_info` and `video media_env --help`
    const tsxCli = path.join(REPO_ROOT, "node_modules/tsx/dist/cli.mjs");
    const ctrlHelp = spawnSync(
      process.execPath,
      [tsxCli, path.join(REPO_ROOT, "gateway/src/vcCli.ts"), "control", "get_server_info"],
      { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true, timeout: 25_000 },
    );
    expect(ctrlHelp.status).toBe(0);
    const ctrlJson = JSON.parse(ctrlHelp.stdout) as { ok: boolean; domain: string; tool: string };
    expect(ctrlJson.ok).toBe(true);
    expect(ctrlJson.domain).toBe("control");
    expect(ctrlJson.tool).toBe("get_server_info");

    const vidHelp = spawnSync(
      process.execPath,
      [tsxCli, path.join(REPO_ROOT, "gateway/src/vcCli.ts"), "video", "media_env", "--help"],
      { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true, timeout: 25_000 },
    );
    expect(vidHelp.status).toBe(0);
    const vidHelpJson = JSON.parse(vidHelp.stdout) as { tool: string; actions?: string[] };
    expect(vidHelpJson.tool).toBe("media_env");
    expect(vidHelpJson.actions).toEqual(
      expect.arrayContaining([
        "info",
        "registry",
        "preflight",
        "configure",
        "list_models",
        "switch_model",
      ]),
    );
  });
});
