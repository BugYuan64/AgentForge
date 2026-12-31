import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DomainPluginRegistryFileSchema } from "../../../../../platform/config/registryCore.js";
import {
  loadDomainSliceRegistry,
  loadRootPluginRegistry,
  type PluginRegistryPatch,
  saveDomainSliceRegistry,
  summarizeRegistryForDomain,
} from "../../../../../platform/config/registryKernel.js";
import {
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../../platform/config/runtimeContext.js";
import {
  RoleModelSwitchRequestSchema,
  WorkerAllocationSlotSchema,
} from "../../../../../platform/contracts/index.js";
import {
  listComputeBackends,
  switchResourceCompute,
} from "../../../../../platform/resources/computeSession.js";
import { ComputeMountBindingSchema } from "../../../../../platform/resources/contracts.js";
import { describeResourceFromConfig } from "../../../../../platform/resources/resourceCard.js";
import {
  listRoleModelCatalog,
  switchRoleModel,
} from "../../../../../platform/roles/shared/modelSwitch.js";
import { buildRoleExecutionRoster } from "../../../../../platform/roles/shared/slotConfig.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  readDomainSkill,
} from "../../../../../platform/skills/loader.js";
import { matchDomainStyleSkills } from "../../../../../platform/skills/resolver.js";
import {
  allImageProviders,
  COMPONENT_CATALOG,
  ResourceDomainSchema,
  ResourceReuseModeSchema,
  TEMPLATE_PRESETS,
} from "../../shared/contracts/index.js";
import { resolveContainedPath } from "../../shared/paths.js";
import { patchPluginRegistry } from "../../shared/pluginRegistry.js";
import { presetInventory, presetSources, searchPresets } from "../../shared/presetCatalog.js";
import { listPresetCatalogs, searchResourceLibrary } from "../../shared/resourceLibrary.js";
import { ANIMATION_PRIMITIVES_CATALOG } from "../../video-code/remotion/primitives/index.js";
import { buildDiffusionProviderRoster } from "../../video-diffusion/diffusionDefaults.js";
import { defaultVideoGenProviderRegistry } from "../../video-diffusion/videoGenRegistry.js";
import { runPreflightCheck } from "../../workers/preflight.js";
import {
  ALLOWED_SKILL_SUPPORT_DIRS,
  collectRoleHealthWarnings,
  type LegacyPluginSnapshot,
  listBuiltInSkillSupportFiles,
  MAX_SKILL_BYTES,
  type MediaHandlerContext,
  type MediaToolOutcome,
  resourceCardProbesByKey,
} from "./context.js";

const RegistryPatchOptionsSchema = z
  .object({
    target: z.enum(["base", "local", "auto"]).optional(),
    mergeMode: z.enum(["replace", "merge"]).optional(),
    userApprovedEnableToggle: z.boolean().optional(),
    approvalNote: z.string().optional(),
    auditRoot: z.string(),
  })
  .passthrough();

const CatalogSearchOptionsSchema = z.object({
  query: z.string().optional(),
  itemId: z.string().optional(),
  limit: z.number().optional(),
  offset: z.number().optional(),
  commercialSafeOnly: z.boolean().optional(),
  license: z.string().optional(),
  category: z.string().optional(),
  hasGlb: z.boolean().optional(),
  recommendedUse: z.string().optional(),
  includeSource: z.boolean().optional(),
  includePreview: z.boolean().optional(),
  domain: ResourceDomainSchema.optional(),
});

const PresetSearchOptionsSchema = CatalogSearchOptionsSchema.extend({
  source: z.enum(["all", ...presetSources]),
  packId: z.string().optional(),
  mood: z.string().optional(),
});

const ResourceLibrarySearchOptionsSchema = CatalogSearchOptionsSchema.extend({
  sourceFile: z.string().optional(),
  reuseMode: ResourceReuseModeSchema.optional(),
  viewMode: z.enum(["full", "craft_only"]).optional(),
});

