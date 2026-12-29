import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getActiveToolConfig } from "../../../../platform/config/runtimeContext.js";
import type { AdapterToolProbe } from "../../../../platform/contracts/index.js";
import { buildSafeSpawnInvocation } from "../../../../platform/core/processUtils.js";

export interface ToolCommand {
  filename: string;
  args: string[];
  resolvedPath: string;
}

export function findModelingToolCommand(command: string): ToolCommand {
  const hasDirectory = path.dirname(command) !== ".";
  const directories = hasDirectory ? [""] : (process.env.PATH ?? "").split(path.delimiter);
  const extensions =
    process.platform === "win32" && !path.extname(command) ? [".exe", ".com", ".cmd"] : [""];
  for (const directory of directories) {
    if (!hasDirectory && !directory) continue;
    for (const extension of extensions) {
      const filename = path.resolve(directory, command + extension);
      if (!fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) continue;
      if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(filename)) {
        // Resolve known Node CLI wrappers directly to node.exe without invoking cmd.exe.
        const bin = path.basename(filename, path.extname(filename)).toLowerCase();
        if (bin === "sculta" || bin === "sculta-mcp") {
          const entry = path.join(
            path.dirname(filename),
            "node_modules",
            "sculta-3d",
            "bin",
            `${bin}.mjs`,
          );
          if (fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) {
            return { filename: process.execPath, args: [entry], resolvedPath: filename };
          }
        }
        if (bin === "npx") {
          const entry = path.join(
            path.dirname(filename),
            "node_modules",
            "npm",
            "bin",
            "npx-cli.js",
          );
          if (fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) {
            return { filename: process.execPath, args: [entry], resolvedPath: filename };
          }
        }
        return { filename, args: [], resolvedPath: filename };
      }
      try {
        fs.accessSync(filename, fs.constants.X_OK);
        return { filename, args: [], resolvedPath: filename };
      } catch {
        // Keep searching PATH for an executable copy.
      }
    }
  }
  return { filename: command, args: [], resolvedPath: command };
}

export function blenderModelingCommand(): ToolCommand {
  const configured = getActiveToolConfig("blender-3d");
  const base = findModelingToolCommand(configured?.command?.trim() || "blender");
  return {
    ...base,
    args: [...base.args, ...(configured?.args ?? [])],
  };
}

export function resolveScultaCommand(kind: "sculta" | "sculta-mcp" = "sculta"): ToolCommand {
  const direct = findModelingToolCommand(kind);
  if (path.isAbsolute(direct.resolvedPath)) {
    return direct;
  }
  const configured = getActiveToolConfig("sculta-mcp");
  const cmdText = configured?.command?.trim();
  if (!cmdText) {
    return direct;
  }
  const configuredArgs = configured?.args ?? [];
  const cmdBase = path
    .basename(cmdText)
    .replace(/\.(?:exe|cmd|bat|com)$/i, "")
    .toLowerCase();
  if (cmdBase === "npx") {
    const npxCmd = findModelingToolCommand(cmdText);
    const mappedArgs =
      kind === "sculta"
        ? configuredArgs.some((arg) => arg === "sculta-mcp")
          ? configuredArgs.map((arg) => (arg === "sculta-mcp" ? "sculta" : arg))
          : configuredArgs.includes("sculta")
            ? [...configuredArgs]
            : [...configuredArgs, "sculta"]
        : [...configuredArgs];
    return {
      filename: npxCmd.filename,
      args: [...npxCmd.args, ...mappedArgs],
      resolvedPath: npxCmd.resolvedPath,
    };
  }
  if (kind === "sculta-mcp") {
    const resolved = findModelingToolCommand(cmdText);
    return {
      filename: resolved.filename,
      args: [...resolved.args, ...configuredArgs],
      resolvedPath: resolved.resolvedPath,
    };
  }
  if (path.dirname(cmdText) !== ".") {
    const sibling = findModelingToolCommand(path.join(path.dirname(cmdText), "sculta"));
    if (path.isAbsolute(sibling.resolvedPath)) {
      return sibling;
    }
  }
  return direct;
}

const mcpInitialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "modeling-probe", version: "1" },
  },
});

export function probeModelingTool(
  toolId: string,
  command: ToolCommand,
  mcp = false,
): AdapterToolProbe {
  const invocation = buildSafeSpawnInvocation(command.filename, [
    ...command.args,
    ...(mcp ? [] : ["--version"]),
  ]);
  const result = spawnSync(invocation.command, invocation.args, {
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    input: mcp ? `${mcpInitialize}\n` : "",
    timeout: 5000,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  });
  let version: string | undefined;
  if (result.status === 0) {
    const firstLine = (result.stdout.trim() || result.stderr.trim()).split(/\r?\n/, 1)[0];
    if (mcp && firstLine) {
      try {
        const serverVersion: unknown = JSON.parse(firstLine)?.result?.serverInfo?.version;
        if (typeof serverVersion === "string") version = serverVersion;
      } catch {
        // An invalid handshake leaves the MCP server unavailable.
      }
    } else {
      version = firstLine || undefined;
    }
  }
  const available = result.status === 0 && (!mcp || Boolean(version));
  return {
    toolId,
    available,
    required: false,
    version,
    resolvedPath: available ? command.resolvedPath : undefined,
    detail: available
      ? (version ?? "Version command succeeded")
      : result.error?.message || result.stderr?.trim() || `Probe failed (exit ${result.status})`,
  };
}
