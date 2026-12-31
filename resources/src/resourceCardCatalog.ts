import {
  defaultResourceCardCatalog,
  type ResourceCardCatalogEntry,
  type ResourceCardCatalogRegistry,
} from "../../platform/resources/resourceCard.js";
import { MUSE_IMAGE_2_PROFILES, SUNBURST_26_PROFILES } from "./imageProviders/resolution.js";
import { COMFYUI_DRAFT_FINAL_PROFILES } from "./plugins/comfyuiHttpAdapter.js";

const museImageCapabilities = {
  defaultModel: "muse/muse-image-2.0",
  maxLongEdge: 4096,
  defaultDraftTier: "2K",
  defaultFinalTier: "4K",
  outputFormats: ["png", "webp"],
  referenceMode: "single_edit",
  maxReferenceImages: 1,
};

const codexImageCapabilities = {
  resolutionProfile: "Sunburst 2.6",
  maxLongEdge: 3840,
  defaultDraftTier: "2K",
  defaultFinalTier: "4K",
  outputFormats: ["png"],
  referenceMode: "multi_attachment",
  maxReferenceImages: 8,
};

export const BUILTIN_RESOURCE_CARDS: readonly ResourceCardCatalogEntry[] = [
  {
    id: "external-mcp-brain",
    category: "brain",
    domain: "shared",
    summary: "Drive AgentForge projects and workflows from an external agent over MCP.",
    whenToUse: "Use a host agent to interpret the brief and coordinate work across domains.",
    notFor: ["In-process inference or autonomous operation without a host agent."],
    caveats: ["Model selection and host-side image or vision capabilities depend on the host."],
    setupHint: "Connect the host to npm run mcp:gateway or to the relevant standalone domain MCP.",
    linkedSkills: [{ skillId: "role-brain-core" }, { skillId: "videocreator-platform" }],
    quickCapabilities: { protocol: "mcp" },
    capabilities: { entrypoints: ["gateway", "standalone_domain_mcp"], crossDomain: true },
  },
  {
    id: "muse-image",
    category: "image_provider",
    domain: "image",
    summary:
      "Muse Image 2.0 generates up to 4096 px, with 1K and 2K WebP, 4K PNG, and single-image edits.",
    whenToUse:
      "Use for high-resolution reference frames, square or widescreen artwork, and edits anchored to one source image.",
    notFor: ["Multi-reference editing or video generation."],
    caveats: [
      "/images/edits accepts one primary image.",
      "Native sizes and output formats vary by aspect and tier.",
    ],
    setupHint: "Set MUSE_BASE_URL and MUSE_API_KEY. MUSE_IMAGE_MODEL is an optional override.",
    linkedSkills: [{ skillId: "image-generation-pipeline" }, { skillId: "diffusion-reference" }],
    quickCapabilities: museImageCapabilities,
    capabilities: {
      ...museImageCapabilities,
      resolutionProfiles: MUSE_IMAGE_2_PROFILES,
      defaultDraftResolution: "2048x2048",
      defaultFinalResolution: "4096x4096",
      supportsReferenceImages: true,
      generationEndpoint: "/images/generations",
      editEndpoint: "/images/edits",
    },
  },
  {
    id: "external-brain-image-gen",
    category: "image_provider",
    domain: "image",
    summary: "Delegate image generation to the host agent and import the resulting artifact.",
    whenToUse:
      "Use when the host agent has an image tool suited to a reference frame or visual asset.",
    notFor: ["Unattended generation inside the resource adapter."],
    caveats: ["Formats, sizes, and supported references depend on the host tool."],
    setupHint:
      "Select a host with image generation access and provide the resulting file through the domain import action.",
    linkedSkills: [{ skillId: "image-generation-pipeline" }, { skillId: "role-brain-core" }],
    quickCapabilities: { referenceMode: "delegated" },
    capabilities: { supportsReferenceImages: true, artifactFlow: "generate_then_import" },
  },
  {
    id: "agy-image",
    category: "image_provider",
    domain: "image",
    summary:
      "Generate a single image with Antigravity CLI and stage local references in its working directory.",
    whenToUse:
      "Use for independent reference-frame or artwork generation with the Antigravity image tool.",
    notFor: ["Exact typography, vector layout, or video output."],
    caveats: ["Reference interpretation and native dimensions depend on the CLI image tool."],
    setupHint: "Install and authenticate the Antigravity CLI and make agy available to the worker.",
    linkedSkills: [{ skillId: "image-generation-pipeline" }],
    quickCapabilities: { referenceMode: "multi_attachment" },
    capabilities: { supportsReferenceImages: true, referenceStaging: "isolated_working_directory" },
  },
  {
    id: "codex-image",
    category: "image_provider",
    domain: "image",
    summary:
      "Codex image generation uses Sunburst 2.6 PNG targets up to 3840 px and supports up to eight multimodal reference attachments.",
    whenToUse:
      "Use for PNG image generation with several local style, composition, or subject references.",
    notFor: ["Deterministic vector reproduction or video output."],
    caveats: [
      "The native 4K profile is 2880x2880 for square and 3840x2160 for widescreen. These are targets communicated to the CLI image tool.",
    ],
    setupHint:
      "Install and authenticate the Codex CLI with image generation access. Enable this provider through Option B where disabled.",
    linkedSkills: [{ skillId: "image-generation-pipeline" }, { skillId: "diffusion-reference" }],
    quickCapabilities: codexImageCapabilities,
    capabilities: {
      ...codexImageCapabilities,
      resolutionProfiles: SUNBURST_26_PROFILES,
      defaultDraftResolution: "2048x2048",
      defaultFinalResolution: "3840x2160",
      supportsReferenceImages: true,
      tool: "image_gen",
    },
  },
  {
    id: "comfyui-mcp",
    category: "image_provider",
    domain: "image",
    summary: "Generate reference images and assets using a ComfyUI workflow over MCP.",
    whenToUse: "Use when the job requires a specific checkpoint, node graph, or image workflow.",
    notFor: ["ComfyUI video jobs, which use the dedicated video provider."],
    caveats: ["Dimensions and reference inputs depend on the workflow and MCP argument template."],
    setupHint:
      "Configure a ComfyUI backend and the comfy-mcp companion. Enable the image provider through Option B.",
    linkedSkills: [{ skillId: "image-generation-pipeline" }],
    quickCapabilities: { transport: "mcp", medium: "image" },
    capabilities: { defaultTool: "generate_image", backendLocation: ["local", "remote"] },
  },
  {
    id: "kling-cli",
    category: "video_provider",
    domain: "video",
    summary:
      "Generate Kling clips with visual references and native audio, then promote a reviewed 480p draft to 1080p.",
    whenToUse:
      "Use for reference-driven clips that need a reviewable low-resolution draft before final promotion.",
    notFor: ["Upscaling an arbitrary local MP4 through the provider's draft promotion action."],
    caveats: [
      "draft_to_final_video uses the upstream source work reference from a compatible draft.",
    ],
    setupHint:
      "Install the regional @klingai/plugin-cn or @klingai/plugin-global package, authenticate with kling-plugin login, and obtain Option B enable approval.",
    linkedSkills: [
      { skillId: "diffusion-video-pipeline" },
      { skillId: "video-reference-replication" },
    ],
    quickCapabilities: {
      recommendedWorkflow: "draft_then_upscale",
      supportsDraftToFinal: true,
      maxResolution: "1080p",
    },
    capabilities: {
      recommendedWorkflow: "draft_then_upscale",
      supportsDraftToFinal: true,
      promotionAction: "draft_to_final_video",
      modes: ["t2v", "i2v", "first_last", "full_ref"],
      durationRangeSec: [3, 45],
      supportsNativeAudio: true,
      supportsElements: true,
      supportsMotionControl: true,
    },
  },
  {
    id: "comfyui-video-mcp",
    category: "video_provider",
    domain: "video",
    summary: "Run ComfyUI video workflows at the requested delivery resolution.",
    whenToUse:
      "Use a configured node graph when the project needs explicit control of its video model or reference inputs.",
    notFor: ["In-place draft-to-final upscale through this adapter."],
    caveats: [
      "Models, accepted references, and practical resolutions depend on the selected workflow.",
    ],
    setupHint:
      "Configure the ComfyUI backend, workflow, and comfy-mcp companion. Obtain Option B approval for the video provider independently of the image provider.",
    linkedSkills: [{ skillId: "diffusion-video-pipeline" }],
    quickCapabilities: {
      recommendedWorkflow: "direct_final",
      supportsDraftToFinal: false,
      maxResolution: "1080p",
    },
    capabilities: {
      recommendedWorkflow: "direct_final",
      supportsDraftToFinal: false,
      tool: "run_workflow",
      modes: ["t2v", "i2v", "first_last"],
      supportsNativeAudio: false,
    },
  },
  {
    id: "muse-video2",
    category: "video_provider",
    domain: "video",
    summary:
      "Generate short Muse Video clips directly at the delivery resolution, with optional native audio.",
    whenToUse:
      "Use for direct 4–16 second cloud generation with text or an image reference when the endpoint honors it.",
    notFor: ["In-place draft upscale or seed-locked regeneration."],
    caveats: [
      "The server clamps durations below four seconds. Verify that the endpoint honors the supplied image anchor.",
    ],
    setupHint:
      "Set MUSE_BASE_URL and MUSE_API_KEY, optionally override MUSE_VIDEO_MODEL, and obtain Option B enable approval.",
    linkedSkills: [{ skillId: "diffusion-video-pipeline" }, { skillId: "diffusion-reference" }],
    quickCapabilities: {
      recommendedWorkflow: "direct_final",
      supportsDraftToFinal: false,
      maxResolution: "1080p",
    },
    capabilities: {
      recommendedWorkflow: "direct_final",
      supportsDraftToFinal: false,
      durationRangeSec: [4, 16],
      supportsNativeAudio: true,
      supportsSeed: false,
      submissionEndpoint: "/videos",
    },
  },
  {
    id: "google-flow",
    category: "image_provider",
    domain: "shared",
    summary:
      "Unified Google Flow (Flow2API Gemini v1beta) provider for both image generation (Nano Banana / Flow SVG & layers) and video generation (Omni 1.2 Flash / Veo 3.1 Lite).",
    whenToUse:
      "Use for Gemini v1beta image synthesis, multi-reference editing, Flow SVG/layer tools, and 3-15s video generation (T2V/I2V/R2V).",
    notFor: ["In-place draft-to-final video upscale or seed-locked regeneration."],
    caveats: [
      "Dual-tagged with both category:image_provider and category:video_provider.",
      "Veo 3.1 Lite accepts durationSeconds 4/6/8; Omni 1.2 Flash accepts 3-15s and up to 3 reference images.",
    ],
    setupHint:
      "Set FLOW2API_BASE_URL and FLOW2API_API_KEY in .env (optional FLOW2API_IMAGE_MODEL / FLOW2API_VIDEO_MODEL), then enable with Option B approval.",
    linkedSkills: [
      { skillId: "image-generation-pipeline" },
      { skillId: "diffusion-video-pipeline" },
    ],
    quickCapabilities: {
      transport: "http_api",
      protocol: "gemini_v1beta",
      dualCategory: ["image_provider", "video_provider"],
      maxConcurrency: 5,
    },
    capabilities: {
      imageModels: [
        "nano-banana-3",
        "gemini-3.1-flash-image",
        "gemini-3.1-flash-lite-image",
        "gemini-3.0-pro-image",
        "gemini-flow-svg",
        "gemini-flow-layers",
        "gemini-flow-segments",
      ],
      videoModels: ["omni-1.2-flash", "omni-1.2-flash-extend", "veo-3.1-lite"],
      videoModes: ["t2v", "i2v", "full_ref"],
      durationRangeSec: [3, 15],
      supportsReferenceImages: true,
      maxImageReferenceImages: 4,
      maxVideoReferenceImages: 3,
      supportsDraftToFinal: false,
      supportsSeed: false,
      flowImageTools: ["svg", "decompose-layers", "segments", "crop", "upsample"],
    },
  },
  {
    id: "comfyui-http",
    category: "image_provider",
    domain: "shared",
    summary: "Run ComfyUI image and video workflows over HTTP through a compute session.",
    whenToUse: "Use the draft profile for quick iterations and the final profile for delivery.",
    caveats: [
      "Disabled by default. Workflows require the expected nodes and models on the endpoint.",
    ],
    setupHint:
      "Configure an HTTP service endpoint and bind the read-only models mount slot for the selected compute backend.",
    linkedSkills: [
      { skillId: "image-generation-pipeline" },
      { skillId: "diffusion-video-pipeline" },
    ],
    quickCapabilities: { transport: "http_api", mountSlot: "models" },
    capabilities: { computeMode: "http_service", profiles: COMFYUI_DRAFT_FINAL_PROFILES },
  },
  {
    id: "local",
    category: "compute_backend",
    domain: "shared",
    summary: "Use the local host for processes, HTTP services, and batch jobs.",
    whenToUse: "Use installed tools and services with local directory mounts.",
    setupHint: "Start the required HTTP service separately and configure its endpoint when needed.",
    quickCapabilities: { localHost: true },
    capabilities: {
      modes: ["local_process", "http_service", "batch_job"],
      mountKinds: ["local_dir"],
    },
  },
  {
    id: "colab-gpu-t4",
    category: "compute_backend",
    domain: "shared",
    summary: "Run Blender Cycles OptiX renders and video jobs on a remote NVIDIA T4 through Colab.",
    whenToUse: "Offload GPU jobs when local rendering is too slow and Colab execution is approved.",
    notFor: ["Local authoring, GLB inspection, or HTML bundling."],
    caveats: [
      "Disabled by default. Requires Google OAuth/ADC credentials and uses Colab Compute Units.",
    ],
    setupHint:
      "Set COLAB_ACCESS_TOKEN and optionally COLAB_API_BASE_URL in .env, then enable with Option B approval.",
    linkedSkills: [{ skillId: "3d-blender-modeling" }],
    quickCapabilities: { remoteGpu: true, gpuType: "T4" },
    capabilities: {
      transport: "http_api",
      cyclesOptix: true,
      blenderRender: true,
      videoJobs: true,
    },
  },
  {
    id: "colab-gpu-l4",
    category: "compute_backend",
    domain: "shared",
    summary:
      "Run Cycles OptiX renders on a remote NVIDIA L4 with 24 GB of VRAM and Ada architecture.",
    whenToUse: "Choose the L4 for price-to-performance on Cycles scenes that fit in 24 GB of VRAM.",
    caveats: [
      "Disabled by default. Requires Google OAuth/ADC credentials and uses Colab Compute Units.",
    ],
    setupHint:
      "Set COLAB_ACCESS_TOKEN and optionally COLAB_API_BASE_URL in .env, then enable with Option B approval.",
    linkedSkills: [{ skillId: "3d-blender-modeling" }],
    quickCapabilities: { remoteGpu: true, gpuType: "L4", vramGb: 24 },
    capabilities: { transport: "http_api", cyclesOptix: true, blenderRender: true },
  },
  {
    id: "colab-gpu-a100",
    category: "compute_backend",
    domain: "shared",
    summary:
      "Run demanding renders, video jobs, and AI inference on a remote NVIDIA A100 through Colab.",
    whenToUse: "Use for approved GPU jobs that need the A100's higher throughput or GPU memory.",
    notFor: ["Local authoring, GLB inspection, or HTML bundling."],
    caveats: [
      "Disabled by default. Requires Google OAuth/ADC credentials and uses Colab Compute Units.",
    ],
    setupHint:
      "Set COLAB_ACCESS_TOKEN and optionally COLAB_API_BASE_URL in .env, then enable with Option B approval.",
    linkedSkills: [{ skillId: "3d-blender-modeling" }],
    quickCapabilities: { remoteGpu: true, gpuType: "A100", aiInference: true },
    capabilities: {
      transport: "http_api",
      cyclesOptix: true,
      blenderRender: true,
      videoJobs: true,
      aiInference: true,
    },
  },
  {
    id: "colab-gpu-g4",
    category: "compute_backend",
    domain: "shared",
    summary:
      "Run Cycles OptiX renders on a remote NVIDIA RTX PRO 6000 Blackwell with 96 GB of VRAM.",
    whenToUse:
      "Choose the G4 flagship tier for large Cycles scenes and memory-intensive AI inference.",
    caveats: [
      "Disabled by default. Requires Google OAuth/ADC credentials and uses Colab Compute Units.",
    ],
    setupHint:
      "Set COLAB_ACCESS_TOKEN and optionally COLAB_API_BASE_URL in .env, then enable with Option B approval.",
    linkedSkills: [{ skillId: "3d-blender-modeling" }],
    quickCapabilities: { remoteGpu: true, gpuType: "G4", vramGb: 96 },
    capabilities: {
      transport: "http_api",
      cyclesOptix: true,
      blenderRender: true,
      aiInference: true,
    },
  },
  {
    id: "blender-3d",
    category: "modeling_tool",
    domain: "modeling",
    summary:
      "Author and render Blender scenes, bake simulation data, and export GLB assets in background mode.",
    whenToUse:
      "Use for scripted scene construction, material and lighting work, or offline render and export.",
    notFor: ["Live editing in a user-facing Blender session from the headless worker."],
    caveats: ["Available render devices and codec or export features depend on the Blender build."],
    setupHint:
      "Configure the Blender binary and enable the modeling tool through Option B where disabled.",
    linkedSkills: [
      { skillId: "3d-blender-modeling" },
      { skillId: "3d-uv-bake-and-realtime-parity" },
    ],
    quickCapabilities: { backgroundRendering: true, glbExport: true },
    capabilities: { sceneAuthoring: "python", outputs: ["blend", "glb", "rendered_still"] },
  },
  {
    id: "sculta-mcp",
    category: "modeling_tool",
    domain: "modeling",
    summary: "Generate parametric hard-surface GLB assets and technical SVG blueprints.",
    whenToUse:
      "Use for dimensioned parts, technical diagrams, and watertight hard-surface geometry.",
    notFor: ["Organic sculpting or photoreal scene rendering."],
    caveats: ["Sculta runs as a separate GPL companion process."],
    setupHint:
      "Configure sculta-mcp as an external companion process and enable it through Option B where disabled.",
    linkedSkills: [{ skillId: "3d-sculta-showcase" }],
    quickCapabilities: { parametricModeling: true },
    capabilities: {
      outputs: ["glb", "svg"],
      transport: "stdio_mcp",
      licenseBoundary: "external_gpl_process",
    },
  },
  {
    id: "chromium",
    category: "browser_capture",
    domain: "shared",
    summary: "Render HTML and Remotion frames and capture browser UI at controlled viewport sizes.",
    whenToUse: "Use for browser-based image rendering, screenshots, and Remotion output.",
    notFor: ["Native desktop or Godot graphical capture."],
    caveats: ["Font availability and browser build can affect layout and pixels."],
    setupHint: "Use an auto-detected Chromium or Chrome binary, or configure its explicit path.",
    linkedSkills: [{ skillId: "image-precision-render" }, { skillId: "ui-demo" }],
    quickCapabilities: { headless: true },
    capabilities: { workloads: ["html_render", "ui_capture", "remotion_render"] },
  },
  {
    id: "edge-tts",
    category: "audio_tool",
    domain: "video",
    summary: "Synthesize narration with Microsoft Edge neural voices through the edge-tts CLI.",
    whenToUse: "Use for voiceover with built-in regional voices and adjustable delivery rate.",
    notFor: ["Offline speech synthesis or voice cloning."],
    caveats: ["Voice availability and reliability depend on the upstream speech service."],
    setupHint: "Install edge-tts and make its command available to the worker.",
    linkedSkills: [{ skillId: "audio-tts-captions" }],
    quickCapabilities: { speechSynthesis: true, offline: false },
    capabilities: { voiceSelection: true, rateControl: true, execution: "cli" },
  },
  {
    id: "kokoro-local",
    category: "audio_tool",
    domain: "video",
    summary: "Synthesize Chinese or English narration offline with Kokoro and sherpa-onnx.",
    whenToUse: "Use for repeatable local voiceovers and caption sidecars with supported voices.",
    notFor: ["Voice cloning or languages absent from the model's voice catalog."],
    caveats: [
      "Available voices and pronunciation vary with the local model and its language data.",
    ],
    setupHint:
      "Install the sherpa-onnx runtime and Kokoro model. Set KOKORO_MODEL_DIR if needed and enable the tool through Option B where disabled.",
    linkedSkills: [{ skillId: "audio-tts-captions" }],
    quickCapabilities: { speechSynthesis: true, offline: true },
    capabilities: { languages: ["zh", "en"], runtime: "sherpa-onnx", captionSidecar: true },
  },
  {
    id: "openai-tts",
    category: "audio_tool",
    domain: "video",
    summary: "Synthesize narration through an OpenAI-compatible speech endpoint.",
    whenToUse: "Use when the project needs an API-backed TTS voice or model.",
    notFor: ["Offline speech generation or speech recognition."],
    caveats: ["Voice, instruction, and response format support depend on the backend and model."],
    setupHint:
      "Configure VIDEOCREATOR_TTS_BASE_URL and VIDEOCREATOR_TTS_API_KEY, with model and voice overrides as needed. Enable through Option B.",
    linkedSkills: [{ skillId: "audio-tts-captions" }],
    quickCapabilities: { speechSynthesis: true, offline: false },
    capabilities: { endpoint: "/audio/speech", transport: "http_api", voiceSelection: true },
  },
  {
    id: "asr-whisper",
    category: "audio_tool",
    domain: "video",
    summary: "Transcribe speech into timestamped caption segments using faster-whisper.",
    whenToUse: "Use to derive captions or editable transcripts from recorded narration.",
    notFor: ["Voice synthesis or guaranteed speaker identification."],
    caveats: ["Noisy or overlapping speech can reduce timestamp and transcription accuracy."],
    setupHint:
      "Install the faster-whisper Python runtime and model, then enable the driver through Option B.",
    linkedSkills: [{ skillId: "audio-tts-captions" }],
    quickCapabilities: { transcription: true, offline: true },
    capabilities: { engine: "faster-whisper", timestampedSegments: true },
  },
  {
    id: "sox",
    category: "audio_tool",
    domain: "video",
    summary: "Slice, fade, and normalize audio with SoX.",
    whenToUse: "Use for precise local waveform edits after choosing the source and time range.",
    notFor: ["Speech synthesis or media timeline composition."],
    caveats: ["Codec support depends on the SoX build."],
    setupHint: "Install SoX and enable the driver through Option B.",
    linkedSkills: [{ skillId: "audio-tts-captions" }],
    quickCapabilities: { audioProcessing: true },
    capabilities: { operations: ["slice", "fade", "normalize"] },
  },
  {
    id: "ffmpeg",
    category: "media_tool",
    domain: "shared",
    summary:
      "Transcode and mux media, extract frames, apply filters, and generate QC contact sheets.",
    whenToUse:
      "Use for deterministic media conversion, inspection filters, or assembling existing audio and video streams.",
    notFor: ["Prompt-driven asset generation."],
    caveats: ["Codec, hardware acceleration, and filter support vary by build."],
    setupHint: "Install FFmpeg and expose ffmpeg on PATH or configure its path.",
    linkedSkills: [{ skillId: "visual-qc-review" }, { skillId: "audio-tts-captions" }],
    quickCapabilities: { transcoding: true, filtering: true },
    capabilities: {
      operations: [
        "mux",
        "transcode",
        "extract_frame",
        "contact_sheet",
        "black_detect",
        "silence_detect",
      ],
    },
  },
  {
    id: "ffprobe",
    category: "media_tool",
    domain: "shared",
    summary: "Inspect media streams, codecs, duration, dimensions, and frame rates.",
    whenToUse: "Use for machine-readable checks on source assets and rendered deliverables.",
    notFor: ["Visual quality judgments or media transforms."],
    caveats: [
      "Container metadata alone cannot certify subjective quality or complete decode integrity.",
    ],
    setupHint:
      "Expose the ffprobe command from the FFmpeg distribution on PATH or configure its path.",
    linkedSkills: [{ skillId: "visual-qc-review" }],
    quickCapabilities: { streamInspection: true },
    capabilities: {
      fields: ["codec", "dimensions", "duration", "frame_rate", "audio_streams"],
      readOnly: true,
    },
  },
  {
    id: "manim",
    category: "media_tool",
    domain: "video",
    summary:
      "Render scripted formulas, graphs, geometric constructions, and algorithm animations into clips.",
    whenToUse:
      "Use for mathematical explainers where scene geometry and animation timing need programmatic control.",
    notFor: ["Diffusion cinematography or footage editing."],
    caveats: ["TeX-based scenes depend on the local TeX toolchain and available fonts."],
    setupHint:
      "Install Manim and its scene dependencies, then enable the tool through Option B where disabled.",
    linkedSkills: [{ skillId: "tech-explainer" }],
    quickCapabilities: { mathematicalAnimation: true },
    capabilities: { sceneAuthoring: "python", output: "video_clip" },
  },
  {
    id: "imagemagick",
    category: "media_tool",
    domain: "shared",
    summary: "Crop, resize, and change formats for raster images.",
    whenToUse: "Use for measured pixel operations and conversion of existing artwork.",
    notFor: ["Prompt-driven synthesis or semantic retouching."],
    caveats: ["Available formats and delegated decoders vary by distribution."],
    setupHint:
      "Install ImageMagick with the magick command and enable the driver through Option B.",
    linkedSkills: [{ skillId: "image-precision-render" }],
    quickCapabilities: { rasterTransforms: true },
    capabilities: { operations: ["crop", "resize", "convert"] },
  },
  {
    id: "matte-cutout",
    category: "media_tool",
    domain: "image",
    summary: "Extract transparent foreground, midground, and background layers from an image.",
    whenToUse: "Use for cutouts or for exporting separate layers for downstream compositing.",
    notFor: ["Geometry reconstruction or recovering occluded source detail."],
    caveats: ["Fine edges, translucent objects, and subject overlap can require manual review."],
    setupHint:
      "Configure the Python image dependencies and optional rembg backend, then enable the driver through Option B.",
    linkedSkills: [
      { skillId: "image-generation-pipeline" },
      { skillId: "image-visual-review-rubric" },
    ],
    quickCapabilities: { alphaMatte: true, offline: true },
    capabilities: {
      layers: ["foreground", "midground", "background"],
      backends: ["rembg", "saliency_soft_matte"],
    },
  },
  {
    id: "godot",
    category: "game_tool",
    domain: "game",
    summary:
      "Run Godot 4 project imports, GDScript checks, game logic tests, and graphical captures.",
    whenToUse:
      "Use to verify, preview, and export a Godot workspace against its selected engine version.",
    notFor: ["Projects targeting an unrelated engine or Godot 3 APIs."],
    caveats: [
      "Graphical capture requires a real graphics session. Headless checks cover import, parsing, and logic.",
    ],
    setupHint: "Configure the Godot 4 binary and enable it through Option B where disabled.",
    linkedSkills: [{ skillId: "game-godot-4" }, { skillId: "game-gdscript-logic" }],
    quickCapabilities: { engineId: "godot4", headlessChecks: true },
    capabilities: { scripting: "gdscript", graphicalCapture: true, projectExport: true },
  },
  {
    id: "godot-export-templates",
    category: "game_tool",
    domain: "game",
    summary: "Supply target-platform templates for Godot debug and release builds.",
    whenToUse: "Use when packaging a verified Godot project into a distributable build.",
    notFor: ["Headless parsing or standalone engine execution."],
    caveats: ["The template version must exactly match the selected Godot version."],
    setupHint:
      "Install the matching export templates and configure the templates root through the game tool pool.",
    linkedSkills: [{ skillId: "game-godot-4" }],
    quickCapabilities: { projectExport: true },
    capabilities: { parentToolId: "godot", exactVersionMatch: true, builds: ["debug", "release"] },
  },
  {
    id: "remotion-core",
    category: "code_engine",
    domain: "video",
    summary: "Render frame-accurate React compositions as stills and video.",
    whenToUse:
      "Use for authored motion, data visualization, titles, or edits whose timing is driven by frames.",
    notFor: ["Generating live-action shots from a text prompt."],
    caveats: ["Frame output depends on the composition, fonts, and browser runtime."],
    setupHint:
      "Install the workspace dependencies and make a compatible Chromium runtime available.",
    linkedSkills: [{ skillId: "custom-shot-authoring" }, { skillId: "procedural-world-craft" }],
    quickCapabilities: { renderer: "remotion", frameAccurate: true },
    capabilities: { authoring: "react_tsx", outputs: ["still", "video"], timelineUnit: "frame" },
  },
  {
    id: "animation-primitives",
    category: "code_engine",
    domain: "video",
    summary:
      "Build procedural shots with reusable camera, type, SVG, diagram, and atmospheric motion components.",
    whenToUse:
      "Use when a custom shot can reuse tested motion components and compose them on a shared timeline.",
    notFor: ["External diffusion jobs or native game scene logic."],
    caveats: [
      "The shot defines choreography, composition, and art direction around the primitives.",
    ],
    setupHint: "Import the bundled videocreator/primitives entrypoint from a custom shot.",
    linkedSkills: [{ skillId: "custom-shot-authoring" }, { skillId: "procedural-world-craft" }],
    quickCapabilities: { reusableMotionComponents: true },
    capabilities: {
      import: "videocreator/primitives",
      examples: ["KineticText", "CameraRig", "SvgPathDraw", "AtmosphericParticles"],
    },
  },
  {
    id: "remotion-motion-ecosystem",
    category: "code_engine",
    domain: "video",
    summary:
      "Add Remotion transitions, captions, SVG shapes and paths, procedural noise, and media analysis to shots.",
    whenToUse:
      "Use official Remotion packages for frame-timed effects, subtitle rendering, and audio visualization.",
    notFor: ["Speech recognition or a standalone rendering runtime."],
    caveats: [
      "Caption rendering needs timed input. Custom shots use the declared package allowlist.",
    ],
    setupHint:
      "Install workspace dependencies and import the required allowlisted @remotion package.",
    linkedSkills: [{ skillId: "custom-shot-authoring" }, { skillId: "audio-tts-captions" }],
    quickCapabilities: { transitions: true, captionRendering: true },
    capabilities: {
      features: ["transitions", "captions", "shapes", "paths", "noise", "media_utils"],
    },
  },
  {
    id: "lucide-icons",
    category: "code_engine",
    domain: "video",
    summary: "Provide scalable React SVG icons for diagrams, interface elements, and overlays.",
    whenToUse:
      "Use when an authored shot needs readable, consistently stroked pictograms at multiple sizes.",
    notFor: ["Custom illustrations, logos, or photographic assets."],
    caveats: ["The composition controls icon size, stroke, color, and visual meaning."],
    setupHint: "Import named icon components from lucide-react in the custom shot.",
    linkedSkills: [{ skillId: "custom-shot-authoring" }, { skillId: "ui-demo" }],
    quickCapabilities: { vectorIcons: true },
    capabilities: { package: "lucide-react", output: "svg", framework: "react" },
  },
  {
    id: "remotion-three-3d",
    category: "code_engine",
    domain: "video",
    summary: "Render Three.js scenes and imported GLB assets on a Remotion timeline.",
    whenToUse: "Use for model turntables, orbital cameras, and composited 3D motion shots.",
    notFor: ["Parametric mesh authoring or Blender-grade offline ray tracing."],
    caveats: ["WebGL limits and asset complexity affect render stability and speed."],
    setupHint:
      "Install the workspace Three.js dependencies and use a compatible Chromium WebGL runtime.",
    linkedSkills: [
      { skillId: "custom-shot-authoring" },
      { skillId: "3d-uv-bake-and-realtime-parity" },
    ],
    quickCapabilities: { webgl: true, glbPlayback: true },
    capabilities: {
      packages: ["three", "@remotion/three", "@react-three/fiber"],
      frameAccurate: true,
    },
  },
  {
    id: "builtin-modeling-presets",
    category: "asset_pack",
    domain: "modeling",
    summary: "Reuse cataloged 3D models, PBR materials, HDRIs, and Blender rigs.",
    whenToUse:
      "Use as scene inputs when a cataloged asset matches the required geometry, material, or lighting.",
    notFor: ["Generating scene-specific geometry or materials from a prompt."],
    caveats: ["Licenses vary by asset and category."],
    setupHint:
      "Use the built-in modeling catalog and consult the selected asset's manifest for its files and license.",
    linkedSkills: [{ skillId: "3d-blender-modeling" }],
    quickCapabilities: { reusable3dAssets: true },
    capabilities: { categories: ["models", "materials", "hdri", "blender-rigs"] },
  },
  {
    id: "builtin-production-presets",
    category: "asset_pack",
    domain: "shared",
    summary:
      "Reuse cataloged media production assets including fonts, templates, shaders, LUTs, and motion examples.",
    whenToUse:
      "Use to locate a compatible production asset for a specified visual or technical requirement.",
    notFor: ["Automatically choosing an aesthetic for a neutral brief."],
    caveats: ["Per-item licenses and dependencies vary across categories."],
    setupHint:
      "Locate the asset in the built-in production catalog and consult its category manifest.",
    linkedSkills: [{ skillId: "custom-shot-authoring" }, { skillId: "image-precision-render" }],
    quickCapabilities: { productionPresets: true },
    capabilities: {
      examples: [
        "fonts",
        "vectors",
        "image_templates",
        "tsx_shots",
        "glsl_shaders",
        "luts",
        "manim_scenes",
      ],
    },
  },
  {
    id: "builtin-library-top40",
    category: "asset_pack",
    domain: "video",
    summary: "Browse curated engineering and motion showcases for project references.",
    whenToUse:
      "Use to find precedents for an authored shot or to inspect a locally available demo project.",
    notFor: ["Assuming every showcased project is available for direct reuse in a delivery."],
    caveats: ["Each demo has its own license, attribution terms, and availability."],
    setupHint:
      "Consult the library catalog for the selected project's source and optional local installation.",
    linkedSkills: [{ skillId: "custom-shot-authoring" }],
    quickCapabilities: { showcaseCatalog: true },
    capabilities: { categories: ["library"], includesProjectReferences: true },
  },
  {
    id: "builtin-methodology-packs",
    category: "asset_pack",
    domain: "video",
    summary:
      "Reference optional cinematic motion and static visual design patterns for prompt development.",
    whenToUse: "Use when a brief calls for camera, tension, layout, or series planning references.",
    notFor: ["Applying a preset style to every job or rendering a deliverable directly."],
    caveats: ["The patterns are planning guidance and require adaptation to the brief."],
    setupHint:
      "Enable the optional methodology pack through Option B before using its catalog entries.",
    linkedSkills: [{ skillId: "video-director-workflow" }, { skillId: "image-director-workflow" }],
    quickCapabilities: { promptMethodology: true },
    capabilities: {
      referenceAreas: ["camera_and_physics", "image_to_video_tension", "layout", "series_planning"],
    },
  },
  {
    id: "codex-cli",
    category: "executor",
    domain: "shared",
    summary: "Run Codex as a scoped role executor for planning, visual review, or code authoring.",
    whenToUse:
      "Use when a role needs Codex model reasoning, source edits, or model-supported image analysis.",
    notFor: ["Invoking image generation through the dedicated codex-image provider."],
    caveats: ["Model, effort, and multimodal support vary with the selected session model."],
    setupHint:
      "Install and authenticate the Codex CLI and configure the executor binary or model selection as needed.",
    linkedSkills: [{ skillId: "brain-worker-orchestration" }, { skillId: "role-worker-core" }],
    quickCapabilities: { kind: "codex_cli", supportsZeroMcp: true },
    capabilities: {
      roles: ["director", "visual_reviewer", "worker"],
      sessionModelSelection: true,
      multimodal: true,
    },
  },
  {
    id: "claude-cli",
    category: "executor",
    domain: "shared",
    summary:
      "Run Claude Code as a scoped role executor for planning, visual review, or worker tasks.",
    whenToUse:
      "Use when selecting a Claude model for role execution or a reviewer from a different model family.",
    notFor: ["Producing deliverables without the domain's validation loop."],
    caveats: [
      "Available effort levels and visual inputs depend on the selected model and CLI version.",
    ],
    setupHint:
      "Install and authenticate Claude Code and configure the executor binary or model selection as needed.",
    linkedSkills: [
      { skillId: "brain-worker-orchestration" },
      { skillId: "role-visual-reviewer-core" },
    ],
    quickCapabilities: { kind: "claude_cli", supportsZeroMcp: true },
    capabilities: {
      roles: ["director", "visual_reviewer", "worker"],
      sessionModelSelection: true,
      multimodal: true,
    },
  },
  {
    id: "agy-cli",
    category: "executor",
    domain: "shared",
    summary:
      "Run Antigravity CLI as a scoped role executor for creative planning, review, and authoring.",
    whenToUse: "Use when the director, reviewer, or worker role is assigned an Antigravity model.",
    notFor: ["Standalone asset generation through the agy-image provider."],
    caveats: ["Model availability and effort settings depend on the CLI and account."],
    setupHint:
      "Install and authenticate Antigravity CLI and configure the agy executable for the executor.",
    linkedSkills: [{ skillId: "brain-worker-orchestration" }, { skillId: "role-director-core" }],
    quickCapabilities: { kind: "agy_cli", supportsZeroMcp: true },
    capabilities: {
      roles: ["director", "visual_reviewer", "worker"],
      sessionModelSelection: true,
      multimodal: true,
    },
  },
  {
    id: "builtin-api",
    category: "executor",
    domain: "shared",
    summary:
      "Run configured chat API models for structured director work or model-supported image review.",
    whenToUse:
      "Use when a role is assigned an HTTP model endpoint and needs structured responses or image inputs.",
    notFor: ["CLI-based workspace authoring or deterministic offline checks."],
    caveats: [
      "Structured output and multimodal support depend on the endpoint and selected model.",
    ],
    setupHint:
      "Configure the executor API base URL, key environment variable name, and model. Enable through Option B.",
    linkedSkills: [{ skillId: "role-director-core" }, { skillId: "role-visual-reviewer-core" }],
    quickCapabilities: { kind: "builtin_api", structuredOutput: true },
    capabilities: {
      roles: ["director", "visual_reviewer"],
      transport: "http_api",
      multimodal: true,
    },
  },
  {
    id: "deterministic-local",
    category: "executor",
    domain: "shared",
    summary:
      "Return a fixed structured response for deterministic local fallback paths and contract checks.",
    whenToUse:
      "Use for workflows that explicitly accept a deterministic executor response without model inference.",
    notFor: ["Multimodal visual review, creative planning, or model-based authoring."],
    caveats: [
      "The fixed response only identifies the executor and marks the result as deterministic.",
    ],
    setupHint:
      "Use the bundled deterministic-local executor. Enable it through registry configuration where disabled.",
    linkedSkills: [{ skillId: "brain-worker-orchestration" }],
    quickCapabilities: { kind: "deterministic_local", offline: true },
    capabilities: {
      model: "deterministic-local",
      structuredOutput: true,
      multimodal: false,
      supportsZeroMcp: true,
    },
  },
];

export function registerBuiltinResourceCards(
  catalog: ResourceCardCatalogRegistry = defaultResourceCardCatalog,
): void {
  catalog.registerMany(BUILTIN_RESOURCE_CARDS);
}
