import { type PlanTemplate, PlanTemplateSchema } from "../contracts/plan.js";
import type { PlatformStore } from "../core/store.js";

const BUILTIN_TIMESTAMP = "2026-12-18T03:00:01.000Z";

export const BUILT_IN_PLAN_TEMPLATES: PlanTemplate[] = [
  PlanTemplateSchema.parse({
    id: "dag-series-contact-sheet",
    name: "Static Series Two-Stage Contact Sheet Workflow (Track A)",
    description:
      "Track A workflow for multi-page social series, covers, and campaign posters: lock copy and Stage-1 still gate first, then typeset independent high-res Safe-Zone PNG masters via image.render_template and verify visual QC.",
    workspaceKinds: ["video"],
    tags: ["static-visual", "contact-sheet", "series", "poster", "image", "track-a"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage1-contact-sheet",
        title: "Render Stage-1 Visual Anchor & Copy Gate",
        objective:
          "Compile Track A static_visual blueprint, produce a Stage-1 anchor still for visual gate approval before high-res batch typesetting.",
        workspaceKind: "video",
        capability: "video.render_still",
        nodeTypeId: "node.video.scene_reference_sheet",
        parameters: {
          track: "static_visual",
          gate: "contact_sheet_and_copy_confirmation",
        },
        dependsOn: [],
        outputSpec: {
          kind: "image_png",
          description: "Stage-1 anchor still for visual gate approval.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["visual-series-designer", "motion-poster"],
        },
      },
      {
        id: "stage2-hd-masters",
        title: "Typeset Independent High-Res Safe-Zone PNG Master",
        objective:
          "After Stage-1 approval, typeset independent high-resolution PNG masters with exact HTML [data-fit] Safe-Zone typography (never slice low-res contact sheets).",
        workspaceKind: "video",
        capability: "image.render_template",
        nodeTypeId: "node.image.render_template",
        parameters: {
          presetId: "launch-orbit",
        },
        dependsOn: ["stage1-contact-sheet"],
        outputSpec: {
          kind: "image_png",
          description: "High-resolution HTML Safe-Zone typeset PNG deliverable.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["visual-series-designer", "diffusion-reference"],
        },
      },
      {
        id: "stage3-series-qc",
        title: "Render Sequence Preview & Run Visual QC",
        objective:
          "Assemble full series sequence (when video delivery is requested) and run per_shot machine QC + Track A Safe-Zone/pixel checks.",
        workspaceKind: "video",
        capability: "video.verify_qc",
        nodeTypeId: "node.qc.final_verify",
        parameters: {
          sampleMode: "per_shot",
          requireAudio: false,
        },
        dependsOn: ["stage2-hd-masters"],
        outputSpec: {
          kind: "qc_report",
          description: "Verified machine QC + Track A visual review evidence.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["visual-qc-review"],
        },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-tension-keyframe-hybrid",
    name: "Tension Keyframe-First Hybrid Video Workflow (Track B)",
    description:
      "Track B workflow for high-tension action and epic short films: lock visual bible and tension keyframe stills first, produce locked-camera fast-slow-fast I2V or kinetic code shots, then assemble with -14 LUFS mastering and verify.",
    workspaceKinds: ["video"],
    tags: ["cinematic-motion", "tension-keyframe", "i2v", "action", "track-b"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage1-tension-still",
        title: "Lock Style Bible & Tension Keyframe Still",
        objective:
          "Compile Track B cinematic_motion blueprint with strict entity VFX boundaries and render/verify the climax tension keyframe still before motion generation.",
        workspaceKind: "video",
        capability: "video.render_still",
        nodeTypeId: "node.video.scene_reference_sheet",
        parameters: {
          frame: 0,
        },
        dependsOn: [],
        outputSpec: {
          kind: "image_png",
          description: "Approved climax tension keyframe anchor still.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["cinematic-action-prompt", "diffusion-reference"],
        },
      },
      {
        id: "stage2-hybrid-shots",
        title: "Render Fast-Slow-Fast Climax Shot Preview",
        objective:
          "Execute locked-camera fast->slow(tension apex)->fast I2V clips or deterministic Remotion custom shots with 0-frame motion, 1.0-1.5Hz micro-breath, and internal transitions.",
        workspaceKind: "video",
        capability: "video.render_shot",
        parameters: {},
        dependsOn: ["stage1-tension-still"],
        outputSpec: {
          kind: "video_clip",
          description: "Rendered hybrid motion shot preview.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["cinematic-action-prompt", "custom-shot-authoring"],
        },
      },
      {
        id: "stage3-final-assemble",
        title: "Assemble Full Timeline & Loudness Normalize",
        objective:
          "Render full storyboard with internal continuity transitions and -14 LUFS / -1.5 dBTP audio normalization.",
        workspaceKind: "video",
        capability: "video.render_final",
        nodeTypeId: "node.video.render_final",
        parameters: {
          normalizeLoudness: true,
        },
        dependsOn: ["stage2-hybrid-shots"],
        outputSpec: {
          kind: "video_mp4",
          description: "Final assembled hybrid cinematic MP4.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["audio-tts-captions"],
        },
      },
      {
        id: "stage4-motion-qc",
        title: "Four-Gates & Dynamic Defect QC",
        objective:
          "Run verify_qc and Track B motion checks (no 0-frame freeze, no foot-sliding, no unanchored VFX obscuring faces, irreversible damage continuity, seam exposure stability).",
        workspaceKind: "video",
        capability: "video.verify_qc",
        nodeTypeId: "node.qc.final_verify",
        parameters: {
          sampleMode: "per_shot",
        },
        dependsOn: ["stage3-final-assemble"],
        outputSpec: {
          kind: "qc_report",
          description: "Verified machine QC + Track B dynamic visual review evidence.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["visual-qc-review"],
        },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-scene-reference-to-code",
    name: "Scene-Reference-First -> Code-Animated Video Workflow",
    description:
      "Lock a master visual reference, review per-scene images together before authoring Remotion scenes, then master audio and verify the final video.",
    workspaceKinds: ["video"],
    tags: ["scene-reference", "style-bible", "reference-sheet", "remotion", "video"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage1a-master-style-reference",
        title: "Lock the StyleBible and Master Reference",
        objective:
          "Lock the storyboard StyleBible and generate a project-level master style and character reference using only imageProviders with enabled=true.",
        workspaceKind: "video",
        capability: "video.generate_reference",
        parameters: { scope: "project" },
        dependsOn: [],
        outputSpec: {
          kind: "image_png",
          description: "Project-level reference anchoring style and character continuity.",
        },
        executorPolicy: {
          mode: "worker",
          skills: ["narrative-storytelling", "diffusion-reference"],
        },
      },
      {
        id: "stage1b-scene-reference-sheet",
        title: "Generate and Review the Scene Reference Sheet",
        objective:
          "Generate per-scene images with inheritStyleBible and inheritProjectReferences enabled. Inspect all scene references together via render_reference_sheet and require visual consistency approval before authoring TSX. If all enabled imageProviders are exhausted, pause the workflow and ask the user how to proceed.",
        workspaceKind: "video",
        capability: "video.render_reference_sheet",
        nodeTypeId: "node.video.scene_reference_sheet",
        parameters: { scope: "all", inheritStyleBible: true, inheritProjectReferences: true },
        dependsOn: ["stage1a-master-style-reference"],
        inputArtifacts: [
          { artifactId: "stage1a-master-style-reference", alias: "master-reference" },
        ],
        outputSpec: {
          kind: "image_png",
          description:
            "Reviewed project and scene reference sheet with consistent style and characters.",
        },
        executorPolicy: {
          mode: "worker",
          skills: ["diffusion-reference", "visual-qc-review"],
        },
      },
      {
        id: "stage2-code-driven-scenes",
        title: "Animate the Approved Scenes in Remotion",
        objective:
          "Animate each approved scene in TSX. For plate_animated, use promote_reference_to_asset and add parallax, lighting, particles, and subtitles. For reference_guided_code, render a still and run compare_with_reference to check visual alignment.",
        workspaceKind: "video",
        capability: "video.render_shot",
        parameters: { visualDrivers: ["plate_animated", "reference_guided_code"] },
        dependsOn: ["stage1b-scene-reference-sheet"],
        inputArtifacts: [{ artifactId: "stage1b-scene-reference-sheet", alias: "reference-sheet" }],
        outputSpec: {
          kind: "video_clip",
          description: "Preview of the Remotion scenes animated from approved references.",
        },
        executorPolicy: {
          mode: "worker",
          skills: ["custom-shot-authoring", "diffusion-reference"],
        },
      },
      {
        id: "stage3-final-mix-and-qc",
        title: "Master Audio, Render the Final Video, and Verify QC",
        objective:
          "Sync narration, BGM, and SFX with sync_audio_timeline. Render the final 1080p MP4 with -14 LUFS normalization, run verify_qc({ sampleMode: 'per_shot' }), and inspect keyframes via get_keyframes.",
        workspaceKind: "video",
        capability: "video.render_final",
        nodeTypeId: "node.video.render_final",
        parameters: { normalizeLoudness: true, sampleMode: "per_shot" },
        dependsOn: ["stage2-code-driven-scenes"],
        inputArtifacts: [{ artifactId: "stage2-code-driven-scenes", alias: "scene-preview" }],
        outputSpec: {
          kind: "video_mp4",
          description: "Final 1080p MP4 with mastered audio and per-shot visual QC.",
        },
        executorPolicy: {
          mode: "worker",
          skills: ["audio-tts-captions", "visual-qc-review"],
        },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-narrative-story-film",
    name: "Micro-Narrative Fast-Cut Short Film Workflow (2–3 Min Story)",
    description:
      "End-to-end narrative short-film DAG: analyze pre-imported music beats, verify key-scene still/shot pacing with cinema_clean multi-color subtitles and prop continuity, render full mix with silence-before-drop ducking and -14 LUFS mastering, then run paginated per_shot QC.",
    workspaceKinds: ["video"],
    tags: ["narrative", "story-film", "fast-cut", "beat-sync", "cinema-subtitles"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage1-analyze-beats",
        title: "Analyze Pre-Imported Audio Beats & Drops",
        objective:
          "Run deterministic video.analyze_audio on pre-imported BGM/music track to extract objective beatFrames, dropFrames, and silenceRanges before locking cut boundaries.",
        workspaceKind: "video",
        capability: "video.analyze_audio",
        parameters: {},
        dependsOn: [],
        outputSpec: {
          kind: "audio_analysis_json",
          description: "Deterministic beat/drop/silence timing grid JSON.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["narrative-storytelling", "audio-tts-captions"],
        },
      },
      {
        id: "stage2-director-fast-cut-preview",
        title: "Render Cold-Open Hook & World Style Preview",
        objective:
          "Render lead shot preview to verify 6s Cold Open hook pacing, cinema_clean multi-color subtitles, DiegeticLabel legibility, and TextureOverlay visual cohesion.",
        workspaceKind: "video",
        capability: "video.render_shot",
        parameters: {},
        dependsOn: ["stage1-analyze-beats"],
        outputSpec: {
          kind: "video_clip",
          description:
            "Rendered key-scene shot preview verifying hook pacing and world texture unity.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["narrative-storytelling", "custom-shot-authoring"],
        },
      },
      {
        id: "stage3-mix-and-master",
        title: "Mix Multi-Track BGM, Silence-Before-Drop & Loudness Master",
        objective:
          "Assemble full timeline with musicTracks, explicit audioDuckingCues (silence-before-drop climax cutout), frame-aligned sfxCues, and -14 LUFS / -1.5 dBTP loudness normalization.",
        workspaceKind: "video",
        capability: "video.render_final",
        nodeTypeId: "node.video.render_final",
        parameters: {
          normalizeLoudness: true,
        },
        dependsOn: ["stage2-director-fast-cut-preview"],
        outputSpec: {
          kind: "video_mp4",
          description: "Final narrative short-film MP4 master.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["audio-tts-captions"],
        },
      },
      {
        id: "stage4-narrative-pacing-qc",
        title: "Four-Gates, Paginated Contact-Sheet & Pacing QC",
        objective:
          "Run verify_qc (paginated per_shot contact sheet) and check 6s Cold Open hook, shot-scale cadence, prop continuity, and cinema_clean subtitle legibility.",
        workspaceKind: "video",
        capability: "video.verify_qc",
        nodeTypeId: "node.qc.final_verify",
        parameters: {
          sampleMode: "per_shot",
        },
        dependsOn: ["stage3-mix-and-master"],
        outputSpec: {
          kind: "qc_report",
          description: "Verified machine QC + narrative pacing review evidence.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["visual-qc-review"],
        },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-science-knowledge-explainer",
    name: "Science & Knowledge Explainer Video Workflow (科普讲解全流程)",
    description:
      "End-to-end science & technical explainer DAG: verify opening visual metaphor frame, render paced animated diagrams/custom Remotion visuals with neural Chinese/English narration and cinema_clean highlighted subtitles, master at -14 LUFS, and verify per_shot contact-sheet QC.",
    workspaceKinds: ["video"],
    tags: ["science", "explainer", "education", "tech-explainer", "narration", "subtitles"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage1-opening-still-check",
        title: "Verify Opening Visual Metaphor & Typography Frame",
        objective:
          "Render lead shot still to verify visual hierarchy, diagram legibility, DiegeticLabel contrast, and cinema_clean subtitle safe zone before full render.",
        workspaceKind: "video",
        capability: "video.render_still",
        nodeTypeId: "node.video.render_preview_sheet",
        parameters: {
          frame: 30,
        },
        dependsOn: [],
        outputSpec: {
          kind: "image_png",
          description: "Verified opening explainer frame PNG.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["tech-explainer", "custom-shot-authoring"],
        },
      },
      {
        id: "stage2-render-explainer-master",
        title: "Render Full Narrated Explainer & Normalize Loudness",
        objective:
          "Render full multi-chapter explainer timeline with synchronized TTS narration, multi-color cinema_clean key-term subtitles, ducked BGM, and -14 LUFS / -1.5 dBTP mastering.",
        workspaceKind: "video",
        capability: "video.render_final",
        nodeTypeId: "node.video.render_final",
        parameters: {
          normalizeLoudness: true,
        },
        dependsOn: ["stage1-opening-still-check"],
        outputSpec: {
          kind: "video_mp4",
          description: "Final science explainer MP4 with mastered narration and BGM.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["tech-explainer", "audio-tts-captions"],
        },
      },
      {
        id: "stage3-explainer-per-shot-qc",
        title: "Run Per-Shot Machine & Pedagogical Visual QC",
        objective:
          "Run verify_qc with sampleMode='per_shot' and inspect contact-sheet.png to verify every chapter diagram, numeric accuracy, audio stream, and zero subtitle collision.",
        workspaceKind: "video",
        capability: "video.verify_qc",
        nodeTypeId: "node.qc.final_verify",
        parameters: {
          sampleMode: "per_shot",
          requireAudio: true,
        },
        dependsOn: ["stage2-render-explainer-master"],
        outputSpec: {
          kind: "qc_report",
          description: "Verified per_shot machine QC and visual inspection evidence.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["visual-qc-review"],
        },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-3d-product-studio",
    name: "3D Modeling to PBR Studio Still & Launch Poster Workflow",
    description:
      "End-to-end 3D modeling + image DAG: generate and verify watertight GLB geometry, embed catalog PBR material maps directly into the GLB, render a transparent Blender Cycles studio still, and typeset a launch poster PNG.",
    workspaceKinds: ["modeling", "video"],
    tags: ["3d", "modeling", "blender", "sculta", "pbr", "poster"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage1-generate-glb",
        title: "Generate & Verify Watertight GLB Geometry",
        objective:
          "Produce a verified GLB 2.0 model via Sculta, Blender bpy, preset catalog, or procedural fallback and gate it with modeling.glb_verify.",
        workspaceKind: "modeling",
        capability: "modeling.generate_glb",
        nodeTypeId: "node.modeling.generate_glb",
        parameters: {
          presetModelId: "phone",
        },
        dependsOn: [],
        outputSpec: {
          kind: "model_3d",
          description: "Verified GLB 2.0 geometry artifact.",
        },
        checks: [{ checkerId: "modeling.glb_verify", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["3d-blender-modeling", "3d-sculta-showcase"],
        },
      },
      {
        id: "stage2-apply-pbr-material",
        title: "Embed Catalog PBR Material Maps into GLB",
        objective:
          "Embed baseColor, normal, and ORM textures into the upstream GLB artifact for consistent rendering across Blender, Three.js, and Godot.",
        workspaceKind: "modeling",
        capability: "modeling.apply_material",
        parameters: {
          materialId: "brushed-metal",
        },
        dependsOn: ["stage1-generate-glb"],
        inputArtifacts: [{ artifactId: "stage1-generate-glb", alias: "model" }],
        outputSpec: {
          kind: "model_3d",
          description: "Material-embedded GLB 2.0 artifact.",
        },
        checks: [{ checkerId: "modeling.glb_verify", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["3d-blender-modeling"],
        },
      },
      {
        id: "stage3-cycles-studio-still",
        title: "Render Transparent Blender Cycles Studio Still",
        objective:
          "Render a clean transparent studio PNG of the textured GLB using headless Blender Cycles + HDRI lighting.",
        workspaceKind: "modeling",
        capability: "modeling.render_still",
        nodeTypeId: "node.modeling.material_and_still",
        parameters: {
          width: 1280,
          height: 720,
          samples: 24,
        },
        dependsOn: ["stage2-apply-pbr-material"],
        inputArtifacts: [{ artifactId: "stage2-apply-pbr-material", alias: "model" }],
        outputSpec: {
          kind: "image",
          description: "Transparent Cycles product studio PNG.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["3d-blender-modeling"],
        },
      },
      {
        id: "stage4-typeset-launch-poster",
        title: "Typeset Launch Poster with Safe-Zone Typography",
        objective:
          "Composite the rendered 3D studio still into an exact HTML Safe-Zone poster via image.render_template.",
        workspaceKind: "video",
        capability: "image.render_template",
        nodeTypeId: "node.image.render_template",
        parameters: {
          presetId: "launch-orbit",
        },
        dependsOn: ["stage3-cycles-studio-still"],
        inputArtifacts: [{ artifactId: "stage3-cycles-studio-still", alias: "hero" }],
        outputSpec: {
          kind: "image_png",
          description: "Final high-res launch poster PNG.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["motion-poster", "visual-series-designer"],
        },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-godot-4-playable-slice",
    name: "Godot 4.x Playable Slice & Headless Verification Workflow",
    description:
      "End-to-end Godot 4.x game DAG: scaffold config_version=5 workspace, lint structure, author core GDScript controller, and verify import + script parsing with game.godot.headless_check.",
    workspaceKinds: ["game"],
    tags: ["game", "godot", "gdscript", "headless", "playable"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage1-godot-scaffold",
        title: "Scaffold & Lint Godot 4.x Game Workspace",
        objective:
          "Initialize Godot 4 project.godot (config_version=5), starter scene, and main script, gated by game.godot.workspace_lint.",
        workspaceKind: "game",
        capability: "game.godot.scaffold",
        nodeTypeId: "node.game.scaffold",
        parameters: {},
        dependsOn: [],
        outputSpec: {
          kind: "godot_scene_manifest",
          description: "Initialized Godot 4 workspace manifest.",
        },
        checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["game-godot-4"],
        },
      },
      {
        id: "stage2-write-core-script",
        title: "Author Core Gameplay GDScript",
        objective:
          "Stage validated GDScript gameplay logic under scripts/ and verify workspace integrity.",
        workspaceKind: "game",
        capability: "game.godot.write_script",
        nodeTypeId: "node.game.author_scripts",
        parameters: {
          filename: "game_loop.gd",
          content: "extends Node3D\n\nfunc _ready() -> void:\n\tpass\n",
        },
        dependsOn: ["stage1-godot-scaffold"],
        outputSpec: {
          kind: "godot_script",
          description: "Validated gameplay GDScript file.",
        },
        checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["game-godot-4"],
        },
      },
      {
        id: "stage3-headless-verify",
        title: "Run Godot Headless Import & Script Parse Check",
        objective:
          "Execute Godot 4.x --headless import and GDScript verification (Dummy renderer) and archive check report.",
        workspaceKind: "game",
        capability: "game.godot.headless_check",
        nodeTypeId: "node.game.headless_verify",
        parameters: {},
        dependsOn: ["stage2-write-core-script"],
        outputSpec: {
          kind: "godot_check_report",
          description: "Godot headless import and GDScript verification report.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["game-godot-4"],
        },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-cross-domain-3d-to-video-and-game",
    name: "Cross-Domain 3D Model -> Parallel Video Showcase & Godot Game Fan-Out",
    description:
      "Flagship cross-domain DAG: generate and verify one immutable GLB artifact, then fan out in parallel to both a Remotion 3D video showcase (with QC) and a Godot 4.x game scene import (with headless verification).",
    workspaceKinds: ["modeling", "video", "game"],
    tags: ["cross-domain", "3d", "video", "game", "godot", "fan-out"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage1-generate-shared-glb",
        title: "Generate & Verify Shared Immutable GLB",
        objective:
          "Produce one content-addressed GLB 2.0 artifact verified by modeling.glb_verify for downstream video and game branches.",
        workspaceKind: "modeling",
        capability: "modeling.generate_glb",
        nodeTypeId: "node.modeling.generate_glb",
        parameters: {
          name: "SharedHeroProp",
          size: [1.4, 1.0, 0.8],
        },
        dependsOn: [],
        outputSpec: {
          kind: "model_3d",
          description: "Verified shared GLB artifact for video and game delivery.",
        },
        checks: [{ checkerId: "modeling.glb_verify", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["3d-blender-modeling", "3d-sculta-showcase"],
        },
      },
      {
        id: "stage2a-video-showcase",
        title: "Import GLB into Video 3D Showcase Shot",
        objective:
          "Attach the immutable GLB to a Remotion model_3d_showcase shot and stage its scene manifest.",
        workspaceKind: "video",
        capability: "video.import_model_showcase",
        parameters: {
          shotId: "model-showcase",
          renderMode: "still",
        },
        dependsOn: ["stage1-generate-shared-glb"],
        inputArtifacts: [{ artifactId: "stage1-generate-shared-glb", alias: "model" }],
        outputSpec: {
          kind: "scene_manifest",
          description: "Video 3D showcase manifest and verification still.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["3d-sculta-showcase"],
        },
      },
      {
        id: "stage2b-godot-scaffold",
        title: "Scaffold Target Godot 4.x Game Workspace",
        objective: "Initialize Godot 4 project skeleton for receiving the immutable GLB.",
        workspaceKind: "game",
        capability: "game.godot.scaffold",
        nodeTypeId: "node.game.scaffold",
        parameters: {},
        dependsOn: [],
        outputSpec: {
          kind: "godot_scene_manifest",
          description: "Godot 4 workspace skeleton.",
        },
        checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["game-godot-4"],
        },
      },
      {
        id: "stage3b-godot-import-glb",
        title: "Import Shared GLB into Godot Scene",
        objective:
          "Verify SHA-256 and GLB signature, copy into assets/models/, generate .tscn scene, and lint workspace.",
        workspaceKind: "game",
        capability: "game.godot.import_asset",
        nodeTypeId: "node.game.import_glb",
        parameters: {
          inputKey: "model",
        },
        dependsOn: ["stage1-generate-shared-glb", "stage2b-godot-scaffold"],
        inputArtifacts: [{ artifactId: "stage1-generate-shared-glb", alias: "model" }],
        outputSpec: {
          kind: "godot_scene_manifest",
          description: "Godot scene manifest bound to the shared GLB.",
        },
        checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["game-godot-4"],
        },
      },
    ],
  }),
];

export function seedBuiltInPlanTemplates(store: PlatformStore): void {
  for (const template of BUILT_IN_PLAN_TEMPLATES) {
    const existing = store.getPlanTemplate(template.id);
    if (!existing || existing.updatedAt < template.updatedAt) {
      store.savePlanTemplate(template);
    }
  }
}
