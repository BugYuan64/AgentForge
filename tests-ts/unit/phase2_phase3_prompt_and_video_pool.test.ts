import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMediaMcpServer } from "../../domains/media/src/mcp/server.js";
import {
  PluginRegistryConfigSchema,
  ResourceEnableApprovalError,
  StoryboardSchema,
  VideoProviderPluginSchema,
} from "../../domains/media/src/shared/contracts/index.js";
import {
  loadOrCreatePluginRegistry,
  patchPluginRegistry,
} from "../../domains/media/src/shared/pluginRegistry.js";
import {
  compileStoryboardShotPrompts,
  storyboardToVideoPromptSpec,
  videoPromptSpecToCinematicBlueprint,
} from "../../domains/media/src/shared/promptBridge.js";
import { compilePromptBlueprint } from "../../domains/media/src/shared/promptCompiler/index.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import {
  pollHttpCloudVideoJob,
  submitHttpCloudVideoJob,
} from "../../domains/media/src/video-diffusion/videoGenClient.js";
import {
  BUILT_IN_VIDEO_PROVIDER_TEMPLATES,
  describeVideoProviderCapabilities,
  routeShotVisualDriver,
  VIDEO_DIFFUSION_RESOURCE_SET_ID,
  videoDiffusionResourceSet,
} from "../../domains/media/src/video-diffusion/videoGenProviders.js";
import { ResourceDisabledError } from "../../platform/config/runtimeContext.js";
import {
  type ProjectBible,
  ProjectBibleSchema,
  TargetCapabilityDescriptorSchema,
  VideoPromptSpecSchema,
} from "../../platform/contracts/index.js";
import { PlatformRevisionConflictError, PlatformStore } from "../../platform/core/store.js";
import { WorkflowNodeRegistry } from "../../platform/orchestration/workflowNodeRegistry.js";
import {
  adaptPromptForTarget,
  compilePromptSpec,
  findBareIndexReferences,
  lintPromptSpec,
} from "../../platform/prompt/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, "vc-p2p3-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Phase 2 — Domain-Agnostic Prompt IR, Compiler, Linter & Versioning", () => {
  it("compiles all four domains cleanly with full ProjectBible and zero raw path leaks", () => {
    const bible: ProjectBible = ProjectBibleSchema.parse({
      worldMedium: "Wet ink on cotton paper",
      thematicLens: "A harbor watchman's final shift",
      palette: ["#1A222B", "#E6C78B"],
      semanticColorPairs: { truth: ["#F1D38C", "#B88438"], fog: "#9EAAB5" },
      typographyVoice: "Engraved serif",
      recurringSymbols: ["brass lantern"],
      accentRule: "Warm brass light only",
      lightingAndLens: "35mm natural overcast",
      genreGrammar: ["narrative_drama"],
      colorScript: [{ actId: "act-1", label: "Dusk", palette: ["#1A222B"], mood: "quiet" }],
      entityLedger: [
        {
          id: "watchman",
          label: "Watchman",
          kind: "character",
          description: "Elder in dark oilskin coat",
          state: "dry sleeve",
          forbiddenEffects: ["neon halo"],
          noPersistentBodyVfx: true,
        },
        {
          id: "watchman",
          label: "Watchman",
          kind: "character",
          description: "Elder in dark oilskin coat",
          state: "rain-soaked sleeve",
          forbiddenEffects: ["neon halo"],
          noPersistentBodyVfx: false,
        },
      ],
      soundPalette: "Distant foghorn and quiet harbor waves",
      forbiddenPatterns: ["watermarks"],
      notes: "Keep restraint throughout",
    });

    const imagePkg = compilePromptSpec(
      {
        domain: "image",
        subjectTruth: "Brass lantern resting on stone bollard",
        textPolicy: "no_text_in_image",
        safeZoneIntents: [
          { zoneName: "headline", placement: "upper_left", calmLevel: "low_contrast" },
        ],
        seriesQuota: { count: 4, closeups: 1, mediums: 2, wides: 1, maxSimilarPoses: 2 },
        references: [
          {
            role: "style_reference",
            sourcePath: "C:/secret/local/style.png",
            refId: "ref-secret-1",
            label: "Harbor oilskin anchor",
          },
        ],
        negatives: [],
      },
      { bible },
    );
    expect(imagePkg.positivePrompt).toContain("Wet ink on cotton paper");
    expect(imagePkg.positivePrompt).toContain("truth=#F1D38C->#B88438");
    expect(imagePkg.positivePrompt).toContain("rain-soaked sleeve");
    expect(imagePkg.positivePrompt).toContain("Harbor oilskin anchor");
    expect(imagePkg.positivePrompt).toContain("Anti-leakage:");
    expect(imagePkg.positivePrompt).not.toContain("C:/secret/local/style.png");
    expect(imagePkg.positivePrompt).not.toContain("ref-secret-1");
    expect(imagePkg.referenceBindings[0]?.sourcePath).toBe("C:/secret/local/style.png");

    // Non-action video MUST NOT inject impact tier text even if impactMacro is passed, and MUST warn
    const dramaPkg = compilePromptSpec(
      {
        domain: "video",
        totalDurationSec: 6,
        genreGrammar: ["narrative_drama"],
        shots: [
          {
            id: "s1",
            startSec: 0,
            durationSec: 3,
            shotScale: "wide",
            cameraMove: "still_breathe",
            beatIntent: "breathe",
            energy: 2,
            subtitlePolicy: "hidden",
            subtitleText: "Should trigger warning",
            action: "Fog drifts across the pier with subtle hit-stop",
            impactMacro: "light",
            handoff: { inheritEntityIds: ["missing-entity"] },
            visualDriver: "auto",
            references: [],
          },
          {
            id: "s2",
            startSec: 4,
            durationSec: 2,
            shotScale: "closeup",
            action: "Lantern flame steadies",
            energy: 3,
            subtitlePolicy: "inherit",
            visualDriver: "auto",
            references: [],
          },
        ],
        references: [],
        negatives: [],
      },
      { bible },
    );
    expect(dramaPkg.positivePrompt).not.toContain("Impact tier:");
    const dramaCodes = new Set(dramaPkg.lintIssues.map((i) => i.code));
    expect(dramaCodes.has("ACTION_VOCAB_IN_NON_ACTION_GRAMMAR")).toBe(true);
    expect(dramaCodes.has("HIDDEN_SUBTITLE_HAS_TEXT")).toBe(true);
    expect(dramaCodes.has("UNKNOWN_HANDOFF_ENTITY")).toBe(true);
    expect(dramaCodes.has("SHOT_TIME_GAP")).toBe(true);

    // Action grammar DOES emit impact tier
    const actionPkg = compilePromptSpec({
      domain: "video",
      totalDurationSec: 3,
      genreGrammar: ["action"],
      shots: [
        {
          id: "a1",
          startSec: 0,
          durationSec: 3,
          action: "Door bursts open",
          impactMacro: "impact_lv2",
          environmentFeedback: "Splinters scatter",
          energy: 5,
          subtitlePolicy: "hidden",
          visualDriver: "diffusion_i2v",
          references: [],
        },
      ],
      references: [],
      negatives: [],
    });
    expect(actionPkg.positivePrompt).toContain("Impact tier: impact_lv2");

    // Modeling & Game domains
    const modelPkg = compilePromptSpec({
      domain: "modeling",
      subjectTruth: "Hexagonal harbor brass lantern",
      structureKind: "hard_surface",
      watertight: true,
      materials: ["aged brass", "ribbed glass"],
      views: ["front", "three_quarter"],
      references: [],
      negatives: [],
    });
    expect(modelPkg.positivePrompt).toContain("3D Modeling Spec");
    expect(modelPkg.lintIssues.some((i) => i.code === "MISSING_MODEL_SCALE_CONSTRAINT")).toBe(true);

    const gamePkg = compilePromptSpec({
      domain: "game",
      coreLoop: "Light beacons before the tide covers the causeway",
      playerControls: ["WASD move", "Space light lantern"],
      gameFeel: ["brief hitstop spark", "warm lantern bloom"],
      levels: [],
      entities: [],
      audioCues: [],
      winConditions: [],
      verificationCriteria: [],
      targetEngineId: "godot4",
      references: [],
      negatives: [],
    });
    expect(gamePkg.positivePrompt).toContain("Interactive Game Spec");
    expect(gamePkg.lintIssues.some((i) => i.code === "MISSING_GAME_VERIFICATION")).toBe(true);
  });

  it("checks bare index references accurately and adapts packages to constrained targets", () => {
    expect(findBareIndexReferences("看图三与 image 2，忽略构图2和地图3与 Reference 1")).toEqual([
      "图三",
      "image 2",
    ]);

    const pkg = compilePromptSpec({
      domain: "image",
      subjectTruth: "A ceramic vase in morning light",
      textPolicy: "no_text_in_image",
      references: [
        { role: "style_reference", label: "Anchor" },
        { role: "prop_sheet", label: "Vase turn" },
      ],
      negatives: ["blurry"],
    });
    const constrained = TargetCapabilityDescriptorSchema.parse({
      providerId: "tiny-t2i",
      domain: "image",
      acceptedInputs: ["text"],
      promptCharLimit: 260,
      negativeCharLimit: 0,
      supportedRefRoles: ["style_reference"],
      deindexRequired: true,
    });
    const adapted = adaptPromptForTarget(pkg, constrained);
    expect(adapted.targetProviderId).toBe("tiny-t2i");
    expect(adapted.positivePrompt.length).toBeLessThanOrEqual(260);
    expect(adapted.negativePrompt).toBe("");
    expect(adapted.referenceBindings.find((b) => b.role === "prop_sheet")?.included).toBe(false);
    expect(adapted.adaptationsApplied).toContain("stripped_negatives_unsupported");
    expect(adapted.adaptationsApplied).toContain("dropped_unsupported_ref:prop_sheet");
    expect(adapted.adaptationsApplied).toContain("truncated_to_prompt_limit");

    const imageIssues = lintPromptSpec({
      domain: "image",
      subjectTruth: "Test",
      textPolicy: "allow_exact_copy",
      seriesQuota: { count: 4, closeups: 2, mediums: 2, wides: 2, maxSimilarPoses: 2 },
      references: [],
      negatives: [],
    });
    const codes = new Set(imageIssues.map((i) => i.code));
    expect(codes.has("EMPTY_EXACT_COPY")).toBe(true);
    expect(codes.has("SERIES_QUOTA_SUM_EXCEEDED")).toBe(true);
  });

  it("persists prompt spec revisions and supports optimistic locking and rollback in SQLite", () => {
    const store = new PlatformStore(makeTempRoot());
    try {
      const specV1 = VideoPromptSpecSchema.parse({
        domain: "video",
        title: "Lantern V1",
        shots: [
          {
            id: "s1",
            action: "Open wide",
            energy: 2,
            subtitlePolicy: "hidden",
            visualDriver: "auto",
            references: [],
          },
        ],
        references: [],
        negatives: [],
      });
      const r1 = store.savePromptSpec({
        id: "spec-1",
        projectId: "proj-1",
        title: "Lantern",
        spec: specV1,
      });
      expect(r1.revision).toBe(1);

      expect(() =>
        store.savePromptSpec({
          id: "spec-1",
          projectId: "proj-1",
          title: "Lantern",
          spec: specV1,
          expectedRevision: 99,
        }),
      ).toThrow(PlatformRevisionConflictError);

      const specV2 = VideoPromptSpecSchema.parse({
        ...specV1,
        title: "Lantern V2",
        shots: [
          {
            id: "s1",
            action: "Close push-in",
            energy: 4,
            subtitlePolicy: "inherit",
            visualDriver: "auto",
            references: [],
          },
        ],
      });
      const r2 = store.savePromptSpec({
        id: "spec-1",
        projectId: "proj-1",
        title: "Lantern",
        spec: specV2,
        expectedRevision: 1,
        reason: "Stronger hook",
      });
      expect(r2.revision).toBe(2);
      expect(store.listPromptSpecs({ projectId: "proj-1", domain: "video" })).toHaveLength(1);
      expect(store.listPromptSpecRevisions("spec-1")).toHaveLength(2);

      const r3 = store.rollbackPromptSpec("spec-1", 1, { reason: "Prefer wide opening" });
      expect(r3.revision).toBe(3);
      expect(r3.spec.title).toBe("Lantern V1");
    } finally {
      store.close();
    }
  });

  it("bridges Storyboard <-> Platform Prompt IR without false-positive single-shot timing warnings", () => {
    const sb = StoryboardSchema.parse({
      title: "Harbor Tale",
      category: "narrative_story",
      fps: 30,
      width: 1920,
      height: 1080,
      styleBible: {
        worldMedium: "Woodblock print",
        palette: ["#101820", "#E8C67D"],
        entityTruths: [
          { id: "lantern", description: "Cracked brass lantern", forbiddenEffects: ["laser"] },
        ],
      },
      shots: [
        {
          id: "shot-1",
          kind: "custom",
          customFile: "shots/shot-1.tsx",
          title: "Opening",
          durationInFrames: 90,
          shotScale: "extreme_wide",
          beatIntent: "hook",
          subtitlePolicy: "hidden",
          narrationText: "Ignored because hidden",
          transition: "cut",
          impactProfile: { energy: 4, cameraPreset: "slow_push" },
        },
        {
          id: "shot-2",
          kind: "custom",
          customFile: "shots/shot-2.tsx",
          title: "Detail",
          durationInFrames: 120,
          shotScale: "closeup",
          beatIntent: "escalation",
          subtitle: "细看灯罩裂纹",
          continuityProps: ["cracked lantern"],
          transition: "cut",
        },
      ],
    });
    const { bible, spec } = storyboardToVideoPromptSpec(sb, {
      references: [
        { id: "r-proj", scope: "project", role: "style_anchor", notes: "Master print" },
        { id: "r-skip", scope: "shot", shotId: "shot-2", role: "motion_anchor", notes: "Skip me" },
      ],
    });
    expect(bible.genreGrammar).toEqual(["narrative_drama"]);
    expect(spec.shots[0]?.subtitleText).toBeUndefined();
    expect(spec.shots[0]?.audioIntent).toContain("silent visual breathing beat");
    expect(spec.references[0]?.role).toBe("style_reference");
    expect(spec.shots[1]?.references).toEqual([
      {
        refId: "r-skip",
        role: "pacing_video",
        notes: "[motion_anchor] Skip me",
      },
    ]);

    const compiled = compileStoryboardShotPrompts(sb);
    expect(compiled.shotPackages).toHaveLength(2);
    // Shot 2 compiled standalone MUST have startSec normalized to 0 -> no SHOT_TIME_GAP / DURATION_MISMATCH
    const shot2Issues = new Set(compiled.shotPackages[1]!.compiled.lintIssues.map((i) => i.code));
    expect(shot2Issues.has("SHOT_TIME_GAP")).toBe(false);
    expect(shot2Issues.has("DURATION_MISMATCH")).toBe(false);

    const legacy = videoPromptSpecToCinematicBlueprint(spec, bible, { styleSkin: "ink_wash" });
    expect(compilePromptBlueprint(legacy, { repoRoot }).track).toBe("cinematic_motion");
  });
});

