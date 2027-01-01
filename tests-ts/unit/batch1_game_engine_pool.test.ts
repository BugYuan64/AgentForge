import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDefaultGameEngineRegistry,
  createDefaultPlatformRuntime,
  type GameEngineModule,
  type GameEngineWorkspaceDriver,
  godot4ResourceSets,
} from "../../adapters/index.js";
import {
  buildDefaultPluginRegistry,
  listGameEngineSummaries,
  loadOrCreatePluginRegistry,
  migratePluginRegistryV2ToV3,
  probePluginRegistry,
  syncActiveToolchain,
} from "../../domains/video/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { runPreflightCheck } from "../../domains/video/src/workers/preflight.js";
import { ResourceDisabledError } from "../../platform/config/runtimeContext.js";
import {
  type CreationProject,
  type DomainAdapter,
  type DomainPatchOperation,
  type DomainPatchResult,
  ENGINE_SELECTION_POLICY,
  type ResourceSet,
  type WorkspaceRef,
} from "../../platform/contracts/index.js";

import { pluginRegistryToUnifiedResources } from "../../platform/resources/migration.js";

const REPO_ROOT = process.cwd();
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-b1-game-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  loadOrCreatePluginRegistry(REPO_ROOT, undefined, { skipProbes: true });
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMockSecondEngineModule(): GameEngineModule {
  const resourceSets = (): ResourceSet[] => [
    {
      id: "game.mock2d.scaffold",
      name: "Mock2D scaffold",
      description: "Independent resource set for a second registered game engine.",
      capability: "game.mock2d.scaffold",
      workspaceKind: "game",
      providers: [
        {
          id: "mock2d-scaffold",
          resourceSetId: "game.mock2d.scaffold",
          name: "Mock2D scaffold provider",
          description: "Creates an isolated mock2d workspace.",
          kind: "adapter",
          adapterId: "game-mock2d",
          features: ["mock2d", "2d", "scaffold"],
          outputKinds: ["mock2d_manifest"],
          requiredTools: [],
          optionalTools: [],
          priority: 100,
          estimatedCost: "low",
          enabled: true,
          notes: "",
        },
      ],
    },
  ];

  const createWorkspaceDriver = (dataRoot: string): GameEngineWorkspaceDriver => ({
    engineId: "mock2d",
    toolId: "mock2d-engine",
    patchKinds: ["mock2d_project_patch"],
    ensureWorkspace(project: CreationProject, workspaceId: string, root: string): WorkspaceRef {
      fs.mkdirSync(root, { recursive: true });
      const wsFile = path.join(root, "workspace.json");
      if (!fs.existsSync(wsFile)) {
        fs.writeFileSync(
          wsFile,
          JSON.stringify({ schemaVersion: 1, workspaceId, engine: "mock2d", revision: 1 }, null, 2),
          "utf8",
        );
      }
      return {
        kind: "game",
        workspaceId,
        rootRelativePath: path.relative(dataRoot, root).replaceAll("\\", "/"),
        revision: 1,
        metadata: { engine: "mock2d", projectId: project.id },
      };
    },
    readRevision(_project, _workspaceId, root): number {
      const wsFile = path.join(root, "workspace.json");
      if (!fs.existsSync(wsFile)) return 1;
      return (JSON.parse(fs.readFileSync(wsFile, "utf8")) as { revision?: number }).revision ?? 1;
    },
    applyPatch(_project, operation: DomainPatchOperation, options): DomainPatchResult {
      const root = options?.workspaceRootOverride ?? path.join(dataRoot, operation.workspaceId);
      fs.mkdirSync(root, { recursive: true });
      const wsFile = path.join(root, "workspace.json");
      const current = fs.existsSync(wsFile)
        ? (JSON.parse(fs.readFileSync(wsFile, "utf8")) as { revision: number })
        : { revision: 1 };
      const nextRev = current.revision + 1;
      fs.writeFileSync(
        wsFile,
        JSON.stringify(
          {
            schemaVersion: 1,
            workspaceId: operation.workspaceId,
            engine: "mock2d",
            revision: nextRev,
          },
          null,
          2,
        ),
        "utf8",
      );
      return {
        ok: true,
        workspaceKind: "game",
        workspaceId: operation.workspaceId,
        newRevision: nextRev,
        changedPaths: ["workspace.json"],
        summary: "Applied mock2d patch",
      };
    },
  });

  const createAdapter = (): DomainAdapter => ({
    id: "game-mock2d",
    workspaceKind: "game",
    probe: () => ({
      adapterId: "game-mock2d",
      workspaceKind: "game",
      available: true,
      tools: [
        { toolId: "mock2d-engine", available: true, required: false, detail: "Mock2D ready" },
      ],
      capabilities: [
        {
          capability: "game.mock2d.scaffold",
          adapterId: "game-mock2d",
          workspaceKind: "game",
          description: "Scaffold mock2d workspace",
          outputKinds: ["mock2d_manifest"],
          requiredTools: [],
          optionalTools: [],
          supportsWorkers: false,
          mutatesWorkspace: true,
          requiredWriteClaims: [],
        },
      ],
      notes: "Mock2D independent engine",
    }),
    capabilities: () => [
      {
        capability: "game.mock2d.scaffold",
        adapterId: "game-mock2d",
        workspaceKind: "game",
        description: "Scaffold mock2d workspace",
        outputKinds: ["mock2d_manifest"],
        requiredTools: [],
        optionalTools: [],
        supportsWorkers: false,
        mutatesWorkspace: true,
        requiredWriteClaims: [],
      },
    ],
    executeTask: async () => ({
      submission: {
        attemptId: "att-mock",
        taskId: "task-mock",
        summary: "ok",
        outputs: [],
        patches: [],
        selfChecks: [],
      },
      logs: "ok",
    }),
  });

  return {
    engineId: "mock2d",
    toolId: "mock2d-engine",
    name: "Mock 2D Engine",
    adapterId: "game-mock2d",
    skillId: "game-mock2d",
    addonToolIds: [],
    planTemplateIds: [],
    notes: "Synthetic test engine proving zero-invasive multi-engine extensibility.",
    createAdapter,
    createResourceSets: resourceSets,
    createWorkspaceDriver,
  };
}

