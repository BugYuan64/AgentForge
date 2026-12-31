import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import "../../platform/drivers/index.js";
import "../../resources/src/index.js";
import "../../domains/video/src/drivers/index.js";
import "../../domains/modeling/src/drivers/index.js";
import "../../domains/game/src/drivers/index.js";
import { GodotWorkspaceDriver } from "../../domains/game/src/gameWorkspace.js";
import {
  evaluateGameApprovalPolicy,
  gameReviewProfile,
} from "../../domains/game/src/roleProfiles.js";
import { buildGameReport } from "../../domains/game/src/shared/gameReport.js";
import {
  resolveReadyGameRoleExecutors,
  upsertGameExportPreset,
} from "../../domains/game/src/shared/gameService.js";
import { dispatchGameWorkerBatch } from "../../domains/game/src/shared/gameWorkers.js";
import { ImageWorkspace } from "../../domains/image/src/imageWorkspace.js";
import { createImageHandlers } from "../../domains/image/src/mcp/server.js";
import { scanBlenderDeprecatedApis } from "../../domains/modeling/src/blenderVerify.js";
import { createModelingHandlers } from "../../domains/modeling/src/mcp/server.js";
import {
  evaluateModelingApprovalPolicy,
  modelingReviewProfile,
} from "../../domains/modeling/src/roleProfiles.js";
import { cleanupModelingProjectBuild } from "../../domains/modeling/src/shared/cleanup.js";
import {
  buildModelingReport,
  showModelingReport,
} from "../../domains/modeling/src/shared/report.js";
import { createMediaHandlers, createMediaToolSpecs } from "../../domains/video/src/mcp/server.js";
import { mediaReviewProfile } from "../../domains/video/src/roleProfiles.js";
import {
  CreationProjectSchema,
  PlatformVisualEvidenceBundleSchema,
  PlatformVisualReviewReportSchema,
  ROLE_NEEDS_INPUT_FILENAME,
} from "../../platform/contracts/index.js";
import { buildSafeSpawnInvocation } from "../../platform/core/processUtils.js";
import { colabComputeToolDriver } from "../../platform/drivers/colabComputeDriver.js";
import { type RoleExecutorPlugin, RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import { defaultToolDriverRegistry } from "../../platform/plugins/toolDriver.js";
import {
  createFailedRunVerifier,
  defaultBrainGatePort,
} from "../../platform/roles/brain/gatePort.js";
import { dispatchPlatformDirector } from "../../platform/roles/director/dispatcher.js";
import { dispatchPlatformVisualReview } from "../../platform/roles/visual-reviewer/dispatcher.js";
import { DefaultWorkerPoolRolePort } from "../../platform/roles/worker/poolDispatcher.js";
import { matchDomainStyleSkills } from "../../platform/skills/resolver.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeMinimalPng(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const buf = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  fs.writeFileSync(filePath, buf);
}

function writeTestRegistry(dir: string, config: Record<string, unknown>): string {
  const cfgPath = path.join(dir, "registry.json");
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), "utf8");
  return cfgPath;
}

function makeFakeExecutorPlugin(
  kind: string,
  handler: NonNullable<RoleExecutorPlugin["executeDirect"]>,
): RoleExecutorPlugin {
  return {
    kind,
    supportsMultimodal: true,
    supportsZeroMcp: true,
    supportsStructuredJson: true,
    supportsShell: false,
    executeDirect: handler,
    parseOutput: ({ stdout }) => ({ text: stdout, rawStdout: stdout }),
    classifyError: ({ stderr }) => ({
      kind: "other",
      reason: stderr || "failed",
      shouldTripCircuit: false,
      cooldownMs: 0,
    }),
  };
}