async function checkVideoProviderAccount(
  provider: LegacyPluginSnapshot["config"]["videoProviders"][number],
): Promise<{ credits?: number; warning?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const plugin = defaultVideoGenProviderRegistry.resolveForProvider(provider);
    if (!plugin.discoverCapabilities) return {};

    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 4_000);
    });
    const capabilities = await Promise.race([
      plugin.discoverCapabilities(provider, process.env, { includeAccount: true }),
      timeout,
    ]);
    if (capabilities === null) return { warning: "Account check timed out after 4 seconds." };

    const credits = capabilities?.credits;
    if (typeof credits !== "number") return {};
    return { credits };
  } catch {
    return { warning: "Account status could not be verified." };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function resolveVideoProviderReadiness(
  probeStatus: string,
  account?: { credits?: number; warning?: string },
): { status: string; available: boolean; credits?: number; warning?: string } {
  if (typeof account?.credits === "number" && account.credits <= 0) {
    return {
      status: "exhausted",
      available: false,
      credits: account.credits,
      warning:
        account.warning ??
        `Enabled video provider reports ${account.credits} remaining credits (exhausted).`,
    };
  }
  return {
    status: probeStatus,
    available: probeStatus === "ready",
    ...(account?.credits !== undefined ? { credits: account.credits } : {}),
    ...(account?.warning ? { warning: account.warning } : {}),
  };
}

export function createEnvAndCatalogHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const {
    options,
    repoRoot,
    dataRoot,
    configPath,
    skillsRoots,
    serverVersion,
    startedAt,
    startSourceFingerprint,
    computeSourceFingerprint,
    videoAdapter,
    diffusionAdapter,
    readLegacySnapshot,
    readLegacyConfig,
    resetCachedOrchestrator,
    summarizeLegacyRegistry,
  } = ctx;
  return {
    media_env: async (args) => {
      const action = String(args.action ?? "info");
      if (action === "info") {
        const liveSourceFingerprint = computeSourceFingerprint();
        const roleHealthWarnings = collectRoleHealthWarnings(readLegacyConfig());
        return {
          data: {
            domain: "video",
            subdomains: ["image", "video-code", "video-diffusion"],
            server: "agentforge-video",
            name: "agentforge-video",
            version: serverVersion,
            pid: process.pid,
            startedAt,
            registeredToolCount: 15,
            startupSourceFingerprint: startSourceFingerprint,
            liveSourceFingerprint,
            staleSourceDetected: liveSourceFingerprint !== startSourceFingerprint,
            repoRoot,
            dataRoot,
            configPath,
            videoProbe: videoAdapter.probe(),
            diffusionProbe: diffusionAdapter.probe(),
            ...(roleHealthWarnings.length > 0 ? { roleHealthWarnings } : {}),
          },
        };
      }
      if (action === "registry") {
        if (args.scope === "domain") {
          const registry = loadDomainSliceRegistry({
            repoRoot,
            domain: "video",
            rootConfigPath: options.legacyPluginsConfigPath,
            fallbackDomainConfigPath: configPath,
          });
          return {
            data:
              args.detail === "full"
                ? { ...registry, domainSourceMode: registry.sourceMode, ...registry.registryView }
                : summarizeRegistryForDomain(registry, "video"),
          };
        }
        const snapshot = readLegacySnapshot(false);
        const { sourceSchemaVersion, viewSchemaVersion, sourceMode } = loadRootPluginRegistry(
          repoRoot,
          { configPath: snapshot.configPath, hydrateContext: false },
        );
        return {
          data: {
            ...(args.detail === "full" ? snapshot : summarizeLegacyRegistry(snapshot)),
            sourceSchemaVersion,
            viewSchemaVersion,
            sourceMode,
          },
        };
      }
      if (action === "describe_resource") {
        const resourceId = typeof args.resourceId === "string" ? args.resourceId.trim() : "";
        if (!resourceId) throw new Error("media_env(describe_resource) requires 'resourceId'.");
        const snapshot = readLegacySnapshot(false);
        const card = describeResourceFromConfig(
          snapshot.config,
          resourceId,
          resourceCardProbesByKey(snapshot),
        );
        if (!card) throw new Error(`Resource '${resourceId}' was not found in the media registry.`);
        return { data: card };
      }
      if (action === "preflight") {
        const preflight = await runPreflightCheck({
          repoRoot,
          pluginsConfigPath: options.legacyPluginsConfigPath,
          targets: Array.isArray(args.targets) ? (args.targets as string[]) : undefined,
          probeMode:
            args.probeMode === "live" || args.probeMode === "fast" ? args.probeMode : undefined,
        });
        const { config, probes } = readLegacySnapshot(false);
        const imageProviders = allImageProviders(config);
        const videoProviders = config.videoProviders;
        const imageProbes = new Map(
          probes
            .filter((probe) => probe.category === "imageProviders")
            .map((probe) => [probe.id, probe]),
        );
        const videoProbes = new Map(
          probes
            .filter((probe) => probe.category === "videoProviders")
            .map((probe) => [probe.id, probe]),
        );
        const enabledImageProviders = imageProviders
          .filter((provider) => provider.enabled === true)
          .map(({ id, kind }) => {
            const probe = imageProbes.get(id);
            return {
              id,
              kind,
              status: probe?.status ?? "unprobed",
              detail: probe?.detail ?? "No availability probe result.",
            };
          });
        const checkAccounts = args.checkAccounts === true && !process.env.VITEST;
        const enabledVideoProviders = await Promise.all(
          videoProviders
            .filter((provider) => provider.enabled === true)
            .map(async (provider) => {
              const account =
                checkAccounts && !isToolDisabled(provider.id)
                  ? await checkVideoProviderAccount(provider)
                  : undefined;
              return {
                id: provider.id,
                kind: provider.kind,
                ...resolveVideoProviderReadiness(
                  videoProbes.get(provider.id)?.status ?? "unprobed",
                  account,
                ),
                maxConcurrency: provider.maxConcurrency ?? null,
                failoverGroup: provider.failoverGroup ?? null,
                defaultFinalResolution: provider.defaultFinalResolution ?? null,
                supportsDraftToFinal: provider.supportsDraftToFinal ?? false,
              };
            }),
        );
        const roleExecutionRoster = buildRoleExecutionRoster({
          repoRoot,
          configPath: options.legacyPluginsConfigPath,
        });
        const roleHealthWarnings = collectRoleHealthWarnings(config);
        const roles = Object.fromEntries(
          (["director", "visualReviewer", "workers"] as const).map((role) => {
            const entry = roleExecutionRoster[role];
            const warnings = roleHealthWarnings.filter((warning) =>
              warning.startsWith(`Role '${role}' `),
            );
            const status = !entry?.enabled
              ? "disabled"
              : warnings.length > 0
                ? "warning"
                : entry.registeredAdapters.some((adapter) => adapter.enabled)
                  ? "ready"
                  : "unconfigured";
            return [role, { status, ...(warnings.length > 0 ? { warnings } : {}) }];
          }),
        );
        const accountStatusByProvider = Object.fromEntries(
          enabledVideoProviders
            .filter((entry) => entry.credits !== undefined || entry.status === "exhausted")
            .map((entry) => [
              entry.id,
              {
                ...(entry.credits !== undefined ? { credits: entry.credits } : {}),
                status: (entry.status === "exhausted"
                  ? "exhausted"
                  : entry.status === "ready"
                    ? "ready"
                    : "unknown") as "ready" | "exhausted" | "unknown",
              },
            ]),
        );
        const diffusionRoster = buildDiffusionProviderRoster({
          dataRoot,
          providers: videoProviders,
          ...(Object.keys(accountStatusByProvider).length > 0 ? { accountStatusByProvider } : {}),
        });
        return {
          data: {
            ...preflight,
            readinessSummary: {
              enabledImageProviders,
              enabledVideoProviders,
              roles,
              diffusionRoster,
              disabledOptionalCount:
                imageProviders.filter((provider) => provider.enabled === false).length +
                videoProviders.filter((provider) => provider.enabled === false).length,
            },
          },
        };
      }
      if (action === "list_compute") {
        return {
          data: await listComputeBackends({
            repoRoot,
            ...(options.legacyPluginsConfigPath
              ? { configPath: options.legacyPluginsConfigPath }
              : {}),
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
        const result = await switchResourceCompute({
          repoRoot,
          ...(options.legacyPluginsConfigPath
            ? { configPath: options.legacyPluginsConfigPath }
            : {}),
          resourceId,
          backendId,
          mounts,
          note: typeof args.note === "string" ? args.note : undefined,
          probeMode: args.probeMode === "live" ? "live" : "fast",
        });
        if (result && typeof result === "object" && "ok" in result && result.ok === true) {
          resetCachedOrchestrator();
        }
        return { data: result };
      }
      if (action === "list_models") {
        return {
          data: await listRoleModelCatalog({
            repoRoot,
            configPath: options.legacyPluginsConfigPath,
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
        const result = await switchRoleModel({
          repoRoot,
          configPath: options.legacyPluginsConfigPath,
          target:
            args.target === "base" || args.target === "local" || args.target === "auto"
              ? args.target
              : undefined,
          request: RoleModelSwitchRequestSchema.parse({
            scope: effectiveScope,
            role: typeof args.role === "string" ? args.role : undefined,
            candidateId: typeof args.candidateId === "string" ? args.candidateId : undefined,
            executorId: typeof args.executorId === "string" ? args.executorId : undefined,
            ...(effectiveScope === "worker_allocation_set"
              ? { allocationSet }
              : { model: String(args.model ?? "") }),
            effort: typeof args.effort === "string" ? args.effort : undefined,
            setAsLastUsed: typeof args.setAsLastUsed === "boolean" ? args.setAsLastUsed : undefined,
            note: typeof args.note === "string" ? args.note : undefined,
          }),
          probeContext: { probeMode: "live", probeAgyCatalog: true, forceRefresh: true },
        });
        if (result.ok) resetCachedOrchestrator();
        return { data: result };
      }
      if (action === "configure") {
        resetCachedOrchestrator();
        if (args.patch && typeof args.patch === "object") {
          // Keep the partial entries for the registry to merge before complete validation.
          const patchPayload: PluginRegistryPatch = RegistryPatchOptionsSchema.parse({
            ...(args.patch as Record<string, unknown>),
            auditRoot: dataRoot,
            ...(args.target ? { target: args.target } : {}),
            ...(args.mergeMode ? { mergeMode: args.mergeMode } : {}),
            ...(args.userApprovedEnableToggle !== undefined
              ? { userApprovedEnableToggle: args.userApprovedEnableToggle }
              : args.approveEnable !== undefined
                ? { userApprovedEnableToggle: args.approveEnable }
                : {}),
            ...(args.approvalNote
              ? { approvalNote: args.approvalNote }
              : args.reason
                ? { approvalNote: args.reason }
                : {}),
          });
          return {
            data: patchPluginRegistry(repoRoot, options.legacyPluginsConfigPath, patchPayload),
          };
        }
        const nextConfig = DomainPluginRegistryFileSchema.parse(args.config);
        return {
          data: saveDomainSliceRegistry({
            repoRoot,
            domain: "video",
            nextConfig,
            rootConfigPath: options.legacyPluginsConfigPath,
            fallbackDomainConfigPath: configPath,
            target: args.target === "base" ? "base" : "local",
            approveEnable: args.approveEnable === true,
            userApprovedEnableToggle: args.userApprovedEnableToggle === true,
            approvalNote: typeof args.approvalNote === "string" ? args.approvalNote : undefined,
            reason: typeof args.reason === "string" ? args.reason : undefined,
            auditDir: dataRoot,
          }),
        };
      }
      throw new Error(`Unknown media_env action '${action}'`);
    },

    media_catalog: async (args) => {
      const action = String(args.action ?? "templates");
      if (action === "templates") return { data: { templates: TEMPLATE_PRESETS } };
      if (action === "components") return { data: { components: COMPONENT_CATALOG } };
      if (action === "primitives") return { data: { primitives: ANIMATION_PRIMITIVES_CATALOG } };
      if (action === "recipes") {
        const recipesDir = resolveContainedPath(repoRoot, "domains/video/presets/recipes");
        const catalogPath = resolveContainedPath(recipesDir, "catalog.json");
        const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as {
          schemaVersion: number;
          recipes: Array<{ id: string; relativePath: string; [key: string]: unknown }>;
        };
        const filterId =
          typeof args.recipeId === "string" && args.recipeId.trim()
            ? args.recipeId.trim()
            : undefined;
        if (filterId) {
          const hit = catalog.recipes.find((entry) => entry.id === filterId);
          if (!hit) {
            throw new Error(`Unknown recipe '${filterId}'.`);
          }
          const detailPath = resolveContainedPath(recipesDir, hit.relativePath);
          return {
            data: {
              recipe: JSON.parse(fs.readFileSync(detailPath, "utf8")),
            },
          };
        }
        return { data: catalog };
      }
      if (action === "search_library") {
        const assetPacks = readLegacyConfig().assetPacks;
        const source = typeof args.source === "string" ? args.source : "library";
        if (source !== "library") {
          return {
            data: searchPresets(repoRoot, {
              ...PresetSearchOptionsSchema.parse({ ...args, source }),
              assetPacks,
            }),
          };
        }
        const result = searchResourceLibrary(repoRoot, {
          ...ResourceLibrarySearchOptionsSchema.parse(args),
          query: typeof args.query === "string" ? args.query : undefined,
          limit: typeof args.limit === "number" ? args.limit : 20,
          assetPacks,
        });
        return {
          data:
            args.includePresets === true
              ? { ...result, presets: listPresetCatalogs(repoRoot, assetPacks) }
              : { ...result, inventory: presetInventory(repoRoot, { assetPacks }) },
        };
      }
      const listSkillsHelper = (
        includeDisabled: boolean,
        tierFilter?: string,
        matchBrief?: string,
      ) => {
        const snapshot = readLegacySnapshot(false);
        const probeById = new Map(
          snapshot.probes.filter((p) => p.category === "skills").map((p) => [p.id, p]),
        );
        const metaById = new Map(
          discoverDomainSkills([
            path.join(repoRoot, "host/skills"),
            path.join(repoRoot, "domains/image/skills"),
            path.join(repoRoot, "domains/video/skills"),
            path.join(repoRoot, "domains/modeling/skills"),
            path.join(repoRoot, "domains/game/skills"),
          ]).map((entry) => [entry.id, entry] as const),
        );
        const visible = snapshot.config.skills
          .filter((skill) => includeDisabled || skill.enabled)
          .map((skill) => {
            const meta = metaById.get(skill.id);
            const tier =
              meta?.tier ??
              (skill.path.includes("/skills/styles/")
                ? "style"
                : skill.path.includes("/skills/roles/")
                  ? "role"
                  : skill.path.includes("/domains/")
                    ? "domain"
                    : "platform");
            return {
              id: skill.id,
              name: skill.name,
              enabled: skill.enabled,
              available: probeById.get(skill.id)?.available ?? false,
              source: skill.source,
              tier,
              ...(meta?.domain ? { domain: meta.domain } : {}),
              ...(meta?.loadPolicy ? { loadPolicy: meta.loadPolicy } : {}),
              ...(meta?.styleKeywords?.length ? { styleKeywords: meta.styleKeywords } : {}),
              tags: skill.tags,
              description: skill.description,
            };
          });
        const grouped = groupSkillsByTier(
          visible
            .map((s) => metaById.get(s.id))
            .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry)),
        );
        const skills = tierFilter ? visible.filter((s) => s.tier === tierFilter) : visible;
        const styleMatch = matchBrief
          ? matchDomainStyleSkills({
              repoRoot,
              domain: "video",
              taskText: matchBrief,
              skillSearchRoots: ["domains/video/skills/styles"],
            })
          : undefined;
        return {
          count: skills.length,
          skills,
          skillGroups: {
            role: grouped.role.map((s) => s.id),
            domain: grouped.domain.map((s) => s.id),
            style: grouped.style.map((s) => s.id),
            platform: grouped.platform.map((s) => s.id),
          },
          ...(styleMatch ? { styleMatch } : {}),
        };
      };
      if (action === "list_skills") {
        return {
          data: listSkillsHelper(
            args.includeDisabled === true,
            typeof args.tier === "string" ? args.tier : undefined,
            typeof args.matchBrief === "string" ? args.matchBrief : undefined,
          ),
        };
      }
      if (action === "read_skill") {
        const skillId = typeof args.skillId === "string" ? args.skillId.trim() : "";
        if (!skillId) {
          return { data: listSkillsHelper(args.includeDisabled === true) };
        }
        const rel =
          typeof args.relativePath === "string"
            ? args.relativePath
            : typeof args.subPath === "string"
              ? args.subPath
              : undefined;
        const regEntry = readLegacyConfig().skills.find((s) => s.id === skillId);
        if (regEntry) {
          if (!regEntry.enabled) {
            throw new ResourceDisabledError("skills", skillId);
          }
          if (path.isAbsolute(regEntry.path)) {
            throw new Error(`External skill paths are not supported for '${skillId}'.`);
          }
          const resolvedSkillFile = resolveContainedPath(repoRoot, regEntry.path);
          const skillRootDir = path.dirname(resolvedSkillFile);
          const availableFiles = listBuiltInSkillSupportFiles(skillRootDir);
          let targetFile = resolvedSkillFile;
          let resolvedRelativePath = "SKILL.md";
          if (rel) {
            const normalized = rel.replaceAll("\\", "/").replace(/^\.\//, "");
            const topDir = normalized.split("/")[0] ?? "";
            if (!ALLOWED_SKILL_SUPPORT_DIRS.has(topDir) || !/\.(?:md|json)$/i.test(normalized)) {
              throw new Error(
                `relativePath '${rel}' must point to a .md or .json document under references/ or styles/.`,
              );
            }
            const candidate = resolveContainedPath(skillRootDir, normalized);
            const realRoot = fs.realpathSync(skillRootDir);
            const realCandidate = fs.realpathSync(candidate);
            const relCheck = path.relative(realRoot, realCandidate);
            if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
              throw new Error(`relativePath '${rel}' escapes built-in skill directory.`);
            }
            targetFile = realCandidate;
            resolvedRelativePath = normalized;
          }
          const stat = fs.statSync(targetFile, { throwIfNoEntry: false });
          if (!stat?.isFile()) {
            throw new Error(`Skill document not found for '${skillId}': ${resolvedRelativePath}`);
          }
          if (stat.size > MAX_SKILL_BYTES) {
            throw new Error(
              `Skill document '${skillId}/${resolvedRelativePath}' exceeds the ${MAX_SKILL_BYTES} byte limit`,
            );
          }
          return {
            data: {
              id: regEntry.id,
              name: regEntry.name,
              enabled: regEntry.enabled,
              source: regEntry.source,
              tags: regEntry.tags,
              description: regEntry.description,
              relativePath: resolvedRelativePath,
              availableFiles,
              content: fs.readFileSync(targetFile, "utf8").replace(/^\uFEFF/, ""),
            },
          };
        }
        const doc = readDomainSkill(skillsRoots, skillId, rel);
        return {
          data: {
            ...doc,
            id: doc.skill.id,
            name: doc.skill.name,
            relativePath: rel ?? "SKILL.md",
            availableFiles: doc.skill.references,
          },
        };
      }
      throw new Error(`Unknown media_catalog action '${action}'`);
    },
  };
}
