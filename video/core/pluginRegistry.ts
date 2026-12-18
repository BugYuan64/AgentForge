import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  defaultPlatformConfigContext,
  findBrowserExecutable,
  findGodotTemplateVersions,
  loadProjectEnv,
  resolveCommandOnPath,
} from "../../platform/config/index.js";
import {
  type AgentsConfig,
  type AssetPackPlugin,
  type DetectedAgent,
  type DiffusionProviderPlugin,
  type ModelRoutingAdvisory,
  type PluginProbeItem,
  type PluginRegistryConfig,
  PluginRegistryConfigSchema,
  type ResolvedWorkerRuntime,
  type SkillPlugin,
  type ToolchainPlugin,
  WorkerRoleSchema,
} from "../contracts/index.js";
import { shortId } from "./hash.js";
import { resolveContainedPath } from "./paths.js";
import {
  buildModelRoutingAdvisory,
  resolveAllWorkerRuntimes,
  resolveExecutorRuntime,
} from "./workerRuntime.js";

export class PluginRegistryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PluginRegistryError";
  }
}

export interface PluginRegistrySnapshot {
  config: PluginRegistryConfig;
  configPath: string;
  localOverridePath: string;
  hasLocalOverride: boolean;
  effectiveWritePath: string;
  probes: PluginProbeItem[];
  workerRuntimes: ResolvedWorkerRuntime[];
  modelRoutingAdvisory: ModelRoutingAdvisory;
  detectedAgents?: DetectedAgent[];
}

export type PluginSaveTarget = "auto" | "base" | "local";

export function resolveLocalOverridePath(configPath: string): string {
  if (/\.local\.json$/i.test(configPath)) return configPath;
  if (/\.json$/i.test(configPath)) return configPath.replace(/\.json$/i, ".local.json");
  return `${configPath}.local.json`;
}

export function buildDefaultAssetPacks(): AssetPackPlugin[] {
  return [
    {
      id: "builtin-production-presets",
      name: "Built-in Production Presets (14 Categories)",
      enabled: true,
      source: "builtin_presets",
      rootPath: "presets",
      categories: ["*"],
      priority: 100,
      licenseNote: "Mixed CC0-1.0 / MIT / OFL-1.1 (see per-category catalog.json)",
      notes:
        "Built-in 3D models, PBR materials, HDRIs, Blender rigs, fonts, vectors, style anchors, image templates, TSX shots, GLSL shaders, LUTs, audio, Manim scenes, and ComfyUI workflow maps.",
    },
    {
      id: "builtin-library-top40",
      name: "Curated Showcase Library (Top 40)",
      enabled: true,
      source: "builtin_library",
      rootPath: "presets/library",
      categories: ["library"],
      priority: 100,
      licenseNote: "Per-project MIT / Apache-2.0 / Public-Demo-Attribution (see catalog.json)",
      notes:
        "Curated Top 40 cross-platform engineering showcase library. Project directories under presets/library/*/ are optional local installs.",
    },
  ];
}

function extractSkillFrontmatterDescription(skillFile: string): string | undefined {
  try {
    const text = fs.readFileSync(skillFile, "utf8").replace(/^\uFEFF/, "");
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!match?.[1]) return undefined;
    const lines = match[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const descMatch = /^description:\s*(.*)$/.exec(line);
      if (!descMatch) continue;
      const value = descMatch[1]!.trim();
      if (value && value !== ">-" && value !== ">" && value !== "|" && value !== "|-") {
        return value.replace(/^["']|["']$/g, "").slice(0, 290);
      }
      const collected: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!;
        if (/^[A-Za-z0-9_-]+:/.test(next)) break;
        if (next.trim()) collected.push(next.trim());
      }
      if (collected.length > 0) return collected.join(" ").slice(0, 290);
    }
  } catch {
    // Ignore unreadable skill file and fall back to generic description.
  }
  return undefined;
}

function discoverPresetSkills(repoRoot: string): SkillPlugin[] {
  const skillsDir = path.join(repoRoot, "presets", "skills");
  if (!fs.existsSync(skillsDir)) return [];
  const skills: SkillPlugin[] = [];
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
    if (!fs.existsSync(skillFile)) continue;
    const description =
      extractSkillFrontmatterDescription(skillFile) ?? `Pluggable domain skill (${entry.name})`;
    skills.push({
      id: entry.name,
      name: entry.name,
      enabled: true,
      source: "builtin_preset",
      path: `presets/skills/${entry.name}/SKILL.md`,
      tags: entry.name.split("-").filter(Boolean),
      description,
    });
  }
  return skills.sort((a, b) => a.id.localeCompare(b.id));
}

