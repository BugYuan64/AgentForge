import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createControlMcpServer } from "../../adapters/controlMcp.js";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { ResourceEnableApprovalError } from "../../domains/media/src/shared/contracts/index.js";
import {
  buildDefaultPluginRegistry,
  patchPluginRegistry,
} from "../../domains/media/src/shared/pluginRegistry.js";
import { styleBibleToProjectBible } from "../../domains/media/src/shared/promptBridge.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import { DeterministicLocalExecutor } from "../../domains/media/src/video-code/orchestration/executors/apiAdapter.js";
import { prepareIsolatedWorkerBundle } from "../../domains/media/src/video-code/orchestration/injector.js";
import { buildModelRoutingAdvisory } from "../../domains/media/src/video-code/workerRuntime.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { ResourceDisabledError } from "../../platform/config/runtimeContext.js";
import {
  GamePromptSpecSchema,
  MetaPromptBriefSchema,
  ModelingPromptSpecSchema,
  PlanDraftSchema,
  ProjectBibleSchema,
  StylePackSpecSchema,
  VideoPromptSpecSchema,
} from "../../platform/contracts/index.js";
import {
  dispatchPlatformDirector,
  dispatchPlatformVisualReview,
} from "../../platform/orchestration/index.js";
import {
  buildExecutionTokens,
  buildMetaPromptExpansionContract,
  compilePromptSpec,
  evaluateMetaPromptEnrichment,
} from "../../platform/prompt/index.js";
import {
  buildHeterogeneousRoutingAdvisory,
  ExpertSlotConcurrencyError,
  executorSupportsMultimodal,
  loadPlatformExpertSlotConfig,
  SingleInstanceSlotLock,
} from "../../platform/workers/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeTinyPng(filePath: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X8sAAAAASUVORK5CYII=",
    "base64",
  );
  fs.writeFileSync(filePath, tinyPng);
  return filePath;
}

