import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  loadRootPluginRegistry,
  ResourceDisabledError,
  resolvePlatformDataRoot,
} from "../../platform/config/index.js";
import { hasActiveJobLeases } from "../../platform/core/activeJobs.js";
import { isProcessAlive } from "../../platform/executors/processUtils.js";
import { buildMcpErrorResult } from "../../platform/mcp/errorEnvelope.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  readDomainSkill,
} from "../../platform/skills/loader.js";
import { matchDomainStyleSkills } from "../../platform/skills/resolver.js";

export const GatewayDomainSchema = z.enum([
  "image",
  "video",
  "media",
  "modeling",
  "game",
  "control",
]);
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
  image: {
    domain: "image",
    title: "Image Studio (Diffusion / HTML Typesetting / Non-Destructive Edit)",
    description:
      "Standalone image generation, Safe-Zone HTML typesetting, contact sheets, cutouts, and cross-domain handoff.",
    cliCommand: "npm run vc:image --",
    mcpEntryRelativePath: "domains/image/src/mcp/cli.ts",
    skillDirs: ["domains/image/skills/domain", "domains/image/skills/styles", "host/skills"],
  },
  video: {
    domain: "video",
    title: "Video Studio (Video-Code + Video-Diffusion + Audio Mastering)",
    description:
      "Remotion code video, diffusion video, audio mastering, reference replication, and QC.",
    cliCommand: "npm run vc:video --",
    mcpEntryRelativePath: "domains/video/src/mcp/cli.ts",
    skillDirs: ["domains/video/skills/domain", "domains/video/skills/styles", "host/skills"],
  },
  media: {
    domain: "media",
    title: "Video / Media Studio (Compatibility Alias for video)",
    description:
      "Compatibility alias for Video Studio (Remotion code video, diffusion video, audio mastering, and QC).",
    cliCommand: "npm run vc:video --",
    mcpEntryRelativePath: "domains/video/src/mcp/cli.ts",
    skillDirs: ["domains/video/skills/domain", "domains/video/skills/styles", "host/skills"],
  },
  modeling: {
    domain: "modeling",
    title: "3D Modeling Studio (Blender / Sculta / PBR)",
    description: "Watertight GLB modeling, PBR embedding, Blender Cycles stills, and Sculta MCP.",
    cliCommand: "npm run vc:modeling --",
    mcpEntryRelativePath: "domains/modeling/src/mcp/cli.ts",
    skillDirs: ["domains/modeling/skills/domain", "domains/modeling/skills/styles", "host/skills"],
  },
  game: {
    domain: "game",
    title: "Game Studio (Godot 4.x / GDScript)",
    description:
      "Godot 4 project scaffolding, asset import, GDScript/scene patches, and verification.",
    cliCommand: "npm run vc:game --",
    mcpEntryRelativePath: "domains/game/src/mcp/cli.ts",
    skillDirs: ["domains/game/skills/domain", "domains/game/skills/styles", "host/skills"],
  },
  control: {
    domain: "control",
    title: "Cross-Domain Control Plane (DAG / Projects / Plans / Preflight)",
    description:
      "Multi-domain DAG plans, creation projects, run control, CAS artifacts, patches, and preflight.",
    cliCommand: "npm run vc:control --",
    mcpEntryRelativePath: "adapters/controlCli.ts",
    skillDirs: ["host/skills"],
  },
};

const CANONICAL_LISTED_DOMAINS: readonly GatewayDomain[] = [
  "image",
  "video",
  "modeling",
  "game",
  "control",
];

function canonicalizeGatewayDomain(domain: GatewayDomain): GatewayDomain {
  return domain === "media" ? "video" : domain;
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
}

interface ManagedChild {
  domain: GatewayDomain;
  handle: DomainChildHandle;
  startedAt: string;
  lastUsedAt: number;
  inFlightCount: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  cachedTools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
}

/**
 * Forward current process environment variables to routed child MCP servers
 * instead of relying on MCP SDK's 12-variable Windows default whitelist, which
 * otherwise strips proxies, browser paths, CODEX_HOME, and AGENTFORGE_* overrides.
 */
export function buildGatewayChildEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value === "string" && !value.startsWith("()")) {
      env[key] = value;
    }
  }
  return env;
}

