import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import { registerGameDomainExtensions } from "../../domains/game/src/extensions.js";
import "../../domains/game/src/roleProfiles.js";
import { buildGameReport } from "../../domains/game/src/shared/gameReport.js";
import { dispatchImageTemplateWorkerBatch } from "../../domains/image/src/imageWorkers.js";
import { ImageWorkspace } from "../../domains/image/src/imageWorkspace.js";
import "../../domains/image/src/roleProfiles.js";
import "../../domains/modeling/src/roleProfiles.js";
import { dispatchScultaWorkerBatch } from "../../domains/modeling/src/scultaWorker.js";
import { buildModelingReport } from "../../domains/modeling/src/shared/report.js";
import { registerMediaTools } from "../../domains/video/src/mcp/schemas.js";
import "../../domains/video/src/roleProfiles.js";
import { StoryboardSchema } from "../../domains/video/src/shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../domains/video/src/shared/directorAdvisories.js";
import { storyboardToVideoPromptSpec } from "../../domains/video/src/shared/promptBridge.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  evaluateCodeAnimationVitality,
  evaluateProceduralCraftDensity,
} from "../../domains/video/src/video-code/qc.js";
import {
  computeSegmentCachePayload,
  planPreviewSheetTargets,
} from "../../domains/video/src/video-code/renderer.js";
import { ReportBuilder } from "../../domains/video/src/video-code/report.js";
import { dispatchVideoWorkerBatch } from "../../domains/video/src/videoWorkers.js";
import {
  PlatformVisualEvidenceBundleSchema,
  PlatformVisualReviewReportSchema,
} from "../../platform/contracts/expertSlots.js";
import type { RoleExecutorPlugin } from "../../platform/executors/plugin.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import {
  defaultDirectorProfileRegistry,
  defaultVisualReviewerRolePort,
  defaultVisualReviewProfileRegistry,
  defaultWorkerRoleSlotRegistry,
} from "../../platform/roles/index.js";
import { resolveRoleTaskSkills } from "../../platform/skills/resolver.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeTinyPng(targetPath: string): string {
  const bytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6360000000020001e221bc330000000049454e44ae426082",
    "hex",
  );
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, bytes);
  return targetPath;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Four-Domain Role Instance Switching, Unified Scorecards & Video Story/Craft Closure", () => {
  it("routes all domain-scoped instance skills accurately across video, image, modeling, and game", () => {
    const tmp = makeTmpDir("af-4dom-skills-");

    const checkInstance = (
      domain: string,
      role: Parameters<typeof resolveRoleTaskSkills>[0]["role"],
      roots: string[],
      expectedIncluded: string[],
      expectedExcluded: string[] = [],
    ) => {
      const resolved = resolveRoleTaskSkills({
        repoRoot: REPO_ROOT,
        targetDir: path.join(tmp, `${domain}-${String(role).replace(/:/g, "_")}`),
        domain,
        role,
        skillSearchRoots: roots,
        autoDiscoverByMetadata: true,
      });
      for (const id of expectedIncluded) {
        expect(resolved.resolvedSkillIds, `${domain}/${role} should include ${id}`).toContain(id);
      }
      for (const id of expectedExcluded) {
        expect(
          resolved.resolvedSkillIds,
          `${domain}/${role} should NOT include ${id}`,
        ).not.toContain(id);
      }
    };

    const videoRoots = [
      "domains/video/skills/domain",
      "domains/video/skills/styles",
      "host/skills",
    ];
    checkInstance(
      "video",
      "director:video_story_ideator",
      videoRoots,
      ["role-director-core", "video-director-workflow", "video-story-architecture"],
      ["procedural-world-craft"],
    );
    checkInstance(
      "video",
      "worker:video_world_architect",
      videoRoots,
      ["role-worker-core", "procedural-world-craft", "custom-shot-authoring"],
      ["video-story-architecture"],
    );
    checkInstance(
      "video",
      "visual_reviewer:video_story_critic",
      videoRoots,
      ["role-visual-reviewer-core", "video-visual-review-rubric", "video-story-architecture"],
      ["procedural-world-craft"],
    );

    const imageRoots = [
      "domains/image/skills/domain",
      "domains/image/skills/styles",
      "host/skills",
    ];
    checkInstance("image", "worker:image_template_coder", imageRoots, [
      "role-worker-core",
      "image-precision-render",
    ]);

    const modelingRoots = [
      "domains/modeling/skills/domain",
      "domains/modeling/skills/styles",
      "host/skills",
    ];
    checkInstance("modeling", "worker:modeling_sculta_coder", modelingRoots, [
      "role-worker-core",
      "3d-sculta-showcase",
    ]);

    const gameRoots = ["domains/game/skills/domain", "domains/game/skills/styles", "host/skills"];
    checkInstance(
      "game",
      "worker:game_script_coder",
      gameRoots,
      ["role-worker-core", "game-gdscript-logic"],
      ["game-scene-shader"],
    );
    checkInstance(
      "game",
      "worker:game_scene_coder",
      gameRoots,
      ["role-worker-core", "game-scene-shader"],
      ["game-gdscript-logic"],
    );
  });

  it("enforces structured scorecards (<6 downgrade + malformed self-repair) across all 4 domains", async () => {
    const tmp = makeTmpDir("af-4dom-scorecards-");
    const imgPath = makeTinyPng(path.join(tmp, "evidence.png"));

    expect(
      defaultDirectorProfileRegistry.get("video")?.resolveRoleInstance?.({
        domain: "video",
        mode: "ideation",
      }),
    ).toBe("video_story_ideator");
    expect(
      defaultVisualReviewProfileRegistry
        .get("image")
        ?.resolveRoleInstance?.(
          PlatformVisualEvidenceBundleSchema.parse({ domain: "image", projectId: "p1" }),
        ),
    ).toBe("image_critic");
    expect(
      defaultVisualReviewProfileRegistry
        .get("game")
        ?.resolveRoleInstance?.(
          PlatformVisualEvidenceBundleSchema.parse({ domain: "game", projectId: "p2" }),
        ),
    ).toBe("game_playability_critic");

    // 1. Video 7-axis aestheticScorecard: narrativeArc < 6 downgrades approve -> revise
    const videoRev = await defaultVisualReviewerRolePort.review({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "video",
        projectId: "vid-7axis",
        evidenceImages: [{ path: imgPath, kind: "contact_sheet" }],
        qcPassed: true,
      }),
      executorOverride: {
        id: "mock-vlm",
        kind: "claude_cli",
        supportsMultimodal: true,
        async execute() {
          return {
            ok: true,
            output: {
              verdict: "approve",
              summary: "Pretty shaders, weak story.",
              aestheticScorecard: {
                openingHook: 8,
                compositionDepth: 8,
                identityCohesion: 8,
                motionBeatEnergy: 8,
                typographyIntegration: 8,
                lightingFinish: 8,
                narrativeArc: 4.5,
              },
              issues: [],
            },
          };
        },
      },
    });
    expect(videoRev.roleInstance).toBe("video_story_critic");
    expect(videoRev.report?.verdict).toBe("revise");
    expect(videoRev.report?.issues.some((i) => i.message.includes("narrativeArc"))).toBe(true);

    // 2. Image 5-axis imageScorecard: low typographyAccuracy downgrades approve -> revise
    const imageRev = await defaultVisualReviewerRolePort.review({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "image",
        projectId: "img-5axis",
        evidenceImages: [{ path: imgPath, kind: "still" }],
        qcPassed: true,
      }),
      executorOverride: {
        id: "mock-vlm",
        kind: "claude_cli",
        supportsMultimodal: true,
        async execute() {
          return {
            ok: true,
            output: {
              verdict: "approve",
              summary: "Good composition, clipped headline.",
              imageScorecard: {
                framingAspect: 8,
                typographyAccuracy: 4,
                materialLighting: 8,
                seriesContinuity: 8,
                cutoutCleanliness: 9,
              },
              issues: [],
            },
          };
        },
      },
    });
    expect(imageRev.report?.verdict).toBe("revise");
    expect(imageRev.report?.issues.some((i) => i.message.includes("typographyAccuracy"))).toBe(
      true,
    );

    // 3. Game 5-axis gameScorecard: low hitboxAlignment downgrades approve -> revise
    const gameRev = await defaultVisualReviewerRolePort.review({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "game",
        projectId: "game-5axis",
        evidenceImages: [{ path: imgPath, kind: "game_capture" }],
        graphicalSessionAvailable: true,
        qcPassed: true,
      }),
      executorOverride: {
        id: "mock-vlm",
        kind: "claude_cli",
        supportsMultimodal: true,
        async execute() {
          return {
            ok: true,
            output: {
              verdict: "approve",
              summary: "Readable HUD, misaligned spike collider.",
              gameScorecard: {
                figureGroundReadability: 8,
                hudSafeZones: 9,
                hitboxAlignment: 5,
                stateClarity: 8,
                visualCohesion: 8,
              },
              issues: [],
            },
          };
        },
      },
    });
    expect(gameRev.report?.verdict).toBe("revise");
    expect(gameRev.report?.issues.some((i) => i.message.includes("hitboxAlignment"))).toBe(true);
  });

  it("drives Video videoWorkers.ts thin adapter with 0% 2.5D rejection, self-repair retry, and shared world application", async () => {
    const tmp = makeTmpDir("af-vid-workers-");
    const ws = new VideoWorkspace(path.join(tmp, "data"), { repoRoot: REPO_ROOT });
    const projDir = path.join(tmp, "proj");
    const created = ws.createProject({
      id: "story-mv-workers",
      name: "Story MV Workers",
      category: "music_video",
      projectDir: projDir,
      blankCustom: true,
    });
    ws.updateStoryboard(
      created.id,
      StoryboardSchema.parse({
        ...created.storyboard,
        productionTrack: "code_motion",
        storyBlueprint: {
          premise: "A paper lantern boat drifts across a midnight canal toward dawn.",
          centralConflictOrQuestion: "Will the tiny flame survive the sudden bridge storm?",
          protagonistOrCarrier: "Origami paper lantern boat",
          emotionalArc: ["quiet dusk", "storm tension", "dawn breakthrough"],
          turningPoint: "Lantern flame flares gold and clears the mist at the arch bridge.",
          bookendCallback: "Calm golden canal mirrors the opening frame with dawn light.",
        },
        worldEngineSpec: {
          sharedModuleName: "lanternWorld",
          renderMedium: "canvas2d_theater",
          depthLayers: [
            "starry sky",
            "arch bridge",
            "canal water",
            "paper boat",
            "foreground mist",
          ],
          reusableEntities: ["origamiBoat", "lanternGlow", "canalRipples"],
          lightingMode: "warm amber practical glow against deep indigo haze",
        },
        shots: [
          {
            id: "s01",
            title: "Lantern Launch",
            kind: "custom",
            customFile: "shots/s01.tsx",
            durationInFrames: 90,
            transition: "cut",
            visualDriver: "code_motion",
            narrativeSpec: {
              narrativeFunction: "cold_open_hook",
              storyDelta: "The origami lantern boat is placed onto dark rippling water.",
              entryVisualState: "Still indigo canal reflecting one amber spark",
              exitVisualState: "Boat drifts toward distant stone bridge arch",
            },
          },
        ],
      }),
    );

    const cfgPath = path.join(tmp, "resources/registry/agentforge.resources.json");
    const cfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"), "utf8"),
    );
    cfg.roles.workers.enabled = true;
    cfg.executors["mock-vid"] = { kind: "mock_vid_worker", enabled: true, currentModel: "mock-v1" };
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

    let shotAttempts = 0;
    const mockPlugin: RoleExecutorPlugin = {
      kind: "mock_vid_worker",
      supportsMultimodal: true,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      async executeDirect(req) {
        const outDir = path.join(req.workDir, "output");
        fs.mkdirSync(outDir, { recursive: true });
        if (req.prompt.includes("video_world_architect")) {
          fs.writeFileSync(
            path.join(outDir, "lanternWorld.tsx"),
            `export const WORLD_PALETTE = { sky: "#0b1224", amber: "#f4b95a" };\n`,
            "utf8",
          );
        } else {
          shotAttempts += 1;
          if (shotAttempts === 1) {
            // Attempt 1 intentionally emits forbidden 2.5D <Img> slideshow -> MUST be rejected & repaired!
            fs.writeFileSync(
              path.join(outDir, "shot.tsx"),
              `import React from "react";\nimport { Img } from "remotion";\nexport const CustomShot: React.FC = () => <Img src="plate.png" />;\n`,
              "utf8",
            );
          } else {
            // Attempt 2 emits clean pure procedural shot importing ./_shared/lanternWorld
            fs.writeFileSync(
              path.join(outDir, "shot.tsx"),
              [
                'import React from "react";',
                'import { AbsoluteFill } from "remotion";',
                'import { LayeredDepthCanvas, type CustomShotProps } from "videocreator/primitives";',
                'import { WORLD_PALETTE } from "./_shared/lanternWorld";',
                "export const CustomShot: React.FC<CustomShotProps> = () => (",
                "  <AbsoluteFill>",
                "    <LayeredDepthCanvas layers={[{ id: 'bg', depth: 0.2, draw: (ctx, env) => { ctx.fillStyle = WORLD_PALETTE.sky; ctx.fillRect(0, 0, env.width, env.height); } }]} />",
                "  </AbsoluteFill>",
                ");",
              ].join("\n"),
              "utf8",
            );
          }
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          parsed: { text: "ok", rawStdout: "ok" },
        };
      },
      parseOutput(raw) {
        return { text: raw.stdout, rawStdout: raw.stdout };
      },
      classifyError() {
        return null;
      },
      async listModels() {
        return { kind: "mock_vid_worker", available: true, models: [] };
      },
      async validateModel(_def, model) {
        return {
          ok: true,
          normalizedModel: model,
          supportsMultimodal: true,
          detail: "ok",
          availableModels: [model],
        };
      },
    };
    const registry = new RoleExecutorRegistry();
    registry.register(mockPlugin);

    // Stage 1: video_world_architect writes shots/_shared/lanternWorld.tsx
    const worldRes = await dispatchVideoWorkerBatch({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      workspace: ws,
      projectId: created.id,
      roleInstance: "video_world_architect",
      configPath: cfgPath,
      allocationOverride: [{ slotIndex: 0, adapterId: "mock-vid", model: "mock-v1" }],
      registry,
      skipTypecheck: true,
      tasks: [
        { id: "world", moduleName: "lanternWorld", objective: "Build shared lantern canal world" },
      ],
    });
    expect(worldRes.ok).toBe(true);
    expect(worldRes.results[0]?.applied).toBe(true);
    expect(worldRes.results[0]?.relativePath).toMatch(/^shots\/_shared\/lanternWorld\.tsx?$/);
    expect(fs.existsSync(path.join(projDir, worldRes.results[0]!.relativePath!))).toBe(true);

    // Stage 2: video_shot_coder rejects 2.5D attempt 1 and self-repairs on attempt 2
    const shotRes = await dispatchVideoWorkerBatch({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      workspace: ws,
      projectId: created.id,
      roleInstance: "video_shot_coder",
      configPath: cfgPath,
      allocationOverride: [{ slotIndex: 0, adapterId: "mock-vid", model: "mock-v1" }],
      registry,
      skipTypecheck: true,
      tasks: [{ id: "s01", shotId: "s01", objective: "Author Shot 01 lantern launch" }],
    });
    expect(shotRes.ok).toBe(true);
    expect(shotRes.results[0]?.attempts).toBe(2);
    expect(shotRes.results[0]?.applied).toBe(true);
    expect(fs.existsSync(path.join(projDir, "shots", "s01.tsx"))).toBe(true);

    // Verify QC vitality & procedural craft density pass cleanly on the authored shot
    const loaded = ws.loadProject(created.id);
    expect(evaluateCodeAnimationVitality(projDir, loaded.storyboard)?.passed).toBe(true);
    expect(evaluateProceduralCraftDensity(projDir, loaded.storyboard)?.passed).toBe(true);
  });

  it("verifies all 3 Video engine bug fixes: segment cache invalidation, seam overlap midpoint, and outgoingTransition direction", () => {
    const sbBase = StoryboardSchema.parse({
      title: "Engine Fixes Regression",
      category: "music_video",
      productionTrack: "code_motion",
      fps: 30,
      lookPreset: "film_warm",
      lookIntensity: 0.5,
      beatBpm: 120,
      themeOverrides: { accent: "#ffaa00" },
      shots: [
        {
          id: "s01",
          title: "Opening",
          kind: "custom",
          customFile: "shots/s01.tsx",
          durationInFrames: 90,
          transition: "cut",
          visualDriver: "code_motion",
        },
        {
          id: "s02",
          title: "Reveal",
          kind: "custom",
          customFile: "shots/s02.tsx",
          durationInFrames: 90,
          transition: "fade",
          transitionDurationInFrames: 20,
          visualDriver: "code_motion",
        },
      ],
    });

    // Bug #2: segment cache key changes when themeOverrides, lookPreset, or beatBpm changes
    const seg = {
      index: 0,
      kind: "shot_core" as const,
      startFrame: 0,
      endFrame: 69,
      frameCount: 70,
      shotIds: ["s01"],
    };
    const p1 = JSON.stringify(computeSegmentCachePayload(sbBase, seg, 1));
    const p2 = JSON.stringify(
      computeSegmentCachePayload({ ...sbBase, themeOverrides: { accent: "#00ccff" } }, seg, 1),
    );
    const p3 = JSON.stringify(
      computeSegmentCachePayload({ ...sbBase, lookPreset: "cinema_noir" }, seg, 1),
    );
    const p4 = JSON.stringify(computeSegmentCachePayload({ ...sbBase, beatBpm: 140 }, seg, 1));
    expect(p1).not.toBe(p2);
    expect(p1).not.toBe(p3);
    expect(p1).not.toBe(p4);

    // Bug #3a: outgoingTransition on s01 reflects s02's incoming transition ("fade"), and final shot s02 omits outgoingTransition
    const { spec } = storyboardToVideoPromptSpec(sbBase);
    expect(spec.shots[0]?.handoff?.outgoingTransition).toBe("fade");
    expect(spec.shots[1]?.handoff?.outgoingTransition).toBeUndefined();

    // Bug #3b: seam preview targets include transition overlap midpoint frame between s01 and s02
    const seamTargets = planPreviewSheetTargets(sbBase, { sampleMode: "seam" });
    expect(seamTargets.length).toBe(3); // prev.end, overlap midpoint, curr.open
    expect(seamTargets[1]?.globalFrame).toBe(80); // s02 starts at 70 (90 - 20 overlap), midpoint = 70 + 10 = 80

    // Story architecture advisories fire when storyBlueprint / worldEngineSpec are omitted on multi-shot code MV
    const sbNoStory = StoryboardSchema.parse({
      ...sbBase,
      shots: [
        sbBase.shots[0]!,
        sbBase.shots[1]!,
        {
          id: "s03",
          title: "Climax",
          kind: "custom",
          customFile: "shots/s03.tsx",
          durationInFrames: 90,
          transition: "cut",
          visualDriver: "code_motion",
        },
      ],
    });
    const advisories = analyzeStoryboardDirection(sbNoStory);
    expect(advisories.some((a) => a.code === "missing_story_blueprint")).toBe(true);
    expect(advisories.some((a) => a.code === "missing_world_engine_spec")).toBe(true);
  });

  it("closes Video 7-axis report aggregation, affectedTargetIds, and worker_and_handoff MCP schema fields", () => {
    const tmp = makeTmpDir("af-vid-report-closure-");
    const ws = new VideoWorkspace(path.join(tmp, "data"), { repoRoot: REPO_ROOT });
    const projDir = path.join(tmp, "proj");
    const created = ws.createProject({
      id: "vid-report-7axis",
      name: "Video 7-Axis Report",
      category: "music_video",
      projectDir: projDir,
      blankCustom: true,
    });
    const liveHash = ws.computeLiveContentHash(created.id);
    ws.saveVisualReview(created.id, {
      reviewId: "rev_7axis_01",
      projectId: created.id,
      reviewScope: "final",
      contentHash: liveHash,
      round: 1,
      reviewerExecutor: "claude_cli",
      verdict: "revise",
      summary: "Visual craft high, narrative arc needs stronger payoff.",
      aestheticScorecard: {
        openingHook: 8,
        compositionDepth: 8,
        identityCohesion: 8,
        motionBeatEnergy: 8,
        typographyIntegration: 8,
        lightingFinish: 8,
        narrativeArc: 5,
      },
      issues: [],
      affectedShotIds: [],
      createdAt: new Date().toISOString(),
    });

    const report = new ReportBuilder(ws).buildReport(created.id);
    expect(report.aestheticScorecard?.narrativeArc).toBe(5);
    expect(report.aestheticScorecard?.minAxisScore).toBe(5);
    expect(report.aestheticScorecard?.passedFloor).toBe(false);
    expect(report.aestheticScorecard?.meanScore).toBe(7.57);
    const md = fs.readFileSync(path.join(projDir, report.reportMarkdownRelativePath), "utf8");
    expect(md).toContain("Narrative arc");
    expect(md).toContain("5/10");

    // Verify mediaReviewProfile appends projectId to affectedTargetIds on <6 downgrade
    const profile = defaultVisualReviewProfileRegistry.get("video");
    expect(profile).toBeDefined();
    const verdict = profile!.evaluateDomainVerdict!(
      PlatformVisualReviewReportSchema.parse({
        reviewId: "rev_target_01",
        domain: "video",
        projectId: "vid-target-check",
        round: 1,
        reviewerExecutor: "claude_cli",
        multimodalVerified: true,
        verdict: "approve",
        summary: "ok",
        aestheticScorecard: {
          openingHook: 8,
          compositionDepth: 8,
          identityCohesion: 8,
          motionBeatEnergy: 8,
          typographyIntegration: 8,
          lightingFinish: 8,
          narrativeArc: 4,
        },
        issues: [],
        affectedTargetIds: [],
        createdAt: new Date().toISOString(),
      }),
      PlatformVisualEvidenceBundleSchema.parse({
        domain: "video",
        projectId: "vid-target-check",
      }),
    );
    expect(verdict.verdict).toBe("revise");
    expect(verdict.affectedTargetIds).toContain("vid-target-check");

    // Verify worker_and_handoff MCP Zod schema retains moduleName, styleSkills, stageOnDryRun, registerAsReference
    let workerSchema: z.ZodObject<z.ZodRawShape> | undefined;
    registerMediaTools((name, _desc, schema) => {
      if (name === "worker_and_handoff") workerSchema = schema;
    });
    expect(workerSchema).toBeDefined();
    const parsed = workerSchema!.parse({
      action: "worker_batch",
      projectId: "p1",
      role: "video_world_architect",
      moduleName: "lanternWorld",
      styleSkills: ["neon-noir"],
      stageOnDryRun: true,
      registerAsReference: false,
    });
    expect(parsed.moduleName).toBe("lanternWorld");
    expect(parsed.styleSkills).toEqual(["neon-noir"]);
    expect(parsed.stageOnDryRun).toBe(true);
    expect(parsed.registerAsReference).toBe(false);
  });

  it("closes Image & Game null/empty scorecard rejection, Game slot registration, and all 4 domain report scorecards/gates", async () => {
    const tmp = makeTmpDir("af-4dom-closure-gates-");
    const imgPath = makeTinyPng(path.join(tmp, "evidence.png"));

    // 1. Image & Game scorecards must reject null / "" / false instead of coercing them to 0, triggering bounded self-repair
    let imgAttempts = 0;
    const repairedImageRev = await defaultVisualReviewerRolePort.review({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "image",
        projectId: "img-null-check",
        evidenceImages: [{ path: imgPath, kind: "still" }],
        qcPassed: true,
      }),
      executorOverride: {
        id: "mock-vlm-img",
        kind: "claude_cli",
        supportsMultimodal: true,
        async execute() {
          imgAttempts += 1;
          return {
            ok: true,
            output: {
              verdict: "approve",
              summary:
                imgAttempts === 1 ? "Malformed scorecard test" : "Repaired numeric scorecard",
              imageScorecard:
                imgAttempts === 1
                  ? {
                      framingAspect: null,
                      typographyAccuracy: "",
                      materialLighting: false,
                      seriesContinuity: 8,
                      cutoutCleanliness: 8,
                    }
                  : {
                      framingAspect: 8,
                      typographyAccuracy: 8,
                      materialLighting: 8,
                      seriesContinuity: 8,
                      cutoutCleanliness: 8,
                    },
              issues: [],
            },
          };
        },
      },
    });
    expect(imgAttempts).toBe(2);
    expect(repairedImageRev.report?.verdict).toBe("approve");
    expect(repairedImageRev.report?.imageScorecard?.framingAspect).toBe(8);

    let gameAttempts = 0;
    const repairedGameRev = await defaultVisualReviewerRolePort.review({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "game",
        projectId: "game-null-check",
        evidenceImages: [{ path: imgPath, kind: "game_capture" }],
        graphicalSessionAvailable: true,
        qcPassed: true,
      }),
      executorOverride: {
        id: "mock-vlm-game",
        kind: "claude_cli",
        supportsMultimodal: true,
        async execute() {
          gameAttempts += 1;
          return {
            ok: true,
            output: {
              verdict: "approve",
              summary:
                gameAttempts === 1
                  ? "Malformed game scorecard test"
                  : "Repaired numeric game scorecard",
              gameScorecard:
                gameAttempts === 1
                  ? {
                      figureGroundReadability: null,
                      hudSafeZones: "",
                      hitboxAlignment: false,
                      stateClarity: 8,
                      visualCohesion: 8,
                    }
                  : {
                      figureGroundReadability: 8,
                      hudSafeZones: 8,
                      hitboxAlignment: 8,
                      stateClarity: 8,
                      visualCohesion: 8,
                    },
              issues: [],
            },
          };
        },
      },
    });
    expect(gameAttempts).toBe(2);
    expect(repairedGameRev.report?.verdict).toBe("approve");
    expect(repairedGameRev.report?.gameScorecard?.figureGroundReadability).toBe(8);

    // 2. Game registerGameDomainExtensions preserves instance-specific worker skills
    registerGameDomainExtensions({ force: true });
    expect(defaultWorkerRoleSlotRegistry.get("game_script_coder")?.defaultSkills).toEqual([
      "game-gdscript-logic",
      "game-godot-4",
    ]);
    expect(defaultWorkerRoleSlotRegistry.get("game_scene_coder")?.defaultSkills).toEqual([
      "game-scene-shader",
      "game-godot-4",
    ]);

    // 3. Image report surfaces latestImageScorecard + deliveryGateStatus + stageOnDryRun
    const imgWs = new ImageWorkspace(path.join(tmp, "img-data"), REPO_ROOT);
    const imgProjDir = path.join(tmp, "img-proj");
    imgWs.createProject({
      projectId: "img-gate-test",
      title: "Image Gate Test",
      projectDir: imgProjDir,
      width: 1080,
      height: 1080,
    });
    const imgDryRun = await dispatchImageTemplateWorkerBatch({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "img-data"),
      workspace: imgWs,
      projectId: "img-gate-test",
      requireWorkersEnabled: false,
      dryRun: true,
      stageOnDryRun: true,
      tasks: [{ id: "card-01", objective: "Render clean promo card" }],
    });
    expect(imgDryRun.mode).toBe("dry_run");
    expect(imgDryRun.ok).toBe(true);

    imgWs.saveReview("img-gate-test", {
      reviewId: "irev_01",
      verdict: "revise",
      summary: "Headline clipped.",
      imageScorecard: {
        framingAspect: 8,
        typographyAccuracy: 5,
        materialLighting: 8,
        seriesContinuity: 8,
        cutoutCleanliness: 9,
      },
    });
    const imgRepFail = imgWs.buildProjectReport("img-gate-test");
    expect(imgRepFail.report.latestImageScorecard?.minAxisScore).toBe(5);
    expect(imgRepFail.report.latestImageScorecard?.passedFloor).toBe(false);
    expect(imgRepFail.report.deliveryGateStatus).toBe("visual_review_failed");
    expect(fs.readFileSync(imgRepFail.reportMarkdownPath, "utf8")).toContain("## Image Scorecard");

    // 4. Game report surfaces gameScorecard + deliveryGateStatus
    const gameDir = path.join(tmp, "game-proj");
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(path.join(gameDir, "project.godot"), "config_version=5\n", "utf8");
    const gameRep = buildGameReport({
      projectId: "game-gate-test",
      projectRoot: gameDir,
      visualReviews: [
        {
          reviewId: "grev_01",
          round: 1,
          reviewer: "claude_cli",
          verdict: "revise",
          summary: "Spike collider slightly wide",
          blockingCount: 1,
          gameScorecard: {
            figureGroundReadability: 8,
            hudSafeZones: 9,
            hitboxAlignment: 5,
            stateClarity: 8,
            visualCohesion: 8,
          },
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(gameRep.gameScorecard?.minAxisScore).toBe(5);
    expect(gameRep.gameScorecard?.passedFloor).toBe(false);
    expect(gameRep.deliveryGateStatus).toBe("visual_review_failed");
    expect(fs.readFileSync(gameRep.reportMarkdownPath!, "utf8")).toContain("## Game Scorecard");

    // 5. Modeling Sculta worker adapter (modeling_sculta_coder) + host/roles/worker.AGENTS.md + Modeling report scorecard
    const modDir = path.join(tmp, "mod-proj");
    fs.mkdirSync(path.join(modDir, "qc"), { recursive: true });
    fs.writeFileSync(
      path.join(modDir, "qc", "latest.json"),
      JSON.stringify({
        schemaVersion: 1,
        qcId: "qc-mod-1",
        projectId: "mod-gate-test",
        contentHash: "a".repeat(64),
        state: "passed",
        checks: [],
        framePaths: [],
        unverifiedItems: [],
        createdAt: new Date().toISOString(),
      }),
    );
    const modRep = buildModelingReport({
      projectDir: modDir,
      projectId: "mod-gate-test",
      visualReviews: [
        {
          verdict: "approve",
          round: 1,
          modelingScorecard: {
            geometryCraft: 8.5,
            referenceFidelity: 8,
            opticalSharpness: 8,
            materialLighting: 8.5,
            groundingCleanEdges: 9,
            deliveryParity: 8,
          },
        },
      ],
    });
    expect(modRep.report.modelingScorecard?.passedFloor).toBe(true);
    expect(modRep.report.modelingScorecard?.minAxisScore).toBe(8);
    expect(modRep.report.deliveryGateStatus).toBe("delivery_approved");
    expect(fs.readFileSync(modRep.reportMarkdownPath, "utf8")).toContain("Modeling Scorecard");

    const cfgPath = path.join(tmp, "resources/registry/agentforge.resources.json");
    const cfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"), "utf8"),
    );
    cfg.roles.workers.enabled = true;
    cfg.executors["mock-sculta"] = {
      kind: "mock_sculta_worker",
      enabled: true,
      currentModel: "mock-s1",
    };
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

    let scultaAttempts = 0;
    let sawDefaultWorkerCharter = false;
    const scultaRegistry = new RoleExecutorRegistry();
    scultaRegistry.register({
      kind: "mock_sculta_worker",
      supportsMultimodal: true,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      async executeDirect(req) {
        const charterPath = path.join(req.workDir, "AGENTS.md");
        if (
          fs.existsSync(charterPath) &&
          fs.readFileSync(charterPath, "utf8").includes("Worker Role Charter")
        ) {
          sawDefaultWorkerCharter = true;
        }
        const outDir = path.join(req.workDir, "output");
        fs.mkdirSync(outDir, { recursive: true });
        scultaAttempts += 1;
        fs.writeFileSync(
          path.join(outDir, "model.sculta"),
          scultaAttempts === 1
            ? "import os\nos.system('rm -rf /')"
            : "units(mm)\nBase = box(40, 20, 12)\n",
          "utf8",
        );
        return {
          ok: true,
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          parsed: { text: "ok", rawStdout: "ok" },
        };
      },
      parseOutput(raw) {
        return { text: raw.stdout, rawStdout: raw.stdout };
      },
      classifyError() {
        return null;
      },
      async listModels() {
        return { kind: "mock_sculta_worker", available: true, models: [] };
      },
      async validateModel(_def, model) {
        return {
          ok: true,
          normalizedModel: model,
          supportsMultimodal: true,
          detail: "ok",
          availableModels: [model],
        };
      },
    });

    const scultaOutDir = path.join(tmp, "sculta-out");
    const scultaRes = await dispatchScultaWorkerBatch({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      outputDir: scultaOutDir,
      configPath: cfgPath,
      allocationOverride: [{ slotIndex: 0, adapterId: "mock-sculta", model: "mock-s1" }],
      registry: scultaRegistry,
      tasks: [{ id: "bracket-01", objective: "Create a chamfered mounting bracket in Sculta" }],
    });
    expect(scultaRes.ok).toBe(true);
    expect(sawDefaultWorkerCharter).toBe(true);
    expect(scultaRes.results[0]?.attempts).toBe(2);
    expect(scultaRes.results[0]?.scriptPath).toBe(path.join(scultaOutDir, "bracket-01.sculta"));
    expect(fs.readFileSync(scultaRes.results[0]!.scriptPath!, "utf8")).toContain(
      "Base = box(40, 20, 12)",
    );
  });
});