function makeMinimalEvidence(
  domain: "video" | "modeling" | "game",
  projectId: string,
  imgPath: string,
  extra?: Partial<Record<string, unknown>>,
) {
  return PlatformVisualEvidenceBundleSchema.parse({
    domain,
    projectId,
    round: 1,
    evidenceImages: [{ path: imgPath, kind: "contact_sheet", label: "sheet" }],
    graphicalSessionAvailable: true,
    qcPassed: true,
    ...extra,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P0 & P1 closure regressions", () => {
  it("P0-1: fails over across Director, Worker, and Visual Reviewer when primary executor throws", async () => {
    const tmp = makeTempDir("af-p01-");
    const dataRoot = path.join(tmp, "data");
    const imgPath = path.join(tmp, "sheet.png");
    writeMinimalPng(imgPath);

    const registry = new RoleExecutorRegistry();
    registry.register(
      makeFakeExecutorPlugin("throwing_primary", async () => {
        throw new Error("Executor 'primary' is circuit-open until 2099-01-01T00:00:00.000Z");
      }),
    );
    registry.register(
      makeFakeExecutorPlugin("ok_secondary", async (req) => {
        const outDir = path.join(req.workDir, "output");
        fs.mkdirSync(outDir, { recursive: true });
        if (req.prompt.includes("proposals.json") || req.prompt.includes("proposal")) {
          const payload = {
            schemaVersion: 1,
            domain: "modeling",
            recommendedProposalId: "opt-a",
            proposals: [
              {
                id: "opt-a",
                title: "Matte Ceramic Turntable",
                styleDirection: "Clean Nordic studio lighting with matte clay ceramics",
                flowStructure: ["Establish hero silhouette", "Run soft rim lighting pass"],
                differentiators: ["Warm amber key light", "Micro-pitted stoneware glaze"],
                tradeoffs: "Balanced lookdev speed",
              },
              {
                id: "opt-b",
                title: "Industrial Anodized Macro",
                styleDirection: "Dark brutalist showcase with brushed anodized titanium",
                flowStructure: ["Assemble hard-surface bevels", "Sweep directional key reflection"],
                differentiators: ["Cool slate rim strip", "Anisotropic metal roughness"],
                tradeoffs: "Higher specular sampling cost",
              },
              {
                id: "opt-c",
                title: "Translucent Glass Diorama",
                styleDirection: "Refractive caustic vignette over deep botanical moss",
                flowStructure: ["Sculpt organic canopy shell", "Bake refracted caustic pass"],
                differentiators: ["High-IOR glass shader", "Backlit subsurface foliage"],
                tradeoffs: "Longest Cycles render time",
              },
            ],
          };
          fs.writeFileSync(path.join(outDir, "proposals.json"), JSON.stringify(payload));
          return {
            ok: true,
            stdout: JSON.stringify(payload),
            text: JSON.stringify(payload),
            json: payload,
            exitCode: 0,
          };
        }
        if (req.prompt.includes("review.json") || req.prompt.includes("modelingScorecard")) {
          const review = {
            verdict: "approve",
            summary: "Looks sharp.",
            issues: [],
            affectedTargetIds: ["proj-1"],
            modelingScorecard: {
              geometryCraft: 8,
              referenceFidelity: 7,
              opticalSharpness: 8,
              materialLighting: 8,
              groundingCleanEdges: 8,
              deliveryParity: 8,
            },
          };
          fs.writeFileSync(path.join(outDir, "review.json"), JSON.stringify(review));
          return {
            ok: true,
            stdout: JSON.stringify(review),
            text: JSON.stringify(review),
            json: review,
            exitCode: 0,
          };
        }
        fs.writeFileSync(path.join(outDir, "result.txt"), "ok");
        return { ok: true, stdout: "ok", text: "ok", exitCode: 0 };
      }),
    );

    const cfgPath = writeTestRegistry(tmp, {
      schemaVersion: 5,
      mode: "headless_pluggable",
      executors: {
        "prim-exec": { enabled: true, kind: "throwing_primary", currentModel: "claude-opus-4-6" },
        "sec-exec": { enabled: true, kind: "ok_secondary", currentModel: "gpt-5.4" },
      },
      roles: {
        director: {
          enabled: true,
          primary: "prim-exec",
          adapters: [
            { id: "c1", executorId: "prim-exec", enabled: true },
            { id: "c2", executorId: "sec-exec", enabled: true },
          ],
          timeoutSec: 60,
        },
        visualReviewer: {
          enabled: true,
          primary: "prim-exec",
          adapters: [
            { id: "c1", executorId: "prim-exec", enabled: true },
            { id: "c2", executorId: "sec-exec", enabled: true },
          ],
          timeoutSec: 60,
        },
        workers: {
          enabled: true,
          primary: "prim-exec",
          adapters: [
            { id: "c1", executorId: "prim-exec", enabled: true },
            { id: "c2", executorId: "sec-exec", enabled: true },
          ],
          timeoutSec: 60,
        },
      },
      resources: [],
      skills: { disabled: [], entries: [] },
    });

    const dirRes = await dispatchPlatformDirector({
      repoRoot,
      dataRoot,
      configPath: cfgPath,
      domain: "modeling",
      mode: "ideation",
      projectId: "p01-dir",
      brief: "Create a ceramic vase 3D turntable.",
      executorRegistry: registry,
    });
    expect(dirRes.selectedExecutorId).toBe("sec-exec");
    expect(dirRes.attemptTrace?.some((t) => t.errorCode === "CIRCUIT_OPEN")).toBe(true);

    const workerPort = new DefaultWorkerPoolRolePort({ executorRegistry: registry });
    const workerRes = await workerPort.runBatch({
      repoRoot,
      dataRoot,
      configPath: cfgPath,
      domain: "modeling",
      slotRole: "blender_scene_coder",
      tasks: [{ id: "t1", brief: "Write output/result.txt" }],
    });
    expect(workerRes.succeeded).toBe(1);
    expect(workerRes.results[0]?.executorId).toBe("sec-exec");
    expect(workerRes.results[0]?.attemptTrace?.some((t) => t.errorCode === "CIRCUIT_OPEN")).toBe(
      true,
    );

    const revRes = await dispatchPlatformVisualReview({
      repoRoot,
      dataRoot,
      configPath: cfgPath,
      evidence: makeMinimalEvidence("modeling", "p01-rev", imgPath),
      brief: "Review modeling contact sheet and output review.json with modelingScorecard.",
      executorRegistry: registry,
    });
    expect(revRes.mode).toBe("executed");
    expect(revRes.selectedExecutorId).toBe("sec-exec");
    expect(revRes.fallbackFrom).toBe("prim-exec");
    expect(revRes.report?.verdict).toBe("approve");
    expect(revRes.attemptTrace?.some((t) => t.errorCode === "CIRCUIT_OPEN")).toBe(true);
  });

  it("P0-3: wraps Windows .cmd invocations safely", () => {
    const inv = buildSafeSpawnInvocation("C:\\tools\\agy.cmd", ["models"]);
    if (process.platform === "win32") {
      expect(inv.command.toLowerCase()).toContain("cmd.exe");
      expect(inv.windowsVerbatimArguments).toBe(true);
    } else {
      expect(inv.command).toBe("C:\\tools\\agy.cmd");
    }
  });

  it("P0-4: daemon.ts validates --plugins-config and keeps module import side-effect free", () => {
    const tsxCli = path.resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
    const res = spawnSync(
      process.execPath,
      [tsxCli, path.resolve(repoRoot, "adapters/daemon.ts"), "--repo-root", repoRoot],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("--repo-root and --data-root are required");
  });

  it("P0-5: fixes Colab Blender 5.x EEVEE script, orbit.py 4.x/5.x guard, and modeling still traversal", async () => {
    const tmp = makeTempDir("af-p05-");
    const blendPath = path.join(tmp, "scene.blend");
    fs.writeFileSync(blendPath, "BLENDER-v500");
    let capturedCode = "";

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/runtimes") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name: "runtimes/rt-1",
            connectionInfo: { url: `http://127.0.0.1:${port}`, token: "tok" },
          }),
        );
        return;
      }
      if (req.method === "PUT" && url.pathname.startsWith("/api/contents/")) {
        for await (const _chunk of req) {
          // Consume upload body so streaming PUT completes cleanly.
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/exec") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { code: string };
        capturedCode = body.code;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, exitCode: 0 }));
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/files/")) {
        res.writeHead(200, { "Content-Type": "video/mp4" });
        res.end(Buffer.from("fake-mp4-data"));
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/runtimes/rt-1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      const result = await colabComputeToolDriver.invoke!(
        {
          id: "colab-test",
          enabled: true,
          url: `http://127.0.0.1:${port}`,
          config: {
            apiKeyEnv: "TEST_COLAB_TOKEN",
            gpuType: "T4",
            execEndpointUrl: `http://127.0.0.1:${port}/exec`,
          },
        },
        {
          action: "run_blender_render",
          env: { TEST_COLAB_TOKEN: "dummy-token" },
          args: {
            blendPath,
            outputMp4Path: path.join(tmp, "out.mp4"),
            engine: "EEVEE",
            samples: 16,
          },
        },
      );
      expect(result.ok).toBe(true);
      expect(capturedCode).toContain("bl_rna.properties");
      expect(capturedCode).toContain("taa_render_samples");
      expect(capturedCode).not.toContain('("samples", scene.cycles, "samples")');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // orbit.py AST check (no __pycache__ created with -B)
    const orbitCheck = execFileSync(
      "python",
      [
        "-B",
        "-c",
        "import ast, pathlib; p = pathlib.Path('domains/modeling/presets/blender-rigs/orbit.py').read_text(encoding='utf-8'); ast.parse(p); assert 'hasattr(action, \"layers\")' in p and 'hasattr(action, \"fcurves\")' in p; print('ok')",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(orbitCheck.trim()).toBe("ok");

    // Modeling render_studio_still(still) traversal rejection
    const modeling = createModelingHandlers({ repoRoot, dataRoot: path.join(tmp, "mod-data") });
    const projDir = path.join(tmp, "mod-proj");
    fs.mkdirSync(projDir, { recursive: true });
    await expect(
      modeling.handlers.render_studio_still!({
        action: "still",
        projectDir: projDir,
        projectId: "mod-trav",
        outputFilename: "../escape.png",
      }),
    ).rejects.toThrow();
    modeling.close();
  });

  it("P0-6: supports game_world_architect project.godot, compiled guidance staging, and preset patch conflict error", async () => {
    const tmp = makeTempDir("af-p06-");
    const dataRoot = path.join(tmp, "game-data");
    const projectRoot = path.join(tmp, "game-proj");
    fs.mkdirSync(path.join(projectRoot, "prompts"), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, "project.godot"),
      'config_version=5\n\n[application]\nconfig/name="Demo"\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "workspace.json"),
      JSON.stringify({ schemaVersion: 1, projectId: "g-p06", revision: 1, engineId: "godot4" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(projectRoot, "prompts", "compiled-spec.json"),
      JSON.stringify({
        spec: {
          domain: "game",
          title: "Demo Game",
          genre: "platformer",
          dimension: "2d",
          coreLoop: "Jump and collect coins",
          playerControls: ["move_left", "move_right", "jump"],
          winConditions: ["Collect all coins"],
          architectureContract: {
            modules: [
              {
                moduleId: "player",
                role: "script",
                responsibility: "Movement",
                ownedPaths: ["scripts/player.gd"],
                dependsOn: [],
              },
            ],
          },
          captureStates: [{ label: "gameplay" }],
        },
      }),
      "utf8",
    );

    const ready = resolveReadyGameRoleExecutors(repoRoot, "game_world_architect");
    expect(typeof ready.enabled).toBe("boolean");

    let sawGuidance = false;
    const registry = new RoleExecutorRegistry();
    registry.register(
      makeFakeExecutorPlugin("fake_game_worker", async (req) => {
        const guidancePath = path.join(req.workDir, "context", "game-worker-guidance.md");
        if (fs.existsSync(guidancePath)) sawGuidance = true;
        const outDir = path.join(req.workDir, "output");
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(
          path.join(outDir, "project.godot"),
          'config_version=5\n\n[application]\nconfig/name="Architected"\n',
          "utf8",
        );
        return { ok: true, stdout: "done", text: "done", exitCode: 0 };
      }),
    );
    const cfgPath = writeTestRegistry(tmp, {
      schemaVersion: 5,
      mode: "headless_pluggable",
      executors: { "gw-exec": { enabled: true, kind: "fake_game_worker", currentModel: "gw-1" } },
      roles: {
        workers: {
          enabled: true,
          primary: "gw-exec",
          adapters: [{ id: "gw-exec", executorId: "gw-exec", enabled: true }],
          timeoutSec: 60,
        },
      },
      resources: [],
      skills: { disabled: [], entries: [] },
    });

    const archBatch = await dispatchGameWorkerBatch({
      repoRoot,
      dataRoot,
      projectRoot,
      configPath: cfgPath,
      role: "game_world_architect",
      runGodotHeadlessCheck: false,
      tasks: [
        {
          id: "arch",
          role: "game_world_architect",
          targetPath: "project.godot",
          objective: "Set up foundation config",
          contextFiles: {},
        },
      ],
      registry,
    });
    expect(archBatch.succeeded).toBe(1);
    expect(archBatch.stagedFiles.some((f) => f.relativePath === "project.godot")).toBe(true);
    expect(sawGuidance).toBe(true);

    const scriptBatch = await dispatchGameWorkerBatch({
      repoRoot,
      dataRoot,
      projectRoot,
      configPath: cfgPath,
      role: "game_script_coder",
      runGodotHeadlessCheck: false,
      tasks: [
        {
          id: "scr",
          role: "game_script_coder",
          targetPath: "project.godot",
          objective: "Should not emit project.godot",
          contextFiles: {},
        },
      ],
      registry,
    });
    expect(scriptBatch.succeeded).toBe(0);

    // upsertGameExportPreset throws on revision conflict
    const proj = CreationProjectSchema.parse({
      id: "g-conflict",
      name: "Conflict Game",
      goal: "Test conflict",
      workspaceKinds: ["game"],
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
    });
    const conflictRoot = path.join(tmp, "game-conflict");
    fs.mkdirSync(conflictRoot, { recursive: true });
    const origApplyPatch = GodotWorkspaceDriver.prototype.applyPatch;
    GodotWorkspaceDriver.prototype.applyPatch = () => ({
      ok: false,
      conflict: {
        code: "revision_conflict",
        message: "simulated conflict",
        workspaceId: "main",
        workspaceKind: "game",
        expectedRevision: 1,
        actualRevision: 2,
        details: {},
      },
    });
    try {
      expect(() =>
        upsertGameExportPreset({
          dataRoot,
          project: proj,
          workspaceId: "main",
          projectRoot: conflictRoot,
          bypassDisabledCheck: true,
          preset: { name: "Linux", platform: "Linux", exportPath: "exports/game.x86_64" },
        }),
      ).toThrow(/conflict|revision/i);
    } finally {
      GodotWorkspaceDriver.prototype.applyPatch = origApplyPatch;
    }
  });

  it("P0-7: style-pixel-cinema-hd2d avoids neutral matches and all driver workerSkillRefs exist", () => {
    const neutralEn = matchDomainStyleSkills({
      repoRoot,
      domain: "video",
      taskText:
        "Create a 1920x1080 pixel resolution product launch video explaining pixel shader pipelines",
    });
    expect(neutralEn.matchedStyleSkillIds).not.toContain("style-pixel-cinema-hd2d");

    const neutralZh = matchDomainStyleSkills({
      repoRoot,
      domain: "video",
      taskText: "制作一个 4K 像素密度展示的手机屏幕宣传片",
    });
    expect(neutralZh.matchedStyleSkillIds).not.toContain("style-pixel-cinema-hd2d");

    const positiveEn = matchDomainStyleSkills({
      repoRoot,
      domain: "video",
      taskText: "HD-2D pixel art cinema MV",
    });
    expect(positiveEn.matchedStyleSkillIds).toContain("style-pixel-cinema-hd2d");

    const positiveZh = matchDomainStyleSkills({
      repoRoot,
      domain: "video",
      taskText: "制作一部像素电影短片",
    });
    expect(positiveZh.matchedStyleSkillIds).toContain("style-pixel-cinema-hd2d");

    const reg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "resources/registry/agentforge.resources.json"), "utf8"),
    ) as { skills: { entries: Array<{ id: string }> } };
    const skillIds = new Set(reg.skills.entries.map((entry) => entry.id));
    const missingRefs: string[] = [];
    for (const driver of defaultToolDriverRegistry.list()) {
      for (const ref of driver.workerSkillRefs ?? []) {
        if (!skillIds.has(ref.skillId)) {
          missingRefs.push(`${driver.id} -> ${ref.skillId}`);
        }
      }
    }
    expect(missingRefs).toEqual([]);
  });

  it("P1-1: requires domain scorecards on approve across Video, Modeling, and Game", async () => {
    const tmp = makeTempDir("af-p11-");
    const imgPath = path.join(tmp, "sheet.png");
    writeMinimalPng(imgPath);

    const videoEvidence = makeMinimalEvidence("video", "v-1", imgPath);
    const approveNoCard = PlatformVisualReviewReportSchema.parse({
      reviewId: "r-1",
      domain: "video",
      projectId: "v-1",
      round: 1,
      reviewerExecutor: "agy-cli",
      multimodalVerified: true,
      verdict: "approve",
      summary: "Looks ok",
      issues: [],
      affectedTargetIds: [],
      evidenceImagePaths: [imgPath],
      createdAt: new Date().toISOString(),
    });
    expect(
      (
        await mediaReviewProfile.validateReport!({
          report: approveNoCard,
          rawBody: { verdict: "approve", summary: "Looks ok" },
          evidence: videoEvidence,
          stagedAttachments: [imgPath],
          roleInstance: "video_story_critic",
        })
      ).ok,
    ).toBe(false);
    expect(mediaReviewProfile.evaluateDomainVerdict!(approveNoCard, videoEvidence).verdict).toBe(
      "revise",
    );
    expect(
      (
        await mediaReviewProfile.validateReport!({
          report: approveNoCard,
          rawBody: { verdict: "approve", summary: "Clip ok" },
          evidence: { ...videoEvidence, reviewScope: "clip" },
          stagedAttachments: [imgPath],
          roleInstance: "video_clip_critic",
        })
      ).ok,
    ).toBe(true);

    const modEvidence = makeMinimalEvidence("modeling", "m-1", imgPath);
    const modApprove = { ...approveNoCard, domain: "modeling" as const, projectId: "m-1" };
    expect(
      (
        await modelingReviewProfile.validateReport!({
          report: modApprove,
          rawBody: { verdict: "approve", summary: "Looks ok" },
          evidence: modEvidence,
          stagedAttachments: [imgPath],
        })
      ).ok,
    ).toBe(false);
    expect(
      evaluateModelingApprovalPolicy(modApprove, {
        hasVerifiedReferenceImages: false,
        qcPassed: true,
      }).verdict,
    ).toBe("revise");

    const gameEvidence = makeMinimalEvidence("game", "g-1", imgPath);
    const gameApprove = { ...approveNoCard, domain: "game" as const, projectId: "g-1" };
    expect(
      (
        await gameReviewProfile.validateReport!({
          report: gameApprove,
          rawBody: { verdict: "approve", summary: "Looks ok" },
          evidence: gameEvidence,
          stagedAttachments: [imgPath],
        })
      ).ok,
    ).toBe(false);
    expect(
      evaluateGameApprovalPolicy(gameApprove, {
        graphicalSessionAvailable: true,
        captureCount: 1,
        qcPassed: true,
      }).verdict,
    ).toBe("revise");
  });

  it("P1-2: handles Visual Reviewer needs_input resume and strict_heterogeneous policy", async () => {
    const tmp = makeTempDir("af-p12-");
    const dataRoot = path.join(tmp, "data");
    const imgPath = path.join(tmp, "sheet.png");
    writeMinimalPng(imgPath);

    let askOnce = true;
    const registry = new RoleExecutorRegistry();
    registry.register(
      makeFakeExecutorPlugin("interactive_critic", async (req) => {
        const outDir = path.join(req.workDir, "output");
        fs.mkdirSync(outDir, { recursive: true });
        if (askOnce) {
          askOnce = false;
          const payload = {
            status: "needs_input",
            summary: "Need target material intent.",
            blockingQuestions: [
              { id: "finish", question: "Matte or glossy?", options: ["matte", "glossy"] },
            ],
          };
          fs.writeFileSync(path.join(outDir, ROLE_NEEDS_INPUT_FILENAME), JSON.stringify(payload));
          return {
            ok: true,
            stdout: JSON.stringify(payload),
            text: JSON.stringify(payload),
            json: payload,
            exitCode: 0,
          };
        }
        const review = {
          verdict: "approve",
          summary: "Confirmed.",
          issues: [],
          affectedTargetIds: ["p12"],
          modelingScorecard: {
            geometryCraft: 8,
            referenceFidelity: 7,
            opticalSharpness: 8,
            materialLighting: 8,
            groundingCleanEdges: 8,
            deliveryParity: 8,
          },
        };
        fs.writeFileSync(path.join(outDir, "review.json"), JSON.stringify(review));
        return {
          ok: true,
          stdout: JSON.stringify(review),
          text: JSON.stringify(review),
          json: review,
          exitCode: 0,
        };
      }),
    );

    const cfgPath = writeTestRegistry(tmp, {
      schemaVersion: 5,
      mode: "headless_pluggable",
      executors: {
        "same-fam": { enabled: true, kind: "interactive_critic", currentModel: "claude-opus-4-6" },
      },
      roles: {
        visualReviewer: {
          enabled: true,
          primary: "same-fam",
          heterogeneousPolicy: "strict_heterogeneous",
          adapters: [{ id: "same", executorId: "same-fam", enabled: true }],
          timeoutSec: 60,
        },
      },
      resources: [],
      skills: { disabled: [], entries: [] },
    });

    const pending = await dispatchPlatformVisualReview({
      repoRoot,
      dataRoot,
      configPath: cfgPath,
      evidence: makeMinimalEvidence("modeling", "p12", imgPath),
      brief: "Review finish.",
      executorRegistry: registry,
    });
    expect(pending.mode).toBe("needs_input");
    expect(pending.blockingQuestions?.[0]?.id).toBe("finish");
    expect(pending.resumeWorkDir).toBeTruthy();

    const resumed = await dispatchPlatformVisualReview({
      repoRoot,
      dataRoot,
      configPath: cfgPath,
      evidence: makeMinimalEvidence("modeling", "p12", imgPath),
      brief: "Review finish.",
      resumeFromWorkDir: pending.resumeWorkDir,
      resolvedAnswers: { finish: "matte" },
      authorModelFamily: "claude",
      executorRegistry: registry,
    });
    expect(resumed.mode).toBe("executed");
    expect(resumed.report?.verdict).toBe("needs_brain_visual_review");
    expect(
      resumed.report?.issues.some((issue) => issue.message.includes("STRICT_HETEROGENEOUS_POLICY")),
    ).toBe(true);
  });

  it("P1-3: enforces unified 6-state delivery gates across Image, Modeling, Game, and Video cleanup schema", async () => {
    const tmp = makeTempDir("af-p13-");

    // Image: missing QC blocks approval; tampered asset -> stale; export_handoff blocks draft
    const imgData = path.join(tmp, "img-data");
    const imgProj = path.join(tmp, "img-proj");
    const ws = new ImageWorkspace(imgData, repoRoot);
    ws.createProject({ projectId: "img-gate", title: "Gate", projectDir: imgProj });
    const pngSrc = path.join(tmp, "plate.png");
    writeMinimalPng(pngSrc);
    ws.importImageAsset("img-gate", { sourcePath: pngSrc, assetId: "a1" });
    ws.saveReview("img-gate", {
      verdict: "approve",
      imageScorecard: {
        framingAspect: 8,
        typographyAccuracy: 8,
        materialLighting: 8,
        seriesContinuity: 8,
        cutoutCleanliness: 8,
      },
      blockingIssues: [],
    });
    expect(ws.buildProjectReport("img-gate").report.deliveryGateStatus).toBe("tech_qc_failed");
    ws.saveQcReport("img-gate", {
      qcId: "qc-1",
      projectId: "img-gate",
      passed: true,
      assetChecks: [],
      blockingIssues: [],
      warnings: [],
      checkedAt: new Date().toISOString(),
    });
    expect(ws.buildProjectReport("img-gate").report.deliveryGateStatus).toBe("delivery_approved");

    const imgHandlers = createImageHandlers({ repoRoot, dataRoot: imgData });
    await expect(
      imgHandlers.handlers.image_qc_and_handoff!({
        action: "export_handoff",
        projectId: "img-gate",
        assetIds: ["a1"],
      }),
    ).rejects.toThrow(/draft/i);
    imgHandlers.close();

    fs.writeFileSync(path.join(imgProj, "assets", "a1.png"), "tampered");
    expect(ws.buildProjectReport("img-gate").report.deliveryGateStatus).toBe("stale");
    expect(ws.readProjectReport("img-gate").report.deliveryGateStatus).toBe("stale");

    // Modeling: stale QC -> stale; smoke_<hex> cleaned; 3 new Blender 5.x rules detected
    const modDir = path.join(tmp, "mod-proj");
    const glbPath = path.join(modDir, "hero.glb");
    fs.mkdirSync(path.join(modDir, "qc"), { recursive: true });
    fs.mkdirSync(path.join(modDir, "renders", "smoke_deadbeef"), { recursive: true });
    fs.writeFileSync(path.join(modDir, "renders", "smoke_deadbeef", "f.png"), "x");
    fs.writeFileSync(glbPath, "original");
    fs.writeFileSync(
      path.join(modDir, "qc", "latest.json"),
      JSON.stringify({
        schemaVersion: 1,
        qcId: "qc-m1",
        projectId: "m-p13",
        contentHash: "b".repeat(64),
        state: "passed",
        checks: [],
        glbPath,
        glbSha256: "0".repeat(64),
        framePaths: [],
        unverifiedItems: [],
        createdAt: new Date().toISOString(),
      }),
    );
    const modBuilt = buildModelingReport({ projectDir: modDir, projectId: "m-p13" });
    expect(modBuilt.report.deliveryGateStatus).toBe("stale");
    expect(showModelingReport(modDir, modBuilt.report.reportId).report.deliveryGateStatus).toBe(
      "stale",
    );
    const cleaned = cleanupModelingProjectBuild(modDir, { smokeRenders: true, dryRun: false });
    expect(cleaned.removedPaths.some((p) => p.includes("smoke_deadbeef"))).toBe(true);

    const astIssues = scanBlenderDeprecatedApis(
      'hair.parametrization = "DIRECT_COLORING"\nps.child_nbr = 10\ncam.data.dof.aperture_fstop = 1.4\n',
    );
    const codes = new Set(astIssues.map((i) => i.code));
    expect(codes.has("BLENDER_53_HAIR_BSDF_DIRECT_COLORING")).toBe(true);
    expect(codes.has("BLENDER_5_HAIR_PARTICLE_CHILD_NBR")).toBe(true);
    expect(codes.has("OPTICS_EXCESSIVE_SHALLOW_DOF")).toBe(true);

    // Game: failed game_qc -> tech_qc_failed
    const gameDir = path.join(tmp, "game-qc-proj");
    fs.mkdirSync(path.join(gameDir, ".vc-game", "qc"), { recursive: true });
    fs.writeFileSync(path.join(gameDir, "project.godot"), "config_version=5\n", "utf8");
    const gameDriver = new GodotWorkspaceDriver(path.join(tmp, "game-qc-data"));
    gameDriver.ensureWorkspace(
      CreationProjectSchema.parse({
        id: "g-p13",
        name: "G13",
        goal: "Test",
        workspaceKinds: ["game"],
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      }),
      "main",
      gameDir,
    );
    const gameReport = buildGameReport({ projectId: "g-p13", projectRoot: gameDir });
    fs.writeFileSync(
      path.join(gameDir, ".vc-game", "qc", "latest.json"),
      JSON.stringify({
        schemaVersion: 1,
        qcId: "gqc-1",
        projectId: "g-p13",
        contentHash: gameReport.contentHash,
        state: "failed",
        checks: [{ id: "lint", verdict: "failed", blocking: true, summary: "bad" }],
        frameAnalyses: [],
        frozenPairs: [],
        unverifiedItems: [],
        createdAt: new Date().toISOString(),
      }),
    );
    expect(buildGameReport({ projectId: "g-p13", projectRoot: gameDir }).deliveryGateStatus).toBe(
      "tech_qc_failed",
    );

    // Video: media_project schema accepts diffusion cleanup flags
    const media = createMediaHandlers({ repoRoot, dataRoot: path.join(tmp, "vid-data") });
    const mediaSpecs = createMediaToolSpecs(media);
    const mediaProjectSpec = mediaSpecs.find((s) => s.name === "media_project")!;
    expect(
      mediaProjectSpec.inputSchema.safeParse({
        action: "cleanup",
        projectId: "demo",
        diffusionVerifyStrips: true,
        failedDiffusionClips: true,
        orphanDiffusionClips: true,
      }).success,
    ).toBe(true);
    media.close();
  });

  it("P1-4: BrainGatePort blocks failedRunId replay and supports requireVerifiedFailedRun", () => {
    const provenance: Array<
      Parameters<typeof defaultBrainGatePort.summarizeRoleProvenance>[0][number]
    > = [
      {
        role: "worker",
        roleInstance: "blender_scene_coder",
        action: "author_scene",
        authoredBy: "platform_role",
        outcome: "failed",
        runId: "run-failed-1",
        bypassSeverity: "none",
        recordedAt: "2026-12-31T00:00:00.000Z",
      },
    ];
    const verifier = createFailedRunVerifier({
      domain: "modeling",
      projectId: "p14",
      loadProvenance: () => provenance,
    });
    const first = defaultBrainGatePort.evaluateRoleDispatchGate({
      projectId: "p14",
      role: "worker",
      roleInstance: "blender_scene_coder",
      action: "manual_scene",
      roleEnabled: true,
      readyExecutorIds: ["codex-cli"],
      usedPlatformRole: false,
      failedRunId: "run-failed-1",
      bypassReason: "First fallback after failure",
      verifyFailedRunId: verifier,
    });
    expect(first.severity).toBe("justified_fallback");
    provenance.push(first.provenance);

    const replay = defaultBrainGatePort.evaluateRoleDispatchGate({
      projectId: "p14",
      role: "worker",
      roleInstance: "blender_scene_coder",
      action: "manual_scene_2",
      roleEnabled: true,
      readyExecutorIds: ["codex-cli"],
      usedPlatformRole: false,
      failedRunId: "run-failed-1",
      bypassReason: "Trying to replay old failure",
      verifyFailedRunId: verifier,
    });
    expect(replay.severity).toBe("unjustified_bypass");
    expect(replay.downgradesDeliveryReport).toBe(true);

    const missingVerifier = defaultBrainGatePort.evaluateRoleDispatchGate({
      projectId: "p14",
      role: "worker",
      action: "manual_scene_3",
      roleEnabled: true,
      readyExecutorIds: ["codex-cli"],
      usedPlatformRole: false,
      failedRunId: "run-failed-2",
      bypassReason: "No verifier callback",
      requireVerifiedFailedRun: true,
    });
    expect(missingVerifier.severity).toBe("unjustified_bypass");
  });
});
