import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  DomainPluginRegistryFileSchema,
  loadDomainPluginConfig,
  saveDomainPluginConfig,
} from "../../../../platform/config/registryCore.js";
import {
  hydrateDomainFallbackContext,
  loadDomainSliceRegistry,
  resolveRootPluginConfigPath,
  saveDomainSliceRegistry,
} from "../../../../platform/config/registryKernel.js";
import {
  isSkillDisabled,
  ResourceDisabledError,
} from "../../../../platform/config/runtimeContext.js";
import {
  CreationProjectSchema,
  CreativeProposalBundleSchema,
  DirectorModeSchema,
  MetaPromptBriefSchema,
  ModelingPromptSpecSchema,
  PlanTaskRecordSchema,
  PlatformVisualEvidenceBundleSchema,
  ProjectBibleSchema,
  UserStylePackSchema,
} from "../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../platform/core/handoff.js";
import { platformShortId, sha256FileStream } from "../../../../platform/core/hash.js";
import { resolveContainedPlatformPath } from "../../../../platform/core/paths.js";
import {
  ProjectRootRegistry,
  resolveDomainOutputRoot,
} from "../../../../platform/core/projectRoots.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import { buildMcpErrorResult } from "../../../../platform/mcp/errorEnvelope.js";
import {
  dispatchPlatformDirector,
  dispatchPlatformVisualReview,
} from "../../../../platform/orchestration/index.js";
import { compilePromptSpec } from "../../../../platform/prompt/compiler.js";
import {
  applyUserStylePack,
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
} from "../../../../platform/prompt/methodology.js";
import { discoverDomainSkills, readDomainSkill } from "../../../../platform/skills/loader.js";
import { verifyBlenderScript } from "../blenderVerify.js";
import {
  dispatchBlenderSceneWorker,
  dispatchBlenderSceneWorkers,
  renderBlenderSceneFinal,
  smokeVerifyBlenderScene,
} from "../blenderWorker.js";
import { inspectGlbFile, ModelingDomainAdapter } from "../modelingAdapter.js";
import {
  findModelingPreset,
  listModelingPresets,
  type ModelingPresetSource,
  resolveModelingPresetFile,
} from "../modelingPresets.js";
import { embedMaterialBuffer } from "../modelMaterial.js";
import { invokeScultaMcp, listScultaMcpTools } from "../scultaClient.js";

export interface ModelingServerOptions {
  repoRoot: string;
  dataRoot?: string;
  configPath?: string;
}

export interface ModelingToolOutcome {
  data: unknown;
  inlineImages?: Array<{ path: string; mimeType?: string }>;
}

const MODELING_SOURCES: ModelingPresetSource[] = ["models", "materials", "hdri", "blender-rigs"];

