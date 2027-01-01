import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  DomainPluginRegistryFileSchema,
  saveDomainPluginConfig,
} from "../../../../../platform/config/registryCore.js";
import { saveDomainSliceRegistry } from "../../../../../platform/config/registryKernel.js";
import {
  getActiveToolConfig,
  isSkillDisabled,
  isToolDisabled,
  ResourceDisabledError,
  resolveRuntimeToolCommand,
} from "../../../../../platform/config/runtimeContext.js";
import {
  PlatformSlotRoleSchema,
  WorkerAllocationSlotSchema,
} from "../../../../../platform/contracts/index.js";
import {
  type PreflightTargetSpec,
  runExecutorPreflight,
} from "../../../../../platform/executors/preflight.js";
import {
  listComputeBackends,
  switchResourceCompute,
} from "../../../../../platform/resources/computeSession.js";
import { ComputeMountBindingSchema } from "../../../../../platform/resources/contracts.js";
import { describeResourceFromConfig } from "../../../../../platform/resources/resourceCard.js";
import {
  buildRoleExecutionRoster,
  listRoleModelCatalog,
  loadPlatformRoleSlotConfig,
  switchRoleModel,
} from "../../../../../platform/roles/index.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  readDomainSkill,
} from "../../../../../platform/skills/loader.js";
import { matchDomainStyleSkills } from "../../../../../platform/skills/resolver.js";
import { defaultGodotTemplatesDir } from "../../drivers/godotDriver.js";
import { probeWetPixelsBinary, WET_PIXELS_TOOL_ID } from "../../drivers/wetPixelsDriver.js";
import { createDefaultGameEngineRegistry } from "../../engineRegistry.js";
import { probeGodotEnvironment } from "../../gameAdapter.js";
import {
  findGamePreset,
  type GamePresetCategory,
  inspectGamePresetReadiness,
  listGamePresets,
  matchesGamePresetQuery,
} from "../../gamePresets.js";
import { probeGodotGraphicsAsync } from "../../shared/gameService.js";
import type { GameHandlerContext, GameHandlerFn } from "./context.js";

const GAME_WORKER_SLOTS = [
  "game_world_architect",
  "game_gameplay_coder",
  "game_level_math_coder",
  "game_scene_ui_coder",
  "game_audio_feel_coder",
  "game_playtest_coder",
] as const;

async function probeGameExecutorCandidates(
  registry: ReturnType<GameHandlerContext["loadGameRegistry"]> | undefined,
  roleConfig: Parameters<typeof buildRoleExecutionRoster>[0],
  probeMode: "fast" | "live",
) {
  const { director, visualReviewer, workers } = buildRoleExecutionRoster(roleConfig);
  const config = registry?.rootConfig;
  const executors = { ...config?.workers?.executors, ...config?.executors };
  const targetSpecs: PreflightTargetSpec[] = [];
  for (const [role, binding] of Object.entries({ director, visualReviewer, workers })) {
    for (const candidate of binding.registeredAdapters) {
      if (!candidate.enabled) continue;
      targetSpecs.push({
        target: candidate.adapterId,
        model: candidate.model ?? undefined,
        effort: candidate.effort ?? undefined,
        label: `${role}:${candidate.candidateId}`,
      });
    }
  }
  for (const role of GAME_WORKER_SLOTS) {
    for (const candidate of loadPlatformRoleSlotConfig({ ...roleConfig, role }).candidates) {
      if (!candidate.effectiveEnabled) continue;
      targetSpecs.push({
        target: candidate.executorId,
        model: candidate.effectiveModel,
        effort: candidate.effectiveEffort,
        label: `${role}:${candidate.candidateId}`,
      });
    }
  }
  for (const slot of workers.lastUsed.allocationSet ?? []) {
    const candidates = workers.registeredAdapters.filter(
      (candidate) => candidate.adapterId === slot.adapterId,
    );
    const candidate = candidates.find((entry) =>
      slot.candidateId ? entry.candidateId === slot.candidateId : entry.enabled,
    );
    if (
      candidate?.enabled === false ||
      (!candidate && candidates.length) ||
      executors[slot.adapterId]?.enabled === false
    )
      continue;
    targetSpecs.push({
      target: slot.adapterId,
      model: slot.model ?? candidate?.model ?? undefined,
      effort: slot.effort ?? candidate?.effort ?? undefined,
      label: `workers:${slot.candidateId ?? slot.adapterId}`,
    });
  }
  const started = performance.now();
  const results = await runExecutorPreflight({ targets: [], targetSpecs, executors, probeMode });
  return {
    ok: results.every((result) => result.status !== "blocked"),
    checkedAt: new Date().toISOString(),
    probeMode,
    totalLatencyMs: Math.round(performance.now() - started),
    results,
  };
}

