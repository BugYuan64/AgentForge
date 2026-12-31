import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { buildGameReport } from "../../domains/game/src/shared/gameReport.js";
import { recordGameRoleProvenance } from "../../domains/game/src/shared/gameService.js";
import "../../domains/image/src/resourceSubscription.js";
import "../../domains/modeling/src/resourceSubscription.js";
import {
  ImageWorkspace,
  recordImageRoleProvenance,
} from "../../domains/image/src/imageWorkspace.js";
import {
  isIgnoredRepoLocalOverridePath,
  loadDomainPluginConfig,
} from "../../platform/config/registryCore.js";
import {
  loadRootPluginRegistry,
  projectDomainSliceFromRoot,
  saveDomainSliceRegistry,
} from "../../platform/config/registryKernel.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { PlanDraftSchema } from "../../platform/contracts/proposals.js";
import { defaultToolDriverRegistry } from "../../platform/plugins/toolDriver.js";
import { detectUnifiedResourceEnableChanges } from "../../platform/resources/migration.js";
import { loadUnifiedResourceRegistry } from "../../platform/resources/storage.js";
import { defaultBrainGatePort } from "../../platform/roles/index.js";
import { prepareVisionAttachment } from "../../platform/roles/shared/imageAttachmentPrep.js";
import "../../resources/src/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeMinimalPng(filePath: string, sizeBytes = 420 * 1024): void {
  // Minimal PNG header (1x1 RGBA) padded to exceed copy threshold so compression path is exercised.
  const header = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
      "0000000d49444154789c63f8cf0000000301010018dd8db00000000049454e44ae426082",
    "hex",
  );
  const pad = Buffer.alloc(Math.max(0, sizeBytes - header.length), 0);
  fs.writeFileSync(filePath, Buffer.concat([header, pad]));
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P0 audit fixes: governance, PlanDraft, Option B & provenance", () => {
  it("preserves non-owned tools (manim) when saving the image domain slice", () => {
    const tmp = makeTempDir("af-p0-slice-");
    const regDir = path.join(tmp, "resources", "registry");
    fs.mkdirSync(regDir, { recursive: true });
    const srcReg = path.join(repoRoot, "resources", "registry", "agentforge.resources.json");
    const dstReg = path.join(regDir, "agentforge.resources.json");
    fs.copyFileSync(srcReg, dstReg);

    const before = loadRootPluginRegistry(tmp, { configPath: dstReg, hydrateContext: false });
    expect(before.config.mediaTools.some((t) => t.id === "manim")).toBe(true);

    const imageSlice = projectDomainSliceFromRoot(before.config, "image");
    expect(imageSlice.pools.mediaTools?.some((t) => t.id === "manim")).toBe(false);
    expect(imageSlice.pools.mediaTools?.some((t) => t.id === "ffmpeg")).toBe(true);

    // Save the image slice without changing manim — root registry must retain manim!
    saveDomainSliceRegistry({
      repoRoot: tmp,
      domain: "image",
      rootConfigPath: dstReg,
      nextConfig: imageSlice,
      target: "local",
      auditDir: tmp,
    });

    const after = loadRootPluginRegistry(tmp, { configPath: dstReg, hydrateContext: false });
    expect(after.config.mediaTools.some((t) => t.id === "manim")).toBe(true);
    expect(after.config.mediaTools.some((t) => t.id === "ffmpeg")).toBe(true);

    // Modeling domain slice keeps owned pool key ["modelingTools"] while subscribedResources includes ffmpeg/ffprobe
    const modelingSlice = projectDomainSliceFromRoot(before.config, "modeling");
    expect(Object.keys(modelingSlice.pools)).toEqual(["modelingTools"]);
  });

  it("detects Option B enable changes on roles in v5 unified registry", () => {
    const tmp = makeTempDir("af-p0-roles-");
    const regDir = path.join(tmp, "resources", "registry");
    fs.mkdirSync(regDir, { recursive: true });
    const dstReg = path.join(regDir, "agentforge.resources.json");
    fs.copyFileSync(
      path.join(repoRoot, "resources", "registry", "agentforge.resources.json"),
      dstReg,
    );
    const { unified } = loadUnifiedResourceRegistry(tmp, {
      configPath: dstReg,
      hydrateContext: false,
    });
    const next = structuredClone(unified);
    const workers = next.roles?.workers as { enabled?: boolean };
    workers.enabled = !(workers.enabled ?? false);
    const changes = detectUnifiedResourceEnableChanges(unified, next);
    expect(changes.some((c) => c.category === "roles" && c.id === "workers")).toBe(true);
  });

  it("accepts 'image' in PlanDraftSchema domains and tasks[].workspaceKind", () => {
    const parsed = PlanDraftSchema.parse({
      title: "Cross-domain launch",
      goal: "Create image poster, 3D model, video, and game slice",
      domains: ["image", "modeling", "video", "game"],
      tasks: [
        {
          id: "t1",
          title: "Generate poster",
          capability: "image.render_template",
          objective: "Render launch poster",
          workspaceKind: "image",
        },
      ],
    });
    expect(parsed.domains).toContain("image");
    expect(parsed.tasks[0]?.workspaceKind).toBe("image");
  });

  it("skips imagemagick when disabled in PlatformConfigContext", () => {
    const tmp = makeTempDir("af-p0-imgprep-");
    const src = path.join(tmp, "oversized.png");
    const outDir = path.join(tmp, "staged");
    writeMinimalPng(src);
    defaultPlatformConfigContext.setConfiguredTools([
      { id: "imagemagick", enabled: false, command: "magick" },
      { id: "ffmpeg", enabled: false, command: "ffmpeg" },
    ]);
    const result = prepareVisionAttachment(src, { stagingDir: outDir });
    expect(result.engine).toBeUndefined();
    expect(result.compressed).toBe(false);
    expect(fs.existsSync(result.preparedPath)).toBe(true);
  });

  it("downgrades Image and Game deliveryGateStatus on unjustified role bypass", () => {
    const imgData = makeTempDir("af-p0-img-data-");
    const imgProjectDir = makeTempDir("af-p0-img-proj-");
    const ws = new ImageWorkspace(imgData, repoRoot);
    const created = ws.createProject({
      projectId: "img-bypass",
      title: "Bypass Test",
      projectDir: imgProjectDir,
    });
    ws.saveQcReport(created.projectId, {
      qcId: "qc-bypass-1",
      projectId: created.projectId,
      passed: true,
      assetChecks: [],
      blockingIssues: [],
      warnings: [],
      checkedAt: new Date().toISOString(),
    });
    ws.saveReview(created.projectId, {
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
    const bypassGate = defaultBrainGatePort.evaluateRoleDispatchGate({
      projectId: created.projectId,
      role: "visual_reviewer",
      roleInstance: "image_critic",
      action: "image_qc_and_handoff(submit_review)",
      roleEnabled: true,
      readyExecutorIds: ["agy-cli"],
      usedPlatformRole: false,
    });
    recordImageRoleProvenance(imgProjectDir, bypassGate.provenance);
    const imgReport = ws.buildProjectReport(created.projectId);
    expect(imgReport.report.deliveryGateStatus).toBe("approved_with_role_bypass_warning");
    expect(imgReport.report.roleProvenance?.downgraded).toBe(true);

    const gameRoot = makeTempDir("af-p0-game-");
    const stateDir = path.join(gameRoot, ".vc-game");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(gameRoot, "project.godot"), "[application]\n");
    const gameBypass = defaultBrainGatePort.evaluateRoleDispatchGate({
      projectId: "game-bypass",
      role: "visual_reviewer",
      roleInstance: "game_playability_critic",
      action: "godot_verify(submit_review)",
      roleEnabled: true,
      readyExecutorIds: ["agy-cli"],
      usedPlatformRole: false,
    });
    recordGameRoleProvenance(gameRoot, gameBypass.provenance);
    const report = buildGameReport({
      projectId: "game-bypass",
      projectRoot: gameRoot,
      stateDir,
      visualReviews: [
        {
          reviewId: "rev-1",
          round: 1,
          reviewer: "external_brain",
          verdict: "approve",
          summary: "Looks good",
          blockingCount: 0,
          gameScorecard: {
            figureGroundReadability: 8,
            hudSafeZones: 8,
            hitboxAlignment: 8,
            stateClarity: 8,
            visualCohesion: 8,
          },
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(report.roleProvenance?.downgraded).toBe(true);
    // Without verified slice receipt, recordedState is unverified -> pending_visual_review.
    expect(report.deliveryGateStatus).toBe("pending_visual_review");
  });

  it("bootstraps Layer-2A drivers when standalone createGameMcpServer loads", () => {
    const tmp = makeTempDir("af-p0-game-mcp-");
    const srv = createGameMcpServer({ repoRoot, dataRoot: tmp });
    srv.ctx.close();
    for (const id of ["ffmpeg", "ffprobe", "chromium", "godot", "godot-export-templates"]) {
      expect(defaultToolDriverRegistry.has(id), `expected driver '${id}'`).toBe(true);
    }
  });

  it("ignores developer repo-root local overrides during tests while still loading temp-dir overrides", () => {
    const repoLocal = path.join(repoRoot, "resources/registry/agentforge.resources.local.json");
    const domainLocal = path.join(repoRoot, "domains/video/video.plugins.local.json");
    expect(isIgnoredRepoLocalOverridePath(repoLocal)).toBe(true);
    expect(isIgnoredRepoLocalOverridePath(domainLocal)).toBe(true);

    const tmp = makeTempDir("af-local-override-iso-");
    const baseDomainPath = path.join(tmp, "game.plugins.json");
    const tmpLocalPath = path.join(tmp, "game.plugins.local.json");
    fs.writeFileSync(
      baseDomainPath,
      JSON.stringify({
        schemaVersion: 1,
        domain: "game",
        pools: { gameTools: [{ id: "godot", enabled: false }] },
        assetPacks: [],
      }),
      "utf8",
    );
    fs.writeFileSync(
      tmpLocalPath,
      JSON.stringify({
        schemaVersion: 1,
        domain: "game",
        pools: { gameTools: [{ id: "godot", enabled: true }] },
        assetPacks: [],
      }),
      "utf8",
    );
    expect(isIgnoredRepoLocalOverridePath(tmpLocalPath)).toBe(false);
    const loadedDomain = loadDomainPluginConfig(baseDomainPath);
    expect(loadedDomain.hasLocalOverride).toBe(true);
    expect(loadedDomain.config.pools.gameTools?.[0]?.enabled).toBe(true);

    const rootLoaded = loadRootPluginRegistry(repoRoot, { hydrateContext: false });
    expect(rootLoaded.hasLocalOverride).toBe(false);
    const unifiedLoaded = loadUnifiedResourceRegistry(repoRoot, { hydrateContext: false });
    expect(unifiedLoaded.hasLocalOverride).toBe(false);
  });
});
