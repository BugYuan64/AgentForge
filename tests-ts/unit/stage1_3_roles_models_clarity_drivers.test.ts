import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import "../../domains/game/src/drivers/index.js";
import "../../domains/video/src/drivers/index.js";
import "../../domains/modeling/src/drivers/index.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  buildDefaultPluginRegistry,
  probePluginRegistry,
} from "../../domains/video/src/shared/pluginRegistry.js";
import { VideoDiffusionDomainAdapter } from "../../domains/video/src/video-diffusion/videoDiffusionAdapter.js";
import {
  createDefaultVideoGenProviderRegistry,
  type VideoGenProviderModule,
} from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import {
  loadRootPluginRegistry,
  patchRootPluginRegistry,
} from "../../platform/config/registryKernel.js";
import {
  defaultPlatformConfigContext,
  isToolDisabled,
} from "../../platform/config/runtimeContext.js";
import {
  CreationProjectSchema,
  CreativeProposalBundleSchema,
  evaluateProposalBundleRichness,
  inferModelFamily,
  MetaPromptBriefSchema,
  PlanTaskRecordSchema,
  PlatformVisualEvidenceBundleSchema,
  ProjectBibleSchema,
  TargetCapabilityDescriptorSchema,
  VideoPromptSpecSchema,
} from "../../platform/contracts/index.js";
import {
  ensureCodexWorkerProfile,
  type RoleExecutorPlugin,
  RoleExecutorRegistry,
} from "../../platform/executors/index.js";
import {
  dispatchPlatformDirector,
  dispatchPlatformVisualReview,
} from "../../platform/orchestration/index.js";
import { defaultToolDriverRegistry } from "../../platform/plugins/toolDriver.js";
import {
  assessPromptEntryClarity,
  buildMetaPromptExpansionContract,
  compilePromptSpec,
} from "../../platform/prompt/index.js";
import { pluginRegistryToUnifiedResources } from "../../platform/resources/migration.js";
import {
  buildHeterogeneousRoutingAdvisory,
  buildRoleExecutionRoster,
  listRoleModelCatalog,
  loadPlatformExpertSlotConfig,
  loadPlatformRoleSlotConfig,
  resolveWorkerAllocationSet,
  switchRoleModel,
} from "../../platform/roles/shared/index.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function withMcpClient<T>(server: McpServer, fn: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "stage1-3-test", version: "1.0.0" });
  await client.connect(clientTransport);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function makeRichMediaProposal(id: string, title: string, style: string, flow: string[]) {
  return {
    id,
    title,
    thematicLens: `${title} visual worldview`,
    authoringMode: "hybrid_ai_plus_code" as const,
    visualWorld: {
      medium: `${style} tangible film texture`,
      semanticColorPairs: { hero: ["#1E3A5F", "#E6B450"] as [string, string] },
      typographyVoice: "Editorial serif display with restrained tracking",
      recurringSymbols: ["crane feather", "rain ripple"],
    },
    lookAndCraft: {
      microSurface: "Fine cotton paper fiber with soft edge wear",
      lightingArchitecture: "3200K lantern key vs 6500K overcast rim",
      colorArc: "Cool misty blue -> warm golden lantern payoff",
      antiDriftNegatives: ["plastic neon gloss", "flat SaaS cards"],
    },
    cinematography: {
      shotScaleMix: "extreme_wide -> medium -> macro closeup -> wide hold",
      cameraLanguage: "Motivated slow push and gentle crane reveal, no zoom-cuts",
      opticalLook: "35mm/85mm shallow depth with soft highlight rolloff",
      pacingAndMotion: "2s breathing hold before beat drop, calm end-card",
    },
    audioDirection: {
      musicRole: "Sparse guqin bed building into warm percussion",
      foleyCues: ["raindrops on umbrella", "brush stroke"],
      climaxSoundDesign: "0.4s pre-drop silence before percussion hit",
      narrationBalance: "45% narration, 55% visual breathing",
    },
    preservedUserConstraints: ["主角必须是白鹤", "60秒竖屏", 'Mandatory verbatim copy: "春风化雨"'],
    creativeExpansions: ["Added lighting architecture and optical lens grammar"],
    roleModelPlan: [
      {
        role: "director" as const,
        executorId: "agy-cli",
        currentModel: "gemini-4-neon-xhigh",
        effort: "max" as const,
      },
      {
        role: "visual_reviewer" as const,
        executorId: "codex-cli",
        currentModel: "gpt-5.4",
        effort: "max" as const,
      },
    ],
    styleDirection: style,
    flowStructure: flow,
    differentiators: [`Distinct framing for ${title}`, `Custom craft palette for ${title}`],
    toolingAndAssets: ["reference_manage", "remotion-core"],
    tradeoffs: "Balances handcrafted texture with fast render turnaround.",
  };
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Stage 1: Top-level independent 4 roles & sticky adapter model switching", () => {
  it("keeps director & visualReviewer independent of roles.workers.enabled and supports multi-model candidates per executor", () => {
    const tmp = makeTmpDir("af-s1-roles-");
    const cfgPath = path.join(tmp, "agentforge.resources.json");
    const defaults = buildDefaultPluginRegistry(REPO_ROOT);
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify(pluginRegistryToUnifiedResources(defaults), null, 2)}\n`,
      "utf8",
    );

    const loaded = loadRootPluginRegistry(REPO_ROOT, {
      configPath: cfgPath,
      hydrateContext: false,
    });
    expect(loaded.config.roles?.brain?.entries.length).toBeGreaterThan(0);
    expect(loaded.config.roles?.director?.enabled).toBe(true);
    expect(loaded.config.roles?.visualReviewer?.enabled).toBe(true);
    expect(loaded.config.roles?.workers?.enabled).toBe(false);
    expect(loaded.config.executors?.["builtin-api"]?.enabled).toBe(false);

    // Add TWO candidates sharing ONE executorId (agy-cli) with distinct candidateIds & models
    const patched = patchRootPluginRegistry(REPO_ROOT, cfgPath, {
      mergeMode: "merge",
      userApprovedEnableToggle: true,
      approvalNote: "Add second agy-cli model candidate for visualReviewer",
      roles: {
        visualReviewer: {
          ...loaded.config.roles!.visualReviewer!,
          primaryCandidateId: "agy-cli@claude",
          lastUsed: {
            adapterId: "agy-cli",
            candidateId: "agy-cli@claude",
            model: "claude-sonnet-4-6",
            effort: "max",
          },
          candidates: [
            {
              candidateId: "agy-cli@gemini",
              executorId: "agy-cli",
              enabled: true,
              currentModel: "gemini-4-neon-xhigh",
              currentEffort: "xhigh",
            },
            {
              candidateId: "agy-cli@claude",
              executorId: "agy-cli",
              enabled: true,
              currentModel: "claude-sonnet-4-6",
              currentEffort: "max",
            },
          ],
        },
      },
      auditRoot: tmp,
    });

    const revSlot = loadPlatformExpertSlotConfig({
      repoRoot: REPO_ROOT,
      role: "visual_reviewer",
      configPath: cfgPath,
    });
    expect(revSlot.enabled).toBe(true);
    expect(revSlot.workersEnabled).toBe(false);
    expect(revSlot.primaryCandidateId).toBe("agy-cli@claude");
    expect(revSlot.effectiveModel).toBe("claude-sonnet-4-6");
    expect(revSlot.modelFamily).toBe("claude");
    expect(revSlot.availableCandidateIds).toContain("agy-cli@claude");
    expect(revSlot.availableCandidateIds).toContain("agy-cli@gemini");

    // Same executor (agy-cli) running different model families (gemini vs claude) has NO homogeneous conflict!
    const advDistinct = buildHeterogeneousRoutingAdvisory({
      director: { executorId: "agy-cli", kind: "agy_cli", effectiveModel: "gemini-4-neon-xhigh" },
      visualReviewer: {
        executorId: "agy-cli",
        kind: "agy_cli",
        effectiveModel: "claude-sonnet-4-6",
      },
    });
    expect(advDistinct.homogeneousConflict).toBe(false);

    // Different executors running the SAME model family (gemini) DOES warn!
    const advSameFamily = buildHeterogeneousRoutingAdvisory({
      director: { executorId: "agy-cli", kind: "agy_cli", effectiveModel: "gemini-4-neon-xhigh" },
      visualReviewer: {
        executorId: "custom-gemini",
        kind: "custom_cli",
        effectiveModel: "gemini-2.5-pro",
      },
    });
    expect(advSameFamily.homogeneousConflict).toBe(true);
    expect(inferModelFamily("claude-opus-4-6")).toBe("claude");
    expect(inferModelFamily("gpt-5.4")).toBe("openai");
    expect(patched.config.roles?.visualReviewer?.candidates?.length).toBeGreaterThanOrEqual(2);
  });

  it("probe-validates before switching models, persists currentModel on success, and never overwrites on failure", async () => {
    const tmp = makeTmpDir("af-s1-switch-");
    const cfgPath = path.join(tmp, "agentforge.resources.json");
    const defaults = buildDefaultPluginRegistry(REPO_ROOT);
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify(pluginRegistryToUnifiedResources(defaults), null, 2)}\n`,
      "utf8",
    );

    const mockRegistry = new RoleExecutorRegistry();
    const mockAgyPlugin: RoleExecutorPlugin = {
      kind: "agy_cli",
      supportsMultimodal: true,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      parseOutput: (raw) => ({ rawStdout: raw.stdout }),
      classifyError: () => null,
      listModels: () => ({
        kind: "agy_cli",
        available: true,
        defaultModel: "gemini-4-neon-xhigh",
        defaultModelSource: "cli_config",
        defaultEffort: "max",
        models: [
          { id: "gemini-4-neon-xhigh", modelFamily: "gemini", supportsMultimodal: true },
          { id: "claude-sonnet-4-6", modelFamily: "claude", supportsMultimodal: true },
        ],
      }),
      validateModel: (_def, modelId) => {
        const known = ["gemini-4-neon-xhigh", "claude-sonnet-4-6"];
        const ok = known.includes(modelId);
        return {
          ok,
          normalizedModel: ok ? modelId : undefined,
          modelFamily: ok ? inferModelFamily(modelId, "agy_cli") : undefined,
          supportsMultimodal: true,
          detail: ok ? `Probed ${modelId} OK` : `Model '${modelId}' not found in live catalog`,
          availableModels: known,
        };
      },
    };
    const mockDeterministic: RoleExecutorPlugin = {
      kind: "deterministic_local",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      parseOutput: (raw) => ({ rawStdout: raw.stdout }),
      classifyError: () => null,
      listModels: () => ({
        kind: "deterministic_local",
        available: true,
        defaultModel: "deterministic-local",
        models: [
          { id: "deterministic-local", modelFamily: "deterministic", supportsMultimodal: false },
        ],
      }),
      validateModel: (_def, modelId) => ({
        ok: modelId === "deterministic-local",
        normalizedModel: "deterministic-local",
        modelFamily: "deterministic",
        supportsMultimodal: false,
        detail: "deterministic local",
        availableModels: ["deterministic-local"],
      }),
    };
    mockRegistry.register(mockAgyPlugin).register(mockDeterministic);

    // 1. Valid switch succeeds and writes currentModel to .local.json
    const switched = await switchRoleModel({
      repoRoot: REPO_ROOT,
      configPath: cfgPath,
      registry: mockRegistry,
      request: {
        scope: "role_candidate",
        role: "visual_reviewer",
        executorId: "agy-cli",
        model: "claude-sonnet-4-6",
        effort: "max",
      },
    });
    expect(switched.ok).toBe(true);
    expect(switched.currentModel).toBe("claude-sonnet-4-6");
    expect(switched.modelFamily).toBe("claude");
    expect(switched.persistedPath).toContain(".local.json");

    // 2. Subsequent startup defaults to the newly persisted currentModel
    const reloadedSlot = loadPlatformRoleSlotConfig({
      repoRoot: REPO_ROOT,
      role: "visual_reviewer",
      configPath: cfgPath,
      registry: mockRegistry,
    });
    expect(reloadedSlot.effectiveModel).toBe("claude-sonnet-4-6");

    // 3. Invalid model fails probe and NEVER overwrites previous currentModel
    const failed = await switchRoleModel({
      repoRoot: REPO_ROOT,
      configPath: cfgPath,
      registry: mockRegistry,
      request: {
        scope: "role_candidate",
        role: "visual_reviewer",
        executorId: "agy-cli",
        model: "nonexistent-model-999",
      },
    });
    expect(failed.ok).toBe(false);
    expect(failed.currentModel).toBe("claude-sonnet-4-6");
    const afterFailSlot = loadPlatformRoleSlotConfig({
      repoRoot: REPO_ROOT,
      role: "visual_reviewer",
      configPath: cfgPath,
      registry: mockRegistry,
    });
    expect(afterFailSlot.effectiveModel).toBe("claude-sonnet-4-6");

    // 4. Switching visual_reviewer to non-multimodal deterministic-local is refused
    const refusedNonMm = await switchRoleModel({
      repoRoot: REPO_ROOT,
      configPath: cfgPath,
      registry: mockRegistry,
      request: {
        scope: "role_candidate",
        role: "visual_reviewer",
        executorId: "deterministic-local",
        model: "deterministic-local",
      },
    });
    expect(refusedNonMm.ok).toBe(false);
    expect(refusedNonMm.supportsMultimodal).toBe(false);

    // 5. listRoleModelCatalog exposes live models across all 4 roles
    const catalog = await listRoleModelCatalog({
      repoRoot: REPO_ROOT,
      configPath: cfgPath,
      registry: mockRegistry,
    });
    expect(catalog.executors["agy-cli"]?.models.map((m) => m.id)).toEqual([
      "gemini-4-neon-xhigh",
      "claude-sonnet-4-6",
    ]);
    expect(catalog.roles.visualReviewer.effectiveModel).toBe("claude-sonnet-4-6");
  });

  it("prevents primary caller model override from leaking to fallback executor in director & visual review", async () => {
    const tmp = makeTmpDir("af-s1-fallback-");
    const cfgPath = path.join(tmp, "agentforge.resources.json");
    const defaults = buildDefaultPluginRegistry(REPO_ROOT);
    defaults.executors!["agy-cli"]!.currentModel = "gemini-4-neon-xhigh";
    defaults.workers.executors["agy-cli"]!.model = "gemini-4-neon-xhigh";
    defaults.workers.executors["agy-cli"]!.currentModel = "gemini-4-neon-xhigh";
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify(pluginRegistryToUnifiedResources(defaults), null, 2)}\n`,
      "utf8",
    );

    const seenModels: Array<{ id: string; model?: string }> = [];
    const mockReg = new RoleExecutorRegistry();
    mockReg.register({
      kind: "codex_cli",
      supportsMultimodal: true,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      executeDirect: async (req) => {
        seenModels.push({ id: req.executorId, model: req.model });
        return { ok: false, stdout: "", exitCode: 1, error: "simulated primary failure" };
      },
      parseOutput: (raw) => ({ rawStdout: raw.stdout }),
      classifyError: () => null,
    });
    mockReg.register({
      kind: "agy_cli",
      supportsMultimodal: true,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      executeDirect: async (req) => {
        seenModels.push({ id: req.executorId, model: req.model });
        return {
          ok: true,
          stdout: JSON.stringify({ summary: "ok", notes: "fallback ok" }),
          json: { summary: "ok", notes: "fallback ok" },
          exitCode: 0,
        };
      },
      parseOutput: (raw) => ({ rawStdout: raw.stdout }),
      classifyError: () => null,
    });

    const result = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectId: "proj-fallback",
      domain: "video",
      mode: "refine",
      brief: "Refine a tactile short film spec",
      configPath: cfgPath,
      model: "codex-exclusive-model-id",
      executorRegistry: mockReg,
    });
    expect(result.selectedExecutorId).toBe("agy-cli");
    expect(result.effectiveModel).toBe("gemini-4-neon-xhigh");
    expect(seenModels).toEqual([
      { id: "codex-cli", model: "codex-exclusive-model-id" },
      { id: "agy-cli", model: "gemini-4-neon-xhigh" },
    ]);

    // Also confirm dryRun works when workers.enabled === false and returns model metadata
    const revDry = await dispatchPlatformVisualReview({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      configPath: cfgPath,
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "video",
        projectId: "proj-fallback",
        round: 1,
        evidenceImages: [],
      }),
      dryRun: true,
      executorRegistry: mockReg,
    });
    expect(revDry.mode).toBe("dry_run");
    expect(revDry.slotEnabled).toBe(true);
  });
});

describe("Stage 2: 6-dimension prompt clarity gate, Media 3-4 proposals & anti-truncation", () => {
  it("routes thin 2-keyword prompts to ideation, partial prompts to guided_ideation with preserved constraints, and rich natural-language prompts to direct_refine", () => {
    // 1. Vague 2-keyword prompt must NOT bypass Phase 1
    const thinCyber = assessPromptEntryClarity(
      MetaPromptBriefSchema.parse({
        targetDomain: "video",
        userMetaPrompt: "做一个赛博风格的写实宣传片",
      }),
    );
    expect(thinCyber.effectiveEntryMode).toBe("ideation_then_refine");
    expect(thinCyber.recommendedMode).not.toBe("direct_refine");

    // 2. Partial prompt with concrete subject, duration & mandatory copy routes to guided_ideation & preserves constraints
    const partial = assessPromptEntryClarity(
      MetaPromptBriefSchema.parse({
        targetDomain: "video",
        userMetaPrompt: "主角必须是白鹤，60秒竖屏，字幕必须包含「春风化雨」，禁止出现霓虹灯",
      }),
    );
    expect(partial.recommendedMode).toBe("guided_ideation");
    expect(partial.effectiveEntryMode).toBe("ideation_then_refine");
    expect(partial.preservedUserConstraints.some((c) => c.includes("春风化雨"))).toBe(true);
    expect(partial.preservedUserConstraints.some((c) => c.includes("禁止"))).toBe(true);

    // 3. Rich natural-language Chinese prompt routes to direct_refine without truncation
    const rich = buildMetaPromptExpansionContract(
      MetaPromptBriefSchema.parse({
        targetDomain: "video",
        userMetaPrompt:
          "一部45秒国风短片：开场航拍俯瞰烟雨江南青瓦白墙，暖金灯笼与冷青雨雾形成冷暖对比，慢推切入油纸伞水珠微距特写，前静后爆配古琴转鼓点，最后定格留白居中展示「雨润江南」",
      }),
    );
    expect(rich.entryMode).toBe("direct_refine");
    expect(rich.entryAssessment.clarityScore).toBeGreaterThanOrEqual(80);
    expect(rich.proposalCountRange).toEqual([3, 4]);

    // 4. Long prompt > 4000 chars accepted cleanly without truncation error
    const longPrompt = MetaPromptBriefSchema.parse({
      targetDomain: "video",
      userMetaPrompt: `Detailed film script: ${"Scene action and visual beat detail. ".repeat(180)}`,
      userStyleNotes: `Detailed brand guidelines: ${"Tactile lighting & color rules. ".repeat(60)}`,
    });
    expect(longPrompt.userMetaPrompt.length).toBeGreaterThan(5000);
    expect(longPrompt.userStyleNotes!.length).toBeGreaterThan(1500);
  });

  it("enforces 3-4 options for Media proposals, audits Phase-1 richness, and losslessly inherits locked proposals into expand_contract", async () => {
    const baseProposals = [
      makeRichMediaProposal("opt-a", "Ink Mist", "Song ink wash minimalism", [
        "Hook",
        "Reveal",
        "Payoff",
      ]),
      makeRichMediaProposal("opt-b", "Paper Diorama", "Handcrafted layered papercraft", [
        "Macro",
        "Unfold",
        "Finale",
      ]),
      makeRichMediaProposal("opt-c", "Lantern Macro", "Warm lantern shallow macro", [
        "Still",
        "Push",
        "EndCard",
      ]),
      makeRichMediaProposal("opt-d", "Stop-Motion Woodcut", "Tactile woodblock print on twos", [
        "Beat",
        "Build",
        "Hold",
      ]),
    ];

    // 4 options pass Media schema & richness audit
    const validFour = CreativeProposalBundleSchema.parse({
      schemaVersion: 1,
      domain: "video",
      briefSummary: "60s vertical crane short film with verbatim title",
      userIntentAnchor: {
        corePremise: "White crane gliding across misty Jiangnan roofs",
        preservedConstraints: ["主角必须是白鹤", "60秒竖屏", 'Mandatory verbatim copy: "春风化雨"'],
      },
      proposals: baseProposals,
      recommendedProposalId: "opt-a",
      comparisonSummary: "Four distinct craft directions preserving every user constraint.",
      openQuestions: [],
    });
    expect(validFour.proposals).toHaveLength(4);
    const richness = evaluateProposalBundleRichness(validFour);
    expect(richness.passed).toBe(true);
    expect(richness.score).toBe(100);

    // 5 options for Media are rejected (3-4 cap)
    const fiveOptions = CreativeProposalBundleSchema.safeParse({
      ...validFour,
      proposals: [
        ...baseProposals,
        makeRichMediaProposal("opt-e", "Extra Fifth", "Extra fifth style", ["A", "B", "C"]),
      ],
    });
    expect(fiveOptions.success).toBe(false);

    // Lossless Phase-1 -> Phase-2 inheritance over media MCP
    const dataRoot = makeTmpDir("af-s2-mcp-");
    const { server } = createMediaMcpServer({ repoRoot: REPO_ROOT, dataRoot });
    await withMcpClient(server, async (client) => {
      const savedRes = await client.callTool({
        name: "media_ideation",
        arguments: {
          action: "save",
          projectId: "proj-inherit",
          bundle: validFour,
          strictRichness: true,
        },
      });
      const saved = JSON.parse((savedRes.content as Array<{ text: string }>)[0]!.text);
      expect(saved.richnessAudit.passed).toBe(true);

      await client.callTool({
        name: "media_ideation",
        arguments: {
          action: "select",
          bundleId: saved.id,
          selectedProposalId: "opt-a",
          notes: "Keep the rain ripple motif in shot 2",
        },
      });

      const expandedRes = await client.callTool({
        name: "prompt_manage",
        arguments: {
          action: "expand_contract",
          projectId: "proj-inherit",
          brief: {
            targetDomain: "video",
            userMetaPrompt: "白鹤穿行江南烟雨",
          },
        },
      });
      const expanded = JSON.parse((expandedRes.content as Array<{ text: string }>)[0]!.text);
      expect(expanded.entryMode).toBe("direct_refine");
      expect(expanded.userStyleNotes).toContain("Micro-surface");
      expect(expanded.userStyleNotes).toContain("Cinematography");
      expect(expanded.userStyleNotes).toContain("Keep the rain ripple motif in shot 2");
      expect(expanded.preservedUserConstraints).toContain("主角必须是白鹤");
      expect(expanded.lockedProposal.roleModelPlan).toHaveLength(2);
    });
  });

  it("protects immutable user-intent blocks ahead of secondary sections under tight promptCharLimit", () => {
    const bible = ProjectBibleSchema.parse({
      worldMedium: "Handcrafted silk scroll",
      notes: "Secondary background note ".repeat(40),
    });
    const spec = VideoPromptSpecSchema.parse({
      domain: "video",
      title: "Crane Over Jiangnan",
      sceneLock: "IMMUTABLE_CRANE_ANCHOR: white crane flying over misty tiles",
      shots: [
        {
          id: "shot-1",
          durationSec: 4,
          action: "Detailed camera choreography ".repeat(30),
        },
      ],
    });
    const target = TargetCapabilityDescriptorSchema.parse({
      providerId: "tight-model",
      domain: "video",
      acceptedInputs: ["text"],
      promptCharLimit: 240,
      negativeCharLimit: 0,
    });
    const compiled = compilePromptSpec(spec, { bible, target });
    expect(compiled.positivePrompt).toContain("IMMUTABLE_CRANE_ANCHOR");
    expect(compiled.adaptationsApplied).toContain("shed_low_priority_section");
  });
});

describe("Stage 3: 14 Layer-2A drivers, opt-in Option B governance & bug fixes", () => {
  it("registers all 14 adapted Layer-2A ToolDrivers with probe/invoke/verifyArtifact and governs opt-in tools in the v5 registry", () => {
    const expectedIds = [
      "ffmpeg",
      "ffprobe",
      "chromium",
      "blender-3d",
      "sculta-mcp",
      "godot",
      "godot-export-templates",
      "manim",
      "edge-tts",
      "kokoro-local",
      "openai-tts",
      "asr-whisper",
      "imagemagick",
      "sox",
    ];
    for (const id of expectedIds) {
      const driver = defaultToolDriverRegistry.get(id);
      expect(driver, `Missing Layer-2A driver for '${id}'`).toBeDefined();
      expect(typeof driver!.probe).toBe("function");
      if (id !== "godot-export-templates") {
        expect(typeof driver!.invoke, `Driver '${id}' should implement invoke()`).toBe("function");
      }
      expect(
        typeof driver!.verifyArtifact,
        `Driver '${id}' should implement verifyArtifact()`,
      ).toBe("function");
    }

    // The canonical registry disables opt-in drivers by default.
    const tmpBaseDir = makeTmpDir("af-s3-optin-");
    const tmpBaseCfg = path.join(tmpBaseDir, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(tmpBaseCfg), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"),
      tmpBaseCfg,
    );
    loadRootPluginRegistry(tmpBaseDir, {
      hydrateContext: true,
    });
    expect(isToolDisabled("asr-whisper")).toBe(true);
    expect(isToolDisabled("imagemagick")).toBe(true);
    expect(isToolDisabled("sox")).toBe(true);
  });

  it("handles delegate_to_brain gracefully in VideoDiffusionDomainAdapter and supports HTTP comfyui-mcp probes", async () => {
    const tmp = makeTmpDir("af-s3-fixes-");
    const reg = buildDefaultPluginRegistry(REPO_ROOT);
    const comfy = reg.imageProviders.find((p) => p.id === "comfyui-mcp")!;
    comfy.enabled = true;
    comfy.transport = "http";
    comfy.url = "http://127.0.0.1:8188/mcp";
    const probes = probePluginRegistry(REPO_ROOT, reg);
    const comfyProbe = probes.find((p) => p.id === "comfyui-mcp");
    expect(comfyProbe?.detail).not.toContain("HTTP MCP transport is not supported");

    // VideoDiffusionDomainAdapter handles delegate_to_brain cleanly without throwing
    const diffReg = createDefaultVideoGenProviderRegistry();
    const delegateModule: VideoGenProviderModule = {
      id: "brain-video-delegate",
      kind: "external_brain_agent",
      probe: () => ({ available: true, status: "ready", detail: "delegate" }),
      generate: async () => ({
        providerId: "brain-video-delegate",
        status: "delegate_to_brain",
        logs: "Delegate clip creation to external brain.",
      }),
    };
    diffReg.register(delegateModule);
    const customReg = buildDefaultPluginRegistry(REPO_ROOT);
    customReg.videoProviders.push({
      id: "brain-video-delegate",
      name: "Brain Delegate Video",
      kind: "external_brain_agent",
      enabled: true,
      isDefault: true,
      optional: true,
      protocolVersion: "videocreator.video.v1",
      modes: ["i2v"],
      supportsNativeAudio: false,
      supportsDraftToFinal: false,
      supportsElements: false,
      supportsMotionControl: false,
      durationRangeSec: [2, 10],
      promptCharLimit: 8000,
      negativeCharLimit: 0,
      args: [],
      timeoutSec: 120,
      notes: "",
    });
    const adapter = new VideoDiffusionDomainAdapter({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      providerRegistry: diffReg,
      getPluginRegistryConfig: () => customReg,
    });
    const out = await adapter.executeTask({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      project: CreationProjectSchema.parse({
        id: "proj-diff",
        name: "Diff",
        goal: "Test",
        workspaceKinds: ["video"],
        workspaceRefs: [],
        deliverables: [],
        status: "active",
        creationMode: "direct_generate",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      task: PlanTaskRecordSchema.parse({
        id: "t1",
        planId: "p1",
        projectId: "proj-diff",
        planRevision: 1,
        title: "video.generate_diffusion",
        objective: "delegate test",
        workspaceKind: "video",
        capability: "video.generate_diffusion",
        parameters: {
          prompt: "Crane flying over misty river",
          mode: "i2v",
          providerId: "brain-video-delegate",
          durationSec: 4,
        },
        outputSpec: { kind: "video_clip" },
        status: "running",
        attemptCount: 1,
        dependsOn: [],
        requiredChecks: [],
        executorPolicy: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      attempt: {
        attemptId: "att-1",
        projectId: "proj-diff",
        planId: "p1",
        planRevision: 1,
        taskId: "t1",
        attemptNumber: 1,
        ownerId: "test",
        executorId: "video-diffusion",
        status: "running",
        summary: "",
        inputHashes: {},
        outputArtifactIds: [],
        checkIds: [],
        stagingDir: path.join(tmp, "staging"),
        selectionReasons: [],
        startedAt: new Date().toISOString(),
      },
      workDir: tmp,
      inputsDir: path.join(tmp, "inputs"),
      stagingDir: path.join(tmp, "staging"),
      inputArtifacts: {},
      signal: new AbortController().signal,
    });
    expect(out.submission.outputs).toHaveLength(1);
    expect(out.submission.outputs[0]!.kind).toBe("delegation_receipt");
    expect(out.submission.outputs[0]!.metadata.delegated).toBe(true);
    expect(out.submission.outputs[0]!.metadata.status).toBe("delegate_to_brain");
  });

  it("auto-creates agentforge-worker.config.toml for new users, persists lastUsed + Worker allocationSet with effort validation, and surfaces roleExecutionRoster", async () => {
    // 1. Brand-new user with non-existent CODEX_HOME auto-creates agentforge-worker.config.toml
    const freshCodexHome = path.join(makeTmpDir("af-fresh-codex-"), "nested-new-user-codex");
    expect(fs.existsSync(freshCodexHome)).toBe(false);
    const createdProfile = ensureCodexWorkerProfile({ codexHome: freshCodexHome });
    expect(createdProfile.profileName).toBe("agentforge-worker");
    expect(createdProfile.state).toBe("written");
    expect(fs.existsSync(path.join(freshCodexHome, "agentforge-worker.config.toml"))).toBe(true);
    const profileText = fs.readFileSync(createdProfile.profilePath, "utf8");
    expect(profileText).toContain('approval_policy = "never"');
    expect(profileText).toContain("memories = false");
    expect(profileText).toContain("omit_skill_descriptions = true");

    // 2. Role interface lastUsed selection (no priority weights), effort validation, and Worker allocationSet persistence
    const tmp = makeTmpDir("af-lastused-alloc-");
    const cfgPath = path.join(tmp, "agentforge.resources.json");
    const defaults = buildDefaultPluginRegistry(REPO_ROOT);
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify(pluginRegistryToUnifiedResources(defaults), null, 2)}\n`,
      "utf8",
    );

    const mockReg = new RoleExecutorRegistry();
    mockReg
      .register({
        kind: "codex_cli",
        supportsMultimodal: true,
        supportsZeroMcp: true,
        supportsStructuredJson: true,
        parseOutput: (raw) => ({ rawStdout: raw.stdout }),
        classifyError: () => null,
        listModels: () => ({
          kind: "codex_cli",
          available: true,
          defaultModel: "fuhua/gpt-6.2-sol",
          defaultEffort: "max",
          models: [
            {
              id: "fuhua/gpt-6.2-sol",
              modelFamily: "openai",
              supportsMultimodal: true,
              supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
            },
            {
              id: "fuhua/gpt-6.3-astra",
              modelFamily: "openai",
              supportsMultimodal: true,
              supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
            },
          ],
        }),
        validateModel: (_def, modelId) => ({
          ok: modelId === "fuhua/gpt-6.2-sol" || modelId === "fuhua/gpt-6.3-astra",
          normalizedModel: modelId,
          normalizedEffort: "max",
          supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
          modelFamily: "openai",
          supportsMultimodal: true,
          detail: `Probed codex ${modelId}`,
          availableModels: ["fuhua/gpt-6.2-sol", "fuhua/gpt-6.3-astra"],
        }),
      })
      .register({
        kind: "agy_cli",
        supportsMultimodal: true,
        supportsZeroMcp: true,
        supportsStructuredJson: true,
        parseOutput: (raw) => ({ rawStdout: raw.stdout }),
        classifyError: () => null,
        listModels: () => ({
          kind: "agy_cli",
          available: true,
          defaultModel: "gemini-4-neon-xhigh",
          defaultEffort: "xhigh",
          models: [
            {
              id: "gemini-4-neon-xhigh",
              modelFamily: "gemini",
              supportsMultimodal: true,
              embeddedEffort: "xhigh",
              supportedEfforts: ["low", "medium", "high", "xhigh"],
            },
          ],
        }),
        validateModel: (_def, modelId) => ({
          ok: modelId === "gemini-4-neon-xhigh",
          normalizedModel: "gemini-4-neon-xhigh",
          normalizedEffort: "xhigh",
          supportedEfforts: ["low", "medium", "high", "xhigh"],
          modelFamily: "gemini",
          supportsMultimodal: true,
          detail: `Probed agy ${modelId}`,
          availableModels: ["gemini-4-neon-xhigh"],
        }),
      })
      .register({
        kind: "claude_cli",
        supportsMultimodal: true,
        supportsZeroMcp: true,
        supportsStructuredJson: true,
        parseOutput: (raw) => ({ rawStdout: raw.stdout }),
        classifyError: () => null,
        listModels: () => ({
          kind: "claude_cli",
          available: true,
          defaultModel: "apc-cpa/kimi-k3.1-pro[1m]",
          defaultEffort: "max",
          models: [
            {
              id: "apc-cpa/kimi-k3.1-pro[1m]",
              modelFamily: "kimi",
              supportsMultimodal: true,
              supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
            },
          ],
        }),
        validateModel: (_def, modelId) => ({
          ok: modelId === "apc-cpa/kimi-k3.1-pro[1m]",
          normalizedModel: modelId,
          normalizedEffort: "max",
          supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
          modelFamily: "kimi",
          supportsMultimodal: true,
          detail: `Probed claude ${modelId}`,
          availableModels: ["apc-cpa/kimi-k3.1-pro[1m]"],
        }),
      });

    // Reject unsupported effort without overwriting persisted state
    const badEffort = await switchRoleModel({
      repoRoot: REPO_ROOT,
      configPath: cfgPath,
      registry: mockReg,
      request: {
        scope: "role_last_used",
        role: "visual_reviewer",
        executorId: "agy-cli",
        model: "gemini-4-neon-xhigh",
        effort: "ultra",
      },
    });
    expect(badEffort.ok).toBe(false);
    expect(badEffort.probeDetail).toContain("not supported");

    // Persist Director lastUsed = codex-cli (fuhua/gpt-6.3-astra / max)
    const dirSwitch = await switchRoleModel({
      repoRoot: REPO_ROOT,
      configPath: cfgPath,
      registry: mockReg,
      request: {
        scope: "role_last_used",
        role: "director",
        executorId: "codex-cli",
        model: "fuhua/gpt-6.3-astra",
        effort: "max",
      },
    });
    expect(dirSwitch.ok).toBe(true);
    expect(dirSwitch.lastUsedUpdated).toBe(true);

    // Persist heterogeneous 4-slot Worker allocationSet (3 x codex + 1 x claude)
    const allocSwitch = await switchRoleModel({
      repoRoot: REPO_ROOT,
      configPath: cfgPath,
      registry: mockReg,
      request: {
        scope: "worker_allocation_set",
        allocationSet: [
          { slotIndex: 0, adapterId: "codex-cli", model: "fuhua/gpt-6.2-sol", effort: "max" },
          { slotIndex: 1, adapterId: "codex-cli", model: "fuhua/gpt-6.2-sol", effort: "max" },
          { slotIndex: 2, adapterId: "codex-cli", model: "fuhua/gpt-6.2-sol", effort: "max" },
          {
            slotIndex: 3,
            adapterId: "claude-cli",
            model: "apc-cpa/kimi-k3.1-pro[1m]",
            effort: "max",
          },
        ],
      },
    });
    expect(allocSwitch.ok).toBe(true);
    expect(allocSwitch.allocationSet).toHaveLength(4);

    const resolvedAlloc = resolveWorkerAllocationSet({
      repoRoot: REPO_ROOT,
      configPath: cfgPath,
      registry: mockReg,
    });
    expect(resolvedAlloc.concurrency).toBe(4);
    expect(resolvedAlloc.source).toBe("role_last_used");
    expect(resolvedAlloc.allocationSet[0]?.model).toBe("fuhua/gpt-6.2-sol");
    expect(resolvedAlloc.allocationSet[3]?.adapterId).toBe("claude-cli");
    expect(resolvedAlloc.allocationSet[3]?.model).toBe("apc-cpa/kimi-k3.1-pro[1m]");

    const roster = buildRoleExecutionRoster({
      repoRoot: REPO_ROOT,
      configPath: cfgPath,
      registry: mockReg,
    });
    expect(roster.selectionPolicy).toBe("last_used_default_no_weights");
    expect(roster.director.registeredAdapters.map((a) => a.adapterId)).toEqual([
      "codex-cli",
      "agy-cli",
      "claude-cli",
    ]);
    expect(roster.director.lastUsed.adapterId).toBe("codex-cli");
    expect(roster.director.lastUsed.model).toBe("fuhua/gpt-6.3-astra");
    expect(roster.visualReviewer.lastUsed.adapterId).toBe("agy-cli");
    expect(roster.workers.lastUsed.allocationSet).toHaveLength(4);
    expect(roster.workers.allocationSummary).toContain("3 × codex-cli");
    expect(roster.workers.allocationSummary).toContain("1 × claude-cli");
  });
});
