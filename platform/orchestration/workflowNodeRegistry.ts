import fs from "node:fs";
import path from "node:path";
import { ResourceDisabledError } from "../config/runtimeContext.js";
import {
  type ControlGateOption,
  type Plan,
  type PlanTaskDefinition,
  type PlanTaskRecord,
  type TaskControlGate,
  type TaskControlGateInput,
  TaskControlGateSchema,
  type WorkflowNodeDefinition,
  type WorkflowNodeDefinitionInput,
  WorkflowNodeDefinitionSchema,
  type WorkflowNodeDomain,
  WorkflowNodeEnableApprovalError,
  type WorkflowNodeEnableChange,
  type WorkflowNodeOverrideEntry,
  type WorkflowNodeOverrideFile,
  WorkflowNodeOverrideFileSchema,
  type WorkflowNodeStage,
} from "../contracts/index.js";
import { atomicWritePlatformFile, resolveContainedPlatformPath } from "../core/paths.js";

export const WORKFLOW_DECISION_GATE_CAPABILITY = "workflow.decision_gate" as const;
export const WORKFLOW_LOCAL_OVERRIDE_FILENAME = "agentforge.workflows.local.json" as const;

export const BUILT_IN_WORKFLOW_NODES: WorkflowNodeDefinition[] = (
  [
    {
      id: "node.ideation.proposals",
      name: "Choose a creative proposal",
      domain: "cross_domain",
      stage: "ideation",
      kind: "decision_gate",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      controlGate: {
        optionSource: "proposals_bundle",
        selectionCardinality: "single",
        autoStrategy: "recommended_proposal",
        promptHint:
          "Review >=3 distinct creative proposals differing in style and flow structure and select or blend one.",
      },
    },
    {
      id: "node.image.select_provider",
      name: "Select image provider",
      domain: "image",
      stage: "setup",
      kind: "decision_gate",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      resourceSetId: "image.generate_reference",
      requiredPools: ["imageProviders"],
      controlGate: {
        optionSource: "resource_pool",
        poolKey: "imageProviders",
        tagQuery: { allTags: ["category:image_provider", "capability:t2i"] },
        selectionCardinality: "single",
        autoStrategy: "highest_priority_enabled",
        promptHint: "Select an enabled image generation provider.",
      },
    },
    {
      id: "node.video.meta_prompt_enrich",
      name: "Enrich meta-prompt across five dimensions",
      description:
        "Expand the user's raw scene meta-prompt with scene detail (fg/mg/bg, materials, light), color progression, memorable shot arrangement, pacing/energy curve, and camera angle variety without imposing any default visual style.",
      domain: "video",
      stage: "ideation",
      kind: "hybrid",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      controlGate: {
        optionSource: "artifact_review",
        selectionCardinality: "single",
        autoStrategy: "auto_approve_if_qc_pass",
        promptHint:
          "Review the enriched per-scene spec (scene richness, color script, shot arrangement, pacing/energy curve, camera angles, and reference isolation) before generating reference plates or video clips.",
      },
    },
    {
      id: "node.video.bind_clip",
      name: "Bind generated clip into timeline",
      description:
        "Verify a generated diffusion video clip's duration, dimensions, fps, and audio, import it as a video asset, and bind it to the target shot.",
      domain: "video",
      stage: "authoring",
      kind: "task",
      capability: "video.bind_clip",
      requiredPools: ["mediaTools"],
    },
    {
      id: "node.video.select_video_provider",
      name: "Select diffusion video provider",
      domain: "video",
      stage: "setup",
      kind: "decision_gate",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      resourceSetId: "video.generate_diffusion",
      requiredPools: ["videoProviders"],
      controlGate: {
        optionSource: "resource_pool",
        poolKey: "videoProviders",
        tagQuery: { allTags: ["category:video_provider"] },
        selectionCardinality: "single",
        autoStrategy: "highest_priority_enabled",
        promptHint:
          "Select an enabled cloud/local video generation provider (or switch to pure procedural code_motion).",
      },
    },
    {
      id: "node.video.generate_diffusion",
      name: "Generate diffusion video clip",
      description:
        "Run an enabled videoProviders backend to synthesize a draft or final diffusion video clip from compiled prompts and isolated single-frame/video references.",
      domain: "video",
      stage: "authoring",
      kind: "task",
      capability: "video.generate_diffusion",
      requiredPools: ["videoProviders"],
      defaultSkills: ["diffusion-video-pipeline"],
    },
    {
      id: "node.video.scene_reference_sheet",
      name: "Review scene reference sheet",
      domain: "video",
      stage: "reference",
      kind: "hybrid",
      controllable: true,
      capability: "video.render_still",
      requiredPools: ["imageProviders"],
      defaultSkills: ["diffusion-reference", "narrative-storytelling"],
      controlGate: {
        optionSource: "artifact_review",
        selectionCardinality: "single",
        autoStrategy: "auto_approve_if_qc_pass",
        promptHint:
          "Inspect the scene reference sheet and approve visual consistency before coding shots.",
      },
    },
    {
      id: "node.video.analyze_reference_video",
      name: "Analyze imported reference video",
      description:
        "Segment an imported reference video via FFmpeg scdet/motion metrics, extract isolated first/mid/last keyframes plus a review contact sheet, and optionally analyze extracted audio beats and ASR captions.",
      domain: "video",
      stage: "reference",
      kind: "task",
      capability: "video.analyze_reference",
      requiredPools: ["mediaTools"],
      defaultSkills: ["video-reference-replication"],
    },
    {
      id: "node.video.review_replication_blueprint",
      name: "Review reference replication blueprint",
      description:
        "Inspect the reference contact sheet, fill semantic camera/scale/transition/typography annotations, and confirm per-segment code vs diffusion routing before generating assets.",
      domain: "video",
      stage: "ideation",
      kind: "decision_gate",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      defaultSkills: ["video-reference-replication", "narrative-storytelling"],
      controlGate: {
        optionSource: "artifact_review",
        selectionCardinality: "single",
        autoStrategy: "use_default_option",
        promptHint:
          "Confirm segment annotations (camera move, shot scale, transitions, layout/copy intent) and code/diffusion/hybrid track assignment before authoring or calling diffusion providers.",
      },
    },
    {
      id: "node.video.compare_sequence_fidelity",
      name: "Compare video sequence fidelity",
      description:
        "Compare the rendered candidate MP4 against the reference breakdown across cut timing, color harmony, layout similarity, and motion-energy curve correlation.",
      domain: "video",
      stage: "qc",
      kind: "task",
      capability: "video.compare_sequence",
      requiredPools: ["mediaTools"],
      defaultSkills: ["video-reference-replication", "visual-qc-review"],
    },
    {
      id: "node.audio.select_tts",
      name: "Select voiceover provider and voice",
      domain: "video",
      stage: "audio",
      kind: "decision_gate",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      resourceSetId: "audio.tts_synthesize",
      requiredPools: ["audioTools"],
      defaultSkills: ["audio-tts-captions"],
      controlGate: {
        optionSource: "resource_pool",
        poolKey: "audioTools",
        toolCategory: "tts",
        tagQuery: { allTags: ["category:audio_tool", "capability:tts"] },
        selectionCardinality: "single",
        autoStrategy: "highest_priority_enabled",
        promptHint: "Select an enabled TTS voiceover provider and voice.",
      },
    },
    {
      id: "node.video.storyboard_lock",
      name: "Confirm storyboard",
      domain: "video",
      stage: "authoring",
      kind: "hybrid",
      controllable: true,
      capability: "video.render_still",
      defaultSkills: ["narrative-storytelling", "custom-shot-authoring"],
      controlGate: {
        optionSource: "artifact_review",
        selectionCardinality: "single",
        autoStrategy: "use_default_option",
        promptHint: "Confirm storyboard pacing, visual drivers, and subtitle style.",
      },
    },
    {
      id: "node.video.render_preview_sheet",
      name: "Review preview sheet",
      domain: "video",
      stage: "preview",
      kind: "hybrid",
      controllable: true,
      capability: "video.render_still",
      controlGate: {
        optionSource: "artifact_review",
        selectionCardinality: "single",
        autoStrategy: "auto_approve_if_qc_pass",
        promptHint: "Review multi-shot preview sheet before final render.",
      },
    },
    {
      id: "node.video.review_diffusion_draft",
      name: "Review diffusion draft clip",
      domain: "video",
      stage: "preview",
      kind: "decision_gate",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      requiredPools: ["videoProviders"],
      defaultSkills: ["diffusion-video-pipeline", "visual-qc-review"],
      controlGate: {
        optionSource: "artifact_review",
        selectionCardinality: "single",
        autoStrategy: "auto_approve_if_qc_pass",
        promptHint:
          "Inspect the 480p draft clip for prompt adherence, anchor alignment, flicker, and jitter before promoting to 1080p final.",
      },
    },
    {
      id: "node.video.render_final",
      name: "Render final video",
      domain: "video",
      stage: "render",
      kind: "task",
      capability: "video.render_final",
      resourceSetId: "video.render_output",
      requiredPools: ["mediaTools", "browserCapture", "engines"],
    },
    {
      id: "node.image.generate",
      name: "Generate or import standalone image asset",
      description:
        "Generate or import an image asset in the standalone Image Studio workspace via configured imageProviders.",
      domain: "image",
      stage: "authoring",
      kind: "task",
      capability: "image.generate",
      resourceSetId: "image.generate",
      requiredPools: ["imageProviders"],
      defaultSkills: ["image-generation-pipeline"],
    },
    {
      id: "node.image.edit",
      name: "Edit or compose image assets",
      description:
        "Crop, resize/upscale, compose a contact sheet, extract parallax layers, or compare images in Image Studio.",
      domain: "image",
      stage: "authoring",
      kind: "task",
      capability: "image.edit",
      requiredPools: ["mediaTools"],
      defaultSkills: ["image-precision-render"],
    },
    {
      id: "node.image.render_html",
      name: "Render HTML/CSS/SVG precision image",
      description:
        "Render deterministic HTML/CSS/SVG layouts with exact typography safe-zones via headless Chromium.",
      domain: "image",
      stage: "render",
      kind: "task",
      capability: "image.render_html",
      requiredPools: ["browserCapture"],
      defaultSkills: ["image-precision-render"],
    },
    {
      id: "node.image.inspect",
      name: "Inspect image visual tokens and QC",
      description:
        "Extract dimensions, palette swatches, luminance, contrast, and 3x3 focal composition tokens in Image Studio.",
      domain: "image",
      stage: "qc",
      kind: "task",
      capability: "image.inspect",
      requiredPools: ["mediaTools"],
      defaultSkills: ["image-visual-review-rubric"],
    },
    {
      id: "node.image.verify_qc",
      name: "Verify image machine QC gate",
      description:
        "Run deterministic SHA-256, aspect-ratio, resolution, pixel-health, border, alpha, and series QC checks in Image Studio.",
      domain: "image",
      stage: "qc",
      kind: "task",
      capability: "image.verify_qc",
      resourceSetId: "image.verify_qc",
      requiredPools: ["mediaTools"],
      defaultSkills: ["image-visual-review-rubric"],
    },
    {
      id: "node.image.render_template",
      name: "Render image template",
      domain: "image",
      stage: "render",
      kind: "task",
      capability: "image.render_template",
      resourceSetId: "image.render_template",
      requiredPools: ["browserCapture"],
      defaultSkills: ["visual-series-designer"],
    },
    {
      id: "node.modeling.select_provider",
      name: "Select modeling provider",
      domain: "modeling",
      stage: "setup",
      kind: "decision_gate",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      resourceSetId: "modeling.generate_model",
      requiredPools: ["modelingTools"],
      controlGate: {
        optionSource: "resource_pool",
        poolKey: "modelingTools",
        tagQuery: { allTags: ["category:modeling_tool"] },
        selectionCardinality: "single",
        autoStrategy: "highest_priority_enabled",
        promptHint:
          "Select the modeling engine(s) or procedural route from enabled modeling tools.",
      },
    },
    {
      id: "node.modeling.meta_prompt_enrich",
      name: "Enrich 3D modeling meta-prompt",
      domain: "modeling",
      stage: "ideation",
      kind: "hybrid",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      defaultSkills: ["3d-blender-modeling", "3d-sculta-showcase"],
      controlGate: {
        optionSource: "artifact_review",
        selectionCardinality: "single",
        autoStrategy: "auto_approve_if_qc_pass",
        promptHint:
          "Review the enriched 3D spec (dimensionsMm, watertight, targetDelivery, upAxis, polycountBudget, materials, views) before generating geometry or scripts.",
      },
    },
    {
      id: "node.modeling.generate_glb",
      name: "Generate GLB model",
      domain: "modeling",
      stage: "authoring",
      kind: "task",
      capability: "modeling.generate_glb",
      resourceSetId: "modeling.generate_model",
      requiredPools: ["modelingTools"],
      defaultSkills: ["3d-blender-modeling", "3d-sculta-showcase"],
    },
    {
      id: "node.modeling.script_verify",
      name: "Verify Blender bpy script & security",
      domain: "modeling",
      stage: "qc",
      kind: "task",
      capability: "modeling.author_blender_scene",
      requiredPools: ["modelingTools"],
      defaultSkills: ["3d-blender-modeling"],
    },
    {
      id: "node.modeling.apply_material",
      name: "Apply PBR material non-destructively",
      domain: "modeling",
      stage: "authoring",
      kind: "task",
      capability: "modeling.apply_material",
      resourceSetId: "modeling.apply_material",
      defaultSkills: ["3d-blender-modeling", "3d-sculta-showcase"],
    },
    {
      id: "node.modeling.review_smoke_draft",
      name: "Review low-res smoke / quad-view draft",
      domain: "modeling",
      stage: "preview",
      kind: "decision_gate",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      requiredPools: ["modelingTools"],
      defaultSkills: ["3d-blender-modeling", "visual-qc-review"],
      controlGate: {
        optionSource: "artifact_review",
        selectionCardinality: "single",
        autoStrategy: "auto_approve_if_qc_pass",
        promptHint:
          "Inspect the smoke render or turntable preview strip (framing, silhouette, grounding, luminance) before promoting to Cycles final render.",
      },
    },
    {
      id: "node.modeling.material_and_still",
      name: "Render textured model still",
      domain: "modeling",
      stage: "render",
      kind: "task",
      capability: "modeling.render_still",
      resourceSetId: "modeling.render_still",
      requiredPools: ["modelingTools"],
      defaultSkills: ["3d-blender-modeling"],
    },
    {
      id: "node.modeling.render_turntable",
      name: "Render 360-degree model turntable",
      domain: "modeling",
      stage: "render",
      kind: "task",
      capability: "modeling.turntable",
      requiredPools: ["modelingTools"],
      defaultSkills: ["3d-blender-modeling", "3d-sculta-showcase"],
    },
    {
      id: "node.modeling.render_scene_final",
      name: "Render final Blender scene",
      domain: "modeling",
      stage: "render",
      kind: "task",
      capability: "modeling.render_scene",
      requiredPools: ["modelingTools"],
      defaultSkills: ["3d-blender-modeling"],
    },
    {
      id: "node.modeling.qc_and_visual_review",
      name: "Run 3D modeling QC and visual verification",
      domain: "modeling",
      stage: "qc",
      kind: "task",
      capability: "modeling.qc",
      defaultSkills: ["3d-blender-modeling", "visual-qc-review"],
    },
    {
      id: "node.game.select_engine",
      name: "Select game engine",
      domain: "game",
      stage: "setup",
      kind: "decision_gate",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      requiredPools: ["gameTools"],
      controlGate: {
        optionSource: "resource_pool",
        poolKey: "gameTools",
        toolCategory: "game_engine",
        tagQuery: { allTags: ["category:game_tool", "capability:game_engine"] },
        selectionCardinality: "single",
        autoStrategy: "highest_priority_enabled",
        promptHint:
          "Select the single game engine for this workspace from enabled engines (e.g. godot4 or web_h5).",
      },
    },
    {
      id: "node.game.meta_prompt_enrich",
      name: "Enrich game design prompt",
      description:
        "Expand the game brief across core loop, controls, camera/viewport, figure-ground readability, audio cues, win/fail/reset, and dual-track verification criteria.",
      domain: "game",
      stage: "ideation",
      kind: "hybrid",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      defaultSkills: ["game-director-workflow", "game-godot-4"],
      controlGate: {
        optionSource: "artifact_review",
        selectionCardinality: "single",
        autoStrategy: "auto_approve_if_qc_pass",
        promptHint:
          "Review the compiled game-design-manifest.json before scaffolding or authoring.",
      },
    },
    {
      id: "node.game.scaffold",
      name: "Scaffold game workspace",
      domain: "game",
      stage: "authoring",
      kind: "task",
      capability: "game.godot.scaffold",
      resourceSetId: "game.godot.scaffold",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-godot-4"],
    },
    {
      id: "node.game.import_glb",
      name: "Import GLB into game",
      domain: "game",
      stage: "reference",
      kind: "task",
      capability: "game.godot.import_asset",
      resourceSetId: "game.godot.import_asset",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-godot-4"],
    },
    {
      id: "node.game.import_assets",
      name: "Import multi-type game assets",
      description:
        "Import verified 3D GLB, 2D textures, audio, fonts, shaders, HDRIs, and resources with SHA-256 lineage.",
      domain: "game",
      stage: "reference",
      kind: "task",
      capability: "game.godot.import_asset",
      resourceSetId: "game.godot.import_asset",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-godot-4"],
    },
    {
      id: "node.game.author_scripts",
      name: "Author game scripts",
      domain: "game",
      stage: "authoring",
      kind: "task",
      capability: "game.godot.write_script",
      resourceSetId: "game.godot.write_script",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-gdscript-logic", "game-godot-4"],
    },
    {
      id: "node.game.author_foundation",
      name: "Author game foundation",
      domain: "game",
      stage: "authoring",
      kind: "task",
      capability: "game.godot.author_scene",
      resourceSetId: "game.godot.author_scene",
      defaultSkills: ["game-gdscript-logic", "game-scene-shader", "game-godot-4"],
      requiredPools: ["gameTools"],
    },
    {
      id: "node.game.author_scenes",
      name: "Author game scenes and configuration",
      description:
        "Author .tscn scenes, .tres resources, .gdshader shaders, InputMap actions, autoloads, and export presets.",
      domain: "game",
      stage: "authoring",
      kind: "task",
      capability: "game.godot.author_scene",
      resourceSetId: "game.godot.author_scene",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-scene-shader", "game-godot-4"],
    },
    {
      id: "node.game.headless_verify",
      name: "Verify game in headless mode",
      domain: "game",
      stage: "qc",
      kind: "task",
      capability: "game.godot.headless_check",
      resourceSetId: "game.godot.logic_check",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-godot-4"],
    },
    {
      id: "node.game.playtest_verify",
      name: "Run deterministic gameplay and input-feel playtest",
      description:
        "Execute automated SOCD input, physics/curvature invariant, state-machine, and telemetry verification against the active game engine.",
      domain: "game",
      stage: "qc",
      kind: "task",
      capability: "game.web_h5.playtest_verify",
      resourceSetId: "game.web_h5.playtest_verify",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-playtest-and-telemetry", "game-feel-and-level-math"],
    },
    {
      id: "node.game.web_h5_scaffold",
      name: "Scaffold Web/H5 game workspace",
      domain: "game",
      stage: "authoring",
      kind: "task",
      capability: "game.web_h5.scaffold",
      resourceSetId: "game.web_h5.scaffold",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-web-h5"],
    },
    {
      id: "node.game.web_h5_author",
      name: "Author Web/H5 game modules",
      domain: "game",
      stage: "authoring",
      kind: "task",
      capability: "game.web_h5.author",
      resourceSetId: "game.web_h5.author",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-web-h5", "game-feel-and-level-math"],
    },
    {
      id: "node.game.web_h5_export",
      name: "Export offline Web/H5 game bundle",
      domain: "game",
      stage: "render",
      kind: "task",
      capability: "game.web_h5.export_bundle",
      resourceSetId: "game.web_h5.export_bundle",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-web-h5"],
    },
    {
      id: "node.game.visual_capture",
      name: "Capture game visuals",
      domain: "game",
      stage: "preview",
      kind: "task",
      capability: "game.godot.visual_capture",
      resourceSetId: "game.godot.visual_capture",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-godot-4"],
    },
    {
      id: "node.game.capture_sheet",
      name: "Capture multiple game states",
      domain: "game",
      stage: "preview",
      kind: "task",
      capability: "game.godot.capture_sheet",
      resourceSetId: "game.godot.capture_sheet",
      defaultSkills: ["game-godot-4"],
      requiredPools: ["gameTools"],
    },
    {
      id: "node.game.visual_review",
      name: "Review game visual evidence",
      description:
        "Run single-instance multimodal review over persisted game captures and honesty gate.",
      domain: "game",
      stage: "qc",
      kind: "task",
      capability: "game.godot.visual_review",
      resourceSetId: "game.godot.visual_review",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-visual-review-rubric", "visual-qc-review", "game-godot-4"],
    },
    {
      id: "node.game.slice_gate",
      name: "Approve playable slice before release export",
      description:
        "Require verified headless/capture evidence and explicit slice approval bound to workspace contentHash.",
      domain: "game",
      stage: "preview",
      kind: "decision_gate",
      controllable: true,
      capability: WORKFLOW_DECISION_GATE_CAPABILITY,
      requiredPools: ["gameTools"],
      defaultSkills: ["game-godot-4", "visual-qc-review"],
      controlGate: {
        optionSource: "artifact_review",
        selectionCardinality: "single",
        autoStrategy: "auto_approve_if_qc_pass",
        promptHint:
          "Inspect latest-verified-slice.json, headless results, and captures before allowing release export.",
      },
    },
    {
      id: "node.game.export",
      name: "Export game release package",
      domain: "game",
      stage: "render",
      kind: "task",
      capability: "game.godot.export",
      resourceSetId: "game.godot.export",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-godot-4"],
    },
    {
      id: "node.game.report",
      name: "Build game delivery report",
      domain: "game",
      stage: "delivery",
      kind: "task",
      capability: "game.godot.report",
      resourceSetId: "game.godot.report",
      requiredPools: ["gameTools"],
      defaultSkills: ["game-godot-4"],
    },
    {
      id: "node.qc.final_verify",
      name: "Verify final deliverable",
      domain: "cross_domain",
      stage: "qc",
      kind: "task",
      capability: "video.verify_qc",
      defaultSkills: ["visual-qc-review"],
    },
  ] satisfies WorkflowNodeDefinitionInput[]
).map((node) => WorkflowNodeDefinitionSchema.parse(node));

