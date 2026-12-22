import { extractJsonObject, type RoleExecutorPlugin } from "../executorPlugin.js";

/**
 * Deterministic local fallback plugin.
 * Strictly declares `supportsMultimodal: false` so visual review hard gates
 * never mistake deterministic fallbacks for pixel-verified visual inspection.
 */
export const deterministicLocalExecutorPlugin: RoleExecutorPlugin = {
  kind: "deterministic_local",
  supportsMultimodal: false,
  supportsZeroMcp: true,
  supportsStructuredJson: true,

  async executeDirect(req) {
    const payload = { deterministic: true, executorId: req.executorId };
    const stdout = JSON.stringify(payload);
    return {
      ok: true,
      exitCode: 0,
      stdout,
      text: stdout,
      json: payload,
    };
  },

  parseOutput({ stdout }) {
    const trimmed = stdout.trim();
    return { text: trimmed, json: extractJsonObject(trimmed), rawStdout: stdout };
  },

  classifyError() {
    return null;
  },

  async probe() {
    return {
      available: true,
      status: "ready",
      detail: "Deterministic local fallback executor is always available.",
      effectiveModel: "deterministic-local",
      effectiveModelSource: "builtin",
      effectiveEffort: "none",
      effectiveEffortSource: "builtin",
    };
  },
};
