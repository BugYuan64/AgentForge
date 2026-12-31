import path from "node:path";
import { z } from "zod";
import { DomainPluginRegistryFileSchema } from "../../../../../platform/config/registryCore.js";
import { saveDomainSliceRegistry } from "../../../../../platform/config/registryKernel.js";
import {
  isSkillDisabled,
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../../platform/config/runtimeContext.js";
import { RoleModelSwitchRequestSchema } from "../../../../../platform/contracts/index.js";
import { defaultWorkerCircuitBreaker } from "../../../../../platform/executors/circuitBreaker.js";
import { defaultToolDriverRegistry } from "../../../../../platform/plugins/toolDriver.js";
import {
  listComputeBackends,
  switchResourceCompute,
} from "../../../../../platform/resources/computeSession.js";
import { ComputeMountBindingSchema } from "../../../../../platform/resources/contracts.js";
import { listRoleModelCatalog, switchRoleModel } from "../../../../../platform/roles/index.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  readDomainSkill,
} from "../../../../../platform/skills/loader.js";
import { matchDomainStyleSkills } from "../../../../../platform/skills/resolver.js";
import {
  extractTemplateSafeZones,
  listImageFonts,
  listImageTemplates,
  listStyleAnchors,
} from "../../imageTemplates.js";
import { describeImageProviderCard, probeImageProviders } from "../../providers/imageGen.js";
import { nonempty, schemas } from "../schemas.js";
import type { ImageHandler, ImageHandlerContext } from "./context.js";
import { selectImageProvider } from "./generatePipeline.js";