export type GateOptionResolver = (
  node: WorkflowNodeDefinition | undefined,
  task: PlanTaskRecord,
  plan: Plan,
) => ControlGateOption[];

export type GateSelectionValidator = (
  node: WorkflowNodeDefinition | undefined,
  task: PlanTaskRecord,
  selectedOptionIds: string[],
) => void;

function applyOverrides(
  base: Map<string, WorkflowNodeDefinition>,
  file: WorkflowNodeOverrideFile,
): Map<string, WorkflowNodeDefinition> {
  const nodes = new Map(base);
  for (const node of file.nodes) {
    if (base.has(node.id)) throw new Error(`Workflow node '${node.id}' is already registered`);
    nodes.set(node.id, { ...node, source: "local_override" });
  }
  for (const { id, $remove, ...changes } of file.overrides) {
    const current = nodes.get(id);
    // A runtime extension may register after the local configuration is loaded.
    if (!current) continue;
    if ($remove) {
      if (current.source === "builtin")
        throw new Error(`Cannot remove built-in workflow node '${id}'`);
      nodes.delete(id);
    } else {
      nodes.set(id, WorkflowNodeDefinitionSchema.parse({ ...current, ...changes }));
    }
  }
  return nodes;
}

export class WorkflowNodeRegistry {
  private readonly repoRoot: string;
  private readonly dataRoot?: string;
  private readonly base = new Map<string, WorkflowNodeDefinition>();
  private nodes: Map<string, WorkflowNodeDefinition>;
  private local = WorkflowNodeOverrideFileSchema.parse({});

