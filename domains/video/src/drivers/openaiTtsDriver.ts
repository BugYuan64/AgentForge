import fs from "node:fs";
import path from "node:path";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolDriverSlotConfig,
  type ToolInvokeRequest,
  type ToolProbeReport,
  type ToolVerifyInput,
} from "../../../../platform/plugins/toolDriver.js";
import { audioArtifactExtensions, getTtsSynthesisInput } from "./edgeTtsDriver.js";
import {
  type MediaToolProbeContext,
  resolveMediaToolProbe,
  verifyMediaArtifacts,
} from "./manimDriver.js";

function resolveOpenAiTtsEnvNames(slot?: ToolDriverSlotConfig) {
  const extra = slot as
    | (ToolDriverSlotConfig & { baseUrlEnv?: string; apiKeyEnv?: string; modelEnv?: string })
    | undefined;
  return {
    baseUrlEnv: extra?.baseUrlEnv?.trim() || "VIDEOCREATOR_TTS_BASE_URL",
    apiKeyEnv: extra?.apiKeyEnv?.trim() || "VIDEOCREATOR_TTS_API_KEY",
    modelEnv: extra?.modelEnv?.trim() || "VIDEOCREATOR_TTS_MODEL",
  };
}

export const openaiTtsToolDriver = {
  id: "openai-tts",
  pool: "audioTools",
  category: "tts",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "audio-tts-captions" }],

  getCompatProfile(probe) {
    return {
      transport: "http_api" as const,
      version: probe.version,
      capabilities: probe.available ? ["synthesize"] : [],
    };
  },

  probe(
    slotOrContext?: ToolDriverSlotConfig | MediaToolProbeContext,
    ctx?: MediaToolProbeContext,
  ): ToolProbeReport {
    const { slot, context } = resolveMediaToolProbe(slotOrContext, ctx);
    const disabled = isToolDisabled("openai-tts");
    if (!context?.ignoreDisabled && (disabled || slot?.enabled === false)) {
      return {
        toolId: "openai-tts",
        available: false,
        status: "disabled",
        detail: "Tool 'openai-tts' is disabled in the plugin registry (enabled: false).",
      };
    }
    const env = context?.env ?? process.env;
    const { baseUrlEnv, apiKeyEnv } = resolveOpenAiTtsEnvNames(slot);
    const hasKey = Boolean(env[apiKeyEnv]?.trim() || env.OPENAI_API_KEY?.trim());
    const hasUrl = Boolean(env[baseUrlEnv]?.trim() || env.OPENAI_API_KEY?.trim());
    const available = hasKey && hasUrl;
    return {
      toolId: "openai-tts",
      available,
      status: available ? "ready" : "blocked",
      detail: available
        ? `OpenAI-compatible TTS configured via env (${baseUrlEnv} / ${apiKeyEnv}).`
        : `Optional: set ${baseUrlEnv} and ${apiKeyEnv} (or OPENAI_API_KEY) in .env.`,
    };
  },

  async invoke(slot: ToolDriverSlotConfig | undefined, req: ToolInvokeRequest) {
    if (slot?.enabled === false || isToolDisabled("openai-tts")) {
      throw new ResourceDisabledError("audioTools", "openai-tts");
    }
    const { args, text, outputPath, timeoutMs } = getTtsSynthesisInput(req, "openai-tts");
    const env = req.env ?? process.env;
    const { baseUrlEnv, apiKeyEnv, modelEnv } = resolveOpenAiTtsEnvNames(slot);
    const apiKey = env[apiKeyEnv]?.trim() || env.OPENAI_API_KEY?.trim();
    if (!apiKey) {
      throw new Error(`Missing TTS API key in env (${apiKeyEnv} or OPENAI_API_KEY).`);
    }
    const baseUrl = (
      env[baseUrlEnv]?.trim() ||
      env.OPENAI_BASE_URL?.trim() ||
      "https://api.openai.com/v1"
    ).replace(/\/+$/, "");
    const model =
      (typeof args.model === "string" && args.model.trim()) ||
      env[modelEnv]?.trim() ||
      "gpt-4o-mini-tts";
    const voice = (typeof args.voice === "string" && args.voice.trim()) || "alloy";
    const responseFormat =
      typeof args.responseFormat === "string" && args.responseFormat.trim()
        ? args.responseFormat.trim()
        : "wav";
    const body: Record<string, unknown> = {
      model,
      voice,
      input: text,
      response_format: responseFormat,
    };
    if (typeof args.instructions === "string" && args.instructions.trim()) {
      body.instructions = args.instructions.trim();
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${baseUrl}/audio/speech`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: req.signal ?? controller.signal,
      });
      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new Error(`openai-tts HTTP ${response.status}: ${errText.slice(0, 300)}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.promises.writeFile(outputPath, bytes);
      return { ok: true, stdout: "", stderr: "", exitCode: 0, outputPaths: [outputPath] };
    } finally {
      clearTimeout(timer);
    }
  },

  verifyArtifact(input: ToolVerifyInput | string) {
    return verifyMediaArtifacts(input, audioArtifactExtensions);
  },
} satisfies ToolDriverPlugin & { readonly category: "tts" };

if (!defaultToolDriverRegistry.has(openaiTtsToolDriver.id)) {
  defaultToolDriverRegistry.register(openaiTtsToolDriver);
}
