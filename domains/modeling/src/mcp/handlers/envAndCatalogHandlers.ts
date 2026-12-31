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
import { WorkerAllocationSlotSchema } from "../../../../../platform/contracts/index.js";
import {
  type PreflightTargetSpec,
  runExecutorPreflight,
} from "../../../../../platform/executors/preflight.js";
import type { ExecutorDefinition } from "../../../../../platform/executors/runtime.js";
import {
  listComputeBackends,
  switchResourceCompute,
} from "../../../../../platform/resources/computeSession.js";
import { ComputeMountBindingSchema } from "../../../../../platform/resources/contracts.js";
import { describeResourceFromConfig } from "../../../../../platform/resources/resourceCard.js";
import { listRoleModelCatalog, switchRoleModel } from "../../../../../platform/roles/index.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  readDomainSkill,
} from "../../../../../platform/skills/loader.js";
import { matchDomainStyleSkills } from "../../../../../platform/skills/resolver.js";
import type { ModelingPresetSource } from "../../modelingPresets.js";
import {
  firstNonEmptyString,
  listModelingCatalog,
  type ModelingHandlerContext,
  type ModelingToolHandler,
} from "./context.js";

interface ModelingPreflightCandidate {
  candidateId?: string;
  executorId?: string;
  target?: string;
  adapterId?: string;
  enabled?: boolean;
  model?: string | null;
  effort?: string | null;
  currentModel?: string | null;
  currentEffort?: string | null;
}

interface ModelingPreflightRole {
  candidates?: ModelingPreflightCandidate[];
  adapters?: ModelingPreflightCandidate[];
}

interface ModelingPreflightConfig {
  executors?: Record<string, ExecutorDefinition>;
  roles?: {
    director?: ModelingPreflightRole;
    visualReviewer?: ModelingPreflightRole;
    workers?: ModelingPreflightRole & {
      allocationSet?: ModelingPreflightCandidate[];
      lastUsed?: { allocationSet?: ModelingPreflightCandidate[] };
      slots?: Record<string, ModelingPreflightRole | undefined>;
    };
  };
}

