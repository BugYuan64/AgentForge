import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  CreativeProposalBundleSchema,
  DirectorModeSchema,
  MetaPromptBriefSchema,
  ModelingPromptSpecSchema,
  ProjectBibleSchema,
  type RoleContextFileValue,
} from "../../../../../platform/contracts/index.js";
import { platformShortId, sha256CanonicalJson } from "../../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../../platform/core/paths.js";
import { PlatformStore } from "../../../../../platform/core/store.js";
import { compilePromptSpec } from "../../../../../platform/prompt/compiler.js";
import {
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
} from "../../../../../platform/prompt/methodology.js";
import {
  buildRoleExecutionRoster,
  createFailedRunVerifier,
  defaultBrainGatePort,
  defaultDirectorRolePort,
} from "../../../../../platform/roles/index.js";
import {
  ensureModelingIdeationRulesRegistered,
  evaluateModelingAdvisories,
} from "../../shared/modelingAdvisories.js";
import {
  buildDirectorCatalogContextFile,
  loadModelingRoleProvenance,
  persistRefinedModelingSpec,
  recordModelingRoleProvenance,
  resolveReadyModelingRoleExecutors,
  updateModelingProjectState,
} from "../../shared/modelingService.js";
import { adaptRefinedModelingSpecToPromptInput } from "../../shared/promptBridge.js";
import { type ModelingHandlerContext, type ModelingToolHandler, stringOption } from "./context.js";