async function withMcpClient<T>(server: McpServer, fn: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "four-roles-test", version: "1.0.0" });
  await client.connect(clientTransport);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 1: Stop-loss style leak fixes & blind-review gate", () => {
  it("preserves userStyleNotes in expand_contract and auto-routes rich prompts to direct_refine", () => {
    const richBrief = MetaPromptBriefSchema.parse({
      targetDomain: "video",
      userMetaPrompt: "宋代青绿山水长卷，老绢宣纸肌理，金粉勾边，暖冷逆光层次",
      userStyleNotes: "严格保留古画矿物质颗粒和低反差暗部，禁止赛博霓虹或现代UI卡片",
    });
    const directContract = buildMetaPromptExpansionContract(richBrief);
    expect(directContract.entryMode).toBe("direct_refine");
    expect(directContract.userStyleNotes).toContain("严格保留古画矿物质颗粒");
    expect(directContract.targetSchemaHints.userStyleNotes).toContain("严格保留古画矿物质颗粒");
    expect(directContract.targetSchemaHints.entryMode).toBe("direct_refine");
    expect(directContract.systemChecklist[0]).toContain("Direct refinement mode");

    const openBrief = MetaPromptBriefSchema.parse({
      targetDomain: "modeling",
      userMetaPrompt: "Design a desktop lamp",
    });
    const ideationContract = buildMetaPromptExpansionContract(openBrief);
    expect(ideationContract.entryMode).toBe("ideation_then_refine");
    expect(ideationContract.targetSchemaHints.entryMode).toBe("ideation_then_refine");
  });

  it("enlarges ProjectBible caps and keeps colorScript above low-priority notes when compiling", () => {
    const longMedium = `Song dynasty mineral pigment on aged silk ${"detail ".repeat(65)}`.trim();
    const longLighting =
      `3200K lantern key against 6500K skylight fill ${"ratio ".repeat(90)}`.trim();
    const longNotes = `Production notes ${"note ".repeat(180)}`.trim();
    const bible = ProjectBibleSchema.parse({
      worldMedium: longMedium.slice(0, 520),
      lightingAndLens: longLighting.slice(0, 720),
      notes: longNotes.slice(0, 1050),
      soundPalette: "silk brush foley and distant guqin resonance",
      colorScript: [
        { actId: "act-1", label: "Dawn Mist", palette: ["#2B4C59", "#C9A86A"], mood: "serene" },
      ],
    });
    expect(bible.worldMedium?.length).toBeGreaterThan(200);
    expect(bible.lightingAndLens?.length).toBeGreaterThan(300);
    expect(bible.notes?.length).toBeGreaterThan(400);

    const spec = VideoPromptSpecSchema.parse({
      domain: "video",
      shots: [{ id: "s1", action: "Crane glides over misty peaks", durationSec: 3 }],
    });
    // Budget tight enough to shed priority="low" (World Context & Sound) while keeping priority="normal" (Color Script).
    const compiled = compilePromptSpec(spec, {
      bible,
      target: {
        providerId: "tight-provider",
        domain: "video",
        acceptedInputs: ["text", "negative_text"],
        promptCharLimit: 1950,
        negativeCharLimit: 500,
        supportedRefRoles: [],
        deindexRequired: false,
        supportsNativeAudio: false,
        supportsExactTypography: false,
        preferredLanguage: "auto",
      },
    });
    expect(compiled.adaptationsApplied).toContain("shed_low_priority_section");
    expect(compiled.positivePrompt).toContain("Dawn Mist");
    expect(compiled.positivePrompt).not.toContain("Sound palette");
  });

  it("preserves complete StylePack visual/camera/pacing rules through promptBridge.styleBibleToProjectBible", () => {
    const pack = StylePackSpecSchema.parse({
      id: "silk-scroll",
      name: "Silk Scroll",
      subdomain: "hybrid",
      oneLiner: "Aged silk mineral pigment animation",
      goodFor: ["cultural"],
      visualRules: {
        medium: "aged silk mineral ink",
        surfaceFinish: "fine woven silk fiber grain",
        paletteStrategy: "stone cyan and ochre with vermilion seal accent",
        lightingStrategy: "soft diffused side light with warm paper bounce",
        safeMargins: "8% perimeter calm border",
        negativeSpaceRatio: "35% open mist breathing room",
      },
      cameraRules: {
        defaultLens: "50mm prime",
        angleRange: "eye-level to elevated scroll pan",
        allowedMoves: ["pan", "slow_push"],
      },
      pacingRules: {
        defaultFps: 24,
        stepOnFrames: 2,
        maxStaticHoldSec: 5,
        beatRules: ["breathe before title reveal"],
      },
      audioProfile: { musicRole: "sparse guqin and wind chimes", foleyFocus: ["paper brush"] },
      bannedPatterns: ["glossy 3D plastic", "neon cyberpunk rim light"],
      promptDirectives: ["Maintain mineral pigment grain"],
    });

    const merged = styleBibleToProjectBible(undefined, { stylePack: pack });
    expect(merged.worldMedium).toContain("fine woven silk fiber grain");
    expect(merged.accentRule).toContain("vermilion seal accent");
    expect(merged.lightingAndLens).toContain("50mm prime");
    expect(merged.stepOnFrames).toBe(2);
    expect(merged.forbiddenPatterns).toContain("glossy 3D plastic");
    expect(merged.notes).toContain("8% perimeter calm border");
    expect(merged.notes).toContain("35% open mist breathing room");
  });

  it("blocks DeterministicLocalExecutor from blindly approving visual_reviewer runs", async () => {
    const root = makeTmpDir("af-blind-gate-");
    const ws = new VideoWorkspace(root);
    const project = ws.createProject({
      id: "blind-gate-proj",
      name: "Blind Gate Test",
      templateId: "tpl-product-promo",
    });
    const sheetPath = writeTinyPng(path.join(root, "contact-sheet.png"));
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot,
      dataRoot: root,
      runId: "run_blind",
      workerId: "w_rev",
      role: "visual_reviewer",
      projectId: project.id,
      project,
      skills: ["visual-qc-review"],
      taskBrief: "Review rendered contact sheet",
    });

    const local = new DeterministicLocalExecutor("deterministic-local");
    expect(local.supportsMultimodal).toBe(false);

    const passedQcRes = await local.execute({
      role: "visual_reviewer",
      projectId: project.id,
      brief: "Review contact sheet",
      project,
      bundle,
      timeoutSec: 30,
      round: 1,
      contactSheetPath: sheetPath,
      qcReport: {
        qcId: "qc-1",
        projectId: project.id,
        projectRevision: 1,
        contentHash: project.contentHash,
        videoRelativePath: "out.mp4",
        videoSha256: "a".repeat(64),
        expectedWidth: 1920,
        expectedHeight: 1080,
        expectedFps: 30,
        expectedDurationSec: 5,
        requireAudio: false,
        probe: {
          durationSec: 5,
          width: 1920,
          height: 1080,
          fps: 30,
          videoCodec: "h264",
          hasAudio: false,
          fileBytes: 1000,
        },
        blackFrameRatio: 0,
        contactSheetRelativePath: "contact-sheet.png",
        contactSheetSha256: "b".repeat(64),
        keyframeRelativePaths: [],
        checks: [],
        state: "passed",
        unverifiedItems: [],
        createdAt: new Date().toISOString(),
      },
    });
    expect(passedQcRes.ok).toBe(true);
    expect(passedQcRes.review?.verdict).toBe("needs_brain_visual_review");
    expect(passedQcRes.review?.multimodalVerified).toBe(false);
    expect(passedQcRes.review?.evidencePaths).toContain(sheetPath);
  });
});

