import { type PlanTaskInput, type PlanTemplate, PlanTemplateSchema } from "../contracts/plan.js";
import type { PlatformStore } from "../core/store.js";
import { WORKFLOW_DECISION_GATE_CAPABILITY } from "./workflowNodeRegistry.js";

const BUILTIN_TIMESTAMP = "2026-12-18T03:00:01.000Z";
const WORKFLOW_GATES_TIMESTAMP = "2026-12-20T00:00:00.000Z";

const META_PROMPT_GATES = [
  {
    id: "stage2-enrich-meta-prompt",
    title: "Expand and Review the Scene Meta-Prompt",
    objective:
      "Expand the user's meta-prompt into a per-scene plan covering scene detail, color script, shot arrangement, pacing and energy curve, and camera angles. Review it against the brief and any selected domain or style skills.",
    workspaceKind: "video",
    capability: WORKFLOW_DECISION_GATE_CAPABILITY,
    nodeTypeId: "node.video.meta_prompt_enrich",
    dependsOn: [],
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
    workspaceKinds: ["video", "image"],
    tags: ["static-visual", "contact-sheet", "series", "poster", "image", "track-a"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: "2026-12-29T00:00:00.000Z",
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
        workspaceKind: "image",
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
          "Author each approved scene in pure procedural TSX (`code_motion` or `reference_guided_code`) using shared world modules, layered Canvas/WebGL/Three.js/SVG motion, lighting, particles, and subtitles. Render a still and run compare_with_reference when reference-guided.",
        workspaceKind: "video",
        capability: "video.render_shot",
        parameters: { visualDrivers: ["code_motion", "reference_guided_code"] },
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
          "Author and preview each shot in pure procedural TSX (`code_motion`, `reference_guided_code`, or `code_only`) directly from the scene plan and shared world engine.",
        workspaceKind: "video",
        capability: "video.render_shot",
        parameters: { visualDrivers: ["code_motion", "reference_guided_code", "code_only"] },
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
          "Select an enabled videoProviders entry that supports the shot's i2v requirements. If none is available, either request user approval (Option B) to enable a diffusion provider or switch explicitly to pure procedural `code_motion`.",
        workspaceKind: "video",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.video.select_video_provider",
        dependsOn: ["stage3-scene-reference-sheet"],
        outputSpec: {
          kind: "provider_selection",
          description: "Enabled diffusion video provider or explicit `code_motion` route.",
        },
      },
      {
        id: "stage5a-generate-draft",
        title: "Generate 480p Diffusion Draft Clips",
        objective:
          "Generate low-resolution draft takes (e.g. 480p) using the selected provider while recording jobId/workRef/seed in diffusion/jobs.json for safe promotion without re-rolling. Bind only isolated single-frame images (never a multi-tile reference sheet) as first_frame/last_frame.",
        workspaceKind: "video",
        capability: "video.generate_diffusion",
        parameters: {
          prompt: "Compiled per-scene enriched prompt (replace per shot)",
          mode: "i2v",
          draftOnly: true,
          stage: "draft",
          resolution: "480p",
        },
        dependsOn: ["stage3-scene-reference-sheet", "stage4-select-video-provider"],
        outputSpec: { kind: "video_clip", description: "480p diffusion draft clip." },
        executorPolicy: { mode: "adapter", skills: ["diffusion-video-pipeline"] },
      },
      {
        id: "stage5b-draft-qc-gate",
        title: "Verify and Approve Draft Before Final Spend",
        objective:
          "Run clipVerify temporal/jitter/flicker and anchor-alignment checks on the 480p draft plus multimodal visual review. Approve only clean drafts before promoting to 1080p final.",
        workspaceKind: "video",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.video.review_diffusion_draft",
        dependsOn: ["stage5a-generate-draft"],
        inputArtifacts: [{ artifactId: "stage5a-generate-draft", alias: "draft_clip" }],
        outputSpec: {
          kind: "draft_approval",
          description: "Verified draft verdict allowing promotion to final resolution.",
        },
      },
      {
        id: "stage5c-promote-final",
        title: "Promote Approved Draft to 1080p Final Clip",
        objective:
          "Promote the approved draft take in-place via Kling draft_to_final_video (sourceWorkRef / draftJobId extracted from draft_clip metadata — never passed as --image) or seed-locked ComfyUI final workflow, then verify draft-to-final consistency.",
        workspaceKind: "video",
        capability: "video.generate_diffusion",
        parameters: {
          prompt: "Compiled per-scene enriched prompt (replace per shot)",
          mode: "i2v",
          draftOnly: false,
          stage: "final",
          resolution: "1080p",
        },
        dependsOn: ["stage5b-draft-qc-gate"],
        inputArtifacts: [{ artifactId: "stage5a-generate-draft", alias: "draft_clip" }],
        outputSpec: { kind: "video_clip", description: "Final 1080p diffusion clip." },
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
        dependsOn: ["stage5c-promote-final"],
        inputArtifacts: [{ artifactId: "stage5c-promote-final", alias: "clip" }],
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
    workspaceKinds: ["modeling", "image"],
    tags: ["3d", "modeling", "blender", "sculta", "pbr", "poster"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: "2026-12-29T00:00:00.000Z",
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
        workspaceKind: "image",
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
    name: "Godot 4.x Playable Slice & Dual-Track Verification Workflow",
    description:
      "Lock the Godot 4.x engine, enrich the game design, scaffold and author the playable slice, then verify headlessly and graphically, review, approve, and report.",
    workspaceKinds: ["game"],
    tags: ["game", "godot", "gdscript", "headless", "playable", "slice-gate"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: "2026-12-30T00:00:00.000Z",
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
        id: "stage1-enrich-game-prompt",
        title: "Enrich Game Design Prompt & Criteria",
        objective:
          "Expand core loop, controls, camera/viewport, figure-ground readability, audio cues, win/fail/reset, and dual-track verification criteria into game-design-manifest.json.",
        workspaceKind: "game",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.game.meta_prompt_enrich",
        dependsOn: ["stage0-select-game-engine"],
        outputSpec: {
          kind: "game_design_manifest",
          description: "Reviewed game design contract.",
        },
        executorPolicy: { skills: ["game-director-workflow", "game-godot-4"] },
      },
      {
        id: "stage2-godot-scaffold",
        title: "Scaffold & Lint Godot 4.x Game Workspace",
        objective:
          "Initialize Godot 4 project.godot (config_version=5), starter scene, and main script without overwriting existing files, gated by game.godot.workspace_lint.",
        workspaceKind: "game",
        capability: "game.godot.scaffold",
        nodeTypeId: "node.game.scaffold",
        parameters: {},
        dependsOn: ["stage1-enrich-game-prompt"],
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
        id: "stage3-write-core-script",
        title: "Author Core Gameplay GDScript",
        objective:
          "Stage sandbox-checked GDScript gameplay logic under scripts/ and verify workspace integrity.",
        workspaceKind: "game",
        capability: "game.godot.write_script",
        nodeTypeId: "node.game.author_scripts",
        parameters: {
          filename: "main.gd",
          content: "extends Node3D\n\nfunc _ready() -> void:\n\tpass\n",
        },
        dependsOn: ["stage2-godot-scaffold"],
        outputSpec: {
          kind: "godot_script",
          description: "Validated gameplay GDScript file.",
        },
        checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["game-gdscript-logic", "game-godot-4"],
        },
      },
      {
        id: "author_scenes",
        title: "Author the Playable Scene",
        objective: "Build the main Godot scene and connect the gameplay script.",
        workspaceKind: "game",
        capability: "game.godot.author_scene",
        nodeTypeId: "node.game.author_scenes",
        dependsOn: ["stage2-godot-scaffold"],
        parameters: {
          sceneName: "main",
          content: `\
[gd_scene load_steps=3 format=3]

[ext_resource type="Script" path="res://scripts/main.gd" id="1"]

[sub_resource type="BoxMesh" id="BoxMesh_main"]

[node name="Main" type="Node3D"]
script = ExtResource("1")

[node name="Camera" type="Camera3D" parent="."]
position = Vector3(0, 0, 4)
current = true

[node name="Light" type="DirectionalLight3D" parent="."]
rotation_degrees = Vector3(-30, -30, 0)

[node name="Box" type="MeshInstance3D" parent="."]
mesh = SubResource("BoxMesh_main")
`,
        },
        outputSpec: { kind: "godot_scene", description: "Authored Godot gameplay scene." },
        checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
        executorPolicy: { mode: "adapter", skills: ["game-scene-shader", "game-godot-4"] },
      },
      {
        id: "stage4-headless-verify",
        title: "Run Godot Headless Import & Script Parse Check",
        objective:
          "Execute Godot 4.x --headless import and GDScript verification (Dummy renderer) and archive check report.",
        workspaceKind: "game",
        capability: "game.godot.headless_check",
        nodeTypeId: "node.game.headless_verify",
        parameters: {},
        dependsOn: ["stage3-write-core-script", "author_scenes"],
        outputSpec: {
          kind: "godot_check_report",
          description: "Godot headless import and GDScript verification report.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["game-godot-4"],
        },
      },
      {
        id: "stage5-visual-capture",
        title: "Capture Multi-State Game Visual Evidence",
        objective:
          "Capture rendered PNG evidence in a real graphics session when available (honestly recording unavailable otherwise).",
        workspaceKind: "game",
        capability: "game.godot.visual_capture",
        nodeTypeId: "node.game.visual_capture",
        parameters: {},
        dependsOn: ["stage4-headless-verify"],
        outputSpec: {
          kind: "image",
          description: "Persisted game visual capture PNG.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["game-godot-4"],
        },
      },
      {
        id: "visual_review",
        title: "Review Captured Gameplay",
        objective: "Review the graphical captures against the game design and prior findings.",
        workspaceKind: "game",
        capability: "game.godot.visual_review",
        nodeTypeId: "node.game.visual_review",
        dependsOn: ["stage5-visual-capture"],
        outputSpec: {
          kind: "visual_review_report",
          description: "Game visual review and scorecard.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["game-visual-review-rubric", "visual-qc-review", "game-godot-4"],
        },
      },
      {
        id: "stage6-slice-gate",
        title: "Approve Playable Slice Before Release Export",
        objective:
          "Inspect the headless report, capture evidence, and visual review before approving export.",
        workspaceKind: "game",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.game.slice_gate",
        dependsOn: ["stage4-headless-verify", "stage5-visual-capture", "visual_review"],
        outputSpec: {
          kind: "slice_approval",
          description: "Explicit slice verdict bound to workspace contentHash.",
        },
        executorPolicy: { skills: ["game-godot-4", "visual-qc-review"] },
      },
      {
        id: "delivery_report",
        title: "Build the Playable Slice Delivery Report",
        objective: "Aggregate workspace state, verification evidence, and visual review findings.",
        workspaceKind: "game",
        capability: "game.godot.report",
        nodeTypeId: "node.game.report",
        dependsOn: ["stage6-slice-gate"],
        outputSpec: {
          kind: "game_report",
          description: "SHA-256 verified delivery report package.",
        },
        executorPolicy: { mode: "adapter", skills: ["game-godot-4"] },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-image-to-game-2d-slice",
    name: "Image Asset to Godot 4.x 2D Playable Slice",
    description:
      "Generate a 2D plate in Image Studio, import it into a Godot 4.x 2D workspace, and verify and review the playable slice.",
    workspaceKinds: ["image", "game"],
    tags: ["cross-domain", "image", "2d", "game", "godot"],
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    tasks: [
      {
        id: "generate_plate",
        title: "Generate the 2D Game Plate",
        objective: "Generate a PNG background plate for a top-down 2D playfield.",
        workspaceKind: "image",
        capability: "image.generate",
        nodeTypeId: "node.image.generate",
        dependsOn: [],
        parameters: {
          prompt:
            "A top-down game arena background with an open playfield and no characters or interface elements.",
          outputFilename: "game-plate.png",
          width: 1024,
          height: 576,
        },
        outputSpec: { kind: "image_png", description: "PNG plate for the Godot 2D scene." },
        executorPolicy: { mode: "adapter", skills: ["image-generation-pipeline"] },
      },
      {
        id: "scaffold_2d",
        title: "Scaffold the Godot 2D Workspace",
        objective: "Initialize a Godot project with a Node2D main scene.",
        workspaceKind: "game",
        capability: "game.godot.scaffold",
        nodeTypeId: "node.game.scaffold",
        dependsOn: [],
        parameters: { dimension: "2d" },
        outputSpec: { kind: "godot_scene_manifest", description: "Initialized 2D workspace." },
        checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
        executorPolicy: { mode: "adapter", skills: ["game-godot-4"] },
      },
      {
        id: "import_plate",
        title: "Import the Verified Image Plate",
        objective: "Verify the upstream PNG digest and register the plate as a Godot texture.",
        workspaceKind: "game",
        capability: "game.godot.import_asset",
        nodeTypeId: "node.game.import_assets",
        dependsOn: ["generate_plate", "scaffold_2d"],
        inputArtifacts: [{ artifactId: "generate_plate", alias: "plate", required: true }],
        parameters: { inputKey: "plate", filename: "game-plate.png" },
        outputSpec: {
          kind: "godot_scene_manifest",
          description: "Registered texture and source digest.",
        },
        checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
        executorPolicy: { mode: "adapter", skills: ["game-godot-4"] },
      },
      {
        id: "author_scripts",
        title: "Author 2D Player Movement",
        objective: "Move the player with arrow keys and keep it inside the playfield.",
        workspaceKind: "game",
        capability: "game.godot.write_script",
        nodeTypeId: "node.game.author_scripts",
        dependsOn: ["scaffold_2d"],
        parameters: {
          filename: "main.gd",
          content: `\
extends Node2D

func _process(delta: float) -> void:
\tvar direction := Input.get_vector("ui_left", "ui_right", "ui_up", "ui_down")
\t$Player.position = ($Player.position + direction * 240.0 * delta).clamp(Vector2(16, 16), Vector2(1008, 560))
`,
        },
        outputSpec: { kind: "godot_script", description: "Validated Node2D movement script." },
        checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
        executorPolicy: { mode: "adapter", skills: ["game-gdscript-logic", "game-godot-4"] },
      },
      {
        id: "author_scenes",
        title: "Compose the 2D Playfield",
        objective: "Bind the imported plate and player script into the main Godot scene.",
        workspaceKind: "game",
        capability: "game.godot.author_scene",
        nodeTypeId: "node.game.author_scenes",
        dependsOn: ["import_plate", "author_scripts"],
        parameters: {
          sceneName: "main",
          content: `\
[gd_scene load_steps=3 format=3]

[ext_resource type="Script" path="res://scripts/main.gd" id="1"]
[ext_resource type="Texture2D" path="res://assets/textures/game-plate.png" id="2"]

[node name="Main" type="Node2D"]
script = ExtResource("1")

[node name="Background" type="TextureRect" parent="."]
offset_right = 1024.0
offset_bottom = 576.0
mouse_filter = 2
texture = ExtResource("2")
expand_mode = 1

[node name="Player" type="Polygon2D" parent="."]
position = Vector2(512, 288)
color = Color(1, 0.85, 0.2, 1)
polygon = PackedVector2Array(0, -14, 12, 0, 0, 14, -12, 0)
`,
        },
        outputSpec: { kind: "godot_scene", description: "2D main scene using the imported plate." },
        checks: [{ checkerId: "game.godot.workspace_lint", required: true }],
        executorPolicy: { mode: "adapter", skills: ["game-scene-shader", "game-godot-4"] },
      },
      {
        id: "headless_verify",
        title: "Verify Godot Import and Script Parsing",
        objective: "Verify the imported texture, main scene, and GDScript headlessly.",
        workspaceKind: "game",
        capability: "game.godot.headless_check",
        nodeTypeId: "node.game.headless_verify",
        dependsOn: ["author_scenes"],
        outputSpec: { kind: "godot_check_report", description: "Headless verification results." },
        executorPolicy: { mode: "adapter", skills: ["game-godot-4"] },
      },
      {
        id: "visual_capture",
        title: "Capture the Rendered 2D Playfield",
        objective: "Capture a graphical PNG of the assembled game scene.",
        workspaceKind: "game",
        capability: "game.godot.visual_capture",
        nodeTypeId: "node.game.visual_capture",
        dependsOn: ["headless_verify"],
        outputSpec: { kind: "image", description: "Rendered 2D gameplay capture." },
        executorPolicy: { mode: "adapter", skills: ["game-godot-4"] },
      },
      {
        id: "visual_review",
        title: "Review the 2D Playable Slice",
        objective:
          "Review player visibility, background composition, and the readability of the game state.",
        workspaceKind: "game",
        capability: "game.godot.visual_review",
        nodeTypeId: "node.game.visual_review",
        dependsOn: ["visual_capture"],
        outputSpec: {
          kind: "visual_review_report",
          description: "Visual review and game scorecard.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["game-visual-review-rubric", "visual-qc-review", "game-godot-4"],
        },
      },
      {
        id: "slice_gate",
        title: "Approve the 2D Playable Slice",
        objective:
          "Approve the slice after reviewing the headless report, capture, and visual review.",
        workspaceKind: "game",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.game.slice_gate",
        dependsOn: ["headless_verify", "visual_capture", "visual_review"],
        outputSpec: {
          kind: "slice_approval",
          description: "Explicit approval of the 2D playable slice.",
        },
        executorPolicy: { skills: ["game-godot-4", "visual-qc-review"] },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-godot-4-release-export",
    name: "Godot 4.x Verified Slice to Release Export & Report",
    description:
      "Promote an approved playable slice through export template preflight, --export-release packaging, signature verification, and SHA-256 tamper-checked delivery report.",
    workspaceKinds: ["game"],
    tags: ["game", "godot", "export", "release", "report"],
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    tasks: [
      {
        id: "stage1-slice-gate",
        title: "Confirm Approved Playable Slice",
        objective:
          "Verify latest-verified-slice.json matches current workspace contentHash before spending export time.",
        workspaceKind: "game",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.game.slice_gate",
        dependsOn: [],
        outputSpec: {
          kind: "slice_approval",
          description: "Approved playable slice receipt.",
        },
      },
      {
        id: "stage2-release-export",
        title: "Run Version-Matched Release Export",
        objective:
          'Validate export_presets.cfg and exact Godot export templates match, execute --export-release, and verify package signature. Callers must override preset and filename in parameters, for example { preset: "Windows Desktop", filename: "build/game.exe" }.',
        workspaceKind: "game",
        capability: "game.godot.export",
        nodeTypeId: "node.game.export",
        parameters: {},
        dependsOn: ["stage1-slice-gate"],
        outputSpec: {
          kind: "godot_export",
          description: "Verified release package artifact.",
        },
        checks: [{ checkerId: "game.godot.export_readiness", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["game-godot-4"],
        },
      },
      {
        id: "stage3-delivery-report",
        title: "Build Tamper-Checked Game Delivery Report",
        objective:
          "Aggregate workspace manifest, ledger, slice receipt, export digest, and unverified items into report.json and report.md.",
        workspaceKind: "game",
        capability: "game.godot.report",
        nodeTypeId: "node.game.report",
        parameters: {},
        dependsOn: ["stage2-release-export"],
        outputSpec: {
          kind: "game_report",
          description: "SHA-256 verified delivery report package.",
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
          renderMode: "none",
        },
        dependsOn: ["stage1-generate-shared-glb"],
        inputArtifacts: [{ artifactId: "stage1-generate-shared-glb", alias: "model" }],
        outputSpec: {
          kind: "scene_manifest",
          description: "Video 3D showcase manifest bound to the shared GLB.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["3d-sculta-showcase"],
        },
      },
      {
        id: "stage2a2-video-render",
        title: "Render Video 3D Showcase Timeline",
        objective:
          "Render the video showcase workspace timeline containing the shared GLB shot to an MP4 deliverable.",
        workspaceKind: "video",
        capability: "video.render_final",
        nodeTypeId: "node.video.render_final",
        parameters: {},
        dependsOn: ["stage2a-video-showcase"],
        outputSpec: {
          kind: "video_mp4",
          description: "Rendered MP4 video showcase deliverable.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["3d-sculta-showcase"],
        },
      },
      {
        id: "stage3a-video-qc",
        title: "Verify Video 3D Showcase QC",
        objective:
          "Run automated video QC and generate contact-sheet evidence for the rendered 3D showcase MP4.",
        workspaceKind: "video",
        capability: "video.verify_qc",
        nodeTypeId: "node.qc.final_verify",
        parameters: {
          sampleMode: "even",
        },
        dependsOn: ["stage2a2-video-render"],
        inputArtifacts: [{ artifactId: "stage2a2-video-render", alias: "video" }],
        outputSpec: {
          kind: "qc_report",
          description: "Video showcase QC report and contact sheet.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["visual-qc-review"],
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
      {
        id: "stage4b-godot-headless-verify",
        title: "Run Godot Headless Import & Script Parse Check",
        objective:
          "Execute Godot 4.x --headless import and GDScript verification (Dummy renderer) after importing the shared GLB.",
        workspaceKind: "game",
        capability: "game.godot.headless_check",
        nodeTypeId: "node.game.headless_verify",
        parameters: {},
        dependsOn: ["stage3b-godot-import-glb"],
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
    id: "dag-modeling-blender-scene",
    name: "Blender 5.3 Scene Authoring -> Smoke Gate -> Final Render -> QC",
    description:
      "Closed-loop Blender scene workflow: select modeling engine, enrich spec, author & AST-verify bpy script, review low-res smoke draft, render final frames, and run modeling QC.",
    workspaceKinds: ["modeling"],
    tags: ["modeling", "blender", "bpy", "cycles", "eevee", "qc"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage0-select-modeling-provider",
        title: "Select Modeling Provider",
        objective: "Choose an enabled modeling provider (blender-bpy recommended for scenes).",
        workspaceKind: "modeling",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.modeling.select_provider",
        dependsOn: [],
        outputSpec: { kind: "provider_selection", description: "Selected modeling provider." },
      },
      {
        id: "stage1-author-and-verify-script",
        title: "Author & Verify Blender Scene Script",
        objective:
          "Author bpy scene script and run AST/5.3 compatibility/security verification plus low-res smoke frames.",
        workspaceKind: "modeling",
        capability: "modeling.author_blender_scene",
        nodeTypeId: "node.modeling.script_verify",
        parameters: { smokeRender: true },
        dependsOn: ["stage0-select-modeling-provider"],
        outputSpec: { kind: "script", description: "Verified Blender scene script." },
        checks: [{ checkerId: "modeling.blender_script_verify", required: true }],
        executorPolicy: { mode: "adapter", skills: ["3d-blender-modeling"] },
      },
      {
        id: "stage2-review-smoke-draft",
        title: "Review Smoke Draft Preview",
        objective:
          "Approve low-res EEVEE/Cycles smoke frames before committing to full final render.",
        workspaceKind: "modeling",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.modeling.review_smoke_draft",
        dependsOn: ["stage1-author-and-verify-script"],
        inputArtifacts: [{ artifactId: "stage1-author-and-verify-script", alias: "script" }],
        outputSpec: { kind: "draft_approval", description: "Smoke draft approval gate." },
      },
      {
        id: "stage3-render-scene-final",
        title: "Render Final Blender Scene",
        objective: "Render approved Blender scene script behind the serialized gpu_render lock.",
        workspaceKind: "modeling",
        capability: "modeling.render_scene",
        nodeTypeId: "node.modeling.render_scene_final",
        parameters: { engine: "CYCLES", width: 1920, height: 1080 },
        dependsOn: ["stage2-review-smoke-draft"],
        inputArtifacts: [{ artifactId: "stage1-author-and-verify-script", alias: "script" }],
        outputSpec: { kind: "image", description: "Final rendered scene frame(s)." },
        executorPolicy: { mode: "adapter", skills: ["3d-blender-modeling"] },
      },
      {
        id: "stage4-modeling-qc",
        title: "Run Modeling QC & Contact Sheet",
        objective:
          "Run deterministic 3D/render QC checks and archive immutable verification receipt.",
        workspaceKind: "modeling",
        capability: "modeling.qc",
        nodeTypeId: "node.modeling.qc_and_visual_review",
        dependsOn: ["stage3-render-scene-final"],
        inputArtifacts: [{ artifactId: "stage3-render-scene-final", alias: "render" }],
        outputSpec: { kind: "qc_report", description: "Modeling QC verification report." },
        executorPolicy: { mode: "adapter", skills: ["3d-blender-modeling", "visual-qc-review"] },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-modeling-sculta-cad",
    name: "Sculta Parametric CAD -> PBR Material -> Turntable -> QC",
    description:
      "Closed-loop precision CAD workflow: select provider, generate watertight GLB via Sculta/preset, apply non-destructive PBR material, render turntable views, and run modeling QC.",
    workspaceKinds: ["modeling"],
    tags: ["modeling", "cad", "sculta", "pbr", "turntable", "qc"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage0-select-cad-provider",
        title: "Select CAD Modeling Provider",
        objective:
          "Select sculta-parametric (or enabled modeling fallback) for precision geometry.",
        workspaceKind: "modeling",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.modeling.select_provider",
        dependsOn: [],
        outputSpec: { kind: "provider_selection", description: "Selected CAD provider." },
      },
      {
        id: "stage1-generate-cad-glb",
        title: "Generate Watertight CAD GLB",
        objective: "Generate and verify a watertight GLB 2.0 model artifact.",
        workspaceKind: "modeling",
        capability: "modeling.generate_glb",
        nodeTypeId: "node.modeling.generate_glb",
        parameters: { outputFilename: "cad-part.glb" },
        dependsOn: ["stage0-select-cad-provider"],
        outputSpec: { kind: "model_3d", description: "Verified CAD GLB artifact." },
        checks: [{ checkerId: "modeling.glb_verify", required: true }],
        executorPolicy: { mode: "adapter", skills: ["3d-sculta-showcase"] },
      },
      {
        id: "stage2-apply-pbr-material",
        title: "Embed PBR Material Non-Destructively",
        objective: "Embed catalog PBR maps into the GLB without mutating source geometry.",
        workspaceKind: "modeling",
        capability: "modeling.apply_material",
        nodeTypeId: "node.modeling.apply_material",
        parameters: { materialId: "brushed-metal", outputFilename: "cad-part-pbr.glb" },
        dependsOn: ["stage1-generate-cad-glb"],
        inputArtifacts: [{ artifactId: "stage1-generate-cad-glb", alias: "model" }],
        outputSpec: { kind: "model_3d", description: "Materialized CAD GLB artifact." },
        checks: [{ checkerId: "modeling.glb_verify", required: true }],
        executorPolicy: { mode: "adapter", skills: ["3d-sculta-showcase"] },
      },
      {
        id: "stage3-render-turntable",
        title: "Render 360-degree CAD Turntable",
        objective:
          "Render studio turntable frames for multi-angle silhouette and bevel inspection.",
        workspaceKind: "modeling",
        capability: "modeling.turntable",
        nodeTypeId: "node.modeling.render_turntable",
        parameters: { frames: 8, width: 960, height: 540, samples: 8, engine: "EEVEE" },
        dependsOn: ["stage2-apply-pbr-material"],
        inputArtifacts: [{ artifactId: "stage2-apply-pbr-material", alias: "model" }],
        outputSpec: { kind: "image", description: "Turntable inspection frame(s)." },
        executorPolicy: { mode: "adapter", skills: ["3d-blender-modeling", "3d-sculta-showcase"] },
      },
      {
        id: "stage4-cad-qc",
        title: "Run CAD Modeling QC",
        objective: "Validate GLB bounds, mesh budget, and rendered turntable frames.",
        workspaceKind: "modeling",
        capability: "modeling.qc",
        nodeTypeId: "node.modeling.qc_and_visual_review",
        dependsOn: ["stage2-apply-pbr-material", "stage3-render-turntable"],
        inputArtifacts: [{ artifactId: "stage2-apply-pbr-material", alias: "model" }],
        outputSpec: { kind: "qc_report", description: "CAD modeling QC verification report." },
        executorPolicy: { mode: "adapter", skills: ["3d-sculta-showcase", "visual-qc-review"] },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-reference-video-replication-hybrid",
    name: "Reference Video Breakdown -> Dual-Track Hybrid Replication",
    description:
      "Import a reference video, decompose it into scdet segments with keyframes and audio beats/ASR, annotate semantics via multimodal review gate, replicate segments via Remotion (Video-Code) and/or Kling/ComfyUI (Video-Diffusion), and verify sequence fidelity.",
    workspaceKinds: ["video"],
    tags: ["reference-video", "replication", "hybrid", "remotion", "diffusion", "sequence-compare"],
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    tasks: [
      {
        id: "stage1-analyze-reference-video",
        title: "Decompose Reference Video & Audio",
        objective:
          "Run reference_manage(analyze_video) on the imported video to produce reference-breakdown.json, isolated per-segment first/mid/last keyframes, review contact-sheet.png, and BPM/beatFrames (plus optional ASR if asr-whisper is enabled).",
        workspaceKind: "video",
        capability: "video.analyze_reference",
        nodeTypeId: "node.video.analyze_reference_video",
        parameters: { analyzeAudio: true, runAsr: true },
        dependsOn: [],
        outputSpec: {
          kind: "reference_breakdown",
          description: "Structured breakdown JSON, isolated keyframes, and review contact sheet.",
        },
        executorPolicy: { mode: "adapter", skills: ["video-reference-replication"] },
      },
      {
        id: "stage2-review-replication-blueprint",
        title: "Annotate Semantics & Confirm Dual-Track Plan",
        objective:
          "Inspect contact-sheet.png to fill cameraMove, shotScale, transitionIn, layout/typography, and narrative notes, and decide per-segment code vs diffusion routing before generating shots.",
        workspaceKind: "video",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.video.review_replication_blueprint",
        dependsOn: ["stage1-analyze-reference-video"],
        inputArtifacts: [{ artifactId: "stage1-analyze-reference-video", alias: "breakdown" }],
        outputSpec: {
          kind: "replication_draft",
          description: "Approved dual-track replication blueprint and storyboard draft.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["video-reference-replication", "narrative-storytelling"],
        },
      },
      {
        id: "stage3a-author-code-segments",
        title: "Author Remotion Code Segments",
        objective:
          "Generate or refine code-driven shots via shot_code using the draft storyboard, themeOverrides, and beatFrames, calibrating frames via reference_manage(compare).",
        workspaceKind: "video",
        capability: "video.render_still",
        nodeTypeId: "node.video.storyboard_lock",
        dependsOn: ["stage2-review-replication-blueprint"],
        outputSpec: { kind: "image_png", description: "Calibrated code-segment preview still." },
        executorPolicy: {
          mode: "adapter",
          skills: ["video-reference-replication", "custom-shot-authoring"],
        },
      },
      {
        id: "stage3b-generate-diffusion-segments",
        title: "Generate Diffusion Segments (480p Draft -> Final)",
        objective:
          "For segments routed to Video-Diffusion, trim pacing_video clips non-destructively, bind isolated single-frame anchors, run 480p draft -> verify_clip -> approve_draft -> 1080p final (requires enabled videoProviders).",
        workspaceKind: "video",
        capability: "video.generate_diffusion",
        nodeTypeId: "node.video.generate_diffusion",
        dependsOn: ["stage2-review-replication-blueprint"],
        outputSpec: { kind: "video_clip", description: "Verified diffusion segment clip(s)." },
        executorPolicy: {
          mode: "adapter",
          skills: ["video-reference-replication", "diffusion-video-pipeline"],
        },
      },
      {
        id: "stage4-render-final-video",
        title: "Assemble & Master Final Replication Video",
        objective:
          "Render the full assembled storyboard with beat alignment and -14 LUFS loudness normalization.",
        workspaceKind: "video",
        capability: "video.render_final",
        nodeTypeId: "node.video.render_final",
        parameters: { normalizeLoudness: true },
        dependsOn: ["stage3a-author-code-segments", "stage3b-generate-diffusion-segments"],
        outputSpec: { kind: "video_mp4", description: "Final replicated MP4 deliverable." },
        executorPolicy: { mode: "adapter", skills: ["video-reference-replication"] },
      },
      {
        id: "stage5-compare-and-qc",
        title: "Compare Sequence Fidelity & Final QC",
        objective:
          "Run reference_manage(compare_video) plus qc_and_report(verify_qc) and inspect comparison-strip.png and contact-sheet.png before acceptance.",
        workspaceKind: "video",
        capability: "video.compare_sequence",
        nodeTypeId: "node.video.compare_sequence_fidelity",
        dependsOn: ["stage4-render-final-video"],
        inputArtifacts: [{ artifactId: "stage4-render-final-video", alias: "candidate-video" }],
        outputSpec: {
          kind: "qc_report",
          description: "Sequence fidelity comparison report, strip PNG, and final QC verification.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["video-reference-replication", "visual-qc-review"],
        },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-image-studio-pipeline",
    name: "Standalone Image Studio Pipeline (Generate -> Edit -> Inspect)",
    description:
      "Standalone Image domain workflow: select an enabled image provider, generate or render precision HTML/CSS/SVG assets, run deterministic crop/upscale/contact-sheet edits, and verify visual tokens before handoff.",
    workspaceKinds: ["image"],
    tags: ["image", "image-studio", "precision-render", "diffusion", "handoff"],
    createdAt: WORKFLOW_GATES_TIMESTAMP,
    updatedAt: WORKFLOW_GATES_TIMESTAMP,
    tasks: [
      {
        id: "stage1-select-image-provider",
        title: "Select Image Generation Provider",
        objective: "Confirm the active enabled image provider from the unified resource pool.",
        workspaceKind: "image",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.image.select_provider",
        dependsOn: [],
        outputSpec: { kind: "decision", description: "Selected enabled image provider." },
        executorPolicy: { mode: "adapter", skills: ["image-director-workflow"] },
      },
      {
        id: "stage2-generate-hero-image",
        title: "Generate or Import Hero Image Asset",
        objective:
          "Produce or import the hero image asset inside the standalone Image Studio workspace.",
        workspaceKind: "image",
        capability: "image.generate",
        nodeTypeId: "node.image.generate",
        dependsOn: ["stage1-select-image-provider"],
        outputSpec: { kind: "image_png", description: "Generated or imported hero PNG asset." },
        executorPolicy: { mode: "adapter", skills: ["image-generation-pipeline"] },
      },
      {
        id: "stage3-edit-and-compose",
        title: "Crop, Upscale, or Compose Contact Sheet",
        objective:
          "Run deterministic image edits (crop, upscale, parallax layers, or contact sheet) for review and delivery.",
        workspaceKind: "image",
        capability: "image.edit",
        nodeTypeId: "node.image.edit",
        dependsOn: ["stage2-generate-hero-image"],
        inputArtifacts: [{ artifactId: "stage2-generate-hero-image", alias: "source" }],
        outputSpec: { kind: "image_png", description: "Edited or composed image output." },
        executorPolicy: { mode: "adapter", skills: ["image-precision-render"] },
      },
      {
        id: "stage4-inspect-tokens",
        title: "Inspect Image Visual Tokens & QC",
        objective:
          "Extract deterministic dimensions, palette swatches, contrast spread, and focal composition tokens for visual review.",
        workspaceKind: "image",
        capability: "image.inspect",
        nodeTypeId: "node.image.inspect",
        dependsOn: ["stage3-edit-and-compose"],
        inputArtifacts: [{ artifactId: "stage3-edit-and-compose", alias: "source" }],
        outputSpec: { kind: "report", description: "Image visual token inspection report." },
        executorPolicy: { mode: "adapter", skills: ["image-visual-review-rubric"] },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-web-h5-playable-game",
    name: "Web/H5 (Three.js / Canvas 2D) Dual-Platform Playable Game Workflow",
    description:
      "Select the Web/H5 runtime, lock gameplay feel & curvature contracts, scaffold and author modular ES game systems across specialized workers, verify SOCD/physics/dual-viewport playtests in headless Chromium, run 7-axis heterogeneous visual review, and export an offline dual-platform bundle.",
    workspaceKinds: ["game"],
    tags: ["game", "web_h5", "threejs", "canvas2d", "mobile", "pc", "playtest", "offline"],
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    tasks: [
      {
        id: "stage0-select-game-engine",
        title: "Select the Web/H5 Game Engine",
        objective:
          "Confirm the enabled web_h5 game engine for lightweight dual-platform (mobile portrait + PC landscape) offline delivery.",
        workspaceKind: "game",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.game.select_engine",
        dependsOn: [],
        outputSpec: { kind: "engine_selection", description: "Locked web_h5 engine selection." },
      },
      {
        id: "stage1-enrich-game-contract",
        title: "Lock Gameplay Feel, Curvature & Asset Contract",
        objective:
          "Compile game-design-manifest.json with SOCD input semantics, kinematics/curvature bounds, symbolic motifs, forbidden literal copy, and multi-viewport playtest scenarios.",
        workspaceKind: "game",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.game.meta_prompt_enrich",
        dependsOn: ["stage0-select-game-engine"],
        outputSpec: {
          kind: "game_design_manifest",
          description: "Verified gameplay feel and architecture contract.",
        },
        executorPolicy: {
          skills: ["game-director-workflow", "game-web-h5", "game-feel-and-level-math"],
        },
      },
      {
        id: "stage2-web-h5-scaffold",
        title: "Scaffold Offline Web/H5 Game Workspace",
        objective:
          "Initialize modular src/core, src/scenes, assets/, tests/, and SOCD starter scaffold with workspace lint.",
        workspaceKind: "game",
        capability: "game.web_h5.scaffold",
        nodeTypeId: "node.game.web_h5_scaffold",
        parameters: { viewportProfile: "dual_mobile_pc", dimension: "3d" },
        dependsOn: ["stage1-enrich-game-contract"],
        outputSpec: {
          kind: "web_h5_manifest",
          description: "Initialized Web/H5 workspace manifest.",
        },
        checks: [{ checkerId: "game.web_h5.workspace_lint", required: true }],
        executorPolicy: { mode: "adapter", skills: ["game-web-h5"] },
      },
      {
        id: "stage3-author-modules",
        title: "Author Modular Physics, Levels, Scene/HUD & Tests",
        objective:
          "Author modular core physics/SOCD input, curvature-validated levels, stylized Three.js/Canvas scene + safe-area HUD, and automated tests.",
        workspaceKind: "game",
        capability: "game.web_h5.author",
        nodeTypeId: "node.game.web_h5_author",
        dependsOn: ["stage2-web-h5-scaffold"],
        outputSpec: { kind: "web_h5_manifest", description: "Validated Web/H5 game modules." },
        checks: [{ checkerId: "game.web_h5.workspace_lint", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["game-web-h5", "game-feel-and-level-math", "game-playtest-and-telemetry"],
        },
      },
      {
        id: "stage4-playtest-verify",
        title: "Run SOCD, Physics & Dual-Viewport Chromium Playtest",
        objective:
          "Run deterministic Node invariant tests plus headless Chromium Mobile+PC simultaneous-chord playtests, producing motion-strip.png and playtest-telemetry.json.",
        workspaceKind: "game",
        capability: "game.web_h5.playtest_verify",
        nodeTypeId: "node.game.playtest_verify",
        dependsOn: ["stage3-author-modules"],
        outputSpec: {
          kind: "web_h5_playtest_report",
          description: "Playtest telemetry, motion strip, and dual-viewport captures.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["game-web-h5", "game-playtest-and-telemetry"],
        },
      },
      {
        id: "stage5-visual-review",
        title: "Run 7-Axis Heterogeneous Playability Visual Review",
        objective:
          "Review static captures, motion-strip.png, and playtest-telemetry.json across all 7 gameScorecard axes.",
        workspaceKind: "game",
        capability: "game.web_h5.visual_review",
        nodeTypeId: "node.game.visual_review",
        dependsOn: ["stage4-playtest-verify"],
        outputSpec: {
          kind: "visual_review_report",
          description: "7-axis game visual & playability review.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["game-visual-review-rubric", "visual-qc-review", "game-web-h5"],
        },
      },
      {
        id: "stage6-slice-gate",
        title: "Approve Playable Slice Before Offline Bundle Export",
        objective:
          "Confirm playtest_verify, game_qc, and 7-axis visual review pass before exporting final offline deliverables.",
        workspaceKind: "game",
        capability: WORKFLOW_DECISION_GATE_CAPABILITY,
        nodeTypeId: "node.game.slice_gate",
        dependsOn: ["stage4-playtest-verify", "stage5-visual-review"],
        outputSpec: { kind: "slice_approval", description: "Content-hashed slice approval." },
        executorPolicy: { skills: ["game-web-h5", "visual-qc-review"] },
      },
      {
        id: "stage7-export-bundle",
        title: "Export Offline Verified Web/H5 Bundle & Report",
        objective:
          "Bundle offline assets, verify bundleBudgetKb and zero external URLs, and produce a SHA-256 tamper-checked game delivery report.",
        workspaceKind: "game",
        capability: "game.web_h5.export_bundle",
        nodeTypeId: "node.game.web_h5_export",
        dependsOn: ["stage6-slice-gate"],
        outputSpec: {
          kind: "web_h5_bundle",
          description: "Offline-clean Web/H5 distribution bundle and manifest.",
        },
        executorPolicy: { mode: "adapter", skills: ["game-web-h5"] },
      },
    ],
  }),
  PlanTemplateSchema.parse({
    id: "dag-cross-domain-3d-game-production",
    name: "Cross-Domain 3D Hero Assets + 2D Art -> Multi-Engine Game Production",
    description:
      "Flagship cross-domain game pipeline: fan out hero 3D GLB generation (modeling) and 2D cover/texture art (image) in parallel with game engine scaffolding, converge via SHA-256 handoff bundles, run playtest & 7-axis visual review, and export.",
    workspaceKinds: ["modeling", "image", "game"],
    tags: ["cross-domain", "3d", "image", "game", "web_h5", "godot", "hero-assets", "flagship"],
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    tasks: [
      {
        id: "stage1-hero-3d-glb",
        title: "Generate & Verify Hero 3D Model GLB",
        objective:
          "Produce a watertight, UV-baked hero 3D GLB (e.g. stylized kart/character) verified by modeling.glb_verify for game import.",
        workspaceKind: "modeling",
        capability: "modeling.generate_glb",
        nodeTypeId: "node.modeling.generate_glb",
        parameters: { name: "HeroVehicle", size: [1.6, 0.9, 2.2] },
        dependsOn: [],
        outputSpec: { kind: "model_3d", description: "Verified hero 3D GLB asset." },
        checks: [{ checkerId: "modeling.glb_verify", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["3d-blender-modeling", "3d-uv-bake-and-realtime-parity"],
        },
      },
      {
        id: "stage1-hero-2d-texture",
        title: "Generate Symbolic 2D Texture / Cover Art",
        objective:
          "Produce clean symbolic 2D artwork/texture plate without literal forbidden copy for game UI or environment.",
        workspaceKind: "image",
        capability: "image.generate",
        nodeTypeId: "node.image.generate",
        parameters: {
          prompt:
            "Stylized symbolic festive emblem texture tile with crisp silhouettes and zero text",
          outputFilename: "game-emblem.png",
          width: 1024,
          height: 1024,
        },
        dependsOn: [],
        outputSpec: { kind: "image_png", description: "Verified symbolic 2D art plate." },
        executorPolicy: { mode: "adapter", skills: ["image-generation-pipeline"] },
      },
      {
        id: "stage1-game-scaffold",
        title: "Scaffold Target Game Foundation Workspace",
        objective:
          "Initialize the Web/H5 game workspace foundation in parallel with cross-domain asset generation.",
        workspaceKind: "game",
        capability: "game.web_h5.scaffold",
        nodeTypeId: "node.game.web_h5_scaffold",
        parameters: { viewportProfile: "dual_mobile_pc", dimension: "3d" },
        dependsOn: [],
        outputSpec: { kind: "web_h5_manifest", description: "Initialized game foundation." },
        checks: [{ checkerId: "game.web_h5.workspace_lint", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["game-web-h5", "game-cross-domain-asset-pipeline"],
        },
      },
      {
        id: "stage2-import-cross-domain-assets",
        title: "Converge Verified 3D GLB & 2D Art Into Game Workspace",
        objective:
          "Verify SHA-256 digests and import the upstream 3D GLB and 2D PNG into assets/models and assets/textures.",
        workspaceKind: "game",
        capability: "game.web_h5.import_asset",
        nodeTypeId: "node.game.import_assets",
        dependsOn: ["stage1-hero-3d-glb", "stage1-hero-2d-texture", "stage1-game-scaffold"],
        inputArtifacts: [
          { artifactId: "stage1-hero-3d-glb", alias: "hero_model", required: true },
          { artifactId: "stage1-hero-2d-texture", alias: "hero_texture", required: true },
        ],
        outputSpec: {
          kind: "web_h5_manifest",
          description: "Game workspace with registered cross-domain assets.",
        },
        checks: [{ checkerId: "game.web_h5.workspace_lint", required: true }],
        executorPolicy: {
          mode: "adapter",
          skills: ["game-web-h5", "game-cross-domain-asset-pipeline"],
        },
      },
      {
        id: "stage3-playtest-and-capture",
        title: "Run Automated Playtest, Motion Strip & Dual-Viewport Capture",
        objective:
          "Verify SOCD controls, physics/curvature invariants, zero console errors, and produce telemetry + motion-strip.png.",
        workspaceKind: "game",
        capability: "game.web_h5.playtest_verify",
        nodeTypeId: "node.game.playtest_verify",
        dependsOn: ["stage2-import-cross-domain-assets"],
        outputSpec: {
          kind: "web_h5_playtest_report",
          description: "Playtest telemetry and visual captures.",
        },
        executorPolicy: {
          mode: "adapter",
          skills: ["game-web-h5", "game-playtest-and-telemetry"],
        },
      },
      {
        id: "stage4-visual-review-and-export",
        title: "Export Verified Cross-Domain Game Deliverable",
        objective:
          "Package offline-clean Web/H5 build and verify SHA-256 integrity after playtest closure.",
        workspaceKind: "game",
        capability: "game.web_h5.export_bundle",
        nodeTypeId: "node.game.web_h5_export",
        dependsOn: ["stage3-playtest-and-capture"],
        outputSpec: {
          kind: "web_h5_bundle",
          description: "Verified offline game bundle with cross-domain asset provenance.",
        },
        executorPolicy: { mode: "adapter", skills: ["game-web-h5"] },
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
