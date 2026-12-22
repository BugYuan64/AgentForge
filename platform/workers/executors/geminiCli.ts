import fs from "node:fs";
import path from "node:path";
import { resolveCommandOnPath } from "../../config/envCheck.js";
import { classifyUpstreamWorkerFailure } from "../circuitBreaker.js";
import {
  extractJsonObject,
  normalizeExecutorModel,
  type RoleExecutorPlugin,
} from "../executorPlugin.js";

function resolveBinaryPath(binary?: string): string | undefined {
  const configured = binary?.trim() || "gemini";
  if (path.isAbsolute(configured)) {
    return fs.statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined;
  }
  return resolveCommandOnPath(configured);
}

export const geminiCliExecutorPlugin: RoleExecutorPlugin = {
  kind: "gemini_cli",
  defaultBinary: "gemini",
  supportsMultimodal: true,
  supportsZeroMcp: true,
  supportsStructuredJson: true,

  resolveBinary(def) {
    return resolveBinaryPath(def.binary);
  },

  prepareCliLaunch(req) {
    const binary = resolveBinaryPath(req.def.binary);
    if (!binary) {
      throw new Error(
        `Gemini CLI ('${req.def.binary?.trim() || "gemini"}') is not available on PATH.`,
      );
    }
    const model = normalizeExecutorModel(req.model ?? req.def.model);
    const allowedMcpIds = (req.allowedMcps ?? []).map((spec) => spec.id);
    const validAttachments = (req.attachments ?? [])
      .map((item) => path.resolve(item))
      .filter((item) => fs.statSync(item, { throwIfNoEntry: false })?.isFile());
    const extraIncludeDirs = [
      ...new Set(
        validAttachments
          .map((file) => path.dirname(file))
          .filter((dir) => !dir.startsWith(path.resolve(req.workDir))),
      ),
    ];
    // Always pass --allowed-mcp-server-names (empty string in Zero-MCP mode) so host MCPs stay blocked.
    const args = [
      "--prompt",
      "Follow the task supplied on stdin.",
      "--output-format",
      "json",
      "--allowed-mcp-server-names",
      allowedMcpIds.join(","),
      ...(model ? ["--model", model] : []),
      ...extraIncludeDirs.flatMap((dir) => ["--include-directories", dir]),
      ...(req.def.extraArgs ?? []),
    ];
    const attachmentBlock = validAttachments.length
      ? `\n\n## Attached Evidence Images\n${validAttachments
          .map((file) => {
            const rel = path.relative(req.workDir, file);
            const target =
              rel && !rel.startsWith("..") && !path.isAbsolute(rel)
                ? rel.replaceAll("\\", "/")
                : file;
            return `@${target}`;
          })
          .join("\n")}\n`
      : "";
    return {
      binary,
      args,
      stdin: `${req.prompt}${attachmentBlock}`,
      passEnv: req.def.passEnv,
      allowedMcpIds,
    };
  },

  parseOutput({ stdout }) {
    const trimmed = stdout.trim();
    try {
      const envelope = JSON.parse(trimmed) as { response?: unknown; text?: unknown };
      const inner = envelope.response ?? envelope.text;
      if (inner !== undefined) {
        const text = typeof inner === "string" ? inner : JSON.stringify(inner);
        return {
          text,
          json: typeof inner === "object" ? inner : extractJsonObject(text),
          rawStdout: stdout,
        };
      }
    } catch {
      // Fall back to direct JSON extraction.
    }
    return { text: trimmed, json: extractJsonObject(trimmed), rawStdout: stdout };
  },

  classifyError({ stdout, stderr, exitCode }) {
    const text = `${stderr}\n${stdout}`.trim();
    if (!text && exitCode === 0) return null;
    const classified = classifyUpstreamWorkerFailure(text);
    return classified.shouldTripCircuit ? classified : null;
  },

  async probe(def) {
    const binary = resolveBinaryPath(def.binary);
    const effectiveModel = normalizeExecutorModel(def.model) ?? "gemini-default";
    if (!binary) {
      return {
        available: false,
        status: "blocked",
        detail: `Binary '${def.binary?.trim() || "gemini"}' not found on PATH.`,
        effectiveModel,
        effectiveModelSource: normalizeExecutorModel(def.model) ? "plugin_config" : "cli_default",
        effectiveEffort: "default",
        effectiveEffortSource: "cli_default",
      };
    }
    return {
      available: true,
      status: "ready",
      resolvedPath: binary,
      effectiveModel,
      effectiveModelSource: normalizeExecutorModel(def.model) ? "plugin_config" : "cli_default",
      effectiveEffort: "default",
      effectiveEffortSource: "cli_default",
      detail: `gemini ready (${effectiveModel}).`,
    };
  },
};