describe("Phase 2: Domain-differentiated enrichment & anti-bloat executionTokens", () => {
  it("penalizes shallow generic buzzwords and rewards deep craft in Video, Modeling, and Game domains", () => {
    const shallowVideo = VideoPromptSpecSchema.parse({
      domain: "video",
      shots: [
        {
          id: "s1",
          durationSec: 3,
          shotScale: "wide",
          cameraAngle: "eye_level",
          cameraMove: "slow_push",
          lightingMood: "warm",
          action: "A wooden desk sits in a room with soft lighting.",
          sceneDetail: {
            foreground: "book",
            midground: "desk",
            background: "wall",
            materials: ["wood"],
          },
          visualDriver: "code_only",
        },
      ],
    });
    const shallowVideoAudit = evaluateMetaPromptEnrichment(shallowVideo);
    const shallowVideoScene = shallowVideoAudit.dimensions.find(
      (d) => d.dimension === "scene_richness",
    )!;
    expect(shallowVideoScene.score).toBeLessThan(85);
    expect(shallowVideoScene.findings.some((f) => /generic one-word material/i.test(f))).toBe(true);

    const shallowModel = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      subjectTruth:
        "A cylindrical watch case with crown, bezel, lugs, dial, and recessed caseback.",
      materials: ["metal", "glass"],
      dimensionsMm: [42, 42, 11],
      proportions: "bezel 12% of diameter",
      views: ["front", "side", "top", "three_quarter"],
      lightingMood: "studio",
      polycountBudget: 40000,
    });
    const shallowModelAudit = evaluateMetaPromptEnrichment(shallowModel);
    expect(
      shallowModelAudit.dimensions.find((d) => d.dimension === "scene_richness")!.score,
    ).toBeLessThanOrEqual(75);
    expect(
      shallowModelAudit.dimensions.find((d) => d.dimension === "color_richness")!.score,
    ).toBeLessThanOrEqual(75);

    const deepModel = ModelingPromptSpecSchema.parse({
      ...shallowModel,
      purposeMode: "hero_prop_asset",
      silhouetteAndCraft:
        "0.4mm chamfered bezel lip, recessed crown guards, crisp 0.2mm caseback seam",
      pbrMaterialSpecs: [
        "316L brushed stainless steel (metallic=1.0, roughness=0.26-0.36, anisotropic radial brush, micro edge wear)",
        "domed sapphire crystal (IOR=1.77, transmission=0.96, faint AR tint)",
      ],
      lookdevLighting:
        "Blender AgX Medium High Contrast, 3-point key/rim ratio 3:1, soft ground contact shadow",
      antiDriftNegatives: [
        "uniform plastic specular",
        "inverted normals",
        "floating shadowless base",
      ],
    });
    const deepModelAudit = evaluateMetaPromptEnrichment(deepModel);
    expect(
      deepModelAudit.dimensions.find((d) => d.dimension === "scene_richness")!.score,
    ).toBeGreaterThanOrEqual(90);
    expect(
      deepModelAudit.dimensions.find((d) => d.dimension === "color_richness")!.score,
    ).toBeGreaterThanOrEqual(90);

    const deepGame = GamePromptSpecSchema.parse({
      domain: "game",
      coreLoop:
        "Dash across collapsing ink bridges, deflect lanterns to charge combo gauge, reach temple shrine before tide rises",
      genre: "2D side-scrolling precision action",
      targetEngineId: "godot4",
      artDirection:
        "Muted indigo sumi-e ruins with crisp vermilion hazards and warm ivory hero silhouette",
      figureGroundReadability:
        "Backdrop luminance clamped under 35%; hazards carry 2px bright vermilion outline; HUD anchored to top corners",
      numericEconomy: [
        "run_speed=260px/s, dash_cooldown=0.65s",
        "coyote_time=0.11s, hitstop=45ms, i_frames=0.45s",
      ],
      cameraViewportSpec:
        "2D side-scroll camera zoom=1.25x, 48px horizontal deadzone, 60px velocity look-ahead, clamped room bounds",
      playerControls: ["A/D move", "Space jump", "Shift dash"],
      gameFeel: [
        "45ms hitstop on parry",
        "damped trauma screen shake",
        "coyote time + 100ms input buffer",
      ],
      levels: ["Act 1 Courtyard", "Act 2 Flooded Bridge"],
      entities: ["hero", "lantern_orb", "collapse_tile", "tide_hazard"],
      audioCues: ["bamboo dash whoosh", "bronze chime parry"],
      winConditions: ["Reach shrine beacon before tide fills stage"],
      verificationCriteria: [
        "Headless script verifies boot, movement input, parry score increment, and win/loss state transitions",
        "Graphical capture inspects title, active combat HUD, and shrine win screen readability",
      ],
      antiDriftNegatives: [
        "noisy competing background",
        "hitbox-visual mismatch",
        "HUD blocking center playfield",
      ],
    });
    const deepGameAudit = evaluateMetaPromptEnrichment(deepGame);
    expect(deepGameAudit.overallScore).toBeGreaterThanOrEqual(90);

    const compiledGame = compilePromptSpec(deepGame);
    expect(compiledGame.executionTokens?.forGodot.figureGroundRules).toContain(
      "Backdrop luminance",
    );
    expect(compiledGame.executionTokens?.forGodot.gameFeelTokens.length).toBeGreaterThanOrEqual(3);
    expect(compiledGame.executionTokens?.forVisualReviewer.length).toBeGreaterThanOrEqual(2);
    expect(compiledGame.negativePrompt).toContain("hitbox-visual mismatch");
  });

  it("compiles engine-routed executionTokens without bloating diffusion directives and stages compiled-spec.json", () => {
    const bible = ProjectBibleSchema.parse({
      worldMedium: "Aged Song-dynasty silk ink scroll with hand-ground malachite pigment",
      palette: ["#1F3B4D", "#4E8B74", "#D4B475"],
      typographyVoice: "Calligraphic Song serif with airy tracking",
      microSurface: "Fine silk weave fibers, subtle mineral grain, soft pigment bleed",
      lightingArchitecture: "Warm 3200K lantern key vs cool 6500K misty gorge fill",
      opticalLook: "Filmic gentle highlight rolloff, subtle paper grain, zero harsh bloom",
      motionTexture: "Damped spring camera drift with 1.4x/1.0x/0.3x parallax layers",
      stepOnFrames: 2,
      antiDriftNegatives: ["glossy 3D plastic", "modern SaaS dark cards", "neon rim light"],
    });
    const spec = VideoPromptSpecSchema.parse({
      domain: "video",
      shots: [{ id: "s1", action: "Mist parts across mineral green mountains", durationSec: 4 }],
    });

    const tokens = buildExecutionTokens(spec, bible, ["poetic"]);
    expect(tokens.forDiffusion.conciseStyleDirectives.length).toBeGreaterThan(0);
    expect(tokens.forDiffusion.conciseStyleDirectives.length).toBeLessThanOrEqual(8);
    expect(tokens.forDiffusion.antiDriftNegatives).toContain("glossy 3D plastic");
    expect(tokens.forRemotion.blendMode).toBe("multiply");
    expect(tokens.forRemotion.stepOnFrames).toBe(2);
    expect(tokens.forRemotion.motionPhysics).toContain("Damped spring");
    expect(tokens.forBlender.colorManagement).toContain("Filmic");
    expect(tokens.forVisualReviewer.some((r) => r.includes("glossy 3D plastic"))).toBe(true);

    const root = makeTmpDir("af-compiled-spec-stage-");
    const ws = new VideoWorkspace(root);
    const project = ws.createProject({
      id: "spec-stage-proj",
      name: "Spec Stage",
      templateId: "tpl-product-promo",
    });
    const { projectDir } = ws.getProjectPaths(project.id);
    const specPath = path.join(projectDir, "prompts", "compiled-spec.json");
    fs.mkdirSync(path.dirname(specPath), { recursive: true });
    fs.writeFileSync(specPath, JSON.stringify({ executionTokens: tokens }, null, 2));

    const bundle = prepareIsolatedWorkerBundle({
      repoRoot,
      dataRoot: root,
      runId: "run_spec",
      workerId: "w_coder",
      role: "shot_coder",
      projectId: project.id,
      projectDir,
      shotId: project.storyboard.shots[0]!.id,
      project,
      skills: ["custom-shot-authoring"],
      taskBrief: "Build shot honoring compiled-spec.json",
    });
    expect(bundle.compiledSpecPath && fs.existsSync(bundle.compiledSpecPath)).toBe(true);
    expect(fs.readFileSync(path.join(bundle.workerDir, "TASK_BRIEF.md"), "utf8")).toContain(
      "context/compiled-spec.json",
    );
  });
});

