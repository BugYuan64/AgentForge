import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILT_IN_VIDEO_PROVIDER_TEMPLATES,
  createDefaultVideoGenProviderRegistry,
  describeVideoProviderCapabilities,
  VIDEO_DIFFUSION_ADAPTER_ID,
  VIDEO_DIFFUSION_CAPABILITY,
  VideoDiffusionDomainAdapter,
} from "../../adapters/index.js";
import {
  collectMcpCapableResources,
  PluginRegistryConfigSchema,
  ResourceEnableApprovalError,
  StoryboardSchema,
} from "../../domains/media/src/shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../domains/media/src/shared/directorAdvisories.js";
import {
  buildDefaultPromptPacks,
  loadOrCreatePluginRegistry,
  patchPluginRegistry,
  syncActivePromptPacks,
  validatePluginRegistryConfig,
} from "../../domains/media/src/shared/pluginRegistry.js";
import { storyboardToVideoPromptSpec } from "../../domains/media/src/shared/promptBridge.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import { buildRolePrompt } from "../../domains/media/src/video-code/orchestration/executors/apiAdapter.js";
import { prepareIsolatedWorkerBundle } from "../../domains/media/src/video-code/orchestration/injector.js";
import {
  defaultPlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import {
  PlanTaskRecordSchema,
  type StylePackSpec,
  StylePackSpecSchema,
} from "../../platform/contracts/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const examplesRoot = path.join(repoRoot, "examples/style-packs");
const papercraftPack = PluginRegistryConfigSchema.parse({
  promptPacks: [
    {
      id: "style-papercraft-3d",
      name: "Papercraft 3D Pop-Up",
      enabled: true,
      source: "builtin_prompt_pack",
      kind: "style_pack",
      rootPath: "examples/style-packs/style-packs/papercraft-3d.json",
    },
  ],
}).promptPacks[0]!;
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-sub-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Video sub-domain split & videoProviders registry", () => {
  it("projects comfyui-video-mcp from videoProviders into collectMcpCapableResources and keeps ComfyUI image/video switches independent", () => {
    const config = PluginRegistryConfigSchema.parse({
      imageProviders: [
        {
          id: "comfyui-mcp",
          name: "ComfyUI Image",
          kind: "mcp_tool",
          enabled: false,
          transport: "stdio",
          command: "uvx",
          args: ["comfy-mcp"],
        },
      ],
      videoProviders: BUILT_IN_VIDEO_PROVIDER_TEMPLATES,
    });
    const mcps = collectMcpCapableResources(config);
    expect(mcps.some((m) => m.id === "comfyui-mcp" && m.sourcePool === "imageProviders")).toBe(
      true,
    );
    expect(
      mcps.some((m) => m.id === "comfyui-video-mcp" && m.sourcePool === "videoProviders"),
    ).toBe(true);
    expect(mcps.every((m) => m.enabled === false)).toBe(true);

    const klingCli = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-cli")!;
    const caps = describeVideoProviderCapabilities(klingCli);
    expect(caps.acceptedInputs).not.toContain("negative_text");
    expect(caps.promptCharLimit).toBe(16000);
    expect(caps.durationRangeSec).toEqual([3, 45]);
    expect(caps.supportsNativeAudio).toBe(true);
  });

  it("executes video.generate_diffusion via VideoDiffusionDomainAdapter and enforces disabled providers", async () => {
    const dataRoot = makeTempDir();
    const stagingDir = makeTempDir();
    const workDir = makeTempDir();
    const inputsDir = makeTempDir();

    const disabledAdapter = new VideoDiffusionDomainAdapter({
      repoRoot,
      dataRoot,
      getPluginRegistryConfig: () =>
        PluginRegistryConfigSchema.parse({ videoProviders: BUILT_IN_VIDEO_PROVIDER_TEMPLATES }),
    });
    expect(disabledAdapter.id).toBe(VIDEO_DIFFUSION_ADAPTER_ID);
    expect(disabledAdapter.capabilities()[0]?.capability).toBe(VIDEO_DIFFUSION_CAPABILITY);

    const baseContext = {
      repoRoot,
      dataRoot,
      project: {
        schemaVersion: 1 as const,
        id: "cp-1",
        name: "Test",
        goal: "Test diffusion video adapter",
        workspaceKinds: ["video" as const],
        workspaceRefs: [],
        deliverables: [],
        planRefs: [],
        revision: 1,
        status: "active" as const,
        metadata: {},
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      task: PlanTaskRecordSchema.parse({
        id: "t-1",
        planId: "p-1",
        projectId: "cp-1",
        planRevision: 1,
        title: "Generate clip",
        objective: "Generate a diffusion video clip",
        capability: VIDEO_DIFFUSION_CAPABILITY,
        workspaceKind: "video",
        parameters: { prompt: "Mist over porcelain", mode: "i2v", providerId: "kling-cli" },
        outputSpec: { kind: "video_clip", minCount: 1 },
        status: "running",
        attemptCount: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      attempt: {
        attemptId: "a-1",
        projectId: "cp-1",
        planId: "p-1",
        planRevision: 1,
        runId: "r-1",
        taskId: "t-1",
        attemptNumber: 1,
        ownerId: "test-owner",
        executorId: "video-diffusion",
        status: "running" as const,
        summary: "",
        inputArtifactHashes: {},
        inputHashes: {},
        outputArtifactIds: [],
        checkIds: [],
        stagingDir,
        selectionReasons: [],
        startedAt: "2026-01-01T00:00:00.000Z",
      },
      workDir,
      inputsDir,
      stagingDir,
      inputArtifacts: {},
      signal: new AbortController().signal,
    };

    await expect(disabledAdapter.executeTask(baseContext)).rejects.toThrow(ResourceDisabledError);

    const mockRegistry = createDefaultVideoGenProviderRegistry();
    mockRegistry.register({
      id: "kling-cli",
      kind: "cli_agent",
      probe: () => ({ available: true, status: "ready", detail: "mock" }),
      generate: async (provider, input) => {
        fs.writeFileSync(input.outputPath, Buffer.from("fake-mp4-bytes"));
        return {
          status: "succeeded",
          providerId: provider.id,
          jobId: "gen-42",
          outputPath: input.outputPath,
          canUpscaleFinal: true,
          workRef: "work-ref-42",
        };
      },
    });
    const enabledAdapter = new VideoDiffusionDomainAdapter({
      repoRoot,
      dataRoot,
      providerRegistry: mockRegistry,
      getPluginRegistryConfig: () =>
        PluginRegistryConfigSchema.parse({
          videoProviders: BUILT_IN_VIDEO_PROVIDER_TEMPLATES.map((p) =>
            p.id === "kling-cli" ? { ...p, enabled: true } : p,
          ),
        }),
    });

    const result = await enabledAdapter.executeTask(baseContext);
    expect(result.submission.outputs).toHaveLength(1);
    expect(result.submission.outputs[0]?.stagedRelativePath).toBe("diffusion-clip.mp4");
    expect(result.submission.outputs[0]?.metadata.canUpscaleFinal).toBe(true);
    expect(result.submission.selfChecks[0]?.passed).toBe(true);
  });

  it("reports honest boundary for unbridged mcp_tool video providers", async () => {
    const reg = createDefaultVideoGenProviderRegistry();
    const comfy = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "comfyui-video-mcp")!,
      enabled: true,
    };
    await expect(
      reg.resolveForProvider(comfy).generate(comfy, {
        prompt: "waves",
        mode: "i2v",
        outputPath: path.join(makeTempDir(), "out.mp4"),
      }),
    ).rejects.toThrow(/run_workflow/);
  });
});

