import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  isToolDisabled,
  ResourceDisabledError,
  resolveRuntimeToolCommand,
} from "../../../../platform/config/runtimeContext.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolDriverSlotConfig,
  type ToolInvokeRequest,
  type ToolProbeReport,
  type ToolVerifyInput,
} from "../../../../platform/plugins/toolDriver.js";
import {
  type MediaToolProbeContext,
  resolveMediaToolProbe,
  verifyMediaArtifacts,
} from "./manimDriver.js";

const execFileAsync = promisify(execFile);
export const audioArtifactExtensions = [".mp3", ".wav", ".ogg", ".opus"];

export function getTtsSynthesisInput(req: ToolInvokeRequest, toolId: string) {
  if (req.action !== "synthesize") throw new Error(`Unsupported ${toolId} action '${req.action}'.`);
  const args = req.args;
  if (
    typeof args?.text !== "string" ||
    !args.text.trim() ||
    typeof args.outputPath !== "string" ||
    !args.outputPath.trim()
  ) {
    throw new Error(`${toolId} synthesize requires text and outputPath.`);
  }
  const cwd = path.resolve(req.cwd ?? req.repoRoot ?? process.cwd());
  return {
    args,
    text: args.text,
    outputPath: path.resolve(cwd, args.outputPath),
    cwd,
    timeoutMs: req.timeoutMs ?? (typeof args.timeoutMs === "number" ? args.timeoutMs : 60_000),
  };
}

export const edgeTtsToolDriver = {
  id: "edge-tts",
  pool: "audioTools",
  category: "tts",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "audio-tts-captions" }],

  getCompatProfile(probe) {
    return {
      transport: "local_binary" as const,
      version: probe.version,
      capabilities: probe.available ? ["synthesize"] : [],
    };
  },

  probe(
    slotOrContext?: ToolDriverSlotConfig | MediaToolProbeContext,
    ctx?: MediaToolProbeContext,
  ): ToolProbeReport {
    const { slot, context } = resolveMediaToolProbe(slotOrContext, ctx);
    const disabled = isToolDisabled("edge-tts");
    if (!context?.ignoreDisabled && (slot?.enabled === false || disabled)) {
      return {
        toolId: "edge-tts",
        available: false,
        status: "disabled",
        detail: "Tool 'edge-tts' is disabled in the plugin registry (enabled: false).",
      };
    }
    const command =
      context?.commandOverride ??
      slot?.command ??
      (disabled ? "edge-tts" : resolveRuntimeToolCommand("edge-tts", "edge-tts"));
    const res = spawnSync(command, ["--version"], {
      encoding: "utf8",
      env: { ...(context?.env ?? process.env), PYTHONDONTWRITEBYTECODE: "1" },
      windowsHide: true,
      timeout: 5_000,
    });
    const available = !res.error && res.status === 0;
    return {
      toolId: "edge-tts",
      available,
      status: available ? "ready" : "blocked",
      resolvedPath: command,
      version: available ? (res.stdout || res.stderr).trim().split(/\r?\n/, 1)[0] : undefined,
      detail: available ? "Edge-TTS is ready." : "Edge-TTS executable missing or --version failed.",
    };
  },

  async invoke(slot: ToolDriverSlotConfig | undefined, req: ToolInvokeRequest) {
    if (slot?.enabled === false || isToolDisabled("edge-tts")) {
      throw new ResourceDisabledError("audioTools", "edge-tts");
    }
    const { args, text, outputPath, cwd, timeoutMs } = getTtsSynthesisInput(req, "edge-tts");
    const voice = typeof args.voice === "string" ? args.voice : "zh-CN-XiaoxiaoNeural";
    const cliArgs = ["--text", text, "--voice", voice, "--write-media", outputPath];
    if (typeof args.rate === "string") cliArgs.push(`--rate=${args.rate}`);
    if (typeof args.pitch === "string") cliArgs.push(`--pitch=${args.pitch}`);
    const command = slot?.command ?? resolveRuntimeToolCommand("edge-tts", "edge-tts");
    await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
    const { stdout, stderr } = await execFileAsync(command, cliArgs, {
      cwd,
      env: { ...(req.env ?? process.env), PYTHONDONTWRITEBYTECODE: "1" },
      windowsHide: true,
      timeout: timeoutMs,
      encoding: "utf8",
      signal: req.signal,
    });
    return { ok: true, stdout, stderr, exitCode: 0, outputPaths: [outputPath] };
  },

  verifyArtifact(input: ToolVerifyInput | string) {
    return verifyMediaArtifacts(input, audioArtifactExtensions);
  },
} satisfies ToolDriverPlugin & { readonly category: "tts" };

if (!defaultToolDriverRegistry.has(edgeTtsToolDriver.id)) {
  defaultToolDriverRegistry.register(edgeTtsToolDriver);
}