describe("Phase 3 & 4: Platform single-instance Director, Multimodal Visual Reviewer & MCP wiring", () => {
  it("enforces SingleInstanceSlotLock (maxConcurrency=1) and heterogeneous routing advisories", () => {
    const lock = new SingleInstanceSlotLock();
    const release = lock.acquire("proj-1", "director");
    expect(lock.isLocked("proj-1", "director")).toBe(true);
    expect(() => lock.acquire("proj-1", "director")).toThrow(ExpertSlotConcurrencyError);
    // Different role on same project is allowed
    const releaseRev = lock.acquire("proj-1", "visual_reviewer");
    release();
    releaseRev();
    expect(lock.activeKeys()).toEqual([]);

    expect(executorSupportsMultimodal("deterministic_local")).toBe(false);
    expect(executorSupportsMultimodal("codex_cli")).toBe(true);
    expect(executorSupportsMultimodal("claude_cli")).toBe(true);

    const blindAdv = buildHeterogeneousRoutingAdvisory({
      director: { executorId: "claude-cli", kind: "claude_cli", effectiveModel: "claude-opus-4" },
      visualReviewer: { executorId: "deterministic-local", kind: "deterministic_local" },
    });
    expect(blindAdv.visualReviewerMultimodalOk).toBe(false);
    expect(blindAdv.warnings.length).toBeGreaterThan(0);

    const sameModelAdv = buildHeterogeneousRoutingAdvisory({
      director: { executorId: "claude-cli", kind: "claude_cli", effectiveModel: "claude-opus-4" },
      visualReviewer: {
        executorId: "claude-cli",
        kind: "claude_cli",
        effectiveModel: "claude-opus-4",
      },
    });
    expect(sameModelAdv.homogeneousConflict).toBe(true);

    const runtimeAdv = buildModelRoutingAdvisory(
      true,
      [
        {
          executorId: "codex-cli",
          kind: "codex_cli",
          enabled: true,
          tier: "high",
          available: true,
          effectiveModel: "gpt-5.4",
          effectiveModelSource: "cli_config",
          effectiveEffort: "max",
          effectiveEffortSource: "plugin_config",
          availableModels: ["gpt-5.4"],
          maxConcurrency: 2,
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
        {
          executorId: "deterministic-local",
          kind: "deterministic_local",
          enabled: true,
          tier: "balanced",
          available: true,
          effectiveModel: "deterministic-local",
          effectiveModelSource: "builtin",
          effectiveEffort: "cli-default",
          effectiveEffortSource: "cli_default",
          availableModels: ["deterministic-local"],
          maxConcurrency: 2,
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
      ],
      {
        director: { primary: "codex-cli" },
        visual_reviewer: { primary: "deterministic-local" },
      },
    );
    expect(runtimeAdv.warnings.some((w) => /non-multimodal/i.test(w))).toBe(true);
  });

  it("dispatches Zero-MCP platform Director (plan + refine) and enforces Multimodal Hard Gate on Visual Reviewer", async () => {
    const dataRoot = makeTmpDir("af-expert-dispatch-");
    const sampleImg = writeTinyPng(path.join(dataRoot, "turnaround.png"));

    // 1. Director plan mode with injectable executor produces validated PlanDraft in Zero-MCP sandbox
    const draftPayload = PlanDraftSchema.parse({
      title: "Cross-Domain Hero Watch Film",
      goal: "Model watch in 3D then composite 15s launch video",
      domains: ["modeling", "media"],
      sharedFoundation: ["common_3d.py AgX studio", "shots/_shared/tokens.tsx"],
      styleFidelityChecks: ["Preserve brushed steel anisotropy", "Reject plastic sheen"],
      reviewGates: ["3D turnaround check", "Final seam + tail hold check"],
      tasks: [
        {
          id: "t-model",
          title: "Generate 3D watch GLB",
          capability: "modeling.generate_glb",
          objective: "Create parametric watch model",
          workspaceKind: "modeling",
          skills: ["3d-blender-modeling"],
        },
      ],
    });

    const dirRes = await dispatchPlatformDirector({
      repoRoot,
      dataRoot,
      projectId: "p-cross-1",
      domain: "cross_domain",
      mode: "plan",
      brief: "Plan a 3D-to-video product showcase",
      executorOverride: {
        id: "mock-claude-director",
        kind: "claude_cli",
        async execute(req) {
          fs.writeFileSync(req.outputFilePath, JSON.stringify(draftPayload, null, 2), "utf8");
          return { ok: true, durationMs: 5 };
        },
      },
    });
    expect(dirRes.mode).toBe("executed");
    expect(dirRes.maxConcurrency).toBe(1);
    expect(dirRes.zeroMcp).toBe(true);
    expect(JSON.parse(fs.readFileSync(dirRes.mcpConfigPath, "utf8"))).toEqual({ mcpServers: {} });
    expect(dirRes.planDraft?.tasks).toHaveLength(1);

    // 2. Non-multimodal visual_reviewer MUST return needs_brain_visual_review (never approve)
    const blindReview = await dispatchPlatformVisualReview({
      repoRoot,
      dataRoot,
      executorId: "deterministic-local",
      evidence: {
        domain: "modeling",
        projectId: "p-cross-1",
        round: 1,
        evidenceImages: [{ path: sampleImg, kind: "turnaround" }],
        qcPassed: true,
        styleFidelityChecks: ["Verify brushed metal anisotropy"],
        previousIssues: [],
      },
    });
    expect(blindReview.report?.verdict).toBe("needs_brain_visual_review");
    expect(blindReview.report?.multimodalVerified).toBe(false);
    expect(blindReview.report?.evidenceImagePaths).toContain(sampleImg);

    // 3. Honest graphics gate for Godot games: unavailable graphics NEVER approves
    const gameReview = await dispatchPlatformVisualReview({
      repoRoot,
      dataRoot,
      evidence: {
        domain: "game",
        projectId: "p-game-1",
        round: 1,
        evidenceImages: [],
        qcPassed: true,
        graphicalSessionAvailable: false,
        styleFidelityChecks: ["Check figure-ground contrast"],
        previousIssues: [],
      },
      executorOverride: {
        id: "mock-vlm",
        kind: "claude_cli",
        supportsMultimodal: true,
        async execute() {
          throw new Error(
            "Should short-circuit before calling VLM when graphical capture unavailable",
          );
        },
      },
    });
    expect(gameReview.report?.verdict).toBe("needs_brain_visual_review");
    expect(gameReview.report?.issues[0]?.category).toBe("graphics_unavailable");

    // 4. Multimodal reviewer conflict guard: cannot approve when qcPassed === false
    await expect(
      dispatchPlatformVisualReview({
        repoRoot,
        dataRoot,
        evidence: {
          domain: "modeling",
          projectId: "p-cross-2",
          round: 1,
          evidenceImages: [{ path: sampleImg, kind: "turnaround" }],
          qcPassed: false,
          styleFidelityChecks: [],
          previousIssues: [],
        },
        executorOverride: {
          id: "mock-vlm",
          kind: "claude_cli",
          supportsMultimodal: true,
          async execute() {
            return {
              ok: true,
              output: { verdict: "approve", summary: "Looks fine", issues: [] },
            };
          },
        },
      }),
    ).rejects.toThrow(/conflicts with failed machine QC/i);
  });

  it("wires expertSlots, dispatch_director, import_plan_draft, and visual_review across control, modeling, and game MCPs without increasing tool counts", async () => {
    const dataRoot = makeTmpDir("af-mcp-experts-");
    const ctrl = createControlMcpServer({ repoRoot, dataRoot });
    await withMcpClient(ctrl.server, async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(8);

      const caps = JSON.parse(
        (
          (await client.callTool({ name: "platform_capabilities", arguments: {} }))
            .content as Array<{
            text: string;
          }>
        )[0]!.text,
      );
      expect(caps.expertSlots.director.maxConcurrency).toBe(1);
      expect(caps.expertSlots.visual_reviewer.requiresMultimodal).toBe(true);

      await client.callTool({
        name: "creation_project",
        arguments: {
          action: "create",
          projectId: "ctrl-draft-proj",
          name: "Draft Import Test",
          goal: "Verify director plan draft import",
          workspaceKinds: ["modeling"],
        },
      });
      const imported = JSON.parse(
        (
          (
            await client.callTool({
              name: "plan_manage",
              arguments: {
                action: "import_plan_draft",
                projectId: "ctrl-draft-proj",
                planDraft: {
                  title: "Imported Director Draft",
                  goal: "Build a calibrated 3D watch",
                  domains: ["modeling"],
                  tasks: [
                    {
                      id: "build-watch",
                      title: "Build watch GLB",
                      capability: "modeling.generate_glb",
                      objective: "Generate watch mesh",
                      workspaceKind: "modeling",
                    },
                  ],
                },
              },
            })
          ).content as Array<{ text: string }>
        )[0]!.text,
      );
      expect(imported.plan.status).toBe("draft");
      expect(imported.tasks).toHaveLength(1);

      const rev = JSON.parse(
        (
          (
            await client.callTool({
              name: "run_control",
              arguments: {
                action: "dispatch_visual_review",
                projectId: "ctrl-draft-proj",
                executorId: "deterministic-local",
                evidence: { domain: "modeling", projectId: "ctrl-draft-proj", qcPassed: true },
              },
            })
          ).content as Array<{ text: string }>
        )[0]!.text,
      );
      expect(rev.report.verdict).toBe("needs_brain_visual_review");
    });

    const modSrv = createModelingMcpServer({ repoRoot, dataRoot: makeTmpDir("af-mod-exp-") });
    await withMcpClient(modSrv.server, async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(10);
      const dryDir = JSON.parse(
        (
          (
            await client.callTool({
              name: "modeling_ideation",
              arguments: {
                action: "dispatch_director",
                projectId: "m-exp-1",
                directorMode: "refine",
                brief: "Refine brushed brass lantern spec",
                dryRun: true,
              },
            })
          ).content as Array<{ text: string }>
        )[0]!.text,
      );
      expect(dryDir.mode).toBe("dry_run");
      expect(dryDir.maxConcurrency).toBe(1);
      expect(dryDir.zeroMcp).toBe(true);
    });

    const gameSrv = createGameMcpServer({ repoRoot, dataRoot: makeTmpDir("af-game-exp-") });
    await withMcpClient(gameSrv.server, async (client) => {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(9);
      const gRev = JSON.parse(
        (
          (
            await client.callTool({
              name: "godot_verify",
              arguments: {
                projectId: "g-exp-1",
                check: "visual_review",
                graphicalSessionAvailable: false,
                qcPassed: true,
              },
            })
          ).content as Array<{ text: string }>
        )[0]!.text,
      );
      expect(gRev.report.verdict).toBe("needs_brain_visual_review");
      expect(gRev.report.issues[0].category).toBe("graphics_unavailable");
    });

    // Phase 4: Verify platform role charters exist with Zero-MCP & multimodal rules
    expect(fs.readFileSync(path.join(repoRoot, "host/roles/director.AGENTS.md"), "utf8")).toContain(
      "Zero-MCP",
    );
    expect(
      fs.readFileSync(path.join(repoRoot, "host/roles/visual_reviewer.AGENTS.md"), "utf8"),
    ).toContain("needs_brain_visual_review");
  });

  it("wires agy-cli and codex-cli into extensible boolean-gated Director and Visual Reviewer slots with Option B approval and runtime enforcement", async () => {
    // 1. Committed repo agentforge.plugins.json & buildDefaultPluginRegistry include agy-cli + codex-cli with enabled gates
    // Copy base config into a clean temp dir so machine-specific gitignored .local.json overrides don't affect unit determinism.
    const cleanBaseRoot = makeTmpDir("af-slot-base-");
    fs.copyFileSync(
      path.join(repoRoot, "agentforge.plugins.json"),
      path.join(cleanBaseRoot, "agentforge.plugins.json"),
    );
    const dirSlot = loadPlatformExpertSlotConfig({ repoRoot: cleanBaseRoot, role: "director" });
    const revSlot = loadPlatformExpertSlotConfig({
      repoRoot: cleanBaseRoot,
      role: "visual_reviewer",
    });
    for (const slot of [dirSlot, revSlot]) {
      expect(slot.enabled).toBe(true);
      expect(slot.primary).toBe("agy-cli");
      expect(slot.fallback).toBe("codex-cli");
      expect(slot.availableExecutorIds).toEqual(["agy-cli", "codex-cli"]);
      expect(slot.candidates.map((c) => ({ id: c.executorId, enabled: c.enabled }))).toEqual([
        { id: "agy-cli", enabled: true },
        { id: "codex-cli", enabled: true },
      ]);
    }
    expect(revSlot.requiresMultimodal).toBe(true);

    const defaults = buildDefaultPluginRegistry(repoRoot);
    expect(defaults.workers.executors["agy-cli"]?.kind).toBe("agy_cli");
    expect(defaults.workers.slots?.director.enabled).toBe(true);
    expect(defaults.workers.slots?.visual_reviewer.enabled).toBe(true);
    expect(defaults.workers.slots?.director.candidates?.map((c) => c.executorId)).toEqual([
      "agy-cli",
      "codex-cli",
    ]);
    expect(defaults.workers.slots?.visual_reviewer.candidates?.map((c) => c.executorId)).toEqual([
      "agy-cli",
      "codex-cli",
    ]);

    // 2. Extensible candidate merge + Option B approval lock on slot.enabled & candidate.enabled
    const root = makeTmpDir("af-slot-ext-");
    const cfgPath = path.join(root, "agentforge.plugins.json");
    const auditRoot = path.join(root, "audit");
    fs.writeFileSync(cfgPath, `${JSON.stringify(defaults, null, 2)}\n`, "utf8");

    // Extending with a disabled candidate requires NO approval toggle
    const expandedDisabled = patchPluginRegistry(repoRoot, cfgPath, {
      mergeMode: "merge",
      workers: {
        slots: {
          director: {
            ...defaults.workers.slots!.director,
            candidates: [{ executorId: "claude-cli", enabled: false, priority: 85 }],
          },
          template_filler: defaults.workers.slots!.template_filler,
          shot_coder: defaults.workers.slots!.shot_coder,
          visual_reviewer: {
            ...defaults.workers.slots!.visual_reviewer,
            candidates: [{ executorId: "gemini-cli", enabled: false, priority: 80 }],
          },
        },
      },
      auditRoot,
    });
    expect(
      expandedDisabled.config.workers.slots?.director.candidates?.map((c) => c.executorId),
    ).toEqual(["agy-cli", "codex-cli", "claude-cli"]);
    expect(
      expandedDisabled.config.workers.slots?.visual_reviewer.candidates?.map((c) => c.executorId),
    ).toEqual(["agy-cli", "codex-cli", "gemini-cli"]);

    // Toggling candidate.enabled or slot.enabled without Option B approval must throw ResourceEnableApprovalError
    expect(() =>
      patchPluginRegistry(repoRoot, cfgPath, {
        mergeMode: "merge",
        workers: {
          slots: {
            director: {
              ...expandedDisabled.config.workers.slots!.director,
              candidates: [{ executorId: "claude-cli", enabled: true, priority: 85 }],
            },
            template_filler: defaults.workers.slots!.template_filler,
            shot_coder: defaults.workers.slots!.shot_coder,
            visual_reviewer: expandedDisabled.config.workers.slots!.visual_reviewer,
          },
        },
        auditRoot,
      }),
    ).toThrow(ResourceEnableApprovalError);

    expect(() =>
      patchPluginRegistry(repoRoot, cfgPath, {
        mergeMode: "merge",
        workers: {
          slots: {
            director: { ...expandedDisabled.config.workers.slots!.director, enabled: false },
            template_filler: defaults.workers.slots!.template_filler,
            shot_coder: defaults.workers.slots!.shot_coder,
            visual_reviewer: expandedDisabled.config.workers.slots!.visual_reviewer,
          },
        },
        auditRoot,
      }),
    ).toThrow(ResourceEnableApprovalError);

    // 3. Disabling primary candidate (agy-cli) auto-routes slot to next enabled candidate (codex-cli)
    const fallbackRouted = patchPluginRegistry(repoRoot, cfgPath, {
      mergeMode: "merge",
      userApprovedEnableToggle: true,
      approvalNote: "Disable agy-cli in director slot to test codex-cli fallback",
      workers: {
        slots: {
          director: {
            ...expandedDisabled.config.workers.slots!.director,
            candidates: [{ executorId: "agy-cli", enabled: false, priority: 100 }],
          },
          template_filler: defaults.workers.slots!.template_filler,
          shot_coder: defaults.workers.slots!.shot_coder,
          visual_reviewer: expandedDisabled.config.workers.slots!.visual_reviewer,
        },
      },
      auditRoot,
    });
    expect(
      fallbackRouted.config.workers.slots?.director.candidates?.find(
        (c) => c.executorId === "agy-cli",
      )?.enabled,
    ).toBe(false);

    const routedSlot = loadPlatformExpertSlotConfig({
      repoRoot,
      role: "director",
      configPath: cfgPath,
    });
    expect(routedSlot.primary).toBe("codex-cli");
    expect(routedSlot.availableExecutorIds).toEqual(["codex-cli"]);

    // Explicitly invoking disabled candidate is rejected with ResourceDisabledError
    await expect(
      dispatchPlatformDirector({
        repoRoot,
        dataRoot: makeTmpDir("af-slot-dis-cand-"),
        projectId: "slot-gate-1",
        domain: "modeling",
        mode: "refine",
        brief: "Test disabled candidate gate",
        configPath: cfgPath,
        executorId: "agy-cli",
        dryRun: true,
      }),
    ).rejects.toThrow(ResourceDisabledError);

    // 4. Disabling the entire slot (enabled: false) blocks dispatch with ResourceDisabledError
    patchPluginRegistry(repoRoot, cfgPath, {
      mergeMode: "merge",
      userApprovedEnableToggle: true,
      approvalNote: "Disable director and visual_reviewer slots",
      workers: {
        slots: {
          director: { ...fallbackRouted.config.workers.slots!.director, enabled: false },
          template_filler: defaults.workers.slots!.template_filler,
          shot_coder: defaults.workers.slots!.shot_coder,
          visual_reviewer: {
            ...fallbackRouted.config.workers.slots!.visual_reviewer,
            enabled: false,
          },
        },
      },
      auditRoot,
    });

    await expect(
      dispatchPlatformDirector({
        repoRoot,
        dataRoot: makeTmpDir("af-slot-dis-dir-"),
        projectId: "slot-gate-2",
        domain: "modeling",
        mode: "ideation",
        brief: "Should be blocked when director slot disabled",
        configPath: cfgPath,
        dryRun: true,
      }),
    ).rejects.toThrow(ResourceDisabledError);

    await expect(
      dispatchPlatformVisualReview({
        repoRoot,
        dataRoot: makeTmpDir("af-slot-dis-rev-"),
        configPath: cfgPath,
        evidence: {
          domain: "modeling",
          projectId: "slot-gate-2",
          round: 1,
          evidenceImages: [],
          qcPassed: true,
          styleFidelityChecks: [],
          previousIssues: [],
        },
        dryRun: true,
      }),
    ).rejects.toThrow(ResourceDisabledError);
  });
});