function hasActivePersistedJobs(
  repoRoot: string,
  domain: GatewayDomain,
  explicitDataRoot?: string,
): boolean {
  const childDataRoot = resolvePlatformDataRoot({
    repoRoot,
    domain,
    cliDataRoot: explicitDataRoot,
  });
  try {
    if (hasActiveJobLeases(childDataRoot, domain)) return true;
    if (
      (domain === "control" || domain === "video" || domain === "media") &&
      hasActiveJobLeases(childDataRoot)
    ) {
      return true;
    }
  } catch {
    // Continue checking legacy job records if the shared lease store is unreadable.
  }
  for (const directory of ["worker-jobs", "render-jobs"]) {
    const jobsDir = path.join(childDataRoot, directory);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(jobsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      try {
        const job = JSON.parse(fs.readFileSync(path.join(jobsDir, file.name), "utf8")) as {
          status?: unknown;
          pid?: unknown;
        } | null;
        if (job?.status !== "queued" && job?.status !== "running") continue;
        const { pid } = job;
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || isProcessAlive(pid)) {
          return true;
        }
      } catch {
        // Ignore unreadable or corrupt job records.
      }
    }
  }
  return false;
}

export const GATEWAY_INSTRUCTIONS =
  "Thin AgentForge router (4 tools) for image, video (alias media), modeling, game, control. Load role-brain-core + domain orchestration via domain_skill. Dispatch enabled platform roles by default. Use domain_discover (list/inspect/evict; pass tool for schema), domain_call (args or argsJson, forwards PNGs & projectDir), domain_resource, domain_skill. Always pass absolute projectDir on output calls.";

