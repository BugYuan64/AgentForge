import path from "node:path";
import { z } from "zod";
import {
  CreativeProposalBundleSchema,
  EntityIdSchema,
  evaluateProposalBundleRichness,
  ImagePromptSpecSchema,
  MetaPromptBriefSchema,
  ProjectBibleSchema,
} from "../../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import { compilePromptSpec } from "../../../../../platform/prompt/compiler.js";
import {
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
} from "../../../../../platform/prompt/methodology.js";
import {
  defaultBrainGatePort,
  defaultDirectorRolePort,
} from "../../../../../platform/roles/index.js";
import {
  clampRoleJobWaitTimeout,
  summarizeAsyncRoleJob,
} from "../../../../../platform/roles/shared/asyncJobs.js";
import { recordImageRoleProvenance } from "../../imageWorkspace.js";
import { nonempty, roleDispatchArgs, schemas, unknownMap } from "../schemas.js";
import type { ImageHandler, ImageHandlerContext } from "./context.js";

export function createIdeationPromptProjectHandlers(
  ctx: ImageHandlerContext,
): Pick<
  Record<keyof typeof schemas, ImageHandler>,
  "image_ideation" | "image_prompt" | "image_project"
> {
  const image_ideation: ImageHandler = async (raw) => {
    const args = schemas.image_ideation.parse(raw);
    const projectId = args.projectId ?? "image-default";
    switch (args.action) {
      case "save": {
        const existing = args.bundleId && ctx.store.getProposalBundle(args.bundleId);
        if (existing && existing.domain !== "image")
          throw new Error("Proposal bundle belongs to another domain");
        const bundle = CreativeProposalBundleSchema.parse({ ...args.bundle, domain: "image" });
        const saved = ctx.store.saveProposalBundle({
          id: args.bundleId,
          projectId,
          title: args.title,
          bundle,
        });
        const mirroredPath = ctx.workspace.mirrorProposalBundle(projectId, saved.id, saved);
        const mirrorDir = ctx.workspace.hasProject(projectId)
          ? ctx.workspace.getProjectPaths(projectId).projectDir
          : undefined;
        const directorState = ctx.resolveReadyImageRoleExecutors("director");
        const directorRunId = args.directorRunId?.trim() || undefined;
        const saveRoleGate = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId,
          role: "director",
          roleInstance: "image_art_director",
          action: "image_ideation(save)",
          roleEnabled: directorState.enabled,
          readyExecutorIds: directorState.readyExecutorIds,
          usedPlatformRole: Boolean(directorRunId),
          runId: directorRunId,
          bypassReason: args.bypassReason?.trim() || args.bypassRoleReason?.trim(),
          failedRunId: args.failedRunId?.trim(),
          verifyFailedRunId: ctx.makeImageFailedRunVerifier(projectId, mirrorDir),
        });
        if (mirrorDir) recordImageRoleProvenance(mirrorDir, saveRoleGate.provenance);
        const gate = defaultBrainGatePort.evaluateProposalGate({
          bundleId: saved.id,
          availableOptionIds: bundle.proposals.map((p) => p.id),
        });
        return {
          data: {
            ...saved,
            ...(mirroredPath ? { mirroredPath } : {}),
            roleProvenance: saveRoleGate.provenance,
            ...(saveRoleGate.advisory ? { roleDispatchAdvisory: saveRoleGate.advisory } : {}),
            richnessAudit: evaluateProposalBundleRichness(bundle),
            roleExecutionRoster: ctx.roster(),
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
      case "get":
        return { data: ctx.imageProposal(EntityIdSchema.parse(args.bundleId)) };
      case "list":
        return {
          data: {
            bundles: ctx.store.listProposalBundles({ domain: "image", projectId: args.projectId }),
          },
        };
      case "select": {
        const bundle = ctx.imageProposal(EntityIdSchema.parse(args.bundleId));
        const chosen = nonempty.parse(args.selectedProposalId);
        const gate = defaultBrainGatePort.evaluateProposalGate({
          bundleId: bundle.id,
          selectedOptionId: chosen,
          availableOptionIds: bundle.bundle.proposals.map((p) => p.id),
        });
        const selected = ctx.store.selectProposalOption(bundle.id, chosen, {
          notes: args.notes,
        });
        const mirroredPath = ctx.workspace.mirrorProposalBundle(
          args.projectId ?? selected.projectId,
          selected.id,
          selected,
        );
        return {
          data: {
            ...selected,
            ...(mirroredPath ? { mirroredPath } : {}),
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
      case "dispatch_director": {
        if (args.async === true && !args.dryRun) {
          return ctx.enqueueAsyncImageRoleJob(
            "image_art_director",
            projectId,
            args.executorId,
            async () => (await image_ideation({ ...raw, async: false })).data,
          );
        }
        const runIdFallback = platformShortId("dir");
        let result: Awaited<ReturnType<typeof defaultDirectorRolePort.dispatch>>;
        try {
          result = await defaultDirectorRolePort.dispatch({
            ...roleDispatchArgs.parse(args),
            repoRoot: ctx.repoRoot,
            dataRoot: ctx.dataRoot,
            projectId,
            domain: "image",
            skillSearchRoots: ctx.skillSearchRoots,
            mode: args.directorMode ?? "ideation",
            brief: nonempty.parse(args.brief ?? args.notes),
            entryMode: args.entryMode,
            userStyleNotes: args.userStyleNotes,
            contextFiles: args.contextFiles,
            capabilitiesSnapshot: args.capabilitiesSnapshot,
            attachments: args.attachments,
          });
        } catch (err) {
          if (ctx.workspace.hasProject(projectId) && !args.dryRun) {
            recordImageRoleProvenance(
              ctx.workspace.getProjectPaths(projectId).projectDir,
              defaultBrainGatePort.evaluateRoleDispatchGate({
                projectId,
                role: "director",
                roleInstance: "image_art_director",
                action: "image_ideation(dispatch_director)",
                roleEnabled: true,
                readyExecutorIds: [],
                usedPlatformRole: true,
                outcome: "failed",
                runId: runIdFallback,
              }).provenance,
            );
          }
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
            failedRunId: runIdFallback,
          });
        }
        const proposal =
          result.proposals &&
          ctx.store.saveProposalBundle({ projectId, title: args.title, bundle: result.proposals });
        const mirroredPath = proposal
          ? ctx.workspace.mirrorProposalBundle(projectId, proposal.id, proposal)
          : undefined;
        const mirrorDir = ctx.workspace.hasProject(projectId)
          ? ctx.workspace.getProjectPaths(projectId).projectDir
          : undefined;
        if (mirrorDir && !args.dryRun) {
          const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId,
            role: "director",
            roleInstance: "image_art_director",
            action: "image_ideation(dispatch_director)",
            roleEnabled: true,
            readyExecutorIds: [],
            usedPlatformRole: true,
            outcome: "succeeded",
            executorId: result.selectedExecutorId,
            model: result.effectiveModel,
            runId: path.basename(result.isolatedWorkDir),
          });
          recordImageRoleProvenance(mirrorDir, gateRes.provenance);
        }
        const gate =
          (args.directorMode ?? "ideation") === "ideation"
            ? defaultBrainGatePort.evaluateProposalGate({
                bundleId: proposal?.id,
                availableOptionIds: result.proposals?.proposals.map((p) => p.id),
              })
            : undefined;
        return {
          data: {
            ...result,
            ...(proposal && { proposalBundleId: proposal.id }),
            ...(mirroredPath ? { mirroredPath } : {}),
            ...(gate && {
              proposalGate: {
                status: gate.status,
                requiresUserConfirmation: gate.status === "awaiting_user_selection",
                ...(proposal && { bundleId: proposal.id }),
                message: gate.message,
              },
            }),
          },
        };
      }
    }
  };

  return {
    image_ideation,
    image_prompt: async (raw) => {
      const args = schemas.image_prompt.parse(raw);
      switch (args.action) {
        case "expand_contract": {
          const brief = MetaPromptBriefSchema.parse({ ...args.brief, targetDomain: "image" });
          return { data: buildMetaPromptExpansionContract(brief) };
        }
        case "get": {
          const found = ctx.store.getPromptSpec(EntityIdSchema.parse(args.specId));
          if (found?.domain !== "image")
            throw new Error(`Image prompt spec not found: ${args.specId}`);
          return { data: found };
        }
        case "list":
          return {
            data: {
              specs: ctx.store.listPromptSpecs({ domain: "image", projectId: args.projectId }),
            },
          };
        default: {
          const spec = ImagePromptSpecSchema.parse({ ...args.spec, domain: "image" });
          const bible = args.bible && ProjectBibleSchema.parse(args.bible);
          if (args.action === "evaluate")
            return { data: evaluateMetaPromptEnrichment(spec, bible) };
          const compiled = compilePromptSpec(spec, { bible });
          if (args.action === "compile_spec") return { data: compiled };
          const existing = args.specId && ctx.store.getPromptSpec(args.specId);
          if (existing && existing.domain !== "image")
            throw new Error("Prompt spec belongs to another domain");
          const targetProjectId = args.projectId ?? "image-default";
          const record = ctx.store.savePromptSpec({
            id: args.specId ?? platformShortId("spec"),
            projectId: targetProjectId,
            title: args.title ?? "Image Spec",
            expectedRevision: args.expectedRevision,
            spec,
            bible,
            compiled,
          });
          const mirroredPath = ctx.workspace.mirrorPromptSpec(targetProjectId, record.id, {
            record,
            compiled,
          });
          return {
            data: {
              record,
              ...(mirroredPath ? { mirroredPath } : {}),
              audit: evaluateMetaPromptEnrichment(spec, bible),
            },
          };
        }
      }
    },
    image_project: async (raw) => {
      const args = schemas.image_project.parse(raw);
      switch (args.action) {
        case "create": {
          if (!args.projectDir)
            throw new Error("image_project create requires an absolute projectDir");
          let inheritedBible = args.visualBible;
          let resolvedOptionId = args.proposalOptionId;
          const proposalRecord = args.proposalBundleId
            ? ctx.imageProposal(args.proposalBundleId)
            : undefined;
          if (proposalRecord) {
            resolvedOptionId = resolvedOptionId ?? proposalRecord.selectedProposalId;
            if (!inheritedBible) {
              const option =
                proposalRecord.bundle.proposals.find((p) => p.id === resolvedOptionId) ??
                proposalRecord.bundle.proposals[0];
              if (option) {
                inheritedBible = {
                  sourceProposalBundleId: proposalRecord.id,
                  sourceProposalOptionId: option.id,
                  title: option.title,
                  styleDirection: option.styleDirection,
                  visualWorld: option.visualWorld,
                  lookAndCraft: option.lookAndCraft,
                  userIntentAnchor: proposalRecord.bundle.userIntentAnchor,
                  preservedUserConstraints: option.preservedUserConstraints,
                };
              }
            }
          }
          const promptRecord = args.promptSpecId
            ? ctx.store.getPromptSpec(args.promptSpecId)
            : undefined;
          if (args.promptSpecId && promptRecord?.domain !== "image") {
            throw new Error(`Image prompt spec not found: ${args.promptSpecId}`);
          }
          const created = ctx.workspace.createProject({
            projectId: args.projectId,
            projectDir: args.projectDir,
            title: args.title ?? args.name ?? "Image Project",
            width: args.width,
            height: args.height,
            creationMode: args.creationMode,
            proposalBundleId: proposalRecord?.id,
            proposalOptionId: resolvedOptionId,
            promptSpecId: promptRecord?.id,
            visualBible: inheritedBible,
          });
          if (proposalRecord) {
            ctx.workspace.mirrorProposalBundle(
              created.projectId,
              proposalRecord.id,
              proposalRecord,
            );
          }
          if (promptRecord) {
            ctx.workspace.mirrorPromptSpec(created.projectId, promptRecord.id, {
              record: promptRecord,
            });
          }
          return { data: ctx.workspace.loadProject(created.projectId) };
        }
        case "get":
          return { data: ctx.loadProject(args) };
        case "list":
          return { data: { projects: ctx.workspace.listProjects() } };
        case "status": {
          const project = ctx.loadProject(args);
          const jobs = ctx.jobLedger.listJobs(project.projectDir, project.projectId);
          const latestQc = project.qcReports?.at(-1);
          const latestReview = project.reviews.at(-1);
          return {
            data: {
              projectId: project.projectId,
              title: project.title,
              projectDir: project.projectDir,
              dimensions: {
                width: project.width,
                height: project.height,
                aspectRatio: project.aspectRatio,
              },
              proposalBundleId: project.proposalBundleId,
              proposalOptionId: project.proposalOptionId,
              promptSpecId: project.promptSpecId,
              hasVisualBible: Boolean(project.visualBible),
              assetCounts: {
                total: project.assets.length,
                approved: project.assets.filter((a) => a.approvalStatus === "approved").length,
                draft: project.assets.filter(
                  (a) => !a.approvalStatus || a.approvalStatus === "draft",
                ).length,
                rejected: project.assets.filter((a) => a.approvalStatus === "rejected").length,
                derived: project.assets.filter((a) => Boolean(a.derivedFromAssetId)).length,
              },
              jobCounts: {
                total: jobs.length,
                completed: jobs.filter((j) => j.status === "completed").length,
                delegatedPending: jobs.filter((j) => j.status === "delegated_pending").length,
                failed: jobs.filter((j) => j.status === "failed").length,
                cancelled: jobs.filter((j) => j.status === "cancelled").length,
              },
              latestQc,
              latestReview,
              series: project.series,
              imageDefaults: ctx.defaultsStore.read(project.projectId),
            },
          };
        }
        case "set_visual_bible": {
          const project = ctx.loadProject(args);
          const updated = ctx.workspace.setVisualBible(
            project.projectId,
            unknownMap.parse(args.visualBible),
            {
              proposalBundleId: args.proposalBundleId,
              proposalOptionId: args.proposalOptionId,
              promptSpecId: args.promptSpecId,
            },
          );
          return { data: updated };
        }
        case "series_upsert": {
          const project = ctx.loadProject(args);
          const updated = ctx.workspace.upsertSeriesPlan(project.projectId, {
            seriesId: args.seriesId,
            title: args.title,
            targetCount: z.number().int().min(1).max(64).parse(args.targetCount),
            aspectRatio: args.aspectRatio,
            overviewAssetId: args.overviewAssetId,
            overviewConfirmed: args.overviewConfirmed,
            canaryPages: args.canaryPages,
            pages: args.pages,
          });
          return { data: { projectId: updated.projectId, series: updated.series } };
        }
        case "series_bind_page": {
          const project = ctx.loadProject(args);
          const updated = ctx.workspace.bindSeriesPage(project.projectId, {
            pageIndex: z.number().int().positive().max(64).parse(args.pageIndex),
            assetId: args.assetId,
            role: args.role,
            exactCopy: args.exactCopy,
            status: args.pageStatus,
            notes: args.notes,
          });
          return { data: { projectId: updated.projectId, series: updated.series } };
        }
        case "job_list": {
          const project = ctx.loadProject(args);
          const jobs = ctx.jobLedger.listJobs(project.projectDir, project.projectId, {
            status: args.jobStatus,
            limit: args.limit,
          });
          return { data: { projectId: project.projectId, jobs } };
        }
        case "job_status": {
          const project = ctx.loadProject(args);
          const jobId = nonempty.parse(args.jobId);
          const job = ctx.jobLedger.getJob(project.projectDir, project.projectId, jobId);
          if (!job) throw new Error(`Unknown image job: ${jobId}`);
          return { data: job };
        }
        case "job_cancel": {
          const project = ctx.loadProject(args);
          const jobId = nonempty.parse(args.jobId);
          return {
            data: ctx.jobLedger.cancelJob(
              project.projectDir,
              project.projectId,
              jobId,
              args.reason,
            ),
          };
        }
        case "role_job_list": {
          return {
            data: {
              jobs: ctx.roleJobManager
                .listJobs({
                  domain: "image",
                  projectId: args.projectId,
                  batchId: args.batchId,
                  limit: args.limit,
                })
                .map(summarizeAsyncRoleJob),
            },
          };
        }
        case "role_job_status": {
          const jobId = nonempty.parse(args.jobId);
          const job = ctx.roleJobManager.getJob(jobId);
          if (job?.domain !== "image") throw new Error(`Unknown image role job: ${jobId}`);
          return { data: job };
        }
        case "role_job_wait": {
          const jobId = args.jobId;
          const batchId = args.batchId;
          const ids = jobId
            ? [jobId]
            : batchId
              ? ctx.roleJobManager.listJobs({ domain: "image", batchId }).map((j) => j.jobId)
              : [];
          if (ids.length === 0) throw new Error("role_job_wait requires jobId or batchId");
          const { effectiveTimeoutMs, timeoutClamped, maxTimeoutMs } = clampRoleJobWaitTimeout(
            args.timeoutMs,
            60_000,
          );
          const waitRes = await ctx.roleJobManager.waitForJobs(ids, effectiveTimeoutMs);
          return {
            data: {
              ...waitRes,
              effectiveTimeoutMs,
              ...(timeoutClamped ? { timeoutClamped: true, maxTimeoutMs } : {}),
              ...(!waitRes.completed ? { suggestedNextPollMs: 5_000 } : {}),
            },
          };
        }
        case "role_job_cancel": {
          const jobId = nonempty.parse(args.jobId);
          const existing = ctx.roleJobManager.getJob(jobId);
          if (existing?.domain !== "image") {
            throw new Error(`Unknown image role job: ${jobId}`);
          }
          return { data: ctx.roleJobManager.cancelJob(jobId) };
        }
        case "build_report": {
          const project = ctx.loadProject(args);
          return {
            data: ctx.workspace.buildProjectReport(project.projectId, {
              cleanupBuild: args.cleanupBuild,
            }),
          };
        }
        case "show_report": {
          const project = ctx.loadProject(args);
          return { data: ctx.workspace.readProjectReport(project.projectId) };
        }
        case "cleanup": {
          const project = ctx.loadProject(args);
          return {
            data: ctx.workspace.cleanupProjectArtifacts(project.projectId, {
              dryRun: args.dryRun,
              expertRuns: args.expertRuns,
              tempDirs: args.tempDirs,
              rejectedDrafts: args.rejectedDrafts,
            }),
          };
        }
        case "clear_cache": {
          const project = ctx.loadProject(args);
          return { data: ctx.workspace.clearProjectCache(project.projectId, args.dryRun) };
        }
      }
    },
  };
}