const DEFAULT_KOKORO_TOOL: ToolchainPlugin = {
  id: "kokoro-local",
  name: "Kokoro Multi-Lang Offline Neural TTS (sherpa-onnx)",
  category: "tts",
  enabled: false,
  required: false,
  command: "python",
  args: [
    "video/tools/kokoro_tts.py",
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
  probeArgs: ["video/tools/kokoro_tts.py", "--probe"],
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
    "Optional offline Kokoro-82M multi-language TTS via sherpa-onnx. Auto-discovers .local/kokoro-multi-lang-v1_1 or .local/atelier/kokoro-multi-lang-v1_1 (or KOKORO_MODEL_DIR). Enable in videocreator.plugins.local.json when local model is installed.",
};

export function buildDefaultPluginRegistry(repoRoot: string): PluginRegistryConfig {
  const presetSkills = discoverPresetSkills(repoRoot);
  return PluginRegistryConfigSchema.parse({
    schemaVersion: 2,
    mode: "headless_pluggable",
    brains: [
      {
        id: "external-mcp-brain",
        name: "External MCP Brain (Antigravity / Claude Code / Codex / Cursor)",
        protocol: "mcp",
        enabled: true,
        preferred: true,
        hostHint: "antigravity / claude-code / codex / cursor",
        notes:
          "Primary control entry via stdio MCP (`npm run mcp`). VideoCreator has no built-in brain.",
      },
    ],
    diffusionProviders: [
      {
        id: "external-brain-image-gen",
        name: "External Brain Built-in Image Model (Default)",
        kind: "external_brain_agent",
        enabled: true,
        isDefault: true,
        optional: true,
        mediaKinds: ["image", "video"],
        notes:
          "Default path: uses the external Brain's built-in image generation agent (e.g. Antigravity Nano Banana / Claude / Codex image tool), then registers the file via `import_reference`.",
      },
      {
        id: "comfyui-mcp",
        name: "ComfyUI CLI + MCP Image Generator (Optional)",
        kind: "mcp_tool",
        enabled: false,
        isDefault: false,
        optional: true,
        mediaKinds: ["image"],
        mcpServerId: "comfy-mcp",
        mcpToolName: "generate_image",
        mcpArgsTemplate: {
          prompt: "{{prompt}}",
          wait: true,
          timeout_seconds: 60,
        },
        timeoutSec: 120,
        notes:
          "Optional external MCP path: enable `comfy-mcp` under MCPs and toggle this provider on to generate images directly via ComfyUI CLI + MCP as a workflow node.",
      },
      {
        id: "comfyui-cli",
        name: "Pluggable CLI Diffusion Agent (comfy-cli / image-gen-cli / custom)",
        kind: "cli_agent",
        enabled: false,
        isDefault: false,
        optional: true,
        mediaKinds: ["image", "video"],
        args: [],
        timeoutSec: 180,
        notes:
          "Optional CLI diffusion node adhering to videocreator.reference.v1 (stdin JSON request -> stdout JSON response).",
      },
      {
        id: "openai-compatible-image",
        name: "Codex CLI Built-in Image Generator (Compatibility ID)",
        kind: "codex_cli",
        enabled: false,
        isDefault: false,
        optional: true,
        mediaKinds: ["image"],
        command: "codex",
        args: [],
        timeoutSec: 600,
        notes:
          "Uses the local Codex CLI built-in image generation tool. The legacy ID is retained for compatibility.",
      },
    ],
    mcps: [
      {
        id: "comfy-mcp",
        name: "ComfyUI Official CLI + MCP Server",
        enabled: false,
        transport: "stdio",
        command: "uvx",
        args: ["comfy-mcp"],
        env: { DO_NOT_TRACK: "1" },
        purpose:
          "Run local or remote ComfyUI workflows and generate controllable reference/asset images via MCP (`generate_image`, `run_workflow`, `partner_generate`).",
        recommendedFor: ["product_promo", "motion_poster", "tech_explainer"],
      },
      {
        id: "sculta-mcp",
        name: "Sculta Headless 3D Modeling MCP",
        enabled: false,
        transport: "stdio",
        command: "npx",
        args: ["-y", "-p", "sculta-3d", "sculta-mcp"],
        env: {},
        purpose: "Generate watertight hard-surface .glb 3D models and .svg technical blueprints.",
        recommendedFor: ["product_promo", "tech_explainer", "motion_poster"],
        licenseNote: "GPL-3.0-or-later (invoke strictly as external companion MCP/CLI process)",
      },
      {
        id: "playwright-mcp",
        name: "Playwright Live Browser Automation MCP",
        enabled: false,
        transport: "stdio",
        command: "npx",
        args: ["-y", "@playwright/mcp"],
        env: { DO_NOT_TRACK: "1" },
        purpose:
          "Interactive browser navigation, multi-step UI state capture, and DOM inspection for live product demos.",
        recommendedFor: ["ui_demo", "product_promo"],
      },
    ],
    skills: presetSkills,
    engines: [
      {
        id: "remotion-core",
        name: "Remotion Deterministic Video & Animation Core",
        kind: "remotion_core",
        enabled: true,
        packageName: "remotion",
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
        supportedAssetKinds: ["image", "svg_blueprint"],
        allowedCustomShotImports: ["videocreator/primitives"],
        notes:
          "KineticText, CameraRig, SvgPathDraw, AmbientBackdrop, BlueprintOverlay, spring hooks. Science and cinematic primitives: OrbitDiagram, MetricCompareBar, TimelineTrack, RuleMatrixCard, VolumetricLightBloom, AtmosphericParticles, ParallaxStage, ProceduralBorderFrame.",
      },
      {
        id: "remotion-motion-ecosystem",
        name: "Remotion Motion, Transitions, Captions & SVG Ecosystem",
        kind: "custom_shot_library",
        enabled: true,
        packageName: "@remotion/transitions",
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
        supportedAssetKinds: [],
        allowedCustomShotImports: ["lucide-react"],
        notes:
          "Razor-sharp React SVG icons importable directly in custom shots and motion posters.",
      },
      {
        id: "remotion-three-3d",
        name: "Remotion Three.js WebGL 3D Engine",
        kind: "remotion_three_3d",
        enabled: true,
        packageName: "@remotion/three",
        supportedAssetKinds: ["model_3d", "svg_blueprint", "image"],
        allowedCustomShotImports: ["three", "@remotion/three", "@react-three/fiber"],
        notes: "Renders .glb 3D models (e.g. from Sculta) with orbital camera & lighting rigs.",
      },
      {
        id: "sculta-3d-companion",
        name: "Sculta 3D Asset Companion Protocol",
        kind: "sculta_3d_companion",
        enabled: true,
        command: "npx",
        args: ["-y", "sculta-3d"],
        supportedAssetKinds: ["model_3d", "svg_blueprint"],
        allowedCustomShotImports: [],
        notes:
          "Protocol bridge for importing .glb and .svg blueprints produced by Sculta or any 3D tool.",
      },
    ],
    tools: [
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
      {
        id: "python-audio",
        name: "Python Procedural Audio & SFX Runtime",
        category: "audio_synth",
        enabled: true,
        required: false,
        command: "python",
        args: [],
        probeArgs: ["--version"],
        notes:
          "Optional Python runtime for procedural BGM/SFX synthesis (numpy/scipy) and custom helper scripts.",
      },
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
      DEFAULT_KOKORO_TOOL,
      {
        id: "asr-whisper",
        name: "Faster-Whisper ASR & Word-Level Captions CLI",
        category: "asr_captions",
        enabled: false,
        required: false,
        command: "python",
        args: ["video/tools/asr_transcribe.py"],
        probeArgs: ["--version"],
        notes:
          "Local faster-whisper CLI producing @remotion/captions word-level JSON timestamps from voiceover audio.",
      },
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
        name: "ImageMagick Compositing & Sprite Slot",
        category: "media_processor",
        enabled: false,
        required: false,
        command: "magick",
        args: [],
        probeArgs: ["-version"],
        notes:
          "Reserved slot for advanced raster masking, sprite sheets and batch image processing.",
      },
      {
        id: "sox",
        name: "SoX Audio Mastering & SFX Slot",
        category: "audio_synth",
        enabled: false,
        required: false,
        command: "sox",
        args: [],
        probeArgs: ["--version"],
        notes:
          "Reserved slot for audio normalization, EQ, compression and procedural sound effects.",
      },
      {
        id: "yt-dlp",
        name: "yt-dlp Reference & B-Roll Fetcher Slot",
        category: "asset_fetcher",
        enabled: false,
        required: false,
        command: "yt-dlp",
        args: [],
        probeArgs: ["--version"],
        notes: "Reserved slot for downloading authorized reference clips or B-roll media.",
      },
      {
        id: "godot",
        name: "Godot 4.x Headless & Runtime Engine Slot",
        category: "game_engine",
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
        category: "game_engine",
        enabled: false,
        required: false,
        command: "",
        args: [],
        probeArgs: [],
        notes:
          "Optional Godot export templates root directory; version subfolder must exactly match the active godot binary version to enable game.godot.export.",
      },
    ],
    assetPacks: buildDefaultAssetPacks(),
    workers: {
      enabled: false,
      notes:
        "Optional pluggable worker orchestration. Keep disabled when external MCP brains author shots directly.",
      executors: {
        "codex-cli": { kind: "codex_cli", binary: "codex", effort: "max", extraArgs: [] },
        "claude-cli": { kind: "claude_cli", binary: "claude", effort: "max", extraArgs: [] },
        "gemini-cli": { kind: "gemini_cli", binary: "gemini", extraArgs: [] },
        "deterministic-local": { kind: "deterministic_local", extraArgs: [] },
      },
      slots: {
        director: {
          primary: "deterministic-local",
          fallback: "deterministic-local",
          timeoutSec: 180,
          maxRetries: 1,
          skills: ["product-promo", "tech-explainer"],
        },
        template_filler: {
          primary: "deterministic-local",
          fallback: "deterministic-local",
          timeoutSec: 180,
          maxRetries: 1,
          skills: ["marketing-batch", "motion-poster"],
        },
        shot_coder: {
          primary: "deterministic-local",
          fallback: "deterministic-local",
          timeoutSec: 180,
          maxRetries: 1,
          skills: ["ui-demo", "data-viz"],
        },
        visual_reviewer: {
          primary: "deterministic-local",
          fallback: "deterministic-local",
          timeoutSec: 180,
          maxRetries: 1,
          skills: ["visual-qc-review"],
        },
      },
    },
  });
}