export function createEnvAndCatalogHandlers(
  ctx: ImageHandlerContext,
): Pick<Record<keyof typeof schemas, ImageHandler>, "image_env" | "image_catalog"> {
  const defaultConfigPath = path.join(ctx.repoRoot, "domains/image/image.plugins.json");
  const customConfigPath = ctx.configPath === defaultConfigPath ? undefined : ctx.configPath;
  return {
    image_env: async (raw) => {
      const args = schemas.image_env.parse(raw);
      switch (args.action) {
        case "info": {
          const { imageProviders, tools, ...summary } = await ctx.inspectImageResources();
          return {
            data: {
              domain: "image",
              ...summary,
              ...(args.detail === "summary" ? {} : { imageProviders, tools }),
              imageDefaults: ctx.defaultsStore.read(args.projectId),
              openCircuits: defaultWorkerCircuitBreaker.snapshot(),
              roleExecutionRoster: ctx.roster(),
            },
          };
        }
        case "describe_resource": {
          const resourceId = args.resourceId?.trim();
          if (!resourceId) throw new Error("describe_resource requires resourceId.");
          return { data: await ctx.describeImageResource(resourceId) };
        }
        case "preflight": {
          const { config, sourceMode } = ctx.loadRegistry();
          const providerProbes = probeImageProviders(config.pools.imageProviders ?? []);
          const tools = [
            ...(config.pools.mediaTools ?? []),
            ...(config.pools.browserCapture ?? []),
          ];
          const toolProbes = await Promise.all(
            tools.map(async (slot) => {
              if (!slot.enabled || isToolDisabled(slot.id)) {
                return {
                  toolId: slot.id,
                  available: false,
                  status: "disabled" as const,
                  detail: `Tool '${slot.id}' is disabled (enabled=false).`,
                };
              }
              return defaultToolDriverRegistry.probe(slot.id, slot, { repoRoot: ctx.repoRoot });
            }),
          );
          const readyProviders = providerProbes
            .filter((p) => p.status === "ready")
            .map((p) => p.providerId);
          const blockedProviders = providerProbes
            .filter((p) => p.status === "blocked")
            .map((p) => ({ providerId: p.providerId, detail: p.detail }));
          const disabledProviders = providerProbes
            .filter((p) => p.status === "disabled")
            .map((p) => p.providerId);
          const coreToolsOk = toolProbes
            .filter((t) => t.toolId === "ffmpeg" || t.toolId === "ffprobe")
            .every((t) => t.available);
          return {
            data: {
              domain: "image",
              sourceMode,
              ready: readyProviders.length > 0 && coreToolsOk,
              readyProviders,
              blockedProviders,
              disabledProviders,
              providerProbes,
              toolProbes,
              openCircuits: defaultWorkerCircuitBreaker.snapshot(),
              imageDefaults: ctx.defaultsStore.read(args.projectId),
              roleExecutionRoster: ctx.roster(),
            },
          };
        }
        case "registry":
          return { data: ctx.loadRegistry() };
        case "configure": {
          const nextConfig = DomainPluginRegistryFileSchema.parse(args.config);
          if (nextConfig.domain !== "image") throw new Error("Expected an image domain registry");
          return {
            data: saveDomainSliceRegistry({
              ...ctx.registryOptions,
              nextConfig,
              target: args.target === "base" ? "base" : "local",
              approveEnable: args.approveEnable,
              userApprovedEnableToggle: args.userApprovedEnableToggle,
              approvalNote: args.approvalNote,
              reason: args.reason,
              auditDir: ctx.dataRoot,
            }),
          };
        }
        case "list_compute": {
          return {
            data: await listComputeBackends({
              repoRoot: ctx.repoRoot,
              ...(customConfigPath ? { configPath: customConfigPath } : {}),
              resourceId: args.resourceId?.trim(),
              probeMode: args.probeMode === "live" ? "live" : "fast",
            }),
          };
        }
        case "switch_compute": {
          const resourceId = args.resourceId?.trim();
          const backendId = args.computeTarget?.trim();
          if (!resourceId || !backendId) {
            throw new Error("switch_compute requires resourceId and computeTarget.");
          }
          const mounts = z
            .record(z.string(), ComputeMountBindingSchema)
            .optional()
            .parse(args.mounts);
          return {
            data: await switchResourceCompute({
              repoRoot: ctx.repoRoot,
              ...(customConfigPath ? { configPath: customConfigPath } : {}),
              resourceId,
              backendId,
              mounts,
              note: args.note,
              probeMode: args.probeMode === "live" ? "live" : "fast",
            }),
          };
        }
        case "list_models":
          return {
            data: await listRoleModelCatalog({
              repoRoot: ctx.repoRoot,
              probeContext: {
                probeMode: args.probeMode ?? "fast",
                probeAgyCatalog: args.probeMode === "live",
              },
            }),
          };
        case "switch_model": {
          const scope =
            args.scope ??
            (args.allocationSet
              ? "worker_allocation_set"
              : args.role
                ? "role_candidate"
                : "executor");
          return {
            data: await switchRoleModel({
              repoRoot: ctx.repoRoot,
              target: args.target,
              request: RoleModelSwitchRequestSchema.parse({ ...args, scope }),
              probeContext: { probeMode: "live", probeAgyCatalog: true, forceRefresh: true },
            }),
          };
        }
      }
    },
    image_catalog: async (raw) => {
      const args = schemas.image_catalog.parse(raw);
      const registry = ctx.loadRegistry();
      switch (args.action) {
        case "list_skills": {
          const all = ctx.activeSkills();
          const grouped = groupSkillsByTier(all);
          const skills = args.tier ? all.filter((s) => s.tier === args.tier) : all;
          const styleMatch = args.matchBrief
            ? matchDomainStyleSkills({
                repoRoot: ctx.repoRoot,
                domain: "image",
                taskText: args.matchBrief,
                skillSearchRoots: ctx.skillSearchRoots,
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
        case "read_skill": {
          const skillId = nonempty.parse(args.skillId);
          const skill = discoverDomainSkills(ctx.skillsRoots).find(
            (entry) => entry.id === skillId || entry.name === skillId,
          );
          if (skill && isSkillDisabled(skill.id))
            throw new ResourceDisabledError("skills", skill.id);
          return { data: readDomainSkill(ctx.skillsRoots, skillId, args.subPath) };
        }
        case "list_providers":
          return {
            data: { providers: probeImageProviders(ctx.configuredImageProviders(registry)) },
          };
        case "provider_capabilities": {
          const provider = selectImageProvider(
            ctx.configuredImageProviders(registry),
            args.providerId,
            ctx.defaultsStore.read(args.projectId)?.providerId,
          );
          if (!provider) {
            throw new Error(
              args.providerId
                ? `Unknown image provider '${args.providerId}'.`
                : "No enabled image provider is configured.",
            );
          }
          const probe = probeImageProviders([provider])[0]!;
          return { data: describeImageProviderCard(provider, probe) };
        }
        case "list_templates": {
          const templates = listImageTemplates(ctx.repoRoot, args.query);
          const safeZones = args.presetId
            ? extractTemplateSafeZones(ctx.repoRoot, args.presetId)
            : undefined;
          return { data: { templates, ...(safeZones ? { safeZones } : {}) } };
        }
        case "list_style_anchors":
          return { data: { styleAnchors: listStyleAnchors(ctx.repoRoot, args.query) } };
        case "list_fonts":
          return { data: { fonts: listImageFonts(ctx.repoRoot, args.query) } };
      }
    },
  };
}