describe("Batch 1: Extensible Game Engine Pool & Independent Routing", () => {
  it("separates primary game_engine from game_engine_addon and cascades parent disabled state", async () => {
    const root = makeTempDir();
    const configPath = path.join(root, "resources/registry/agentforge.resources.json");
    const migrated = migratePluginRegistryV2ToV3({
      schemaVersion: 2,
      tools: [
        { id: "godot", name: "Godot", category: "game_engine", enabled: false, command: "godot" },
        {
          id: "godot-export-templates",
          name: "Godot Templates",
          category: "game_engine",
          enabled: true,
          command: root,
        },
      ],
    });
    const godot = migrated.gameTools.find((t) => t.id === "godot");
    const addon = migrated.gameTools.find((t) => t.id === "godot-export-templates");
    expect(godot?.category).toBe("game_engine");
    expect(godot?.engineId).toBe("godot4");
    expect(addon?.category).toBe("game_engine_addon");
    expect(addon?.parentToolId).toBe("godot");

    // Parent disabled cascades to addon in probes, summary, toolchain sync, and preflight.
    const probes = probePluginRegistry(REPO_ROOT, migrated);
    const addonProbe = probes.find((p) => p.id === "godot-export-templates");
    expect(addonProbe?.status).toBe("disabled");
    expect(addonProbe?.available).toBe(false);

    const summary = listGameEngineSummaries(migrated, probes);
    expect(summary.engineSelectionPolicy).toBe(ENGINE_SELECTION_POLICY);
    expect(summary.engines).toHaveLength(1);
    expect(summary.engines[0]?.engineId).toBe("godot4");
    expect(summary.engines[0]?.addonToolIds).toEqual(["godot-export-templates"]);
    expect(summary.engines[0]?.enabled).toBe(false);

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      JSON.stringify(pluginRegistryToUnifiedResources(migrated), null, 2),
      "utf8",
    );
    const preflight = await runPreflightCheck({
      repoRoot: REPO_ROOT,
      pluginsConfigPath: configPath,
      targets: ["godot", "godot-export-templates"],
    });
    expect(preflight.results.find((r) => r.target === "godot")?.status).toBe("disabled");
    expect(preflight.results.find((r) => r.target === "godot")?.latencyMs).toBe(0);
    expect(preflight.results.find((r) => r.target === "godot-export-templates")?.status).toBe(
      "disabled",
    );
    expect(preflight.results.find((r) => r.target === "godot-export-templates")?.latencyMs).toBe(0);
  });

  it("blocks ALL Godot capabilities (including pure-file scaffold and patches) when godot.enabled=false", async () => {
    const root = makeTempDir();
    const dataRoot = path.join(root, "data");
    const cfg = buildDefaultPluginRegistry(REPO_ROOT);
    cfg.gameTools = cfg.gameTools.map((t) => (t.id === "godot" ? { ...t, enabled: false } : t));
    syncActiveToolchain(cfg, REPO_ROOT);

    const ws = new VideoWorkspace(dataRoot);
    const runtime = createDefaultPlatformRuntime({
      repoRoot: REPO_ROOT,
      dataRoot,
      videoWorkspace: ws,
      renderer: new VideoRenderer(ws, { repoRoot: REPO_ROOT }),
      qcVerifier: new QcVerifier(ws),
      getPluginRegistryConfig: () => cfg,
    });
    try {
      expect(runtime.listGameEngines()[0]?.enabled).toBe(false);
      const godotAdapter = runtime.adapters.get("game-godot")!;
      await expect(
        godotAdapter.executeTask({
          repoRoot: REPO_ROOT,
          dataRoot,
          project: {
            schemaVersion: 1,
            id: "proj-disabled-godot",
            name: "Disabled Godot",
            goal: "Test block",
            workspaceKinds: ["game"],
            workspaceRefs: [],
            deliverables: [],
            planRefs: [],
            revision: 1,
            status: "active",
            metadata: {},
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          task: {
            id: "t1",
            planId: "plan-1",
            projectId: "proj-disabled-godot",
            planRevision: 1,
            title: "Scaffold",
            objective: "Scaffold",
            workspaceKind: "game",
            capability: "game.godot.scaffold",
            inputArtifacts: [],
            parameters: {},
            dependsOn: [],
            outputSpec: { kind: "godot_scene_manifest", autoAccept: false, description: "" },
            writeClaims: [],
            executorPolicy: {
              mode: "adapter",
              requiredFeatures: [],
              preferredProviders: [],
              allowFallback: true,
              skills: [],
              mcps: [],
              requiredTools: [],
            },
            checks: [],
            budget: { timeoutSec: 60, maxAttempts: 1 },
            status: "running",
            attemptCount: 1,
            outputArtifactIds: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          attempt: {
            attemptId: "att-1",
            planId: "plan-1",
            taskId: "t1",
            projectId: "proj-disabled-godot",
            planRevision: 1,
            attemptNumber: 1,
            executorId: "game-godot",
            ownerId: "test",
            status: "running",
            summary: "",
            selectionReasons: [],
            stagingDir: path.join(root, "staging"),
            inputHashes: {},
            outputArtifactIds: [],
            checkIds: [],
            startedAt: new Date().toISOString(),
          },
          workDir: root,
          inputsDir: path.join(root, "inputs"),
          stagingDir: path.join(root, "staging"),
          inputArtifacts: {},
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(ResourceDisabledError);

      // Workspace router also rejects mutating patches when godot is disabled.
      const router = createDefaultGameEngineRegistry().createWorkspaceRouter(dataRoot);
      const dummyProject: CreationProject = {
        schemaVersion: 1,
        id: "proj-disabled-godot",
        name: "Disabled Godot",
        goal: "Test block",
        workspaceKinds: ["game"],
        workspaceRefs: [
          {
            kind: "game",
            workspaceId: "game-main",
            rootRelativePath: "creation-projects/proj-disabled-godot/workspaces/game/game-main",
            revision: 1,
            metadata: { engine: "godot4" },
          },
        ],
        deliverables: [],
        planRefs: [],
        revision: 1,
        status: "active",
        metadata: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      expect(() =>
        router.applyPatch(dummyProject, {
          workspaceKind: "game",
          workspaceId: "game-main",
          patchKind: "godot_project_patch",
          baseRevision: 1,
          payload: { writeFiles: [{ relativePath: "scripts/a.gd", content: "extends Node\n" }] },
          summary: "Should fail when disabled",
        }),
      ).toThrow(ResourceDisabledError);
    } finally {
      await runtime.close();
    }
  });

  it("supports registering a second independent game engine with isolated resource sets and anti-cross-contamination lock", async () => {
    const root = makeTempDir();
    const dataRoot = path.join(root, "data");
    const cfg = buildDefaultPluginRegistry(REPO_ROOT);
    cfg.gameTools = cfg.gameTools.map((t) => (t.id === "godot" ? { ...t, enabled: true } : t));
    syncActiveToolchain(cfg, REPO_ROOT);

    const registry = createDefaultGameEngineRegistry();
    registry.register(createMockSecondEngineModule());

    // Independent resource set namespaces do not collide.
    expect(godot4ResourceSets().map((s) => s.id)).toEqual([
      "game.godot.scaffold",
      "game.godot.import_asset",
      "game.godot.write_script",
      "game.godot.author_scene",
      "game.godot.logic_check",
      "game.godot.visual_capture",
      "game.godot.capture_sheet",
      "game.godot.batch_check",
      "game.godot.visual_review",
      "game.godot.export",
      "game.godot.report",
    ]);
    expect(registry.listResourceSets().map((s) => s.id)).toContain("game.mock2d.scaffold");
    expect(registry.describeEngines().map((e) => e.engineId)).toEqual([
      "godot4",
      "web_h5",
      "mock2d",
    ]);

    const router = registry.createWorkspaceRouter(dataRoot);
    const project: CreationProject = {
      schemaVersion: 1,
      id: "proj-multi-engine",
      name: "Multi Engine Isolation",
      goal: "Verify workspace lock",
      workspaceKinds: ["game"],
      workspaceRefs: [],
      deliverables: [],
      planRefs: [],
      revision: 1,
      status: "active",
      metadata: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    // Lock ws-godot to godot4 and ws-mock2d to mock2d independently.
    const godotRef = router.ensureWorkspace(project, "ws-godot", { engine: "godot4" });
    const mockRef = router.ensureWorkspace(project, "ws-mock2d", { engine: "mock2d" });
    project.workspaceRefs.push(godotRef, mockRef);

    // Cross-engine patch against godot4-locked workspace is rejected with scope_violation!
    const crossPatch = router.applyPatch(project, {
      workspaceKind: "game",
      workspaceId: "ws-godot",
      patchKind: "mock2d_project_patch",
      baseRevision: 1,
      payload: { engine: "mock2d" },
      summary: "Cross-engine contamination attempt",
    });
    expect(crossPatch.ok).toBe(false);
    if (!crossPatch.ok) {
      expect(crossPatch.conflict.code).toBe("scope_violation");
    }

    // Matching patch against mock2d-locked workspace succeeds cleanly!
    const validMockPatch = router.applyPatch(project, {
      workspaceKind: "game",
      workspaceId: "ws-mock2d",
      patchKind: "mock2d_project_patch",
      baseRevision: 1,
      payload: { engine: "mock2d" },
      summary: "Valid mock2d patch",
    });
    expect(validMockPatch.ok).toBe(true);
    if (validMockPatch.ok) {
      expect(validMockPatch.newRevision).toBe(2);
    }
  });
});