export function createGatewayMcpServer(options: GatewayServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = options.dataRoot ? path.resolve(options.dataRoot) : undefined;
  const idleTtlMs = options.idleTtlMs ?? 10 * 60 * 1000;
  const callTimeoutMs = options.callTimeoutMs ?? 15 * 60 * 1000;
  const children = new Map<GatewayDomain, ManagedChild>();
  const pendingSpawns = new Map<GatewayDomain, Promise<ManagedChild>>();

  const defaultSpawn = async (domain: GatewayDomain): Promise<DomainChildHandle> => {
    const desc = GATEWAY_DOMAINS[domain];
    const tsxCli = path.resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
    const entry = path.resolve(repoRoot, desc.mcpEntryRelativePath);
    const childDataRoot = resolvePlatformDataRoot({
      repoRoot,
      domain,
      cliDataRoot: dataRoot,
    });
    const args = [
      ...(fs.existsSync(tsxCli) ? [tsxCli] : ["--import", "tsx"]),
      entry,
      "--repo-root",
      repoRoot,
      "--data-root",
      childDataRoot,
    ];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args,
      cwd: repoRoot,
      env: buildGatewayChildEnv(),
      stderr: "pipe",
    });
    const recentStderr: string[] = [];
    let stderrRemainder = "";
    const forwardStderr = !process.env.VITEST || process.env.AGENTFORGE_GATEWAY_STDERR === "1";
    const flushLine = (line: string) => {
      const trimmed = line.trimEnd();
      if (!trimmed) return;
      recentStderr.push(trimmed);
      if (recentStderr.length > 20) recentStderr.shift();
      if (forwardStderr) {
        process.stderr.write(`[agentforge:${domain}] ${trimmed}\n`);
      }
    };
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      stderrRemainder += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = stderrRemainder.split(/\r?\n/);
      stderrRemainder = lines.pop() ?? "";
      for (const line of lines) flushLine(line);
    });
    transport.stderr?.on("end", () => {
      if (stderrRemainder) {
        flushLine(stderrRemainder);
        stderrRemainder = "";
      }
    });
    const client = new Client({ name: `agentforge-gateway-${domain}`, version: "0.2.0" });
    try {
      await client.connect(transport, { timeout: 60_000 });
    } catch (error) {
      await client.close().catch(() => {});
      const stderrSummary =
        recentStderr.length > 0 ? ` Child stderr:\n${recentStderr.slice(-8).join("\n")}` : "";
      throw new Error(
        `Failed to connect child MCP '${domain}': ${error instanceof Error ? error.message : String(error)}.${stderrSummary}`,
      );
    }
    return {
      client,
      async close() {
        await client.close().catch(() => {});
      },
    };
  };

  const evictChild = async (rawDomain: GatewayDomain, force = false) => {
    const domain = canonicalizeGatewayDomain(rawDomain);
    const entry = children.get(domain);
    if (!entry) return false;
    if (!force && (entry.inFlightCount > 0 || hasActivePersistedJobs(repoRoot, domain, dataRoot))) {
      return false;
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    children.delete(domain);
    await entry.handle.close().catch(() => {});
    return true;
  };

  const armIdleTimer = (entry: ManagedChild) => {
    entry.lastUsedAt = Date.now();
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (idleTtlMs > 0 && entry.inFlightCount === 0) {
      entry.idleTimer = setTimeout(() => {
        if (entry.inFlightCount === 0 && children.get(entry.domain) === entry) {
          void evictChild(entry.domain, false).then((evicted) => {
            if (!evicted && children.get(entry.domain) === entry) armIdleTimer(entry);
          });
        }
      }, idleTtlMs);
      entry.idleTimer.unref?.();
    }
  };

  const getOrSpawnChild = async (rawDomain: GatewayDomain): Promise<ManagedChild> => {
    const domain = canonicalizeGatewayDomain(rawDomain);
    const existing = children.get(domain);
    if (existing) {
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
        inFlightCount: 0,
      };
      handle.client.onclose = () => {
        if (children.get(domain) === managed) {
          if (managed.idleTimer) clearTimeout(managed.idleTimer);
          children.delete(domain);
        }
      };
      children.set(domain, managed);
      armIdleTimer(managed);
      return managed;
    })();

    pendingSpawns.set(domain, promise);
    try {
      return await promise;
    } finally {
      pendingSpawns.delete(domain);
    }
  };

  const withChildInFlight = async <T>(
    rawDomain: GatewayDomain,
    run: (child: ManagedChild) => Promise<T>,
  ): Promise<T> => {
    const child = await getOrSpawnChild(rawDomain);
    child.inFlightCount += 1;
    if (child.idleTimer) {
      clearTimeout(child.idleTimer);
      child.idleTimer = undefined;
    }
    try {
      return await run(child);
    } finally {
      child.inFlightCount = Math.max(0, child.inFlightCount - 1);
      if (children.get(child.domain) === child && child.inFlightCount === 0) {
        armIdleTimer(child);
      }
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
        "List domains, inspect tools (pass tool for full schema), or evict a warm child MCP.",
      inputSchema: z.object({
        action: z.enum(["list", "inspect", "evict"]).optional(),
        domain: GatewayDomainSchema.optional(),
        tool: z.string().min(1).max(120).optional(),
        includeSchemas: z.boolean().optional(),
      }),
    },
    async ({ action, domain, tool, includeSchemas }): Promise<CallToolResult> => {
      try {
        const effectiveAction = action ?? (domain ? "inspect" : "list");

        if (effectiveAction === "evict") {
          const targets = domain ? [domain] : ([...children.keys()] as GatewayDomain[]);
          const evicted: GatewayDomain[] = [];
          for (const d of targets) {
            if (await evictChild(d, true)) evicted.push(d);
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
          const summary = CANONICAL_LISTED_DOMAINS.map((key) => {
            const d = GATEWAY_DOMAINS[key];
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

        const requestedTool = tool?.trim();
        const wantSchemas = includeSchemas === true || Boolean(requestedTool);
        const tools = await withChildInFlight(domain, async (child) => {
          if (!child.cachedTools) {
            const listed = await child.handle.client.listTools(undefined, { timeout: 30_000 });
            child.cachedTools = listed.tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            }));
          }
          const filtered = requestedTool
            ? child.cachedTools.filter((t) => t.name === requestedTool)
            : child.cachedTools;
          if (requestedTool && filtered.length === 0) {
            throw new Error(
              `Tool '${requestedTool}' not found in domain '${domain}'. Available: ${child.cachedTools.map((t) => t.name).join(", ")}`,
            );
          }
          return filtered.map((t) =>
            wantSchemas ? t : { name: t.name, description: t.description },
          );
        });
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
        "Run a tool on image, video, modeling, game, or control (keeps caches warm, forwards PNGs/projectDir; use argsJson if nested arrays get stripped).",
      inputSchema: z.object({
        domain: GatewayDomainSchema,
        tool: z.string().min(1).max(120),
        projectDir: z.string().min(1).max(500).optional(),
        args: z.record(z.string(), z.unknown()).optional(),
        argsJson: z.string().max(200_000).optional(),
      }),
    },
    async ({ domain, tool, projectDir, args, argsJson }): Promise<CallToolResult> => {
      try {
        let parsedJsonArgs: Record<string, unknown> = {};
        if (typeof argsJson === "string" && argsJson.trim()) {
          let decoded: unknown;
          try {
            decoded = JSON.parse(argsJson);
          } catch (parseErr) {
            throw new Error(
              `Invalid argsJson payload: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
            );
          }
          if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
            throw new Error("argsJson must decode to a JSON object.");
          }
          parsedJsonArgs = decoded as Record<string, unknown>;
        }
        const mergedArgs: Record<string, unknown> = { ...(args ?? {}), ...parsedJsonArgs };
        for (const key of ["tasks", "allocationSet", "items", "shots"]) {
          const val = mergedArgs[key];
          if (Array.isArray(val) && val.some((el) => el === null)) {
            throw new Error(
              `Argument '${key}' contains null entries (common when an MCP host drops nested objects inside arrays). Retry passing the full JSON object via 'argsJson' instead of 'args'.`,
            );
          }
        }
        const forwardedArgs =
          projectDir && (mergedArgs.projectDir === undefined || mergedArgs.projectDir === "")
            ? { ...mergedArgs, projectDir }
            : mergedArgs;
        const result = await withChildInFlight(domain, (child) =>
          child.handle.client.callTool({ name: tool, arguments: forwardedArgs }, undefined, {
            timeout: callTimeoutMs,
          }),
        );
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
        "List/read videocreator://* resources (incl. videocreator://resource-cards) on image, video, modeling, game, or control.",
      inputSchema: z.object({
        domain: GatewayDomainSchema,
        uri: z.string().min(1).max(240).optional(),
      }),
    },
    async ({ domain, uri }): Promise<CallToolResult> => {
      try {
        return await withChildInFlight(domain, async (child) => {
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
        });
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
        "List, match on-demand styles by brief, or read built-in SKILL.md / reference docs in-process without spawning a child server.",
      inputSchema: z.object({
        domain: GatewayDomainSchema,
        skillId: z.string().min(1).max(120).optional(),
        subPath: z.string().min(1).max(240).optional(),
        tier: z.enum(["role", "domain", "style", "platform"]).optional(),
        matchBrief: z.string().min(1).max(2000).optional(),
      }),
    },
    async ({ domain, skillId, subPath, tier, matchBrief }): Promise<CallToolResult> => {
      try {
        const disabledSkills = new Set<string>();
        const rootPluginsPath = path.join(repoRoot, "agentforge.plugins.json");
        if (fs.existsSync(rootPluginsPath)) {
          try {
            const loaded = loadRootPluginRegistry(repoRoot, {
              configPath: rootPluginsPath,
              hydrateContext: false,
            });
            for (const skill of loaded.config.skills) {
              if (skill.enabled === false) disabledSkills.add(skill.id);
            }
          } catch {
            // Fall back cleanly if custom test repo has no valid root registry.
          }
        }
        const roots = GATEWAY_DOMAINS[domain].skillDirs.map((rel) => path.join(repoRoot, rel));
        if (!skillId) {
          const allActive = discoverDomainSkills(roots).filter((s) => !disabledSkills.has(s.id));
          const grouped = groupSkillsByTier(allActive);
          const filtered = tier ? allActive.filter((s) => s.tier === tier) : allActive;
          const skills = filtered.map((s) => ({
            id: s.id,
            name: s.name,
            tier: s.tier,
            ...(s.domain ? { domain: s.domain } : {}),
            ...(s.kind ? { kind: s.kind } : {}),
            ...(s.loadPolicy ? { loadPolicy: s.loadPolicy } : {}),
            ...(s.styleKeywords?.length ? { styleKeywords: s.styleKeywords } : {}),
            description: s.description,
            references: s.references,
          }));
          const styleMatch =
            matchBrief && domain !== "control"
              ? matchDomainStyleSkills({
                  repoRoot,
                  domain: canonicalizeGatewayDomain(domain),
                  taskText: matchBrief,
                  skillSearchRoots: GATEWAY_DOMAINS[domain].skillDirs,
                })
              : undefined;
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    domain,
                    skills,
                    skillGroups: {
                      role: grouped.role.map((s) => s.id),
                      domain: grouped.domain.map((s) => s.id),
                      style: grouped.style.map((s) => s.id),
                      platform: grouped.platform.map((s) => s.id),
                    },
                    ...(styleMatch ? { styleMatch } : {}),
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        if (disabledSkills.has(skillId.trim())) {
          throw new ResourceDisabledError("skills", skillId.trim());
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
      await Promise.all([...children.keys()].map((d) => evictChild(d, true)));
    } finally {
      await originalClose();
    }
  };

  return {
    server,
    getActiveDomains: () => [...children.keys()],
    evictDomain: (domain: GatewayDomain) => evictChild(domain, true),
  };
}
