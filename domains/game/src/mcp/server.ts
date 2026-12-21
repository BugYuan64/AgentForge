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
  GamePromptSpecSchema,
  MetaPromptBriefSchema,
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
import {
  GameDomainAdapter,
  type GodotProbeOptions,
  probeGodotEnvironment,
} from "../gameAdapter.js";
import {
  GodotWorkspaceDriver,
  readGameWorkspace,
  resolveGameWorkspace,
  validateGodotWorkspace,
} from "../gameWorkspace.js";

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

function makeTempGameTaskContext(
  adapter: GameDomainAdapter,
  projectId: string,
  workspaceId: string,
  capability: string,
  parameters: Record<string, unknown>,
  outputKind: string,
  inputFiles: Record<string, string> = {},
) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-game-"));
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
      kind: "model_3d",
      filename,
      sha256,
      stagedInputPath: staged,
      metadata: {},
    };
  }
  const now = new Date().toISOString();
  const project = makeProjectRecord(projectId);
  const task = PlanTaskRecordSchema.parse({
    id: platformShortId("task"),
    planId: "plan-direct",
    projectId,
    planRevision: 1,
    title: capability,
    objective: capability,
    workspaceKind: "game",
    workspaceId,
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
    project,
    task,
    context: {
      project,
      plan: {
        id: "plan-direct",
        projectId,
        title: "Direct",
        revision: 1,
        status: "active" as const,
        createdAt: now,
        updatedAt: now,
      },
      task,
      attempt: {
        attemptId: platformShortId("att"),
        projectId,
        planId: "plan-direct",
        planRevision: 1,
        taskId: task.id,
        attemptNumber: 1,
        ownerId: "game-mcp",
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

export function createGameHandlers(options: GameServerOptions) {
  const repoRoot = path.resolve(options.repoRoot);
  const dataRoot = path.resolve(options.dataRoot ?? path.join(repoRoot, "domains/game/.local"));
  const configPath = path.resolve(
    options.configPath ?? path.join(repoRoot, "domains/game/game.plugins.json"),
  );
  const skillsRoots = [path.join(repoRoot, "domains/game/skills")];
  fs.mkdirSync(dataRoot, { recursive: true });
  const store = new PlatformStore(dataRoot);
  const projectRoots = new ProjectRootRegistry(dataRoot);
  const driver = new GodotWorkspaceDriver(dataRoot);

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
        : path.join(resolved.projectDir, "workspaces", workspaceId);
    }
    return resolveGameWorkspace(dataRoot, projectId, workspaceId);
  };

  const effectiveProbeOptions = (): GodotProbeOptions => {
    if (options.probeOptions) return options.probeOptions;
    const { config } = loadDomainPluginConfig(configPath);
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
      probeOptions: effectiveProbeOptions(),
    });

  const handlers: Record<string, (args: Record<string, unknown>) => Promise<GameToolOutcome>> = {
    game_env: async (args) => {
      const action = String(args.action ?? "info");
      if (action === "info") {
        return {
          data: {
            domain: "game",
            server: "agentforge-game",
            engine: "godot4",
            repoRoot,
            dataRoot,
            configPath,
            probe: makeAdapter().probe(),
          },
        };
      }
      if (action === "registry") {
        return { data: loadDomainPluginConfig(configPath) };
      }
      if (action === "probe_godot") {
        return { data: probeGodotEnvironment(effectiveProbeOptions()) };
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
      throw new Error(`Unknown game_env action '${action}'`);
    },

    game_skills: async (args) => {
      const action = String(args.action ?? "list");
      if (action === "list") {
        return { data: { skills: discoverDomainSkills(skillsRoots) } };
      }
      if (action === "read") {
        return {
          data: readDomainSkill(
            skillsRoots,
            String(args.skillId ?? "game-godot-4"),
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
        return {
          data: store.saveProposalBundle({
            id: typeof args.bundleId === "string" ? args.bundleId : undefined,
            projectId: String(args.projectId ?? "game-default"),
            title: typeof args.title === "string" ? args.title : undefined,
            bundle,
          }),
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
        return {
          data: store.selectProposalOption(
            String(args.bundleId ?? ""),
            String(args.selectedProposalId ?? ""),
            { notes: typeof args.notes === "string" ? args.notes : undefined },
          ),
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
        const pack = args.stylePack ? UserStylePackSchema.parse(args.stylePack) : undefined;
        return { data: buildMetaPromptExpansionContract(brief, pack) };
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
      const spec = GamePromptSpecSchema.parse({
        ...(args.spec as Record<string, unknown>),
        domain: "game",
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
          projectId: String(args.projectId ?? "game-default"),
          title: String(args.title ?? "Game Spec"),
          bible: effectiveBible,
          spec,
          compiled,
        });
        return { data: { record: saved, audit } };
      }
      throw new Error(`Unknown game_prompt action '${action}'`);
    },

    godot_scaffold: async (args) => {
      const projectId = String(args.projectId ?? platformShortId("game"));
      const workspaceId = String(args.workspaceId ?? "main");
      const root = resolveGodotProjectRoot("godot_scaffold", projectId, workspaceId, args, true);
      const project = makeProjectRecord(
        projectId,
        typeof args.title === "string" ? args.title : undefined,
      );
      driver.ensureWorkspace(project, workspaceId, root);
      const currentRev = readGameWorkspace(root)?.revision ?? 1;
      const mainScene = typeof args.mainScene === "string" ? args.mainScene : "scenes/main.tscn";
      const mainScript = "scripts/main.gd";
      const patchRes = driver.applyPatch(
        project,
        {
          workspaceKind: "game",
          workspaceId,
          patchKind: "godot_project_patch",
          baseRevision: currentRev,
          summary: "Scaffold Godot 4.x workspace",
          payload: {
            mainScene,
            registerScenes: [mainScene],
            registerScripts: [mainScript],
            writeFiles: [
              {
                relativePath: mainScene,
                content:
                  '[gd_scene load_steps=3 format=3]\n\n[ext_resource type="Script" path="res://scripts/main.gd" id="1"]\n\n[sub_resource type="BoxMesh" id="BoxMesh_main"]\n\n[node name="Main" type="Node3D"]\nscript = ExtResource("1")\n\n[node name="Camera" type="Camera3D" parent="."]\nposition = Vector3(0, 0, 4)\ncurrent = true\n\n[node name="Light" type="DirectionalLight3D" parent="."]\nrotation_degrees = Vector3(-30, -30, 0)\n\n[node name="Box" type="MeshInstance3D" parent="."]\nmesh = SubResource("BoxMesh_main")\n',
              },
              {
                relativePath: mainScript,
                content: "extends Node3D\n\nfunc _ready() -> void:\n\tpass\n",
              },
            ],
          },
        },
        { workspaceRootOverride: root },
      );
      if (!patchRes.ok) throw new Error(patchRes.conflict.message);
      return {
        data: {
          projectId,
          workspaceId,
          root,
          revision: patchRes.newRevision,
          lint: validateGodotWorkspace(root),
        },
      };
    },

    godot_author: async (args) => {
      const projectId = String(args.projectId ?? "");
      const workspaceId = String(args.workspaceId ?? "main");
      const root = resolveGodotProjectRoot("godot_author", projectId, workspaceId, args);
      const project = makeProjectRecord(projectId);
      driver.ensureWorkspace(project, workspaceId, root);
      const currentRev = readGameWorkspace(root)?.revision ?? 1;
      const baseRevision = typeof args.baseRevision === "number" ? args.baseRevision : currentRev;
      const patchPayload: Record<string, unknown> = {};
      for (const key of [
        "mainScene",
        "autoloads",
        "inputActions",
        "registerAssets",
        "registerScenes",
        "registerScripts",
        "writeFiles",
        "deleteFiles",
      ]) {
        if (args[key] !== undefined) patchPayload[key] = args[key];
      }
      const patchRes = driver.applyPatch(
        project,
        {
          workspaceKind: "game",
          workspaceId,
          patchKind: "godot_project_patch",
          baseRevision,
          summary: typeof args.summary === "string" ? args.summary : "Author Godot workspace files",
          payload: patchPayload,
        },
        { workspaceRootOverride: root },
      );
      if (!patchRes.ok) throw new Error(patchRes.conflict.message);
      return {
        data: {
          projectId,
          workspaceId,
          root,
          revision: patchRes.newRevision,
          changedPaths: patchRes.changedPaths,
          lint: validateGodotWorkspace(root),
        },
      };
    },

    godot_import_asset: async (args) => {
      const projectId = String(args.projectId ?? "");
      const workspaceId = String(args.workspaceId ?? "main");
      let glbPath: string;
      if (typeof args.handoffBundlePath === "string") {
        const bundle = importHandoffBundle(args.handoffBundlePath, {
          expectedKinds: ["model_3d"],
          requirePassedChecks: args.requirePassedChecks !== false,
        });
        glbPath = bundle.assets[0]!.absolutePath;
      } else if (typeof args.glbPath === "string") {
        glbPath = path.resolve(args.glbPath);
      } else {
        throw new Error("godot_import_asset requires glbPath or handoffBundlePath");
      }
      const glbBytes = fs.readFileSync(glbPath);
      if (glbBytes.length < 12 || glbBytes.toString("ascii", 0, 4) !== "glTF") {
        throw new Error(`Expected a valid GLB 2.0 binary at '${glbPath}'`);
      }
      const root = resolveGodotProjectRoot("godot_import_asset", projectId, workspaceId, args);
      const project = makeProjectRecord(projectId);
      driver.ensureWorkspace(project, workspaceId, root);
      const currentRev = readGameWorkspace(root)?.revision ?? 1;
      const filename = path.basename(glbPath);
      const stem = path
        .basename(filename, path.extname(filename))
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .toLowerCase();
      const sceneName = typeof args.sceneName === "string" ? args.sceneName : `scenes/${stem}.tscn`;
      const assetRelPath = `assets/models/${filename}`;
      const patchRes = driver.applyPatch(
        project,
        {
          workspaceKind: "game",
          workspaceId,
          patchKind: "godot_project_patch",
          baseRevision: currentRev,
          summary: `Import GLB '${filename}' and generate '${sceneName}'`,
          payload: {
            registerAssets: [{ relativePath: assetRelPath, kind: "model_3d" }],
            registerScenes: [sceneName],
            writeFiles: [
              {
                relativePath: assetRelPath,
                content: glbBytes.toString("base64"),
                encoding: "base64",
              },
              {
                relativePath: sceneName,
                content: `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://${assetRelPath}" id="1"]\n\n[node name="${stem}" instance=ExtResource("1")]\n`,
              },
            ],
          },
        },
        { workspaceRootOverride: root },
      );
      if (!patchRes.ok) throw new Error(patchRes.conflict.message);
      return {
        data: {
          projectId,
          workspaceId,
          assetRelativePath: assetRelPath,
          scenePath: sceneName,
          revision: patchRes.newRevision,
          lint: validateGodotWorkspace(root),
        },
      };
    },

    godot_verify: async (args) => {
      const projectId = String(args.projectId ?? "");
      const workspaceId = String(args.workspaceId ?? "main");
      const check = String(args.check ?? "workspace_lint");
      const root = resolveGodotProjectRoot("godot_verify", projectId, workspaceId, args);
      if (check === "workspace_lint") {
        return { data: { check, root, result: validateGodotWorkspace(root) } };
      }
      const adapter = makeAdapter();
      const checkerId =
        check === "headless_check"
          ? "game.godot.headless_check"
          : check === "visual_capture"
            ? "game.godot.visual_capture"
            : check === "export_readiness"
              ? "game.godot.export_readiness"
              : (() => {
                  throw new Error(`Unknown godot_verify check '${check}'`);
                })();
      const temp = makeTempGameTaskContext(
        adapter,
        projectId,
        workspaceId,
        checkerId,
        args,
        "godot_check_report",
      );
      try {
        const result = await adapter.runCheck({
          checkerId,
          project: temp.project,
          task: temp.task,
          attempt: temp.context.attempt,
          workspaceRootOverride: root,
          params: args,
        });
        const inlineImages: Array<{ path: string; mimeType?: string }> = [];
        if (
          check === "visual_capture" &&
          result.verdict === "passed" &&
          args.returnImage !== false
        ) {
          const capturePath =
            typeof result.metrics?.capturePath === "string"
              ? result.metrics.capturePath
              : undefined;
          if (capturePath && fs.existsSync(capturePath)) {
            inlineImages.push({ path: capturePath, mimeType: "image/png" });
          }
        }
        return {
          data: { check, checkerId, result },
          ...(inlineImages.length ? { inlineImages } : {}),
        };
      } finally {
        fs.rmSync(temp.workDir, { recursive: true, force: true });
      }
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
              kind: (typeof args.kind === "string" ? args.kind : "other") as
                | "model_3d"
                | "image"
                | "video"
                | "audio"
                | "script"
                | "scene"
                | "shader"
                | "document"
                | "archive"
                | "other",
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
    close: () => store.close(),
  };
}

function toCallToolResult(outcome: GameToolOutcome): CallToolResult {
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

export function createGameMcpServer(options: GameServerOptions) {
  const ctx = createGameHandlers(options);
  const server = new McpServer(
    { name: "agentforge-game", version: "0.1.0" },
    {
      instructions:
        "Standalone Godot 4.x Game MCP (scaffolding, scene/script/shader authoring, GLB handoff import, honest headless/graphical/export verification, game prompt enrichment, and ideation). Style-neutral by default.",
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
    "game_env",
    "Inspect, probe, or configure game.plugins.json (godot, godot-export-templates) with Option B approval lock.",
    z.object({
      action: z.enum(["info", "registry", "probe_godot", "configure"]).default("info"),
      config: z.record(z.string(), z.unknown()).optional(),
      target: z.enum(["local", "base"]).optional(),
      approveEnable: z.boolean().optional(),
      reason: z.string().optional(),
    }),
  );
  register(
    "game_skills",
    "List or read Godot 4 built-in SKILL.md and references.",
    z.object({
      action: z.enum(["list", "read"]).default("list"),
      skillId: z.string().optional(),
      subPath: z.string().optional(),
    }),
  );
  register(
    "game_ideation",
    "Save, list, inspect, or select persisted game creative proposal bundles (CreativeProposalBundle).",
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
    "game_prompt",
    "Evaluate, compile, expand, save, or list GamePromptSpec specs with optional UserStylePack.",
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
    "godot_scaffold",
    "Scaffold a Godot 4.x config_version=5 project in the user's absolute projectDir with starter main.tscn and main.gd, and run workspace_lint.",
    z.object({
      projectId: z.string().optional(),
      projectDir: z
        .string()
        .optional()
        .describe(
          "User's absolute project working directory (required when using default repo dataRoot).",
        ),
      workspaceId: z.string().optional(),
      title: z.string().optional(),
      mainScene: z.string().optional(),
    }),
  );
  register(
    "godot_author",
    "Apply an atomic optimistic-locked godot_project_patch (write/delete .gd/.tscn/.tres/.gdshader, keyboard/mouse/joypad inputs, autoloads).",
    z.object({
      projectId: z.string().min(1),
      projectDir: z.string().optional(),
      workspaceId: z.string().optional(),
      baseRevision: z.number().int().positive().optional(),
      summary: z.string().optional(),
      mainScene: z.string().optional(),
      autoloads: z.record(z.string(), z.string()).optional(),
      inputActions: z.record(z.string(), z.array(z.string())).optional(),
      registerAssets: z.array(z.record(z.string(), z.unknown())).optional(),
      registerScenes: z.array(z.string()).optional(),
      registerScripts: z.array(z.string()).optional(),
      writeFiles: z.array(z.record(z.string(), z.unknown())).optional(),
      deleteFiles: z.array(z.string()).optional(),
    }),
  );
  register(
    "godot_import_asset",
    "Import a verified GLB (directly or from an agentforge.handoff.v1 bundle) into assets/models/ and generate its .tscn scene.",
    z.object({
      projectId: z.string().min(1),
      projectDir: z.string().optional(),
      workspaceId: z.string().optional(),
      glbPath: z.string().optional(),
      handoffBundlePath: z.string().optional(),
      sceneName: z.string().optional(),
      requirePassedChecks: z.boolean().optional(),
    }),
  );
  register(
    "godot_verify",
    "Run honest Godot verification (workspace_lint, headless_check, visual_capture, export_readiness). Never treats unavailable graphics as passed.",
    z.object({
      projectId: z.string().min(1),
      projectDir: z.string().optional(),
      workspaceId: z.string().optional(),
      check: z
        .enum(["workspace_lint", "headless_check", "visual_capture", "export_readiness"])
        .default("workspace_lint"),
      testScript: z.string().optional(),
      scene: z.string().optional(),
      returnImage: z.boolean().optional(),
    }),
  );
  register(
    "handoff_bundle",
    "Import or export an agentforge.handoff.v1 cross-domain asset bundle with SHA-256 verification.",
    z.object({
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