function listModelingCatalog(
  repoRoot: string,
  source?: ModelingPresetSource,
  query?: string,
): Array<{
  source: ModelingPresetSource;
  id: string;
  name?: string;
  packId?: string;
  relativePath: string;
}> {
  const sources = source ? [source] : MODELING_SOURCES;
  const q = query?.trim().toLowerCase();
  const out: Array<{
    source: ModelingPresetSource;
    id: string;
    name?: string;
    packId?: string;
    relativePath: string;
  }> = [];
  for (const src of sources) {
    for (const item of listModelingPresets(repoRoot, src)) {
      const hay = `${item.id} ${item.name ?? ""} ${item.relativePath}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      out.push({
        source: src,
        id: item.id,
        name: item.name,
        ...(item.packId ? { packId: item.packId } : {}),
        relativePath: item.relativePath,
      });
    }
  }
  return out;
}

function makeTempTaskContext(
  repoRoot: string,
  adapter: ModelingDomainAdapter,
  capability: string,
  parameters: Record<string, unknown>,
  outputKind: string,
  inputFiles: Record<string, string> = {},
) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-modeling-"));
  const inputsDir = path.join(workDir, "inputs");
  const stagingDir = path.join(workDir, "staging");
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  const inputArtifacts: Record<
    string,
    {
      artifactId: string;
      kind: string;
      filename: string;
      sha256: string;
      stagedInputPath: string;
      metadata: Record<string, unknown>;
    }
  > = {};
  for (const [alias, src] of Object.entries(inputFiles)) {
    const absSrc = path.resolve(src);
    const filename = path.basename(absSrc);
    const staged = path.join(inputsDir, filename);
    fs.copyFileSync(absSrc, staged);
    const { sha256 } = sha256FileStream(staged);
    inputArtifacts[alias] = {
      artifactId: platformShortId("art"),
      kind: filename.toLowerCase().endsWith(".glb") ? "model_3d" : "image",
      filename,
      sha256,
      stagedInputPath: staged,
      metadata: {},
    };
  }
  const now = new Date().toISOString();
  const project = CreationProjectSchema.parse({
    id: "modeling-direct",
    name: "Modeling Direct",
    goal: "Direct modeling tool invocation",
    workspaceKinds: ["modeling"],
    createdAt: now,
    updatedAt: now,
  });
  const task = PlanTaskRecordSchema.parse({
    id: platformShortId("task"),
    planId: "plan-direct",
    projectId: project.id,
    planRevision: 1,
    title: capability,
    objective: capability,
    workspaceKind: "modeling",
    capability,
    parameters,
    outputSpec: { kind: outputKind },
    status: "running",
    attemptCount: 1,
    createdAt: now,
    updatedAt: now,
  });
  return {
    workDir,
    stagingDir,
    context: {
      repoRoot,
      dataRoot: workDir,
      project,
      task,
      attempt: {
        attemptId: platformShortId("att"),
        projectId: project.id,
        planId: "plan-direct",
        planRevision: 1,
        taskId: task.id,
        attemptNumber: 1,
        ownerId: "modeling-mcp",
        executorId: adapter.id,
        status: "running" as const,
        summary: "",
        inputHashes: {},
        outputArtifactIds: [],
        checkIds: [],
        stagingDir,
        selectionReasons: [],
        startedAt: now,
      },
      workDir,
      inputsDir,
      stagingDir,
      inputArtifacts,
      signal: new AbortController().signal,
    },
  };
}

export function createModelingHandlers(options: ModelingServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot ?? path.join(repoRoot, "domains/modeling/.local"));
  const defaultFallbackConfigPath = path.resolve(
    repoRoot,
    "domains/modeling/modeling.plugins.json",
  );
  const explicitCustomConfigPath =
    options.configPath && path.resolve(options.configPath) !== defaultFallbackConfigPath
      ? path.resolve(options.configPath)
      : undefined;
  const configPath = explicitCustomConfigPath ?? defaultFallbackConfigPath;
  const workerConfigPath = (() => {
    if (explicitCustomConfigPath) return explicitCustomConfigPath;
    const rootCfg = resolveRootPluginConfigPath(repoRoot);
    return fs.existsSync(rootCfg) ? rootCfg : defaultFallbackConfigPath;
  })();
  const loadModelingRegistry = () => {
    if (explicitCustomConfigPath) {
      const loaded = loadDomainPluginConfig(explicitCustomConfigPath);
      hydrateDomainFallbackContext(repoRoot, loaded.config);
      return loaded;
    }
    return loadDomainSliceRegistry({
      repoRoot,
      domain: "modeling",
      fallbackDomainConfigPath: defaultFallbackConfigPath,
    });
  };
  // Plan A: hydrate PlatformConfigContext on boot so Option B enabled=false cannot be bypassed.
  try {
    loadModelingRegistry();
  } catch {
    // Allow isolated temp-dir tests without any registry file to still start cleanly.
  }
  const skillsRoots = [path.join(repoRoot, "domains/modeling/skills")];
  fs.mkdirSync(dataRoot, { recursive: true });
  const store = new PlatformStore(dataRoot);
  const projectRoots = new ProjectRootRegistry(dataRoot);
  const adapter = new ModelingDomainAdapter({ repoRoot, dataRoot });

  const resolveModelingOutputDir = (
    toolName: string,
    args: Record<string, unknown>,
    subDir: "outputs" | "renders" | "handoffs" | "prompts",
  ): string => {
    const projectId =
      typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : "";
    const resolved = resolveDomainOutputRoot({
      dataRoot,
      repoRoot,
      toolName,
      projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
      outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
      registeredProjectDir: projectId ? projectRoots.get(projectId) : undefined,
      subDir,
    });
    if (projectId && resolved.projectDir) {
      projectRoots.set(projectId, resolved.projectDir);
    }
    fs.mkdirSync(resolved.rootDir, { recursive: true });
    return resolved.rootDir;
  };

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<ModelingToolOutcome>> =
    {
      modeling_env: async (args) => {
        const action = String(args.action ?? "info");
        if (action === "info") {
          return {
            data: {
              domain: "modeling",
              server: "agentforge-modeling",
              repoRoot,
              dataRoot,
              configPath,
              probe: adapter.probe(),
            },
          };
        }
        if (action === "registry") {
          return { data: loadModelingRegistry() };
        }
        if (action === "preflight") {
          const registry = loadModelingRegistry();
          return {
            data: {
              probe: adapter.probe(),
              registry,
            },
          };
        }
        if (action === "configure") {
          const nextConfig = DomainPluginRegistryFileSchema.parse(args.config);
          const saved = explicitCustomConfigPath
            ? saveDomainPluginConfig({
                configPath: explicitCustomConfigPath,
                nextConfig,
                target: args.target === "base" ? "base" : "local",
                approveEnable:
                  args.approveEnable === true || args.userApprovedEnableToggle === true,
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
          return {
            data: {
              skills: discoverDomainSkills(skillsRoots).filter((s) => !isSkillDisabled(s.id)),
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

      modeling_ideation: async (args) => {
        const action = String(args.action ?? "list");
        if (action === "save") {
          const bundle = CreativeProposalBundleSchema.parse({
            ...(args.bundle as Record<string, unknown>),
            domain: "modeling",
          });
          const record = store.saveProposalBundle({
            id: typeof args.bundleId === "string" ? args.bundleId : undefined,
            projectId: String(args.projectId ?? "modeling-default"),
            title: typeof args.title === "string" ? args.title : undefined,
            bundle,
          });
          return { data: record };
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
          return {
            data: store.selectProposalOption(
              String(args.bundleId ?? ""),
              String(args.selectedProposalId ?? ""),
              { notes: typeof args.notes === "string" ? args.notes : undefined },
            ),
          };
        }
        if (action === "dispatch_director") {
          const directorResult = await dispatchPlatformDirector({
            repoRoot,
            dataRoot,
            projectId: String(args.projectId ?? "modeling-default"),
            domain: "modeling",
            mode: DirectorModeSchema.parse(args.directorMode ?? "ideation"),
            brief: String(args.brief ?? args.notes ?? ""),
            userStyleNotes:
              typeof args.userStyleNotes === "string" ? args.userStyleNotes : undefined,
            executorId: typeof args.executorId === "string" ? args.executorId : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: typeof args.effort === "string" ? args.effort : undefined,
            skills: Array.isArray(args.skills)
              ? args.skills.filter((s): s is string => typeof s === "string")
              : ["3d-blender-modeling"],
            skillSearchRoots: ["host/skills", "domains/modeling/skills"],
            dryRun: args.dryRun === true,
          });
          return { data: directorResult };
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
          const pack = args.stylePack ? UserStylePackSchema.parse(args.stylePack) : undefined;
          return { data: buildMetaPromptExpansionContract(brief, pack) };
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
        const spec = ModelingPromptSpecSchema.parse({
          ...(args.spec as Record<string, unknown>),
          domain: "modeling",
        });
        const pack = args.stylePack ? UserStylePackSchema.parse(args.stylePack) : undefined;
        const baseBible = args.bible ? ProjectBibleSchema.parse(args.bible) : undefined;
        const effectiveBible = pack ? applyUserStylePack(baseBible, pack) : baseBible;

        const persistCompiledSpec = (
          compiled: ReturnType<typeof compilePromptSpec>,
          specId?: string,
        ): string | undefined => {
          const rawProjId = String(args.projectId ?? "modeling-default");
          const safeProjId =
            rawProjId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") || "modeling-default";
          const registeredDir = projectRoots.get(rawProjId);
          const outRoot =
            (typeof args.projectDir === "string" && args.projectDir.trim()) || registeredDir
              ? resolveModelingOutputDir("modeling_prompt", args, "prompts")
              : resolveContainedPlatformPath(path.join(dataRoot, "prompts"), safeProjId);
          fs.mkdirSync(outRoot, { recursive: true });
          const specFile = path.join(outRoot, "compiled-spec.json");
          fs.writeFileSync(
            specFile,
            `${JSON.stringify(
              {
                compiledAt: compiled.createdAt,
                domain: "modeling",
                projectId: rawProjId,
                ...(specId ? { specId } : {}),
                bible: effectiveBible,
                spec,
                positivePrompt: compiled.positivePrompt,
                negativePrompt: compiled.negativePrompt,
                ...(compiled.executionTokens ? { executionTokens: compiled.executionTokens } : {}),
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
          return specFile;
        };

        if (action === "evaluate") {
          return { data: evaluateMetaPromptEnrichment(spec, effectiveBible, { stylePack: pack }) };
        }
        if (action === "compile") {
          const compiled = compilePromptSpec(spec, { bible: effectiveBible });
          const persistedSpecPath = persistCompiledSpec(compiled);
          return { data: { ...compiled, persistedSpecPath } };
        }
        if (action === "save") {
          const compiled = compilePromptSpec(spec, { bible: effectiveBible });
          const audit = evaluateMetaPromptEnrichment(spec, effectiveBible, { stylePack: pack });
          const saved = store.savePromptSpec({
            id: typeof args.specId === "string" ? args.specId : platformShortId("spec"),
            projectId: String(args.projectId ?? "modeling-default"),
            title: String(args.title ?? "Modeling Spec"),
            bible: effectiveBible,
            spec,
            compiled,
          });
          const persistedSpecPath = persistCompiledSpec(compiled, saved.id);
          return { data: { record: saved, audit, persistedSpecPath } };
        }
        throw new Error(`Unknown modeling_prompt action '${action}'`);
      },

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
          const finalPath = path.join(outputDir, filename);
          fs.copyFileSync(stagedPath, finalPath);
          const inspection = inspectGlbFile(finalPath);
          const { sha256, size } = sha256FileStream(finalPath);
          return {
            data: {
              outputPath: finalPath,
              filename,
              sha256,
              size,
              inspection,
              logs: res.logs,
            },
          };
        } finally {
          fs.rmSync(temp.workDir, { recursive: true, force: true });
        }
      },

      sculta_session: async (args) => {
        const action = String(args.action ?? "list_tools");
        if (action === "list_tools") {
          const tools = await listScultaMcpTools({ repoRoot, configPath });
          return { data: { tools } };
        }
        if (action === "eval" || action === "inspect" || action === "export" || action === "tx") {
          const result = await invokeScultaMcp({
            repoRoot,
            configPath,
            action,
            arguments: (args.arguments as Record<string, unknown>) ?? {},
          });
          return { data: result };
        }
        throw new Error(`Unknown sculta_session action '${action}'`);
      },

      apply_material: async (args) => {
        const materialId = String(args.materialId ?? "");
        const material = findModelingPreset(repoRoot, "materials", materialId);
        const outputDir = resolveModelingOutputDir("apply_material", args, "outputs");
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
        const finalPath = resolveContainedPlatformPath(outputDir, rawFilename);
        fs.mkdirSync(path.dirname(finalPath), { recursive: true });
        fs.writeFileSync(finalPath, embedded);
        const inspection = inspectGlbFile(finalPath);
        const { sha256, size } = sha256FileStream(finalPath);
        return {
          data: { outputPath: finalPath, materialId, sha256, size, inspection },
        };
      },

      inspect_glb: async (args) => {
        if (args.action === "visual_review") {
          const rawImages = Array.isArray(args.framePaths)
            ? args.framePaths
                .filter((p): p is string => typeof p === "string")
                .map((p) => ({ path: p, kind: "turnaround" as const }))
            : [];
          const evidence = PlatformVisualEvidenceBundleSchema.parse({
            domain: "modeling",
            projectId: String(args.projectId ?? "modeling-default"),
            evidenceImages: rawImages,
            machineChecksSummary: typeof args.renderLogs === "string" ? args.renderLogs : undefined,
            qcPassed: typeof args.qcPassed === "boolean" ? args.qcPassed : undefined,
            styleFidelityChecks: Array.isArray(args.styleFidelityChecks)
              ? args.styleFidelityChecks.filter((s): s is string => typeof s === "string")
              : [],
            ...((args.evidence as Record<string, unknown> | undefined) ?? {}),
          });
          const result = await dispatchPlatformVisualReview({
            repoRoot,
            dataRoot,
            evidence,
            brief: typeof args.brief === "string" ? args.brief : undefined,
            executorId: typeof args.executorId === "string" ? args.executorId : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: typeof args.effort === "string" ? args.effort : undefined,
            dryRun: args.dryRun === true,
          });
          return { data: result };
        }
        if (
          args.action === "verify_blender_script" ||
          typeof args.scriptPath === "string" ||
          typeof args.scriptCode === "string"
        ) {
          if (args.smokeRender === true && typeof args.scriptPath === "string") {
            const smokeOutDir = resolveModelingOutputDir("inspect_glb(smoke)", args, "renders");
            const smoke = await smokeVerifyBlenderScene({
              repoRoot,
              scriptPath: path.resolve(args.scriptPath),
              smokeOutDir: path.join(smokeOutDir, platformShortId("smoke")),
              frames: Array.isArray(args.frames)
                ? args.frames.filter((n): n is number => typeof n === "number")
                : undefined,
              width: typeof args.width === "number" ? args.width : 640,
              height: typeof args.height === "number" ? args.height : 360,
              samples: typeof args.samples === "number" ? args.samples : 8,
              engine: args.engine === "CYCLES" || args.engine === "EEVEE" ? args.engine : undefined,
              device:
                args.device === "auto" || args.device === "gpu" || args.device === "cpu"
                  ? args.device
                  : "auto",
              runSmokeRender: true,
            });
            return {
              data: smoke,
              inlineImages:
                args.returnImage !== false && smoke.renderedFrames[0]
                  ? [{ path: smoke.renderedFrames[0], mimeType: "image/png" }]
                  : undefined,
            };
          }
          const report = verifyBlenderScript({
            scriptPath: typeof args.scriptPath === "string" ? args.scriptPath : undefined,
            scriptCode: typeof args.scriptCode === "string" ? args.scriptCode : undefined,
            framePaths: Array.isArray(args.framePaths)
              ? args.framePaths.filter((p): p is string => typeof p === "string")
              : undefined,
            renderLogs: typeof args.renderLogs === "string" ? args.renderLogs : undefined,
            repoRoot,
          });
          return { data: report };
        }
        const glbPath = path.resolve(String(args.glbPath ?? ""));
        return { data: { glbPath, report: inspectGlbFile(glbPath) } };
      },

      render_studio_still: async (args) => {
        const action = String(args.action ?? "still");
        if (action === "author_scene") {
          const outDir = resolveModelingOutputDir(
            "render_studio_still(author_scene)",
            args,
            "outputs",
          );
          const rawSceneId = typeof args.sceneId === "string" ? args.sceneId : "scene_01";
          const sceneId =
            rawSceneId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") || "scene_01";
          const result = await dispatchBlenderSceneWorker({
            repoRoot,
            dataRoot,
            configPath: workerConfigPath,
            sceneId,
            brief: String(args.brief ?? args.taskBrief ?? ""),
            outputScriptPath: resolveContainedPlatformPath(outDir, `${sceneId}.py`),
            common3dPath: typeof args.common3dPath === "string" ? args.common3dPath : undefined,
            storyboardSnapshotPath:
              typeof args.storyboardSnapshotPath === "string"
                ? args.storyboardSnapshotPath
                : undefined,
            skills: Array.isArray(args.skills)
              ? args.skills.filter((s): s is string => typeof s === "string")
              : undefined,
            attachments: Array.isArray(args.attachments)
              ? args.attachments.filter((s): s is string => typeof s === "string")
              : undefined,
            executorId: typeof args.executorId === "string" ? args.executorId : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: typeof args.effort === "string" ? (args.effort as any) : undefined,
            smokeRender: args.smokeRender !== false,
            smokeFrames: Array.isArray(args.frames)
              ? args.frames.filter((n): n is number => typeof n === "number")
              : undefined,
            dryRun: args.dryRun === true,
          });
          return {
            data: result,
            inlineImages:
              args.returnImage !== false && result.smoke?.renderedFrames?.[0]
                ? [{ path: result.smoke.renderedFrames[0], mimeType: "image/png" }]
                : undefined,
          };
        }
        if (action === "author_batch") {
          const outDir = resolveModelingOutputDir(
            "render_studio_still(author_batch)",
            args,
            "outputs",
          );
          const rawTasks = Array.isArray(args.tasks)
            ? (args.tasks as Record<string, unknown>[])
            : [];
          const tasks = rawTasks.map((t, idx) => {
            const rawSceneId = typeof t.sceneId === "string" ? t.sceneId : `scene_${idx + 1}`;
            const sceneId =
              rawSceneId.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "") ||
              `scene_${idx + 1}`;
            return {
              sceneId,
              brief: String(t.brief ?? t.taskBrief ?? ""),
              outputScriptPath: resolveContainedPlatformPath(outDir, `${sceneId}.py`),
              common3dPath:
                typeof t.common3dPath === "string"
                  ? t.common3dPath
                  : typeof args.common3dPath === "string"
                    ? args.common3dPath
                    : undefined,
              storyboardSnapshotPath:
                typeof t.storyboardSnapshotPath === "string"
                  ? t.storyboardSnapshotPath
                  : typeof args.storyboardSnapshotPath === "string"
                    ? args.storyboardSnapshotPath
                    : undefined,
              skills: Array.isArray(t.skills)
                ? t.skills.filter((s): s is string => typeof s === "string")
                : undefined,
              smokeFrames: Array.isArray(t.frames)
                ? t.frames.filter((n): n is number => typeof n === "number")
                : undefined,
            };
          });
          const batch = await dispatchBlenderSceneWorkers({
            repoRoot,
            dataRoot,
            configPath: workerConfigPath,
            tasks,
            executorId: typeof args.executorId === "string" ? args.executorId : undefined,
            model: typeof args.model === "string" ? args.model : undefined,
            effort: typeof args.effort === "string" ? (args.effort as any) : undefined,
            maxConcurrency:
              typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
            smokeRender: args.smokeRender !== false,
            dryRun: args.dryRun === true,
          });
          return { data: batch };
        }
        if (action === "render_scene") {
          const outDir = resolveModelingOutputDir(
            "render_studio_still(render_scene)",
            args,
            "renders",
          );
          const rendered = await renderBlenderSceneFinal({
            repoRoot,
            scriptPath: path.resolve(String(args.scriptPath ?? "")),
            outDir,
            frames: Array.isArray(args.frames)
              ? args.frames.filter((n): n is number => typeof n === "number")
              : undefined,
            width: typeof args.width === "number" ? args.width : 1920,
            height: typeof args.height === "number" ? args.height : 1080,
            samples: typeof args.samples === "number" ? args.samples : undefined,
            engine: args.engine === "CYCLES" || args.engine === "EEVEE" ? args.engine : undefined,
            device:
              args.device === "auto" || args.device === "gpu" || args.device === "cpu"
                ? args.device
                : "auto",
          });
          return {
            data: rendered,
            inlineImages:
              args.returnImage !== false && rendered.renderedFrames[0]
                ? [{ path: rendered.renderedFrames[0], mimeType: "image/png" }]
                : undefined,
          };
        }
        const outputDir = resolveModelingOutputDir("render_studio_still", args, "renders");
        const filename =
          typeof args.outputFilename === "string"
            ? args.outputFilename
            : `${platformShortId("still")}.png`;
        const inputFiles: Record<string, string> = {};
        if (typeof args.inputGlbPath === "string") {
          inputFiles.model = args.inputGlbPath;
        }
        const temp = makeTempTaskContext(
          repoRoot,
          adapter,
          "modeling.render_still",
          { ...args, outputFilename: filename },
          "image",
          inputFiles,
        );
        try {
          const res = await adapter.executeTask(temp.context);
          const stagedPath = path.join(
            temp.stagingDir,
            res.submission.outputs[0]!.stagedRelativePath,
          );
          const finalPath = path.join(outputDir, filename);
          fs.copyFileSync(stagedPath, finalPath);
          return {
            data: { outputPath: finalPath, filename, logs: res.logs },
            inlineImages:
              args.returnImage !== false ? [{ path: finalPath, mimeType: "image/png" }] : undefined,
          };
        } finally {
          fs.rmSync(temp.workDir, { recursive: true, force: true });
        }
      },

      handoff_bundle: async (args) => {
        const action = String(args.action ?? "import");
        if (action === "export") {
          const glbPath = path.resolve(String(args.glbPath ?? ""));
          const inspection = inspectGlbFile(glbPath);
          const assets = [
            {
              sourcePath: glbPath,
              kind: "model_3d" as const,
              metadata: {
                inspection,
                ...(typeof args.bodyMaterialName === "string"
                  ? { bodyMaterialName: args.bodyMaterialName }
                  : {}),
              },
            },
            ...(typeof args.previewImagePath === "string"
              ? [{ sourcePath: path.resolve(args.previewImagePath), kind: "image" as const }]
              : []),
          ];
          const exported = exportHandoffBundle({
            outputDir: resolveModelingOutputDir("handoff_bundle(export)", args, "handoffs"),
            bundleId: typeof args.bundleId === "string" ? args.bundleId : undefined,
            title: typeof args.title === "string" ? args.title : "3D Model Handoff",
            producer: {
              domain: "modeling",
              projectId: String(args.projectId ?? "modeling-default"),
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
            ],
          });
          return { data: exported };
        }
        if (action === "import") {
          const imported = importHandoffBundle(String(args.bundlePath ?? ""));
          return { data: imported };
        }
        throw new Error(`Unknown handoff_bundle action '${action}'`);
      },
    };

  return {
    repoRoot,
    dataRoot,
    configPath,
    store,
    adapter,
    handlers,
    close: () => store.close(),
  };
}