  constructor(
    options: {
      repoRoot?: string;
      dataRoot?: string;
      initialNodes?: WorkflowNodeDefinition[];
      loadLocalOverrides?: boolean;
    } = {},
  ) {
    this.repoRoot = path.resolve(options.repoRoot ?? process.cwd());
    this.dataRoot = options.dataRoot;
    for (const initial of options.initialNodes ?? BUILT_IN_WORKFLOW_NODES) {
      const node = WorkflowNodeDefinitionSchema.parse(initial);
      this.base.set(node.id, node);
    }
    this.nodes = new Map(this.base);
    if (options.loadLocalOverrides !== false && options.repoRoot) this.reloadLocalOverrides();
  }

  register(input: WorkflowNodeDefinitionInput): WorkflowNodeDefinition {
    const node = WorkflowNodeDefinitionSchema.parse({ ...input, source: "runtime_plugin" });
    if (this.base.has(node.id) || this.nodes.has(node.id)) {
      throw new Error(`Workflow node '${node.id}' is already registered`);
    }
    const next = applyOverrides(new Map(this.base).set(node.id, node), this.local);
    this.base.set(node.id, node);
    this.nodes = next;
    return this.get(node.id) ?? structuredClone(node);
  }

  get(nodeId: string): WorkflowNodeDefinition | undefined {
    return structuredClone(this.nodes.get(nodeId));
  }

