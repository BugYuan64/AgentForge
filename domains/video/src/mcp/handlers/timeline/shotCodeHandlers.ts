import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  createFailedRunVerifier,
  defaultBrainGatePort,
} from "../../../../../../platform/roles/index.js";
import { CustomShotSchema } from "../../../shared/contracts/index.js";
import { getAllowedCustomShotImports } from "../../../shared/pluginRegistry.js";
import { applyShotPreset } from "../../../shared/productionPresets.js";
import {
  writeCustomShot,
  writeCustomShotsBatch,
  writeSharedShotModule,
} from "../../../video-code/customShotSandbox.js";
import {
  compactProjectEnvelope,
  getReadyRoleExecutors,
  type MediaHandlerContext,
  type MediaToolOutcome,
  summarizeProjectMutation,
} from "../context.js";

export function createShotCodeHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { repoRoot, workspace, readLegacyConfig } = ctx;
  return {
    shot_code: async (args) => {
      const action = String(args.action ?? "write_shot");
      const projectId = String(args.projectId ?? "");
      const resolveInlineOrFileCode = (src: Record<string, unknown>): string => {
        if (typeof src.codeFilePath === "string" && src.codeFilePath.trim()) {
          return fs.readFileSync(path.resolve(src.codeFilePath), "utf8");
        }
        if (typeof src.code === "string") return src.code;
        if (typeof src.tsxCode === "string") return src.tsxCode;
        return "";
      };
      const recordWriteProvenance = <T extends { ok: boolean }>(result: T) => {
        if (result.ok !== true) return result;
        const workerState = getReadyRoleExecutors(readLegacyConfig(), "workers");
        const gateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
          projectId,
          role: "worker",
          roleInstance: action === "write_shared" ? "video_world_architect" : "video_shot_coder",
          action: `shot_code(${action})`,
          roleEnabled: workerState.enabled,
          readyExecutorIds: workerState.readyExecutorIds,
          usedPlatformRole: false,
          bypassReason:
            typeof args.bypassRoleReason === "string" ? args.bypassRoleReason : undefined,
          failedRunId: typeof args.failedRunId === "string" ? args.failedRunId : undefined,
          verifyFailedRunId: createFailedRunVerifier({
            domain: "video",
            projectId,
            jobManager: ctx.jobManager,
            loadProvenance: () =>
              workspace.projectExists(projectId) ? workspace.listRoleProvenance(projectId) : [],
          }),
        });
        workspace.recordRoleProvenance?.(projectId, gateRes.provenance);
        return {
          ...result,
          roleProvenance: gateRes.provenance,
          ...(gateRes.advisory ? { roleDispatchAdvisory: gateRes.advisory } : {}),
        };
      };
      if (action === "write_shot" || action === "write") {
        const code = resolveInlineOrFileCode(args);
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        const result = await writeCustomShot(
          workspace,
          projectId,
          String(args.shotId ?? ""),
          code,
          {
            repoRoot,
            allowedImports,
          },
        );
        return { data: recordWriteProvenance(result) };
      }
      if (action === "write_shared") {
        const code = resolveInlineOrFileCode(args);
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        const result = await writeSharedShotModule(
          workspace,
          projectId,
          String(args.moduleName ?? ""),
          code,
          {
            repoRoot,
            allowedImports,
          },
        );
        return { data: recordWriteProvenance(result) };
      }
      if (action === "write_batch") {
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        const normalizedEntries = Array.isArray(args.shots)
          ? z
              .array(z.record(z.string(), z.unknown()))
              .parse(args.shots)
              .map((entry) => ({
                shotId: String(entry.shotId ?? ""),
                tsxCode: resolveInlineOrFileCode(entry),
                presetShot: CustomShotSchema.optional().parse(entry.presetShot),
              }))
          : [];
        const batchOut = await writeCustomShotsBatch(workspace, projectId, normalizedEntries, {
          repoRoot,
          allowedImports,
        });
        const result = recordWriteProvenance(batchOut);
        if (args.detail === "summary" && result.project) {
          const { project: proj, ...rest } = result;
          return { data: { ...rest, ...summarizeProjectMutation(proj) } };
        }
        return {
          data: result.project
            ? {
                ...result,
                project: compactProjectEnvelope(result.project, args.includeEnvelope === true),
              }
            : result,
        };
      }
      if (action === "apply_preset") {
        const allowedImports = getAllowedCustomShotImports(readLegacyConfig());
        const presetOut = await applyShotPreset(workspace, repoRoot, projectId, {
          presetId: String(args.presetId ?? ""),
          shotId: String(args.shotId ?? ""),
          title: typeof args.title === "string" ? args.title : undefined,
          durationInFrames:
            typeof args.durationInFrames === "number" ? args.durationInFrames : undefined,
          props:
            args.props && typeof args.props === "object" && !Array.isArray(args.props)
              ? (args.props as Record<string, unknown>)
              : undefined,
          allowedImports,
        });
        if (!presetOut.project) return { data: presetOut };
        const { project, ...rest } = presetOut;
        if (args.detail === "summary") {
          return { data: { ...rest, ...summarizeProjectMutation(project) } };
        }
        return {
          data: {
            ...rest,
            project: compactProjectEnvelope(project, args.includeEnvelope === true),
          },
        };
      }
      throw new Error(`Unknown shot_code action '${action}'`);
    },
  };
}
