import path from "node:path";
import {
  CreativeProposalBundleSchema,
  DirectorModeSchema,
  evaluateProposalBundleRichness,
  GamePromptSpecSchema,
  MetaPromptBriefSchema,
  ProjectBibleSchema,
} from "../../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../../../platform/core/paths.js";
import { resolveDomainOutputRoot } from "../../../../../platform/core/projectRoots.js";
import { compilePromptSpec } from "../../../../../platform/prompt/compiler.js";
import {
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
} from "../../../../../platform/prompt/methodology.js";
import {
  buildRoleExecutionRoster,
  defaultBrainGatePort,
  defaultDirectorRolePort,
} from "../../../../../platform/roles/index.js";
import {
  inheritProposalIntoGameSpec,
  persistGameManifestFiles,
  recordGameRoleProvenance,
  resolveReadyGameRoleExecutors,
} from "../../shared/gameService.js";
import type { GameHandlerContext, GameHandlerFn } from "./context.js";

export function createIdeationAndPromptHandlers(
  ctx: GameHandlerContext,
): Record<string, GameHandlerFn> {
  const {
    repoRoot,
    dataRoot,
    explicitCustomConfigPath,
    store,
    projectRoots,
    makeGameFailedRunVerifier,
    enqueueAsyncGameRoleJob,
    resolveGodotProjectRoot,
  } = ctx;

  const gameIdeation: GameHandlerFn = async (args) => {
    const action = String(args.action ?? "list");
    if (action === "save") {
      const projectId = String(args.projectId ?? "game-default");
      const bundle = CreativeProposalBundleSchema.parse({
        ...(args.bundle as Record<string, unknown>),
        domain: "game",
      });
      const saved = store.saveProposalBundle({
        id: typeof args.bundleId === "string" ? args.bundleId : undefined,
        projectId,
        title: typeof args.title === "string" ? args.title : undefined,
        bundle,
      });
      const gameDir = projectRoots.get(projectId);
      const dirState = resolveReadyGameRoleExecutors(
        repoRoot,
        "director",
        explicitCustomConfigPath,
      );
      const directorRunId =
        typeof args.directorRunId === "string" && args.directorRunId.trim()
          ? args.directorRunId.trim()
          : undefined;
      const saveGateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
        projectId,
        role: "director",
        roleInstance: "game_designer",
        action: "game_ideation(save)",
        roleEnabled: dirState.enabled,
        readyExecutorIds: dirState.readyExecutorIds,
        usedPlatformRole: Boolean(directorRunId),
        runId: directorRunId,
        bypassReason:
          typeof args.bypassRoleReason === "string"
            ? args.bypassRoleReason
            : typeof args.bypassReason === "string"
              ? args.bypassReason
              : undefined,
        failedRunId: typeof args.failedRunId === "string" ? args.failedRunId : undefined,
        verifyFailedRunId: makeGameFailedRunVerifier(projectId, gameDir),
      });
      if (gameDir) recordGameRoleProvenance(gameDir, saveGateRes.provenance);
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
          roleProvenance: saveGateRes.provenance,
          ...(saveGateRes.advisory ? { roleDispatchAdvisory: saveGateRes.advisory } : {}),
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
      const targetProjectId = String(args.projectId ?? "game-default");
      if (args.async === true && args.dryRun !== true) {
        return enqueueAsyncGameRoleJob(
          "game_designer",
          targetProjectId,
          typeof args.executorId === "string" ? args.executorId : undefined,
          async () => (await gameIdeation({ ...args, async: false })).data,
        );
      }
      const directorMode = DirectorModeSchema.parse(args.directorMode ?? "ideation");
      const gameDir =
        typeof args.projectDir === "string" && args.projectDir.trim()
          ? resolveGodotProjectRoot(
              "game_ideation",
              String(args.projectId ?? "game-default"),
              "main",
              args,
            )
          : projectRoots.get(String(args.projectId ?? "game-default"));
      let directorResult: Awaited<ReturnType<typeof defaultDirectorRolePort.dispatch>>;
      try {
        directorResult = await defaultDirectorRolePort.dispatch({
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
      } catch (err) {
        const failedRunId = platformShortId("director-fail");
        if (gameDir && args.dryRun !== true) {
          recordGameRoleProvenance(
            gameDir,
            defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId: String(args.projectId ?? "game-default"),
              role: "director",
              roleInstance: "game_designer",
              action: "game_ideation(dispatch_director)",
              roleEnabled: true,
              readyExecutorIds: [],
              usedPlatformRole: true,
              outcome: "failed",
              runId: failedRunId,
            }).provenance,
          );
        }
        if (err && typeof err === "object") {
          (err as { failedRunId?: string }).failedRunId = failedRunId;
        }
        throw err;
      }
      if (gameDir && args.dryRun !== true) {
        const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId: String(args.projectId ?? "game-default"),
          role: "director",
          roleInstance: "game_designer",
          action: "game_ideation(dispatch_director)",
          roleEnabled: true,
          readyExecutorIds: [],
          usedPlatformRole: true,
          outcome: "succeeded",
          executorId: directorResult.selectedExecutorId,
          model: directorResult.effectiveModel,
          runId: path.basename(directorResult.isolatedWorkDir),
        });
        recordGameRoleProvenance(gameDir, gateRes.provenance);
      }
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
  };

  const gamePrompt: GameHandlerFn = async (args) => {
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
  };

  return {
    game_ideation: gameIdeation,
    game_prompt: gamePrompt,
  };
}
