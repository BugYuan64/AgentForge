import fs from "node:fs";
import path from "node:path";
import { classifyUpstreamWorkerFailure } from "../circuitBreaker.js";
import {
  extractJsonObject,
  normalizeExecutorModel,
  type RoleExecutorPlugin,
  type RoleExecutorRuntimeDef,
} from "../executorPlugin.js";

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function resolveApiCredentials(def: Pick<RoleExecutorRuntimeDef, "apiBaseUrl" | "apiKeyEnv">): {
  envName?: string;
  key?: string;
  baseUrl: string;
  anthropic: boolean;
} {
  const candidates = [
    ...(def.apiKeyEnv?.trim() ? [def.apiKeyEnv.trim()] : []),
    "AGENTFORGE_API_KEY",
    "VIDEOCREATOR_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
  ];
  let envName: string | undefined;
  let key: string | undefined;
  for (const name of candidates) {
    const val = process.env[name]?.trim();
    if (val) {
      envName = name;
      key = val;
      break;
    }
  }
  const anthropic = envName === "ANTHROPIC_API_KEY";
  const baseUrl = normalizeBaseUrl(
    def.apiBaseUrl?.trim() ||
      process.env.AGENTFORGE_API_BASE_URL?.trim() ||
      process.env.VIDEOCREATOR_API_BASE_URL?.trim() ||
      (anthropic
        ? "https://api.anthropic.com/v1"
        : process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1"),
  );
  return { envName, key, baseUrl, anthropic };
}

function imageMime(filePath: string): string | undefined {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return undefined;
}

function extractUsage(usage: unknown) {
  const obj =
    usage && typeof usage === "object" && !Array.isArray(usage)
      ? (usage as Record<string, unknown>)
      : undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);
  const promptDetails =
    obj?.prompt_tokens_details && typeof obj.prompt_tokens_details === "object"
      ? (obj.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const completionDetails =
    obj?.completion_tokens_details && typeof obj.completion_tokens_details === "object"
      ? (obj.completion_tokens_details as Record<string, unknown>)
      : undefined;
  return {
    inputTokens: num(obj?.prompt_tokens ?? obj?.input_tokens),
    cachedInputTokens: num(promptDetails?.cached_tokens ?? obj?.cache_read_input_tokens),
    outputTokens: num(obj?.completion_tokens ?? obj?.output_tokens),
    reasoningTokens: num(completionDetails?.reasoning_tokens ?? obj?.reasoning_tokens),
  };
}

export const builtinApiExecutorPlugin: RoleExecutorPlugin = {
  kind: "builtin_api",
  supportsMultimodal: true,
  supportsZeroMcp: true,
  supportsStructuredJson: true,

  async executeDirect(req) {
    const creds = resolveApiCredentials(req.def);
    if (!creds.key) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr:
          "Missing API key (set AGENTFORGE_API_KEY, VIDEOCREATOR_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY).",
        error: "API key missing for builtin_api executor.",
      };
    }
    const model =
      normalizeExecutorModel(req.model ?? req.def.model) ??
      process.env.AGENTFORGE_API_MODEL?.trim() ??
      process.env.VIDEOCREATOR_API_MODEL?.trim() ??
      (creds.anthropic ? "claude-sonnet-4-6" : "gpt-4o-mini");

    const rawImages: Array<{ mime: string; b64: string }> = [];
    for (const rawPath of req.attachments ?? []) {
      const resolved = path.resolve(rawPath);
      const mime = imageMime(resolved);
      if (!mime || !fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
      rawImages.push({ mime, b64: fs.readFileSync(resolved).toString("base64") });
    }

    const useAnthropicProtocol = creds.anthropic || /anthropic\.com/i.test(creds.baseUrl);
    if (useAnthropicProtocol) {
      const anthropicContent: Array<Record<string, unknown>> = [
        { type: "text", text: req.prompt },
        ...rawImages.map(({ mime, b64 }) => ({
          type: "image",
          source: { type: "base64", media_type: mime, data: b64 },
        })),
      ];
      const response = await fetch(`${creds.baseUrl}/messages`, {
        method: "POST",
        headers: {
          "x-api-key": creds.key,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          messages: [{ role: "user", content: anthropicContent }],
        }),
        signal: req.signal,
      });
      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        const detail = `HTTP ${response.status} ${errBody.slice(0, 400)}`.trim();
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: detail,
          error: `builtin_api Anthropic messages failed (${detail})`,
        };
      }
      const payload = (await response.json()) as {
        content?: Array<{ type?: string; text?: string }>;
        usage?: unknown;
      };
      const text = (payload.content ?? [])
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text!.trim())
        .join("\n")
        .trim();
      return {
        ok: true,
        exitCode: 0,
        stdout: text,
        text,
        json: extractJsonObject(text),
        tokenUsage: extractUsage(payload.usage),
      };
    }

    const imageParts: Array<Record<string, unknown>> = rawImages.map(({ mime, b64 }) => ({
      type: "image_url",
      image_url: { url: `data:${mime};base64,${b64}` },
    }));

    const userContent =
      imageParts.length > 0 ? [{ type: "text", text: req.prompt }, ...imageParts] : req.prompt;

    const response = await fetch(`${creds.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${creds.key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: userContent }],
      }),
      signal: req.signal,
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      const detail = `HTTP ${response.status} ${errBody.slice(0, 400)}`.trim();
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: detail,
        error: `builtin_api completion failed (${detail})`,
      };
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: unknown;
    };
    const rawContent = payload.choices?.[0]?.message?.content;
    const text =
      typeof rawContent === "string" ? rawContent.trim() : JSON.stringify(rawContent ?? {});
    const json = typeof rawContent === "string" ? extractJsonObject(text) : rawContent;
    return {
      ok: true,
      exitCode: 0,
      stdout: text,
      text,
      json,
      tokenUsage: extractUsage(payload.usage),
    };
  },

  parseOutput({ stdout }) {
    const trimmed = stdout.trim();
    return { text: trimmed, json: extractJsonObject(trimmed), rawStdout: stdout };
  },

  classifyError({ stdout, stderr, exitCode }) {
    const text = `${stderr}\n${stdout}`.trim();
    if (!text && exitCode === 0) return null;
    const classified = classifyUpstreamWorkerFailure(text);
    return classified.shouldTripCircuit ? classified : null;
  },

  async probe(def) {
    const creds = resolveApiCredentials(def);
    const effectiveModel =
      normalizeExecutorModel(def.model) ??
      process.env.AGENTFORGE_API_MODEL?.trim() ??
      process.env.VIDEOCREATOR_API_MODEL?.trim() ??
      (creds.anthropic ? "claude-sonnet-4-6" : "gpt-4o-mini");
    if (!creds.key) {
      return {
        available: false,
        status: "blocked",
        detail: `API key missing (${def.apiKeyEnv ?? "AGENTFORGE_API_KEY / VIDEOCREATOR_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY"}).`,
        effectiveModel,
        effectiveModelSource: normalizeExecutorModel(def.model) ? "plugin_config" : "builtin",
        effectiveEffort: "default",
        effectiveEffortSource: "builtin",
        fallbackHint: "Set API key in .env or switch to an available CLI executor.",
      };
    }
    return {
      available: true,
      status: "ready",
      effectiveModel,
      effectiveModelSource: normalizeExecutorModel(def.model) ? "plugin_config" : "env",
      effectiveEffort: "default",
      effectiveEffortSource: "builtin",
      detail: `API key configured via ${creds.envName} (${effectiveModel}).`,
    };
  },
};
