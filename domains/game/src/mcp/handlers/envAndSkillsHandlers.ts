import { z } from "zod";
import {
  DomainPluginRegistryFileSchema,
  saveDomainPluginConfig,
} from "../../../../../platform/config/registryCore.js";
import { saveDomainSliceRegistry } from "../../../../../platform/config/registryKernel.js";
import {
  isSkillDisabled,
  ResourceDisabledError,
} from "../../../../../platform/config/runtimeContext.js";
import {
  PlatformSlotRoleSchema,
  WorkerAllocationSlotSchema,
} from "../../../../../platform/contracts/index.js";
import { describeResourceFromConfig } from "../../../../../platform/resources/resourceCard.js";
import { listRoleModelCatalog, switchRoleModel } from "../../../../../platform/roles/index.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  readDomainSkill,
} from "../../../../../platform/skills/loader.js";
import { matchDomainStyleSkills } from "../../../../../platform/skills/resolver.js";
import { probeGodotEnvironment } from "../../gameAdapter.js";
import { probeGodotGraphicsAsync } from "../../shared/gameService.js";
import type { GameHandlerContext, GameHandlerFn } from "./context.js";

export function createEnvAndSkillsHandlers(ctx: GameHandlerContext): Record<string, GameHandlerFn> {
  const {
    repoRoot,
    dataRoot,
    configPath,
    defaultFallbackConfigPath,
    explicitCustomConfigPath,
    skillsRoots,
    loadGameRegistry,
    effectiveProbeOptions,
    makeAdapter,
    loadGameResourceCardContext,
    loadGameResourceCards,
  } = ctx;

  return {
    game_env: async (args) => {
      const action = String(args.action ?? "info");
      if (action === "info") {
        const probe = makeAdapter().probe();
        return {
          data: {
            domain: "game",
            server: "agentforge-game",
            engine: "godot4",
            repoRoot,
            dataRoot,
            configPath,
            probe,
            resourceCards: loadGameResourceCards(probe),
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
      if (action === "probe_graphics_session") {
        return { data: await probeGodotGraphicsAsync(effectiveProbeOptions()) };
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
      throw new Error(`Unknown game_skills action '${action}'`);
    },
  };
}
