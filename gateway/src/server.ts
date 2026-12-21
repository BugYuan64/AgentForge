import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  checkMagpieAlignment,
  type MagpieReadOptions,
  type MagpieSyncTarget,
} from "../../platform/config/magpieSync.js";
import { buildMcpErrorResult } from "../../platform/mcp/errorEnvelope.js";
import { discoverDomainSkills, readDomainSkill } from "../../platform/skills/loader.js";

export const GatewayDomainSchema = z.enum(["media", "modeling", "game", "control"]);
export type GatewayDomain = z.infer<typeof GatewayDomainSchema>;

export interface GatewayDomainDescriptor {
  domain: GatewayDomain;
  title: string;
  description: string;
  cliCommand: string;
  mcpEntryRelativePath: string;
  skillDirs: string[];
}

export const GATEWAY_DOMAINS: Record<GatewayDomain, GatewayDomainDescriptor> = {
  media: {
    domain: "media",
    title: "Media Studio (Image + Video-Code + Video-Diffusion)",
    description:
      "Image generation/typesetting, Remotion code video, diffusion video, audio mastering, and QC.",
    cliCommand: "npm run vc:media --",
    mcpEntryRelativePath: "domains/media/src/mcp/cli.ts",
    skillDirs: ["domains/media/skills", "host/skills"],
  },
  modeling: {
    domain: "modeling",
    title: "3D Modeling Studio (Blender / Sculta / PBR)",
    description: "Watertight GLB modeling, PBR embedding, Blender Cycles stills, and Sculta MCP.",
    cliCommand: "npm run vc:modeling --",
    mcpEntryRelativePath: "domains/modeling/src/mcp/cli.ts",
    skillDirs: ["domains/modeling/skills"],
  },
  game: {
    domain: "game",
    title: "Game Studio (Godot 4.x / GDScript)",
    description:
      "Godot 4 project scaffolding, asset import, GDScript/scene patches, and verification.",
    cliCommand: "npm run vc:game --",
    mcpEntryRelativePath: "domains/game/src/mcp/cli.ts",
    skillDirs: ["domains/game/skills"],
  },
  control: {
    domain: "control",
    title: "Cross-Domain Control Plane (DAG / Projects / Plans / Preflight)",
    description:
      "Multi-domain DAG plans, creation projects, run control, CAS artifacts, patches, and preflight.",
    cliCommand: "npm run mcp:control",
    mcpEntryRelativePath: "adapters/controlCli.ts",
    skillDirs: ["host/skills"],
  },
};

export function defaultMagpieSyncTargets(repoRoot: string): MagpieSyncTarget[] {
  const root = path.resolve(repoRoot);
  return [
    {
      domain: "modeling",
      configPath: path.join(root, "domains", "modeling", "modeling.plugins.json"),
      pool: "modelingTools",
      resourceId: "sculta-mcp",
      magpieName: "sculta",
    },
    {
      domain: "media",
      configPath: path.join(root, "domains", "media", "media.plugins.json"),
      pool: "browserCapture",
      resourceId: "playwright-mcp",
      magpieName: "playwright_local",
    },
    {
      domain: "media",
      configPath: path.join(root, "domains", "media", "media.plugins.json"),
      pool: "imageProviders",
      resourceId: "comfyui-mcp",
      magpieName: "comfy",
    },
    {
      domain: "media",
      configPath: path.join(root, "domains", "media", "media.plugins.json"),
      pool: "videoProviders",
      resourceId: "comfyui-video-mcp",
      magpieName: "comfy",
    },
  ];
}

export interface DomainChildHandle {
  client: Client;
  close(): Promise<void>;
}

export interface GatewayServerOptions {
  repoRoot: string;
  dataRoot?: string;
  idleTtlMs?: number;
  callTimeoutMs?: number;
  spawnDomainChild?: (domain: GatewayDomain) => Promise<DomainChildHandle>;
  magpieTargets?: MagpieSyncTarget[];
  magpieReadOptions?: MagpieReadOptions;
}

interface ManagedChild {
  domain: GatewayDomain;
  handle: DomainChildHandle;
  startedAt: string;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  cachedTools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
}

export const GATEWAY_INSTRUCTIONS =
  "Thin AgentForge router (4 tools) for media, modeling, game, and control. Use domain_discover (list/inspect/evict/magpie_status), domain_call (forwards projectDir & inline PNGs), domain_resource (videocreator://* resources), and domain_skill (in-process SKILL.md). Always pass absolute projectDir on creation/output calls.";

