import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolvePlatformDataRoot } from "../../../../platform/config/dataRoot.js";
import {
  DomainPluginRegistryFileSchema,
  loadDomainPluginConfig,
  saveDomainPluginConfig,
} from "../../../../platform/config/registryCore.js";
import {
  hydrateDomainFallbackContext,
  loadDomainSliceRegistry,
  loadRootPluginRegistry,
  resolveRootPluginConfigPath,
  saveDomainSliceRegistry,
} from "../../../../platform/config/registryKernel.js";
import {
  isSkillDisabled,
  isToolDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  CreationProjectSchema,
  CreativeProposalBundleSchema,
  DirectorModeSchema,
  evaluateProposalBundleRichness,
  GamePromptSpecSchema,
  MetaPromptBriefSchema,
  normalizeVisualReviewerChecks,
  PlatformGameScorecardSchema,
  PlatformSlotRoleSchema,
  PlatformVisualEvidenceBundleSchema,
  PlatformVisualReviewIssueSchema,
  PlatformVisualReviewVerdictSchema,
  ProjectBibleSchema,
  WorkerAllocationSlotSchema,
} from "../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../platform/core/handoff.js";
import { platformShortId } from "../../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import {
  ProjectRootRegistry,
  resolveDomainOutputRoot,
} from "../../../../platform/core/projectRoots.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import {
  bindDomainToolsToMcpServer,
  type DomainToolSpec,
} from "../../../../platform/mcp/domainCliRunner.js";
import { compilePromptSpec } from "../../../../platform/prompt/compiler.js";
import {
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
} from "../../../../platform/prompt/methodology.js";
import {
  buildResourceCardsFromConfig,
  describeResourceFromConfig,
  type ResourceCardProbeSummary,
} from "../../../../platform/resources/resourceCard.js";
import {
  buildRoleExecutionRoster,
  defaultBrainGatePort,
  defaultDirectorRolePort,
  defaultVisualReviewerRolePort,
  listRoleModelCatalog,
  switchRoleModel,
} from "../../../../platform/roles/index.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  readDomainSkill,
} from "../../../../platform/skills/loader.js";
import { matchDomainStyleSkills } from "../../../../platform/skills/resolver.js";
import "../../../../resources/src/index.js";
import "../resourceSubscription.js";
import "../roleProfiles.js";
import { registerGameDomainExtensions } from "../extensions.js";
import {
  GameDomainAdapter,
  type GodotProbeOptions,
  probeGodotEnvironment,
} from "../gameAdapter.js";
import { resolveGameWorkspace, validateGodotWorkspace } from "../gameWorkspace.js";
import {
  approveGameSlice,
  assertGameEnabled,
  authorGameWorkspace,
  buildGameDeliveryReport,
  cancelGameJob,
  checkGameExportReadiness,
  cleanupGameWorkspace,
  exportGameProject,
  findLatestPersistedCaptures,
  getGameAdvisories,
  getGameJob,
  importGameAssets,
  inheritProposalIntoGameSpec,
  listGameJobs,
  persistGameManifestFiles,
  probeGodotGraphicsAsync,
  readGameDesignManifest,
  recordGameVisualReview,
  runGameBatchCheck,
  runGameCaptureSheet,
  runGameHeadlessCheck,
  runGameVisualCapture,
  scaffoldGameProject,
  showGameDeliveryReport,
  upsertGameExportPreset,
} from "../shared/gameService.js";
import {
  dispatchGameWorkerBatch,
  GameWorkerRoleSchema,
  GameWorkerTaskSpecSchema,
} from "../shared/gameWorkers.js";

export interface GameServerOptions {
  repoRoot: string;
  dataRoot?: string;
  configPath?: string;
  probeOptions?: GodotProbeOptions;
}

export interface GameToolOutcome {
  data: unknown;
  inlineImages?: Array<{ path: string; mimeType?: string }>;
}

const GAME_REVIEW_FIELDS = {
  verdict: PlatformVisualReviewVerdictSchema.optional(),
  summary: z.string().min(1).optional(),
  gameScorecard: PlatformGameScorecardSchema.optional(),
  issues: z.array(PlatformVisualReviewIssueSchema).optional(),
  reviewerExecutor: z.string().min(1).optional(),
  round: z.number().int().positive().optional(),
  selfReviewReason: z.string().optional(),
  bypassReason: z.string().optional(),
  bypassRoleReason: z.string().optional(),
  fallbackReason: z.string().optional(),
  failedRunId: z.string().optional(),
};

const GameReviewSubmissionSchema = z.object({
  ...GAME_REVIEW_FIELDS,
  verdict: PlatformVisualReviewVerdictSchema,
});

function makeProjectRecord(projectId: string, name?: string) {
  const now = new Date().toISOString();
  return CreationProjectSchema.parse({
    id: projectId,
    name: name ?? projectId,
    goal: "Godot 4.x game project",
    workspaceKinds: ["game"],
    createdAt: now,
    updatedAt: now,
  });
}