function toCallToolResult(outcome: ModelingToolOutcome): CallToolResult {
  const content: CallToolResult["content"] = [
    { type: "text", text: JSON.stringify(outcome.data, null, 2) },
  ];
  for (const img of outcome.inlineImages ?? []) {
    if (fs.existsSync(img.path)) {
      content.push({
        type: "image",
        data: fs.readFileSync(img.path).toString("base64"),
        mimeType: img.mimeType ?? "image/png",
      });
    }
  }
  return { content };
}

export function createModelingMcpServer(options: ModelingServerOptions) {
  const ctx = createModelingHandlers(options);
  const server = new McpServer(
    { name: "agentforge-modeling", version: "0.1.0" },
    {
      instructions:
        "Standalone 3D Modeling MCP (Blender Cycles/bpy, internalized Sculta MCP, PBR materials, GLB verify, 3D prompt enrichment, ideation, and handoff bundles). Style-neutral by default.",
    },
  );

  const register = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    schema: z.ZodObject<S>,
  ) => {
    server.registerTool(name, { description, inputSchema: schema }, async (args) => {
      try {
        const handler = ctx.handlers[name];
        if (!handler) throw new Error(`Unknown tool '${name}'`);
        return toCallToolResult(await handler(args as Record<string, unknown>));
      } catch (error) {
        return buildMcpErrorResult(error, name);
      }
    });
  };

  register(
    "modeling_env",
    "Inspect or configure the modeling slice of root agentforge.plugins.json (fallback: modeling.plugins.json) with Option B approval lock.",
    z.object({
      action: z.enum(["info", "registry", "preflight", "configure"]).default("info"),
      config: z.record(z.string(), z.unknown()).optional(),
      target: z.enum(["local", "base"]).optional(),
      approveEnable: z.boolean().optional(),
      userApprovedEnableToggle: z.boolean().optional(),
      approvalNote: z.string().optional(),
      reason: z.string().optional(),
    }),
  );
  register(
    "modeling_catalog",
    "Search modeling presets (models/materials/hdri/blender-rigs) or read modeling SKILL.md docs.",
    z.object({
      action: z.enum(["search", "list_skills", "read_skill"]).default("search"),
      source: z.enum(["models", "materials", "hdri", "blender-rigs"]).optional(),
      query: z.string().optional(),
      skillId: z.string().optional(),
      subPath: z.string().optional(),
    }),
  );
  register(
    "modeling_ideation",
    "Save, list, inspect, select 3D proposal bundles, or dispatch single-instance platform Director.",
    z.object({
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
      entryMode: z.enum(["ideation_then_refine", "direct_refine"]).optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      skills: z.array(z.string()).optional(),
      dryRun: z.boolean().optional(),
    }),
  );
  register(
    "modeling_prompt",
    "Evaluate, compile, expand, save, or list 3D ModelingPromptSpec specs with optional UserStylePack.",
    z.object({
      action: z
        .enum(["evaluate", "compile", "expand_contract", "save", "get", "list"])
        .default("evaluate"),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      specId: z.string().optional(),
      title: z.string().optional(),
      spec: z.record(z.string(), z.unknown()).optional(),
      brief: z.record(z.string(), z.unknown()).optional(),
      bible: z.record(z.string(), z.unknown()).optional(),
      stylePack: z.record(z.string(), z.unknown()).optional(),
    }),
  );
  register(
    "generate_glb",
    "Generate and verify a GLB 2.0 model via procedural box, catalog preset, Blender bpyScript, or scultaScript.",
    z.object({
      presetModelId: z.string().optional(),
      materialId: z.string().optional(),
      bpyScript: z.string().optional(),
      scultaScript: z.string().optional(),
      providerId: z.string().optional(),
      name: z.string().optional(),
      size: z.array(z.number()).length(3).optional(),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      outputDir: z.string().optional(),
      outputFilename: z.string().optional(),
    }),
  );
  register(
    "sculta_session",
    "Invoke internalized sculta-mcp (list_tools/eval/inspect/export/tx) strictly as an isolated OS process.",
    z.object({
      action: z.enum(["list_tools", "eval", "inspect", "export", "tx"]).default("list_tools"),
      arguments: z.record(z.string(), z.unknown()).optional(),
    }),
  );
  register(
    "apply_material",
    "Embed catalog PBR maps into a GLB (defaults to 'Body' material before fallback).",
    z.object({
      inputGlbPath: z.string().optional(),
      presetModelId: z.string().optional(),
      materialId: z.string().min(1),
      bodyMaterialName: z.string().optional(),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      outputDir: z.string().optional(),
      outputFilename: z.string().optional(),
    }),
  );
  register(
    "inspect_glb",
    "Inspect GLB 2.0, run blender_script_verify, or dispatch multimodal visual_review.",
    z.object({
      action: z.enum(["glb", "verify_blender_script", "visual_review"]).optional(),
      glbPath: z.string().optional(),
      scriptPath: z.string().optional(),
      scriptCode: z.string().optional(),
      framePaths: z.array(z.string()).optional(),
      renderLogs: z.string().optional(),
      evidence: z.record(z.string(), z.unknown()).optional(),
      brief: z.string().optional(),
      styleFidelityChecks: z.array(z.string()).optional(),
      qcPassed: z.boolean().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      dryRun: z.boolean().optional(),
      smokeRender: z.boolean().optional(),
      frames: z.array(z.number().int().positive()).optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      samples: z.number().int().positive().optional(),
      engine: z.enum(["EEVEE", "CYCLES"]).optional(),
      device: z.enum(["auto", "gpu", "cpu"]).optional(),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      outputDir: z.string().optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "render_studio_still",
    "Render Blender stills/scenes (serialized gpu_render lock) or dispatch parallel Zero-MCP Blender 5.3 scene workers (write-render separation).",
    z.object({
      action: z.enum(["still", "author_scene", "author_batch", "render_scene"]).optional(),
      inputGlbPath: z.string().optional(),
      presetModelId: z.string().optional(),
      scriptPath: z.string().optional(),
      sceneId: z.string().optional(),
      brief: z.string().optional(),
      taskBrief: z.string().optional(),
      common3dPath: z.string().optional(),
      storyboardSnapshotPath: z.string().optional(),
      skills: z.array(z.string()).optional(),
      attachments: z.array(z.string()).optional(),
      tasks: z.array(z.record(z.string(), z.unknown())).optional(),
      maxConcurrency: z.number().int().positive().optional(),
      executorId: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      smokeRender: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      frames: z.array(z.number().int().positive()).optional(),
      engine: z.enum(["EEVEE", "CYCLES"]).optional(),
      device: z.enum(["auto", "gpu", "cpu"]).optional(),
      bloom: z.boolean().optional(),
      hdriId: z.string().optional(),
      transparent: z.boolean().optional(),
      productStudio: z.boolean().optional(),
      placement: z.enum(["center", "right", "left"]).optional(),
      azimuth: z.number().optional(),
      elevation: z.number().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      samples: z.number().int().positive().optional(),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      outputDir: z.string().optional(),
      outputFilename: z.string().optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "handoff_bundle",
    "Export or import an agentforge.handoff.v1 asset bundle with SHA-256 and verification receipts.",
    z.object({
      action: z.enum(["export", "import"]).default("export"),
      glbPath: z.string().optional(),
      previewImagePath: z.string().optional(),
      bodyMaterialName: z.string().optional(),
      bundlePath: z.string().optional(),
      bundleId: z.string().optional(),
      projectId: z.string().optional(),
      projectDir: z.string().optional(),
      title: z.string().optional(),
      outputDir: z.string().optional(),
    }),
  );

  server.registerResource(
    "modeling-skills",
    "videocreator://skills",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            (await ctx.handlers.modeling_catalog!({ action: "list_skills" })).data,
            null,
            2,
          ),
        },
      ],
    }),
  );
  server.registerResource(
    "modeling-presets",
    "videocreator://modeling-presets",
    { mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            (await ctx.handlers.modeling_catalog!({ action: "search" })).data,
            null,
            2,
          ),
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

  return { server, ctx };
}