export function createGatewayMcpServer(options: GatewayServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = options.dataRoot ? path.resolve(options.dataRoot) : undefined;
  const idleTtlMs = options.idleTtlMs ?? 10 * 60 * 1000;
  const callTimeoutMs = options.callTimeoutMs ?? 10 * 60 * 1000;
  const magpieTargets = options.magpieTargets ?? defaultMagpieSyncTargets(repoRoot);
  const children = new Map<GatewayDomain, ManagedChild>();
  const pendingSpawns = new Map<GatewayDomain, Promise<ManagedChild>>();

  const defaultSpawn = async (domain: GatewayDomain): Promise<DomainChildHandle> => {
    const desc = GATEWAY_DOMAINS[domain];
    const tsxCli = path.resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
    const entry = path.resolve(repoRoot, desc.mcpEntryRelativePath);
    const args = [tsxCli, entry, "--repo-root", repoRoot];
    if (dataRoot) args.push("--data-root", dataRoot);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args,
      cwd: repoRoot,
      stderr: "pipe",
    });
    transport.stderr?.on("data", () => {});
    const client = new Client({ name: `agentforge-gateway-${domain}`, version: "0.2.0" });
    await client.connect(transport, { timeout: 60_000 });
    return {
      client,
      async close() {
        await client.close().catch(() => {});
      },
    };
  };

  const evictChild = async (domain: GatewayDomain) => {
    const entry = children.get(domain);
    if (!entry) return false;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    children.delete(domain);
    await entry.handle.close().catch(() => {});
    return true;
  };

  const touchChild = (entry: ManagedChild) => {
    entry.lastUsedAt = Date.now();
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (idleTtlMs > 0) {
      entry.idleTimer = setTimeout(() => {
        void evictChild(entry.domain);
      }, idleTtlMs);
      entry.idleTimer.unref?.();
    }
  };

  const getOrSpawnChild = async (domain: GatewayDomain): Promise<ManagedChild> => {
    const existing = children.get(domain);
    if (existing) {
      touchChild(existing);
      return existing;
    }
    const inflight = pendingSpawns.get(domain);
    if (inflight) return inflight;

    const promise = (async () => {
      const handle = await (options.spawnDomainChild ?? defaultSpawn)(domain);
      const managed: ManagedChild = {
        domain,
        handle,
        startedAt: new Date().toISOString(),
        lastUsedAt: Date.now(),
      };
      handle.client.onclose = () => {
        if (children.get(domain) === managed) {
          if (managed.idleTimer) clearTimeout(managed.idleTimer);
          children.delete(domain);
        }
      };
      children.set(domain, managed);
      touchChild(managed);
      return managed;
    })();

    pendingSpawns.set(domain, promise);
    try {
      return await promise;
    } finally {
      pendingSpawns.delete(domain);
    }
  };

  const server = new McpServer(
    { name: "agentforge-gateway", version: "0.2.0" },
    { instructions: GATEWAY_INSTRUCTIONS },
  );

  // Tool 1: domain_discover
  server.registerTool(
    "domain_discover",
    {
      description:
        "List domains (media/modeling/game/control), inspect tools, evict warm child, or check Magpie alignment.",
      inputSchema: z.object({
        action: z.enum(["list", "inspect", "evict", "magpie_status"]).optional(),
        domain: GatewayDomainSchema.optional(),
        includeSchemas: z.boolean().optional(),
      }),
    },
    async ({ action, domain, includeSchemas }): Promise<CallToolResult> => {
      try {
        const effectiveAction = action ?? (domain ? "inspect" : "list");

        if (effectiveAction === "magpie_status") {
          const report = checkMagpieAlignment(magpieTargets, options.magpieReadOptions);
          return {
            content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
          };
        }

        if (effectiveAction === "evict") {
          const targets = domain ? [domain] : ([...children.keys()] as GatewayDomain[]);
          const evicted: GatewayDomain[] = [];
          for (const d of targets) {
            if (await evictChild(d)) evicted.push(d);
          }
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ evicted, activeDomains: [...children.keys()] }, null, 2),
              },
            ],
          };
        }

        if (effectiveAction === "list" || !domain) {
          const summary = (Object.values(GATEWAY_DOMAINS) as GatewayDomainDescriptor[]).map((d) => {
            const active = children.get(d.domain);
            return {
              domain: d.domain,
              title: d.title,
              description: d.description,
              cliCommand: d.cliCommand,
              status: active ? "warm" : "idle",
              ...(active ? { startedAt: active.startedAt } : {}),
            };
          });
          return {
            content: [{ type: "text", text: JSON.stringify({ domains: summary }, null, 2) }],
          };
        }

        const child = await getOrSpawnChild(domain);
        if (!child.cachedTools) {
          const listed = await child.handle.client.listTools(undefined, { timeout: 30_000 });
          child.cachedTools = listed.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          }));
        }
        touchChild(child);
        const tools = child.cachedTools.map((t) =>
          includeSchemas ? t : { name: t.name, description: t.description },
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { domain, status: "warm", toolCount: tools.length, tools },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return buildMcpErrorResult(error, "domain_discover");
      }
    },
  );

  // Tool 2: domain_call
  server.registerTool(
    "domain_call",
    {
      description:
        "Run a tool in media, modeling, game, or control (keeps caches warm, forwards inline PNGs and projectDir).",
      inputSchema: z.object({
        domain: GatewayDomainSchema,
        tool: z.string().min(1).max(120),
        projectDir: z.string().min(1).max(500).optional(),
        args: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    async ({ domain, tool, projectDir, args }): Promise<CallToolResult> => {
      try {
        const child = await getOrSpawnChild(domain);
        const forwardedArgs =
          projectDir && (args?.projectDir === undefined || args.projectDir === "")
            ? { ...(args ?? {}), projectDir }
            : (args ?? {});
        const result = await child.handle.client.callTool(
          { name: tool, arguments: forwardedArgs },
          undefined,
          { timeout: callTimeoutMs },
        );
        touchChild(child);
        return {
          content: Array.isArray(result.content)
            ? (result.content as CallToolResult["content"])
            : [{ type: "text", text: JSON.stringify(result) }],
          ...(result.isError ? { isError: true } : {}),
          ...(result.structuredContent !== undefined
            ? { structuredContent: result.structuredContent as Record<string, unknown> }
            : {}),
        };
      } catch (error) {
        return buildMcpErrorResult(error, `domain_call:${domain}:${tool}`);
      }
    },
  );

  // Tool 3: domain_resource
  server.registerTool(
    "domain_resource",
    {
      description:
        "List or read MCP resources (videocreator://*) from a routed server (media/control/modeling/game).",
      inputSchema: z.object({
        domain: GatewayDomainSchema,
        uri: z.string().min(1).max(240).optional(),
      }),
    },
    async ({ domain, uri }): Promise<CallToolResult> => {
      try {
        const child = await getOrSpawnChild(domain);
        touchChild(child);
        if (!uri) {
          const listed = await child.handle.client.listResources(undefined, { timeout: 30_000 });
          const resources = listed.resources.map((r) => ({
            uri: r.uri,
            name: r.name,
            ...(r.mimeType ? { mimeType: r.mimeType } : {}),
            ...(r.description ? { description: r.description } : {}),
          }));
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ domain, count: resources.length, resources }, null, 2),
              },
            ],
          };
        }
        const read = await child.handle.client.readResource({ uri }, { timeout: 30_000 });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ domain, uri, contents: read.contents }, null, 2),
            },
          ],
        };
      } catch (error) {
        return buildMcpErrorResult(error, `domain_resource:${domain}`);
      }
    },
  );

  // Tool 4: domain_skill
  server.registerTool(
    "domain_skill",
    {
      description:
        "List or read built-in SKILL.md / reference docs in-process without spawning a child server.",
      inputSchema: z.object({
        domain: GatewayDomainSchema,
        skillId: z.string().min(1).max(120).optional(),
        subPath: z.string().min(1).max(240).optional(),
      }),
    },
    async ({ domain, skillId, subPath }): Promise<CallToolResult> => {
      try {
        const roots = GATEWAY_DOMAINS[domain].skillDirs.map((rel) => path.join(repoRoot, rel));
        if (!skillId) {
          const skills = discoverDomainSkills(roots).map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            references: s.references,
          }));
          return {
            content: [{ type: "text", text: JSON.stringify({ domain, skills }, null, 2) }],
          };
        }
        const doc = readDomainSkill(roots, skillId, subPath);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  domain,
                  skillId: doc.skill.id,
                  file: doc.file,
                  references: doc.skill.references,
                  content: doc.content,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return buildMcpErrorResult(error, "domain_skill");
      }
    },
  );

  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await Promise.all([...children.keys()].map((d) => evictChild(d)));
    } finally {
      await originalClose();
    }
  };

  return {
    server,
    getActiveDomains: () => [...children.keys()],
    evictDomain: evictChild,
  };
}
