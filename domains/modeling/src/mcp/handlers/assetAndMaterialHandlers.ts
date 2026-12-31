import fs from "node:fs";
import path from "node:path";
import { ModelingHandoffMetadataSchema } from "../../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../../platform/core/handoff.js";
import {
  platformShortId,
  sha256Buffer,
  sha256FileStream,
} from "../../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../../platform/core/paths.js";
import { resolveUserProjectDir } from "../../../../../platform/core/projectRoots.js";
import {
  createFailedRunVerifier,
  defaultBrainGatePort,
} from "../../../../../platform/roles/index.js";
import { findModelingPreset, resolveModelingPresetFile } from "../../modelingPresets.js";
import { embedMaterialBuffer } from "../../modelMaterial.js";
import { dispatchScultaWorkerBatch } from "../../scultaWorker.js";
import { inspectGlbFile, validateSvgBlueprint } from "../../shared/glbInspect.js";
import { writeDerivedModelingAsset } from "../../shared/meshEdit.js";
import {
  invokeScultaViaDriver,
  loadModelingRoleProvenance,
  recordModelingRoleProvenance,
  resolveReadyModelingRoleExecutors,
} from "../../shared/modelingService.js";
import { scultaBatchOptions } from "../schemas.js";
import {
  batchError,
  deriveOutcome,
  type ModelingHandlerContext,
  type ModelingToolHandler,
  makeTempTaskContext,
} from "./context.js";