const secretLiteralPattern =
  /(?:(?:^|\b)(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|hf_[A-Za-z0-9]{20,}|r8_[A-Za-z0-9]{20,})|\bBearer\s+[A-Za-z0-9._-]{20,}|https?:\/\/[^/\s:@]+:[^/\s@]{6,}@)/;

function assertNoPlaintextSecrets(config: PluginRegistryConfig): void {
  const checkField = (label: string, value: string | undefined) => {
    if (value && secretLiteralPattern.test(value)) {
      throw new PluginRegistryError(
        `Refusing plaintext secret in '${label}'. Store only an env variable name in videocreator.plugins.json and keep secrets in .env.`,
      );
    }
  };
  const scanValue = (label: string, value: unknown): void => {
    if (typeof value === "string") {
      checkField(label, value);
      return;
    }
    if (Array.isArray(value)) {
      for (const [index, entry] of value.entries()) {
        const entryId =
          entry && typeof entry === "object" && "id" in entry && typeof entry.id === "string"
            ? entry.id
            : String(index);
        scanValue(`${label}.${entryId}`, entry);
      }
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        scanValue(label ? `${label}.${key}` : key, nested);
      }
    }
  };
  scanValue("", config);
}

export function validatePluginRegistryConfig(raw: unknown): PluginRegistryConfig {
  const normalized =
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    !Object.hasOwn(raw, "assetPacks")
      ? { ...(raw as Record<string, unknown>), assetPacks: buildDefaultAssetPacks() }
      : raw;
  const parsed = PluginRegistryConfigSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new PluginRegistryError(
      parsed.error.issues
        .map(({ path: field, message }) => `${field.join(".") || "plugins"}: ${message}`)
        .join("; "),
    );
  }
  const config = parsed.data;
  assertNoPlaintextSecrets(config);
  for (const skill of config.skills) {
    const normalizedPath = skill.path.replaceAll("\\", "/").trim();
    if (
      path.isAbsolute(skill.path) ||
      /^[A-Za-z]:/.test(normalizedPath) ||
      normalizedPath.startsWith("/") ||
      normalizedPath.split("/").includes("..")
    ) {
      throw new PluginRegistryError(
        `External or absolute skill path is not allowed for '${skill.id}': '${skill.path}'. Platform skills must reside inside the repository's built-in skill directory.`,
      );
    }
  }
  if (config.workers.slots) {
    for (const role of WorkerRoleSchema.options) {
      const binding = config.workers.slots[role];
      if (!Object.hasOwn(config.workers.executors, binding.primary)) {
        throw new PluginRegistryError(
          `workers.slots.${role}.primary references unknown executor '${binding.primary}'`,
        );
      }
      if (binding.fallback && !Object.hasOwn(config.workers.executors, binding.fallback)) {
        throw new PluginRegistryError(
          `workers.slots.${role}.fallback references unknown executor '${binding.fallback}'`,
        );
      }
    }
  }
  return config;
}

export function resolveDiffusionEnvCredentials(provider: DiffusionProviderPlugin): {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
} {
  const baseUrl =
    (provider.baseUrlEnv ? process.env[provider.baseUrlEnv]?.trim() : undefined) ||
    process.env.VIDEOCREATOR_DIFFUSION_BASE_URL?.trim() ||
    process.env.VIDEOCREATOR_API_BASE_URL?.trim() ||
    process.env.AGENTFORGE_DIFFUSION_BASE_URL?.trim() ||
    process.env.AGENTFORGE_API_BASE_URL?.trim() ||
    process.env.OPENAI_BASE_URL?.trim();
  const apiKey =
    (provider.apiKeyEnv ? process.env[provider.apiKeyEnv]?.trim() : undefined) ||
    process.env.VIDEOCREATOR_DIFFUSION_API_KEY?.trim() ||
    process.env.VIDEOCREATOR_API_KEY?.trim() ||
    process.env.AGENTFORGE_DIFFUSION_API_KEY?.trim() ||
    process.env.AGENTFORGE_API_KEY?.trim() ||
    process.env.OPENAI_API_KEY?.trim();
  const model =
    (provider.modelEnv ? process.env[provider.modelEnv]?.trim() : undefined) ||
    process.env.VIDEOCREATOR_DIFFUSION_MODEL?.trim() ||
    process.env.AGENTFORGE_DIFFUSION_MODEL?.trim() ||
    provider.defaultModel?.trim();
  return { baseUrl, apiKey, model };
}

