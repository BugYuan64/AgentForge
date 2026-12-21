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
  CreationProjectSchema,
  CreativeProposalBundleSchema,
  MetaPromptBriefSchema,
  ModelingPromptSpecSchema,
  PlanTaskRecordSchema,
  ProjectBibleSchema,
  UserStylePackSchema,
} from "../../../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../../../platform/core/handoff.js";
import { platformShortId, sha256FileStream } from "../../../../platform/core/hash.js";
import {
  ProjectRootRegistry,
  resolveDomainOutputRoot,
} from "../../../../platform/core/projectRoots.js";
import { PlatformStore } from "../../../../platform/core/store.js";
import { buildMcpErrorResult } from "../../../../platform/mcp/errorEnvelope.js";
import { compilePromptSpec } from "../../../../platform/prompt/compiler.js";
import {
  applyUserStylePack,
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
} from "../../../../platform/prompt/methodology.js";
import { discoverDomainSkills, readDomainSkill } from "../../../../platform/skills/loader.js";
import { inspectGlbFile, ModelingDomainAdapter } from "../modelingAdapter.js";
import {
  findModelingPreset,
  MODELING_PRESETS_ROOT,
  type ModelingPresetSource,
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
): Array<{ source: ModelingPresetSource; id: string; name?: string; relativePath: string }> {
  const sources = source ? [source] : MODELING_SOURCES;
  const q = query?.trim().toLowerCase();
  const out: Array<{
    source: ModelingPresetSource;
    id: string;
    name?: string;
    relativePath: string;
  }> = [];
  for (const src of sources) {
    const file = path.join(repoRoot, MODELING_PRESETS_ROOT, src, "catalog.json");
    if (!fs.existsSync(file)) continue;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as {
      assets?: Array<{ id: string; name?: string; relativePath: string }>;
    };
    for (const item of parsed.assets ?? []) {
      const hay = `${item.id} ${item.name ?? ""} ${item.relativePath}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      out.push({ source: src, id: item.id, name: item.name, relativePath: item.relativePath });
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
  const configPath = path.resolve(
    options.configPath ?? path.join(repoRoot, "domains/modeling/modeling.plugins.json"),
  );
  const skillsRoots = [path.join(repoRoot, "domains/modeling/skills")];
  fs.mkdirSync(dataRoot, { recursive: true });
  const store = new PlatformStore(dataRoot);
  const projectRoots = new ProjectRootRegistry(dataRoot);
  const adapter = new ModelingDomainAdapter({ repoRoot, dataRoot });

  const resolveModelingOutputDir = (
    toolName: string,
    args: Record<string, unknown>,
    subDir: "outputs" | "renders" | "handoffs",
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
          return { data: loadDomainPluginConfig(configPath) };
        }
        if (action === "preflight") {
          return {
            data: {
              probe: adapter.probe(),
              registry: loadDomainPluginConfig(configPath),
            },
          };
        }
        if (action === "configure") {
          const nextConfig = DomainPluginRegistryFileSchema.parse(args.config);
          const saved = saveDomainPluginConfig({
            configPath,
            nextConfig,
            target: args.target === "base" ? "base" : "local",
            approveEnable: args.approveEnable === true,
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
          return { data: { skills: discoverDomainSkills(skillsRoots) } };
        }
        if (action === "read_skill") {
          const skillId = String(args.skillId ?? "");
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

        if (action === "evaluate") {
          return { data: evaluateMetaPromptEnrichment(spec, effectiveBible, { stylePack: pack }) };
        }
        if (action === "compile") {
          return { data: compilePromptSpec(spec, { bible: effectiveBible }) };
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
          return { data: { record: saved, audit } };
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
          sourcePath = path.join(
            repoRoot,
            MODELING_PRESETS_ROOT,
            "models",
            model.relativePath.replace(/^.*models\//, ""),
          );
        } else {
          throw new Error("apply_material requires either inputGlbPath or presetModelId");
        }
        const embedded = embedMaterialBuffer(fs.readFileSync(sourcePath), repoRoot, material, {
          bodyMaterialName:
            typeof args.bodyMaterialName === "string" ? args.bodyMaterialName : defaultBodyName,
          label: path.basename(sourcePath),
        });
        const filename =
          typeof args.outputFilename === "string"
            ? args.outputFilename
            : `${path.basename(sourcePath, ".glb")}-${materialId}.glb`;
        const finalPath = path.join(outputDir, filename);
        fs.writeFileSync(finalPath, embedded);
        const inspection = inspectGlbFile(finalPath);
        const { sha256, size } = sha256FileStream(finalPath);
        return {
          data: { outputPath: finalPath, materialId, sha256, size, inspection },
        };
      },

      inspect_glb: async (args) => {
        const glbPath = path.resolve(String(args.glbPath ?? ""));
        return { data: { glbPath, report: inspectGlbFile(glbPath) } };
      },

      render_studio_still: async (args) => {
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
    "Inspect or configure modeling.plugins.json (blender-3d, sculta-mcp) with Option B approval lock.",
    z.object({
      action: z.enum(["info", "registry", "preflight", "configure"]).default("info"),
      config: z.record(z.string(), z.unknown()).optional(),
      target: z.enum(["local", "base"]).optional(),
      approveEnable: z.boolean().optional(),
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
    "Save, list, inspect, or select persisted 3D creative proposal bundles (CreativeProposalBundle).",
    z.object({
      action: z.enum(["save", "get", "list", "select"]).default("list"),
      projectId: z.string().optional(),
      bundleId: z.string().optional(),
      title: z.string().optional(),
      bundle: z.record(z.string(), z.unknown()).optional(),
      selectedProposalId: z.string().optional(),
      notes: z.string().optional(),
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
    "Inspect GLB 2.0 header, mesh/primitive/material counts, and finite POSITION bounds.",
    z.object({ glbPath: z.string().min(1) }),
  );
  register(
    "render_studio_still",
    "Render a Blender Cycles studio still PNG from a custom or preset GLB (returns inline PNG).",
    z.object({
      inputGlbPath: z.string().optional(),
      presetModelId: z.string().optional(),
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
