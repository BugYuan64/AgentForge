import { extractJsonObject, type RoleExecutorPlugin } from "../plugin.js";

const KIND = "deterministic_local";
const MODEL = "deterministic-local";

/**
 * Deterministic local fallback plugin.
 * Strictly declares `supportsMultimodal: false` so visual review hard gates
 * never mistake deterministic fallbacks for pixel-verified visual inspection.
 */
export const deterministicLocalExecutorPlugin: RoleExecutorPlugin = {
  kind: KIND,
  supportsMultimodal: false,
  supportsZeroMcp: true,
  supportsStructuredJson: true,
  supportsShell: false,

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

  listModels(def) {
    return {
      executorId: def.id,
      kind: KIND,
      available: true,
      defaultModel: MODEL,
      defaultModelSource: "builtin",
      defaultEffort: "none",
      defaultEffortSource: "builtin",
      models: [{ id: MODEL, modelFamily: "deterministic", supportsMultimodal: false }],
    };
  },

  validateModel(_def, modelId) {
    const availableModels = [MODEL];
    if (modelId !== MODEL) {
      return {
        ok: false,
        supportsMultimodal: false,
        detail: "The deterministic local executor only supports 'deterministic-local'.",
        availableModels,
      };
    }
    return {
      ok: true,
      normalizedModel: MODEL,
      modelFamily: "deterministic",
      supportsMultimodal: false,
      detail: "Model 'deterministic-local' accepted by the deterministic local executor.",
      availableModels,
    };
  },

  async probe() {
    return {
      available: true,
      status: "ready",
      detail: "Deterministic local fallback executor is always available.",
      effectiveModel: MODEL,
      effectiveModelSource: "builtin",
      effectiveEffort: "none",
      effectiveEffortSource: "builtin",
      availableModels: [MODEL],
    };
  },
};
