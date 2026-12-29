import {
  type AssetPackPlugin,
  type DiffusionProviderPlugin,
  type EngineLibraryPlugin,
  type ExternalBrainPlugin,
  type PluginRegistryConfig,
  REFERENCE_PROTOCOL_VERSION,
  type ToolchainPlugin,
} from "../../platform/contracts/pluginRegistry.js";
import { MUSE_IMAGE_2_PROFILES, SUNBURST_26_PROFILES } from "./imageProviders/resolution.js";

/**
 * Canonical cross-domain default resource catalog owned by `@agentforge/resources`.
 * Keeps `domains/video` decoupled from 3D modeling, Godot game, and cross-domain defaults.
 */

export function buildDefaultAssetPacks(): AssetPackPlugin[] {
  return [
    {
      id: "builtin-modeling-presets",
      name: "Built-in 3D Modeling Presets (Models, PBR Materials, HDRIs, Blender Rigs)",
      enabled: true,
      source: "builtin_presets",
      rootPath: "domains/modeling/presets",
      categories: ["models", "materials", "hdri", "blender-rigs"],
      priority: 100,
      licenseNote: "Mixed CC0-1.0 / MIT (see per-category catalog.json)",
      notes:
        "Built-in 3D models, PBR materials, HDRIs, and Blender rigs owned by domains/modeling.",
    },
    {
      id: "builtin-production-presets",
      name: "Built-in Production Presets (Media Categories)",
      enabled: true,
      source: "builtin_presets",
      rootPath: "domains/video/presets",
      categories: ["*"],
      priority: 100,
      licenseNote: "Mixed CC0-1.0 / MIT / OFL-1.1 (see per-category catalog.json)",
      notes:
        "Built-in fonts, vectors, style anchors, image templates, TSX shots, GLSL shaders, LUTs, audio, Manim scenes, and workflow maps.",
    },
    {
      id: "builtin-library-top40",
      name: "Curated Showcase Library (Top 40)",
      enabled: true,
      source: "builtin_library",
      rootPath: "domains/video/presets/library",
      categories: ["library"],
      priority: 100,
      licenseNote: "Per-project MIT / Apache-2.0 / Public-Demo-Attribution (see catalog.json)",
      notes:
        "Curated Top 40 cross-platform engineering showcase library. Project directories under domains/video/presets/library/*/ are optional local installs.",
    },
    {
      id: "builtin-methodology-packs",
      name: "Opt-in Prompt Methodology Packs (Cinematic Motion & Static Visual)",
      enabled: false,
      source: "builtin_presets",
      rootPath: "domains/video/presets/methodology-packs",
      categories: ["methodology-packs"],
      priority: 50,
      licenseNote: "MIT (repository-authored methodology reference JSONs)",
      notes:
        "Optional methodology catalogs (impact-macros, camera-and-physics, safety-protocols, tension-i2v-patterns, anti-collapse, layout-skeletons, series-quotas) kept off by default so baseline prompts stay style-neutral.",
    },
  ];
}

export function buildDefaultBrains(): ExternalBrainPlugin[] {
  return [
    {
      id: "external-mcp-brain",
      name: "External MCP Brain (Antigravity / Claude Code / Codex / Cursor)",
      protocol: "mcp",
      enabled: true,
      preferred: true,
      hostHint: "antigravity / claude-code / codex / cursor",
      notes:
        "Primary control entry via stdio Gateway MCP (`npm run mcp:gateway`) or standalone domain MCP/CLI scripts (`mcp:image`, `mcp:video`/`vc:video`, `mcp:modeling`, `mcp:game`). VideoCreator has no built-in brain.",
    },
  ];
}

