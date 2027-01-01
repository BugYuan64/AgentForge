import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createControlMcpServer } from "../../adapters/controlMcp.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { loadOrCreatePluginRegistry } from "../../domains/video/src/shared/pluginRegistry.js";
import { ResourceDisabledError } from "../../platform/config/runtimeContext.js";
import {
  CREATION_MODE_ADVISORY,
  ENGINE_SELECTION_POLICY,
  WorkflowNodeEnableApprovalError,
} from "../../platform/contracts/index.js";
import {
  WORKFLOW_DECISION_GATE_CAPABILITY,
  WorkflowNodeRegistry,
} from "../../platform/orchestration/index.js";
import { UnifiedResourceRegistryFileSchema } from "../../platform/resources/contracts.js";

const REPO_ROOT = process.cwd();
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-b1-wf-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ text?: string }> } | undefined)?.content;
  const first = content?.[0];
  return JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
}

afterEach(() => {
  loadOrCreatePluginRegistry(REPO_ROOT, undefined, { skipProbes: true });
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch 1: Extensible WorkflowNodeRegistry & Dual Creation Modes", () => {
  it("supports extensible local overrides and enforces Option B approval lock + audit log on node enable changes", () => {
    const root = makeTempDir();
    const auditRoot = path.join(root, "data");
    const registry = new WorkflowNodeRegistry({ repoRoot: root, dataRoot: auditRoot });

    // Built-in catalog covers all domains and includes controllable decision gates.
    const allNodes = registry.list();
    expect(allNodes.some((n) => n.id === "node.ideation.proposals" && n.controllable)).toBe(true);
    expect(allNodes.some((n) => n.id === "node.game.select_engine" && n.controllable)).toBe(true);
    expect(registry.list({ domain: "game", controllableOnly: true }).map((n) => n.id)).toContain(
      "node.game.select_engine",
    );

    // Adding a disabled custom node works without approval.
    const addedDisabled = registry.patchLocalOverrides({
      nodes: [
        {
          id: "node.custom.shader_gate",
          name: "Custom Shader Review Gate",
          description: "Optional user-defined workflow node.",
          domain: "video",
          stage: "preview",
          enabled: false,
          kind: "decision_gate",
          controllable: true,
          capability: WORKFLOW_DECISION_GATE_CAPABILITY,
          controlGate: {
            optionSource: "custom_choices",
            selectionCardinality: "single",
            autoStrategy: "use_default_option",
            defaultOptions: [{ id: "warm-film", label: "Warm Film LUT", recommended: true }],
          },
        },
      ],
      auditRoot,
    });
    expect(addedDisabled.nodes.some((n) => n.id === "node.custom.shader_gate" && !n.enabled)).toBe(
      true,
    );

    // Unapproved toggle (false -> true) throws WorkflowNodeEnableApprovalError and does not mutate file.
    const beforeFile = fs.readFileSync(registry.resolveLocalOverridePath(), "utf8");
    let caught: unknown;
    try {
      registry.patchLocalOverrides({
        overrides: [{ id: "node.custom.shader_gate", enabled: true }],
        auditRoot,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WorkflowNodeEnableApprovalError);
    const err = caught as WorkflowNodeEnableApprovalError;
    expect(err.code).toBe("RESOURCE_ENABLE_APPROVAL_REQUIRED");
    expect(err.pendingApproval).toEqual([
      {
        category: "workflowNodes",
        id: "node.custom.shader_gate",
        action: "toggled",
        previousEnabled: false,
        requestedEnabled: true,
      },
    ]);
    expect(fs.readFileSync(registry.resolveLocalOverridePath(), "utf8")).toBe(beforeFile);

    // Explicit user approval writes agentforge.workflows.local.json and appends audit JSONL.
    registry.patchLocalOverrides({
      overrides: [{ id: "node.custom.shader_gate", enabled: true }],
      userApprovedEnableToggle: true,
      approvalNote: "User approved enabling custom shader review gate",
      auditRoot,
    });
    expect(registry.get("node.custom.shader_gate")?.enabled).toBe(true);

    // Reloading into a fresh registry instance preserves the local override cleanly.
    const reloaded = new WorkflowNodeRegistry({ repoRoot: root, dataRoot: auditRoot });
    expect(reloaded.get("node.custom.shader_gate")?.enabled).toBe(true);

    const auditLines = fs
      .readFileSync(path.join(auditRoot, "registry-audit.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/);
    expect(auditLines).toHaveLength(1);
    const auditRecord = JSON.parse(auditLines[0]!) as Record<string, unknown>;
    expect(auditRecord.category).toBe("workflowNodes");
    expect(auditRecord.id).toBe("node.custom.shader_gate");
    expect(auditRecord.nextEnabled).toBe(true);

    // Disabled workflow node cannot be hydrated into a plan task.
    registry.patchLocalOverrides({
      overrides: [{ id: "node.custom.shader_gate", enabled: false }],
      userApprovedEnableToggle: true,
      approvalNote: "User disabled custom shader gate for test",
      auditRoot,
    });
    expect(() =>
      registry.hydrateTaskControlGate({
        id: "t-disabled",
        title: "Disabled node",
        objective: "Should fail",
        workspaceKind: "video",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.custom.shader_gate",
        inputArtifacts: [],
        parameters: {},
        dependsOn: [],
        outputSpec: { kind: "decision", autoAccept: false, description: "" },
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
      }),
    ).toThrow(ResourceDisabledError);
  });

  it("pauses at every controllable gate in guided_debug (even with 1 enabled engine - Option A), rejects disabled picks, and auto-resolves in direct_generate", async () => {
    const root = makeTempDir();
    const dataRoot = path.join(root, "data");
    const cfgRelativePath = "resources/registry/agentforge.resources.json";
    const configPath = path.join(root, cfgRelativePath);
    const cfg = UnifiedResourceRegistryFileSchema.parse(
      JSON.parse(fs.readFileSync(path.join(REPO_ROOT, cfgRelativePath), "utf8")),
    );
    // Enable Godot as the sole game engine for the guided selection gate.
    cfg.resources = cfg.resources.map((resource) =>
      resource.id === "godot"
        ? { ...resource, enabled: true }
        : resource.id === "web-h5-runtime"
          ? { ...resource, enabled: false }
          : resource,
    );
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");

    const { server } = createControlMcpServer({
      repoRoot: REPO_ROOT,
      dataRoot,
      pluginsConfigPath: configPath,
    });
    const media = createMediaMcpServer({
      repoRoot: REPO_ROOT,
      dataRoot,
      legacyPluginsConfigPath: configPath,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "b1-modes-client", version: "1.0.0" });
    const [mediaClientTransport, mediaServerTransport] = InMemoryTransport.createLinkedPair();
    const mediaClient = new Client({ name: "b1-media-client", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
      media.server.connect(mediaServerTransport),
      mediaClient.connect(mediaClientTransport),
    ]);
    try {
      // 1. platform_capabilities exposes creationModes, engineSelectionPolicy, gameEngines, and workflowNodes.
      const capRes = await client.callTool({
        name: "platform_capabilities",
        arguments: { workspaceKind: "game", includeWorkflowNodes: true },
      });
      expect(capRes.isError).not.toBe(true);
      const caps = parseToolJson(capRes);
      expect(caps.creationModes).toEqual(["direct_generate", "guided_debug"]);
      expect(caps.engineSelectionPolicy).toBe(ENGINE_SELECTION_POLICY);
      expect((caps.gameEngines as Array<{ engineId: string; enabled: boolean }>)[0]).toMatchObject({
        engineId: "godot4",
        enabled: true,
      });
      expect(
        (caps.workflowNodes as Array<{ id: string }>).some(
          (n) => n.id === "node.game.select_engine",
        ),
      ).toBe(true);

      // 2. Resource videocreator://workflow-nodes is readable.
      const nodesRes = await client.readResource({ uri: "videocreator://workflow-nodes" });
      const nodesJson = JSON.parse(
        ((nodesRes.contents as Array<{ text: string }>)[0] ?? { text: "{}" }).text,
      ) as { nodes: Array<{ id: string }> };
      expect(nodesJson.nodes.some((n) => n.id === "node.ideation.proposals")).toBe(true);

      // 3. Omitting creationMode on creation_project and create_project emits creationModeAdvisory.
      const omittedRes = await client.callTool({
        name: "creation_project",
        arguments: {
          action: "create",
          name: "No Mode Project",
          goal: "Check advisory",
          workspaceKinds: ["game"],
        },
      });
      expect(parseToolJson(omittedRes).creationModeAdvisory).toBe(CREATION_MODE_ADVISORY);

      const videoOmittedRes = await mediaClient.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "vid-no-mode",
          name: "No Mode Video",
          templateId: "tpl-product-promo",
        },
      });
      expect(parseToolJson(videoOmittedRes).creationModeAdvisory).toBe(CREATION_MODE_ADVISORY);

      // 4. GUIDED_DEBUG mode: pauses at node.game.select_engine even though ONLY 1 engine (godot4) is enabled (Option A)!
      const guidedProjRes = await client.callTool({
        name: "creation_project",
        arguments: {
          action: "create",
          projectId: "proj-guided-game",
          name: "Guided Game",
          goal: "Build a guided game slice",
          workspaceKinds: ["game"],
          creationMode: "guided_debug",
        },
      });
      expect(guidedProjRes.isError).not.toBe(true);
      expect(parseToolJson(guidedProjRes).creationModeAdvisory).toBeUndefined();

      const guidedPlanRes = await client.callTool({
        name: "plan_manage",
        arguments: {
          action: "create",
          projectId: "proj-guided-game",
          planId: "plan-guided",
          title: "Guided Game Plan",
          tasks: [
            {
              id: "gate-engine",
              title: "Choose Game Engine",
              objective: "Confirm single enabled game engine with user",
              workspaceKind: "game",
              capability: WORKFLOW_DECISION_GATE_CAPABILITY,
              nodeTypeId: "node.game.select_engine",
              outputSpec: { kind: "engine_selection" },
            },
            {
              id: "gate-image",
              title: "Choose Image Provider",
              objective: "Confirm image provider",
              workspaceKind: "game",
              capability: WORKFLOW_DECISION_GATE_CAPABILITY,
              nodeTypeId: "node.image.select_provider",
              dependsOn: ["gate-engine"],
              outputSpec: { kind: "provider_selection" },
            },
            {
              id: "task-scaffold",
              title: "Scaffold Godot 4 Workspace",
              objective: "Create starter Godot 4 project",
              workspaceKind: "game",
              capability: "game.godot.scaffold",
              nodeTypeId: "node.game.scaffold",
              dependsOn: ["gate-image"],
              outputSpec: { kind: "godot_scene_manifest" },
            },
          ],
        },
      });
      expect(guidedPlanRes.isError).not.toBe(true);

      // Run until settled -> MUST pause at gate-engine with godot4 as the single enabled option!
      const pause1Res = await client.callTool({
        name: "run_control",
        arguments: { action: "run_until_settled", planId: "plan-guided", timeoutMs: 15000 },
      });
      expect(pause1Res.isError).not.toBe(true);
      const pause1 = parseToolJson(pause1Res);
      expect((pause1.plan as { status: string }).status).toBe("paused");

      const status1Res = await client.callTool({
        name: "run_control",
        arguments: { action: "status", planId: "plan-guided" },
      });
      const status1 = parseToolJson(status1Res);
      const pending1 = status1.pendingDecisionGates as Array<{
        taskId: string;
        readiness: string;
        options: Array<{ id: string }>;
      }>;
      const readyGates1 = pending1.filter((g) => g.readiness === "ready");
      expect(readyGates1).toHaveLength(1);
      expect(readyGates1[0]?.taskId).toBe("gate-engine");
      expect(readyGates1[0]?.options.map((o) => o.id)).toEqual(["godot4"]);
      expect(pending1.some((g) => g.taskId === "gate-image" && g.readiness === "waiting")).toBe(
        true,
      );

      // Resolve gate-engine -> advances and pauses at gate-image!
      const resolveEngineRes = await client.callTool({
        name: "plan_manage",
        arguments: {
          action: "resolve_gate",
          planId: "plan-guided",
          taskId: "gate-engine",
          selectedOptionIds: ["godot4"],
          userNotes: "Confirmed Godot 4",
        },
      });
      expect(resolveEngineRes.isError).not.toBe(true);

      const pause2Res = await client.callTool({
        name: "run_control",
        arguments: { action: "run_until_settled", planId: "plan-guided", timeoutMs: 15000 },
      });
      expect((parseToolJson(pause2Res).plan as { status: string }).status).toBe("paused");

      // Selecting disabled comfyui-mcp MUST be rejected with RESOURCE_DISABLED!
      const blockedPickRes = await client.callTool({
        name: "plan_manage",
        arguments: {
          action: "resolve_gate",
          planId: "plan-guided",
          taskId: "gate-image",
          selectedOptionIds: ["comfyui-mcp"],
        },
      });
      expect(blockedPickRes.isError).toBe(true);
      expect(parseToolJson(blockedPickRes).code).toBe("RESOURCE_DISABLED");

      // Selecting enabled external-brain-image-gen succeeds, and downstream scaffold completes!
      const resolveImageRes = await client.callTool({
        name: "plan_manage",
        arguments: {
          action: "resolve_gate",
          planId: "plan-guided",
          taskId: "gate-image",
          selectedOptionIds: ["external-brain-image-gen"],
        },
      });
      expect(resolveImageRes.isError).not.toBe(true);

      const finishedGuidedRes = await client.callTool({
        name: "run_control",
        arguments: { action: "run_until_settled", planId: "plan-guided", timeoutMs: 20000 },
      });
      expect(finishedGuidedRes.isError).not.toBe(true);
      const finishedGuided = parseToolJson(finishedGuidedRes);
      expect((finishedGuided.plan as { status: string }).status).toBe("completed");
      expect(
        (finishedGuided.tasks as Array<{ id: string; status: string }>).every(
          (t) => t.status === "succeeded",
        ),
      ).toBe(true);

      // 5. DIRECT_GENERATE mode: identical plan auto-resolves every controllable gate without pausing!
      await client.callTool({
        name: "creation_project",
        arguments: {
          action: "create",
          projectId: "proj-direct-game",
          name: "Direct Game",
          goal: "Auto-generate a Godot slice",
          workspaceKinds: ["game"],
          creationMode: "direct_generate",
        },
      });
      await client.callTool({
        name: "plan_manage",
        arguments: {
          action: "create",
          projectId: "proj-direct-game",
          planId: "plan-direct",
          title: "Direct Game Plan",
          tasks: [
            {
              id: "gate-proposals",
              title: "Ideate Proposals",
              objective: "Auto-pick recommended proposal",
              workspaceKind: "game",
              capability: WORKFLOW_DECISION_GATE_CAPABILITY,
              nodeTypeId: "node.ideation.proposals",
              outputSpec: { kind: "proposal_selection" },
            },
            {
              id: "gate-engine",
              title: "Select Game Engine",
              objective: "Auto-select highest priority enabled engine",
              workspaceKind: "game",
              capability: WORKFLOW_DECISION_GATE_CAPABILITY,
              nodeTypeId: "node.game.select_engine",
              dependsOn: ["gate-proposals"],
              outputSpec: { kind: "engine_selection" },
            },
            {
              id: "task-scaffold",
              title: "Scaffold Godot 4 Workspace",
              objective: "Create starter Godot 4 project",
              workspaceKind: "game",
              capability: "game.godot.scaffold",
              nodeTypeId: "node.game.scaffold",
              dependsOn: ["gate-engine"],
              outputSpec: { kind: "godot_scene_manifest" },
            },
          ],
        },
      });

      const directSettledRes = await client.callTool({
        name: "run_control",
        arguments: { action: "run_until_settled", planId: "plan-direct", timeoutMs: 20000 },
      });
      expect(directSettledRes.isError).not.toBe(true);
      const directSettled = parseToolJson(directSettledRes);
      expect((directSettled.plan as { status: string }).status).toBe("completed");
      const directTasks = directSettled.tasks as Array<{
        id: string;
        status: string;
        controlGate?: { status: string; selectedOptionIds: string[] };
      }>;
      expect(directTasks.find((t) => t.id === "gate-proposals")?.controlGate?.status).toBe(
        "auto_resolved",
      );
      expect(directTasks.find((t) => t.id === "gate-engine")?.controlGate?.status).toBe(
        "auto_resolved",
      );
      expect(
        directTasks.find((t) => t.id === "gate-engine")?.controlGate?.selectedOptionIds,
      ).toEqual(["godot4"]);
      expect(directTasks.find((t) => t.id === "task-scaffold")?.status).toBe("succeeded");
    } finally {
      await mediaClient.close();
      await media.server.close();
      await client.close();
      await server.close();
    }
  }, 120_000);
});
