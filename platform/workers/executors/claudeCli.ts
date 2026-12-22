import fs from "node:fs";
import path from "node:path";
import { resolveCommandOnPath } from "../../config/envCheck.js";
import { classifyUpstreamWorkerFailure } from "../circuitBreaker.js";
import {
  extractJsonObject,
  normalizeExecutorEffort,
  normalizeExecutorModel,
  type RoleExecutorPlugin,
} from "../executorPlugin.js";
import { buildClaudeIsolationBundle } from "../isolation.js";

function resolveBinaryPath(binary?: string): string | undefined {
  const configured = binary?.trim() || "claude";
  if (path.isAbsolute(configured)) {
    return fs.statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined;
  }
  return resolveCommandOnPath(configured);
}

export const claudeCliExecutorPlugin: RoleExecutorPlugin = {
  kind: "claude_cli",
  defaultBinary: "claude",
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
        `Claude CLI ('${req.def.binary?.trim() || "claude"}') is not available on PATH.`,
      );
    }
    const validAttachments = (req.attachments ?? [])
      .map((item) => path.resolve(item))
      .filter((item) => fs.statSync(item, { throwIfNoEntry: false })?.isFile());
    const hasAttachments = validAttachments.length > 0;
    const bundle = buildClaudeIsolationBundle(
      {
        model: normalizeExecutorModel(req.model ?? req.def.model),
        effort: normalizeExecutorEffort(req.effort ?? req.def.effort),
        extraArgs: req.def.extraArgs,
        allowedMcps: req.allowedMcps ?? [],
      },
      req.workDir,
      hasAttachments
        ? {
            // Multimodal attachment inspection requires read-only Read tool access inside the isolated workDir.
            disableBuiltins: false,
            allowedTools: [...new Set(["Read", ...(req.allowedTools ?? [])])],
            disallowedTools: [
              ...new Set([
                "Bash",
                "Edit",
                "Write",
                "WebFetch",
                "WebSearch",
                "NotebookEdit",
                ...(req.disallowedTools ?? []),
              ]),
            ],
          }
        : {
            disableBuiltins: req.claudeEmptyTools === true,
            allowedTools: req.allowedTools,
            disallowedTools: req.disallowedTools,
          },
    );
    const attachmentBlock = hasAttachments
      ? `\n\n## Attached Evidence Images (Inspect via Read tool before deciding)\n${validAttachments.map((file) => `- ${file}`).join("\n")}\n`
      : "";
    return {
      binary,
      args: bundle.args,
      stdin: `${req.prompt}${attachmentBlock}`,
      passEnv: req.def.passEnv,
      allowedMcpIds: bundle.allowedMcpIds,
    };
  },

  parseOutput({ stdout }) {
    const trimmed = stdout.trim();
    try {
      const envelope = JSON.parse(trimmed) as { result?: unknown };
      if (envelope && typeof envelope === "object" && envelope.result !== undefined) {
        const text =
          typeof envelope.result === "string" ? envelope.result : JSON.stringify(envelope.result);
        return {
          text,
          json: typeof envelope.result === "object" ? envelope.result : extractJsonObject(text),
          rawStdout: stdout,
        };
      }
    } catch {
      // Fall through to raw text parsing.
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
    const effectiveModel = normalizeExecutorModel(def.model) ?? "claude-default";
    const effectiveEffort = normalizeExecutorEffort(def.effort) ?? "default";
    if (!binary) {
      return {
        available: false,
        status: "blocked",
        detail: `Binary '${def.binary?.trim() || "claude"}' not found on PATH.`,
        effectiveModel,
        effectiveModelSource: normalizeExecutorModel(def.model) ? "plugin_config" : "cli_default",
        effectiveEffort,
        effectiveEffortSource: normalizeExecutorEffort(def.effort)
          ? "plugin_config"
          : "cli_default",
      };
    }
    return {
      available: true,
      status: "ready",
      resolvedPath: binary,
      effectiveModel,
      effectiveModelSource: normalizeExecutorModel(def.model) ? "plugin_config" : "cli_default",
      effectiveEffort,
      effectiveEffortSource: normalizeExecutorEffort(def.effort) ? "plugin_config" : "cli_default",
      detail: `claude ready (${effectiveModel}, effort=${effectiveEffort}).`,
    };
  },
};