describe("promptPacks pool, StylePackSpec & optional style examples", () => {
  it("validates the three example packs and their companion skills", () => {
    const catalogPath = path.join(examplesRoot, "style-packs/catalog.json");
    const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as {
      packs: Array<{ id: string; file: string; skillId: string }>;
    };
    expect(catalog.packs.map((p) => p.id)).toEqual([
      "papercraft-3d",
      "guofeng-craft-macro",
      "craft-stopmotion-hybrid",
    ]);
    for (const entry of catalog.packs) {
      const raw = JSON.parse(
        fs.readFileSync(path.join(examplesRoot, "style-packs", entry.file), "utf8"),
      );
      const parsed = StylePackSpecSchema.parse(raw);
      expect(parsed.id).toBe(entry.id);
      expect(parsed.skillId).toBe(entry.skillId);
      const skillPath = path.join(examplesRoot, "skills", entry.skillId, "SKILL.md");
      expect(fs.existsSync(skillPath), skillPath).toBe(true);
    }
  });

  it("discovers the media diffusion pipeline and keeps example styles out of the defaults", () => {
    const baseFile = path.join(makeTempDir(), "agentforge.plugins.json");
    fs.copyFileSync(path.join(repoRoot, "agentforge.plugins.json"), baseFile);
    const defaults = JSON.parse(fs.readFileSync(baseFile, "utf8"));
    expect(defaults.promptPacks).toEqual([]);
    expect(buildDefaultPromptPacks()).toEqual([]);
    expect(defaults.skills).not.toContainEqual(
      expect.objectContaining({ id: "diffusion-video-pipeline" }),
    );

    const { config } = loadOrCreatePluginRegistry(repoRoot, baseFile, { skipProbes: true });
    expect(config.promptPacks).toHaveLength(0);
    expect(config.skills.filter((s) => s.id === "diffusion-video-pipeline")).toMatchObject([
      { path: "domains/media/skills/diffusion-video-pipeline/SKILL.md" },
    ]);
    const ids = config.skills.map((skill) => skill.id);
    expect(ids).not.toContain("style-papercraft-3d");
    expect(ids).not.toContain("style-guofeng-craft-macro");
    expect(ids).not.toContain("style-craft-stopmotion-hybrid");
  });

  it("enforces promptPacks path containment and approval for changes to enabled packs", () => {
    expect(() =>
      validatePluginRegistryConfig({
        promptPacks: [
          {
            id: "evil-pack",
            name: "Evil",
            enabled: true,
            source: "builtin_prompt_pack",
            rootPath: "../outside.json",
          },
        ],
      }),
    ).toThrow(/External or absolute path/);

    const tmpRepo = makeTempDir();
    const baseFile = path.join(tmpRepo, "agentforge.plugins.json");
    const auditRoot = makeTempDir();
    fs.writeFileSync(
      baseFile,
      JSON.stringify(PluginRegistryConfigSchema.parse({ promptPacks: [papercraftPack] })),
    );
    expect(() =>
      patchPluginRegistry(tmpRepo, baseFile, {
        promptPacks: [{ ...papercraftPack, enabled: false }],
        mergeMode: "merge",
        auditRoot,
      }),
    ).toThrow(ResourceEnableApprovalError);
  });
});