export function createGameHandlers(options: GameServerOptions) {
  registerGameDomainExtensions();
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = resolvePlatformDataRoot({
    repoRoot,
    domain: "game",
    cliDataRoot: options.dataRoot,
  });
  const defaultFallbackConfigPath = path.resolve(repoRoot, "domains/game/game.plugins.json");
  const explicitCustomConfigPath =
    options.configPath && path.resolve(options.configPath) !== defaultFallbackConfigPath
      ? path.resolve(options.configPath)
      : undefined;
  const configPath = explicitCustomConfigPath ?? defaultFallbackConfigPath;
  const rootConfigPath = resolveRootPluginConfigPath(repoRoot);

  const loadGameRegistry = () => {
    if (explicitCustomConfigPath) {
      const loaded = loadDomainPluginConfig(explicitCustomConfigPath);
      hydrateDomainFallbackContext(repoRoot, loaded.config);
      return loaded;
    }
    return loadDomainSliceRegistry({
      repoRoot,
      domain: "game",
      fallbackDomainConfigPath: defaultFallbackConfigPath,
    });
  };
  try {
    loadGameRegistry();
  } catch {
    // Allow isolated temp-dir tests without any registry file to start cleanly.
  }

  const skillsRoots = [
    path.join(repoRoot, "host/skills"),
    path.join(repoRoot, "domains/game/skills/domain"),
    path.join(repoRoot, "domains/game/skills/styles"),
  ];
  fs.mkdirSync(dataRoot, { recursive: true });
  const store = new PlatformStore(dataRoot);
  const projectRoots = new ProjectRootRegistry(dataRoot);

  const resolveGodotProjectRoot = (
    toolName: string,
    projectId: string,
    workspaceId: string,
    args: Record<string, unknown>,
    registerIfExplicit = false,
  ): string => {
    const resolved = resolveDomainOutputRoot({
      dataRoot,
      repoRoot,
      toolName,
      projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
      registeredProjectDir: projectRoots.get(projectId),
    });
    if (resolved.projectDir) {
      if (registerIfExplicit || !projectRoots.get(projectId)) {
        projectRoots.set(projectId, resolved.projectDir);
      }
      return workspaceId === "main"
        ? resolved.projectDir
        : resolveContainedPlatformPath(path.join(resolved.projectDir, "workspaces"), workspaceId);
    }
    return resolveGameWorkspace(dataRoot, projectId, workspaceId);
  };

  const effectiveProbeOptions = (): GodotProbeOptions => {
    if (options.probeOptions) return options.probeOptions;
    const { config } = loadGameRegistry();
    const godotSlot = config.pools.gameTools?.find((t) => t.id === "godot");
    const templatesSlot = config.pools.gameTools?.find((t) => t.id === "godot-export-templates");
    return {
      ...(godotSlot?.enabled && godotSlot.command ? { godotCommand: godotSlot.command } : {}),
      ...(templatesSlot?.enabled && templatesSlot.command
        ? { exportTemplatesDir: templatesSlot.command }
        : {}),
    };
  };

  const makeAdapter = () =>
    new GameDomainAdapter({
      repoRoot,
      dataRoot,
      probeOptions:
        explicitCustomConfigPath || fs.existsSync(rootConfigPath) || fs.existsSync(configPath)
          ? effectiveProbeOptions()
          : options.probeOptions,
    });

  function loadGameResourceCardContext(probe?: ReturnType<GameDomainAdapter["probe"]>) {
    if (!fs.existsSync(rootConfigPath)) return undefined;
    const { config } = loadRootPluginRegistry(repoRoot, { hydrateContext: false });
    const probesByKey = new Map<string, ResourceCardProbeSummary>(
      (probe ?? makeAdapter().probe()).tools.map((tool) => [
        tool.toolId,
        {
          available: tool.available,
          status: tool.available ? "ready" : isToolDisabled(tool.toolId) ? "disabled" : "blocked",
          resolvedPath: tool.resolvedPath?.slice(0, 500),
          detail: tool.detail.slice(0, 400),
        },
      ]),
    );
    return { config, probesByKey };
  }

  function loadGameResourceCards(probe?: ReturnType<GameDomainAdapter["probe"]>) {
    const context = loadGameResourceCardContext(probe);
    if (!context) return [];
    return buildResourceCardsFromConfig(context.config, {
      domain: "game",
      includeExecutors: false,
      probesByKey: context.probesByKey,
    });
  }

  const bypassOpt = () => Boolean(options.probeOptions?.godotCommand);

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<GameToolOutcome>> = {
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

    game_ideation: async (args) => {
      const action = String(args.action ?? "list");
      if (action === "save") {
        const bundle = CreativeProposalBundleSchema.parse({
          ...(args.bundle as Record<string, unknown>),
          domain: "game",
        });
        const saved = store.saveProposalBundle({
          id: typeof args.bundleId === "string" ? args.bundleId : undefined,
          projectId: String(args.projectId ?? "game-default"),
          title: typeof args.title === "string" ? args.title : undefined,
          bundle,
        });
        const richnessAudit = evaluateProposalBundleRichness(bundle);
        const roleExecutionRoster = buildRoleExecutionRoster({
          repoRoot,
          configPath: explicitCustomConfigPath,
        });
        const gate = defaultBrainGatePort.evaluateProposalGate({
          bundleId: saved.id,
          availableOptionIds: bundle.proposals.map((p) => p.id),
        });
        return {
          data: {
            ...saved,
            richnessAudit,
            roleExecutionRoster,
            proposalGate: {
              status: gate.status,
              requiresUserConfirmation: gate.status === "awaiting_user_selection",
              bundleId: saved.id,
              optionIds: bundle.proposals.map((p) => p.id),
              message: gate.message,
            },
          },
        };
      }
      if (action === "get") {
        const found = store.getProposalBundle(String(args.bundleId ?? ""));
        if (!found) throw new Error(`Proposal bundle '${String(args.bundleId)}' not found`);
        return { data: found };
      }
      if (action === "list") {
        return {
          data: {
            bundles: store.listProposalBundles({
              projectId: typeof args.projectId === "string" ? args.projectId : undefined,
              domain: "game",
            }),
          },
        };
      }
      if (action === "select") {
        const selected = store.selectProposalOption(
          String(args.bundleId ?? ""),
          String(args.selectedProposalId ?? ""),
          { notes: typeof args.notes === "string" ? args.notes : undefined },
        );
        const gate = defaultBrainGatePort.evaluateProposalGate({
          bundleId: selected.id,
          selectedOptionId: selected.selectedProposalId,
          availableOptionIds: selected.bundle.proposals.map((p) => p.id),
        });
        return {
          data: {
            ...selected,
            proposalGate: {
              status: gate.status,
              requiresUserConfirmation: false,
              bundleId: selected.id,
              selectedProposalId: selected.selectedProposalId,
              message: gate.message,
            },
          },
        };
      }
      if (action === "dispatch_director") {
        const directorMode = DirectorModeSchema.parse(args.directorMode ?? "ideation");
        const directorResult = await defaultDirectorRolePort.dispatch({
          repoRoot,
          dataRoot,
          projectId: String(args.projectId ?? "game-default"),
          domain: "game",
          mode: directorMode,
          brief: String(args.brief ?? args.notes ?? ""),
          entryMode:
            typeof args.entryMode === "string"
              ? (args.entryMode as Parameters<
                  typeof defaultDirectorRolePort.dispatch
                >[0]["entryMode"])
              : undefined,
          userStyleNotes: typeof args.userStyleNotes === "string" ? args.userStyleNotes : undefined,
          contextFiles:
            args.contextFiles && typeof args.contextFiles === "object"
              ? (args.contextFiles as Record<string, string>)
              : undefined,
          capabilitiesSnapshot: args.capabilitiesSnapshot,
          attachments: Array.isArray(args.attachments)
            ? args.attachments.filter((a): a is string => typeof a === "string")
            : undefined,
          executorId: typeof args.executorId === "string" ? args.executorId : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          effort: typeof args.effort === "string" ? args.effort : undefined,
          skills: Array.isArray(args.skills)
            ? args.skills.filter((s): s is string => typeof s === "string")
            : undefined,
          styleSkills: Array.isArray(args.styleSkills)
            ? args.styleSkills.filter((s): s is string => typeof s === "string")
            : undefined,
          skillSearchRoots: [
            "host/skills",
            "domains/game/skills/domain",
            "domains/game/skills/styles",
          ],
          dryRun: args.dryRun === true,
        });
        const gate =
          directorMode === "ideation"
            ? defaultBrainGatePort.evaluateProposalGate({
                availableOptionIds: directorResult.proposals?.proposals.map((p) => p.id),
              })
            : undefined;
        return {
          data: {
            ...directorResult,
            ...(gate
              ? {
                  proposalGate: {
                    status: gate.status,
                    requiresUserConfirmation: gate.status === "awaiting_user_selection",
                    message: gate.message,
                  },
                }
              : {}),
          },
        };
      }
      throw new Error(`Unknown game_ideation action '${action}'`);
    },

    game_prompt: async (args) => {
      const action = String(args.action ?? "evaluate");
      if (action === "expand_contract") {
        const brief = MetaPromptBriefSchema.parse({
          ...(args.brief as Record<string, unknown>),
          targetDomain: "game",
        });
        return { data: buildMetaPromptExpansionContract(brief) };
      }
      if (action === "list") {
        return {
          data: {
            specs: store.listPromptSpecs({
              projectId: typeof args.projectId === "string" ? args.projectId : undefined,
              domain: "game",
            }),
          },
        };
      }
      if (action === "get") {
        const found = store.getPromptSpec(String(args.specId ?? ""));
        if (!found) throw new Error(`Prompt spec '${String(args.specId)}' not found`);
        return { data: found };
      }
      let spec = GamePromptSpecSchema.parse({
        ...(args.spec as Record<string, unknown>),
        domain: "game",
      });
      let effectiveBible = args.bible ? ProjectBibleSchema.parse(args.bible) : undefined;
      const proposalBundleId =
        typeof args.proposalBundleId === "string" ? args.proposalBundleId : undefined;
      let proposalOptionId =
        typeof args.proposalOptionId === "string" ? args.proposalOptionId : undefined;
      let inheritedFields: string[] = [];
      if (proposalBundleId) {
        const bundleRecord = store.getProposalBundle(proposalBundleId);
        if (bundleRecord) {
          const merged = inheritProposalIntoGameSpec({
            spec,
            bible: effectiveBible,
            bundleRecord,
            optionId: proposalOptionId,
          });
          spec = merged.spec;
          effectiveBible = merged.bible;
          proposalOptionId = merged.proposalOptionId;
          inheritedFields = merged.inheritedFields;
        }
      }

      const resolveOutRoot = () => {
        const rawProjId = String(args.projectId ?? "game-default");
        const safeProjId =
          rawProjId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") || "game-default";
        const registeredDir = projectRoots.get(rawProjId);
        return (typeof args.projectDir === "string" && args.projectDir.trim()) || registeredDir
          ? resolveDomainOutputRoot({
              dataRoot,
              repoRoot,
              toolName: "game_prompt",
              projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
              registeredProjectDir: registeredDir,
              subDir: "prompts",
            }).rootDir
          : resolveContainedPlatformPath(path.join(dataRoot, "prompts"), safeProjId);
      };

      if (action === "evaluate" || action === "gate") {
        const audit = evaluateMetaPromptEnrichment(spec, effectiveBible);
        return {
          data:
            action === "gate"
              ? { gatePassed: audit.passed, overallScore: audit.overallScore, audit }
              : audit,
        };
      }
      if (action === "compile") {
        const compiled = compilePromptSpec(spec, { bible: effectiveBible });
        const persisted = persistGameManifestFiles({
          outRoot: resolveOutRoot(),
          projectId: String(args.projectId ?? "game-default"),
          spec,
          bible: effectiveBible,
          compiled,
          proposalBundleId,
          proposalOptionId,
        });
        return {
          data: {
            ...compiled,
            persistedSpecPath: persisted.compiledSpecPath,
            designManifestPath: persisted.designManifestPath,
            ...(inheritedFields.length ? { inheritedFields, proposalOptionId } : {}),
          },
        };
      }
      if (action === "save") {
        const compiled = compilePromptSpec(spec, { bible: effectiveBible });
        const audit = evaluateMetaPromptEnrichment(spec, effectiveBible);
        const saved = store.savePromptSpec({
          id: typeof args.specId === "string" ? args.specId : platformShortId("spec"),
          projectId: String(args.projectId ?? "game-default"),
          title: String(args.title ?? "Game Spec"),
          bible: effectiveBible,
          spec,
          compiled,
        });
        const persisted = persistGameManifestFiles({
          outRoot: resolveOutRoot(),
          projectId: String(args.projectId ?? "game-default"),
          spec,
          bible: effectiveBible,
          compiled,
          specId: saved.id,
          proposalBundleId,
          proposalOptionId,
        });
        return {
          data: {
            record: saved,
            audit,
            persistedSpecPath: persisted.compiledSpecPath,
            designManifestPath: persisted.designManifestPath,
            ...(inheritedFields.length ? { inheritedFields, proposalOptionId } : {}),
          },
        };
      }
      throw new Error(`Unknown game_prompt action '${action}'`);
    },

    godot_scaffold: async (args) => {
      assertGameEnabled(bypassOpt());
      const projectId = String(args.projectId ?? platformShortId("game"));
      const workspaceId = String(args.workspaceId ?? "main");
      const root = resolveGodotProjectRoot("godot_scaffold", projectId, workspaceId, args, true);
      const project = makeProjectRecord(
        projectId,
        typeof args.title === "string" ? args.title : undefined,
      );
      const res = scaffoldGameProject({
        dataRoot,
        project,
        workspaceId,
        projectRoot: root,
        mainScene: typeof args.mainScene === "string" ? args.mainScene : undefined,
        dimension: args.dimension === "2d" || args.dimension === "3d" ? args.dimension : undefined,
        viewportSize:
          Array.isArray(args.viewportSize) && args.viewportSize.length === 2
            ? [Number(args.viewportSize[0]), Number(args.viewportSize[1])]
            : undefined,
        renderingMethod:
          args.renderingMethod === "forward_plus" ||
          args.renderingMethod === "mobile" ||
          args.renderingMethod === "gl_compatibility"
            ? args.renderingMethod
            : undefined,
        promptSpecId: typeof args.promptSpecId === "string" ? args.promptSpecId : undefined,
        proposalBundleId:
          typeof args.proposalBundleId === "string" ? args.proposalBundleId : undefined,
        proposalOptionId:
          typeof args.proposalOptionId === "string" ? args.proposalOptionId : undefined,
        creationMode:
          args.creationMode === "direct_generate" || args.creationMode === "guided_debug"
            ? args.creationMode
            : undefined,
        bypassDisabledCheck: bypassOpt(),
      });
      return { data: res };
    },

    godot_author: async (args) => {
      assertGameEnabled(bypassOpt());
      const projectId = String(args.projectId ?? "");
      const workspaceId = String(args.workspaceId ?? "main");
      const root = resolveGodotProjectRoot("godot_author", projectId, workspaceId, args);
      const project = makeProjectRecord(projectId);
      const action = typeof args.action === "string" ? args.action : "patch";
      if (action === "author_batch") {
        const rawTasks = Array.isArray(args.workerTasks) ? args.workerTasks : [];
        if (rawTasks.length === 0) {
          throw new Error("godot_author(action='author_batch') requires non-empty 'workerTasks'.");
        }
        const parsedTasks = rawTasks.map((entry) => GameWorkerTaskSpecSchema.parse(entry));
        const role = args.role ? GameWorkerRoleSchema.parse(args.role) : parsedTasks[0]!.role;
        const manifest = readGameDesignManifest(root);
        const manifestSummary = manifest
          ? JSON.stringify({
              genre: manifest.genre,
              dimension: manifest.dimension,
              coreLoop: manifest.coreLoop,
              artDirection: manifest.artDirection,
              playerControls: manifest.playerControls,
            })
          : undefined;
        const batch = await dispatchGameWorkerBatch({
          repoRoot,
          dataRoot,
          projectRoot: root,
          configPath: options.configPath,
          role,
          tasks: parsedTasks,
          maxConcurrencyOverride:
            typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
          dryRun: args.dryRun === true,
          manifestSummary,
        });
        let applied: unknown;
        if (args.apply === true && args.dryRun !== true && batch.stagedFiles.length > 0) {
          applied = authorGameWorkspace({
            dataRoot,
            project,
            workspaceId,
            projectRoot: root,
            baseRevision: typeof args.baseRevision === "number" ? args.baseRevision : undefined,
            allowAutoRebase: args.allowAutoRebase === true,
            allowSystemCalls: args.allowSystemCalls === true,
            allowBrokenReferences: args.allowBrokenReferences === true,
            summary:
              typeof args.summary === "string"
                ? args.summary
                : `Apply ${batch.stagedFiles.length} game worker file(s)`,
            payload: {
              writeFiles: batch.stagedFiles,
              registerScripts: batch.registerScripts,
              registerScenes: batch.registerScenes,
            },
            bypassDisabledCheck: bypassOpt(),
          });
        }
        return { data: applied ? { ...batch, applied } : batch };
      }
      if (action !== "patch") {
        throw new Error(`Unsupported godot_author action '${action}'`);
      }
      const patchPayload: Record<string, unknown> = {};
      for (const key of [
        "mainScene",
        "autoloads",
        "inputActions",
        "dimension",
        "viewportSize",
        "renderingMethod",
        "audioBuses",
        "physicsLayers",
        "exportPresets",
        "registerAssets",
        "registerScenes",
        "registerScripts",
        "writeFiles",
        "deleteFiles",
      ]) {
        if (args[key] !== undefined) patchPayload[key] = args[key];
      }
      const res = authorGameWorkspace({
        dataRoot,
        project,
        workspaceId,
        projectRoot: root,
        baseRevision: typeof args.baseRevision === "number" ? args.baseRevision : undefined,
        allowAutoRebase: args.allowAutoRebase === true,
        allowSystemCalls: args.allowSystemCalls === true,
        allowBrokenReferences: args.allowBrokenReferences === true,
        summary: typeof args.summary === "string" ? args.summary : undefined,
        payload: patchPayload,
        bypassDisabledCheck: bypassOpt(),
      });
      return { data: res };
    },

    godot_import_asset: async (args) => {
      assertGameEnabled(bypassOpt());
      const projectId = String(args.projectId ?? "");
      const workspaceId = String(args.workspaceId ?? "main");
      const root = resolveGodotProjectRoot("godot_import_asset", projectId, workspaceId, args);
      const project = makeProjectRecord(projectId);
      const res = importGameAssets({
        dataRoot,
        project,
        workspaceId,
        projectRoot: root,
        filePath:
          typeof args.filePath === "string"
            ? args.filePath
            : typeof args.glbPath === "string"
              ? args.glbPath
              : undefined,
        filePaths: Array.isArray(args.filePaths)
          ? args.filePaths.filter((p): p is string => typeof p === "string")
          : undefined,
        handoffBundlePath:
          typeof args.handoffBundlePath === "string" ? args.handoffBundlePath : undefined,
        settings: {
          ...(typeof args.sceneName === "string" ? { sceneName: args.sceneName } : {}),
          ...(typeof args.targetSubDir === "string" ? { targetSubDir: args.targetSubDir } : {}),
          generateWrapperScene: args.generateWrapperScene !== false,
          requirePassedChecks: args.requirePassedChecks !== false,
        },
        bypassDisabledCheck: bypassOpt(),
      });
      const first = res.prepared.assets[0];
      return {
        data: {
          projectId,
          workspaceId,
          assetRelativePath: first?.relativePath,
          scenePath: first?.wrapperScenePath,
          imported: res.prepared.assets,
          revision: res.revision,
          lint: res.lint,
        },
      };
    },

    godot_verify: async (args) => {
      const projectId = String(args.projectId ?? "");
      const workspaceId = String(args.workspaceId ?? "main");
      const check = String(args.check ?? "workspace_lint");

      if (check === "visual_review") {
        let attachedPaths: string[] = [];
        let captureSha256Map: Record<string, string> = {};
        let resolvedRoot: string | undefined;
        let manifestChecks: string[] = [];
        let manifestCriteriaBrief = "";
        if (projectId) {
          try {
            const root = resolveGodotProjectRoot("godot_verify", projectId, workspaceId, args);
            if (fs.existsSync(root)) {
              resolvedRoot = root;
              const latest = findLatestPersistedCaptures(root);
              attachedPaths = latest.capturePaths;
              captureSha256Map = latest.captureSha256Map;
              const manifest = readGameDesignManifest(root);
              if (manifest) {
                const tokenChecks = (
                  manifest.executionTokens as { forVisualReviewer?: string[] } | undefined
                )?.forVisualReviewer;
                manifestChecks = [...(tokenChecks ?? []), ...manifest.verificationCriteria];
                if (manifest.figureGroundReadability) {
                  manifestCriteriaBrief = `Figure-ground: ${manifest.figureGroundReadability}`;
                }
              }
            }
          } catch {
            // Optional auto-attach; fall back to caller-supplied evidence.
          }
        }
        const callerChecks = Array.isArray(args.styleFidelityChecks)
          ? args.styleFidelityChecks.filter((s): s is string => typeof s === "string")
          : [];
        const suppliedEvidence = (args.evidence as Record<string, unknown> | undefined) ?? {};
        const suppliedChecks = suppliedEvidence.styleFidelityChecks;
        const normalizedSuppliedChecks =
          Array.isArray(suppliedChecks) &&
          suppliedChecks.every((check) => typeof check === "string")
            ? normalizeVisualReviewerChecks(suppliedChecks)
            : undefined;
        const evidence = PlatformVisualEvidenceBundleSchema.parse({
          domain: "game",
          projectId: projectId || "game-default",
          ...(attachedPaths.length
            ? {
                evidenceImages: attachedPaths.map((p) => ({
                  path: p,
                  kind: "keyframe" as const,
                })),
              }
            : {}),
          graphicalSessionAvailable:
            typeof args.graphicalSessionAvailable === "boolean"
              ? args.graphicalSessionAvailable
              : attachedPaths.length > 0
                ? true
                : undefined,
          qcPassed: typeof args.qcPassed === "boolean" ? args.qcPassed : undefined,
          styleFidelityChecks: normalizeVisualReviewerChecks([...callerChecks, ...manifestChecks]),
          ...suppliedEvidence,
          ...(normalizedSuppliedChecks ? { styleFidelityChecks: normalizedSuppliedChecks } : {}),
        });
        const mergedBrief = [
          typeof args.brief === "string" ? args.brief : "",
          manifestCriteriaBrief,
        ]
          .filter(Boolean)
          .join("\n");
        const gameContextFiles: Record<
          string,
          { kind: "inline"; content: string } | { kind: "copy"; sourcePath: string }
        > = {};
        if (resolvedRoot) {
          const manifestFile = [
            path.join(resolvedRoot, "prompts", "game-design-manifest.json"),
            path.join(resolvedRoot, "game-design-manifest.json"),
          ].find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
          if (manifestFile) {
            gameContextFiles["game-design-manifest.json"] = {
              kind: "copy",
              sourcePath: manifestFile,
            };
          }
          gameContextFiles["game-review-context.json"] = {
            kind: "inline",
            content: `${JSON.stringify(
              {
                projectId: projectId || "game-default",
                workspaceId,
                captureCount: attachedPaths.length,
                captureSha256Map,
                styleFidelityChecks: evidence.styleFidelityChecks,
              },
              null,
              2,
            )}\n`,
          };
        }
        const reviewResult = await defaultVisualReviewerRolePort.review({
          repoRoot,
          dataRoot,
          evidence,
          ...(Object.keys(gameContextFiles).length > 0 ? { contextFiles: gameContextFiles } : {}),
          brief: mergedBrief || undefined,
          executorId: typeof args.executorId === "string" ? args.executorId : undefined,
          model: typeof args.model === "string" ? args.model : undefined,
          effort: typeof args.effort === "string" ? args.effort : undefined,
          skills: Array.isArray(args.skills)
            ? args.skills.filter((s): s is string => typeof s === "string")
            : undefined,
          styleSkills: Array.isArray(args.styleSkills)
            ? args.styleSkills.filter((s): s is string => typeof s === "string")
            : undefined,
          skillSearchRoots: [
            "host/skills",
            "domains/game/skills/domain",
            "domains/game/skills/styles",
          ],
          dryRun: args.dryRun === true,
        });
        if (resolvedRoot && reviewResult.report && args.dryRun !== true) {
          recordGameVisualReview(resolvedRoot, {
            reviewId: reviewResult.report.reviewId,
            reviewer: reviewResult.report.reviewerExecutor,
            verdict: reviewResult.report.verdict,
            summary: reviewResult.report.summary,
            ...(reviewResult.report.gameScorecard
              ? { gameScorecard: reviewResult.report.gameScorecard }
              : {}),
            blockingCount: reviewResult.report.issues.filter((i) => i.severity === "blocking")
              .length,
          });
        }
        return { data: { ...reviewResult, captureSha256Map } };
      }

      if (check === "submit_review") {
        const submission = GameReviewSubmissionSchema.parse(args.review ?? args);
        const effectiveBypassReason =
          submission.selfReviewReason?.trim() ||
          submission.bypassReason?.trim() ||
          submission.bypassRoleReason?.trim() ||
          submission.fallbackReason?.trim();
        const failedRunId = submission.failedRunId?.trim();
        const root = resolveGodotProjectRoot("godot_verify", projectId, workspaceId, args);
        const failingAxes = Object.entries(submission.gameScorecard ?? {})
          .filter(([, score]) => score < 6)
          .map(([axis]) => axis);
        const downgradedForScoreFloor = submission.verdict === "approve" && failingAxes.length > 0;
        const issues = submission.issues ?? [];
        if (downgradedForScoreFloor) {
          issues.push({
            targetId: projectId,
            severity: "blocking",
            category: "style_fidelity",
            message: `Scores below 6/10 include ${failingAxes.join(", ")}.`,
            suggestedFix: "Revise the visuals on each listed axis and submit an updated review.",
          });
        }
        const review = recordGameVisualReview(root, {
          reviewId: platformShortId("review"),
          round: submission.round,
          reviewer: submission.reviewerExecutor ?? "external-brain-fallback",
          verdict: downgradedForScoreFloor ? "revise" : submission.verdict,
          summary: submission.summary ?? "External Brain visual review submission",
          gameScorecard: submission.gameScorecard,
          blockingCount: issues.filter((issue) => issue.severity === "blocking").length,
        });
        return {
          data: {
            recorded: true,
            downgradedForScoreFloor,
            review: {
              ...review,
              issues,
              selfReviewReason: submission.selfReviewReason,
              ...(effectiveBypassReason ? { bypassReason: effectiveBypassReason } : {}),
              ...(failedRunId ? { failedRunId } : {}),
            },
          },
        };
      }
      const root = resolveGodotProjectRoot("godot_verify", projectId, workspaceId, args);
      if (check === "workspace_lint") {
        return {
          data: {
            check,
            root,
            result: validateGodotWorkspace(root),
            advisories: getGameAdvisories({ projectRoot: root }),
          },
        };
      }
      if (check === "list_jobs") {
        return { data: { check, jobs: listGameJobs(root) } };
      }
      if (check === "job_status") {
        const jobId = String(args.jobId ?? "");
        const job = getGameJob(root, jobId);
        if (!job) throw new Error(`Game job '${jobId}' not found.`);
        return { data: { check, job } };
      }
      if (check === "cancel_job") {
        const job = cancelGameJob(
          root,
          String(args.jobId ?? ""),
          typeof args.notes === "string" ? args.notes : undefined,
        );
        return { data: { check, job } };
      }
      if (check === "approve_slice") {
        const verdict = args.verdict;
        if (verdict !== "approved" && verdict !== "rejected") {
          throw new Error("approve_slice requires explicit verdict: 'approved' or 'rejected'.");
        }
        const res = approveGameSlice({
          projectRoot: root,
          jobId: String(args.jobId ?? ""),
          verdict,
          expectedContentHash:
            typeof args.expectedContentHash === "string" ? args.expectedContentHash : undefined,
          notes: typeof args.notes === "string" ? args.notes : undefined,
          approvedBy: typeof args.approvedBy === "string" ? args.approvedBy : undefined,
          headlessPassed:
            typeof args.headlessPassed === "boolean" ? args.headlessPassed : undefined,
          allowVisualUnverified: args.allowVisualUnverified === true,
          visualReviewId: typeof args.visualReviewId === "string" ? args.visualReviewId : undefined,
          visualReviewVerdict:
            args.visualReviewVerdict === "approve" ||
            args.visualReviewVerdict === "revise" ||
            args.visualReviewVerdict === "needs_brain_visual_review"
              ? args.visualReviewVerdict
              : undefined,
        });
        return { data: { check, ...res } };
      }

      assertGameEnabled(bypassOpt());
      if (check === "export_readiness") {
        return {
          data: {
            check,
            result: checkGameExportReadiness({
              projectRoot: root,
              preset: typeof args.preset === "string" ? args.preset : undefined,
              probeOptions: effectiveProbeOptions(),
            }),
          },
        };
      }
      if (check === "headless_check") {
        const run = await runGameHeadlessCheck({
          projectRoot: root,
          repoRoot,
          testScript: typeof args.testScript === "string" ? args.testScript : undefined,
          quitAfter: typeof args.quitAfter === "number" ? args.quitAfter : undefined,
          probeOptions: effectiveProbeOptions(),
          useCache: args.useCache === true,
        });
        return { data: { check, result: run.outcome, job: run.job, cached: run.cached } };
      }
      if (check === "batch_check") {
        const run = await runGameBatchCheck({
          projectRoot: root,
          repoRoot,
          testScripts: Array.isArray(args.testScripts)
            ? args.testScripts.filter((s): s is string => typeof s === "string")
            : undefined,
          scenes: Array.isArray(args.scenes)
            ? args.scenes.filter((s): s is string => typeof s === "string")
            : undefined,
          retryFailedOnly: args.retryFailedOnly === true,
          quitAfter: typeof args.quitAfter === "number" ? args.quitAfter : undefined,
          probeOptions: effectiveProbeOptions(),
        });
        return { data: { check, result: run, job: run.job } };
      }
      if (check === "visual_capture") {
        const run = await runGameVisualCapture({
          projectRoot: root,
          repoRoot,
          scene: typeof args.scene === "string" ? args.scene : undefined,
          headlessOnly: args.headlessOnly === true,
          probeOptions: effectiveProbeOptions(),
        });
        const inlineImages =
          run.capture.verdict === "passed" &&
          args.returnImage !== false &&
          run.capture.capturePath &&
          fs.existsSync(run.capture.capturePath)
            ? [{ path: run.capture.capturePath, mimeType: "image/png" }]
            : [];
        return {
          data: { check, result: run.capture, job: run.job },
          ...(inlineImages.length ? { inlineImages } : {}),
        };
      }
      if (check === "capture_sheet") {
        const states = Array.isArray(args.states)
          ? (args.states as Array<{ label: string; scene?: string; waitFrames?: number }>)
          : undefined;
        const run = await runGameCaptureSheet({
          projectRoot: root,
          repoRoot,
          states,
          headlessOnly: args.headlessOnly === true,
          probeOptions: effectiveProbeOptions(),
        });
        const imgPath = run.sheet.contactSheetPath ?? run.sheet.capturePaths[0];
        const inlineImages =
          run.sheet.verdict === "passed" &&
          args.returnImage !== false &&
          imgPath &&
          fs.existsSync(imgPath)
            ? [{ path: imgPath, mimeType: "image/png" }]
            : [];
        return {
          data: { check, result: run.sheet, job: run.job },
          ...(inlineImages.length ? { inlineImages } : {}),
        };
      }
      throw new Error(`Unknown godot_verify check '${check}'`);
    },

    godot_export: async (args) => {
      const action = String(args.action ?? "show_report");
      const projectId = String(args.projectId ?? "");
      const workspaceId = String(args.workspaceId ?? "main");
      const root = resolveGodotProjectRoot("godot_export", projectId, workspaceId, args);
      const project = makeProjectRecord(projectId);

      if (action === "export_preset_upsert") {
        assertGameEnabled(bypassOpt());
        const preset = {
          name: String(args.preset ?? args.name ?? ""),
          platform: String(args.platform ?? "Windows Desktop"),
          exportPath: String(args.exportPath ?? "exports/game.exe"),
          runnable: args.runnable !== false,
          options:
            args.options && typeof args.options === "object"
              ? (args.options as Record<string, string | number | boolean>)
              : undefined,
        };
        return {
          data: upsertGameExportPreset({
            dataRoot,
            project,
            workspaceId,
            projectRoot: root,
            preset,
            bypassDisabledCheck: bypassOpt(),
          }),
        };
      }
      if (action === "export_release" || action === "export_debug") {
        assertGameEnabled(bypassOpt());
        return {
          data: await exportGameProject({
            projectRoot: root,
            repoRoot,
            preset: String(args.preset ?? ""),
            filename: String(args.filename ?? ""),
            debug: action === "export_debug",
            outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
            requireVisualVerified: args.requireVisualVerified === true,
            allowUnverifiedSlice: args.allowUnverifiedSlice === true,
            probeOptions: effectiveProbeOptions(),
          }),
        };
      }
      if (action === "build_report") {
        return {
          data: buildGameDeliveryReport({
            projectId,
            projectRoot: root,
          }),
        };
      }
      if (action === "show_report") {
        return {
          data: showGameDeliveryReport({
            projectId,
            projectRoot: root,
          }),
        };
      }
      if (action === "cleanup") {
        return {
          data: cleanupGameWorkspace({
            projectId,
            projectRoot: root,
            options: {
              tempCaptures: args.tempCaptures !== false,
              godotCache: args.godotCache === true,
              failedExports: args.failedExports === true,
              supersededExports: args.supersededExports === true,
              orphanExports: args.orphanExports === true,
              unusedAssets: args.unusedAssets === true,
              dryRun: args.dryRun !== false,
            },
          }),
        };
      }
      throw new Error(`Unknown godot_export action '${action}'`);
    },

    handoff_bundle: async (args) => {
      const action = String(args.action ?? "import");
      if (action === "import") {
        return { data: importHandoffBundle(String(args.bundlePath ?? "")) };
      }
      if (action === "export") {
        const sourcePath = path.resolve(String(args.sourcePath ?? ""));
        const exportProjectId =
          typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : "";
        const exported = exportHandoffBundle({
          outputDir: resolveDomainOutputRoot({
            dataRoot,
            repoRoot,
            toolName: "handoff_bundle(export)",
            projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
            outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
            registeredProjectDir: exportProjectId ? projectRoots.get(exportProjectId) : undefined,
            subDir: "handoffs",
          }).rootDir,
          bundleId: typeof args.bundleId === "string" ? args.bundleId : undefined,
          title: typeof args.title === "string" ? args.title : "Game Asset Handoff",
          producer: {
            domain: "game",
            projectId: String(args.projectId ?? "game-default"),
          },
          assets: [
            {
              sourcePath,
              kind: (typeof args.kind === "string" ? args.kind : "other") as Parameters<
                typeof exportHandoffBundle
              >[0]["assets"][number]["kind"],
            },
          ],
        });
        return { data: exported };
      }
      throw new Error(`Unknown handoff_bundle action '${action}'`);
    },
  };

  return {
    repoRoot,
    dataRoot,
    configPath,
    store,
    handlers,
    loadGameResourceCards,
    close: () => store.close(),
  };
}

