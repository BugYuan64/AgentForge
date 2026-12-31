import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  getActiveToolConfig,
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
import { audioArtifactExtensions, getTtsSynthesisInput } from "./edgeTtsDriver.js";
import {
  type MediaToolProbeContext,
  resolveMediaToolProbe,
  verifyMediaArtifacts,
} from "./manimDriver.js";

const execFileAsync = promisify(execFile);

function resolveKokoroScriptPath(slot?: ToolDriverSlotConfig, repoRoot?: string): string {
  const root = repoRoot ? path.resolve(repoRoot) : process.cwd();
  const active = getActiveToolConfig("kokoro-local");
  const args = slot?.args?.length ? slot.args : (active?.args ?? []);
  const pyArg = args.find((entry) => /\.py$/i.test(entry));
  if (pyArg) {
    return path.isAbsolute(pyArg) ? pyArg : path.resolve(root, pyArg);
  }
  return path.resolve(root, "domains/video/tools/kokoro_tts.py");
}

export const kokoroToolDriver = {
  id: "kokoro-local",
  pool: "audioTools",
  category: "tts",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "audio-tts-captions" }],

  getCompatProfile(probe) {
    return {
      transport: "local_binary" as const,
      version: probe.version,
      capabilities: probe.available ? ["synthesize", "caption_sidecar"] : [],
    };
  },

  probe(
    slotOrContext?: ToolDriverSlotConfig | MediaToolProbeContext,
    ctx?: MediaToolProbeContext,
  ): ToolProbeReport {
    const { slot, context } = resolveMediaToolProbe(slotOrContext, ctx);
    const disabled = isToolDisabled("kokoro-local");
    if (!context?.ignoreDisabled && (disabled || slot?.enabled === false)) {
      return {
        toolId: "kokoro-local",
        available: false,
        status: "disabled",
        detail: "Tool 'kokoro-local' is disabled in the plugin registry (enabled: false).",
      };
    }
    const scriptPath = resolveKokoroScriptPath(slot, context?.repoRoot);
    if (!fs.existsSync(scriptPath)) {
      return {
        toolId: "kokoro-local",
        available: false,
        status: "blocked",
        detail: `Kokoro TTS script not found: ${scriptPath}`,
      };
    }
    const active = getActiveToolConfig("kokoro-local");
    const command =
      context?.commandOverride ??
      slot?.command ??
      active?.command ??
      (disabled ? "python" : resolveRuntimeToolCommand("kokoro-local", "python"));
    const res = spawnSync(command, [scriptPath, "--probe"], {
      encoding: "utf8",
      env: { ...(context?.env ?? process.env), PYTHONDONTWRITEBYTECODE: "1" },
      windowsHide: true,
      timeout: 8_000,
    });
    const available = !res.error && res.status === 0;
    const summary = (res.stdout || res.stderr || "").trim().split(/\r?\n/, 1)[0];
    return {
      toolId: "kokoro-local",
      available,
      status: available ? "ready" : "blocked",
      resolvedPath: command,
      version: available ? summary || undefined : undefined,
      detail: available
        ? `Kokoro local TTS ready: ${summary || scriptPath}`
        : `Kokoro local TTS probe failed: ${summary || `exit ${res.status ?? "error"}`}`,
    };
  },

  async invoke(slot: ToolDriverSlotConfig | undefined, req: ToolInvokeRequest) {
    if (slot?.enabled === false || isToolDisabled("kokoro-local")) {
      throw new ResourceDisabledError("audioTools", "kokoro-local");
    }
    const { args, text, outputPath, cwd, timeoutMs } = getTtsSynthesisInput(req, "kokoro-local");
    const scriptPath = resolveKokoroScriptPath(slot, req.repoRoot);
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`Kokoro TTS script not found: ${scriptPath}`);
    }
    const active = getActiveToolConfig("kokoro-local");
    const command =
      slot?.command ?? active?.command ?? resolveRuntimeToolCommand("kokoro-local", "python");
    const cliArgs = [scriptPath, "--text", text, "--output", outputPath];
    if (typeof args.voice === "string" && args.voice.trim()) {
      cliArgs.push("--voice", args.voice.trim());
    }
    if (typeof args.speed === "number" && Number.isFinite(args.speed)) {
      cliArgs.push("--speed", String(args.speed));
    }
    if (typeof args.captionsOutput === "string" && args.captionsOutput.trim()) {
      cliArgs.push("--captions-output", path.resolve(cwd, args.captionsOutput.trim()));
    }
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

if (!defaultToolDriverRegistry.has(kokoroToolDriver.id)) {
  defaultToolDriverRegistry.register(kokoroToolDriver);
}
