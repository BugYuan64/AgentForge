import { type PlanTaskInput, type PlanTemplate, PlanTemplateSchema } from "../contracts/plan.js";
import type { PlatformStore } from "../core/store.js";
import { WORKFLOW_DECISION_GATE_CAPABILITY } from "./workflowNodeRegistry.js";

const BUILTIN_TIMESTAMP = "2026-12-18T03:00:01.000Z";
const WORKFLOW_GATES_TIMESTAMP = "2026-12-20T00:00:00.000Z";

const META_PROMPT_GATES = [
  {
    id: "stage1-select-user-style",
    title: "Choose an Optional User Style Pack",
    objective:
      "Apply the user-supplied style pack if requested. Keep a neutral baseline when the user skips style selection.",
    workspaceKind: "video",
    capability: WORKFLOW_DECISION_GATE_CAPABILITY,
    nodeTypeId: "node.video.select_style_pack",
    controlGate: {
      optionSource: "resource_pool",
      poolKey: "promptPacks",
      autoStrategy: "use_default_option",
      options: [
        { id: "neutral", label: "Keep the neutral baseline", recommended: true },
        { id: "user-supplied", label: "Apply the style pack supplied with the brief" },
      ],
    },
    dependsOn: [],
    outputSpec: { kind: "style_selection", description: "User style pack or neutral baseline." },
  },
  {
    id: "stage2-enrich-meta-prompt",
    title: "Expand and Review the Scene Meta-Prompt",
    objective:
      "Expand the user's meta-prompt into a per-scene plan covering scene detail, color script, shot arrangement, pacing and energy curve, and camera angles. Review it against the selected style and brief.",
    workspaceKind: "video",
    capability: WORKFLOW_DECISION_GATE_CAPABILITY,
    nodeTypeId: "node.video.meta_prompt_enrich",
    dependsOn: ["stage1-select-user-style"],
    outputSpec: { kind: "enriched_meta_prompt", description: "Reviewed per-scene prompts." },
    executorPolicy: { skills: ["narrative-storytelling"] },
  },
] satisfies PlanTaskInput[];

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
        inputArtifacts: [
          { artifactId: "stage2-hd-masters", alias: "master-image", required: false },
        ],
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
        inputArtifacts: [{ artifactId: "stage3-final-assemble", alias: "video" }],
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
        capability: "image.generate_reference",
        parameters: { scope: "project" },
        dependsOn: [],
        outputSpec: {
          kind: "image_png",
          description: "Project-level reference anchoring style and character continuity.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["narrative-storytelling", "diffusion-reference"],
        },
      },
      {
        id: "stage1b-scene-reference-sheet",
        title: "Generate and Review the Scene Reference Sheet",
        objective:
          "Generate per-scene images with inheritStyleBible and inheritProjectReferences enabled. Inspect all scene references together via render_reference_sheet and require visual consistency approval before authoring TSX. If all enabled imageProviders are exhausted, pause the workflow and ask the user how to proceed.",
        workspaceKind: "video",
        capability: "video.render_still",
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
          mode: "adapter",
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
          mode: "adapter",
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
          mode: "adapter",
          skills: ["audio-tts-captions", "visual-qc-review"],
        },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-meta-prompt-to-code-video",
    name: "Meta-Prompt to Code-Animated Video",
    description:
      "Expand a brief into a scene plan, review visual references, animate the shots in Remotion, and verify the mastered video.",
    workspaceKinds: ["video"],
    tags: ["meta-prompt", "scene-reference", "remotion", "video"],
    createdAt: WORKFLOW_GATES_TIMESTAMP,
    updatedAt: WORKFLOW_GATES_TIMESTAMP,
    tasks: [
      ...META_PROMPT_GATES,
      {
        id: "stage3-scene-reference-sheet",
        title: "Review Scene References Before Animation",
        objective:
          "Render and review a reference sheet for visual continuity across scenes. Pure UI, data, or procedural shots marked code_only are exempt from reference images.",
        workspaceKind: "video",
        capability: "video.render_still",
        nodeTypeId: "node.video.scene_reference_sheet",
        parameters: { scope: "all", inheritStyleBible: true, inheritProjectReferences: true },
        dependsOn: ["stage2-enrich-meta-prompt"],
        outputSpec: { kind: "image_png", description: "Reviewed scene reference sheet." },
        executorPolicy: { mode: "adapter", skills: ["diffusion-reference", "visual-qc-review"] },
      },
      {
        id: "stage4-code-driven-animation",
        title: "Animate the Scenes in Remotion",
        objective:
          "Author and preview each shot in TSX. Animate approved plates, match reference-guided scenes to the sheet, and render code_only shots directly from the scene plan.",
        workspaceKind: "video",
        capability: "video.render_shot",
        parameters: { visualDrivers: ["plate_animated", "reference_guided_code", "code_only"] },
        dependsOn: ["stage3-scene-reference-sheet"],
        inputArtifacts: [
          { artifactId: "stage3-scene-reference-sheet", alias: "reference-sheet", required: false },
        ],
        outputSpec: { kind: "video_clip", description: "Preview of the animated scenes." },
        executorPolicy: { mode: "adapter", skills: ["custom-shot-authoring"] },
      },
      {
        id: "stage5-final-mix-and-qc",
        title: "Mix Audio, Render the Master, and Verify Each Shot",
        objective:
          "Sync narration, music, and effects to the storyboard. Normalize loudness, render the final MP4, run verify_qc per shot, and inspect the contact sheet.",
        workspaceKind: "video",
        capability: "video.render_final",
        nodeTypeId: "node.video.render_final",
        parameters: { normalizeLoudness: true, sampleMode: "per_shot" },
        dependsOn: ["stage4-code-driven-animation"],
        inputArtifacts: [{ artifactId: "stage4-code-driven-animation", alias: "scene-preview" }],
        outputSpec: { kind: "video_mp4", description: "Mastered MP4 with per-shot QC." },
        executorPolicy: { mode: "adapter", skills: ["audio-tts-captions", "visual-qc-review"] },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-diffusion-video-pipeline",
    name: "Meta-Prompt to Diffusion Video",
    description:
      "Review enriched scene prompts and keyframes, select a video provider, generate and bind clips to the storyboard, then mix, render, and verify the final video.",
    workspaceKinds: ["video"],
    tags: ["meta-prompt", "scene-reference", "diffusion", "i2v", "video"],
    createdAt: WORKFLOW_GATES_TIMESTAMP,
    updatedAt: WORKFLOW_GATES_TIMESTAMP,
    tasks: [
      ...META_PROMPT_GATES,
      {
        id: "stage3-scene-reference-sheet",
        title: "Lock Scene Keyframes on the Reference Sheet",
        objective:
          "Lock first_frame, last_frame, and tension_keyframe for each scene. Review the sheet for subject, color, and camera continuity before generating motion.",
        workspaceKind: "video",
        capability: "video.render_still",
        nodeTypeId: "node.video.scene_reference_sheet",
        parameters: {
          scope: "all",
          referenceRoles: ["first_frame", "last_frame", "tension_keyframe"],
        },
        dependsOn: ["stage2-enrich-meta-prompt"],
        outputSpec: { kind: "image_png", description: "Reviewed per-scene keyframe sheet." },
        executorPolicy: { mode: "adapter", skills: ["diffusion-reference", "visual-qc-review"] },
      },
      {
        id: "stage4-select-video-provider",
        title: "Select an Enabled Video Provider",
        objective:
          "Select an enabled videoProviders entry that supports the shot's i2v requirements. If none is available, route the approved plates to code animation and label the fallback plate_animated.",
        workspaceKind: "video",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.video.select_video_provider",
        dependsOn: ["stage3-scene-reference-sheet"],
        outputSpec: {
          kind: "provider_selection",
          description: "Video provider or plate_animated route.",
        },
      },
      {
        id: "stage5-generate-diffusion-clips",
        title: "Generate Diffusion Clips from Approved Keyframes",
        objective:
          "Use the selected provider to generate each shot from its approved references and compiled scene prompt.",
        workspaceKind: "video",
        capability: "video.generate_diffusion",
        parameters: {
          prompt: "Compiled per-scene enriched prompt (replace per shot)",
          mode: "i2v",
        },
        dependsOn: ["stage3-scene-reference-sheet", "stage4-select-video-provider"],
        inputArtifacts: [{ artifactId: "stage3-scene-reference-sheet", alias: "first_frame" }],
        outputSpec: { kind: "video_clip", description: "Generated diffusion clip for the shot." },
        executorPolicy: { mode: "adapter", skills: ["diffusion-video-pipeline"] },
      },
      {
        id: "stage6-bind-clips-to-timeline",
        title: "Verify and Bind Clips to the Storyboard",
        objective:
          "Verify each clip's duration, dimensions, fps, and audio against its shot specification. Import the clip as a video asset, bind it to the storyboard, and preview the shot.",
        workspaceKind: "video",
        capability: "video.bind_clip",
        nodeTypeId: "node.video.bind_clip",
        parameters: { shotId: "diffusion-shot-1" },
        dependsOn: ["stage5-generate-diffusion-clips"],
        inputArtifacts: [{ artifactId: "stage5-generate-diffusion-clips", alias: "clip" }],
        outputSpec: { kind: "video_clip", description: "Preview of the bound clip." },
        executorPolicy: { mode: "adapter", skills: ["diffusion-video-pipeline"] },
      },
      {
        id: "stage7-final-mix-and-render",
        title: "Mix Audio and Render the Timeline",
        objective:
          "Sync the soundtrack and clip audio to the storyboard, normalize loudness, and render the assembled timeline.",
        workspaceKind: "video",
        capability: "video.render_final",
        nodeTypeId: "node.video.render_final",
        parameters: { normalizeLoudness: true },
        dependsOn: ["stage6-bind-clips-to-timeline"],
        outputSpec: { kind: "video_mp4", description: "Final MP4 with normalized audio." },
        executorPolicy: { mode: "adapter", skills: ["audio-tts-captions"] },
      },
      {
        id: "stage8-final-qc",
        title: "Verify the Final Video Per Shot",
        objective:
          "Run verify_qc per shot and inspect the contact sheet for motion continuity, reference alignment, and transitions.",
        workspaceKind: "video",
        capability: "video.verify_qc",
        nodeTypeId: "node.qc.final_verify",
        parameters: { sampleMode: "per_shot" },
        dependsOn: ["stage7-final-mix-and-render"],
        inputArtifacts: [{ artifactId: "stage7-final-mix-and-render", alias: "video" }],
        outputSpec: { kind: "qc_report", description: "Final per-shot verification report." },
        executorPolicy: { mode: "adapter", skills: ["visual-qc-review"] },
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
        inputArtifacts: [{ artifactId: "stage3-mix-and-master", alias: "video" }],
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
        inputArtifacts: [{ artifactId: "stage2-render-explainer-master", alias: "video" }],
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
    updatedAt: WORKFLOW_GATES_TIMESTAMP,
    tasks: [
      {
        id: "stage0-select-modeling-provider",
        title: "Select a Modeling Provider",
        objective:
          "Choose an enabled modeling provider or the procedural route for GLB generation.",
        workspaceKind: "modeling",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.modeling.select_provider",
        dependsOn: [],
        outputSpec: { kind: "provider_selection", description: "Selected modeling provider." },
      },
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
        dependsOn: ["stage0-select-modeling-provider"],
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
          bodyMaterialName: "Body",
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
          transparent: true,
          hdriId: "photostudio-softbox",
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
    updatedAt: WORKFLOW_GATES_TIMESTAMP,
    tasks: [
      {
        id: "stage0-select-game-engine",
        title: "Select the Game Engine",
        objective: "Select an enabled Godot 4.x engine and lock it for this game workspace.",
        workspaceKind: "game",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.game.select_engine",
        dependsOn: [],
        outputSpec: { kind: "engine_selection", description: "Game engine for this workspace." },
      },
      {
        id: "stage1-godot-scaffold",
        title: "Scaffold & Lint Godot 4.x Game Workspace",
        objective:
          "Initialize Godot 4 project.godot (config_version=5), starter scene, and main script, gated by game.godot.workspace_lint.",
        workspaceKind: "game",
        capability: "game.godot.scaffold",
        nodeTypeId: "node.game.scaffold",
        parameters: {},
        dependsOn: ["stage0-select-game-engine"],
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
          filename: "main.gd",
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
