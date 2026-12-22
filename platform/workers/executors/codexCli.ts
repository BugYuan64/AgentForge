import { spawnSync } from "node:child_process";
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
import {
  buildCodexProfileExecArgs,
  readCodexUserConfigMeta,
  syncCodexWorkerProfile,
} from "../isolation.js";
import { buildSafeSpawnInvocation, sanitizeWorkerEnv } from "../processUtils.js";

function readTopLevelTomlScalar(configPath: string, key: string): string | undefined {
  try {
    const content = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(
      `^\\s*${escaped}\\s*=\\s*(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)')\\s*(?:#.*)?$`,
    );
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("[")) break;
      const match = pattern.exec(line);
      if (match) return (match[1] ?? match[2])?.trim() || undefined;
    }
  } catch {
    // Ignore unreadable config.toml
  }
  return undefined;
}

function resolveBinaryPath(binary?: string): string | undefined {
  const configured = binary?.trim() || "codex";
  if (path.isAbsolute(configured)) {
    return fs.statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined;
  }
  return resolveCommandOnPath(configured);
}

function extractCodexFinalText(stdout: string, lastMessagePath?: string): string {
  if (lastMessagePath && fs.statSync(lastMessagePath, { throwIfNoEntry: false })?.isFile()) {
    const fileText = fs.readFileSync(lastMessagePath, "utf8").trim();
    if (fileText) return fileText;
  }
  let lastAgentText: string | undefined;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const item =
        event.item && typeof event.item === "object"
          ? (event.item as Record<string, unknown>)
          : undefined;
      if (
        event.type === "item.completed" &&
        item?.type === "agent_message" &&
        typeof item.text === "string" &&
        item.text.trim()
      ) {
        lastAgentText = item.text.trim();
      } else if (typeof event.message === "string" && event.message.trim()) {
        lastAgentText = event.message.trim();
      }
    } catch {
      // Skip non-JSON diagnostic lines.
    }
  }
  return lastAgentText ?? stdout.trim();
}

export const codexCliExecutorPlugin: RoleExecutorPlugin = {
  kind: "codex_cli",
  defaultBinary: "codex",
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
        `Codex CLI ('${req.def.binary?.trim() || "codex"}') is not available on PATH.`,
      );
    }
    const profile = syncCodexWorkerProfile({
      profileBaseName: "vc-worker",
      memories: false,
      omitSkillDescriptions: true,
      approvalPolicy: "never",
      allowedMcps: req.allowedMcps ?? [],
    });
    const imagePaths = (req.attachments ?? []).filter((p) => /\.(?:png|jpe?g|webp|gif)$/i.test(p));
    const args = buildCodexProfileExecArgs({
      workDir: req.workDir,
      profileName: profile.profileName,
      sandbox: req.sandbox,
      model: normalizeExecutorModel(req.model ?? req.def.model),
      effort: normalizeExecutorEffort(req.effort ?? req.def.effort),
      attachments: imagePaths,
      outputLastMessagePath: req.outputLastMessagePath,
      extraArgs: req.def.extraArgs,
    });
    return {
      binary,
      args,
      stdin: req.prompt,
      profileName: profile.profileName,
      allowedMcpIds: Object.values(profile.effectiveMcpIds),
      passEnv: req.def.passEnv,
      cleanup: profile.cleanup,
    };
  },

  parseOutput({ stdout, lastMessagePath }) {
    const text = extractCodexFinalText(stdout, lastMessagePath);
    return { text, json: extractJsonObject(text), rawStdout: stdout };
  },

  classifyError({ stdout, stderr, exitCode }) {
    const text = `${stderr}\n${stdout}`.trim();
    if (!text && exitCode === 0) return null;
    const classified = classifyUpstreamWorkerFailure(text);
    return classified.shouldTripCircuit ? classified : null;
  },

  async probe(def, ctx) {
    const binary = resolveBinaryPath(def.binary);
    const meta = readCodexUserConfigMeta(ctx?.codexHome);
    const configModel = meta.exists ? readTopLevelTomlScalar(meta.configPath, "model") : undefined;
    const configEffort = meta.exists
      ? readTopLevelTomlScalar(meta.configPath, "model_reasoning_effort")
      : undefined;
    const effectiveModel = normalizeExecutorModel(def.model) ?? configModel ?? "codex-default";
    const effectiveModelSource = normalizeExecutorModel(def.model)
      ? "plugin_config"
      : configModel
        ? "cli_config"
        : "cli_default";
    const effectiveEffort = normalizeExecutorEffort(def.effort) ?? configEffort ?? "default";
    const effectiveEffortSource = normalizeExecutorEffort(def.effort)
      ? "plugin_config"
      : configEffort
        ? "cli_config"
        : "cli_default";

    if (!binary) {
      return {
        available: false,
        status: "blocked",
        detail: `Binary '${def.binary?.trim() || "codex"}' not found on PATH.`,
        effectiveModel,
        effectiveModelSource,
        effectiveEffort,
        effectiveEffortSource,
        fallbackHint: "Install Codex CLI or route tasks to another enabled executor.",
      };
    }

    const env = sanitizeWorkerEnv(ctx?.codexHome ? { CODEX_HOME: ctx.codexHome } : undefined, {
      passEnv: def.passEnv,
    });
    const inv = buildSafeSpawnInvocation(binary, ["--version"]);
    const ver = spawnSync(inv.command, inv.args, {
      encoding: "utf8",
      timeout: ctx?.timeoutMs ?? 4_000,
      windowsHide: true,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    if (ver.error || ver.status !== 0) {
      return {
        available: false,
        status: "blocked",
        resolvedPath: binary,
        detail: `codex --version failed: ${(ver.stderr || ver.stdout || ver.error?.message || "non-zero exit").trim()}`,
        effectiveModel,
        effectiveModelSource,
        effectiveEffort,
        effectiveEffortSource,
      };
    }

    const synced = syncCodexWorkerProfile({
      profileBaseName: "vc-worker",
      codexHome: ctx?.codexHome,
      memories: false,
      omitSkillDescriptions: true,
      approvalPolicy: "never",
    });
    const versionLine = (ver.stdout || ver.stderr || "codex").trim().split(/\r?\n/)[0] ?? "codex";
    return {
      available: true,
      status: "ready",
      resolvedPath: binary,
      effectiveModel,
      effectiveModelSource,
      effectiveEffort,
      effectiveEffortSource,
      profileName: synced.profileName,
      disabledUserMcps: synced.disabledUserMcps,
      detail: `${versionLine} ready (${effectiveModel}, effort=${effectiveEffort}); profile '${synced.profileName}' (${synced.disabledUserMcps}/${meta.mcpServers.length} user MCPs disabled).`,
    };
  },
};
