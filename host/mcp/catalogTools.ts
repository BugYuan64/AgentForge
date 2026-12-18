import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  AssetPackPluginSchema,
  COMPONENT_CATALOG,
  DiffusionProviderPluginSchema,
  EngineLibraryPluginSchema,
  ExternalBrainPluginSchema,
  ExternalMcpPluginSchema,
  SkillPluginSchema,
  TEMPLATE_PRESETS,
  ToolchainPluginSchema,
  WorkersPluginSectionSchema,
} from "../../video/contracts/index.js";
import { resolveContainedPath } from "../../video/core/paths.js";
import { patchPluginRegistry } from "../../video/core/pluginRegistry.js";
import { assertScopeAccess } from "../../video/mcp/policy.js";
import { runPreflightCheck } from "../../video/orchestration/preflight.js";
import { ANIMATION_PRIMITIVES_CATALOG } from "../../video/remotion/primitives/index.js";
import {
  type HostMcpContext,
  maxSkillBytes,
  summarizePluginRegistry,
  unavailable,
} from "./context.js";

export function registerCatalogTools(host: HostMcpContext): void {
  const {
    register,
    ctx,
    role,
    repoRoot,
    pluginsConfigPath,
    handlers,
    registeredTools,
    serverVersion,
    startedAt,
    startSourceFingerprint,
    computeSourceFingerprint,
    getRegistry,
    getRegistryConfig,
  } = host;

  register("list_templates", "List the video & 3D template presets.", {}, () => TEMPLATE_PRESETS);
  register(
    "get_component_catalog",
    "List the supported video & 3D components and their validated props.",
    {},
    () => COMPONENT_CATALOG,
  );
  register(
    "get_animation_primitives",
    "List built-in motion & animation primitives importable from 'videocreator/primitives' in custom shots.",
    {},
    () => ANIMATION_PRIMITIVES_CATALOG,
  );
  register(
    "get_plugin_registry",
    "Inspect pluggable external resources (summary by default to keep context compact; pass detail='full' for raw config and full probes), resolved worker effective models/efforts (workerRuntimes), and modelRoutingAdvisory.",
    {
      detail: z.enum(["summary", "full"]).optional(),
    },
    ({ detail = "summary" }) => {
      const snapshot = getRegistry();
      return detail === "full" ? snapshot : summarizePluginRegistry(snapshot);
    },
  );
  register(
    "configure_plugins",
    "Configure functional resource pools in videocreator.plugins.json or the gitignored local override. Changing a resource's enabled flag without explicit user approval is blocked by default (RESOURCE_ENABLE_APPROVAL_REQUIRED). Supports partial section updates, rejects plaintext secrets, persists atomically, and returns refreshed availability probes.",
    {
      brains: z.array(ExternalBrainPluginSchema).optional(),
      imageProviders: z.array(DiffusionProviderPluginSchema).optional(),
      modelingTools: z.array(ToolchainPluginSchema).optional(),
      browserCapture: z.array(ToolchainPluginSchema).optional(),
      audioTools: z.array(ToolchainPluginSchema).optional(),
      mediaTools: z.array(ToolchainPluginSchema).optional(),
      gameTools: z.array(ToolchainPluginSchema).optional(),
      engines: z.array(EngineLibraryPluginSchema).optional(),
      skills: z.array(SkillPluginSchema).optional(),
      assetPacks: z.array(AssetPackPluginSchema).optional(),
      workers: WorkersPluginSectionSchema.partial().optional(),
      diffusionProviders: z.array(DiffusionProviderPluginSchema).optional(),
      mcps: z.array(ExternalMcpPluginSchema).optional(),
      tools: z.array(ToolchainPluginSchema).optional(),
      userApprovedEnableToggle: z
        .boolean()
        .optional()
        .describe(
          "MUST only be set true after explicit user confirmation to change any resource 'enabled' boolean.",
        ),
      approvalNote: z
        .string()
        .min(1)
        .max(400)
        .optional()
        .describe(
          "Concise note citing the user's explicit authorization when userApprovedEnableToggle=true.",
        ),
      target: z.enum(["auto", "base", "local"]).optional(),
      mergeMode: z.enum(["merge", "replace"]).optional(),
    },
    (input) => patchPluginRegistry(repoRoot, pluginsConfigPath, input),
  );
  const allowedSkillSupportDirs = new Set(["references", "styles"]);
  const listBuiltInSkillSupportFiles = (skillRootDir: string): string[] => {
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(skillRootDir);
    } catch {
      return [];
    }
    const found: string[] = [];
    const walk = (dir: string, prefix: string) => {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, item.name);
        const rel = prefix ? `${prefix}/${item.name}` : item.name;
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(abs);
        } catch {
          continue;
        }
        const checkRel = path.relative(realRoot, realTarget);
        if (checkRel.startsWith("..") || path.isAbsolute(checkRel)) continue;
        if (item.isDirectory()) {
          if (prefix === "" && !allowedSkillSupportDirs.has(item.name)) continue;
          if (
            prefix !== "" &&
            fs.statSync(path.join(abs, "SKILL.md"), { throwIfNoEntry: false })?.isFile()
          ) {
            continue;
          }
          walk(abs, rel);
        } else if (item.isFile() && prefix !== "" && /\.(?:md|json)$/i.test(item.name)) {
          found.push(rel);
        }
      }
    };
    walk(skillRootDir, "");
    return found.sort();
  };

  register(
    "read_skill",
    "Discover built-in VideoCreator skills or read SKILL.md and progressive references/ or styles/ sub-documents over MCP (start with skillId='videocreator-platform'). Skill documents require enabled=true. Use includeDisabled=true without skillId to list disabled skill metadata.",
    {
      skillId: z.string().min(1).max(64).optional(),
      relativePath: z.string().min(1).max(200).optional(),
      includeDisabled: z.boolean().optional(),
    },
    ({ skillId, relativePath, includeDisabled }) => {
      if (!skillId) {
        const snapshot = getRegistry();
        const probeById = new Map(
          snapshot.probes.filter((p) => p.category === "skills").map((p) => [p.id, p]),
        );
        const skills = snapshot.config.skills
          .filter((skill) => includeDisabled || skill.enabled)
          .map((skill) => ({
            id: skill.id,
            name: skill.name,
            enabled: skill.enabled,
            available: probeById.get(skill.id)?.available ?? false,
            source: skill.source,
            tags: skill.tags,
            description: skill.description,
          }));
        return { count: skills.length, skills };
      }
      const snapshot = getRegistryConfig();
      const entry = snapshot.config.skills.find((s) => s.id === skillId);
      if (!entry) throw new Error(`Unknown skill '${skillId}'`);
      if (!entry.enabled) {
        throw new Error(
          `Skill '${skillId}' is disabled (enabled=false) by user configuration. Ask the user for explicit approval before enabling it.`,
        );
      }
      if (path.isAbsolute(entry.path)) {
        throw new Error(`External skill paths are not supported for '${skillId}'.`);
      }
      const resolvedSkillFile = resolveContainedPath(repoRoot, entry.path);
      const skillRootDir = path.dirname(resolvedSkillFile);
      const availableFiles = listBuiltInSkillSupportFiles(skillRootDir);

      let targetFile = resolvedSkillFile;
      let resolvedRelativePath = "SKILL.md";
      if (relativePath) {
        const normalized = relativePath.replaceAll("\\", "/").replace(/^\.\//, "");
        const topDir = normalized.split("/")[0] ?? "";
        if (!allowedSkillSupportDirs.has(topDir) || !/\.(?:md|json)$/i.test(normalized)) {
          throw new Error(
            `relativePath '${relativePath}' must point to a .md or .json document under references/ or styles/.`,
          );
        }
        const candidate = resolveContainedPath(skillRootDir, normalized);
        const realRoot = fs.realpathSync(skillRootDir);
        const realCandidate = fs.realpathSync(candidate);
        const relCheck = path.relative(realRoot, realCandidate);
        if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
          throw new Error(`relativePath '${relativePath}' escapes built-in skill directory.`);
        }
        targetFile = realCandidate;
        resolvedRelativePath = normalized;
      }

      const stat = fs.statSync(targetFile, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        throw new Error(`Skill document not found for '${skillId}': ${resolvedRelativePath}`);
      }
      if (stat.size > maxSkillBytes) {
        throw new Error(
          `Skill document '${skillId}/${resolvedRelativePath}' exceeds the ${maxSkillBytes} byte limit`,
        );
      }
      return {
        id: entry.id,
        name: entry.name,
        enabled: entry.enabled,
        source: entry.source,
        tags: entry.tags,
        description: entry.description,
        relativePath: resolvedRelativePath,
        availableFiles,
        content: fs.readFileSync(targetFile, "utf8").replace(/^\uFEFF/, ""),
      };
    },
  );
  register(
    "get_server_info",
    "Inspect live MCP server version, registered tool count, startup timestamp, and source-code fingerprint drift detection (warns if running process predates edits on disk).",
    {},
    () => {
      const liveSourceFingerprint = computeSourceFingerprint();
      const staleSourceDetected = liveSourceFingerprint !== startSourceFingerprint;
      return {
        name: "videocreator",
        version: serverVersion,
        role,
        pid: process.pid,
        startedAt,
        registeredToolCount: registeredTools.length,
        startupSourceFingerprint: startSourceFingerprint,
        liveSourceFingerprint,
        staleSourceDetected,
        hint: staleSourceDetected
          ? "Source files under video/ changed since this MCP server process started. Restart the MCP server to pick up the latest tools and schemas."
          : "Running MCP server matches current video/ source tree.",
      };
    },
  );

  register(
    "detect_agents",
    "Discover optional local worker CLIs, resolved worker effectiveModel/effectiveEffort (workerRuntimes), and modelRoutingAdvisory (summary by default; pass detail='full' for raw plugins & probes).",
    {
      detail: z.enum(["summary", "full"]).optional(),
    },
    ({ detail = "summary" }) => {
      return handlers?.detectAgents
        ? handlers.detectAgents({ detail })
        : unavailable("detect_agents", "discovery");
    },
  );
  register(
    "preflight_check",
    "Targeted preflight probe for worker executors and functional resource pools: image providers (comfyui-mcp, codex-image, agy-image), modeling (sculta-mcp, blender-3d), browser capture (playwright-mcp, chromium), audio (kokoro-local, edge-tts), media (ffmpeg, ffprobe), and games (godot). Disabled targets report disabled. Dry-syncs the Codex vc-worker profile and reports effective models and fallback hints.",
    {
      targets: z.array(z.string().min(1).max(64)).max(24).optional(),
      probeMode: z
        .enum(["fast", "live"])
        .optional()
        .describe(
          "Probe mode: 'fast' (default ~1-2s) or 'live' (lightweight CLI inference handshake to catch upstream 403/429 blocks before dispatch).",
        ),
    },
    ({ targets, probeMode }) => {
      assertScopeAccess(ctx);
      const options = { repoRoot, pluginsConfigPath, targets, probeMode };
      return runPreflightCheck(options);
    },
  );
}
