import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { dispatchBlenderSceneWorker } from "../../domains/modeling/src/blenderWorker.js";
import { createModelingHandlers } from "../../domains/modeling/src/mcp/server.js";
import {
  buildDefaultPluginRegistry,
  probePluginRegistry,
} from "../../domains/video/src/shared/pluginRegistry.js";
import { ExecutorFactory } from "../../domains/video/src/workers/executors/factory.js";
import { runPreflightCheck } from "../../domains/video/src/workers/preflight.js";
import {
  DomainResourceEnableApprovalError,
  loadDomainSliceRegistry,
  loadRootPluginRegistry,
  saveDomainSliceRegistry,
  saveRootPluginRegistry,
} from "../../platform/config/index.js";
import {
  defaultPlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import {
  ResourceEnableApprovalError,
  UNADAPTED_L0_TOOL_IDS,
} from "../../platform/contracts/pluginRegistry.js";
import {
  createDefaultRoleExecutorRegistry,
  type RoleExecutorPlugin,
} from "../../platform/executors/index.js";
import { formatMcpErrorEnvelope } from "../../platform/mcp/errorEnvelope.js";
import { dispatchPlatformDirector } from "../../platform/orchestration/expertDispatch.js";
import { dispatchPlatformVisualReview } from "../../platform/orchestration/visualReview.js";
import {
  loadUnifiedResourceRegistry,
  pluginRegistryToUnifiedResources,
} from "../../platform/resources/index.js";
import {
  ExpertSlotConcurrencyError,
  loadPlatformRoleSlotConfig,
  SingleInstanceSlotLock,
} from "../../platform/roles/shared/index.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0, TEMP_DIRS.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 0: Plan A Single-Source Registry Kernel, Error Envelope & L0 Cleanup", () => {
  it("projects domain slices from root config, writes back to local overlay, enforces Option B, and rejects plaintext secrets", () => {
    const tmp = makeTempDir("af-p0-kernel-");
    const baseCfg = buildDefaultPluginRegistry(REPO_ROOT);
    const rootCfgPath = path.join(tmp, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(rootCfgPath), { recursive: true });
    saveRootPluginRegistry(tmp, rootCfgPath, baseCfg, { target: "base" });

    const sliceBefore = loadDomainSliceRegistry({ repoRoot: tmp, domain: "modeling" });
    expect(sliceBefore.sourceMode).toBe("root_single_source");
    expect(sliceBefore.config.pools.modelingTools?.some((r) => r.id === "blender-3d")).toBe(true);

    // Unapproved toggle on modeling slice must be rejected by Option B.
    const nextDisabled = structuredClone(sliceBefore.config);
    const blenderEntry = nextDisabled.pools.modelingTools!.find((r) => r.id === "blender-3d")!;
    blenderEntry.enabled = !blenderEntry.enabled;
    expect(() =>
      saveDomainSliceRegistry({
        repoRoot: tmp,
        domain: "modeling",
        nextConfig: nextDisabled,
      }),
    ).toThrow(ResourceEnableApprovalError);

    // Approved toggle writes back into canonical agentforge.resources.local.json + audit log.
    const saved = saveDomainSliceRegistry({
      repoRoot: tmp,
      domain: "modeling",
      nextConfig: nextDisabled,
      approveEnable: true,
      reason: "user approved blender toggle in test",
    });
    expect(saved.sourceMode).toBe("root_single_source");
    expect(saved.savedPath).toContain("agentforge.resources.local.json");

    const rootAfter = loadRootPluginRegistry(tmp);
    const rootBlender = rootAfter.config.modelingTools.find((t) => t.id === "blender-3d");
    expect(rootBlender?.enabled).toBe(blenderEntry.enabled);
    expect(fs.existsSync(path.join(tmp, ".local", "registry-audit.jsonl"))).toBe(true);

    // Plaintext secret inside env value must be rejected.
    const secretConfig = structuredClone(sliceBefore.config);
    const scultaEntry = secretConfig.pools.modelingTools!.find((r) => r.id === "sculta-mcp")!;
    scultaEntry.env = { SECRET_TOKEN: "sk-proj-supersecret1234567890abcdef" };
    expect(() =>
      saveDomainSliceRegistry({
        repoRoot: tmp,
        domain: "modeling",
        nextConfig: secretConfig,
        approveEnable: true,
        reason: "should fail secret check",
      }),
    ).toThrow(/Plaintext secret/i);
  });

  it("hydrates PlatformConfigContext on standalone modeling MCP boot so disabled tools are blocked", () => {
    const tmp = makeTempDir("af-p0-boot-");
    const baseCfg = buildDefaultPluginRegistry(REPO_ROOT);
    const blender = baseCfg.modelingTools.find((t) => t.id === "blender-3d");
    if (blender) blender.enabled = false;
    const rootCfgPath = path.join(tmp, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(rootCfgPath), { recursive: true });
    saveRootPluginRegistry(tmp, rootCfgPath, baseCfg, { target: "base" });

    const handlers = createModelingHandlers({
      repoRoot: tmp,
      dataRoot: path.join(tmp, "data"),
    });
    try {
      expect(defaultPlatformConfigContext.isToolDisabled("blender-3d")).toBe(true);
      expect(() =>
        defaultPlatformConfigContext.resolveRuntimeToolCommand("blender-3d", "blender"),
      ).toThrow(ResourceDisabledError);
    } finally {
      handlers.close();
      // Restore repo context so other tests are unaffected.
      loadRootPluginRegistry(REPO_ROOT);
    }
  });

  it("maps Option B, ResourceDisabled, ExpertSlotConcurrency, and provider quota errors in unified errorEnvelope", () => {
    const approvalErr = formatMcpErrorEnvelope(
      new ResourceEnableApprovalError([
        {
          category: "imageProviders",
          id: "agy-image",
          action: "toggled",
          previousEnabled: false,
          requestedEnabled: true,
        },
      ]),
      "plugin_manage",
    );
    expect(approvalErr.code).toBe("RESOURCE_ENABLE_APPROVAL_REQUIRED");

    const domainApprovalErr = formatMcpErrorEnvelope(
      new DomainResourceEnableApprovalError([
        {
          pool: "modelingTools",
          id: "sculta-mcp",
        },
      ]),
      "modeling_env",
    );
    expect(domainApprovalErr.code).toBe("RESOURCE_ENABLE_APPROVAL_REQUIRED");

    const disabledErr = formatMcpErrorEnvelope(
      new ResourceDisabledError("modelingTools", "sculta-mcp"),
      "sculta_session",
    );
    expect(disabledErr.code).toBe("RESOURCE_DISABLED");

    const slotBusyErr = formatMcpErrorEnvelope(
      new ExpertSlotConcurrencyError("Expert slot 'director' is already locked for 'proj-1'"),
      "media_ideation",
    );
    expect(slotBusyErr.code).toBe("EXPERT_SLOT_BUSY");

    const rateLimited = Object.assign(new Error("Too many requests"), {
      code: "RATE_LIMITED",
      providerId: "agy-image",
      retryAfterSec: 45,
      degradeHint: "Wait 45s or switch provider",
    });
    const rlEnv = formatMcpErrorEnvelope(rateLimited, "reference_manage");
    expect(rlEnv.code).toBe("RATE_LIMITED");
    expect(rlEnv.details?.retryAfterSec).toBe(45);
    expect(rlEnv.hint).toBe("Wait 45s or switch provider");

    const quotaErr = Object.assign(new Error("Quota exhausted"), {
      code: "QUOTA_EXHAUSTED",
      providerId: "agy-image",
    });
    expect(formatMcpErrorEnvelope(quotaErr, "reference_manage").code).toBe("QUOTA_EXHAUSTED");
  });

  it("keeps all unadapted L0 stubs out of default configs and reports user-added L0 stubs honestly", async () => {
    const defaults = buildDefaultPluginRegistry(REPO_ROOT);
    const defaultIds = new Set([
      ...defaults.modelingTools.map((t) => t.id),
      ...defaults.browserCapture.map((t) => t.id),
      ...defaults.audioTools.map((t) => t.id),
      ...defaults.mediaTools.map((t) => t.id),
      ...defaults.gameTools.map((t) => t.id),
    ]);
    for (const stubId of UNADAPTED_L0_TOOL_IDS) {
      expect(defaultIds.has(stubId), `default registry must not contain ${stubId}`).toBe(false);
    }

    const { unified } = loadUnifiedResourceRegistry(REPO_ROOT, { hydrateContext: false });
    const rootToolIds = new Set(unified.resources.map((resource) => resource.id));
    for (const stubId of UNADAPTED_L0_TOOL_IDS) {
      expect(rootToolIds.has(stubId), `the v5 registry must not contain ${stubId}`).toBe(false);
    }

    // Re-introducing an unadapted L0 stub manually must report honest unimplemented_slot / blocked.
    const tmp = makeTempDir("af-p0-l0-");
    const mutated = buildDefaultPluginRegistry(REPO_ROOT);
    mutated.mediaTools.push({
      id: "yt-dlp",
      name: "yt-dlp",
      category: "asset_fetcher",
      enabled: true,
      required: false,
      command: "yt-dlp",
      args: [],
      probeArgs: ["--version"],
      notes: "Manually re-added L0 stub",
    });
    const probeItems = probePluginRegistry(REPO_ROOT, mutated);
    const ytdlpProbe = probeItems.find((i) => i.id === "yt-dlp");
    expect(ytdlpProbe?.status).toBe("unimplemented_slot");
    expect(ytdlpProbe?.available).toBe(false);

    const cfgPath = path.join(tmp, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(pluginRegistryToUnifiedResources(mutated), null, 2));
    const preflight = await runPreflightCheck({
      repoRoot: REPO_ROOT,
      pluginsConfigPath: cfgPath,
      targets: ["yt-dlp"],
    });
    expect(preflight.ok).toBe(false);
    expect(preflight.results[0]?.status).toBe("blocked");
    expect(preflight.results[0]?.detail).toMatch(/unimplemented_slot/i);
  });
});

