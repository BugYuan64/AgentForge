import fs from "node:fs";
import path from "node:path";
import {
  findBrowserExecutable,
  findGodotTemplateVersions,
  resolveCommandOnPath,
} from "../../../platform/config/envCheck.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverSlotConfig,
  type ToolProbeContext,
  type ToolProbeReport,
} from "../../../platform/plugins/toolDriver.js";
import {
  RESOURCE_CATEGORY_TAGS,
  type ResourceAdapterPlugin,
  type ResourceBindingKind,
  type ResourcePoolEntry,
  type ResourceTag,
} from "../../../platform/resources/contracts.js";

function toDriverSlot(entry: ResourcePoolEntry): ToolDriverSlotConfig {
  const b = entry.binding;
  return {
    id: entry.id,
    enabled: entry.enabled,
    command: "command" in b ? b.command : b.kind === "fs_pack" ? b.rootPath : undefined,
    args: "args" in b ? b.args : undefined,
    transport: b.kind === "companion_mcp" ? b.transport : undefined,
    url: b.kind === "companion_mcp" ? b.url : undefined,
    env: "env" in b ? b.env : undefined,
    passEnv: "passEnv" in b ? b.passEnv : undefined,
    probeArgs: "probeArgs" in b ? b.probeArgs : undefined,
    notes: entry.notes,
  };
}

function resolveCommand(command: string | undefined): string | undefined {
  const trimmed = command?.trim();
  if (!trimmed) return undefined;
  if (path.isAbsolute(trimmed)) {
    return fs.statSync(trimmed, { throwIfNoEntry: false })?.isFile() ? trimmed : undefined;
  }
  return resolveCommandOnPath(trimmed);
}