export function createAssetAndMaterialHandlers(
  ctx: ModelingHandlerContext,
): Record<string, ModelingToolHandler> {
  const {
    repoRoot,
    dataRoot,
    workerConfigPath,
    asyncJobManager,
    adapter,
    runRoleAction,
    resolveEffectiveProjectId,
    resolveOptionalProjectDir,
    resolveModelingOutputDir,
  } = ctx;

  return {
    generate_glb: async (args) => {
      const outputDir = resolveModelingOutputDir("generate_glb", args, "outputs");
      const filename =
        typeof args.outputFilename === "string"
          ? args.outputFilename
          : `${platformShortId("model")}.glb`;
      const temp = makeTempTaskContext(
        repoRoot,
        adapter,
        "modeling.generate_glb",
        { ...args, outputFilename: filename },
        "model_3d",
      );
      try {
        const res = await adapter.executeTask(temp.context);
        const stagedPath = path.join(
          temp.stagingDir,
          res.submission.outputs[0]!.stagedRelativePath,
        );
        const finalPath = resolveContainedPlatformPath(outputDir, filename);
        atomicWritePlatformFile(outputDir, finalPath, fs.readFileSync(stagedPath));
        const stagedInspection = res.submission.outputs[0]?.metadata?.inspection;
        const inspection =
          stagedInspection && typeof stagedInspection === "object"
            ? stagedInspection
            : inspectGlbFile(finalPath);
        const { sha256, size } = sha256FileStream(finalPath);
        const optGlbProjectDir = resolveOptionalProjectDir(args);
        let roleGateRes:
          | ReturnType<typeof defaultBrainGatePort.evaluateRoleDispatchGate>
          | undefined;
        if (
          optGlbProjectDir &&
          (typeof args.bpyScript === "string" || typeof args.scultaScript === "string")
        ) {
          const workerSlot =
            typeof args.scultaScript === "string" ? "modeling_sculta_coder" : "blender_scene_coder";
          const workerState = resolveReadyModelingRoleExecutors(
            repoRoot,
            workerSlot,
            workerConfigPath,
          );
          roleGateRes = defaultBrainGatePort.evaluateRoleDispatchGate({
            projectId: resolveEffectiveProjectId(args, optGlbProjectDir),
            role: "worker",
            roleInstance: workerSlot,
            action: "generate_glb(direct_script)",
            roleEnabled: workerState.enabled,
            readyExecutorIds: workerState.readyExecutorIds,
            usedPlatformRole: false,
            failedRunId: typeof args.failedRunId === "string" ? args.failedRunId : undefined,
            bypassReason:
              typeof args.bypassRoleReason === "string" ? args.bypassRoleReason : undefined,
            verifyFailedRunId: createFailedRunVerifier({
              domain: "modeling",
              projectId: resolveEffectiveProjectId(args, optGlbProjectDir),
              jobManager: asyncJobManager,
              loadProvenance: () => loadModelingRoleProvenance(optGlbProjectDir),
            }),
          });
          recordModelingRoleProvenance(optGlbProjectDir, roleGateRes.provenance);
        }
        return {
          data: {
            outputPath: finalPath,
            filename,
            sha256,
            size,
            inspection,
            logs: res.logs,
            ...(roleGateRes
              ? {
                  roleProvenance: roleGateRes.provenance,
                  ...(roleGateRes.advisory ? { roleDispatchAdvisory: roleGateRes.advisory } : {}),
                }
              : {}),
          },
        };
      } finally {
        fs.rmSync(temp.workDir, { recursive: true, force: true });
      }
    },

    sculta_session: async (args) => {
      const action = String(args.action ?? "list_tools");
      if (action === "author_batch") {
        return runRoleAction(args, "modeling_sculta_coder", async (signal) => {
          const batch = scultaBatchOptions.parse(args);
          const outputDir = batch.dryRun
            ? undefined
            : resolveModelingOutputDir("sculta_session(author_batch)", args, "outputs");
          const data = await dispatchScultaWorkerBatch({
            repoRoot,
            dataRoot,
            configPath: workerConfigPath,
            tasks: batch.tasks,
            allocationOverride: batch.allocationSet,
            maxConcurrency: batch.maxConcurrency,
            styleSkills: batch.styleSkills,
            dryRun: batch.dryRun,
            stageOnDryRun: batch.stageOnDryRun,
            outputDir,
            signal,
          });
          signal?.throwIfAborted();
          const optScultaProjectDir = resolveOptionalProjectDir(args);
          if (optScultaProjectDir && batch.dryRun !== true) {
            for (const item of data.results) {
              recordModelingRoleProvenance(
                optScultaProjectDir,
                defaultBrainGatePort.evaluateRoleDispatchGate({
                  role: "worker",
                  roleInstance: "modeling_sculta_coder",
                  action: "sculta_session(author_batch)",
                  roleEnabled: true,
                  readyExecutorIds: item.executorId ? [item.executorId] : [],
                  usedPlatformRole: true,
                  outcome: deriveOutcome(item.ok, item.error),
                  executorId: item.executorId,
                  model: item.model,
                  runId: path.basename(item.workerDir),
                }).provenance,
              );
            }
          }
          return { ok: data.ok, data, error: batchError(data.results) };
        });
      }
      if (action === "list_tools") {
        const res = await invokeScultaViaDriver({
          repoRoot,
          configPath: workerConfigPath,
          action: "list_tools",
        });
        return { data: { tools: res.data?.tools ?? [] } };
      }
      if (action === "eval" || action === "inspect" || action === "export" || action === "tx") {
        const res = await invokeScultaViaDriver({
          repoRoot,
          configPath: workerConfigPath,
          action,
          arguments: (args.arguments as Record<string, unknown>) ?? {},
        });
        return { data: res.data?.result ?? res };
      }
      throw new Error(`Unknown sculta_session action '${action}'`);
    },

    apply_material: async (args) => {
      const materialId = String(args.materialId ?? "");
      const material = findModelingPreset(repoRoot, "materials", materialId);
      let sourcePath: string;
      let defaultBodyName: string | undefined;
      if (typeof args.inputGlbPath === "string") {
        sourcePath = path.resolve(args.inputGlbPath);
      } else if (typeof args.presetModelId === "string") {
        const model = findModelingPreset(repoRoot, "models", args.presetModelId);
        defaultBodyName = model.bodyMaterialName;
        sourcePath = resolveModelingPresetFile(repoRoot, "models", model);
      } else {
        throw new Error("apply_material requires either inputGlbPath or presetModelId");
      }
      const embedded = embedMaterialBuffer(fs.readFileSync(sourcePath), repoRoot, material, {
        bodyMaterialName:
          typeof args.bodyMaterialName === "string" ? args.bodyMaterialName : defaultBodyName,
        label: path.basename(sourcePath),
      });
      const rawFilename =
        typeof args.outputFilename === "string" && args.outputFilename.trim()
          ? args.outputFilename.trim()
          : `${path.basename(sourcePath, ".glb")}-${materialId}.glb`;
      const explicitProjectDir = resolveOptionalProjectDir(args);
      const hasExplicitOutputDir =
        typeof args.outputDir === "string" && args.outputDir.trim().length > 0;
      if (explicitProjectDir && !hasExplicitOutputDir && args.preserveSource !== false) {
        const lineage = writeDerivedModelingAsset({
          projectDir: explicitProjectDir,
          filename: rawFilename,
          bytes: embedded,
          operation: "apply_material",
          params: {
            materialId,
            bodyMaterialName:
              typeof args.bodyMaterialName === "string" ? args.bodyMaterialName : defaultBodyName,
          },
          sourcePath,
        });
        const inspection = inspectGlbFile(lineage.outputPath);
        return {
          data: {
            outputPath: lineage.outputPath,
            materialId,
            sha256: lineage.outputSha256,
            size: lineage.bytes,
            inspection,
            lineage,
          },
        };
      }
      const outputDir = resolveModelingOutputDir("apply_material", args, "outputs");
      const finalPath = resolveContainedPlatformPath(outputDir, rawFilename);
      atomicWritePlatformFile(outputDir, finalPath, embedded);
      const inspection = inspectGlbFile(finalPath);
      const { sha256, size } = sha256FileStream(finalPath);
      return {
        data: { outputPath: finalPath, materialId, sha256, size, inspection },
      };
    },

    handoff_bundle: async (args) => {
      const action = String(args.action ?? "export");
      if (action === "export") {
        const glbPath = path.resolve(String(args.glbPath ?? ""));
        const inspection = inspectGlbFile(glbPath);
        const blueprintSvgPath =
          typeof args.blueprintSvgPath === "string" && args.blueprintSvgPath.trim()
            ? path.resolve(args.blueprintSvgPath)
            : undefined;
        let blueprintRelPath: string | undefined;
        const extraChecks: Array<{
          checkerId: string;
          verdict: "passed" | "failed" | "unavailable";
          summary: string;
          metrics: Record<string, unknown>;
        }> = [];
        if (blueprintSvgPath) {
          const svgCheck = validateSvgBlueprint(blueprintSvgPath, { isPath: true });
          const safeSvgName = path
            .basename(blueprintSvgPath.replaceAll("\\", "/"))
            .trim()
            .replace(/[^A-Za-z0-9._-]+/g, "-")
            .replace(/^[^A-Za-z0-9]+/, "");
          blueprintRelPath = `assets/${safeSvgName}`;
          extraChecks.push({
            checkerId: "modeling.svg_blueprint_verify",
            verdict: svgCheck.ok ? "passed" : "failed",
            summary: svgCheck.ok
              ? `Valid SVG blueprint (${svgCheck.primitiveCount} primitives)`
              : svgCheck.errors.join("; "),
            metrics: { ...svgCheck },
          });
        }
        const modelMeta = ModelingHandoffMetadataSchema.parse({
          inspection,
          ...(args.units === "m" || args.units === "cm" || args.units === "mm"
            ? { units: args.units }
            : {}),
          ...(args.upAxis === "Y" || args.upAxis === "Z" ? { upAxis: args.upAxis } : {}),
          ...(inspection.bounds ? { bounds: inspection.bounds } : {}),
          ...(inspection.triangleCount !== undefined
            ? { polycount: inspection.triangleCount }
            : {}),
          ...(inspection.animationNames?.length ? { animations: inspection.animationNames } : {}),
          ...(Array.isArray(args.lodPaths)
            ? { lodPaths: args.lodPaths.filter((p): p is string => typeof p === "string") }
            : {}),
          ...(typeof args.collisionShape === "string"
            ? { collisionShape: args.collisionShape }
            : {}),
          ...(inspection.dracoCompressed !== undefined
            ? { dracoCompressed: inspection.dracoCompressed }
            : {}),
          ...(blueprintRelPath ? { blueprintRelPath } : {}),
          ...(typeof args.bodyMaterialName === "string"
            ? { bodyMaterialName: args.bodyMaterialName }
            : {}),
          ...(typeof args.materialId === "string" ? { materialId: args.materialId } : {}),
        });
        const assets = [
          {
            sourcePath: glbPath,
            kind: "model_3d" as const,
            metadata: modelMeta,
          },
          ...(typeof args.previewImagePath === "string"
            ? [{ sourcePath: path.resolve(args.previewImagePath), kind: "image" as const }]
            : []),
          ...(blueprintSvgPath
            ? [
                {
                  sourcePath: blueprintSvgPath,
                  kind: "document" as const,
                  metadata: { role: "blueprint_svg" },
                },
              ]
            : []),
        ];
        const optProjectDir = resolveOptionalProjectDir(args);
        const projectId = resolveEffectiveProjectId(args, optProjectDir);
        const exported = exportHandoffBundle({
          outputDir: resolveModelingOutputDir("handoff_bundle(export)", args, "handoffs"),
          bundleId: typeof args.bundleId === "string" ? args.bundleId : undefined,
          title: typeof args.title === "string" ? args.title : "3D Model Handoff",
          producer: {
            domain: "modeling",
            projectId,
          },
          assets,
          checks: [
            {
              checkerId: "modeling.glb_verify",
              verdict: inspection.valid ? "passed" : "failed",
              summary: inspection.valid
                ? `Valid GLB 2.0 (${inspection.meshCount} mesh(es))`
                : inspection.errors.join("; "),
              metrics: { ...inspection },
            },
            ...extraChecks,
          ],
        });
        return { data: exported };
      }
      if (action === "import") {
        const imported = importHandoffBundle(String(args.bundlePath ?? ""));
        if (args.targetProjectDir === undefined) return { data: imported };
        if (typeof args.targetProjectDir !== "string") {
          throw new Error("targetProjectDir must be an absolute directory path");
        }
        const targetProjectDir = resolveUserProjectDir(args.targetProjectDir, {
          repoRoot,
          label: "targetProjectDir",
        });
        const destinationDir = resolveContainedPlatformPath(
          targetProjectDir,
          `assets/imported/${imported.manifest.bundleId}`,
        );
        fs.mkdirSync(destinationDir, { recursive: true });
        const stagingDir = fs.mkdtempSync(path.join(destinationDir, ".import-"));
        try {
          const importedPaths = imported.assets.map(({ entry, absolutePath }, index) => {
            if (entry.filename.includes("/") || entry.filename.includes("\\")) {
              throw new Error(
                `Handoff asset filename must be a single path segment: ${entry.filename}`,
              );
            }
            const targetPath = resolveContainedPlatformPath(destinationDir, entry.filename);
            const sha256 = entry.sha256.toLowerCase();
            const content = fs.readFileSync(absolutePath);
            if (content.length !== entry.bytes || sha256Buffer(content) !== sha256) {
              throw new Error(`Handoff asset changed after verification: ${entry.filename}`);
            }
            const stagedPath = path.join(stagingDir, String(index));
            atomicWritePlatformFile(stagingDir, stagedPath, content);
            try {
              // Publish the staged bytes without replacing an existing destination.
              fs.linkSync(stagedPath, targetPath);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
              const existingPath = resolveContainedPlatformPath(destinationDir, entry.filename);
              const existing = fs.lstatSync(existingPath);
              if (
                !existing.isFile() ||
                existing.size !== entry.bytes ||
                sha256FileStream(existingPath).sha256 !== sha256
              ) {
                throw new Error(`Handoff asset conflicts with an existing file: ${entry.filename}`);
              }
            }
            return targetPath;
          });
          return { data: { ...imported, importedPaths } };
        } finally {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        }
      }
      throw new Error(`Unknown handoff_bundle action '${action}'`);
    },
  };
}
