import fs from "node:fs";
import path from "node:path";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../../../../platform/plugins/toolDriver.js";
import { invokeScultaMcp, listScultaMcpTools, type ScultaMcpAction } from "../scultaClient.js";
import { inspectGlbFile, validateSvgBlueprint } from "../shared/glbInspect.js";
import { findModelingToolCommand, probeModelingTool } from "./toolCommand.js";

export interface ScultaClassifiedError {
  code:
    | "RESOURCE_DISABLED"
    | "TOOL_UNAVAILABLE"
    | "CAD_SYNTAX_OR_GEOMETRY_ERROR"
    | "TIMEOUT"
    | "ABORTED"
    | "UNKNOWN";
  retryable: boolean;
  message: string;
  hint: string;
}

export function classifyScultaFailure(error: unknown, stderr = ""): ScultaClassifiedError {
  const msg = `${error instanceof Error ? error.message : String(error)}\n${stderr}`.trim();
  const low = msg.toLowerCase();
  if (error instanceof ResourceDisabledError || /disabled in plugin registry/i.test(msg)) {
    return {
      code: "RESOURCE_DISABLED",
      retryable: false,
      message: msg.slice(0, 400),
      hint: "Enable 'sculta-mcp' via explicit user approval (modeling_env configure).",
    };
  }
  if (/enoent|tool unavailable|not found.*sculta/i.test(low)) {
    return {
      code: "TOOL_UNAVAILABLE",
      retryable: false,
      message: msg.slice(0, 400),
      hint: "Install sculta-3d / configure modelingTools.sculta-mcp (strictly external GPLv3 process).",
    };
  }
  if (/aborted|abort/i.test(low)) {
    return { code: "ABORTED", retryable: false, message: msg.slice(0, 400), hint: "Cancelled." };
  }
  if (/timed out|etimedout/i.test(low)) {
    return {
      code: "TIMEOUT",
      retryable: true,
      message: msg.slice(0, 400),
      hint: "Simplify boolean cutters or increase timeoutSec.",
    };
  }
  if (/syntax|invalid|non-manifold|boolean|zero-volume|error:/i.test(low)) {
    return {
      code: "CAD_SYNTAX_OR_GEOMETRY_ERROR",
      retryable: false,
      message: msg.slice(0, 400),
      hint: "Fix .sculta dimensions/cutters and ensure closed manifold solids.",
    };
  }
  return {
    code: "UNKNOWN",
    retryable: false,
    message: msg.slice(0, 400),
    hint: "Inspect sculta-mcp tool output.",
  };
}

export interface ScultaCompatProfile {
  transport: "stdio" | "http";
  version?: string;
  capabilities: string[];
  serverVersion?: string;
  licenseBoundary: "external_gpl_process";
}

function buildScultaCompatProfile(
  probe: Pick<ToolProbeReport, "available" | "version">,
  transport: ScultaCompatProfile["transport"],
): ScultaCompatProfile {
  return {
    transport,
    version: probe.version,
    capabilities: probe.available ? ["list_tools", "eval", "inspect", "export", "tx"] : [],
    serverVersion: probe.version,
    licenseBoundary: "external_gpl_process",
  };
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

  getCompatProfile(probe) {
    return buildScultaCompatProfile(probe, probe.compat?.transport ?? "stdio");
  },

  probe(slot): ToolProbeReport<ScultaCompatProfile> {
    const transport = slot?.transport ?? (slot?.url ? "http" : "stdio");
    if (slot?.enabled === false || isToolDisabled("sculta-mcp")) {
      return {
        toolId: "sculta-mcp",
        available: false,
        status: "disabled",
        compat: buildScultaCompatProfile({ available: false }, transport),
        detail: "Tool 'sculta-mcp' is disabled in plugin registry (enabled: false).",
      };
    }
    if (transport === "http") {
      const ok = Boolean(slot?.url && /^https?:\/\//i.test(slot.url));
      return {
        toolId: "sculta-mcp",
        available: ok,
        status: ok ? "ready" : "blocked",
        resolvedPath: slot?.url,
        compat: buildScultaCompatProfile({ available: ok }, transport),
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
      compat: buildScultaCompatProfile(probed, transport),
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

  verifyArtifact(input) {
    const targetPath = input.filePath ?? input.artifactPaths?.[0];
    if (!targetPath) {
      return {
        ok: false,
        verifierEngine: "sculta-mcp",
        blockingIssues: ["Missing filePath or artifactPaths for sculta-mcp artifact verification."],
        warnings: [],
      };
    }
    const stat = fs.statSync(targetPath, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      return {
        ok: false,
        verifierEngine: "sculta-mcp",
        blockingIssues: [`Sculta artifact not found at '${targetPath}'.`],
        warnings: [],
      };
    }
    if (stat.size <= 0) {
      return {
        ok: false,
        verifierEngine: "sculta-mcp",
        blockingIssues: [`Sculta artifact '${targetPath}' is empty (0 bytes).`],
        warnings: [],
      };
    }
    const ext = path.extname(targetPath).toLowerCase();
    if (ext === ".glb") {
      const report = inspectGlbFile(targetPath);
      if (!report.valid) {
        return {
          ok: false,
          verifierEngine: "sculta-mcp",
          blockingIssues: report.errors,
          warnings: report.warnings ?? [],
          metrics: { ...report },
          raw: report,
        };
      }
      return {
        ok: true,
        verifierEngine: "sculta-mcp",
        blockingIssues: [],
        warnings: report.warnings ?? [],
        metrics: { ...report },
        raw: report,
      };
    } else if (ext === ".svg") {
      const svg = validateSvgBlueprint(targetPath, { isPath: true });
      return {
        ok: svg.ok,
        verifierEngine: "sculta-mcp",
        blockingIssues: svg.errors,
        warnings: svg.warnings,
        metrics: {
          sizeBytes: stat.size,
          hasViewBox: svg.hasViewBox,
          primitiveCount: svg.primitiveCount,
        },
        raw: svg,
      };
    } else if (ext === ".png") {
      const fd = fs.openSync(targetPath, "r");
      try {
        const header = Buffer.alloc(8);
        fs.readSync(fd, header, 0, 8, 0);
        const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
        if (!header.equals(pngSig)) {
          return {
            ok: false,
            verifierEngine: "sculta-mcp",
            blockingIssues: [`Invalid PNG header in '${targetPath}'.`],
            warnings: [],
          };
        }
      } finally {
        fs.closeSync(fd);
      }
    } else if (ext === ".json") {
      try {
        JSON.parse(fs.readFileSync(targetPath, "utf8"));
      } catch (error) {
        return {
          ok: false,
          verifierEngine: "sculta-mcp",
          blockingIssues: [
            `Invalid JSON in '${targetPath}': ${error instanceof Error ? error.message : String(error)}`,
          ],
          warnings: [],
        };
      }
    }
    return {
      ok: true,
      verifierEngine: "sculta-mcp",
      blockingIssues: [],
      warnings: [],
      metrics: { sizeBytes: stat.size, ext },
    };
  },
};

if (!defaultToolDriverRegistry.has(scultaToolDriver.id)) {
  defaultToolDriverRegistry.register(scultaToolDriver);
}
