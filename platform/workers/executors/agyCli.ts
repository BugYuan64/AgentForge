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
import { buildAgyIsolationSettings } from "../isolation.js";

const EMBEDDED_EFFORT_RE = /-(?:low|medium|high|xhigh|max|ultra)$/i;

export function agyModelHasEmbeddedEffort(model?: string): boolean {
  return Boolean(model && EMBEDDED_EFFORT_RE.test(model.trim()));
}

function resolveBinaryPath(binary?: string): string | undefined {
  const configured = binary?.trim() || "agy";
  if (path.isAbsolute(configured)) {
    return fs.statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined;
  }
  return resolveCommandOnPath(configured);
}

function imageMimeType(filePath: string): string | undefined {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return undefined;
}

function buildAgyStdinPayload(prompt: string, attachments?: string[]): string {
  const validImages = (attachments ?? [])
    .map((p) => {
      const resolved = path.resolve(p);
      const mime = imageMimeType(resolved);
      if (!mime || !fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) return undefined;
      return { resolved, mime };
    })
    .filter((entry): entry is { resolved: string; mime: string } => Boolean(entry));

  if (validImages.length === 0) {
    return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
  }

  const content: Array<Record<string, unknown>> = [{ type: "text", text: prompt }];
  for (const img of validImages) {
    const data = fs.readFileSync(img.resolved).toString("base64");
    content.push({
      type: "image",
      source: { type: "base64", media_type: img.mime, data },
    });
  }
  return `${JSON.stringify({ event: "user", message: { content } })}\n`;
}

export function extractAgyOutputText(stdout: string): {
  text: string;
  structured?: unknown;
} {
  let lastResultText: string | undefined;
  let structured: unknown;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const result =
        event.result && typeof event.result === "object"
          ? (event.result as Record<string, unknown>)
          : undefined;
      if (event.event === "result" || event.type === "result") {
        if (result?.structured_output !== undefined) {
          structured = result.structured_output;
          lastResultText =
            typeof result.structured_output === "string"
              ? result.structured_output
              : JSON.stringify(result.structured_output);
        } else if (typeof result?.response === "string") {
          lastResultText = result.response;
        } else if (typeof event.result === "string") {
          lastResultText = event.result;
        }
      } else if (typeof event.response === "string" && event.response.trim()) {
        lastResultText = event.response.trim();
      }
    } catch {
      // Ignore diagnostic lines.
    }
  }
  return { text: lastResultText ?? stdout.trim(), structured };
}

export const agyCliExecutorPlugin: RoleExecutorPlugin = {
  kind: "agy_cli",
  defaultBinary: "agy",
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
        `Antigravity CLI ('${req.def.binary?.trim() || "agy"}') is not available on PATH.`,
      );
    }
    const model = normalizeExecutorModel(req.model ?? req.def.model);
    const effort = normalizeExecutorEffort(req.effort ?? req.def.effort) ?? "max";
    const iso = buildAgyIsolationSettings(
      { model, effort, extraArgs: req.def.extraArgs },
      { modelHasEmbeddedEffort: agyModelHasEmbeddedEffort(model) },
    );
    return {
      binary,
      args: iso.args,
      stdin: buildAgyStdinPayload(req.prompt, req.attachments),
      env: { VIDEOCREATOR_AGY_CHILD: "1" },
      passEnv: req.def.passEnv,
      allowedMcpIds: [],
    };
  },

  parseOutput({ stdout }) {
    const { text, structured } = extractAgyOutputText(stdout);
    const json =
      structured && typeof structured === "object" ? structured : extractJsonObject(text);
    return { text, json, rawStdout: stdout };
  },

  classifyError({ stdout, stderr, exitCode }) {
    const text = `${stderr}\n${stdout}`.trim();
    if (!text && exitCode === 0) return null;
    const classified = classifyUpstreamWorkerFailure(text);
    return classified.shouldTripCircuit ? classified : null;
  },

  async probe(def) {
    const binary = resolveBinaryPath(def.binary);
    const effectiveModel = normalizeExecutorModel(def.model) ?? "agy-default";
    const effectiveEffort = normalizeExecutorEffort(def.effort) ?? "max";
    if (!binary) {
      return {
        available: false,
        status: "blocked",
        detail: `Binary '${def.binary?.trim() || "agy"}' not found on PATH.`,
        effectiveModel,
        effectiveModelSource: normalizeExecutorModel(def.model) ? "plugin_config" : "cli_default",
        effectiveEffort,
        effectiveEffortSource: normalizeExecutorEffort(def.effort) ? "plugin_config" : "builtin",
        fallbackHint: "Install Antigravity CLI (`agy`) or route to codex-cli.",
      };
    }
    return {
      available: true,
      status: "ready",
      resolvedPath: binary,
      effectiveModel,
      effectiveModelSource: normalizeExecutorModel(def.model) ? "plugin_config" : "cli_default",
      effectiveEffort,
      effectiveEffortSource: normalizeExecutorEffort(def.effort) ? "plugin_config" : "builtin",
      detail: `agy ready (${effectiveModel}, effort=${effectiveEffort}).`,
    };
  },
};