// Keep portable, project-local installs usable when the MCP host starts from another cwd.
function toolCommand(repoRoot: string, tool: ToolchainPlugin): string | undefined {
  const command = tool.command?.trim();
  return command?.startsWith("./") ? path.resolve(repoRoot, command) : command;
}

function isCommandAvailable(command: string | undefined): boolean {
  const trimmed = command?.trim();
  if (!trimmed) return false;
  if (path.isAbsolute(trimmed)) {
    return fs.statSync(trimmed, { throwIfNoEntry: false })?.isFile() ?? false;
  }
  return Boolean(resolveCommandOnPath(trimmed));
}

export function probePluginRegistry(
  repoRoot: string,
  config: PluginRegistryConfig,
): PluginProbeItem[] {
  const probes: PluginProbeItem[] = [];

  for (const brain of config.brains) {
    probes.push({
      category: "brains",
      id: brain.id,
      enabled: brain.enabled,
      available: true,
      status: brain.enabled ? "ready" : "disabled",
      detail: brain.enabled
        ? `External MCP entry (${brain.hostHint})`
        : "Disabled in plugin registry",
    });
  }

  for (const provider of config.diffusionProviders) {
    if (!provider.enabled) {
      probes.push({
        category: "diffusionProviders",
        id: provider.id,
        enabled: false,
        available: false,
        status: "disabled",
        detail: "Optional diffusion provider disabled (pipeline unaffected)",
      });
      continue;
    }
    if (provider.kind === "external_brain_agent" || provider.kind === "external_agent_import") {
      probes.push({
        category: "diffusionProviders",
        id: provider.id,
        enabled: true,
        available: true,
        status: "ready",
        detail:
          provider.kind === "external_brain_agent"
            ? `${provider.isDefault ? "[Default] " : ""}Delegates to external Brain's built-in image model and ingests via import_reference`
            : "Always ready for external diffusion agent push via import_reference",
      });
    } else if (provider.kind === "mcp_tool") {
      const linked = provider.mcpServerId
        ? config.mcps.find((m) => m.id === provider.mcpServerId)
        : undefined;
      const toolOk = Boolean(provider.mcpToolName?.trim());
      const cmdOk =
        linked?.transport === "stdio" && linked.enabled && isCommandAvailable(linked.command);
      const ready = toolOk && cmdOk;
      probes.push({
        category: "diffusionProviders",
        id: provider.id,
        enabled: true,
        available: ready,
        status: ready ? "ready" : "optional_unconfigured",
        detail: !linked
          ? `Linked MCP server '${provider.mcpServerId ?? "(unset)"}' not found in mcps`
          : linked.transport !== "stdio"
            ? `MCP diffusion currently supports stdio transport only (got ${linked.transport})`
            : !linked.enabled
              ? `Linked MCP server '${linked.id}' is disabled — enable it via configure_plugins (mcps)`
              : !toolOk
                ? "Missing mcpToolName (e.g. generate_image)"
                : cmdOk
                  ? `MCP node ready: ${linked.id} -> ${provider.mcpToolName}`
                  : `Linked MCP command not found on PATH: ${linked.command ?? "(unset)"}`,
      });
    } else if (provider.kind === "openai_compatible_image") {
      const creds = resolveDiffusionEnvCredentials(provider);
      const ready = Boolean(creds.baseUrl && creds.apiKey && creds.model);
      probes.push({
        category: "diffusionProviders",
        id: provider.id,
        enabled: true,
        available: ready,
        status: ready ? "ready" : "optional_unconfigured",
        detail: ready
          ? `Configured via env (model=${creds.model})`
          : "Optional: configure a base URL, API key, and model (VIDEOCREATOR_DIFFUSION_BASE_URL/API_KEY/MODEL)",
      });
    } else if (
      provider.kind === "cli_agent" ||
      provider.kind === "agy_cli" ||
      provider.kind === "codex_cli"
    ) {
      const cmd =
        provider.command?.trim() ||
        (provider.kind === "agy_cli" ? "agy" : provider.kind === "codex_cli" ? "codex" : undefined);
      const resolved = isCommandAvailable(cmd);
      probes.push({
        category: "diffusionProviders",
        id: provider.id,
        enabled: true,
        available: resolved,
        status: resolved ? "ready" : "optional_unconfigured",
        detail: resolved
          ? `CLI command resolved: ${cmd}`
          : "Optional CLI command not configured or not on PATH",
      });
    } else {
      const hasUrl = Boolean(provider.endpointUrl);
      probes.push({
        category: "diffusionProviders",
        id: provider.id,
        enabled: true,
        available: hasUrl,
        status: hasUrl ? "ready" : "optional_unconfigured",
        detail: hasUrl
          ? `Protocol HTTP endpoint configured`
          : "Optional endpointUrl not configured",
      });
    }
  }

  for (const mcp of config.mcps) {
    if (!mcp.enabled) {
      probes.push({
        category: "mcps",
        id: mcp.id,
        enabled: false,
        available: false,
        status: "disabled",
        detail: mcp.purpose || "External MCP plugin disabled",
      });
      continue;
    }
    const command = mcp.command?.trim();
    const available = mcp.transport === "http" ? Boolean(mcp.url) : isCommandAvailable(command);
    const usesNpx =
      command &&
      /^npx(?:\.(?:cmd|exe))?$/i.test(path.basename(command)) &&
      mcp.args.some((arg) => arg && !arg.startsWith("-"));
    probes.push({
      category: "mcps",
      id: mcp.id,
      enabled: true,
      available,
      status: available ? "ready" : "unavailable",
      detail:
        mcp.transport === "http"
          ? mcp.url
            ? "HTTP MCP endpoint configured"
            : "Missing MCP URL"
          : available
            ? usesNpx
              ? "Command available via npx (runtime package launched on demand)"
              : `Direct MCP binary ready: ${command}`
            : `Command not found on PATH: ${mcp.command ?? "(unset)"}`,
    });
  }

  for (const skill of config.skills) {
    let resolved: string | undefined;
    try {
      resolved = resolveContainedPath(repoRoot, skill.path);
    } catch {
      resolved = undefined;
    }
    const exists = Boolean(resolved && fs.existsSync(resolved));
    probes.push({
      category: "skills",
      id: skill.id,
      enabled: skill.enabled,
      available: exists,
      status: !skill.enabled ? "disabled" : exists ? "ready" : "unavailable",
      detail: exists ? skill.path : `Built-in skill file not found: ${skill.path}`,
    });
  }

  for (const engine of config.engines) {
    let available = true;
    let detail = engine.notes || engine.kind;
    if (engine.packageName && engine.packageName !== "videocreator/primitives") {
      const pkgDir = path.join(repoRoot, "node_modules", ...engine.packageName.split("/"));
      available = fs.existsSync(pkgDir);
      detail = available
        ? `Package installed: ${engine.packageName}`
        : `Package missing: ${engine.packageName}`;
    } else if (engine.command) {
      available = Boolean(resolveCommandOnPath(engine.command));
      detail = available
        ? `Companion command ready: ${engine.command}`
        : `Companion command not found: ${engine.command}`;
    }
    probes.push({
      category: "engines",
      id: engine.id,
      enabled: engine.enabled,
      available,
      status: !engine.enabled ? "disabled" : available ? "ready" : "unavailable",
      detail,
    });
  }

  for (const tool of config.tools) {
    if (!tool.enabled) {
      probes.push({
        category: "tools",
        id: tool.id,
        enabled: false,
        available: false,
        status: "disabled",
        detail: tool.notes || `Reserved ${tool.category} tool slot (disabled)`,
      });
      continue;
    }
    if (tool.category === "browser_runtime") {
      const configured = toolCommand(repoRoot, tool);
      const resolved = configured
        ? isCommandAvailable(configured)
          ? configured
          : undefined
        : findBrowserExecutable();
      const available = Boolean(resolved);
      probes.push({
        category: "tools",
        id: tool.id,
        enabled: true,
        available,
        status: available ? "ready" : tool.required ? "unavailable" : "optional_unconfigured",
        detail: available
          ? `Browser executable ready: ${resolved}`
          : configured
            ? `Configured browser not found: ${configured}`
            : "No Chromium/Chrome executable found; set command or VIDEOCREATOR_BROWSER_PATH",
      });
    } else if (tool.apiKeyEnv || tool.baseUrlEnv) {
      const hasUrl = Boolean(tool.baseUrlEnv && process.env[tool.baseUrlEnv]?.trim());
      const hasKey = Boolean(tool.apiKeyEnv && process.env[tool.apiKeyEnv]?.trim());
      const available = hasUrl && hasKey;
      probes.push({
        category: "tools",
        id: tool.id,
        enabled: true,
        available,
        status: available ? "ready" : "optional_unconfigured",
        detail: available
          ? `Configured via env (${tool.baseUrlEnv} / ${tool.apiKeyEnv})`
          : `Optional: set ${tool.baseUrlEnv ?? "BASE_URL"} and ${tool.apiKeyEnv ?? "API_KEY"} in .env`,
      });
    } else if (tool.id === "godot-export-templates") {
      const configured = tool.command?.trim();
      const resolvedDir = configured
        ? path.isAbsolute(configured)
          ? configured
          : path.resolve(repoRoot, configured)
        : undefined;
      const versions = resolvedDir ? findGodotTemplateVersions(resolvedDir) : [];
      const available = versions.length > 0;
      probes.push({
        category: "tools",
        id: tool.id,
        enabled: true,
        available,
        status: available ? "ready" : "optional_unconfigured",
        detail: available
          ? `Installed export templates [${versions.join(", ")}]; game.export checks the exact Godot version and selected export preset`
          : "Optional: set command to a Godot export_templates directory containing non-empty official export templates matching your binary version",
      });
    } else {
      const cmd = toolCommand(repoRoot, tool);
      let available = isCommandAvailable(cmd);
      let detail = available
        ? `Tool command ready: ${cmd}`
        : cmd
          ? `Tool command not found on PATH: ${cmd}`
          : "Tool command not configured";
      // Keep direct tool checks fast. Script-based tools also probe their entry point.
      const script = tool.args[0];
      if (available && cmd && script && /\.(?:py|mjs|cjs|js)$/i.test(script)) {
        const scriptPath = path.resolve(repoRoot, script);
        if (!fs.existsSync(scriptPath)) {
          available = false;
          detail = `Tool script not found: ${script}`;
        } else if (tool.probeArgs.length > 0) {
          const [firstProbeArg, ...remainingProbeArgs] = tool.probeArgs;
          const probeArgs =
            firstProbeArg && path.resolve(repoRoot, firstProbeArg) === scriptPath
              ? remainingProbeArgs
              : tool.probeArgs;
          const probed = spawnSync(cmd, [scriptPath, ...probeArgs], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 8000,
            stdio: ["ignore", "pipe", "pipe"],
          });
          available = probed.status === 0;
          const summaryLine = (probed.stdout || probed.stderr || "").trim().split(/\r?\n/)[0];
          detail = available
            ? `Tool ready: ${summaryLine || `${cmd} ${script}`}`
            : `Tool probe failed: ${summaryLine || `exit ${probed.status}`}`;
        }
      }
      probes.push({
        category: "tools",
        id: tool.id,
        enabled: true,
        available,
        status: available ? "ready" : tool.required ? "unavailable" : "optional_unconfigured",
        detail,
      });
    }
  }

  for (const pack of config.assetPacks) {
    if (!pack.enabled) {
      probes.push({
        category: "assetPacks",
        id: pack.id,
        enabled: false,
        available: false,
        status: "disabled",
        detail: pack.notes || "Asset pack disabled",
      });
      continue;
    }
    const resolvedRoot = path.isAbsolute(pack.rootPath)
      ? pack.rootPath
      : path.resolve(repoRoot, pack.rootPath);
    const exists = fs.statSync(resolvedRoot, { throwIfNoEntry: false })?.isDirectory() ?? false;
    if (!exists) {
      probes.push({
        category: "assetPacks",
        id: pack.id,
        enabled: true,
        available: false,
        status: pack.source === "builtin_library" ? "optional_unconfigured" : "unavailable",
        detail: `Asset pack directory not found: ${pack.rootPath}`,
      });
      continue;
    }
    if (pack.source === "builtin_library" || pack.categories.includes("library")) {
      const libCatalog = path.join(resolvedRoot, "catalog.json");
      if (fs.existsSync(libCatalog)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(libCatalog, "utf8").replace(/^\uFEFF/, "")) as {
            projects?: Array<{ relativeDir?: string }>;
          };
          const projects = Array.isArray(parsed.projects) ? parsed.projects : [];
          const installedCount = projects.filter((p) => {
            if (!p.relativeDir) return false;
            const rel = p.relativeDir.replaceAll("\\", "/").replace(/^presets\/library\//, "");
            return fs.existsSync(path.join(resolvedRoot, rel));
          }).length;
          if (projects.length > 0 && installedCount === 0 && pack.source === "builtin_library") {
            probes.push({
              category: "assetPacks",
              id: pack.id,
              enabled: true,
              available: false,
              status: "optional_unconfigured",
              detail: `Catalog indexed (${projects.length} items), but 0 local project dirs installed under ${pack.rootPath}`,
            });
            continue;
          }
          if (pack.categories.length === 1 && pack.categories[0] === "library") {
            probes.push({
              category: "assetPacks",
              id: pack.id,
              enabled: true,
              available: true,
              status: "ready",
              detail: `Library pack ready: ${installedCount}/${projects.length} projects installed (${pack.rootPath})`,
            });
            continue;
          }
        } catch {
          // Fall through to general catalog discovery.
        }
      }
    }
    let catalogCount = 0;
    let itemCount = 0;
    const rootCatalog = path.join(resolvedRoot, "catalog.json");
    if (fs.existsSync(rootCatalog)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(rootCatalog, "utf8").replace(/^\uFEFF/, "")) as {
          assets?: unknown[];
          projects?: unknown[];
        };
        const entries = Array.isArray(parsed.assets)
          ? parsed.assets.length
          : Array.isArray(parsed.projects)
            ? parsed.projects.length
            : 0;
        if (entries > 0) {
          catalogCount++;
          itemCount += entries;
        }
      } catch {
        // Ignore malformed catalog during probe.
      }
    }
    for (const entry of fs.readdirSync(resolvedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "skills" || entry.name === "roles" || entry.name === "library") continue;
      if (!pack.categories.includes("*") && !pack.categories.includes(entry.name as never))
        continue;
      const catFile = path.join(resolvedRoot, entry.name, "catalog.json");
      if (!fs.existsSync(catFile)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(catFile, "utf8").replace(/^\uFEFF/, "")) as {
          assets?: unknown[];
        };
        if (Array.isArray(parsed.assets)) {
          catalogCount++;
          itemCount += parsed.assets.length;
        }
      } catch {
        // Ignore malformed catalog during probe.
      }
    }
    const ready = catalogCount > 0;
    probes.push({
      category: "assetPacks",
      id: pack.id,
      enabled: true,
      available: ready,
      status: ready ? "ready" : "optional_unconfigured",
      detail: ready
        ? `${catalogCount} catalog(s), ${itemCount} item(s) ready (${pack.rootPath})`
        : `Directory exists (${pack.rootPath}) but no matching catalog.json files found`,
    });
  }

  for (const [id, exec] of Object.entries(config.workers.executors)) {
    const runtime = resolveExecutorRuntime(id, exec);
    probes.push({
      category: "workers",
      id,
      enabled: config.workers.enabled,
      available: runtime.available,
      status: !config.workers.enabled
        ? "disabled"
        : runtime.available
          ? "ready"
          : "optional_unconfigured",
      detail: config.workers.enabled
        ? runtime.available
          ? `tier=${runtime.tier} · model=${runtime.effectiveModel} (${runtime.effectiveModelSource}) · effort=${runtime.effectiveEffort} · maxConcurrency=${runtime.maxConcurrency}`
          : `Optional worker unavailable (${exec.binary ?? exec.kind}) · model=${runtime.effectiveModel}`
        : `Optional worker orchestration disabled (model=${runtime.effectiveModel})`,
    });
  }

  return probes;
}

