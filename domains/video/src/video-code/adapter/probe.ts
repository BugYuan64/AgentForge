import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  findBrowserExecutable,
  resolveCommandOnPath,
} from "../../../../../platform/config/envCheck.js";
import {
  getActiveToolConfig,
  isToolDisabled,
  resolveRuntimeToolCommand,
} from "../../../../../platform/config/index.js";
import type {
  AdapterEnvironmentProbe,
  AdapterProbeOptions,
  AdapterToolProbe,
  CapabilityDeclaration,
} from "../../../../../platform/contracts/index.js";
import { buildSafeSpawnInvocation } from "../../../../../platform/core/processUtils.js";
import { defaultToolDriverRegistry } from "../../../../../platform/plugins/toolDriver.js";
import { defaultImageProviderRegistry } from "../../image/imageProviderRegistry.js";
import { buildDefaultPluginRegistry } from "../../shared/pluginRegistry.js";
import type { VideoAdapterDeps } from "./shared.js";

export function probeChromium(): AdapterToolProbe {
  if (isToolDisabled("chromium")) {
    return {
      toolId: "chromium",
      available: false,
      required: false,
      detail: "Resource 'chromium' is disabled in plugin registry (enabled: false)",
    };
  }
  const configured = resolveRuntimeToolCommand("chromium", "");
  const resolvedPath =
    (configured
      ? path.isAbsolute(configured)
        ? fs.statSync(configured, { throwIfNoEntry: false })?.isFile()
          ? configured
          : undefined
        : resolveCommandOnPath(configured)
      : undefined) ?? findBrowserExecutable();
  return {
    toolId: "chromium",
    available: Boolean(resolvedPath),
    required: false,
    resolvedPath,
    detail: resolvedPath
      ? `Browser executable ready at ${resolvedPath}`
      : "No Chromium/Chrome executable found",
  };
}

export function probeOptionalBinary(toolId: string, defaultCmd: string): AdapterToolProbe {
  if (isToolDisabled(toolId)) {
    return {
      toolId,
      available: false,
      required: false,
      detail: `Resource '${toolId}' is disabled in plugin registry (enabled: false)`,
    };
  }
  const command = resolveRuntimeToolCommand(toolId, "");
  if (!command) {
    return {
      toolId,
      available: false,
      required: false,
      detail: `Optional tool '${toolId}' is disabled or not configured`,
    };
  }
  const resolvedPath = path.isAbsolute(command)
    ? fs.statSync(command, { throwIfNoEntry: false })?.isFile()
      ? command
      : undefined
    : resolveCommandOnPath(command || defaultCmd);
  return {
    toolId,
    available: Boolean(resolvedPath),
    required: false,
    resolvedPath,
    detail: resolvedPath
      ? `${toolId} resolved at ${resolvedPath}`
      : `${toolId} command '${command}' not found`,
  };
}

export function probeOpenAiTts(): AdapterToolProbe {
  if (isToolDisabled("openai-tts")) {
    return {
      toolId: "openai-tts",
      available: false,
      required: false,
      detail: "Resource 'openai-tts' is disabled in plugin registry (enabled: false)",
    };
  }
  const slot = getActiveToolConfig("openai-tts");
  const hasBase = Boolean(slot?.baseUrlEnv && process.env[slot.baseUrlEnv]?.trim());
  const hasKey = Boolean(slot?.apiKeyEnv && process.env[slot.apiKeyEnv]?.trim());
  const available = Boolean(slot?.enabled && hasBase && hasKey);
  return {
    toolId: "openai-tts",
    available,
    required: false,
    detail: available
      ? "OpenAI-compatible cloud TTS env configured"
      : "Optional cloud TTS endpoint not configured or disabled",
  };
}