async function probeModelingExecutorCandidates(registry: unknown, probeMode: "fast" | "live") {
  const loaded = registry as
    | (ModelingPreflightConfig & {
        config?: ModelingPreflightConfig;
        rootConfig?: ModelingPreflightConfig;
      })
    | undefined;
  const roles = loaded?.rootConfig?.roles ?? loaded?.config?.roles ?? loaded?.roles;
  const executors = loaded?.rootConfig?.executors ?? loaded?.config?.executors ?? loaded?.executors;
  if (!roles || !executors || Object.keys(executors).length === 0) return undefined;

  const { director, visualReviewer, workers } = roles;
  const roleEntries = [
    ...Object.entries({ director, visualReviewer, workers }),
    ...Object.entries(workers?.slots ?? {}),
  ];
  const candidateLists = roleEntries.flatMap(([role, binding]) => [
    [role, binding?.candidates] as const,
    [role, binding?.adapters] as const,
  ]);
  candidateLists.push(
    ["workers", workers?.allocationSet],
    ["workers", workers?.lastUsed?.allocationSet],
  );
  const candidateSpecs: PreflightTargetSpec[] = [];
  const seen = new Set<string>();
  for (const [role, candidates] of candidateLists) {
    if (!Array.isArray(candidates)) continue;
    for (const candidate of candidates) {
      if (!candidate || candidate.enabled === false) continue;
      const target = firstNonEmptyString(
        candidate.executorId,
        candidate.target,
        candidate.adapterId,
      );
      if (!target) continue;
      const model = firstNonEmptyString(candidate.currentModel, candidate.model);
      const effort = firstNonEmptyString(candidate.currentEffort, candidate.effort);
      const key = `${target}|${model ?? ""}|${effort ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidateSpecs.push({
        target,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        label: `${role}:${firstNonEmptyString(candidate.candidateId) ?? target}`,
      });
    }
  }
  if (candidateSpecs.length === 0) return undefined;

  const started = performance.now();
  const results = await runExecutorPreflight({
    targets: [],
    targetSpecs: candidateSpecs,
    executors,
    probeMode,
  });
  return {
    ok: results.every((result) => result.status !== "blocked"),
    checkedAt: new Date().toISOString(),
    probeMode,
    totalLatencyMs: Math.round(performance.now() - started),
    results,
  };
}

export function createEnvAndCatalogHandlers(
  ctx: ModelingHandlerContext,
): Record<string, ModelingToolHandler> {
  const {
    repoRoot,
    dataRoot,
    defaultFallbackConfigPath,
    explicitCustomConfigPath,
    configPath,
    skillsRoots,
    adapter,
    loadModelingRegistry,
    loadModelingResourceCardContext,
    loadModelingResourceCards,
    resolveModelingConfigSource,
    loadModelingRolesSummary,
  } = ctx;

  return {
    modeling_env: async (args) => {
      const action = String(args.action ?? "info");
      if (action === "info") {
        let activeConfigPath = configPath;
        let sourceMode: string | undefined;
        let localOverridePath: string | undefined;
        let hasLocalOverride: boolean | undefined;
        try {
          const loaded = loadModelingRegistry() as {
            configPath: string;
            sourceMode?: string;
            localOverridePath?: string;
            hasLocalOverride?: boolean;
          };
          activeConfigPath = loaded.configPath;
          sourceMode = loaded.sourceMode ?? "explicit_config";
          localOverridePath = loaded.localOverridePath;
          hasLocalOverride = loaded.hasLocalOverride;
        } catch {
          // Preserve fallback configPath in isolated temp environments without any registry file.
        }
        let rolesSummary: ReturnType<typeof loadModelingRolesSummary> | undefined;
        try {
          rolesSummary = loadModelingRolesSummary();
        } catch {
          // Role metadata is optional when the registry is unavailable.
        }
        const probe = adapter.probe();
        return {
          data: {
            domain: "modeling",
            server: "agentforge-modeling",
            repoRoot,
            dataRoot,
            configPath: activeConfigPath,
            fallbackConfigPath: defaultFallbackConfigPath,
            configSource: resolveModelingConfigSource(sourceMode, hasLocalOverride),
            ...(sourceMode ? { sourceMode } : {}),
            ...(localOverridePath ? { localOverridePath } : {}),
            ...(hasLocalOverride !== undefined ? { hasLocalOverride } : {}),
            ...(rolesSummary ? { rolesSummary } : {}),
            probe,
            resourceCards: loadModelingResourceCards(probe),
          },
        };
      }
      if (action === "describe_resource") {
        const resourceId = typeof args.resourceId === "string" ? args.resourceId.trim() : "";
        if (!resourceId) throw new Error("'resourceId' is required for describe_resource");
        const context = loadModelingResourceCardContext();
        const card =
          context && describeResourceFromConfig(context.config, resourceId, context.probesByKey);
        if (!card) throw new Error(`Unknown resource '${resourceId}'`);
        return { data: card };
      }
      if (action === "registry") {
        return { data: loadModelingRegistry() };
      }
      if (action === "preflight") {
        let registry: unknown;
        try {
          registry = loadModelingRegistry();
        } catch (error) {
          return {
            data: { probe: adapter.probe(), registry, executorPreflightError: String(error) },
          };
        }
        const data = { probe: adapter.probe(), registry };
        const probeMode = args.probeMode === "live" ? "live" : "fast";
        try {
          const executorPreflight = await probeModelingExecutorCandidates(registry, probeMode);
          return { data: executorPreflight ? { ...data, executorPreflight } : data };
        } catch (error) {
          return { data: { ...data, executorPreflightError: String(error) } };
        }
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
        let sourceMode: string | undefined;
        let localOverridePath: string | undefined;
        let hasLocalOverride: boolean | undefined;
        try {
          ({ sourceMode, localOverridePath, hasLocalOverride } = loadModelingRegistry() as {
            sourceMode?: string;
            localOverridePath?: string;
            hasLocalOverride?: boolean;
          });
        } catch {
          // Catalog lookup can proceed without override metadata.
        }
        const catalog = await listRoleModelCatalog({
          repoRoot,
          configPath: explicitCustomConfigPath,
          probeContext: {
            probeMode: args.probeMode === "live" ? "live" : "fast",
            probeAgyCatalog: args.probeMode === "live",
          },
        });
        return {
          data: {
            ...catalog,
            configSource: resolveModelingConfigSource(sourceMode, hasLocalOverride),
            ...(hasLocalOverride !== undefined ? { hasLocalOverride } : {}),
            ...(localOverridePath ? { localOverridePath } : {}),
          },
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
              role: typeof args.role === "string" ? (args.role as any) : undefined,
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
              domain: "modeling",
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
      throw new Error(`Unknown modeling_env action '${action}'`);
    },

    modeling_catalog: async (args) => {
      const action = String(args.action ?? "search");
      if (action === "search") {
        const source =
          typeof args.source === "string" ? (args.source as ModelingPresetSource) : undefined;
        const query = typeof args.query === "string" ? args.query : undefined;
        const items = listModelingCatalog(repoRoot, source, query);
        return { data: { count: items.length, items } };
      }
      if (action === "list_skills") {
        const all = discoverDomainSkills(skillsRoots).filter((s) => !isSkillDisabled(s.id));
        const grouped = groupSkillsByTier(all);
        const tier = typeof args.tier === "string" ? args.tier : undefined;
        const skills = tier ? all.filter((s) => s.tier === tier) : all;
        const styleMatch =
          typeof args.matchBrief === "string" && args.matchBrief.trim()
            ? matchDomainStyleSkills({
                repoRoot,
                domain: "modeling",
                taskText: args.matchBrief,
                skillSearchRoots: ["domains/modeling/skills/styles"],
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
      if (action === "read_skill") {
        const skillId = String(args.skillId ?? "");
        if (isSkillDisabled(skillId)) {
          throw new ResourceDisabledError("skills", skillId);
        }
        const subPath = typeof args.subPath === "string" ? args.subPath : undefined;
        return { data: readDomainSkill(skillsRoots, skillId, subPath) };
      }
      throw new Error(`Unknown modeling_catalog action '${action}'`);
    },
  };
}