describe("Phase 3 — videoProviders Pool, Routing, Cloud HTTP Client & MCP Integration", () => {
  it("loads disabled cloud video provider slots, enforces approval lock, and projects resource sets", () => {
    const dataRoot = makeTempRoot();
    expect(BUILT_IN_VIDEO_PROVIDER_TEMPLATES.every((p) => p.enabled === false)).toBe(true);
    const snapshot = loadOrCreatePluginRegistry(repoRoot, "agentforge.plugins.json", {
      skipProbes: true,
    });
    expect(snapshot.config.videoProviders.map((p) => p.id)).toEqual([
      "cloud-video-generic",
      "kling-api",
      "kling-cli",
      "veo-api",
      "seedance-api",
      "comfyui-video-mcp",
    ]);
    expect(snapshot.config.videoProviders.every((p) => p.enabled === false)).toBe(true);

    const set = videoDiffusionResourceSet(snapshot.config);
    expect(set.id).toBe(VIDEO_DIFFUSION_RESOURCE_SET_ID);
    expect(set.providers).toHaveLength(6);
    expect(set.providers.every((p) => p.enabled === false)).toBe(true);
    expect(set.providers.every((p) => p.adapterId === "video-diffusion")).toBe(true);
    expect(set.providers.find((p) => p.id === "kling-api")?.features).toContain("native_audio");
    expect(set.providers.find((p) => p.id === "kling-cli")?.features).toContain("draft_to_final");
    expect(set.providers.find((p) => p.id === "comfyui-video-mcp")?.features).toContain("mcp_tool");

    const seedanceCaps = describeVideoProviderCapabilities(
      snapshot.config.videoProviders.find((p) => p.id === "seedance-api")!,
    );
    expect(seedanceCaps.deindexRequired).toBe(false);
    expect(seedanceCaps.supportedRefRoles).toContain("prop_sheet");

    const klingCaps = describeVideoProviderCapabilities(
      snapshot.config.videoProviders.find((p) => p.id === "kling-api")!,
    );
    expect(klingCaps.deindexRequired).toBe(true);
    expect(klingCaps.supportsNativeAudio).toBe(true);

    // Workflow node registered
    const node = new WorkflowNodeRegistry({ repoRoot, dataRoot }).get(
      "node.video.select_video_provider",
    );
    expect(node?.resourceSetId).toBe(VIDEO_DIFFUSION_RESOURCE_SET_ID);
    expect(node?.controlGate?.poolKey).toBe("videoProviders");

    // Enable governance lock on videoProviders
    const tmpRepo = makeTempRoot();
    const baseFile = path.join(tmpRepo, "agentforge.plugins.json");
    fs.writeFileSync(
      baseFile,
      JSON.stringify(
        PluginRegistryConfigSchema.parse({ videoProviders: BUILT_IN_VIDEO_PROVIDER_TEMPLATES }),
        null,
        2,
      ),
    );
    const kling = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-api")!;
    expect(() =>
      patchPluginRegistry(tmpRepo, baseFile, {
        videoProviders: [{ ...kling, enabled: true }],
        mergeMode: "merge",
        auditRoot: dataRoot,
      }),
    ).toThrow(ResourceEnableApprovalError);

    const approved = patchPluginRegistry(tmpRepo, baseFile, {
      videoProviders: [{ ...kling, enabled: true }],
      mergeMode: "merge",
      userApprovedEnableToggle: true,
      approvalNote: "User approved enabling Kling cloud API slot for testing",
      auditRoot: dataRoot,
    });
    expect(approved.config.videoProviders.find((p) => p.id === "kling-api")?.enabled).toBe(true);
  });

  it("routes visual drivers strictly across enabled compatible providers and falls back to plate_animated", () => {
    const disabledOnly = BUILT_IN_VIDEO_PROVIDER_TEMPLATES;
    const fallback = routeShotVisualDriver(
      { id: "s1", visualDriver: "auto", durationSec: 5, references: [] },
      disabledOnly,
    );
    expect(fallback.resolvedDriver).toBe("plate_animated");
    expect(fallback.requireAnchorStill).toBe(true);

    const enabled = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.map((p) =>
      p.id === "kling-api" ? { ...p, enabled: true, isDefault: true } : p,
    );
    const flf = routeShotVisualDriver(
      {
        id: "s2",
        visualDriver: "auto",
        durationSec: 5,
        references: [
          { role: "first_frame", label: "Start" },
          { role: "last_frame", label: "End" },
        ],
      },
      enabled,
    );
    expect(flf.resolvedDriver).toBe("diffusion_first_last");
    expect(flf.providerId).toBe("kling-api");

    const outOfRange = routeShotVisualDriver(
      { id: "s3", visualDriver: "diffusion_i2v", durationSec: 20, references: [] },
      enabled,
    );
    expect(outOfRange.resolvedDriver).toBe("plate_animated");

    const codeOnly = routeShotVisualDriver(
      { id: "s4", visualDriver: "code_only", durationSec: 5, references: [] },
      enabled,
    );
    expect(codeOnly.resolvedDriver).toBe("code_only");
    expect(codeOnly.requireAnchorStill).toBe(false);
  });

  it("enforces disabled/env checks, redacts secrets, and supports mocked HTTP create+poll", async () => {
    const disabled = VideoProviderPluginSchema.parse({
      id: "kling-api",
      name: "Kling",
      kind: "http_video_api",
      enabled: false,
      baseUrlEnv: "KLING_API_BASE_URL",
      apiKeyEnv: "KLING_API_KEY",
      modes: ["i2v"],
      durationRangeSec: [3, 10],
    });
    await expect(
      submitHttpCloudVideoJob(disabled, { prompt: "Test", mode: "i2v", durationSec: 5 }),
    ).rejects.toThrow(ResourceDisabledError);

    const enabled = { ...disabled, enabled: true };
    await expect(
      submitHttpCloudVideoJob(
        enabled,
        { prompt: "Test", mode: "i2v", durationSec: 5 },
        { env: {} },
      ),
    ).rejects.toThrow(/KLING_API_BASE_URL/);

    const env = {
      KLING_API_BASE_URL: "https://api.example.invalid",
      KLING_API_KEY: "super-secret-token-value",
    };
    const errorFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "bad key super-secret-token-value" } }), {
          status: 401,
        }),
    );
    await expect(
      submitHttpCloudVideoJob(
        enabled,
        { prompt: "Test", mode: "i2v", durationSec: 5 },
        { env, fetchImpl: errorFetch as unknown as typeof fetch },
      ),
    ).rejects.toThrow(/\[REDACTED\]/);

    const okFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { job_id: "job-123", status: "queued" } }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              job_id: "job-123",
              status: "succeeded",
              video_url: "https://cdn.example.invalid/out.mp4",
            },
          }),
          { status: 200 },
        ),
      );
    const created = await submitHttpCloudVideoJob(
      enabled,
      { prompt: "Ocean fog", mode: "i2v", durationSec: 5 },
      { env, fetchImpl: okFetch as unknown as typeof fetch },
    );
    expect(created).toMatchObject({ providerId: "kling-api", jobId: "job-123", status: "queued" });
    const polled = await pollHttpCloudVideoJob(enabled, "job-123", {
      env,
      fetchImpl: okFetch as unknown as typeof fetch,
    });
    expect(polled).toMatchObject({
      providerId: "kling-api",
      jobId: "job-123",
      status: "succeeded",
      videoUrl: "https://cdn.example.invalid/out.mp4",
    });
  });

  it("exposes compile_spec and compile_storyboard over Media MCP prompt_manage", async () => {
    const dataRoot = makeTempRoot();
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "mcp-ir", name: "MCP IR", templateId: "tpl-motion-poster" });

    const { server } = createMediaMcpServer({ dataRoot, repoRoot });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p2p3-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const specRes = await client.callTool({
        name: "prompt_manage",
        arguments: {
          action: "compile_spec",
          spec: {
            domain: "modeling",
            subjectTruth: "Compact aluminum enclosure",
            structureKind: "hard_surface",
            dimensionsMm: [120, 80, 40],
          },
          videoProviderId: undefined,
        },
      });
      expect(specRes.isError).not.toBe(true);
      const specJson = JSON.parse((specRes.content as Array<{ text: string }>)[0]!.text);
      expect(specJson.domain).toBe("modeling");
      expect(specJson.positivePrompt).toContain("120 x 80 x 40");

      const boardRes = await client.callTool({
        name: "prompt_manage",
        arguments: { action: "compile_storyboard", projectId: "mcp-ir" },
      });
      expect(boardRes.isError).not.toBe(true);
      const boardJson = JSON.parse((boardRes.content as Array<{ text: string }>)[0]!.text);
      expect(boardJson.shotPackages.length).toBeGreaterThanOrEqual(1);
      expect(boardJson.routing[0]?.resolvedDriver).toBe("plate_animated");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
