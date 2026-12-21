import path from "node:path";
import { loadDomainPluginConfig } from "../../../platform/config/registryCore.js";
import { ResourceDisabledError } from "../../../platform/config/runtimeContext.js";
import {
  type CompanionMcpCallResult,
  type CompanionMcpEndpoint,
  callCompanionMcpTool,
  listCompanionMcpTools,
} from "../../../platform/mcp/companionClient.js";

export type ScultaMcpAction = "eval" | "inspect" | "export" | "tx";

/**
 * Resolves the internalized `sculta-mcp` companion configuration from
 * `domains/modeling/modeling.plugins.json` (+ gitignored `.local.json`).
 * Invokes Sculta strictly across an OS process boundary (stdio MCP) to stay
 * decoupled from external Agent global MCP configs and preserve GPLv3 hygiene.
 */
export function resolveScultaCompanionEndpoint(
  repoRoot: string,
  configPath = path.join(repoRoot, "domains/modeling/modeling.plugins.json"),
): CompanionMcpEndpoint {
  const { config } = loadDomainPluginConfig(configPath);
  const slot = config.pools.modelingTools?.find((entry) => entry.id === "sculta-mcp");
  if (!slot) {
    throw new Error(`'sculta-mcp' is not configured in ${configPath}`);
  }
  return {
    id: slot.id,
    pool: "modelingTools",
    enabled: slot.enabled === true,
    transport: slot.transport ?? "stdio",
    command: slot.command ?? "npx",
    args: slot.args ?? ["-y", "-p", "sculta-3d", "sculta-mcp"],
    url: slot.url,
    env: slot.env,
    passEnv: slot.passEnv,
    timeoutSec: slot.timeoutSec ?? 180,
  };
}

export async function listScultaMcpTools(options: {
  repoRoot: string;
  configPath?: string;
  signal?: AbortSignal;
}) {
  const endpoint = resolveScultaCompanionEndpoint(options.repoRoot, options.configPath);
  if (!endpoint.enabled) {
    throw new ResourceDisabledError("modelingTools", "sculta-mcp");
  }
  return listCompanionMcpTools(endpoint, {
    clientName: "agentforge-modeling-sculta-client",
    signal: options.signal,
  });
}

export async function invokeScultaMcp(options: {
  repoRoot: string;
  action: ScultaMcpAction;
  arguments: Record<string, unknown>;
  configPath?: string;
  signal?: AbortSignal;
}): Promise<CompanionMcpCallResult> {
  const endpoint = resolveScultaCompanionEndpoint(options.repoRoot, options.configPath);
  if (!endpoint.enabled) {
    throw new ResourceDisabledError("modelingTools", "sculta-mcp");
  }
  return callCompanionMcpTool(endpoint, options.action, options.arguments, {
    clientName: "agentforge-modeling-sculta-client",
    signal: options.signal,
  });
}
