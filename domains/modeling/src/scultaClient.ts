import path from "node:path";
import { loadDomainPluginConfig } from "../../../platform/config/registryCore.js";
import { loadDomainSliceRegistry } from "../../../platform/config/registryKernel.js";
import { ResourceDisabledError } from "../../../platform/config/runtimeContext.js";
import {
  type CompanionMcpCallResult,
  type CompanionMcpEndpoint,
  callCompanionMcpTool,
  listCompanionMcpTools,
} from "../../../platform/mcp/companionClient.js";

export type ScultaMcpAction = "eval" | "inspect" | "export" | "tx";

/**
 * Resolves the internalized `sculta-mcp` companion configuration from the
 * root registry (`resources/registry/agentforge.resources.json` and its local override),
 * falling back to `domains/modeling/modeling.plugins.json` in standalone deployments
 * or when an explicit domain configPath is passed.
 * Invokes Sculta strictly across an OS process boundary (stdio MCP) to stay
 * decoupled from external Agent global MCP configs and preserve GPLv3 hygiene.
 */
export function resolveScultaCompanionEndpoint(
  repoRoot: string,
  configPath?: string,
): CompanionMcpEndpoint {
  const defaultDomainConfigPath = path.join(repoRoot, "domains/modeling/modeling.plugins.json");
  const { config, configPath: effectivePath } =
    configPath && path.resolve(configPath) !== path.resolve(defaultDomainConfigPath)
      ? loadDomainPluginConfig(configPath)
      : loadDomainSliceRegistry({
          repoRoot,
          domain: "modeling",
          fallbackDomainConfigPath: defaultDomainConfigPath,
        });
  const slot = config.pools.modelingTools?.find((entry) => entry.id === "sculta-mcp");
  if (!slot) {
    throw new Error(`'sculta-mcp' is not configured in ${effectivePath}`);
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
    timeoutSec: slot.timeoutSec ?? 1800,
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
