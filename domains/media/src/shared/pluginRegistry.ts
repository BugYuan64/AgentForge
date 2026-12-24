import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  defaultPlatformConfigContext,
  detectEnableChanges as detectKernelEnableChanges,
  findBrowserExecutable,
  findGodotTemplateVersions,
  loadProjectEnv,
  mergePluginRegistryConfigs as mergeKernelPluginRegistryConfigs,
  mergeWorkersSection,
  migratePluginRegistryV2ToV3 as migrateKernelPluginRegistryV2ToV3,
  normalizeLegacyOverrides,
  PluginRegistryError,
  type PluginRegistryPatch,
  type PluginSaveTarget,
  resolveCommandOnPath,
  resolveLocalOverridePath,
  validatePluginRegistryConfig as validateKernelPluginRegistryConfig,
} from "../../../../platform/config/index.js";
import { isUnadaptedL0ToolId } from "../../../../platform/contracts/pluginRegistry.js";
import { ENGINE_SELECTION_POLICY } from "../../../../platform/contracts/workflowNode.js";
import { defaultToolDriverRegistry } from "../../../../platform/plugins/toolDriver.js";
import {
  buildModelRoutingAdvisory,
  resolveAllWorkerRuntimes,
  resolveExecutorRuntime,
} from "../video-code/workerRuntime.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../video-diffusion/videoGenProviders.js";
import {
  type AgentsConfig,
  type AssetPackPlugin,
  allDomainTools,
  allImageProviders,
  type DetectedAgent,
  type DiffusionProviderPlugin,
  DOMAIN_TOOL_POOLS,
  type DomainToolPoolKey,
  EnableAuditRecordSchema,
  type ExternalMcpPlugin,
  type ModelRoutingAdvisory,
  type PendingEnableApproval,
  type PluginProbeItem,
  type PluginRegistryConfig,
  PluginRegistryConfigSchema,
  RESOURCE_POOLS,
  type ResolvedWorkerRuntime,
  ResourceEnableApprovalError,
  type SkillPlugin,
  type ToolchainPlugin,
} from "./contracts/index.js";
import { shortId } from "./hash.js";
import { defaultDataRoot, resolveContainedPath } from "./paths.js";

export {
  PluginRegistryError,
  type PluginRegistryPatch,
  type PluginSaveTarget,
  resolveLocalOverridePath,
};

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
      rootPath: "domains/media/presets",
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
      rootPath: "domains/media/presets/library",
      categories: ["library"],
      priority: 100,
      licenseNote: "Per-project MIT / Apache-2.0 / Public-Demo-Attribution (see catalog.json)",
      notes:
        "Curated Top 40 cross-platform engineering showcase library. Project directories under domains/media/presets/library/*/ are optional local installs.",
    },
    {
      id: "builtin-methodology-packs",
      name: "Opt-in Prompt Methodology Packs (Cinematic Motion & Static Visual)",
      enabled: false,
      source: "builtin_presets",
      rootPath: "domains/media/presets/methodology-packs",
      categories: ["methodology-packs"],
      priority: 50,
      licenseNote: "MIT (repository-authored methodology reference JSONs)",
      notes:
        "Optional methodology catalogs (impact-macros, camera-and-physics, safety-protocols, tension-i2v-patterns, anti-collapse, layout-skeletons, series-quotas) kept off by default so baseline prompts stay style-neutral.",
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

function discoverPresetSkills(
  repoRoot: string,
  skipDescriptionIds?: ReadonlySet<string>,
): SkillPlugin[] {
  const roots: Array<{ relRoot: string; extraTags: string[] }> = [
    { relRoot: "host/skills", extraTags: [] },
    { relRoot: "domains/modeling/skills", extraTags: [] },
    { relRoot: "domains/game/skills", extraTags: [] },
    { relRoot: "domains/media/skills/builtin", extraTags: [] },
    { relRoot: "domains/media/skills/styles", extraTags: ["style"] },
  ];
  const seen = new Set<string>();
  const skills: SkillPlugin[] = [];
  for (const { relRoot, extraTags } of roots) {
    const skillsDir = path.join(repoRoot, relRoot);
    if (!fs.existsSync(skillsDir)) continue;
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || seen.has(entry.name)) continue;
      const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      seen.add(entry.name);
      const description = skipDescriptionIds?.has(entry.name)
        ? `Pluggable domain skill (${entry.name})`
        : (extractSkillFrontmatterDescription(skillFile) ??
          `Pluggable domain skill (${entry.name})`);
      skills.push({
        id: entry.name,
        name: entry.name,
        enabled: true,
        source: "builtin_preset",
        path: `${relRoot}/${entry.name}/SKILL.md`,
        tags: [...new Set([...entry.name.split("-").filter(Boolean), ...extraTags])],
        description,
      });
    }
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
    "domains/media/tools/kokoro_tts.py",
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
  probeArgs: ["domains/media/tools/kokoro_tts.py", "--probe"],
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
    "Optional offline Kokoro-82M multi-language TTS via sherpa-onnx. Auto-discovers .local/kokoro-multi-lang-v1_1 or .local/atelier/kokoro-multi-lang-v1_1 (or KOKORO_MODEL_DIR). Enable in agentforge.plugins.local.json when local model is installed.",
};

