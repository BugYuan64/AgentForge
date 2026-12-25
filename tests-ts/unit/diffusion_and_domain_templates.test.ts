import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateTaskDag } from "../../platform/orchestration/planService.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";
import { BUILT_IN_WORKFLOW_NODES } from "../../platform/orchestration/workflowNodeRegistry.js";
import { discoverDomainSkills } from "../../platform/skills/loader.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const templates = new Map(BUILT_IN_PLAN_TEMPLATES.map((template) => [template.id, template]));
const nodeIds = new Set(BUILT_IN_WORKFLOW_NODES.map((node) => node.id));
const styleSkills = new Set(
  discoverDomainSkills([
    path.join(repoRoot, "domains/image/skills/styles"),
    path.join(repoRoot, "domains/video/skills/styles"),
    path.join(repoRoot, "domains/modeling/skills/styles"),
    path.join(repoRoot, "domains/game/skills/styles"),
  ]).map((skill) => skill.id),
);

const videoSetup = [
  {
    id: "stage2-enrich-meta-prompt",
    capability: "workflow.decision_gate",
    nodeTypeId: "node.video.meta_prompt_enrich",
    dependsOn: [],
  },
  {
    id: "stage3-scene-reference-sheet",
    capability: "video.render_still",
    nodeTypeId: "node.video.scene_reference_sheet",
    dependsOn: ["stage2-enrich-meta-prompt"],
  },
];

describe("built-in plan templates", () => {
  it.each(BUILT_IN_PLAN_TEMPLATES)("$id has a valid DAG and registered nodes", ({ tasks }) => {
    expect(() => validateTaskDag(tasks)).not.toThrow();
    for (const task of tasks) {
      if (task.nodeTypeId) expect(nodeIds, task.id).toContain(task.nodeTypeId);
    }
  });

  it.each(BUILT_IN_PLAN_TEMPLATES)("$id leaves aesthetic skills to the user", ({ tasks }) => {
    for (const task of tasks) {
      const hardcoded = task.executorPolicy.skills.filter((skill) => styleSkills.has(skill));
      expect(hardcoded, task.id).toEqual([]);
    }
  });

  it("routes reviewed scene references through diffusion, clip binding, rendering, and QC", () => {
    expect(templates.get("dag-diffusion-video-pipeline")).toMatchObject({
      workspaceKinds: ["video"],
      tasks: [
        ...videoSetup,
        {
          id: "stage4-select-video-provider",
          capability: "workflow.decision_gate",
          nodeTypeId: "node.video.select_video_provider",
          dependsOn: ["stage3-scene-reference-sheet"],
        },
        {
          id: "stage5a-generate-draft",
          capability: "video.generate_diffusion",
          dependsOn: ["stage3-scene-reference-sheet", "stage4-select-video-provider"],
          parameters: {
            prompt: "Compiled per-scene enriched prompt (replace per shot)",
            mode: "i2v",
            draftOnly: true,
            stage: "draft",
            resolution: "480p",
          },
          outputSpec: { kind: "video_clip" },
        },
        {
          id: "stage5b-draft-qc-gate",
          capability: "workflow.decision_gate",
          nodeTypeId: "node.video.review_diffusion_draft",
          dependsOn: ["stage5a-generate-draft"],
          inputArtifacts: [{ artifactId: "stage5a-generate-draft", alias: "draft_clip" }],
        },
        {
          id: "stage5c-promote-final",
          capability: "video.generate_diffusion",
          dependsOn: ["stage5b-draft-qc-gate"],
          inputArtifacts: [{ artifactId: "stage5a-generate-draft", alias: "draft_clip" }],
          parameters: {
            prompt: "Compiled per-scene enriched prompt (replace per shot)",
            mode: "i2v",
            draftOnly: false,
            stage: "final",
            resolution: "1080p",
          },
          outputSpec: { kind: "video_clip" },
        },
        {
          id: "stage6-bind-clips-to-timeline",
          capability: "video.bind_clip",
          nodeTypeId: "node.video.bind_clip",
          dependsOn: ["stage5c-promote-final"],
        },
        {
          id: "stage7-final-mix-and-render",
          capability: "video.render_final",
          nodeTypeId: "node.video.render_final",
          dependsOn: ["stage6-bind-clips-to-timeline"],
          parameters: { normalizeLoudness: true },
        },
        {
          id: "stage8-final-qc",
          capability: "video.verify_qc",
          nodeTypeId: "node.qc.final_verify",
          dependsOn: ["stage7-final-mix-and-render"],
          parameters: { sampleMode: "per_shot" },
        },
      ],
    });
  });

  it("routes enriched prompts through reference review before code animation and final mix", () => {
    expect(templates.get("dag-meta-prompt-to-code-video")).toMatchObject({
      workspaceKinds: ["video"],
      tasks: [
        ...videoSetup,
        {
          id: "stage4-code-driven-animation",
          capability: "video.render_shot",
          dependsOn: ["stage3-scene-reference-sheet"],
        },
        {
          id: "stage5-final-mix-and-qc",
          capability: "video.render_final",
          nodeTypeId: "node.video.render_final",
          dependsOn: ["stage4-code-driven-animation"],
        },
      ],
    });
  });

  it.each([
    {
      templateId: "dag-3d-product-studio",
      workspaceKind: "modeling",
      gateId: "stage0-select-modeling-provider",
      nodeTypeId: "node.modeling.select_provider",
      firstTaskId: "stage1-generate-glb",
    },
    {
      templateId: "dag-godot-4-playable-slice",
      workspaceKind: "game",
      gateId: "stage0-select-game-engine",
      nodeTypeId: "node.game.select_engine",
      firstTaskId: "stage1-enrich-game-prompt",
    },
  ])(
    "$templateId requires $nodeTypeId before $firstTaskId",
    ({ templateId, workspaceKind, gateId, nodeTypeId, firstTaskId }) => {
      expect(templates.get(templateId)?.tasks.slice(0, 2)).toMatchObject([
        {
          id: gateId,
          workspaceKind,
          capability: "workflow.decision_gate",
          nodeTypeId,
          dependsOn: [],
        },
        { id: firstTaskId, workspaceKind, dependsOn: [gateId] },
      ]);
    },
  );
});