export function probeTool(toolId: "ffmpeg" | "ffprobe"): AdapterToolProbe {
  if (isToolDisabled(toolId)) {
    return {
      toolId,
      available: false,
      required: true,
      detail: `Resource '${toolId}' is disabled in plugin registry (enabled: false)`,
    };
  }
  const command = resolveRuntimeToolCommand(toolId, toolId);
  const result = spawnSync(command, ["-version"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  const available = result.status === 0 && !result.error;
  const banner = result.stdout?.split(/\r?\n/, 1)[0]?.trim();
  return {
    toolId,
    available,
    required: true,
    resolvedPath: path.isAbsolute(command) ? command : resolveCommandOnPath(command),
    version: available ? banner?.match(/^\S+ version (\S+)/)?.[1] : undefined,
    detail: available
      ? banner || `${toolId} -version succeeded`
      : (result.error?.message ?? result.stderr?.trim()) ||
        `${toolId} exited with ${result.status}`,
  };
}

export function videoAdapterCapabilities(adapterId = "video"): CapabilityDeclaration[] {
  const workspaceKind = "video" as const;
  const declare = (
    capability: string,
    description: string,
    outputKinds: string[],
    requiredTools: string[],
    optionalTools: string[] = [],
    mutatesWorkspace = false,
  ): CapabilityDeclaration => ({
    capability,
    adapterId,
    workspaceKind,
    description,
    outputKinds,
    requiredTools,
    optionalTools,
    mutatesWorkspace,
    requiredWriteClaims: [],
    supportsWorkers: false,
  });
  return [
    declare(
      "video.generate_clip_ffmpeg",
      "Encode a color, test pattern, title, or staged media clip.",
      ["video_clip"],
      ["ffmpeg"],
    ),
    declare(
      "video.compose_ffmpeg",
      "Concatenate ordered clips into an MP4 with stereo AAC.",
      ["video_mp4"],
      ["ffmpeg"],
      ["ffprobe"],
    ),
    declare(
      "video.render_still",
      "Render a PNG frame from a VideoCreator shot.",
      ["image_png"],
      ["chromium"],
    ),
    declare(
      "video.render_shot",
      "Render a VideoCreator shot preview MP4.",
      ["video_clip"],
      ["chromium"],
      ["ffmpeg"],
    ),
    declare(
      "video.render_final",
      "Render the full VideoCreator storyboard to MP4.",
      ["video_mp4"],
      ["chromium"],
      ["ffmpeg"],
    ),
    declare(
      "video.verify_qc",
      "Check video against a storyboard and stage the QC report.",
      ["qc_report"],
      ["ffmpeg", "ffprobe"],
    ),
    declare(
      "video.import_model_showcase",
      "Import a GLB, bind a 3D showcase shot, and stage its manifest and optional render.",
      ["scene_manifest", "image_png", "video_clip"],
      [],
      ["chromium", "ffmpeg"],
      true,
    ),
    declare(
      "video.analyze_audio",
      "Deterministically analyze an audio track for BPM, beatFrames, dropFrames, and silenceRanges.",
      ["audio_analysis_json"],
      ["ffmpeg", "ffprobe"],
    ),
    declare(
      "video.render_manim",
      "Render a verified catalog Manim mathematical animation clip to MP4.",
      ["video_clip"],
      ["manim"],
      ["ffmpeg", "ffprobe"],
    ),
    declare(
      "image.generate_reference",
      "Generate or import a scene/style reference plate through an enabled independent imageProvider.",
      ["image_png"],
      [],
    ),
    declare(
      "audio.tts_synthesize",
      "Synthesize voiceover narration and optional word-level captions through an enabled independent TTS provider.",
      ["audio_wav", "captions"],
      [],
      ["edge-tts", "kokoro-local", "openai-tts"],
    ),
    declare(
      "video.bind_clip",
      "Verify a staged video clip, import it as an immutable video asset, and bind it to a video_clip storyboard shot.",
      ["video_clip", "scene_manifest"],
      [],
      ["ffprobe"],
      true,
    ),
    declare(
      "video.analyze_reference",
      "Decompose a reference video into scdet segments, isolated keyframes, contact sheet, and audio BPM/beats (optional ASR).",
      ["reference_breakdown", "image_png"],
      ["ffmpeg", "ffprobe"],
      ["asr-whisper"],
    ),
    declare(
      "video.compare_sequence",
      "Compare a candidate video sequence against a reference video or breakdown JSON and render a comparison strip.",
      ["sequence_compare_report", "image_png"],
      ["ffmpeg", "ffprobe"],
    ),
  ];
}

export function probeVideoEnvironment(
  deps: VideoAdapterDeps,
  adapterId: string,
  options?: AdapterProbeOptions,
): AdapterEnvironmentProbe {
  const requested = options?.requiredTools?.length ? new Set(options.requiredTools) : undefined;
  const include = (toolId: string) => !requested || requested.has(toolId);
  const requiredTools = (["ffmpeg", "ffprobe"] as const)
    .filter((id) => include(id))
    .map((id) => probeTool(id));
  const optionalTools: AdapterToolProbe[] = [];
  if (include("chromium")) optionalTools.push(probeChromium());
  if (include("manim")) optionalTools.push(probeOptionalBinary("manim", "manim"));
  if (include("edge-tts")) optionalTools.push(probeOptionalBinary("edge-tts", "edge-tts"));
  if (include("kokoro-local")) {
    if (isToolDisabled("kokoro-local")) {
      optionalTools.push({
        toolId: "kokoro-local",
        available: false,
        required: false,
        detail: "Resource 'kokoro-local' is disabled in plugin registry (enabled: false)",
      });
    } else {
      const scriptPath = path.join(deps.repoRoot, "domains/video/tools/kokoro_tts.py");
      const pyCmd = resolveRuntimeToolCommand("kokoro-local", "python");
      if (!fs.statSync(scriptPath, { throwIfNoEntry: false })?.isFile()) {
        optionalTools.push({
          toolId: "kokoro-local",
          available: false,
          required: false,
          detail: "Kokoro TTS script 'domains/video/tools/kokoro_tts.py' not found.",
        });
      } else {
        const inv = buildSafeSpawnInvocation(pyCmd, [scriptPath, "--probe"]);
        const res = spawnSync(inv.command, inv.args, {
          encoding: "utf8",
          windowsHide: true,
          windowsVerbatimArguments: inv.windowsVerbatimArguments,
          timeout: 8_000,
        });
        optionalTools.push({
          toolId: "kokoro-local",
          available: !res.error && res.status === 0,
          required: false,
          resolvedPath: pyCmd,
          detail:
            !res.error && res.status === 0
              ? res.stdout.trim().split(/\r?\n/, 1)[0] || "kokoro-local ready"
              : (
                  res.stderr.trim() ||
                  res.stdout.trim() ||
                  res.error?.message ||
                  "kokoro-local unavailable"
                ).slice(0, 200),
        });
      }
    }
  }
  if (include("openai-tts")) optionalTools.push(probeOpenAiTts());
  for (const driverId of ["asr-whisper", "imagemagick", "sox"] as const) {
    if (!requested?.has(driverId)) continue;
    const driver = defaultToolDriverRegistry.get(driverId);
    if (!driver) continue;
    const probed = driver.probe(undefined, { repoRoot: deps.repoRoot });
    if (!("then" in probed)) {
      optionalTools.push({
        toolId: driverId,
        available: probed.available,
        required: false,
        resolvedPath: probed.resolvedPath,
        detail: probed.detail,
      });
    }
  }

  const imageRegistry = deps.imageProviderRegistry ?? defaultImageProviderRegistry;
  const regConfig = deps.getPluginRegistryConfig?.() ?? buildDefaultPluginRegistry(deps.repoRoot);
  for (const imgProvider of regConfig.imageProviders) {
    if (
      imgProvider.kind === "external_brain_agent" ||
      imgProvider.kind === "external_agent_import"
    ) {
      continue;
    }
    if (!include(imgProvider.id)) continue;
    const probed = imageRegistry.probeProvider(imgProvider, regConfig);
    optionalTools.push({
      toolId: imgProvider.id,
      available: probed.available,
      required: false,
      resolvedPath: probed.resolvedCommand,
      detail: probed.detail,
    });
  }

  const tools = [...requiredTools, ...optionalTools];
  return {
    adapterId,
    workspaceKind: "video",
    available: requiredTools.every((tool) => tool.available),
    tools,
    capabilities: videoAdapterCapabilities(adapterId),
    notes:
      "FFmpeg/FFprobe checked with -version; Chromium, optional Manim, TTS, and independent image providers probed cleanly with scoped requiredTools filtering.",
  };
}