export function createIdeationAndPromptHandlers(
  ctx: ModelingHandlerContext,
): Record<string, ModelingToolHandler> {
  const {
    repoRoot,
    dataRoot,
    explicitCustomConfigPath,
    workerConfigPath,
    store,
    asyncJobManager,
    runRoleAction,
    resolveEffectiveProjectId,
    resolveOptionalProjectDir,
    resolveModelingOutputDir,
  } = ctx;

  return {
    modeling_ideation: async (args) => {
      const action = String(args.action ?? "list");
      if (action === "save") {
        const bundle = CreativeProposalBundleSchema.parse({
          ...(args.bundle as Record<string, unknown>),
          domain: "modeling",
        });
        const directorState = resolveReadyModelingRoleExecutors(
          repoRoot,
          "director",
          workerConfigPath,
        );
        const rawBundle =
          args.bundle && typeof args.bundle === "object" && !Array.isArray(args.bundle)
            ? (args.bundle as Record<string, unknown>)
            : {};
        const directorRunId =
          typeof args.directorRunId === "string" && args.directorRunId.trim()
            ? args.directorRunId.trim()
            : typeof rawBundle.directorRunId === "string" && rawBundle.directorRunId.trim()
              ? rawBundle.directorRunId.trim()
              : undefined;
        const failedRunId =
          typeof args.failedRunId === "string" && args.failedRunId.trim()
            ? args.failedRunId.trim()
            : typeof rawBundle.failedRunId === "string" && rawBundle.failedRunId.trim()
              ? rawBundle.failedRunId.trim()
              : undefined;
        const bypassReason =
          typeof args.bypassRoleReason === "string" && args.bypassRoleReason.trim()
            ? args.bypassRoleReason.trim()
            : typeof rawBundle.bypassRoleReason === "string" && rawBundle.bypassRoleReason.trim()
              ? rawBundle.bypassRoleReason.trim()
              : undefined;
        const optProjectDir = resolveOptionalProjectDir(args);
        const effectiveProjectId = resolveEffectiveProjectId(args, optProjectDir);
        const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId: effectiveProjectId,
          role: "director",
          roleInstance: "modeling_lead",
          action: "modeling_ideation(save)",
          roleEnabled: directorState.enabled,
          readyExecutorIds: directorState.readyExecutorIds,
          usedPlatformRole: Boolean(directorRunId),
          runId: directorRunId,
          failedRunId,
          bypassReason,
          verifyFailedRunId: createFailedRunVerifier({
            domain: "modeling",
            projectId: effectiveProjectId,
            jobManager: asyncJobManager,
            loadProvenance: () => (optProjectDir ? loadModelingRoleProvenance(optProjectDir) : []),
          }),
        });
        const record = store.saveProposalBundle({
          id: typeof args.bundleId === "string" ? args.bundleId : undefined,
          projectId: effectiveProjectId,
          title: typeof args.title === "string" ? args.title : undefined,
          bundle,
          directorRunId,
          roleProvenance: gateRes.provenance,
        });
        if (optProjectDir) {
          recordModelingRoleProvenance(optProjectDir, gateRes.provenance);
        }
        const roleExecutionRoster = buildRoleExecutionRoster({
          repoRoot,
          configPath: explicitCustomConfigPath,
        });
        const gate = defaultBrainGatePort.evaluateProposalGate({
          bundleId: record.id,
          availableOptionIds: bundle.proposals.map((p) => p.id),
        });
        return {
          data: {
            ...record,
            roleProvenance: gateRes.provenance,
            ...(gateRes.advisory ? { roleDispatchAdvisory: gateRes.advisory } : {}),
            roleExecutionRoster,
            proposalGate: {
              status: gate.status,
              requiresUserConfirmation: gate.status === "awaiting_user_selection",
              bundleId: record.id,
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
              domain: "modeling",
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
        const optProjectDir = resolveOptionalProjectDir(args);
        if (optProjectDir) {
          updateModelingProjectState(optProjectDir, {
            projectId: selected.projectId,
            selectedProposalBundleId: selected.id,
            selectedProposalId: selected.selectedProposalId,
          });
        }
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
        return runRoleAction(args, "director", async (signal, jobId, hooks) => {
          signal?.throwIfAborted();
          ensureModelingIdeationRulesRegistered();
          const directorMode = DirectorModeSchema.parse(args.directorMode ?? "ideation");
          const optDirProjectDir = resolveOptionalProjectDir(args);
          const projectId = resolveEffectiveProjectId(args, optDirProjectDir);
          const contextFiles: Record<string, RoleContextFileValue> = {
            "catalog-inventory.json": buildDirectorCatalogContextFile(repoRoot, {
              query: stringOption(args.catalogQuery),
            }),
          };
          if (directorMode === "refine") {
            let bundleId = stringOption(args.bundleId);
            if (!bundleId && optDirProjectDir) {
              const statePath = resolveContainedPlatformPath(
                optDirProjectDir,
                "modeling/state.json",
              );
              if (fs.statSync(statePath, { throwIfNoEntry: false })?.isFile()) {
                const state = JSON.parse(fs.readFileSync(statePath, "utf8").replace(/^\uFEFF/, ""));
                bundleId = stringOption(state?.selectedProposalBundleId);
              }
            }
            if (bundleId) {
              const proposalStore = signal ? new PlatformStore(dataRoot) : store;
              try {
                const selected = proposalStore.getProposalBundle(bundleId);
                if (selected) {
                  contextFiles["selected-proposal.json"] = {
                    kind: "inline",
                    content: JSON.stringify(selected),
                  };
                }
              } finally {
                if (signal) proposalStore.close();
              }
            }
          }
          try {
            const directorResult = await defaultDirectorRolePort.dispatch({
              repoRoot,
              dataRoot,
              configPath: workerConfigPath,
              projectId,
              domain: "modeling",
              mode: directorMode,
              contextFiles,
              brief: String(args.brief ?? args.notes ?? ""),
              entryMode:
                args.entryMode === "ideation_then_refine" || args.entryMode === "direct_refine"
                  ? args.entryMode
                  : undefined,
              userStyleNotes:
                typeof args.userStyleNotes === "string" ? args.userStyleNotes : undefined,
              attachments: Array.isArray(args.attachments)
                ? args.attachments.filter((p): p is string => typeof p === "string")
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
              autoMatchStyles:
                typeof args.autoMatchStyles === "boolean" ? args.autoMatchStyles : undefined,
              skillSearchRoots: [
                "host/skills",
                "domains/modeling/skills/domain",
                "domains/modeling/skills/styles",
              ],
              dryRun: args.dryRun === true,
              signal,
              onSpawn: hooks?.updatePid,
              onActivity: hooks?.touchActivity,
            });
            signal?.throwIfAborted();
            const directorRunId =
              directorResult.mode === "executed"
                ? path.basename(directorResult.isolatedWorkDir)
                : undefined;
            const roleProvenance =
              directorResult.mode === "executed"
                ? defaultBrainGatePort.evaluateRoleDispatchGate({
                    role: "director",
                    roleInstance: directorResult.roleInstance ?? "modeling_lead",
                    action: `modeling_ideation(dispatch_director:${directorMode})`,
                    roleEnabled: true,
                    readyExecutorIds: directorResult.selectedExecutorId
                      ? [directorResult.selectedExecutorId]
                      : [],
                    usedPlatformRole: true,
                    executorId: directorResult.selectedExecutorId,
                    model: directorResult.effectiveModel,
                    runId: directorRunId,
                  }).provenance
                : undefined;
            if (roleProvenance && optDirProjectDir) {
              recordModelingRoleProvenance(optDirProjectDir, roleProvenance);
            }
            const persisted =
              directorMode === "refine" && directorResult.mode === "executed" && optDirProjectDir
                ? persistRefinedModelingSpec(
                    optDirProjectDir,
                    directorResult.rawRefinedPayload ??
                      ((directorResult.refinedSpec ?? {}) as Record<string, unknown>),
                    {
                      projectId,
                      directorRunId,
                      bundleId: stringOption(args.bundleId),
                      selectedProposalId: stringOption(args.selectedProposalId),
                    },
                  )
                : undefined;
            let savedBundle: ReturnType<typeof store.saveProposalBundle> | undefined;
            if (
              directorMode === "ideation" &&
              directorResult.mode === "executed" &&
              directorResult.proposals
            ) {
              // A one-shot CLI closes its handler store after printing the job acknowledgement.
              const proposalStore = signal ? new PlatformStore(dataRoot) : store;
              try {
                savedBundle = proposalStore.saveProposalBundle({
                  id: typeof args.bundleId === "string" ? args.bundleId : undefined,
                  projectId,
                  title: typeof args.title === "string" ? args.title : undefined,
                  bundle: directorResult.proposals,
                  directorRunId,
                  roleProvenance,
                });
              } finally {
                if (signal) proposalStore.close();
              }
            }
            const gate =
              directorMode === "ideation"
                ? defaultBrainGatePort.evaluateProposalGate({
                    bundleId: savedBundle?.id,
                    availableOptionIds: directorResult.proposals?.proposals.map((p) => p.id),
                  })
                : undefined;
            return {
              ok: true,
              outputFilePath: directorResult.outputFilePath,
              logPath: directorResult.streamLogPaths?.at(-1),
              data: {
                ...directorResult,
                ...(persisted
                  ? {
                      refinedSpecPath: persisted.refinedSpecPath,
                      refinedSpecRevisionPath: persisted.revisionPath,
                      refinedSpecHash: persisted.refinedSpecHash,
                    }
                  : {}),
                ...(roleProvenance ? { roleProvenance } : {}),
                ...(savedBundle ? { bundleId: savedBundle.id, savedBundle } : {}),
                ...(gate
                  ? {
                      proposalGate: {
                        status: gate.status,
                        requiresUserConfirmation: gate.status === "awaiting_user_selection",
                        ...(savedBundle ? { bundleId: savedBundle.id } : {}),
                        ...(directorResult.proposals
                          ? { optionIds: directorResult.proposals.proposals.map((p) => p.id) }
                          : {}),
                        message: gate.message,
                      },
                    }
                  : {}),
              },
            };
          } catch (error) {
            if (optDirProjectDir && args.dryRun !== true) {
              try {
                const msg = error instanceof Error ? error.message : String(error);
                const executorId =
                  typeof args.executorId === "string" ? args.executorId : undefined;
                const gate = defaultBrainGatePort.evaluateRoleDispatchGate({
                  role: "director",
                  roleInstance: "modeling_lead",
                  action: `modeling_ideation(dispatch_director:${directorMode})`,
                  roleEnabled: true,
                  readyExecutorIds: executorId ? [executorId] : [],
                  usedPlatformRole: true,
                  outcome: /abort|cancel/i.test(msg)
                    ? "cancelled"
                    : /timed out/i.test(msg)
                      ? "timed_out"
                      : "failed",
                  executorId,
                  model: typeof args.model === "string" ? args.model : undefined,
                  runId: jobId ?? /director_[a-f0-9]+/.exec(msg)?.[0],
                });
                recordModelingRoleProvenance(optDirProjectDir, gate.provenance);
              } catch {
                // Keep the original dispatch error if recording provenance fails.
              }
            }
            throw error;
          }
        });
      }
      throw new Error(`Unknown modeling_ideation action '${action}'`);
    },

    modeling_prompt: async (args) => {
      const action = String(args.action ?? "evaluate");
      if (action === "expand_contract") {
        const brief = MetaPromptBriefSchema.parse({
          ...(args.brief as Record<string, unknown>),
          targetDomain: "modeling",
        });
        return { data: buildMetaPromptExpansionContract(brief) };
      }
      if (action === "list") {
        return {
          data: {
            specs: store.listPromptSpecs({
              projectId: typeof args.projectId === "string" ? args.projectId : undefined,
              domain: "modeling",
            }),
          },
        };
      }
      if (action === "get") {
        const found = store.getPromptSpec(String(args.specId ?? ""));
        if (!found) throw new Error(`Prompt spec '${String(args.specId)}' not found`);
        return { data: found };
      }
      const refinedPath = stringOption(args.refinedSpecPath)?.trim();
      const refinedSpecPath = refinedPath ? path.resolve(refinedPath) : undefined;
      if (refinedSpecPath && args.spec !== undefined) {
        throw new Error("Pass either 'refinedSpecPath' or 'spec', not both.");
      }
      const rawBytes = refinedSpecPath ? fs.readFileSync(refinedSpecPath) : undefined;
      const rawRefinedJson = rawBytes
        ? z
            .record(z.string(), z.unknown())
            .parse(JSON.parse(rawBytes.toString("utf8").replace(/^\uFEFF/, "")))
        : undefined;
      const refinedSpecHash = rawRefinedJson
        ? (() => {
            const withoutMeta = { ...rawRefinedJson };
            delete withoutMeta._meta;
            return sha256CanonicalJson(withoutMeta);
          })()
        : undefined;
      const adapted = rawRefinedJson
        ? adaptRefinedModelingSpecToPromptInput(rawRefinedJson)
        : undefined;
      const spec =
        adapted?.spec ??
        ModelingPromptSpecSchema.parse({
          ...(args.spec as Record<string, unknown>),
          domain: "modeling",
        });
      const effectiveBible = args.bible ? ProjectBibleSchema.parse(args.bible) : adapted?.bible;

      const persistCompiledSpec = (
        compiled: ReturnType<typeof compilePromptSpec>,
        projectId: string,
        projectDir: string | undefined,
        specId?: string,
      ) => {
        const safeProjId =
          projectId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") || "modeling-default";
        const outRoot = projectDir
          ? resolveModelingOutputDir("modeling_prompt", { ...args, projectId }, "prompts")
          : resolveContainedPlatformPath(path.join(dataRoot, "prompts"), safeProjId);
        const payload = {
          compiledAt: compiled.createdAt,
          domain: "modeling",
          projectId,
          specId,
          refinedSpecPath,
          refinedSpecHash,
          bible: effectiveBible,
          spec,
          positivePrompt: compiled.positivePrompt,
          negativePrompt: compiled.negativePrompt,
          executionTokens: compiled.executionTokens,
          structuredPayload: compiled.structuredPayload,
          referenceBindings: compiled.referenceBindings,
          lintIssues: compiled.lintIssues,
          adaptationsApplied: compiled.adaptationsApplied,
        };
        const compiledSpecHash = sha256CanonicalJson(payload);
        const persistedSpecPath = resolveContainedPlatformPath(outRoot, "compiled-spec.json");
        const compiledSpecRevisionPath = resolveContainedPlatformPath(
          outRoot,
          `revisions/compiled-spec-${compiledSpecHash.slice(0, 12)}.json`,
        );
        const content = `${JSON.stringify({ ...payload, compiledSpecHash }, null, 2)}\n`;
        const temporaryRevision = `${compiledSpecRevisionPath}.${platformShortId("tmp")}`;
        fs.mkdirSync(path.dirname(compiledSpecRevisionPath), { recursive: true });
        try {
          fs.writeFileSync(temporaryRevision, content, { flag: "wx" });
          // Publish the revision before updating the current pointer, without replacing an existing revision.
          try {
            fs.linkSync(temporaryRevision, compiledSpecRevisionPath);
          } catch (error) {
            if (
              (error as NodeJS.ErrnoException).code !== "EEXIST" ||
              JSON.parse(fs.readFileSync(compiledSpecRevisionPath, "utf8")).compiledSpecHash !==
                compiledSpecHash
            ) {
              throw error;
            }
          }
        } finally {
          fs.rmSync(temporaryRevision, { force: true });
        }
        atomicWritePlatformFile(outRoot, persistedSpecPath, content);
        return {
          persistedSpecPath,
          compiledSpecRevisionPath,
          compiledSpecHash,
          ...(adapted ? { refinedSpecHash, unmappedKeys: adapted.unmappedKeys } : {}),
        };
      };

      if (action === "evaluate") {
        const audit = evaluateMetaPromptEnrichment(spec, effectiveBible);
        return {
          data: {
            ...audit,
            modelingAdvisories: evaluateModelingAdvisories(spec),
          },
        };
      }
      if (action === "compile") {
        const optProjectDir = resolveOptionalProjectDir(args);
        const projectId = resolveEffectiveProjectId(args, optProjectDir);
        const compiled = compilePromptSpec(spec, { bible: effectiveBible });
        return {
          data: {
            ...compiled,
            ...persistCompiledSpec(compiled, projectId, optProjectDir),
            compiledSpecNote:
              "persistedSpecPath contains the full spec + compiledSpecHash envelope; do not overwrite persistedSpecPath with this tool response.",
          },
        };
      }
      if (action === "save") {
        const optProjectDir = resolveOptionalProjectDir(args);
        const projectId = resolveEffectiveProjectId(args, optProjectDir);
        const compiled = compilePromptSpec(spec, { bible: effectiveBible });
        const audit = evaluateMetaPromptEnrichment(spec, effectiveBible);
        const modelingAdvisories = evaluateModelingAdvisories(spec);
        const saved = store.savePromptSpec({
          id: typeof args.specId === "string" ? args.specId : platformShortId("spec"),
          projectId,
          title: String(args.title ?? "Modeling Spec"),
          bible: effectiveBible,
          spec,
          compiled,
        });
        return {
          data: {
            record: saved,
            audit,
            modelingAdvisories,
            ...persistCompiledSpec(compiled, projectId, optProjectDir, saved.id),
            compiledSpecNote:
              "persistedSpecPath contains the full spec + compiledSpecHash envelope; do not overwrite persistedSpecPath with this tool response.",
          },
        };
      }
      throw new Error(`Unknown modeling_prompt action '${action}'`);
    },
  };
}