const GAME_TOOL_DEFINITIONS = [
  {
    name: "game_env",
    description:
      "Inspect Godot and resource cards, list/switch role models, or configure game plugins.",
    inputSchema: z.object({
      action: z
        .enum([
          "info",
          "registry",
          "probe_godot",
          "probe_graphics_session",
          "configure",
          "list_models",
          "switch_model",
          "describe_resource",
        ])
        .default("info"),
      resourceId: z.string().optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      target: z.enum(["auto", "local", "base"]).optional(),
      approveEnable: z.boolean().optional(),
      userApprovedEnableToggle: z.boolean().optional(),
      approvalNote: z.string().optional(),
      reason: z.string().optional(),
      scope: z
        .enum(["role_candidate", "executor", "role_last_used", "worker_allocation_set"])
        .optional(),
      role: PlatformSlotRoleSchema.optional(),
      candidateId: z.string().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
      setAsLastUsed: z.boolean().optional(),
      allocationSet: z.array(WorkerAllocationSlotSchema).min(1).max(16).optional(),
      note: z.string().optional(),
      probeMode: z.enum(["fast", "live"]).optional(),
    }),
  },
  {
    name: "game_skills",
    description: "List, match on-demand style skills, or read Godot 4 SKILL.md and references.",
    inputSchema: z.object({
      action: z.enum(["list", "read"]).default("list"),
      skillId: z.string().optional(),
      subPath: z.string().optional(),
      tier: z.enum(["role", "domain", "style", "platform"]).optional(),
      matchBrief: z.string().optional(),
    }),
  },
  {
    name: "game_ideation",
    description:
      "Save/list/select game proposal bundles (with richness audit) or dispatch Director.",
    inputSchema: z.object({
      action: z.enum(["save", "get", "list", "select", "dispatch_director"]).default("list"),
      projectId: z.string().optional(),
      bundleId: z.string().optional(),
      title: z.string().optional(),
      bundle: z.record(z.string(), z.unknown()).optional(),
      selectedProposalId: z.string().optional(),
      notes: z.string().optional(),
      directorMode: DirectorModeSchema.optional(),
      brief: z.string().optional(),
      userStyleNotes: z.string().optional(),
      entryMode: z
        .enum(["auto", "open_ideation", "guided_ideation", "ideation_then_refine", "direct_refine"])
        .optional(),
      contextFiles: z.record(z.string(), z.string()).optional(),
      capabilitiesSnapshot: z.record(z.string(), z.unknown()).optional(),
      attachments: z.array(z.string()).optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      skills: z.array(z.string()).optional(),
      styleSkills: z.array(z.string()).optional(),
      dryRun: z.boolean().optional(),
    }),
  },
  {
    name: "game_prompt",
    description:
      "Expand, evaluate, gate, compile, save, or list GamePromptSpec + game-design-manifest.json.",
    inputSchema: z.object({
      action: z
        .enum(["evaluate", "gate", "compile", "expand_contract", "save", "get", "list"])
        .default("evaluate"),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      specId: z.string().optional(),
      proposalBundleId: z.string().optional(),
      proposalOptionId: z.string().optional(),
      title: z.string().optional(),
      spec: z.record(z.string(), z.unknown()).optional(),
      brief: z.record(z.string(), z.unknown()).optional(),
      bible: z.record(z.string(), z.unknown()).optional(),
    }),
  },
  {
    name: "godot_scaffold",
    description:
      "Non-destructively scaffold a Godot 4 config_version=5 project in user projectDir.",
    inputSchema: z.object({
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      workspaceId: z.string().optional(),
      title: z.string().optional(),
      mainScene: z.string().optional(),
      dimension: z.enum(["2d", "3d"]).optional(),
      viewportSize: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
      renderingMethod: z.enum(["forward_plus", "mobile", "gl_compatibility"]).optional(),
      promptSpecId: z.string().optional(),
      proposalBundleId: z.string().optional(),
      proposalOptionId: z.string().optional(),
      creationMode: z.enum(["direct_generate", "guided_debug"]).optional(),
    }),
  },
  {
    name: "godot_author",
    description:
      "Apply sandbox-checked godot_project_patch with lint rollback, or run author_batch game workers.",
    inputSchema: z.object({
      action: z.enum(["patch", "author_batch"]).optional(),
      projectId: z.string().min(1),
      projectDir: z.string().optional(),
      workspaceId: z.string().optional(),
      role: GameWorkerRoleSchema.optional(),
      workerTasks: z.array(GameWorkerTaskSpecSchema).optional(),
      maxConcurrency: z.number().int().min(1).max(8).optional(),
      dryRun: z.boolean().optional(),
      apply: z.boolean().optional(),
      baseRevision: z.number().int().positive().optional(),
      allowAutoRebase: z.boolean().optional(),
      allowSystemCalls: z.boolean().optional(),
      allowBrokenReferences: z.boolean().optional(),
      summary: z.string().optional(),
      mainScene: z.string().optional(),
      dimension: z.enum(["2d", "3d"]).optional(),
      viewportSize: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
      renderingMethod: z.enum(["forward_plus", "mobile", "gl_compatibility"]).optional(),
      audioBuses: z.array(z.string()).optional(),
      physicsLayers: z.record(z.string(), z.string()).optional(),
      autoloads: z.record(z.string(), z.string()).optional(),
      inputActions: z.record(z.string(), z.array(z.string())).optional(),
      registerAssets: z.array(z.record(z.string(), z.unknown())).optional(),
      registerScenes: z.array(z.string()).optional(),
      registerScripts: z.array(z.string()).optional(),
      writeFiles: z.array(z.record(z.string(), z.unknown())).optional(),
      deleteFiles: z.array(z.string()).optional(),
    }),
  },
  {
    name: "godot_import_asset",
    description:
      "Import verified single/multi assets or handoff.v1 bundles with SHA-256 lineage & dedup.",
    inputSchema: z.object({
      projectId: z.string().min(1),
      projectDir: z.string().optional(),
      workspaceId: z.string().optional(),
      glbPath: z.string().optional(),
      filePath: z.string().optional(),
      filePaths: z.array(z.string()).optional(),
      handoffBundlePath: z.string().optional(),
      sceneName: z.string().optional(),
      targetSubDir: z.string().optional(),
      generateWrapperScene: z.boolean().optional(),
      requirePassedChecks: z.boolean().optional(),
    }),
  },
  {
    name: "godot_verify",
    description:
      "Verify Godot workspaces, capture visuals, submit reviews, approve slices, or inspect jobs.",
    inputSchema: z.object({
      projectId: z.string().min(1),
      projectDir: z.string().optional(),
      workspaceId: z.string().optional(),
      check: z
        .enum([
          "workspace_lint",
          "headless_check",
          "visual_capture",
          "capture_sheet",
          "batch_check",
          "export_readiness",
          "visual_review",
          "submit_review",
          "approve_slice",
          "list_jobs",
          "job_status",
          "cancel_job",
        ])
        .default("workspace_lint"),
      testScript: z.string().optional(),
      testScripts: z.array(z.string()).optional(),
      scenes: z.array(z.string()).optional(),
      retryFailedOnly: z.boolean().optional(),
      quitAfter: z.number().int().positive().optional(),
      useCache: z.boolean().optional(),
      scene: z.string().optional(),
      states: z.array(z.record(z.string(), z.unknown())).optional(),
      preset: z.string().optional(),
      jobId: z.string().optional(),
      verdict: z
        .enum(["approved", "rejected", ...PlatformVisualReviewVerdictSchema.options])
        .optional(),
      review: GameReviewSubmissionSchema.optional(),
      summary: GAME_REVIEW_FIELDS.summary,
      gameScorecard: GAME_REVIEW_FIELDS.gameScorecard,
      issues: GAME_REVIEW_FIELDS.issues,
      reviewerExecutor: GAME_REVIEW_FIELDS.reviewerExecutor,
      round: GAME_REVIEW_FIELDS.round,
      selfReviewReason: GAME_REVIEW_FIELDS.selfReviewReason,
      bypassReason: GAME_REVIEW_FIELDS.bypassReason,
      bypassRoleReason: GAME_REVIEW_FIELDS.bypassRoleReason,
      fallbackReason: GAME_REVIEW_FIELDS.fallbackReason,
      failedRunId: GAME_REVIEW_FIELDS.failedRunId,
      expectedContentHash: z.string().optional(),
      notes: z.string().optional(),
      approvedBy: z.string().optional(),
      headlessPassed: z.boolean().optional(),
      allowVisualUnverified: z.boolean().optional(),
      visualReviewId: z.string().optional(),
      visualReviewVerdict: z.enum(["approve", "revise", "needs_brain_visual_review"]).optional(),
      evidence: z.record(z.string(), z.unknown()).optional(),
      brief: z.string().optional(),
      graphicalSessionAvailable: z.boolean().optional(),
      headlessOnly: z.boolean().optional(),
      styleFidelityChecks: z.array(z.string()).optional(),
      qcPassed: z.boolean().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      dryRun: z.boolean().optional(),
      returnImage: z.boolean().optional(),
    }),
  },
  {
    name: "godot_export",
    description:
      "Upsert export presets, export release/debug builds, build/show SHA-256 report, or cleanup.",
    inputSchema: z.object({
      projectId: z.string().min(1),
      projectDir: z.string().optional(),
      workspaceId: z.string().optional(),
      action: z
        .enum([
          "export_preset_upsert",
          "export_release",
          "export_debug",
          "build_report",
          "show_report",
          "cleanup",
        ])
        .default("show_report"),
      preset: z.string().optional(),
      platform: z.string().optional(),
      exportPath: z.string().optional(),
      runnable: z.boolean().optional(),
      options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      filename: z.string().optional(),
      outputDir: z.string().optional(),
      requireVisualVerified: z.boolean().optional(),
      allowUnverifiedSlice: z.boolean().optional(),
      tempCaptures: z.boolean().optional(),
      godotCache: z.boolean().optional(),
      failedExports: z.boolean().optional(),
      supersededExports: z.boolean().optional(),
      orphanExports: z.boolean().optional(),
      unusedAssets: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    }),
  },
  {
    name: "handoff_bundle",
    description: "Import or export SHA-256 verified agentforge.handoff.v1 asset bundles.",
    inputSchema: z.object({
      action: z.enum(["import", "export"]).default("import"),
      bundlePath: z.string().optional(),
      sourcePath: z.string().optional(),
      kind: z.string().optional(),
      bundleId: z.string().optional(),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      title: z.string().optional(),
      outputDir: z.string().optional(),
    }),
  },
] satisfies Omit<DomainToolSpec, "handler">[];