export function buildDefaultImageProviders(): DiffusionProviderPlugin[] {
  return [
    {
      id: "muse-image",
      name: "Muse Image HTTP API (OpenAI-compatible)",
      kind: "openai_compatible_image",
      protocolVersion: REFERENCE_PROTOCOL_VERSION,
      enabled: true,
      isDefault: true,
      optional: true,
      mediaKinds: ["image"],
      args: [],
      baseUrlEnv: "MUSE_BASE_URL",
      apiKeyEnv: "MUSE_API_KEY",
      modelEnv: "MUSE_IMAGE_MODEL",
      defaultModel: "muse/muse-image-2.0",
      timeoutSec: 120,
      resolutionProfiles: [...MUSE_IMAGE_2_PROFILES],
      maxLongEdge: 4096,
      defaultDraftTier: "2K",
      defaultFinalTier: "4K",
      defaultDraftResolution: "2048x2048",
      defaultFinalResolution: "4096x4096",
      outputFormats: ["png", "webp"],
      supportsReferenceImages: true,
      maxReferenceImages: 1,
      referenceMode: "single_edit",
      purpose: "Generate Muse Image 2.0 artwork at up to 4096 px or edit one reference image.",
      setupHint: "Set MUSE_BASE_URL and MUSE_API_KEY. MUSE_IMAGE_MODEL is an optional override.",
      notes:
        "1K and 2K profiles return WebP. 4K profiles return PNG. /images/edits accepts one image.",
    },
    {
      id: "external-brain-image-gen",
      name: "External Brain Built-in Image Model (Delegated Fallback)",
      kind: "external_brain_agent",
      protocolVersion: REFERENCE_PROTOCOL_VERSION,
      enabled: true,
      isDefault: false,
      optional: true,
      mediaKinds: ["image", "video"],
      args: [],
      env: {},
      timeoutSec: 180,
      supportsReferenceImages: true,
      referenceMode: "delegated",
      notes:
        "Use the external Brain's image tool and import the generated file. Reference handling depends on the host tool.",
    },
    {
      id: "agy-image",
      name: "Antigravity CLI Image Generator",
      kind: "agy_cli",
      protocolVersion: REFERENCE_PROTOCOL_VERSION,
      command: "agy",
      enabled: true,
      isDefault: false,
      optional: true,
      mediaKinds: ["image"],
      args: [],
      env: {},
      timeoutSec: 360,
      supportsReferenceImages: true,
      referenceMode: "multi_attachment",
      purpose: "Generate artwork and reference frames with the Antigravity CLI image tool.",
      whenToUse:
        "Use for independent image generation with local references staged for Antigravity.",
      setupHint:
        "Install and authenticate the Antigravity CLI, then make agy available to the worker.",
      notes:
        "The CLI generates one image per request and receives local references in an isolated working directory.",
    },
    {
      id: "codex-image",
      name: "Codex CLI Built-in Image Generator",
      kind: "codex_cli",
      protocolVersion: REFERENCE_PROTOCOL_VERSION,
      command: "codex",
      enabled: false,
      isDefault: false,
      optional: true,
      mediaKinds: ["image"],
      args: [],
      env: {},
      timeoutSec: 600,
      resolutionProfiles: [...SUNBURST_26_PROFILES],
      maxLongEdge: 3840,
      defaultDraftTier: "2K",
      defaultFinalTier: "4K",
      defaultDraftResolution: "2048x2048",
      defaultFinalResolution: "3840x2160",
      outputFormats: ["png"],
      supportsReferenceImages: true,
      maxReferenceImages: 8,
      referenceMode: "multi_attachment",
      purpose:
        "Generate PNG artwork with the Codex CLI image tool, using Sunburst 2.6 resolution profiles and up to eight reference images.",
      setupHint:
        "Install and authenticate the Codex CLI with image generation access. Enable this provider through Option B where disabled.",
      notes:
        "Sunburst 2.6 profiles reach 2880x2880 for square and 3840x2160 for widescreen. Legacy alias: openai-compatible-image.",
    },
    {
      id: "comfyui-mcp",
      name: "ComfyUI CLI + MCP Image Generator (Optional)",
      kind: "mcp_tool",
      protocolVersion: REFERENCE_PROTOCOL_VERSION,
      transport: "stdio",
      command: "uvx",
      args: ["comfy-mcp"],
      env: { DO_NOT_TRACK: "1" },
      mcpToolName: "generate_image",
      mcpArgsTemplate: { prompt: "{{prompt}}", wait: true, timeout_seconds: 60 },
      enabled: false,
      isDefault: false,
      optional: true,
      mediaKinds: ["image"],
      timeoutSec: 120,
      purpose:
        "Run local or remote ComfyUI workflows and generate reference or asset images via MCP.",
      recommendedFor: ["product_promo", "motion_poster", "tech_explainer"],
      setupHint:
        "Configure a ComfyUI backend and the comfy-mcp companion. Enable the image provider through Option B.",
      notes:
        "Image dimensions and reference inputs depend on the selected workflow and MCP argument template.",
    },
  ];
}

