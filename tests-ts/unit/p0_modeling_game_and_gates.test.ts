import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import { GameEngineRegistry } from "../../domains/game/src/engineRegistry.js";
import {
  GodotWorkspaceDriver,
  validateGodotWorkspace,
} from "../../domains/game/src/gameWorkspace.js";
import { buildDefaultPluginRegistry } from "../../domains/media/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import { QcVerifier } from "../../domains/media/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/media/src/video-code/renderer.js";
import { findModelingPreset } from "../../domains/modeling/src/modelingPresets.js";
import { embedMaterialBuffer } from "../../domains/modeling/src/modelMaterial.js";
import {
  CreationProjectSchema,
  CreativeProposalBundleSchema,
} from "../../platform/contracts/index.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Milestone 2A P0 fixes: Modeling, Game, Gates & Plan Templates", () => {
  it("textures 'Body' (not index-0 'Black') on phone.glb when bodyMaterialName is omitted", () => {
    const phonePath = path.join(repoRoot, "domains/modeling/presets/models/phone.glb");
    const phoneBuf = fs.readFileSync(phonePath);
    const mat = findModelingPreset(repoRoot, "materials", "brushed-metal");
    const embedded = embedMaterialBuffer(phoneBuf, repoRoot, mat, { label: "phone.glb" });
    const jsonLen = embedded.readUInt32LE(12);
    const doc = JSON.parse(embedded.subarray(20, 20 + jsonLen).toString("utf8")) as {
      materials: Array<{ name: string; pbrMetallicRoughness?: { baseColorTexture?: unknown } }>;
    };
    const textured = doc.materials
      .filter((m) => Boolean(m.pbrMetallicRoughness?.baseColorTexture))
      .map((m) => m.name);
    expect(textured).toEqual(["Body"]);
  });

  it("supports deleteFiles, mouse/joypad inputActions, missing-script lint, and godot->godot4 normalization", () => {
    const dataRoot = makeTmpDir("vc-game-p0-");
    const driver = new GodotWorkspaceDriver(dataRoot);
    const project = CreationProjectSchema.parse({
      id: "proj-game-p0",
      name: "Game P0 Test",
      goal: "Verify patch deletions and input actions",
      workspaceKinds: ["game"],
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    });
    const root = path.join(dataRoot, "creation-projects", project.id, "workspaces", "game", "main");
    driver.ensureWorkspace(project, "main", root);

    const writeRes = driver.applyPatch(project, {
      workspaceKind: "game",
      workspaceId: "main",
      patchKind: "godot_project_patch",
      baseRevision: 1,
      summary: "Seed scene, scripts, and mouse/joypad input bindings",
      payload: {
        mainScene: "scenes/main.tscn",
        registerScenes: ["scenes/main.tscn"],
        registerScripts: ["scripts/main.gd", "scripts/unused.gd"],
        inputActions: {
          fire: ["mouse_left", "joy_button_0", "Space"],
        },
        writeFiles: [
          {
            relativePath: "scenes/main.tscn",
            content:
              '[gd_scene format=3]\n[ext_resource type="Script" path="res://scripts/main.gd" id="1"]\n[node name="Main" type="Node3D"]\n',
          },
          { relativePath: "scripts/main.gd", content: "extends Node3D\n" },
          { relativePath: "scripts/unused.gd", content: "extends Node\n" },
        ],
      },
    });
    expect(writeRes.ok).toBe(true);
    const projectGodot = fs.readFileSync(path.join(root, "project.godot"), "utf8");
    expect(projectGodot).toContain("InputEventMouseButton");
    expect(projectGodot).toContain("InputEventJoypadButton");
    expect(projectGodot).toContain("InputEventKey");

    // Delete unused.gd cleanly via deleteFiles
    const delRes = driver.applyPatch(project, {
      workspaceKind: "game",
      workspaceId: "main",
      patchKind: "godot_project_patch",
      baseRevision: 2,
      summary: "Remove unused script",
      payload: { deleteFiles: ["scripts/unused.gd"] },
    });
    expect(delRes.ok).toBe(true);
    expect(fs.existsSync(path.join(root, "scripts/unused.gd"))).toBe(false);
    expect(validateGodotWorkspace(root).verdict).toBe("passed");

    // Deleting referenced main.gd manually must fail validateGodotWorkspace
    fs.rmSync(path.join(root, "scripts/main.gd"));
    const lintAfterMissing = validateGodotWorkspace(root);
    expect(lintAfterMissing.verdict).toBe("failed");
    expect(lintAfterMissing.summary).toContain("scripts/main.gd");

    // Engine registry normalizes toolId 'godot' -> engineId 'godot4'
    const engineReg = new GameEngineRegistry();
    expect(engineReg.normalizeEngineId("godot")).toBe("godot4");
  });

  it("ensures ALL 10 built-in plan templates reference only registered capabilities and propagates gate selections", () => {
    const dataRoot = makeTmpDir("vc-gates-p0-");
    const videoWorkspace = new VideoWorkspace(dataRoot);
    const config = buildDefaultPluginRegistry(repoRoot);
    const runtime = createDefaultPlatformRuntime({
      repoRoot,
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
      qcVerifier: new QcVerifier(videoWorkspace),
      getPluginRegistryConfig: () => config,
    });
    try {
      const registeredCaps = new Set(runtime.adapters.listCapabilities().map((c) => c.capability));
      registeredCaps.add("workflow.decision_gate");
      for (const tpl of BUILT_IN_PLAN_TEMPLATES) {
        for (const task of tpl.tasks) {
          expect(
            registeredCaps.has(task.capability),
            `Template '${tpl.id}' task '${task.id}' capability '${task.capability}' must be registered`,
          ).toBe(true);
        }
      }

      // Check videoProviders disabled fallback to plate_animated + promptPacks + proposals_bundle
      const project = runtime.store.saveCreationProject(
        CreationProjectSchema.parse({
          id: "proj-diffusion-fallback",
          name: "Diffusion Fallback Project",
          goal: "Verify gate propagation and plate_animated fallback",
          workspaceKinds: ["video"],
          creationMode: "guided_debug",
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        }),
      );
      const bundle = CreativeProposalBundleSchema.parse({
        domain: "video",
        briefSummary: "Three creative video proposals",
        recommendedProposalId: "p-b",
        comparisonSummary: "Distinct aesthetics and editing rhythms",
        proposals: [
          {
            id: "p-a",
            title: "Option A",
            styleDirection: "Clean botanical ink diagram aesthetic",
            flowStructure: ["Opening hook", "Detail closeup", "Resolution"],
            differentiators: ["Ink texture", "Minimal pacing"],
            toolingAndAssets: ["remotion"],
            tradeoffs: "Lower photorealism",
          },
          {
            id: "p-b",
            title: "Option B",
            styleDirection: "Warm tungsten macro product cinematography",
            flowStructure: ["Cold open", "Macro sweep", "CTA card"],
            differentiators: ["Warm rim light", "Dynamic dolly"],
            toolingAndAssets: ["remotion", "blender"],
            tradeoffs: "Longer render time",
          },
          {
            id: "p-c",
            title: "Option C",
            styleDirection: "High-contrast kinetic Swiss poster typography",
            flowStructure: ["Title smash", "Rhythmic beat cut", "Logo lockup"],
            differentiators: ["Bold grid", "Fast beat cuts"],
            toolingAndAssets: ["remotion"],
            tradeoffs: "Text-heavy framing",
          },
        ],
      });
      runtime.store.saveProposalBundle({ projectId: project.id, bundle });

      const created = runtime.planService.createPlan({
        projectId: project.id,
        title: "Gate Propagation Test",
        creationMode: "direct_generate",
        tasks: [
          {
            id: "t0-ideation",
            title: "Choose proposal",
            objective: "Select a proposal",
            workspaceKind: "video",
            capability: "workflow.decision_gate",
            nodeTypeId: "node.ideation.proposals",
            dependsOn: [],
            outputSpec: { kind: "proposal_selection" },
          },
          {
            id: "t1-video-provider",
            title: "Select video provider",
            objective: "Pick enabled video provider or fallback",
            workspaceKind: "video",
            capability: "workflow.decision_gate",
            nodeTypeId: "node.video.select_video_provider",
            dependsOn: ["t0-ideation"],
            outputSpec: { kind: "provider_selection" },
          },
          {
            id: "t2-downstream",
            title: "Downstream shot",
            objective: "Consume gate selections",
            workspaceKind: "video",
            capability: "video.render_still",
            dependsOn: ["t0-ideation", "t1-video-provider"],
            outputSpec: { kind: "image_png" },
          },
        ],
      });

      (runtime.coordinator as any).scheduler.schedulePlanTick(created.plan.id);
      const t0 = runtime.store.getTask(created.plan.id, "t0-ideation")!;
      const t1 = runtime.store.getTask(created.plan.id, "t1-video-provider")!;
      const t2 = runtime.store.getTask(created.plan.id, "t2-downstream")!;

      expect(t0.status).toBe("succeeded");
      expect(t0.controlGate?.selectedOptionIds).toEqual(["p-b"]);
      expect(t1.status).toBe("succeeded");
      expect(t1.controlGate?.selectedOptionIds).toEqual(["plate_animated"]);
      expect(t2.parameters.selectedProposalId).toBe("p-b");
      expect(t2.parameters.fallbackRoute).toBe("plate_animated");
    } finally {
      void runtime.close();
    }
  });
});