export function getAllowedCustomShotImports(config: PluginRegistryConfig): string[] {
  const allowed = new Set<string>(["react", "remotion", "videocreator/primitives"]);
  for (const engine of config.engines) {
    if (!engine.enabled) continue;
    for (const pkg of engine.allowedCustomShotImports) {
      allowed.add(pkg);
    }
  }
  return [...allowed];
}

export function toOptionalAgentsConfig(registry: PluginRegistryConfig): AgentsConfig | null {
  if (!registry.workers.enabled || !registry.workers.slots) return null;
  return {
    schemaVersion: 1,
    brains: {
      mode: "external_only",
      recommended: "external",
      external: {
        protocol: "mcp",
        preferredHost: registry.brains[0]?.hostHint ?? "antigravity / claude-code / codex",
        notes: registry.brains[0]?.notes ?? "External MCP brain",
      },
    },
    executors: registry.workers.executors,
    workers: registry.workers.slots,
  };
}

function writeRegistryAtomic(filename: string, payload: unknown, createOnly = false): void {
  const temporary = path.join(path.dirname(filename), `.${shortId("plugins")}.tmp`);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
  try {
    if (createOnly) {
      try {
        fs.linkSync(temporary, filename);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    } else {
      fs.renameSync(temporary, filename);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function syncActiveAssetPacks(packs: AssetPackPlugin[], repoRoot = process.cwd()): void {
  defaultPlatformConfigContext.setActiveAssetPacks(repoRoot, packs);
}

export function getActiveAssetPacks(repoRoot?: string): AssetPackPlugin[] | undefined {
  return defaultPlatformConfigContext.getActiveAssetPacks(repoRoot) as
    | AssetPackPlugin[]
    | undefined;
}

export function resetActiveAssetPacks(): void {
  defaultPlatformConfigContext.resetActiveAssetPacks();
}

function mergeArrayById<T extends { id: string }>(
  base: T[],
  override: unknown,
): Record<string, unknown>[] {
  if (!Array.isArray(override)) return base.map((item) => ({ ...item }));
  const result = base.map((item) => ({ ...item }) as Record<string, unknown>);
  for (const rawEntry of override) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id : undefined;
    if (!id) continue;
    const existingIndex = result.findIndex((item) => item.id === id);
    if (entry.$remove === true) {
      if (existingIndex >= 0) result.splice(existingIndex, 1);
      continue;
    }
    const { $remove: _ignored, ...cleanEntry } = entry;
    if (existingIndex >= 0) {
      result[existingIndex] = { ...result[existingIndex], ...cleanEntry };
    } else {
      result.push(cleanEntry);
    }
  }
  return result;
}

export function mergePluginRegistryConfigs(
  base: PluginRegistryConfig,
  overrideRaw: unknown,
): PluginRegistryConfig {
  if (!overrideRaw || typeof overrideRaw !== "object" || Array.isArray(overrideRaw)) {
    throw new PluginRegistryError("Local plugin override must be a JSON object.");
  }
  const override = overrideRaw as Record<string, unknown>;
  if (override.mergeStrategy === "replace") {
    const { mergeStrategy: _ignored, ...rest } = override;
    return validatePluginRegistryConfig(rest);
  }
  const overrideWorkers =
    override.workers && typeof override.workers === "object" && !Array.isArray(override.workers)
      ? (override.workers as Record<string, unknown>)
      : undefined;
  const mergedExecutors =
    overrideWorkers?.executors &&
    typeof overrideWorkers.executors === "object" &&
    !Array.isArray(overrideWorkers.executors)
      ? overrideWorkers.replaceExecutors === true
        ? overrideWorkers.executors
        : {
            ...base.workers.executors,
            ...(overrideWorkers.executors as Record<string, unknown>),
          }
      : base.workers.executors;
  const mergedSlots =
    overrideWorkers?.slots !== undefined
      ? overrideWorkers.slots &&
        typeof overrideWorkers.slots === "object" &&
        !Array.isArray(overrideWorkers.slots) &&
        base.workers.slots
        ? {
            ...base.workers.slots,
            ...(overrideWorkers.slots as Record<string, unknown>),
          }
        : overrideWorkers.slots
      : base.workers.slots;
  const mergedWorkers = overrideWorkers
    ? {
        ...base.workers,
        ...overrideWorkers,
        executors: mergedExecutors,
        slots: mergedSlots,
      }
    : base.workers;

  return validatePluginRegistryConfig({
    schemaVersion: base.schemaVersion,
    mode: base.mode,
    brains: mergeArrayById(base.brains, override.brains),
    diffusionProviders: mergeArrayById(base.diffusionProviders, override.diffusionProviders),
    mcps: mergeArrayById(base.mcps, override.mcps),
    skills: mergeArrayById(base.skills, override.skills),
    engines: mergeArrayById(base.engines, override.engines),
    tools: mergeArrayById(base.tools, override.tools),
    assetPacks: mergeArrayById(base.assetPacks, override.assetPacks),
    workers: mergedWorkers,
  });
}

export function syncActiveToolchain(tools: ToolchainPlugin[], repoRoot = process.cwd()): void {
  defaultPlatformConfigContext.setActiveTools(
    tools
      .filter((tool) => tool.enabled)
      .map((tool) => ({ ...tool, command: toolCommand(repoRoot, tool) })),
  );
}

export function resolveRuntimeToolCommand(toolId: string, fallback: string): string {
  return defaultPlatformConfigContext.resolveRuntimeToolCommand(toolId, fallback);
}

export function resolveConfiguredBrowserExecutable(): string | undefined {
  return defaultPlatformConfigContext.resolveConfiguredBrowserExecutable();
}

export function getActiveToolConfig(toolId: string): ToolchainPlugin | undefined {
  return defaultPlatformConfigContext.getActiveToolConfig(toolId) as ToolchainPlugin | undefined;
}

function reconcileBuiltInSkills(repoRoot: string, configured: SkillPlugin[]): SkillPlugin[] {
  const discovered = discoverPresetSkills(repoRoot);
  if (discovered.length === 0) return configured;
  const byId = new Map(configured.map((skill) => [skill.id, skill]));
  const merged: SkillPlugin[] = [];
  for (const preset of discovered) {
    const existing = byId.get(preset.id);
    merged.push(
      existing
        ? {
            ...preset,
            enabled: existing.enabled,
            tags: existing.tags.length > 0 ? existing.tags : preset.tags,
          }
        : preset,
    );
    byId.delete(preset.id);
  }
  for (const extra of byId.values()) {
    try {
      const resolved = resolveContainedPath(repoRoot, extra.path);
      if (fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
        merged.push(extra);
      }
    } catch {
      // Drop stale or out-of-tree skill entries cleanly.
    }
  }
  return merged.sort((a, b) => a.id.localeCompare(b.id));
}

export function loadOrCreatePluginRegistry(
  repoRoot: string,
  configPath?: string,
  options: { probeAgy?: boolean; skipProbes?: boolean } = {},
): PluginRegistrySnapshot {
  loadProjectEnv(repoRoot);
  const filename = path.resolve(repoRoot, configPath ?? "videocreator.plugins.json");
  const localOverridePath = resolveLocalOverridePath(filename);
  const hasLocalOverride =
    localOverridePath !== filename &&
    (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);
  let config: PluginRegistryConfig;
  try {
    if (fs.existsSync(filename)) {
      config = validatePluginRegistryConfig(
        JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, "")),
      );
      if (
        config.tools.some((tool) => tool.id === "openai-tts" || tool.id === "edge-tts") &&
        !config.tools.some((tool) => tool.id === DEFAULT_KOKORO_TOOL.id)
      ) {
        // Make the built-in slot available to ID-only local overrides on existing TTS-configured registries.
        const openAiIndex = config.tools.findIndex((tool) => tool.id === "openai-tts");
        const insertAt = openAiIndex === -1 ? config.tools.length : openAiIndex + 1;
        config.tools.splice(insertAt, 0, structuredClone(DEFAULT_KOKORO_TOOL));
      }
    } else {
      config = buildDefaultPluginRegistry(repoRoot);
      writeRegistryAtomic(filename, config, true);
    }
    if (hasLocalOverride) {
      const localRaw = JSON.parse(
        fs.readFileSync(localOverridePath, "utf8").replace(/^\uFEFF/, ""),
      );
      config = mergePluginRegistryConfigs(config, localRaw);
    }
    config = {
      ...config,
      skills: reconcileBuiltInSkills(repoRoot, config.skills),
    };
  } catch (error) {
    throw new PluginRegistryError(
      `Could not load plugin registry '${filename}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  syncActiveToolchain(config.tools, repoRoot);
  syncActiveAssetPacks(config.assetPacks, repoRoot);
  const workerRuntimes = options.skipProbes
    ? []
    : resolveAllWorkerRuntimes(config.workers.executors, options);
  return {
    config,
    configPath: filename,
    localOverridePath,
    hasLocalOverride,
    effectiveWritePath: hasLocalOverride ? localOverridePath : filename,
    probes: options.skipProbes ? [] : probePluginRegistry(repoRoot, config),
    workerRuntimes,
    modelRoutingAdvisory: buildModelRoutingAdvisory(config.workers.enabled, workerRuntimes),
  };
}

export interface PluginRegistryPatch {
  brains?: PluginRegistryConfig["brains"];
  diffusionProviders?: PluginRegistryConfig["diffusionProviders"];
  mcps?: PluginRegistryConfig["mcps"];
  skills?: PluginRegistryConfig["skills"];
  engines?: PluginRegistryConfig["engines"];
  tools?: PluginRegistryConfig["tools"];
  assetPacks?: PluginRegistryConfig["assetPacks"];
  workers?: Partial<PluginRegistryConfig["workers"]>;
  target?: PluginSaveTarget;
  /**
   * Controls how array sections (`tools`, `mcps`, `skills`, etc.) are applied:
   * - `"replace"` (default for legacy callers): replaces the entire array when provided.
   * - `"merge"`: merges items by `id` (preserving untouched entries) and merges `workers.executors`/`slots` by key.
   */
  mergeMode?: "replace" | "merge";
}

function mergeTypedArrayById<T extends { id: string }>(base: T[], incoming?: T[]): T[] {
  if (!incoming) return base;
  const order: string[] = [];
  const byId = new Map<string, T>();
  for (const item of base) {
    order.push(item.id);
    byId.set(item.id, item);
  }
  for (const item of incoming) {
    if (!byId.has(item.id)) order.push(item.id);
    byId.set(item.id, item);
  }
  return order.map((id) => byId.get(id)!);
}

export function patchPluginRegistry(
  repoRoot: string,
  configPath: string | undefined,
  patch: PluginRegistryPatch,
): PluginRegistrySnapshot {
  const current = loadOrCreatePluginRegistry(repoRoot, configPath, { skipProbes: true });
  const isMerge = patch.mergeMode === "merge";
  const mergedWorkers = patch.workers
    ? {
        ...current.config.workers,
        ...patch.workers,
        executors:
          patch.workers.executors !== undefined
            ? isMerge
              ? { ...current.config.workers.executors, ...patch.workers.executors }
              : patch.workers.executors
            : current.config.workers.executors,
        slots:
          patch.workers.slots !== undefined
            ? isMerge
              ? { ...current.config.workers.slots, ...patch.workers.slots }
              : patch.workers.slots
            : current.config.workers.slots,
      }
    : current.config.workers;
  const nextConfig = {
    ...current.config,
    brains: isMerge
      ? mergeTypedArrayById(current.config.brains, patch.brains)
      : (patch.brains ?? current.config.brains),
    diffusionProviders: isMerge
      ? mergeTypedArrayById(current.config.diffusionProviders, patch.diffusionProviders)
      : (patch.diffusionProviders ?? current.config.diffusionProviders),
    mcps: isMerge
      ? mergeTypedArrayById(current.config.mcps, patch.mcps)
      : (patch.mcps ?? current.config.mcps),
    skills: isMerge
      ? mergeTypedArrayById(current.config.skills, patch.skills)
      : (patch.skills ?? current.config.skills),
    engines: isMerge
      ? mergeTypedArrayById(current.config.engines, patch.engines)
      : (patch.engines ?? current.config.engines),
    tools: isMerge
      ? mergeTypedArrayById(current.config.tools, patch.tools)
      : (patch.tools ?? current.config.tools),
    assetPacks: isMerge
      ? mergeTypedArrayById(current.config.assetPacks, patch.assetPacks)
      : (patch.assetPacks ?? current.config.assetPacks),
    workers: mergedWorkers,
  };
  return savePluginRegistry(repoRoot, current.configPath, nextConfig, {
    target: patch.target ?? "auto",
  });
}

export function savePluginRegistry(
  repoRoot: string,
  configPath: string,
  rawConfig: unknown,
  options: { target?: PluginSaveTarget } = {},
): PluginRegistrySnapshot {
  loadProjectEnv(repoRoot);
  const validated = validatePluginRegistryConfig(rawConfig);
  const baseFilename = path.resolve(repoRoot, configPath);
  const localOverridePath = resolveLocalOverridePath(baseFilename);
  const localExists =
    localOverridePath !== baseFilename &&
    (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);
  const target = options.target ?? "auto";
  const writeToLocal =
    localOverridePath !== baseFilename &&
    (target === "local" || (target === "auto" && localExists));
  const writePath = writeToLocal ? localOverridePath : baseFilename;
  const payload = writeToLocal ? { mergeStrategy: "replace", ...validated } : validated;
  writeRegistryAtomic(writePath, payload);
  syncActiveToolchain(validated.tools, repoRoot);
  syncActiveAssetPacks(validated.assetPacks, repoRoot);
  const hasLocalOverride =
    localOverridePath !== baseFilename &&
    (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);
  const workerRuntimes = resolveAllWorkerRuntimes(validated.workers.executors);
  return {
    config: validated,
    configPath: baseFilename,
    localOverridePath,
    hasLocalOverride,
    effectiveWritePath: hasLocalOverride ? localOverridePath : baseFilename,
    probes: probePluginRegistry(repoRoot, validated),
    workerRuntimes,
    modelRoutingAdvisory: buildModelRoutingAdvisory(validated.workers.enabled, workerRuntimes),
  };
}