  list(
    filter: {
      domain?: WorkflowNodeDomain;
      stage?: WorkflowNodeStage;
      enabledOnly?: boolean;
      controllableOnly?: boolean;
    } = {},
  ): WorkflowNodeDefinition[] {
    return structuredClone(
      [...this.nodes.values()].filter(
        (node) =>
          (!filter.domain || node.domain === filter.domain) &&
          (!filter.stage || node.stage === filter.stage) &&
          (!filter.enabledOnly || node.enabled) &&
          (!filter.controllableOnly || node.controllable),
      ),
    );
  }

  resolveLocalOverridePath(repoRoot = this.repoRoot): string {
    return resolveContainedPlatformPath(repoRoot, WORKFLOW_LOCAL_OVERRIDE_FILENAME);
  }

  private loadLocalFile(filename: string): string | undefined {
    const content = fs.existsSync(filename) ? fs.readFileSync(filename, "utf8") : undefined;
    const local = WorkflowNodeOverrideFileSchema.parse(
      content === undefined ? {} : JSON.parse(content),
    );
    this.nodes = applyOverrides(this.base, local);
    this.local = local;
    return content;
  }

  reloadLocalOverrides(): void {
    this.loadLocalFile(this.resolveLocalOverridePath());
  }

  detectEnableChanges(nextNodes: WorkflowNodeDefinition[]): WorkflowNodeEnableChange[] {
    const next = new Map(nextNodes.map((node) => [node.id, node.enabled]));
    const changes: WorkflowNodeEnableChange[] = [];
    for (const id of new Set([...this.nodes.keys(), ...next.keys()])) {
      const previousEnabled = this.nodes.get(id)?.enabled ?? null;
      const requestedEnabled = next.get(id) ?? null;
      if (previousEnabled === requestedEnabled || (previousEnabled === null && !requestedEnabled))
        continue;
      changes.push({
        category: "workflowNodes",
        id,
        action:
          requestedEnabled === null
            ? "removed"
            : previousEnabled === null
              ? "added_enabled"
              : "toggled",
        previousEnabled,
        requestedEnabled,
      });
    }
    return changes;
  }