describe("Phase 1: Layer-1 RoleExecutorPlugin, Unified Runner & Security Isolation", () => {
  function writeCustomPluginConfig(
    dir: string,
    options?: {
      customKind?: string;
      blenderSlotEnabled?: boolean;
      candidateModel?: string;
      candidateEffort?: "high" | "max";
    },
  ): string {
    const kind = options?.customKind ?? "mock_custom_agent";
    const mockExecutor = {
      kind,
      enabled: true,
      model: "base-model",
      effort: "high",
      extraArgs: [],
      tier: "high",
      maxConcurrency: 2,
      capabilities: ["multimodal"],
      recommendedRoles: ["director", "visual_reviewer", "shot_coder", "blender_scene_coder"],
      notes: "Custom test plugin executor",
    };
    const mockAdapter = {
      executorId: "mock-agent",
      enabled: true,
      model: options?.candidateModel ?? "candidate-model-v2",
      effort: options?.candidateEffort ?? "max",
    };
    const slotBase = {
      enabled: true,
      primary: "mock-agent",
      adapters: [mockAdapter],
      timeoutSec: 60,
      maxRetries: 0,
      skills: [],
      mcps: [],
    };
    const cfg = {
      schemaVersion: 5,
      executors: { "mock-agent": mockExecutor },
      roles: {
        director: { ...slotBase, maxConcurrency: 1 },
        visualReviewer: { ...slotBase, maxConcurrency: 1, requiresMultimodal: true },
        workers: {
          enabled: true,
          primary: "mock-agent",
          adapters: [mockAdapter],
          slots: {
            blender_scene_coder: {
              ...slotBase,
              enabled: options?.blenderSlotEnabled ?? true,
              maxConcurrency: 2,
            },
          },
        },
      },
    };
    const cfgPath = path.join(dir, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
    return cfgPath;
  }

  it("supports a newly registered RoleExecutorPlugin across Director, Visual Reviewer, Blender Worker, ExecutorFactory, and Preflight without scheduler edits", async () => {
    const tmp = makeTempDir("af-p1-plugin-");
    const cfgPath = writeCustomPluginConfig(tmp);
    const capturedCalls: Array<{
      workDir: string;
      model?: string;
      effort?: string;
      attachments?: string[];
    }> = [];

    const customPlugin: RoleExecutorPlugin = {
      kind: "mock_custom_agent",
      supportsMultimodal: true,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      async executeDirect(req) {
        capturedCalls.push({
          workDir: req.workDir,
          model: req.model,
          effort: req.effort,
          attachments: req.attachments,
        });
        const outputDir = path.join(req.workDir, "output");
        fs.mkdirSync(outputDir, { recursive: true });
        if (req.prompt.includes("Blender") || req.prompt.includes("scene.py")) {
          fs.writeFileSync(
            path.join(outputDir, "scene.py"),
            "import bpy\nprint('hello blender 5.3')\n",
            "utf8",
          );
          const payload = { summary: "authored blender scene", outputFile: "output/scene.py" };
          return {
            ok: true,
            stdout: JSON.stringify(payload),
            exitCode: 0,
            json: payload,
            text: JSON.stringify(payload),
          };
        }
        if (
          req.prompt.includes("PlatformVisualReviewReport") ||
          req.prompt.includes("output/review.json")
        ) {
          const review = {
            verdict: "approve",
            summary: "Visual craft verified cleanly.",
            styleFidelityFindings: ["Strong hierarchy and tactile depth"],
            aestheticScorecard: {
              openingHook: 8,
              compositionDepth: 8,
              identityCohesion: 8,
              motionBeatEnergy: 8,
              typographyIntegration: 8,
              lightingFinish: 8,
              narrativeArc: 8,
            },
            issues: [],
            affectedTargetIds: [],
          };
          fs.writeFileSync(
            path.join(outputDir, "review.json"),
            JSON.stringify(review, null, 2),
            "utf8",
          );
          return {
            ok: true,
            stdout: JSON.stringify(review),
            exitCode: 0,
            json: review,
            text: JSON.stringify(review),
          };
        }
        const proposals = {
          domain: "video",
          briefSummary: "Product launch film direction options",
          proposals: [
            {
              id: "opt-a",
              title: "Option A — Editorial Daylight",
              summary: "Warm tactile studio daylight look.",
              thematicLens: "Craftsmanship and human scale",
              styleDirection: "Editorial daylight minimalism",
              visualWorld: {
                palette: ["#F5F0E6", "#1C1917", "#D97706"],
                materials: ["brushed aluminum", "linen paper"],
                lighting: "soft 4800K window key",
                typographyMood: "editorial serif + clean sans",
                motifs: ["precision grid", "paper crease"],
              },
              flowStructure: ["Opening hook", "Craft showcase", "Resolution"],
              differentiators: ["Distinctive non-template palette", "Natural studio daylight"],
              toolingAndAssets: ["Remotion TSX", "Studio stills"],
              tradeoffs: "Requires consistent daylight white balance.",
            },
            {
              id: "opt-b",
              title: "Option B — Architectural Blueprint",
              summary: "Crisp cobalt draft sheet aesthetic.",
              thematicLens: "Engineering clarity",
              styleDirection: "Technical blueprint schematics",
              visualWorld: {
                palette: ["#0F172A", "#E2E8F0", "#38BDF8"],
                materials: ["matte drafting vellum"],
                lighting: "cool overhead studio key",
                typographyMood: "tabular mono + geometric sans",
                motifs: ["dimension arrows"],
              },
              flowStructure: ["Schematic intro", "Exploded walkthrough", "Summary"],
              differentiators: ["High technical clarity", "Precise vector annotation"],
              toolingAndAssets: ["Remotion SVG", "Blueprint overlays"],
              tradeoffs: "Can feel clinical if overdone.",
            },
            {
              id: "opt-c",
              title: "Option C — Warm Cinema Amber",
              summary: "Low-key golden tungsten narrative.",
              thematicLens: "Intimate storytelling",
              styleDirection: "Warm low-key cinematic lighting",
              visualWorld: {
                palette: ["#1F1612", "#FDE68A", "#F97316"],
                materials: ["walnut wood", "frosted glass"],
                lighting: "motivated practical lamp",
                typographyMood: "humanist sans",
                motifs: ["warm bokeh"],
              },
              flowStructure: ["Atmosphere build", "Climax reveal", "Calm outro"],
              differentiators: ["Strong emotional warmth", "Rich tungsten depth"],
              toolingAndAssets: ["Remotion TSX", "Keyframes"],
              tradeoffs: "Watch shadow detail on compressed displays.",
            },
          ],
          comparisonSummary:
            "Option A maximizes warmth and distinctiveness; B favors engineering clarity; C delivers intimate cinema mood.",
          recommendedProposalId: "opt-a",
        };
        fs.writeFileSync(
          path.join(outputDir, "proposals.json"),
          JSON.stringify(proposals, null, 2),
          "utf8",
        );
        return {
          ok: true,
          stdout: JSON.stringify(proposals),
          exitCode: 0,
          json: proposals,
          text: JSON.stringify(proposals),
        };
      },
      parseOutput({ stdout }) {
        return { text: stdout, json: JSON.parse(stdout), rawStdout: stdout };
      },
      classifyError() {
        return null;
      },
      async probe() {
        return {
          available: true,
          status: "ready",
          detail: "mock_custom_agent online",
          effectiveModel: "mock-v2",
          effectiveEffort: "max",
        };
      },
    };

    const registry = createDefaultRoleExecutorRegistry();
    registry.register(customPlugin);

    // 1. Platform Role Slot candidate model & effort forwarding.
    const slotCfg = loadPlatformRoleSlotConfig({
      repoRoot: REPO_ROOT,
      role: "blender_scene_coder",
      configPath: cfgPath,
      registry,
    });
    expect(slotCfg.primary).toBe("mock-agent");
    expect(slotCfg.effectiveModel).toBe("candidate-model-v2");
    expect(slotCfg.effectiveEffort).toBe("max");

    // 2. Director dispatch via custom plugin.
    const directorRes = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      projectId: "proj-custom",
      domain: "video",
      mode: "ideation",
      brief: "Create a product launch film",
      configPath: cfgPath,
      executorRegistry: registry,
      slotLock: new SingleInstanceSlotLock(),
    });
    expect(directorRes.mode).toBe("executed");
    expect(directorRes.selectedExecutorId).toBe("mock-agent");
    expect(directorRes.proposals?.proposals).toHaveLength(3);
    expect(capturedCalls[0]?.model).toBe("candidate-model-v2");
    expect(capturedCalls[0]?.effort).toBe("max");

    // 3. Visual Reviewer dispatch via custom multimodal plugin.
    const fakePng = path.join(tmp, "frame.png");
    fs.writeFileSync(fakePng, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const reviewRes = await dispatchPlatformVisualReview({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      evidence: {
        domain: "video",
        projectId: "proj-custom",
        round: 1,
        evidenceImages: [{ path: fakePng, kind: "contact_sheet", label: "final" }],
        qcPassed: true,
        styleFidelityChecks: [],
        previousIssues: [],
      },
      configPath: cfgPath,
      executorRegistry: registry,
      slotLock: new SingleInstanceSlotLock(),
    });
    expect(reviewRes.mode).toBe("executed");
    expect(reviewRes.multimodalSupported).toBe(true);
    expect(reviewRes.report?.verdict).toBe("approve");
    expect(capturedCalls[1]?.attachments?.length).toBe(1);

    // 4. Blender Scene Worker dispatch via custom plugin (smokeRender=false to stay deterministic without Blender).
    const sceneOut = path.join(tmp, "out", "scene_01.py");
    const blenderRes = await dispatchBlenderSceneWorker({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      configPath: cfgPath,
      sceneId: "scene_01",
      brief: "Build Blender 5.3 studio scene in output/scene.py",
      outputScriptPath: sceneOut,
      smokeRender: false,
      executorRegistry: registry,
    });
    expect(blenderRes.ok).toBe(true);
    expect(blenderRes.selectedExecutorId).toBe("mock-agent");
    expect(blenderRes.executorKind).toBe("mock_custom_agent");
    expect(fs.readFileSync(sceneOut, "utf8")).toContain("hello blender 5.3");

    // 5. ExecutorFactory supports custom plugin via PluginBackedRoleExecutor.
    const factory = new ExecutorFactory(
      {
        schemaVersion: 1,
        brains: {
          mode: "external_only",
          recommended: "external",
          external: { protocol: "mcp", preferredHost: "external", notes: "" },
        },
        executors: {
          "mock-agent": {
            kind: "mock_custom_agent",
            enabled: true,
            extraArgs: [],
            tier: "high",
            maxConcurrency: 2,
            capabilities: [],
            recommendedRoles: [],
            notes: "",
          },
          "deterministic-local": {
            kind: "deterministic_local",
            enabled: true,
            extraArgs: [],
            tier: "fast",
            maxConcurrency: 8,
            capabilities: [],
            recommendedRoles: [],
            notes: "",
          },
        },
        workers: {
          director: { primary: "mock-agent", timeoutSec: 60, maxRetries: 0, skills: [], mcps: [] },
          template_filler: {
            primary: "deterministic-local",
            timeoutSec: 60,
            maxRetries: 0,
            skills: [],
            mcps: [],
          },
          shot_coder: {
            primary: "mock-agent",
            timeoutSec: 60,
            maxRetries: 0,
            skills: [],
            mcps: [],
          },
          visual_reviewer: {
            primary: "mock-agent",
            timeoutSec: 60,
            maxRetries: 0,
            skills: [],
            mcps: [],
          },
        },
      },
      {},
      registry,
    );
    const factoryExec = factory.getExecutor("mock-agent");
    expect(factoryExec.isAvailable()).toBe(true);
    expect(factoryExec.supportsMultimodal).toBe(true);

    // 6. Preflight delegates custom kind to plugin.probe() and blocks unregistered custom kinds.
    const preflightReady = await runPreflightCheck({
      repoRoot: REPO_ROOT,
      pluginsConfigPath: cfgPath,
      targets: ["mock-agent"],
      executorRegistry: registry,
    });
    expect(preflightReady.ok).toBe(true);
    expect(preflightReady.results[0]?.status).toBe("ready");
    expect(preflightReady.results[0]?.detail).toContain("mock_custom_agent online");

    const preflightUnregistered = await runPreflightCheck({
      repoRoot: REPO_ROOT,
      pluginsConfigPath: cfgPath,
      targets: ["mock-agent"],
      executorRegistry: createDefaultRoleExecutorRegistry(),
    });
    expect(preflightUnregistered.ok).toBe(false);
    expect(preflightUnregistered.results[0]?.status).toBe("blocked");
  });

  it("enforces multimodal hard gate for non-multimodal custom plugins and boolean enable gate for blender_scene_coder", async () => {
    const tmp = makeTempDir("af-p1-gates-");
    const cfgPath = writeCustomPluginConfig(tmp, {
      customKind: "text_only_plugin",
      blenderSlotEnabled: false,
    });

    let executed = false;
    const textOnlyPlugin: RoleExecutorPlugin = {
      kind: "text_only_plugin",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      async executeDirect() {
        executed = true;
        return { ok: true, stdout: "{}", exitCode: 0 };
      },
      parseOutput({ stdout }) {
        return { text: stdout, rawStdout: stdout };
      },
      classifyError() {
        return null;
      },
    };
    const registry = createDefaultRoleExecutorRegistry();
    registry.register(textOnlyPlugin);

    // Non-multimodal visual_reviewer MUST NOT approve blindly and MUST NOT execute.
    const fakePng = path.join(tmp, "frame.png");
    fs.writeFileSync(fakePng, Buffer.from([137, 80, 78, 71]));
    const reviewRes = await dispatchPlatformVisualReview({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      evidence: {
        domain: "video",
        projectId: "proj-gate",
        round: 1,
        evidenceImages: [{ path: fakePng, kind: "still" }],
        qcPassed: true,
        styleFidelityChecks: [],
        previousIssues: [],
      },
      configPath: cfgPath,
      executorRegistry: registry,
      slotLock: new SingleInstanceSlotLock(),
    });
    expect(executed).toBe(false);
    expect(reviewRes.multimodalSupported).toBe(false);
    expect(reviewRes.report?.verdict).toBe("needs_brain_visual_review");

    // Disabled blender_scene_coder slot must reject dispatch cleanly.
    await expect(
      dispatchBlenderSceneWorker({
        repoRoot: REPO_ROOT,
        dataRoot: path.join(tmp, "data"),
        configPath: cfgPath,
        sceneId: "scene_disabled",
        brief: "Should be rejected when slot is disabled",
        outputScriptPath: path.join(tmp, "scene_disabled.py"),
        smokeRender: false,
        executorRegistry: registry,
      }),
    ).rejects.toThrow(/disabled/i);
  });

  it("enforces Codex image profile isolation and single-instance slot locking", () => {
    // Shared resources/src/imageProviders/codexImage.ts must isolate Codex profile & sanitize worker env,
    // and both domains/image and domains/video must delegate to it cleanly.
    const sharedCodexImageSource = fs.readFileSync(
      path.join(REPO_ROOT, "resources", "src", "imageProviders", "codexImage.ts"),
      "utf8",
    );
    expect(sharedCodexImageSource).toContain("syncCodexWorkerProfile");
    expect(sharedCodexImageSource).toContain("buildCodexProfileExecArgs");
    expect(sharedCodexImageSource).toContain("sanitizeWorkerEnv");

    const videoCodexSource = fs.readFileSync(
      path.join(REPO_ROOT, "domains", "video", "src", "image", "codexImage.ts"),
      "utf8",
    );
    const imageGenSource = fs.readFileSync(
      path.join(REPO_ROOT, "domains", "image", "src", "providers", "imageGen.ts"),
      "utf8",
    );
    expect(videoCodexSource).toContain("runCodexCliImageGeneration");
    expect(imageGenSource).toContain("runCodexCliImageGeneration");

    // SingleInstanceSlotLock rejects concurrent same (projectId, role) and allows independent keys.
    const lock = new SingleInstanceSlotLock();
    const releaseA = lock.acquire("proj-lock", "director");
    expect(() => lock.acquire("proj-lock", "director")).toThrow(ExpertSlotConcurrencyError);
    const releaseB = lock.acquire("proj-lock", "visual_reviewer");
    releaseA();
    const releaseA2 = lock.acquire("proj-lock", "director");
    releaseA2();
    releaseB();
  });
});
