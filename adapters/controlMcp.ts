import "../platform/drivers/index.js";
import "../domains/video/src/drivers/index.js";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { VideoWorkspace } from "../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../domains/video/src/video-code/renderer.js";
import { loadRootPluginRegistry } from "../platform/config/index.js";
import { PluginRegistryConfigSchema } from "../platform/contracts/index.js";
import { computeDirectoryHash } from "../platform/core/hash.js";
import { registerPlatformControlTools } from "../platform/mcp/controlTools.js";
import type { DomainToolSpec } from "../platform/mcp/domainCliRunner.js";
import { buildMcpErrorResult } from "../platform/mcp/errorEnvelope.js";
import { runPreflightCheck } from "../platform/resources/preflight.js";
import { createDefaultPlatformRuntime } from "./index.js";

export interface ControlMcpServerOptions {
  repoRoot: string;
  dataRoot: string;
  pluginsConfigPath?: string;
  registerResources?: boolean;
}

export const CONTROL_MCP_INSTRUCTIONS =
  "Standalone AgentForge Cross-Domain Control Plane MCP (8 tools): platform_capabilities, creation_project, plan_manage, run_control, artifact_manage, patch_submit, get_server_info, preflight_check. Always pass user's absolute projectDir on creation_project(create) so builds stay in the user's directory.";

export function createControlMcpServer(options: ControlMcpServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot);
  const pluginsConfigPath = options.pluginsConfigPath;
  fs.mkdirSync(dataRoot, { recursive: true });

  const workspace = new VideoWorkspace(dataRoot, { repoRoot });
  const renderer = new VideoRenderer(workspace, { repoRoot });
  const qcVerifier = new QcVerifier(workspace);
  const platform = createDefaultPlatformRuntime({
    repoRoot,
    dataRoot,
    videoWorkspace: workspace,
    renderer,
    qcVerifier,
    pluginsConfigPath,
    getPluginRegistryConfig: () =>
      loadRootPluginRegistry(repoRoot, {
        configPath: pluginsConfigPath,
        defaultConfig: () =>
          PluginRegistryConfigSchema.parse({ schemaVersion: 3, mode: "headless_pluggable" }),
        hydrateContext: true,
      }).config,
  });

  const serverVersion = "0.4.0";
  const startedAt = new Date().toISOString();
  const computeSourceFingerprint = () => {
    const roots = [
      "platform",
      "adapters",
      "gateway/src",
      "domains/image/src",
      "domains/video/src",
      "domains/modeling/src",
      "domains/game/src",
    ]
      .map((rel) => ({ label: rel.replaceAll("/", "-"), dir: path.join(repoRoot, rel) }))
      .filter(({ dir }) => fs.existsSync(dir));
    if (roots.length === 0) return "unavailable";
    return roots.map(({ label, dir }) => `${label}:${computeDirectoryHash(dir)}`).join("|");
  };
  const startSourceFingerprint = computeSourceFingerprint();

  const server = new McpServer(
    { name: "agentforge-control", version: serverVersion },
    { instructions: CONTROL_MCP_INSTRUCTIONS },
  );

  const registeredTools: string[] = [];
  const toolSpecs: DomainToolSpec[] = [];
  const originalRegisterTool = server.registerTool.bind(server);
  (server as unknown as { registerTool: typeof server.registerTool }).registerTool = ((
    name: string,
    config: { description?: string; inputSchema?: z.ZodTypeAny },
    cb: (args: Record<string, unknown>, extra?: { signal?: AbortSignal }) => unknown,
  ) => {
    if (config.inputSchema) {
      toolSpecs.push({
        name,
        description: config.description ?? "",
        inputSchema: config.inputSchema,
        handler: async (args, signal) => {
          const res = (await cb(args, { signal })) as {
            isError?: boolean;
            content?: Array<{ type: string; text?: string }>;
          };
          const firstText = res?.content?.find((c) => c.type === "text")?.text;
          let parsed: unknown = firstText ?? res;
          if (typeof firstText === "string") {
            try {
              parsed = JSON.parse(firstText);
            } catch {
              parsed = firstText;
            }
          }
          if (res?.isError) {
            const obj =
              parsed && typeof parsed === "object" && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : undefined;
            const err = new Error(
              typeof obj?.message === "string"
                ? obj.message
                : typeof parsed === "string"
                  ? parsed
                  : `Control tool '${name}' failed`,
            ) as Error & {
              code?: string;
              hint?: string;
              details?: Record<string, unknown>;
            };
            if (typeof obj?.code === "string") err.code = obj.code;
            if (typeof obj?.hint === "string") err.hint = obj.hint;
            if (obj?.details && typeof obj.details === "object") {
              err.details = obj.details as Record<string, unknown>;
            }
            throw err;
          }
          return { data: parsed };
        },
      });
    }
    return originalRegisterTool(name, config as never, cb as never);
  }) as typeof server.registerTool;

  registerPlatformControlTools(server, platform, {
    repoRoot,
    pluginsConfigPath,
    registerResources: options.registerResources !== false,
    onToolRegistered: (name) => registeredTools.push(name),
  });

  server.registerTool(
    "get_server_info",
    {
      description:
        "Inspect live Control Plane MCP server version, registered tool count, startup timestamp, and source-code fingerprint drift.",
      inputSchema: z.object({}),
    },
    () => {
      try {
        const liveSourceFingerprint = computeSourceFingerprint();
        const staleSourceDetected = liveSourceFingerprint !== startSourceFingerprint;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  name: "agentforge-control",
                  version: serverVersion,
                  pid: process.pid,
                  startedAt,
                  registeredToolCount: registeredTools.length,
                  startupSourceFingerprint: startSourceFingerprint,
                  liveSourceFingerprint,
                  staleSourceDetected,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return buildMcpErrorResult(error, "get_server_info");
      }
    },
  );
  registeredTools.push("get_server_info");

  server.registerTool(
    "preflight_check",
    {
      description:
        "Targeted preflight probe for worker executors and functional resource pools across domains. Supports fast (default) or live probeMode.",
      inputSchema: z.object({
        targets: z.array(z.string().min(1).max(64)).max(24).optional(),
        probeMode: z
          .enum(["fast", "live"])
          .optional()
          .describe(
            "Probe mode: 'fast' (default ~1-2s) or 'live' (lightweight CLI inference handshake to catch upstream 403/429 blocks before dispatch).",
          ),
      }),
    },
    async ({ targets, probeMode }) => {
      try {
        const result = await runPreflightCheck({
          repoRoot,
          pluginsConfigPath,
          targets,
          probeMode,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return buildMcpErrorResult(error, "preflight_check");
      }
    },
  );
  registeredTools.push("preflight_check");

  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      await platform.close();
    }
  };

  return { server, platform, workspace, renderer, qcVerifier, registeredTools, toolSpecs };
}