export function buildDefaultPluginRegistry(repoRoot: string): PluginRegistryConfig {
  const presetSkills = discoverPresetSkills(repoRoot);
  return validatePluginRegistryConfig({
    schemaVersion: 3,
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
          "Primary control entry via stdio Gateway MCP (`npm run mcp:gateway`) or standalone domain MCP/CLIs (`mcp:media`, `mcp:modeling`, `mcp:game`). VideoCreator has no built-in brain.",
      },
    ],
    imageProviders: [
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
        id: "agy-image",
        name: "Antigravity CLI Image Generator",
        kind: "agy_cli",
        command: "agy",
        enabled: true,
        isDefault: false,
        mediaKinds: ["image"],
        timeoutSec: 360,
      },
      {
        id: "codex-image",
        name: "Codex CLI Built-in Image Generator",
        kind: "codex_cli",
        command: "codex",
        enabled: false,
        isDefault: false,
        mediaKinds: ["image"],
        timeoutSec: 600,
        notes:
          "Uses the local Codex CLI image generation tool. Legacy alias: openai-compatible-image.",
      },
      {
        id: "comfyui-mcp",
        name: "ComfyUI CLI + MCP Image Generator (Optional)",
        kind: "mcp_tool",
        transport: "stdio",
        command: "uvx",
        args: ["comfy-mcp"],
        env: { DO_NOT_TRACK: "1" },
        mcpToolName: "generate_image",
        mcpArgsTemplate: { prompt: "{{prompt}}", wait: true, timeout_seconds: 60 },
        enabled: false,
        isDefault: false,
        mediaKinds: ["image"],
        timeoutSec: 120,
        purpose:
          "Run local or remote ComfyUI workflows and generate reference or asset images via MCP.",
        recommendedFor: ["product_promo", "motion_poster", "tech_explainer"],
      },
    ],
    videoProviders: structuredClone(BUILT_IN_VIDEO_PROVIDER_TEMPLATES),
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
    ],
    modelingTools: [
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
        transport: "stdio",
        command: "npx",
        args: ["-y", "-p", "sculta-3d", "sculta-mcp"],
        env: {},
        purpose: "Generate watertight hard-surface .glb 3D models and .svg technical blueprints.",
        recommendedFor: ["product_promo", "tech_explainer", "motion_poster"],
        licenseNote: "GPL-3.0-or-later (invoke strictly as external companion MCP/CLI process)",
      },
    ],
    browserCapture: [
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
    ],
    audioTools: [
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
      DEFAULT_KOKORO_TOOL,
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
        args: ["domains/media/tools/asr_transcribe.py"],
        probeArgs: ["domains/media/tools/asr_transcribe.py", "--version"],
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
    ],
    mediaTools: [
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
    ],
    gameTools: [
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
    ],
    assetPacks: buildDefaultAssetPacks(),
    roles: {
      brain: {
        enabled: true,
        entries: [
          {
            id: "external-mcp-brain",
            name: "External MCP Brain (Antigravity / Claude Code / Codex / Cursor)",
            protocol: "mcp",
            enabled: true,
            preferred: true,
            hostHint: "antigravity / claude-code / codex / cursor",
            notes:
              "Primary control entry via stdio MCP (`npm run mcp:gateway`). VideoCreator has no built-in brain.",
          },
        ],
      },
      workers: {
        enabled: false,
        notes:
          "Optional parallel coding workers (shot_coder, template_filler, blender_scene_coder). Independent from director and visualReviewer.",
        adapters: [
          {
            candidateId: "codex-cli",
            executorId: "codex-cli",
            enabled: true,
            currentModel: null,
            currentEffort: "max",
            notes: "Codex CLI parallel coding worker adapter",
          },
          {
            candidateId: "agy-cli",
            executorId: "agy-cli",
            enabled: true,
            currentModel: null,
            currentEffort: "xhigh",
            notes: "Antigravity CLI coding worker adapter",
          },
          {
            candidateId: "claude-cli",
            executorId: "claude-cli",
            enabled: true,
            currentModel: null,
            currentEffort: "max",
            notes: "Claude Code CLI coding worker adapter",
          },
        ],
        lastUsed: {
          concurrency: 4,
          allocationSet: [
            {
              slotIndex: 0,
              adapterId: "codex-cli",
              candidateId: "codex-cli",
              model: null,
              effort: "max",
            },
            {
              slotIndex: 1,
              adapterId: "codex-cli",
              candidateId: "codex-cli",
              model: null,
              effort: "max",
            },
            {
              slotIndex: 2,
              adapterId: "codex-cli",
              candidateId: "codex-cli",
              model: null,
              effort: "max",
            },
            {
              slotIndex: 3,
              adapterId: "codex-cli",
              candidateId: "codex-cli",
              model: null,
              effort: "max",
            },
          ],
        },
      },
    },
    workers: {
      enabled: false,
      notes:
        "Optional pluggable worker orchestration. Keep disabled when external MCP brains author shots directly.",
      executors: {
        "codex-cli": {
          kind: "codex_cli",
          enabled: true,
          binary: "codex",
          currentModel: null,
          currentEffort: "max",
          effort: "max",
          tier: "high",
          maxConcurrency: 6,
          capabilities: ["multimodal", "director", "visual_reviewer", "remotion_tsx", "complex_3d"],
          recommendedRoles: [
            "director",
            "visual_reviewer",
            "shot_coder",
            "template_filler",
            "blender_scene_coder",
          ],
          notes:
            "Codex CLI adapter (per-session --model / reasoning effort; isolated agentforge-worker profile).",
          extraArgs: [],
        },
        "claude-cli": {
          kind: "claude_cli",
          enabled: true,
          binary: "claude",
          currentModel: null,
          currentEffort: "max",
          effort: "max",
          tier: "high",
          maxConcurrency: 4,
          capabilities: ["multimodal", "director", "visual_reviewer", "remotion_tsx"],
          recommendedRoles: [
            "director",
            "visual_reviewer",
            "shot_coder",
            "template_filler",
            "blender_scene_coder",
          ],
          notes: "Claude Code CLI adapter (per-session --model / --effort; strict Zero-MCP).",
          extraArgs: [],
        },
        "agy-cli": {
          kind: "agy_cli",
          enabled: true,
          binary: "agy",
          currentModel: null,
          currentEffort: "xhigh",
          effort: "xhigh",
          tier: "high",
          maxConcurrency: 2,
          capabilities: ["multimodal", "director", "visual_reviewer", "remotion_tsx"],
          recommendedRoles: [
            "director",
            "visual_reviewer",
            "shot_coder",
            "template_filler",
            "blender_scene_coder",
          ],
          notes:
            "Antigravity CLI multimodal adapter (per-session --model / inline Zero-MCP settings).",
          extraArgs: [],
        },
        "builtin-api": {
          kind: "builtin_api",
          enabled: false,
          currentModel: null,
          tier: "balanced",
          maxConcurrency: 2,
          capabilities: ["multimodal", "director", "visual_reviewer"],
          recommendedRoles: ["director", "visual_reviewer"],
          notes:
            "Optional OpenAI-compatible / Anthropic Messages HTTP API executor. Store secrets in .env and enable via Option B approval.",
          extraArgs: [],
        },
        "deterministic-local": {
          kind: "deterministic_local",
          enabled: true,
          currentModel: "deterministic-local",
          modelFamily: "deterministic",
          extraArgs: [],
        },
      },
      slots: {
        director: {
          enabled: true,
          primary: "codex-cli",
          primaryCandidateId: "codex-cli",
          fallback: "agy-cli",
          fallbackCandidateId: "agy-cli",
          lastUsed: {
            adapterId: "codex-cli",
            candidateId: "codex-cli",
            model: null,
            effort: "max",
          },
          adapters: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Codex CLI structured planning and spec refinement director",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "xhigh",
              notes: "Antigravity CLI multimodal creative director",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Claude Code CLI creative director",
            },
          ],
          candidates: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Codex CLI structured planning and spec refinement director",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "xhigh",
              notes: "Antigravity CLI multimodal creative director",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Claude Code CLI creative director",
            },
          ],
          maxConcurrency: 1,
          timeoutSec: 180,
          maxRetries: 1,
          skills: [
            "product-promo",
            "tech-explainer",
            "narrative-storytelling",
            "music-beat-mv",
            "cinematic-action-prompt",
          ],
        },
        template_filler: {
          enabled: true,
          primary: "codex-cli",
          primaryCandidateId: "codex-cli",
          lastUsed: {
            adapterId: "codex-cli",
            candidateId: "codex-cli",
            model: null,
            effort: "max",
          },
          adapters: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Codex CLI template props filler",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "xhigh",
              notes: "Antigravity CLI template props filler",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Claude Code CLI template props filler",
            },
          ],
          candidates: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Codex CLI template props filler",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "xhigh",
              notes: "Antigravity CLI template props filler",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Claude Code CLI template props filler",
            },
          ],
          maxConcurrency: 4,
          timeoutSec: 180,
          maxRetries: 1,
          skills: ["marketing-batch", "motion-poster"],
        },
        shot_coder: {
          enabled: true,
          primary: "codex-cli",
          primaryCandidateId: "codex-cli",
          lastUsed: {
            adapterId: "codex-cli",
            candidateId: "codex-cli",
            model: null,
            effort: "max",
          },
          adapters: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Codex CLI parallel Remotion TSX shot coder",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "xhigh",
              notes: "Antigravity CLI shot coder",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Claude Code CLI shot coder",
            },
          ],
          candidates: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Codex CLI parallel Remotion TSX shot coder",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "xhigh",
              notes: "Antigravity CLI shot coder",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Claude Code CLI shot coder",
            },
          ],
          maxConcurrency: 4,
          timeoutSec: 180,
          maxRetries: 1,
          skills: ["ui-demo", "data-viz"],
        },
        visual_reviewer: {
          enabled: true,
          primary: "agy-cli",
          primaryCandidateId: "agy-cli",
          fallback: "codex-cli",
          fallbackCandidateId: "codex-cli",
          lastUsed: {
            adapterId: "agy-cli",
            candidateId: "agy-cli",
            model: null,
            effort: "xhigh",
          },
          adapters: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Codex CLI multimodal visual reviewer with image attachments",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "xhigh",
              notes: "Antigravity CLI multimodal visual reviewer",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Claude Code CLI multimodal visual reviewer",
            },
          ],
          candidates: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Codex CLI multimodal visual reviewer with image attachments",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "xhigh",
              notes: "Antigravity CLI multimodal visual reviewer",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Claude Code CLI multimodal visual reviewer",
            },
          ],
          maxConcurrency: 1,
          requiresMultimodal: true,
          heterogeneousPolicy: "warn_same_family",
          timeoutSec: 180,
          maxRetries: 1,
          skills: ["visual-qc-review"],
        },
        blender_scene_coder: {
          enabled: true,
          primary: "codex-cli",
          primaryCandidateId: "codex-cli",
          lastUsed: {
            adapterId: "codex-cli",
            candidateId: "codex-cli",
            model: null,
            effort: "max",
          },
          adapters: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Codex CLI parallel Blender 5.3+ scene script coder",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "xhigh",
              notes: "Antigravity CLI Blender scene coder",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Claude Code CLI Blender scene coder",
            },
          ],
          candidates: [
            {
              candidateId: "codex-cli",
              executorId: "codex-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Codex CLI parallel Blender 5.3+ scene script coder",
            },
            {
              candidateId: "agy-cli",
              executorId: "agy-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "xhigh",
              notes: "Antigravity CLI Blender scene coder",
            },
            {
              candidateId: "claude-cli",
              executorId: "claude-cli",
              enabled: true,
              currentModel: null,
              currentEffort: "max",
              notes: "Claude Code CLI Blender scene coder",
            },
          ],
          maxConcurrency: 4,
          timeoutSec: 240,
          maxRetries: 1,
          skills: ["3d-blender-modeling"],
        },
      },
    },
  });
}