export function createGameToolSpecs(ctx: ReturnType<typeof createGameHandlers>): DomainToolSpec[] {
  return GAME_TOOL_DEFINITIONS.map((definition) => ({
    ...definition,
    handler: ctx.handlers[definition.name]!,
  }));
}

export function createGameMcpServer(options: GameServerOptions) {
  const ctx = createGameHandlers(options);
  const server = new McpServer(
    { name: "agentforge-game", version: "0.2.0" },
    {
      instructions:
        "Standalone Godot 4.x Game MCP (10 tools): lifecycle from ideation/prompt manifest, non-destructive scaffold, multi-asset import, sandbox-checked authoring, dual-track verify/slice gate, export presets, delivery report, and safe cleanup.",
    },
  );

  const toolSpecs = createGameToolSpecs(ctx);
  bindDomainToolsToMcpServer(server, toolSpecs);

  server.registerResource(
    "game-resource-cards",
    "videocreator://resource-cards",
    { mimeType: "application/json" },
    (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            { schemaVersion: 1, domain: "game", cards: ctx.loadGameResourceCards() },
            null,
            2,
          ),
        },
      ],
    }),
  );
  server.registerResource(
    "game-skills",
    "videocreator://skills",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify((await ctx.handlers.game_skills!({ action: "list" })).data, null, 2),
        },
      ],
    }),
  );
  server.registerResource(
    "game-capabilities",
    "videocreator://game-capabilities",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify((await ctx.handlers.game_env!({ action: "info" })).data, null, 2),
        },
      ],
    }),
  );

  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      ctx.close();
    }
  };

  return { server, ctx, toolSpecs };
}