export function buildDefaultEngines(): EngineLibraryPlugin[] {
  return [
    {
      id: "remotion-core",
      name: "Remotion Deterministic Video & Animation Core",
      kind: "remotion_core",
      enabled: true,
      packageName: "remotion",
      args: [],
      supportedAssetKinds: ["image", "audio", "video", "ui_capture"],
      allowedCustomShotImports: ["react", "remotion"],
      notes: "Primary frame-accurate video & still-frame renderer.",
    },
    {
      id: "animation-primitives",
      name: "VideoCreator Motion & Animation Primitives Kit",
      kind: "animation_primitives",
      enabled: true,
      packageName: "videocreator/primitives",
      args: [],
      supportedAssetKinds: ["image", "svg_blueprint"],
      allowedCustomShotImports: ["videocreator/primitives"],
      notes:
        "KineticText, CameraRig, SvgPathDraw, AmbientBackdrop, BlueprintOverlay, OrbitDiagram, MetricCompareBar, TimelineTrack, RuleMatrixCard, VolumetricLightBloom, AtmosphericParticles, LayeredDepthCanvas, ProceduralCamera2D, MorphPath2D, ProceduralBorderFrame.",
    },
    {
      id: "remotion-motion-ecosystem",
      name: "Remotion Motion, Transitions, Captions & SVG Ecosystem",
      kind: "custom_shot_library",
      enabled: true,
      packageName: "@remotion/transitions",
      args: [],
      supportedAssetKinds: ["audio", "image", "video"],
      allowedCustomShotImports: [
        "@remotion/transitions",
        "@remotion/captions",
        "@remotion/shapes",
        "@remotion/paths",
        "@remotion/noise",
        "@remotion/media-utils",
      ],
      notes:
        "Official Remotion motion packages: transitions, word-level captions, SVG shapes/paths, procedural noise, and audio visualization.",
    },
    {
      id: "lucide-icons",
      name: "Lucide Crisp Vector UI Icon Kit",
      kind: "custom_shot_library",
      enabled: true,
      packageName: "lucide-react",
      args: [],
      supportedAssetKinds: [],
      allowedCustomShotImports: ["lucide-react"],
      notes: "Razor-sharp React SVG icons importable directly in custom shots and motion posters.",
    },
    {
      id: "remotion-three-3d",
      name: "Remotion Three.js WebGL 3D Engine",
      kind: "remotion_three_3d",
      enabled: true,
      packageName: "@remotion/three",
      args: [],
      supportedAssetKinds: ["model_3d", "svg_blueprint", "image"],
      allowedCustomShotImports: ["three", "@remotion/three", "@react-three/fiber"],
      notes: "Renders .glb 3D models (e.g. from Sculta) with orbital camera & lighting rigs.",
    },
  ];
}