export function migratePluginRegistryV2ToV3(raw: unknown): PluginRegistryConfig {
  return migrateKernelPluginRegistryV2ToV3(raw, {
    defaultKokoroTool: () => structuredClone(DEFAULT_KOKORO_TOOL),
  });
}

export function validatePluginRegistryConfig(raw: unknown): PluginRegistryConfig {
  return validateKernelPluginRegistryConfig(raw, {
    defaultAssetPacks: buildDefaultAssetPacks,
    defaultKokoroTool: () => structuredClone(DEFAULT_KOKORO_TOOL),
  });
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

function disabledProbe(category: PluginProbeItem["category"], id: string): PluginProbeItem {
  return {
    category,
    id,
    enabled: false,
    available: false,
    status: "disabled",
    detail: "Disabled in plugin registry",
  };
}

function probeMcpAvailability(
  repoRoot: string,
  mcp: Pick<ExternalMcpPlugin, "command" | "url"> & { transport?: ExternalMcpPlugin["transport"] },
): { available: boolean; detail: string } {
  if (mcp.transport === "http") {
    return {
      available: Boolean(mcp.url),
      detail: mcp.url ? "HTTP MCP endpoint configured" : "Missing MCP URL",
    };
  }
  if (!mcp.transport) return { available: false, detail: "Missing MCP transport" };
  const command = mcp.command?.trim();
  const available = isCommandAvailable(
    command?.startsWith("./") ? path.resolve(repoRoot, command) : command,
  );
  return {
    available,
    detail: available
      ? `MCP launcher ready: ${command}`
      : `MCP command not found on PATH: ${command ?? "(unset)"}`,
  };
}

export function disabledParentToolDetail(
  tool: ToolchainPlugin,
  tools: readonly ToolchainPlugin[],
): string | undefined {
  const { parentToolId } = tool;
  if (!parentToolId) return undefined;
  if (tools.some((entry) => entry.id === parentToolId && entry.enabled === false)) {
    return `Disabled because parent engine '${parentToolId}' is disabled in plugin registry`;
  }
  return undefined;
}

export function listGameEngineSummaries(
  config: PluginRegistryConfig,
  probes: PluginProbeItem[] = [],
) {
  const availableIds = new Set(
    probes
      .filter(
        ({ category, available }) =>
          available && (category === "gameTools" || category === "tools"),
      )
      .map(({ id }) => id),
  );
  const engines = config.gameTools
    .filter((tool) => tool.category === "game_engine")
    .map((tool) => ({
      engineId: tool.engineId ?? tool.id,
      toolId: tool.id,
      name: tool.name,
      enabled: tool.enabled,
      available: tool.enabled && availableIds.has(tool.id),
      addonToolIds: config.gameTools
        .filter((addon) => addon.parentToolId === tool.id)
        .map((addon) => addon.id),
    }));
  return { engineSelectionPolicy: ENGINE_SELECTION_POLICY, engines } as const;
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
      available: brain.enabled,
      status: brain.enabled ? "ready" : "disabled",
      detail: brain.enabled
        ? `External MCP entry (${brain.hostHint})`
        : "Disabled in plugin registry",
    });
  }

  for (const provider of allImageProviders(config)) {
    if (!provider.enabled) {
      probes.push({
        category: "imageProviders",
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
        category: "imageProviders",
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
      const { available, detail } = !provider.mcpToolName?.trim()
        ? { available: false, detail: "Missing mcpToolName (e.g. generate_image)" }
        : probeMcpAvailability(repoRoot, provider);
      probes.push({
        category: "imageProviders",
        id: provider.id,
        enabled: true,
        available,
        status: available ? "ready" : "optional_unconfigured",
        detail,
      });
    } else if (provider.kind === "openai_compatible_image") {
      const creds = resolveDiffusionEnvCredentials(provider);
      const ready = Boolean(creds.baseUrl && creds.apiKey && creds.model);
      probes.push({
        category: "imageProviders",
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
        category: "imageProviders",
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
        category: "imageProviders",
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

  for (const provider of config.videoProviders) {
    if (!provider.enabled) {
      probes.push({
        category: "videoProviders",
        id: provider.id,
        enabled: false,
        available: false,
        status: "disabled",
        detail: "Optional diffusion video provider disabled (plate_animated fallback unaffected)",
      });
      continue;
    }
    if (provider.kind === "external_brain_agent") {
      probes.push({
        category: "videoProviders",
        id: provider.id,
        enabled: true,
        available: true,
        status: "ready",
        detail: "Delegates video generation to external Brain and ingests via import_reference",
      });
    } else if (provider.kind === "mcp_tool") {
      if (!provider.transport) {
        probes.push({
          category: "videoProviders",
          id: provider.id,
          enabled: true,
          available: false,
          status: "optional_unconfigured",
          detail: "MCP video provider has no transport configured",
        });
      } else {
        const { available, detail } = probeMcpAvailability(repoRoot, {
          transport: provider.transport,
          command: provider.command,
          url: provider.url,
        });
        probes.push({
          category: "videoProviders",
          id: provider.id,
          enabled: true,
          available,
          status: available ? "ready" : "optional_unconfigured",
          detail,
        });
      }
    } else if (provider.kind === "http_api") {
      const baseUrlEnv = provider.baseUrlEnv?.trim();
      const apiKeyEnv = provider.apiKeyEnv?.trim();
      const modelEnv = provider.modelEnv?.trim();
      const baseUrl = baseUrlEnv ? process.env[baseUrlEnv]?.trim() : undefined;
      const apiKey = apiKeyEnv ? process.env[apiKeyEnv]?.trim() : undefined;
      const model = (modelEnv ? process.env[modelEnv]?.trim() : undefined) || provider.defaultModel;
      const missing: string[] = [];
      if (!baseUrl) missing.push(baseUrlEnv ?? "baseUrlEnv");
      if (!apiKey) missing.push(apiKeyEnv ?? "apiKeyEnv");
      if (!model) missing.push(modelEnv ?? "defaultModel");
      const ok = missing.length === 0 && /^https?:\/\//i.test(baseUrl ?? "");
      probes.push({
        category: "videoProviders",
        id: provider.id,
        enabled: true,
        available: ok,
        status: ok ? "ready" : "optional_unconfigured",
        detail: ok
          ? `HTTP video API configured (${baseUrlEnv ?? "env"}, endpoint=${provider.endpointPath ?? "/videos"})`
          : `Missing/invalid env for HTTP video provider: ${missing.join(", ") || "invalid baseUrl scheme"}`,
      });
    } else {
      const cmd = provider.command?.trim();
      const home = process.env.USERPROFILE ?? process.env.HOME;
      const klingFallback =
        cmd === "kling-plugin" && home
          ? process.platform === "win32"
            ? path.join(home, ".kling", "bin", "kling-plugin.cmd")
            : path.join(home, ".kling", "bin", "kling-plugin")
          : undefined;
      const resolved =
        (cmd ? isCommandAvailable(cmd) : false) ||
        Boolean(klingFallback && fs.existsSync(klingFallback));
      probes.push({
        category: "videoProviders",
        id: provider.id,
        enabled: true,
        available: resolved,
        status: resolved ? "ready" : "optional_unconfigured",
        detail: resolved
          ? `CLI command resolved: ${cmd === "kling-plugin" && !isCommandAvailable(cmd) ? klingFallback : cmd}`
          : "Optional video provider command not configured or not on PATH",
      });
    }
  }

  for (const skill of config.skills) {
    if (!skill.enabled) {
      probes.push(disabledProbe("skills", skill.id));
      continue;
    }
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
      status: exists ? "ready" : "unavailable",
      detail: exists ? skill.path : `Built-in skill file not found: ${skill.path}`,
    });
  }

  for (const engine of config.engines) {
    if (!engine.enabled) {
      probes.push(disabledProbe("engines", engine.id));
      continue;
    }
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
      status: available ? "ready" : "unavailable",
      detail,
    });
  }

  const tools = allDomainTools(config);
  for (const [pool, tool] of DOMAIN_TOOL_POOLS.flatMap((pool) =>
    config[pool].map((tool) => [pool, tool] as const),
  )) {
    const parentDetail = disabledParentToolDetail(tool, tools);
    if (parentDetail) {
      probes.push({ ...disabledProbe(pool, tool.id), detail: parentDetail });
      continue;
    }
    if (!tool.enabled) {
      probes.push({
        category: pool,
        id: tool.id,
        enabled: false,
        available: false,
        status: "disabled",
        detail: tool.notes || `Reserved ${tool.category} tool slot (disabled)`,
      });
      continue;
    }
    if (isUnadaptedL0ToolId(tool.id)) {
      probes.push({
        category: pool,
        id: tool.id,
        enabled: true,
        available: false,
        status: "unimplemented_slot",
        detail: `No runtime plugin adapter is registered for '${tool.id}' yet (adapt before pooling).`,
      });
      continue;
    }
    const registeredDriver = defaultToolDriverRegistry.get(tool.id);
    if (
      registeredDriver &&
      !tool.transport &&
      tool.id !== "godot-export-templates" &&
      tool.category !== "browser_runtime" &&
      !tool.apiKeyEnv &&
      !tool.baseUrlEnv &&
      !(tool.args[0] && /\.(?:py|mjs|cjs|js)$/i.test(tool.args[0]))
    ) {
      const resolvedCmd = toolCommand(repoRoot, tool);
      const driverProbe = registeredDriver.probe(
        {
          id: tool.id,
          enabled: tool.enabled,
          command: resolvedCmd,
          args: tool.args,
          probeArgs: tool.probeArgs,
          env: tool.env,
        },
        { repoRoot },
      );
      if (driverProbe && !(driverProbe instanceof Promise)) {
        probes.push({
          category: pool,
          id: tool.id,
          enabled: true,
          available: driverProbe.available,
          status: driverProbe.available
            ? "ready"
            : tool.required
              ? "unavailable"
              : "optional_unconfigured",
          detail: driverProbe.detail,
        });
        continue;
      }
    }
    if (tool.transport) {
      const { available, detail } = probeMcpAvailability(repoRoot, tool);
      probes.push({
        category: pool,
        id: tool.id,
        enabled: true,
        available,
        status: available ? "ready" : "optional_unconfigured",
        detail,
      });
    } else if (tool.category === "browser_runtime") {
      const configured = toolCommand(repoRoot, tool);
      const resolved = configured
        ? isCommandAvailable(configured)
          ? configured
          : undefined
        : findBrowserExecutable();
      const available = Boolean(resolved);
      probes.push({
        category: pool,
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
        category: pool,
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
        category: pool,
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
        category: pool,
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

  const expertActiveExecutorIds = new Set<string>();
  for (const expertBinding of [
    config.roles?.director ?? config.workers.slots?.director,
    config.roles?.visualReviewer ?? config.workers.slots?.visual_reviewer,
  ]) {
    if (!expertBinding || expertBinding.enabled === false) continue;
    if (expertBinding.primary) expertActiveExecutorIds.add(expertBinding.primary);
    if (expertBinding.fallback) expertActiveExecutorIds.add(expertBinding.fallback);
    for (const cand of expertBinding.candidates ?? []) {
      if (cand.enabled) expertActiveExecutorIds.add(cand.executorId);
    }
  }

  for (const [id, exec] of Object.entries(config.executors ?? config.workers.executors)) {
    const usedByEnabledExpert = expertActiveExecutorIds.has(id);
    if (!exec.enabled || (!config.workers.enabled && !usedByEnabledExpert)) {
      probes.push(disabledProbe("workers", id));
      continue;
    }
    const runtime = resolveExecutorRuntime(id, exec);
    probes.push({
      category: "workers",
      id,
      enabled: true,
      available: runtime.available,
      status: runtime.available ? "ready" : "optional_unconfigured",
      detail: runtime.available
        ? `tier=${runtime.tier}, model=${runtime.effectiveModel} (${runtime.effectiveModelSource}), effort=${runtime.effectiveEffort}, maxConcurrency=${runtime.maxConcurrency}`
        : `Optional executor unavailable (${exec.binary ?? exec.kind}), model=${runtime.effectiveModel}`,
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
    // Preserve disabled definitions for slot validation and explicit dispatch errors.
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

function mergeArrayById(
  base: readonly { id: string }[],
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
  return mergeKernelPluginRegistryConfigs(base, overrideRaw, {
    defaultAssetPacks: buildDefaultAssetPacks,
    defaultKokoroTool: () => structuredClone(DEFAULT_KOKORO_TOOL),
  });
}

export function syncActiveToolchain(
  config: PluginRegistryConfig | ToolchainPlugin[],
  repoRoot = process.cwd(),
): void {
  const tools = Array.isArray(config) ? config : allDomainTools(config);
  defaultPlatformConfigContext.setConfiguredTools(
    tools.map((tool) => ({
      ...tool,
      enabled: tool.enabled && !disabledParentToolDetail(tool, tools),
      command: toolCommand(repoRoot, tool),
    })),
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
  const disabledIds = new Set(
    configured.filter((skill) => !skill.enabled).map((skill) => skill.id),
  );
  const discovered = discoverPresetSkills(repoRoot, disabledIds);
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
            description: existing.enabled
              ? preset.description
              : existing.description || preset.description,
            tags: existing.tags.length > 0 ? existing.tags : preset.tags,
          }
        : preset,
    );
    byId.delete(preset.id);
  }
  for (const extra of byId.values()) {
    try {
      const resolved = resolveContainedPath(repoRoot, extra.path);
      if (!extra.enabled || fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
        merged.push(extra);
      }
    } catch {
      // Drop stale or out-of-tree skill entries cleanly.
    }
  }
  return merged.sort((a, b) => a.id.localeCompare(b.id));
}

function readRegistry(repoRoot: string, configPath: string | undefined, createMissing: boolean) {
  loadProjectEnv(repoRoot);
  const filename = path.resolve(repoRoot, configPath ?? "agentforge.plugins.json");
  const localOverridePath = resolveLocalOverridePath(filename);
  const hasLocalOverride =
    localOverridePath !== filename &&
    (fs.statSync(localOverridePath, { throwIfNoEntry: false })?.isFile() ?? false);
  let config: PluginRegistryConfig;
  try {
    const exists = fs.existsSync(filename);
    const raw: unknown = exists
      ? JSON.parse(fs.readFileSync(filename, "utf8").replace(/^\uFEFF/, ""))
      : buildDefaultPluginRegistry(repoRoot);
    config = validatePluginRegistryConfig(raw);
    if (!exists && createMissing) writeRegistryAtomic(filename, config, true);
    if (hasLocalOverride) {
      const localRaw: unknown = JSON.parse(
        fs.readFileSync(localOverridePath, "utf8").replace(/^\uFEFF/, ""),
      );
      const parsedBase = PluginRegistryConfigSchema.parse(raw);
      config = mergePluginRegistryConfigs(
        { ...parsedBase, assetPacks: config.assetPacks },
        localRaw,
      );
    }
    config.skills = reconcileBuiltInSkills(repoRoot, config.skills);
  } catch (error) {
    throw new PluginRegistryError(
      `Could not load plugin registry '${filename}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return { config, configPath: filename, localOverridePath, hasLocalOverride };
}

export function loadOrCreatePluginRegistry(
  repoRoot: string,
  configPath?: string,
  options: { probeAgy?: boolean; skipProbes?: boolean } = {},
): PluginRegistrySnapshot {
  const {
    config,
    configPath: filename,
    localOverridePath,
    hasLocalOverride,
  } = readRegistry(repoRoot, configPath, true);
  syncActiveToolchain(config, repoRoot);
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
    modelRoutingAdvisory: buildModelRoutingAdvisory(
      config.workers.enabled,
      workerRuntimes,
      config.workers.slots,
    ),
  };
}

export function detectEnableChanges(
  current: PluginRegistryConfig,
  next: PluginRegistryConfig,
): PendingEnableApproval[] {
  return detectKernelEnableChanges(current, next);
}

export function patchPluginRegistry(
  repoRoot: string,
  configPath: string | undefined,
  patch: PluginRegistryPatch,
): PluginRegistrySnapshot {
  const current = readRegistry(repoRoot, configPath, false);
  const isMerge = patch.mergeMode === "merge";
  const override = { ...patch } as Record<string, unknown>;
  normalizeLegacyOverrides(current.config, override);
  const pools = Object.fromEntries(
    RESOURCE_POOLS.map((pool) => {
      let entries: readonly { id: string }[] = current.config[pool];
      if (!isMerge) {
        if (
          patch[pool] !== undefined ||
          (pool === "imageProviders" && patch.diffusionProviders !== undefined)
        ) {
          entries = [];
        } else if (pool === "imageProviders" && patch.mcps !== undefined) {
          entries = current.config.imageProviders.filter(
            (provider) => provider.id !== "comfy-mcp" && provider.id !== "comfyui-mcp",
          );
        } else if (DOMAIN_TOOL_POOLS.some((key) => key === pool)) {
          entries = current.config[pool as DomainToolPoolKey].filter((tool) =>
            tool.transport ? patch.mcps === undefined : patch.tools === undefined,
          );
        }
      }
      return [pool, mergeArrayById(entries, override[pool])];
    }),
  );
  const mergedWorkers = mergeWorkersSection(current.config.workers, patch.workers, !isMerge);
  const mergedExecutors =
    patch.executors !== undefined
      ? isMerge
        ? {
            ...(current.config.executors ?? current.config.workers.executors),
            ...patch.executors,
          }
        : patch.executors
      : patch.workers?.executors !== undefined
        ? (mergedWorkers as { executors?: unknown }).executors
        : current.config.executors;
  const preservedWorkerRoleMeta =
    current.config.roles?.workers?.adapters || current.config.roles?.workers?.lastUsed
      ? {
          workers: {
            enabled:
              typeof (mergedWorkers as { enabled?: unknown }).enabled === "boolean"
                ? (mergedWorkers as { enabled: boolean }).enabled
                : current.config.workers.enabled,
            notes: current.config.roles.workers.notes,
            ...(current.config.roles.workers.adapters
              ? { adapters: current.config.roles.workers.adapters }
              : {}),
            ...(current.config.roles.workers.lastUsed
              ? { lastUsed: current.config.roles.workers.lastUsed }
              : {}),
          },
        }
      : undefined;
  const mergedRoles =
    patch.roles !== undefined
      ? isMerge
        ? { ...(current.config.roles ?? {}), ...patch.roles }
        : patch.roles
      : patch.workers !== undefined || patch.brains !== undefined
        ? preservedWorkerRoleMeta
        : current.config.roles;
  const next = validatePluginRegistryConfig({
    ...current.config,
    ...pools,
    ...(mergedExecutors !== undefined ? { executors: mergedExecutors } : {}),
    ...(mergedRoles !== undefined ? { roles: mergedRoles } : { roles: undefined }),
    workers:
      patch.executors !== undefined && mergedExecutors !== undefined
        ? { ...(mergedWorkers as Record<string, unknown>), executors: mergedExecutors }
        : mergedWorkers,
  });
  const changes = detectEnableChanges(current.config, next);
  const target = patch.target ?? "auto";
  if (!changes.length) return savePluginRegistry(repoRoot, current.configPath, next, { target });

  const approvalNote = patch.approvalNote?.trim();
  if (patch.userApprovedEnableToggle !== true || !approvalNote)
    throw new ResourceEnableApprovalError(changes);
  const timestamp = new Date().toISOString();
  const lines = changes
    .map(({ requestedEnabled, ...change }) =>
      JSON.stringify(
        EnableAuditRecordSchema.parse({
          ...change,
          timestamp,
          nextEnabled: requestedEnabled,
          approvalNote,
        }),
      ),
    )
    .join("\n");
  const auditPath = path.join(patch.auditRoot ?? defaultDataRoot(repoRoot), "registry-audit.jsonl");
  fs.mkdirSync(path.dirname(auditPath), { recursive: true });
  const audit = fs.openSync(auditPath, "a");
  try {
    return savePluginRegistry(repoRoot, current.configPath, next, { target }, () =>
      fs.appendFileSync(audit, `${lines}\n`),
    );
  } finally {
    fs.closeSync(audit);
  }
}

export function savePluginRegistry(
  repoRoot: string,
  configPath: string,
  rawConfig: unknown,
  options: { target?: PluginSaveTarget } = {},
  afterWrite?: () => void,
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
  afterWrite?.();
  syncActiveToolchain(validated, repoRoot);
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
    modelRoutingAdvisory: buildModelRoutingAdvisory(
      validated.workers.enabled,
      workerRuntimes,
      validated.workers.slots,
    ),
  };
}