function makeToolAdapter(spec: {
  adapterId: string;
  driverId: string;
  name: string;
  bindingKind: ResourceBindingKind;
  canonicalTags: readonly ResourceTag[];
  defaultCommand?: string;
  licenseBoundary?: "external_gpl_process" | "standard";
  customProbe?: (entry: ResourcePoolEntry, ctx: ToolProbeContext) => ToolProbeReport;
}): ResourceAdapterPlugin {
  return {
    adapterId: spec.adapterId,
    name: spec.name,
    bindingKind: spec.bindingKind,
    canonicalTags: spec.canonicalTags,
    allowedInstanceTagPrefixes: ["domain:", "capability:", "governance:"],
    licenseBoundary: spec.licenseBoundary,
    async probe(entry, ctx) {
      if (defaultToolDriverRegistry.has(spec.driverId)) {
        return await defaultToolDriverRegistry.probe(spec.driverId, toDriverSlot(entry), ctx);
      }
      if (spec.customProbe) return spec.customProbe(entry, ctx);
      const b = entry.binding;
      if (b.kind === "http_api") {
        const env = ctx.env ?? process.env;
        const ok = Boolean(
          (b.endpointUrl || (b.baseUrlEnv && env[b.baseUrlEnv])) &&
            (!b.apiKeyEnv || env[b.apiKeyEnv]),
        );
        return {
          toolId: entry.id,
          available: ok,
          status: ok ? "ready" : "blocked",
          detail: ok
            ? `HTTP API tool '${entry.id}' configured.`
            : `Missing HTTP API credentials for '${entry.id}'.`,
        };
      }
      if (b.kind === "companion_mcp" && b.transport === "http") {
        const ok = Boolean(b.url && /^https?:\/\//i.test(b.url));
        return {
          toolId: entry.id,
          available: ok,
          status: ok ? "ready" : "blocked",
          resolvedPath: b.url,
          detail: ok
            ? `HTTP companion MCP configured (${b.url}).`
            : `Missing HTTP MCP URL for '${entry.id}'.`,
        };
      }
      const cmd = ("command" in b ? b.command : undefined) || spec.defaultCommand;
      const resolved = resolveCommand(cmd);
      return {
        toolId: entry.id,
        available: Boolean(resolved),
        status: resolved ? "ready" : "blocked",
        resolvedPath: resolved,
        detail: resolved
          ? `Resolved '${cmd}' at ${resolved}`
          : `Command '${cmd || "(unset)"}' not found on PATH.`,
      };
    },
    async invoke(entry, req) {
      if (!defaultToolDriverRegistry.has(spec.driverId)) {
        return {
          ok: false,
          error: `Layer-2A driver '${spec.driverId}' is not loaded in this process.`,
        };
      }
      return await defaultToolDriverRegistry.invoke(spec.driverId, toDriverSlot(entry), req);
    },
  };
}

export const CORE_RESOURCE_ADAPTERS: readonly ResourceAdapterPlugin[] = [
  makeToolAdapter({
    adapterId: "ffmpeg_binary",
    driverId: "ffmpeg",
    name: "FFmpeg Binary Adapter",
    bindingKind: "binary",
    defaultCommand: "ffmpeg",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.media_tool,
      "capability:transcode",
      "capability:crop_resize",
      "transport:binary",
    ],
  }),
  makeToolAdapter({
    adapterId: "ffprobe_binary",
    driverId: "ffprobe",
    name: "FFprobe Binary Adapter",
    bindingKind: "binary",
    defaultCommand: "ffprobe",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.media_tool,
      "capability:media_probe",
      "transport:binary",
    ],
  }),
  makeToolAdapter({
    adapterId: "imagemagick_binary",
    driverId: "imagemagick",
    name: "ImageMagick Binary Adapter",
    bindingKind: "binary",
    defaultCommand: "magick",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.media_tool,
      "capability:crop_resize",
      "transport:binary",
    ],
  }),
  makeToolAdapter({
    adapterId: "matte_cutout_script",
    driverId: "matte-cutout",
    name: "Matte Cutout Script Adapter",
    bindingKind: "script_runtime",
    defaultCommand: "python",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.media_tool,
      "capability:matte_cutout",
      "transport:script_runtime",
    ],
  }),
  makeToolAdapter({
    adapterId: "manim_cli",
    driverId: "manim",
    name: "Manim Mathematical Animation CLI Adapter",
    bindingKind: "binary",
    defaultCommand: "manim",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.media_tool, "capability:manim", "transport:binary"],
  }),
  makeToolAdapter({
    adapterId: "chromium_browser",
    driverId: "chromium",
    name: "Chromium Browser Runtime Adapter",
    bindingKind: "binary",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.browser_capture,
      "capability:browser_runtime",
      "capability:html_typeset",
      "transport:binary",
    ],
    customProbe(entry) {
      const cmd = entry.binding.kind === "binary" ? entry.binding.command : undefined;
      const resolved = resolveCommand(cmd) ?? findBrowserExecutable();
      return {
        toolId: entry.id,
        available: Boolean(resolved),
        status: resolved ? "ready" : "blocked",
        resolvedPath: resolved,
        detail: resolved
          ? `Browser executable found at ${resolved}`
          : "Chromium/Chrome executable not found.",
      };
    },
  }),
  makeToolAdapter({
    adapterId: "edge_tts_cli",
    driverId: "edge-tts",
    name: "Edge-TTS CLI Adapter",
    bindingKind: "binary",
    defaultCommand: "edge-tts",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.audio_tool, "capability:tts", "transport:binary"],
  }),
  makeToolAdapter({
    adapterId: "kokoro_local_script",
    driverId: "kokoro-local",
    name: "Kokoro Local Offline Neural TTS Adapter",
    bindingKind: "script_runtime",
    defaultCommand: "python",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.audio_tool,
      "capability:tts",
      "transport:script_runtime",
    ],
  }),
  makeToolAdapter({
    adapterId: "openai_tts_http",
    driverId: "openai-tts",
    name: "OpenAI-Compatible TTS HTTP Adapter",
    bindingKind: "http_api",
    canonicalTags: [RESOURCE_CATEGORY_TAGS.audio_tool, "capability:tts", "transport:http_api"],
  }),
  makeToolAdapter({
    adapterId: "asr_whisper_script",
    driverId: "asr-whisper",
    name: "Whisper Local ASR Script Adapter",
    bindingKind: "script_runtime",
    defaultCommand: "python",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.audio_tool,
      "capability:asr",
      "transport:script_runtime",
    ],
  }),
  makeToolAdapter({
    adapterId: "sox_binary",
    driverId: "sox",
    name: "SoX Procedural Audio Binary Adapter",
    bindingKind: "binary",
    defaultCommand: "sox",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.audio_tool,
      "capability:audio_synth",
      "transport:binary",
    ],
  }),
  makeToolAdapter({
    adapterId: "blender_bpy_binary",
    driverId: "blender-3d",
    name: "Blender Headless 3D Binary Adapter",
    bindingKind: "binary",
    defaultCommand: "blender",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.modeling_tool,
      "capability:3d_render",
      "transport:binary",
    ],
  }),
  makeToolAdapter({
    adapterId: "sculta_companion_mcp",
    driverId: "sculta-mcp",
    name: "Sculta Parametric 3D Companion MCP Adapter",
    bindingKind: "companion_mcp",
    defaultCommand: "npx",
    licenseBoundary: "external_gpl_process",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.modeling_tool,
      "capability:3d_parametric",
      "transport:companion_mcp",
      "governance:external_gpl_process",
    ],
  }),
  makeToolAdapter({
    adapterId: "godot_engine_binary",
    driverId: "godot",
    name: "Godot 4.x Game Engine Binary Adapter",
    bindingKind: "binary",
    defaultCommand: "godot",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.game_tool,
      "capability:game_engine",
      "capability:godot4",
      "transport:binary",
    ],
  }),
  makeToolAdapter({
    adapterId: "web_h5_game_runtime",
    driverId: "web-h5-runtime",
    name: "Web/H5 (Three.js & Canvas 2D) Game Runtime Adapter",
    bindingKind: "npm_package",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.game_tool,
      "capability:game_engine",
      "capability:web_h5",
      "transport:npm_package",
    ],
    customProbe(entry) {
      const browser = findBrowserExecutable();
      return {
        toolId: entry.id,
        available: true,
        status: "ready",
        resolvedPath: browser,
        detail: browser
          ? `Web/H5 runtime ready (esbuild bundled; Chromium at ${browser}).`
          : "Web/H5 static/esbuild runtime ready (Chromium not detected for live WebGL capture).",
      };
    },
  }),
  makeToolAdapter({
    adapterId: "godot_export_templates_pack",
    driverId: "godot-export-templates",
    name: "Godot 4.x Export Templates Pack Adapter",
    bindingKind: "fs_pack",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.game_tool,
      "capability:godot4_export",
      "transport:fs_pack",
    ],
    customProbe(entry) {
      const rootPath = entry.binding.kind === "fs_pack" ? entry.binding.rootPath : undefined;
      const versions = rootPath ? findGodotTemplateVersions(rootPath) : [];
      const ok = versions.length > 0;
      return {
        toolId: entry.id,
        available: ok,
        status: ok ? "ready" : "blocked",
        version: versions[0],
        detail: ok
          ? `Found Godot export templates: ${versions.join(", ")}`
          : "No Godot export templates found.",
      };
    },
  }),
  makeToolAdapter({
    adapterId: "wet_pixels_cli",
    driverId: "wet-pixels",
    name: "Wet Pixels 2D Sprite Compiler & Godot 4.8 2.5D Stage Adapter",
    bindingKind: "binary",
    defaultCommand: "wet-pixels",
    canonicalTags: [
      RESOURCE_CATEGORY_TAGS.game_tool,
      "capability:pixel_sprite_pipeline",
      "capability:godot_25d_pixel_stage",
      "transport:binary",
    ],
  }),
];
