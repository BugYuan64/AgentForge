import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  CreativeProposalBundleSchema,
  DirectorModeSchema,
  evaluateProposalBundleRichness,
  MetaPromptBriefSchema,
  type RoleContextFileValue,
} from "../../../../../platform/contracts/index.js";
import { platformShortId, sha256Buffer } from "../../../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../../../platform/core/paths.js";
import { resolveDomainOutputRoot } from "../../../../../platform/core/projectRoots.js";
import { PlatformStore } from "../../../../../platform/core/store.js";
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
import { buildGameCatalogInventory } from "../../gamePresets.js";
import { analyzeGameProjectDirection } from "../../shared/gameAdvisories.js";
import {
  compileGameDesignManifest,
  inheritProposalIntoGameSpec,
  recordGameRoleProvenance,
  resolveReadyGameRoleExecutors,
} from "../../shared/gameService.js";
import {
  adaptRefinedGameSpecToPromptInput,
  normalizeGamePromptSpecFields,
  persistCompiledGameSpec,
  persistRefinedGameSpec,
} from "../../shared/promptBridge.js";
import type {
  AsyncGameRoleJobHooks,
  GameHandlerContext,
  GameHandlerFn,
  GameToolOutcome,
} from "./context.js";

const jsonObjectSchema = z.record(z.string(), z.unknown());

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

  const gameIdeation = async (
    args: Record<string, unknown>,
    hooks?: AsyncGameRoleJobHooks,
  ): Promise<GameToolOutcome> => {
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
      const directorMode = DirectorModeSchema.parse(args.directorMode ?? "ideation");
      const gameDir =
        typeof args.projectDir === "string" && args.projectDir.trim()
          ? resolveGodotProjectRoot("game_ideation", targetProjectId, "main", args)
          : projectRoots.get(targetProjectId);
      if (args.async === true && args.dryRun !== true) {
        return enqueueAsyncGameRoleJob(
          "game_designer",
          targetProjectId,
          typeof args.executorId === "string" ? args.executorId : undefined,
          async (jobHooks) => (await gameIdeation({ ...args, async: false }, jobHooks)).data,
          gameDir,
        );
      }
      function withProposalStore<T>(useStore: (proposalStore: PlatformStore) => T): T {
        if (!hooks) return useStore(store);
        // The async job can outlive the one-shot CLI's handler store.
        const jobStore = new PlatformStore(dataRoot);
        try {
          return useStore(jobStore);
        } finally {
          jobStore.close();
        }
      }
      hooks?.signal.throwIfAborted();
      const bundleId = typeof args.bundleId === "string" ? args.bundleId : undefined;
      const contextFiles: Record<string, RoleContextFileValue> = {
        ...z.record(z.string(), z.string()).optional().parse(args.contextFiles),
      };
      const selectedBundle =
        directorMode === "refine"
          ? withProposalStore((proposalStore) => {
              const selected = bundleId
                ? proposalStore.getProposalBundle(bundleId)
                : proposalStore
                    .listProposalBundles({ projectId: targetProjectId, domain: "game" })
                    .find((record) => record.selectedProposalId);
              return selected?.domain === "game" &&
                selected.projectId === targetProjectId &&
                selected.selectedProposalId
                ? selected
                : undefined;
            })
          : undefined;
      if (selectedBundle) {
        contextFiles["selected-proposal.json"] = {
          kind: "inline",
          content: JSON.stringify(selectedBundle),
        };
      }
      if (gameDir && fs.existsSync(gameDir)) {
        const catalogPath = resolveContainedPlatformPath(gameDir, "prompts/catalog-inventory.json");
        if (fs.statSync(catalogPath, { throwIfNoEntry: false })?.isFile()) {
          contextFiles["catalog-inventory.json"] = { kind: "copy", sourcePath: catalogPath };
        }
      }
      if (!contextFiles["catalog-inventory.json"]) {
        contextFiles["catalog-inventory.json"] = {
          kind: "inline",
          content: `${JSON.stringify(buildGameCatalogInventory(repoRoot), null, 2)}\n`,
        };
      }
      const resolvedAnswers = z
        .record(z.string(), z.string())
        .optional()
        .parse(args.resolvedAnswers);
      let directorResult: Awaited<ReturnType<typeof defaultDirectorRolePort.dispatch>>;
      try {
        directorResult = await defaultDirectorRolePort.dispatch({
          repoRoot,
          dataRoot,
          configPath: explicitCustomConfigPath,
          projectId: targetProjectId,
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
          contextFiles,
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
          autoMatchStyles: args.autoMatchStyles !== false,
          skillSearchRoots: [
            "host/skills",
            "domains/game/skills/domain",
            "domains/game/skills/styles",
          ],
          dryRun: args.dryRun === true,
          resumeFromWorkDir:
            typeof args.resumeFromWorkDir === "string" ? args.resumeFromWorkDir : undefined,
          resolvedAnswers,
          signal: hooks?.signal,
          onSpawn: hooks?.updatePid,
          onActivity: hooks?.touchActivity,
        });
      } catch (err) {
        const failedRunId = platformShortId("director-fail");
        if (gameDir && args.dryRun !== true && !hooks?.signal.aborted) {
          recordGameRoleProvenance(
            gameDir,
            defaultBrainGatePort.evaluateRoleDispatchGate({
              projectId: targetProjectId,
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
      hooks?.signal.throwIfAborted();
      const completed = args.dryRun !== true && directorResult.status !== "needs_input";
      const directorRunId = completed ? path.basename(directorResult.isolatedWorkDir) : undefined;
      const roleProvenance = completed
        ? defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId: targetProjectId,
            role: "director",
            roleInstance: "game_designer",
            action: "game_ideation(dispatch_director)",
            roleEnabled: true,
            readyExecutorIds: [],
            usedPlatformRole: true,
            outcome: "succeeded",
            executorId: directorResult.selectedExecutorId,
            model: directorResult.effectiveModel,
            runId: directorRunId,
          }).provenance
        : undefined;
      const proposals = directorResult.proposals;
      const savedBundle =
        completed && directorMode === "ideation" && proposals
          ? withProposalStore((proposalStore) =>
              proposalStore.saveProposalBundle({
                id: bundleId,
                projectId: targetProjectId,
                title: typeof args.title === "string" ? args.title : undefined,
                bundle: proposals,
                directorRunId,
                roleProvenance,
              }),
            )
          : undefined;
      const refinedSpec = directorResult.rawRefinedPayload ?? directorResult.refinedSpec;
      const persisted =
        completed && directorMode === "refine" && gameDir && fs.existsSync(gameDir) && refinedSpec
          ? persistRefinedGameSpec(gameDir, refinedSpec, {
              projectId: targetProjectId,
              directorRunId,
              bundleId: selectedBundle?.id,
              selectedProposalId: selectedBundle?.selectedProposalId,
            })
          : undefined;
      if (gameDir && roleProvenance) {
        recordGameRoleProvenance(gameDir, roleProvenance);
      }
      const optionIds = proposals?.proposals.map((proposal) => proposal.id);
      const gate =
        directorMode === "ideation"
          ? defaultBrainGatePort.evaluateProposalGate({
              bundleId: savedBundle?.id,
              selectedOptionId: savedBundle?.selectedProposalId,
              availableOptionIds: optionIds,
            })
          : undefined;
      return {
        data: {
          ...directorResult,
          ...(savedBundle ? { bundleId: savedBundle.id, savedBundle } : {}),
          ...(persisted
            ? {
                refinedSpecPath: persisted.refinedSpecPath,
                refinedSpecRevisionPath: persisted.revisionPath,
                refinedSpecHash: persisted.refinedSpecHash,
              }
            : {}),
          ...(gate
            ? {
                proposalGate: {
                  status: gate.status,
                  requiresUserConfirmation: gate.status === "awaiting_user_selection",
                  ...(savedBundle
                    ? {
                        bundleId: savedBundle.id,
                        selectedProposalId: savedBundle.selectedProposalId,
                      }
                    : {}),
                  ...(optionIds ? { optionIds } : {}),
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
    const refinedSpecPath =
      typeof args.refinedSpecPath === "string" && args.refinedSpecPath.trim()
        ? path.resolve(args.refinedSpecPath)
        : undefined;
    const refinement = refinedSpecPath
      ? jsonObjectSchema.parse(
          JSON.parse(fs.readFileSync(refinedSpecPath, "utf8").replace(/^\uFEFF/, "")),
        )
      : {};
    const explicitSpec = args.spec === undefined ? {} : normalizeGamePromptSpecFields(args.spec);
    const refinedFields = normalizeGamePromptSpecFields(
      refinement.spec === undefined ? refinement : refinement.spec,
    );
    const refinedMetadata = jsonObjectSchema.safeParse(refinement._meta).data;
    let { spec, bible: effectiveBible } = adaptRefinedGameSpecToPromptInput({
      ...refinement,
      spec: { ...refinedFields, ...explicitSpec, domain: "game" },
      bible: args.bible === undefined ? refinement.bible : args.bible,
    });
    const proposalBundleId =
      typeof args.proposalBundleId === "string"
        ? args.proposalBundleId
        : typeof refinedMetadata?.bundleId === "string"
          ? refinedMetadata.bundleId
          : undefined;
    let proposalOptionId =
      typeof args.proposalOptionId === "string"
        ? args.proposalOptionId
        : proposalBundleId === refinedMetadata?.bundleId &&
            typeof refinedMetadata?.selectedProposalId === "string"
          ? refinedMetadata.selectedProposalId
          : undefined;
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
        spec = { ...spec, ...merged.spec };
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

    const persistCompilation = (
      compiled: ReturnType<typeof compilePromptSpec>,
      specId?: string,
    ) => {
      const projectId = String(args.projectId ?? "game-default");
      const identity = { projectId, specId, proposalBundleId, proposalOptionId };
      const manifest = compileGameDesignManifest({
        ...identity,
        spec,
        bible: effectiveBible,
        compiled,
      });
      return persistCompiledGameSpec(
        resolveOutRoot(),
        {
          ...identity,
          compiledAt: compiled.createdAt,
          domain: "game",
          bible: effectiveBible,
          spec,
          positivePrompt: compiled.positivePrompt,
          negativePrompt: compiled.negativePrompt,
          executionTokens: compiled.executionTokens,
          digest: sha256Buffer(compiled.positivePrompt),
        },
        manifest,
      );
    };

    if (action === "evaluate" || action === "gate") {
      const audit = evaluateMetaPromptEnrichment(spec, effectiveBible);
      return {
        data:
          action === "gate"
            ? { gatePassed: audit.passed, overallScore: audit.overallScore, audit }
            : { ...audit, advisories: analyzeGameProjectDirection({ spec }) },
      };
    }
    if (action === "compile") {
      const compiled = compilePromptSpec(spec, { bible: effectiveBible });
      const persisted = persistCompilation(compiled);
      return {
        data: {
          ...compiled,
          ...persisted,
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
      const persisted = persistCompilation(compiled, saved.id);
      return {
        data: {
          record: saved,
          audit,
          advisories: analyzeGameProjectDirection({ spec }),
          ...persisted,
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
