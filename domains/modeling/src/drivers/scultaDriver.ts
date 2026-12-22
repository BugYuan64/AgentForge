import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../../../../platform/plugins/toolDriver.js";
import { findModelingToolCommand, probeModelingTool } from "../providerRegistry.js";
import { invokeScultaMcp, listScultaMcpTools, type ScultaMcpAction } from "../scultaClient.js";

export interface ScultaCompatProfile {
  transport: "stdio" | "http";
  serverVersion?: string;
  licenseBoundary: "external_gpl_process";
}

export const scultaToolDriver: ToolDriverPlugin<ScultaCompatProfile> = {
  id: "sculta-mcp",
  pool: "modelingTools",
  licenseBoundary: "external_gpl_process",
  workerSkillRefs: [
    {
      skillId: "3d-sculta-showcase",
      referencePath: "references/parametric-cad-and-stage-craft.md",
    },
  ],

  probe(slot): ToolProbeReport<ScultaCompatProfile> {
    if (slot?.enabled === false || isToolDisabled("sculta-mcp")) {
      return {
        toolId: "sculta-mcp",
        available: false,
        status: "disabled",
        detail: "Tool 'sculta-mcp' is disabled in plugin registry (enabled: false).",
      };
    }
    const transport = slot?.transport ?? (slot?.url ? "http" : "stdio");
    if (transport === "http") {
      const ok = Boolean(slot?.url && /^https?:\/\//i.test(slot.url));
      return {
        toolId: "sculta-mcp",
        available: ok,
        status: ok ? "ready" : "blocked",
        resolvedPath: slot?.url,
        compat: { transport: "http", licenseBoundary: "external_gpl_process" },
        detail: ok
          ? `External Sculta HTTP MCP configured at ${slot?.url}`
          : "Missing or invalid HTTP URL for sculta-mcp.",
      };
    }
    const baseCmd = findModelingToolCommand(slot?.command?.trim() || "sculta-mcp");
    const cmd = {
      filename: baseCmd.filename,
      args: [...baseCmd.args, ...(slot?.args ?? [])],
      resolvedPath: baseCmd.resolvedPath,
    };
    const probed = probeModelingTool("sculta-mcp", cmd, true);
    return {
      toolId: "sculta-mcp",
      available: probed.available,
      status: probed.available ? "ready" : "blocked",
      resolvedPath: probed.resolvedPath,
      version: probed.version,
      compat: {
        transport: "stdio",
        serverVersion: probed.version,
        licenseBoundary: "external_gpl_process",
      },
      detail: probed.detail ?? (probed.available ? "sculta-mcp ready" : "sculta-mcp unavailable"),
    };
  },

  async invoke(slot, req) {
    if (slot?.enabled === false || isToolDisabled("sculta-mcp")) {
      throw new ResourceDisabledError("modelingTools", "sculta-mcp");
    }
    const repoRoot = req.repoRoot ?? process.cwd();
    const configPath = typeof req.args?.configPath === "string" ? req.args.configPath : undefined;
    if (req.action === "list_tools") {
      const tools = await listScultaMcpTools({ repoRoot, configPath, signal: req.signal });
      return { ok: true, data: { tools } };
    }
    if (
      req.action === "eval" ||
      req.action === "inspect" ||
      req.action === "export" ||
      req.action === "tx"
    ) {
      const result = await invokeScultaMcp({
        repoRoot,
        configPath,
        action: req.action as ScultaMcpAction,
        arguments: (req.args?.arguments as Record<string, unknown>) ?? {},
        signal: req.signal,
      });
      return {
        ok: !result.isError,
        data: { result },
        stdout: result.text,
        error: result.isError ? result.text : undefined,
      };
    }
    throw new Error(`Unsupported sculta-mcp driver action '${req.action}'.`);
  },
};

if (!defaultToolDriverRegistry.has(scultaToolDriver.id)) {
  defaultToolDriverRegistry.register(scultaToolDriver);
}