export function buildDefaultModelingTools(): ToolchainPlugin[] {
  return [
    {
      id: "blender-3d",
      name: "Blender Headless 3D Companion Slot",
      category: "modeling_3d",
      enabled: false,
      required: false,
      command: "blender",
      args: ["--background"],
      probeArgs: ["--version"],
      notes: "Reserved slot for headless 3D scene rendering, GLB conversion and physics baking.",
    },
    {
      id: "sculta-mcp",
      name: "Sculta Headless 3D Modeling MCP",
      category: "modeling_3d",
      enabled: false,
      required: false,
      transport: "stdio",
      command: "npx",
      args: ["-y", "-p", "sculta-3d", "sculta-mcp"],
      probeArgs: [],
      env: {},
      purpose: "Generate watertight hard-surface .glb 3D models and .svg technical blueprints.",
      recommendedFor: ["product_promo", "tech_explainer", "motion_poster"],
      licenseNote: "GPL-3.0-or-later (invoke strictly as external companion MCP/CLI process)",
      setupHint:
        "Configure sculta-mcp as an external companion process and enable it through Option B where disabled.",
      notes: "Use parametric modeling for hard-surface parts and technical illustrations.",
    },
  ];
}

export function buildDefaultBrowserCaptureTools(): ToolchainPlugin[] {
  return [
    {
      id: "chromium",
      name: "Chromium / Chrome Browser Runtime",
      category: "browser_runtime",
      enabled: true,
      required: true,
      args: [],
      probeArgs: ["--version"],
      notes:
        "Browser binary for Remotion rendering and Playwright live UI capture (leave command empty to auto-detect).",
    },
  ];
}

export const DEFAULT_KOKORO_TTS_TOOL: ToolchainPlugin = {
  id: "kokoro-local",
  name: "Kokoro Multi-Lang Offline Neural TTS (sherpa-onnx)",
  category: "tts",
  enabled: false,
  required: false,
  command: "python",
  args: [
    "domains/video/tools/kokoro_tts.py",
    "--text",
    "{{text}}",
    "--output",
    "{{output}}",
    "--voice",
    "{{voice}}",
    "--speed",
    "{{speed}}",
    "--captions-output",
    "{{captionsOutput}}",
  ],
  probeArgs: ["domains/video/tools/kokoro_tts.py", "--probe"],
  defaultVoice: "zh-female-warm",
  voices: [
    "zh-female-warm",
    "zh-female-clear",
    "zh-female-gentle",
    "zh-male-steady",
    "zh-male-deep",
    "en-female-heart",
    "en-male-adam",
  ],
  notes:
    "Optional offline Kokoro-82M multi-language TTS via sherpa-onnx. Auto-discovers .local/kokoro-multi-lang-v1_1 or .local/atelier/kokoro-multi-lang-v1_1 (or KOKORO_MODEL_DIR). Enable in resources/registry/agentforge.resources.local.json when local model is installed.",
};

export function buildDefaultAudioTools(): ToolchainPlugin[] {
  return [
    {
      id: "edge-tts",
      name: "Edge-TTS Neural Voiceover CLI",
      category: "tts",
      enabled: true,
      required: false,
      command: "edge-tts",
      args: [],
      probeArgs: ["--version"],
      defaultVoice: "zh-CN-XiaoxiaoNeural",
      notes:
        "Optional local neural TTS CLI for voiceover narration synthesis (Chinese/English multi-voice).",
    },
    structuredClone(DEFAULT_KOKORO_TTS_TOOL),
    {
      id: "openai-tts",
      name: "OpenAI-Compatible Cloud TTS Slot",
      category: "tts",
      enabled: false,
      required: false,
      args: [],
      probeArgs: [],
      baseUrlEnv: "VIDEOCREATOR_TTS_BASE_URL",
      apiKeyEnv: "VIDEOCREATOR_TTS_API_KEY",
      modelEnv: "VIDEOCREATOR_TTS_MODEL",
      voiceEnv: "VIDEOCREATOR_TTS_VOICE",
      defaultVoice: "alloy",
      notes:
        "Optional HTTP `/audio/speech` TTS endpoint. Set env var names here and store secrets in .env.",
    },
    {
      id: "asr-whisper",
      name: "Faster-Whisper Local ASR Caption Extractor",
      category: "asr_captions",
      enabled: false,
      required: false,
      command: "python",
      args: ["domains/video/tools/asr_transcribe.py"],
      probeArgs: ["domains/video/tools/asr_transcribe.py", "--version"],
      notes:
        "Optional adapted Layer-2A driver for local audio-to-subtitle ASR transcription. Disabled by default; enable via Option B approval.",
    },
    {
      id: "sox",
      name: "SoX Precision Audio Processor",
      category: "audio_synth",
      enabled: false,
      required: false,
      command: "sox",
      args: [],
      probeArgs: ["--version"],
      notes:
        "Optional adapted Layer-2A driver for SoX audio slicing, fade, and normalization. Disabled by default; enable via Option B approval.",
    },
  ];
}