  patchLocalOverrides(patch: {
    nodes?: WorkflowNodeDefinitionInput[];
    overrides?: WorkflowNodeOverrideEntry[];
    userApprovedEnableToggle?: boolean;
    approvalNote?: string;
    auditRoot?: string;
  }): { nodes: WorkflowNodeDefinition[]; localOverridePath: string } {
    const localOverridePath = this.resolveLocalOverridePath();
    // Compare against the latest persisted flags even if another runtime just patched them.
    const original = this.loadLocalFile(localOverridePath);
    const nodes = new Map(this.local.nodes.map((node) => [node.id, node]));
    const overrides = new Map<string, WorkflowNodeOverrideEntry>();
    for (const entry of this.local.overrides) {
      overrides.set(entry.id, { ...overrides.get(entry.id), ...entry });
    }
    for (const input of patch.nodes ?? []) {
      nodes.set(
        input.id,
        WorkflowNodeDefinitionSchema.parse({ ...input, source: "local_override" }),
      );
      if (overrides.get(input.id)?.$remove) overrides.delete(input.id);
    }
    for (const entry of patch.overrides ?? []) {
      overrides.set(entry.id, { ...overrides.get(entry.id), ...entry });
    }
    const local = WorkflowNodeOverrideFileSchema.parse({
      nodes: [...nodes.values()],
      overrides: [...overrides.values()],
    });
    const next = applyOverrides(this.base, local);
    const changes = this.detectEnableChanges([...next.values()]);
    const approvalNote = patch.approvalNote?.trim();
    if (changes.length && (patch.userApprovedEnableToggle !== true || !approvalNote)) {
      throw new WorkflowNodeEnableApprovalError(changes);
    }

    const timestamp = new Date().toISOString();
    const lines = changes.map(({ requestedEnabled, ...change }) =>
      JSON.stringify({ timestamp, ...change, nextEnabled: requestedEnabled, approvalNote }),
    );
    const auditRoot = patch.auditRoot ?? this.dataRoot ?? path.join(this.repoRoot, "data");
    const root = path.dirname(localOverridePath);
    fs.mkdirSync(root, { recursive: true });
    const lockPath = `${localOverridePath}.lock`;
    const lock = fs.openSync(lockPath, "wx");
    try {
      const latest = fs.existsSync(localOverridePath)
        ? fs.readFileSync(localOverridePath, "utf8")
        : undefined;
      if (latest !== original) throw new Error("Workflow configuration changed. Reload and retry.");
      atomicWritePlatformFile(root, localOverridePath, `${JSON.stringify(local, null, 2)}\n`);
      if (lines.length) {
        try {
          const auditPath = resolveContainedPlatformPath(auditRoot, "registry-audit.jsonl");
          fs.mkdirSync(auditRoot, { recursive: true });
          fs.appendFileSync(auditPath, `${lines.join("\n")}\n`);
        } catch (error) {
          if (original === undefined) fs.rmSync(localOverridePath);
          else atomicWritePlatformFile(root, localOverridePath, original);
          throw error;
        }
      }
      this.nodes = next;
      this.local = local;
    } finally {
      fs.closeSync(lock);
      fs.rmSync(lockPath, { force: true });
    }
    return { nodes: this.list(), localOverridePath };
  }

  hydrateTaskControlGate(
    task: PlanTaskDefinition,
    explicit: TaskControlGateInput | undefined = task.controlGate,
  ): TaskControlGate | undefined {
    const node = task.nodeTypeId ? this.nodes.get(task.nodeTypeId) : undefined;
    if (task.nodeTypeId && !node) throw new Error(`Unknown workflow node '${task.nodeTypeId}'`);
    if (node && !node.enabled) throw new ResourceDisabledError("workflowNodes", node.id);
    if (!explicit && !(node?.controllable && node.controlGate)) return undefined;
    return TaskControlGateSchema.parse({
      ...node?.controlGate,
      options: node?.controlGate?.defaultOptions ?? [],
      ...explicit,
      nodeTypeId: node?.id ?? explicit?.nodeTypeId,
    });
  }
}