describe("promptBridge, directorAdvisories & worker injector upgrades", () => {
  it("preserves distinct camera moves, anchor roles, stylePack directives, and new director advisories", () => {
    const papercraft = StylePackSpecSchema.parse(
      JSON.parse(fs.readFileSync(path.join(repoRoot, papercraftPack.rootPath), "utf8")),
    ) as StylePackSpec;
    const sb = StoryboardSchema.parse({
      title: "Paper Town",
      category: "narrative_story",
      stylePackId: "style-papercraft-3d",
      fps: 24,
      width: 1920,
      height: 1080,
      subtitleStyle: { mode: "cinema_clean", baseColor: "#FFFFFF" },
      shots: [
        {
          id: "s1",
          kind: "custom",
          customFile: "shots/s1.tsx",
          title: "Harbor wide",
          durationInFrames: 48,
          sceneGroup: "harbor",
          place: "harbor_pier",
          view: "front_eye",
          shotScale: "wide",
          beatIntent: "hook",
          transition: "fade",
          continuityProps: ["red lantern"],
          visualMetaphor: "Paper waves curl open",
          layerPlan: { foreground: "blurred dock", midground: "boat", background: "town" },
          impactProfile: { energy: 3, cameraPreset: "slow_push" },
          narrationText: "一二三四五六七八九十十一十二十三",
        },
        {
          id: "s2",
          kind: "custom",
          customFile: "shots/s2.tsx",
          title: "Harbor medium zoom cut",
          durationInFrames: 48,
          sceneGroup: "harbor",
          place: "harbor_pier",
          view: "front_eye",
          shotScale: "medium",
          transition: "fade",
          continuityProps: [],
          impactProfile: { energy: 2, cameraPreset: "still_breathe" },
        },
        {
          id: "s3",
          kind: "custom",
          customFile: "shots/s3.tsx",
          title: "Harbor pull",
          durationInFrames: 48,
          sceneGroup: "harbor",
          place: "harbor_pier",
          view: "side",
          shotScale: "medium",
          transition: "fade",
          subtitle: "这是一段超过十四个字的中文字幕测试文案",
          impactProfile: { energy: 2, cameraPreset: "dramatic_pull" },
        },
      ],
    });

    const { bible, spec } = storyboardToVideoPromptSpec(sb, {
      stylePack: papercraft,
      references: [
        { id: "r1", scope: "project", role: "motion_anchor", notes: "slow hinge" },
        { id: "r2", scope: "shot", shotId: "s1", role: "backdrop_candidate", notes: "grid" },
      ],
    });
    expect(bible.worldMedium).toContain(papercraft.visualRules.medium);
    expect(bible.worldMedium).toContain("finish:");
    expect(spec.shots[0]?.cameraMove).toBe("slow_push");
    expect(spec.shots[1]?.cameraMove).toBe("still_breathe");
    expect(spec.shots[2]?.cameraMove).toBe("dramatic_pull");
    expect(spec.shots[0]?.action).toContain("Metaphor: Paper waves curl open");
    expect(spec.shots[0]?.action).toContain("FG:blurred dock");
    expect(spec.references[0]?.role).toBe("pacing_video");
    expect(spec.shots[0]?.references[0]?.role).toBe("layout_skeleton");

    const codes = new Set(analyzeStoryboardDirection(sb).map((a) => a.code));
    expect(codes.has("zoom_cut_same_place_view")).toBe(true);
    expect(codes.has("continuity_prop_drift")).toBe(true);
    expect(codes.has("repeated_transition_in_narrative")).toBe(true);
    expect(codes.has("narration_rate_exceeds_budget")).toBe(true);
    expect(codes.has("long_cinema_subtitle")).toBe(true);
  });

  it("stages neighborShots and active style-pack.json into isolated worker bundles and injects them into buildRolePrompt", () => {
    const dataRoot = makeTempDir();
    const ws = new VideoWorkspace(dataRoot);
    const created = ws.createProject({
      id: "inj-proj",
      name: "Injector Test",
      templateId: "tpl-product-promo",
    });
    const shots = [
      {
        ...created.storyboard.shots[0]!,
        id: "shot-a",
        place: "desk",
        view: "front",
        continuityProps: ["cup"],
      },
      {
        ...created.storyboard.shots[0]!,
        id: "shot-b",
        place: "desk",
        view: "side",
        continuityProps: ["cup"],
      },
      { ...created.storyboard.shots[0]!, id: "shot-c", place: "window", view: "top" },
    ];
    const project = ws.updateStoryboard("inj-proj", {
      ...created.storyboard,
      stylePackId: "style-papercraft-3d",
      shots,
    });
    syncActivePromptPacks([papercraftPack], repoRoot);

    const bundle = prepareIsolatedWorkerBundle({
      dataRoot,
      repoRoot,
      role: "shot_coder",
      projectId: "inj-proj",
      shotId: "shot-b",
      runId: "run-1",
      taskBrief: "Animate shot B",
      project,
      skills: [],
      companionMcps: [],
      includeVideoCreatorMcp: false,
    });
    expect(bundle.stylePackPath).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(bundle.stylePackPath!, "utf8"))).toMatchObject({
      id: "papercraft-3d",
    });
    const snapshot = JSON.parse(fs.readFileSync(bundle.snapshotPath!, "utf8"));
    expect(snapshot.neighborShots.prev.id).toBe("shot-a");
    expect(snapshot.neighborShots.next.id).toBe("shot-c");
    expect(snapshot.stylePackId).toBe("style-papercraft-3d");

    const prompt = buildRolePrompt(
      {
        role: "shot_coder",
        projectId: "inj-proj",
        shotId: "shot-b",
        round: 1,
        brief: "Animate shot B",
        project,
        bundle,
        timeoutSec: 60,
      },
      true,
      false,
    );
    expect(prompt).toContain("context/references.manifest.json");
    expect(prompt).toContain("context/style-pack.json");
    expect(prompt).toContain("Neighbor continuity:");
    expect(prompt).toContain("shot-a");
    expect(prompt).toContain("shot-c");
  });
});