export function createEnvAndSkillsHandlers(ctx: GameHandlerContext): Record<string, GameHandlerFn> {
  const {
    repoRoot,
    dataRoot,
    configPath,
    rootConfigPath,
    defaultFallbackConfigPath,
    explicitCustomConfigPath,
    skillsRoots,
    loadGameRegistry,
    effectiveProbeOptions,
    makeAdapter,
    makeWebH5Adapter,
    loadGameResourceCardContext,
    loadGameResourceCards,
  } = ctx;
  const roleConfig = { repoRoot, configPath: explicitCustomConfigPath };
  const getRegistry = () =>
    explicitCustomConfigPath || fs.existsSync(rootConfigPath) || fs.existsSync(configPath)
      ? loadGameRegistry()
      : undefined;

  return {
    game_env: async (args) => {
      const action = String(args.action ?? "info");
      if (action === "info") {
        const registry = getRegistry();
        const { director, visualReviewer, workers } = buildRoleExecutionRoster(roleConfig);
        const probe = makeAdapter().probe();
        const webH5Probe = makeWebH5Adapter().probe();
        const wetPixelsSlot = getActiveToolConfig(WET_PIXELS_TOOL_ID);
        const wetPixelsProbe = probeWetPixelsBinary({
          configuredCommand: wetPixelsSlot?.command,
        });
        const engines = createDefaultGameEngineRegistry().describeEngines([probe, webH5Probe]);
        return {
          data: {
            domain: "game",
            server: "agentforge-game",
            engine: "godot4",
            engines,
            repoRoot,
            dataRoot,
            configPath: registry?.configPath ?? configPath,
            sourceMode: registry?.sourceMode ?? null,
            hasLocalOverride: registry?.hasLocalOverride ?? false,
            localOverridePath: registry?.localOverridePath ?? null,
            rolesSummary: { director, visualReviewer, workers },
            probe,
            webH5Probe,
            wetPixelsProbe,
            resourceCards: loadGameResourceCards(probe),
          },
        };
      }
      if (action === "preflight") {
        const registry = getRegistry();
        const options = effectiveProbeOptions();
        const probe = probeGodotEnvironment(options);
        const webH5Probe = makeWebH5Adapter().probe();
        const wetPixelsSlot = getActiveToolConfig(WET_PIXELS_TOOL_ID);
        const wetPixelsProbe = probeWetPixelsBinary({
          configuredCommand: wetPixelsSlot?.command,
        });
        const probeMode = args.probeMode === "live" ? "live" : "fast";
        const [graphics, executorPreflight] = await Promise.all([
          probeGodotGraphicsAsync(options),
          probeGameExecutorCandidates(registry, roleConfig, probeMode),
        ]);
        const expectedVersion = probe.godot.version ?? null;
        const templateRoot = path.resolve(
          probe.exportTemplates.resolvedPath ||
            options.exportTemplatesDir ||
            process.env.GODOT_EXPORT_TEMPLATES_DIR ||
            (!isToolDisabled("godot-export-templates")
              ? resolveRuntimeToolCommand("godot-export-templates", "")
              : "") ||
            getActiveToolConfig("godot-export-templates")?.command ||
            defaultGodotTemplatesDir(),
        );
        const expectedDir = expectedVersion ? path.join(templateRoot, expectedVersion) : null;
        const installHint = expectedVersion
          ? `Install Godot ${expectedVersion} export templates via Editor > Manage Export Templates, or place the extracted template files in "${expectedDir}".`
          : `Enable and configure a Godot 4.x binary, then rerun preflight for its exact template version. Export template root: "${templateRoot}".`;
        return {
          data: {
            probe: {
              ...probe,
              hasGraphicalSession: graphics.available,
              graphicsDetail: graphics.detail,
            },
            webH5Probe,
            wetPixelsProbe,
            graphics,
            executorPreflight,
            templateSetupHint: { expectedVersion, expectedDir, installHint },
          },
        };
      }
      if (action === "describe_resource") {
        const resourceId = typeof args.resourceId === "string" ? args.resourceId.trim() : "";
        if (!resourceId) throw new Error("'resourceId' is required for describe_resource");
        const context = loadGameResourceCardContext();
        const card =
          context && describeResourceFromConfig(context.config, resourceId, context.probesByKey);
        if (!card) throw new Error(`Unknown resource '${resourceId}'`);
        return { data: card };
      }
      if (action === "registry") return { data: loadGameRegistry() };
      if (action === "probe_godot") {
        return { data: probeGodotEnvironment(effectiveProbeOptions()) };
      }
      if (action === "probe_web_h5") {
        return { data: makeWebH5Adapter().probe() };
      }
      if (action === "probe_wet_pixels") {
        const wetPixelsSlot = getActiveToolConfig(WET_PIXELS_TOOL_ID);
        return {
          data: probeWetPixelsBinary({
            configuredCommand: wetPixelsSlot?.command,
            requireGodot: args.requireGodot === true,
            requireWeb: args.requireWeb === true,
            projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
          }),
        };
      }
      if (action === "probe_graphics_session") {
        return { data: await probeGodotGraphicsAsync(effectiveProbeOptions()) };
      }
      if (action === "list_compute") {
        return {
          data: await listComputeBackends({
            repoRoot,
            ...(explicitCustomConfigPath ? { configPath: explicitCustomConfigPath } : {}),
            resourceId: typeof args.resourceId === "string" ? args.resourceId.trim() : undefined,
            probeMode: args.probeMode === "live" ? "live" : "fast",
          }),
        };
      }
      if (action === "switch_compute") {
        const resourceId = typeof args.resourceId === "string" ? args.resourceId.trim() : undefined;
        const backendId =
          typeof args.computeTarget === "string" ? args.computeTarget.trim() : undefined;
        if (!resourceId || !backendId) {
          throw new Error("switch_compute requires resourceId and computeTarget.");
        }
        const mounts = z
          .record(z.string(), ComputeMountBindingSchema)
          .optional()
          .parse(args.mounts);
        return {
          data: await switchResourceCompute({
            repoRoot,
            ...(explicitCustomConfigPath ? { configPath: explicitCustomConfigPath } : {}),
            resourceId,
            backendId,
            mounts,
            note: typeof args.note === "string" ? args.note : undefined,
            probeMode: args.probeMode === "live" ? "live" : "fast",
          }),
        };
      }
      if (action === "list_models") {
        return {
          data: await listRoleModelCatalog({
            repoRoot,
            configPath: explicitCustomConfigPath,
            probeContext: {
              probeMode: args.probeMode === "live" ? "live" : "fast",
              probeAgyCatalog: args.probeMode === "live",
            },
          }),
        };
      }
      if (action === "switch_model") {
        const allocationSet = Array.isArray(args.allocationSet)
          ? z.array(WorkerAllocationSlotSchema).parse(args.allocationSet)
          : undefined;
        const effectiveScope =
          args.scope === "executor" ||
          args.scope === "role_candidate" ||
          args.scope === "role_last_used" ||
          args.scope === "worker_allocation_set"
            ? args.scope
            : allocationSet
              ? "worker_allocation_set"
              : args.role
                ? "role_candidate"
                : "executor";
        return {
          data: await switchRoleModel({
            repoRoot,
            configPath: explicitCustomConfigPath,
            target:
              args.target === "base" || args.target === "local" || args.target === "auto"
                ? args.target
                : undefined,
            request: {
              scope: effectiveScope,
              role:
                typeof args.role === "string" ? PlatformSlotRoleSchema.parse(args.role) : undefined,
              candidateId: typeof args.candidateId === "string" ? args.candidateId : undefined,
              executorId: typeof args.executorId === "string" ? args.executorId : undefined,
              ...(effectiveScope === "worker_allocation_set"
                ? { allocationSet }
                : { model: String(args.model ?? "") }),
              effort: typeof args.effort === "string" ? (args.effort as any) : undefined,
              setAsLastUsed:
                typeof args.setAsLastUsed === "boolean" ? args.setAsLastUsed : undefined,
              note: typeof args.note === "string" ? args.note : undefined,
            },
            probeContext: { probeMode: "live", probeAgyCatalog: true, forceRefresh: true },
          }),
        };
      }
      if (action === "configure") {
        const nextConfig = DomainPluginRegistryFileSchema.parse(args.config);
        const saved = explicitCustomConfigPath
          ? saveDomainPluginConfig({
              configPath: explicitCustomConfigPath,
              nextConfig,
              target: args.target === "base" ? "base" : "local",
              approveEnable: args.approveEnable === true || args.userApprovedEnableToggle === true,
              reason:
                typeof args.reason === "string"
                  ? args.reason
                  : typeof args.approvalNote === "string"
                    ? args.approvalNote
                    : undefined,
              auditDir: dataRoot,
            })
          : saveDomainSliceRegistry({
              repoRoot,
              domain: "game",
              nextConfig,
              fallbackDomainConfigPath: defaultFallbackConfigPath,
              target: args.target === "base" ? "base" : "local",
              approveEnable: args.approveEnable === true,
              userApprovedEnableToggle: args.userApprovedEnableToggle === true,
              approvalNote: typeof args.approvalNote === "string" ? args.approvalNote : undefined,
              reason: typeof args.reason === "string" ? args.reason : undefined,
              auditDir: dataRoot,
            });
        return { data: saved };
      }
      throw new Error(`Unknown game_env action '${action}'`);
    },

    game_skills: async (args) => {
      const action = String(args.action ?? "list");
      if (action === "list") {
        const all = discoverDomainSkills(skillsRoots).filter((s) => !isSkillDisabled(s.id));
        const grouped = groupSkillsByTier(all);
        const tier = typeof args.tier === "string" ? args.tier : undefined;
        const skills = tier ? all.filter((s) => s.tier === tier) : all;
        const styleMatch =
          typeof args.matchBrief === "string" && args.matchBrief.trim()
            ? matchDomainStyleSkills({
                repoRoot,
                domain: "game",
                taskText: args.matchBrief,
                skillSearchRoots: ["domains/game/skills/styles"],
              })
            : undefined;
        return {
          data: {
            skills,
            skillGroups: {
              role: grouped.role.map((s) => s.id),
              domain: grouped.domain.map((s) => s.id),
              style: grouped.style.map((s) => s.id),
              platform: grouped.platform.map((s) => s.id),
            },
            ...(styleMatch ? { styleMatch } : {}),
          },
        };
      }
      if (action === "read") {
        const skillId = String(args.skillId ?? "game-godot-4");
        if (isSkillDisabled(skillId)) throw new ResourceDisabledError("skills", skillId);
        return {
          data: readDomainSkill(
            skillsRoots,
            skillId,
            typeof args.subPath === "string" ? args.subPath : undefined,
          ),
        };
      }
      if (action === "list_presets") {
        const category =
          typeof args.category === "string"
            ? (z
                .enum(["rigs", "systems", "ui", "shaders", "test-harnesses"])
                .parse(args.category) as GamePresetCategory)
            : undefined;
        const engineId =
          args.engineId === "godot4" || args.engineId === "web_h5" || args.engineId === "all"
            ? args.engineId
            : undefined;
        const query = typeof args.query === "string" ? args.query : "";
        const presets = listGamePresets(repoRoot, category, { engineId })
          .filter((item) => (!query.trim() ? true : matchesGamePresetQuery(item, query)))
          .map((item) => ({
            ...item,
            readiness: inspectGamePresetReadiness(repoRoot, item.category, item),
          }));
        return {
          data: {
            category: category ?? "all",
            engineId: engineId ?? "all",
            total: presets.length,
            presets,
          },
        };
      }
      if (action === "read_preset") {
        const category = z
          .enum(["rigs", "systems", "ui", "shaders", "test-harnesses"])
          .parse(args.category) as GamePresetCategory;
        const presetId = String(args.presetId ?? "");
        if (!presetId) throw new Error("read_preset requires 'presetId'");
        const engineId =
          args.engineId === "godot4" || args.engineId === "web_h5" || args.engineId === "all"
            ? args.engineId
            : undefined;
        const preset = findGamePreset(repoRoot, category, presetId, { engineId });
        const readiness = inspectGamePresetReadiness(repoRoot, category, preset, {
          verifyChecksum: true,
        });
        if (!readiness.ready || !readiness.primaryPath) {
          throw new Error(readiness.reason ?? `Preset '${presetId}' is not ready`);
        }
        return {
          data: {
            preset,
            readiness,
            content: fs.readFileSync(readiness.primaryPath, "utf8"),
          },
        };
      }
      throw new Error(`Unknown game_skills action '${action}'`);
    },
  };
}