export function buildDefaultMediaTools(): ToolchainPlugin[] {
  return [
    {
      id: "ffmpeg",
      name: "FFmpeg Media Transcoder & Filter Engine",
      category: "media_processor",
      enabled: true,
      required: true,
      command: "ffmpeg",
      args: [],
      probeArgs: ["-version"],
      notes:
        "Core video muxing, frame extraction, contact sheets, black/silence detection & visual compare.",
    },
    {
      id: "ffprobe",
      name: "FFprobe Media Inspector",
      category: "media_probe",
      enabled: true,
      required: true,
      command: "ffprobe",
      args: [],
      probeArgs: ["-version"],
      notes:
        "Frame rate, codec, resolution, duration and audio stream verification for machine QC.",
    },
    {
      id: "manim",
      name: "Manim Mathematical Animation Slot",
      category: "animation_cli",
      enabled: false,
      required: false,
      command: "manim",
      args: [],
      probeArgs: ["--version"],
      notes:
        "Reserved slot for formula, graph and algorithm explainer clips imported as video assets.",
    },
    {
      id: "imagemagick",
      name: "ImageMagick Precision Image Processor",
      category: "media_processor",
      enabled: false,
      required: false,
      command: "magick",
      args: [],
      probeArgs: ["-version"],
      notes:
        "Optional adapted Layer-2A driver for ImageMagick crop/resize/format transforms. Disabled by default; enable via Option B approval.",
    },
    {
      id: "matte-cutout",
      name: "2.5D Matte Cutout & Parallax Layer Extractor",
      category: "media_processor",
      enabled: false,
      required: false,
      command: "python",
      args: [],
      probeArgs: ["--version"],
      notes:
        "Optional adapted Layer-2A driver extracting foreground/midground/background transparent parallax layers (rembg when installed, or PIL/NumPy/SciPy saliency soft matte). Disabled by default; enable via Option B approval.",
    },
  ];
}

export function buildDefaultGameTools(): ToolchainPlugin[] {
  return [
    {
      id: "godot",
      name: "Godot 4.x Headless & Runtime Engine Slot",
      category: "game_engine",
      engineId: "godot4",
      enabled: false,
      required: false,
      command: "godot",
      args: [],
      probeArgs: ["--version"],
      notes:
        "Optional Godot 4.x engine binary for project import, GDScript checks, headless logic tests, and graphical capture.",
    },
    {
      id: "godot-export-templates",
      name: "Godot 4.x Export Templates Directory (Optional)",
      category: "game_engine_addon",
      parentToolId: "godot",
      enabled: false,
      required: false,
      command: "",
      args: [],
      probeArgs: [],
      notes:
        "Optional Godot export templates root directory; version subfolder must exactly match the active godot binary version to enable game.godot.export.",
    },
  ];
}

export function buildDefaultCrossDomainPools(): Pick<
  PluginRegistryConfig,
  | "brains"
  | "imageProviders"
  | "engines"
  | "modelingTools"
  | "browserCapture"
  | "audioTools"
  | "mediaTools"
  | "gameTools"
  | "assetPacks"
> {
  return {
    brains: buildDefaultBrains(),
    imageProviders: buildDefaultImageProviders(),
    engines: buildDefaultEngines(),
    modelingTools: buildDefaultModelingTools(),
    browserCapture: buildDefaultBrowserCaptureTools(),
    audioTools: buildDefaultAudioTools(),
    mediaTools: buildDefaultMediaTools(),
    gameTools: buildDefaultGameTools(),
    assetPacks: buildDefaultAssetPacks(),
  };
}
