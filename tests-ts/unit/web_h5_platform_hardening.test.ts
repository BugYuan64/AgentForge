import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditWebH5PlatformCompat,
  buildWebH5OfflineBundle,
  runWebH5Playtest,
  scaffoldWebH5Project,
  validateWebH5PatchFiles,
  WEB_H5_RESOURCE_SET_IDS,
  WebH5PlaytestParametersSchema,
  webH5Capabilities,
} from "../../domains/game/src/engines/webH5/webH5EngineModule.js";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { analyzeGameProjectDirection } from "../../domains/game/src/shared/gameAdvisories.js";
import {
  computeGameJobCacheKey,
  computeGameWorkspaceContentHash,
  GameJobLedger,
  resolveGameStateDir,
} from "../../domains/game/src/shared/gameJobLedger.js";
import { runGameQc } from "../../domains/game/src/shared/gameQc.js";
import { getGameAdvisories } from "../../domains/game/src/shared/gameReviewService.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { sha256Buffer } from "../../platform/core/hash.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function parseToolJson(res: unknown): Record<string, unknown> {
  const content = (res as { content?: Array<{ text?: string }> } | undefined)?.content;
  return JSON.parse(content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Web/H5 Platform Hardening (Douyin/MiniTool Compat, Zero-DOM, Playtest, Advisories)", () => {
  it("audits container compatibility rules cleanly without comment false positives", () => {
    const cleanDefault = auditWebH5PlatformCompat([
      { relativePath: "src/main.js", content: "ctx.clip();\n" },
    ]);
    expect(cleanDefault.ok).toBe(true);
    expect(cleanDefault.issues).toEqual([]);

    const commented = auditWebH5PlatformCompat(
      [
        {
          relativePath: "src/main.js",
          content:
            "// Do not call ctx.clip()\n/* ctx.clip() */\nconst u = 'https://example.com';\n",
        },
      ],
      { publishTargets: ["douyin_mobile"] },
    );
    expect(commented.blockingIssues).toEqual([]);

    const badMobile = auditWebH5PlatformCompat(
      [
        {
          relativePath: "src/main.js",
          content: [
            'import detail from "./detail/page.js";',
            "ctx.clip();",
            "const a = new Audio(); a.preload = 'auto';",
            "window.addEventListener('keydown', (e) => { console.log(e.key); });",
            "dy.onWindowResize(() => {});",
            "function render() { return Math.random(); }",
            Array.from({ length: 9 }, () => "new Audio()").join(";"),
            "",
          ].join("\n"),
        },
      ],
      {
        publishTargets: ["douyin_mobile", "douyin_pc"],
        assetPaths: ["assets/audio/jump.ogg", "assets/textures/cat.webp", "assets/fonts/ui.woff2"],
      },
    );
    expect(badMobile.ok).toBe(false);
    const codes = new Set(badMobile.issues.map((i) => i.code));
    expect(codes.has("WEB_H5_UNSUPPORTED_CLIP")).toBe(true);
    expect(codes.has("WEB_H5_AUDIO_PRELOAD_OUTSIDE_CONTRACT")).toBe(true);
    expect(codes.has("WEB_H5_MOBILE_KEYBOARD_LISTENER")).toBe(true);
    expect(codes.has("WEB_H5_MISSING_REPEAT_GUARD")).toBe(true);
    expect(codes.has("WEB_H5_AUDIO_EAGER_PREWARM_HIGH")).toBe(true);
    expect(codes.has("WEB_H5_UNCLEANED_PLATFORM_LISTENER")).toBe(true);
    expect(codes.has("WEB_H5_NON_DETERMINISTIC_RENDER_RANDOM")).toBe(true);
    expect(codes.has("WEB_H5_STATIC_DETAIL_IMPORT")).toBe(true);
    expect(codes.has("WEB_H5_CONTAINER_ASSET_COMPAT")).toBe(true);
    expect(badMobile.blockingIssues.some((i) => i.code === "WEB_H5_UNSUPPORTED_CLIP")).toBe(true);

    // PC-only warns on ctx.clip() and checks PC-BC-15 raw clientX/clientY
    const pcOnly = auditWebH5PlatformCompat(
      [
        {
          relativePath: "targets/pc/input.js",
          content: [
            "ctx.clip();",
            "window.addEventListener('keydown', (e) => { if (!e.repeat) move(e.clientX); });",
          ].join("\n"),
        },
      ],
      { publishTargets: ["douyin_pc"] },
    );
    expect(pcOnly.ok).toBe(true);
    expect(pcOnly.warnings.some((w) => w.code === "WEB_H5_UNSUPPORTED_CLIP")).toBe(true);
    expect(pcOnly.warnings.some((w) => w.code === "WEB_H5_PC_RAW_CLIENT_XY")).toBe(true);
    expect(pcOnly.warnings.some((w) => w.code === "WEB_H5_MOBILE_KEYBOARD_LISTENER")).toBe(false);
    expect(pcOnly.warnings.some((w) => w.code === "WEB_H5_MISSING_REPEAT_GUARD")).toBe(false);

    // validateWebH5PatchFiles leaves default behavior unchanged and enforces publishTargets when passed
    const clipPatch = [{ relativePath: "src/draw.js", content: "ctx.clip();\n" }];
    expect(validateWebH5PatchFiles(clipPatch).ok).toBe(true);
    expect(validateWebH5PatchFiles(clipPatch, { publishTargets: ["douyin_mobile"] }).ok).toBe(
      false,
    );
  });

  it("extends gameQc for forbidden copy extensions, platform compat, bundle budget, unregistered audio, and startup timing", () => {
    const projectRoot = makeTmpDir("af-qc-webh5-");
    scaffoldWebH5Project({
      projectRoot,
      workspaceId: "main",
      bundleBudgetKb: 1,
      forbiddenLiteralCopy: ["SECRET_COPY_TOKEN"],
      publishTargets: ["douyin_mobile"],
    });
    fs.writeFileSync(
      path.join(projectRoot, "src/extra.mjs"),
      'export const bad = "SECRET_COPY_TOKEN";\nctx.clip();\n',
    );
    fs.mkdirSync(path.join(projectRoot, "assets/audio"), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, "assets/audio/unregistered.mp3"),
      Buffer.from("ID3\x03\x00"),
    );
    const captureDir = path.join(projectRoot, ".vc-game", "captures", "cap1");
    fs.mkdirSync(captureDir, { recursive: true });
    const fakeFrame = path.join(captureDir, "pc-001-initial.png");
    fs.writeFileSync(fakeFrame, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(
      path.join(captureDir, "playtest-telemetry.json"),
      JSON.stringify({
        startupTiming: {
          pc: { loadMs: 300, firstAnimationFrameMs: 2434.5, firstTelemetryMs: 2450 },
        },
      }),
    );

    const report = runGameQc({
      projectId: "p-qc",
      projectRoot,
      capturePaths: [fakeFrame],
      maxFirstFrameMs: 1500,
    });
    expect(report.state).toBe("failed");
    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get("forbidden_literal_copy")?.verdict).toBe("failed");
    expect(byId.get("web_h5_platform_compat")?.verdict).toBe("failed");
    expect(byId.get("web_h5_bundle_budget")?.verdict).toBe("warning");
    expect(byId.get("audio_unregistered_files")?.verdict).toBe("warning");
    expect(byId.get("web_h5_startup_timing")?.verdict).toBe("warning");
  });

  it("supports canvasOnlyUi zero-DOM dual-platform scaffolding, skipBrowser playtest, packagingNote, and supportsWorkers", async () => {
    const projectRoot = makeTmpDir("af-canvas-only-");
    const ws = scaffoldWebH5Project({
      projectRoot,
      workspaceId: "main",
      viewportProfile: "dual_mobile_pc",
      publishTargets: ["douyin_mobile", "douyin_pc"],
      canvasOnlyUi: true,
    });
    expect(ws.publishTargets).toEqual(["douyin_mobile", "douyin_pc"]);
    expect(ws.canvasOnlyUi).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, "targets/mobile"))).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, "targets/pc"))).toBe(true);
    const html = fs.readFileSync(path.join(projectRoot, "index.html"), "utf8");
    expect(html).toContain("<canvas");
    expect(html).not.toMatch(/<button\b/i);

    const parsedParams = WebH5PlaytestParametersSchema.parse({
      dualDpr: true,
      captureHitboxOverlay: true,
      hitboxQueryParam: "debugHitbox=1",
      skipBrowser: true,
      maxFirstFrameMs: 1200,
      timeline: [
        { label: "tap", tapCanvas: { x: 0.5, y: 0.5 } },
        {
          label: "swipe",
          swipeCanvas: { from: { x: 0.5, y: 0.7 }, to: { x: 0.2, y: 0.7 }, durationMs: 120 },
        },
        { label: "blur", triggerBlur: true },
        { label: "repeat", repeatKey: { key: "ArrowLeft", count: 3 } },
      ],
    });
    expect(parsedParams.skipBrowser).toBe(true);

    const play = await runWebH5Playtest({
      projectRoot,
      skipBrowser: true,
    });
    expect(play.verdict).toBe("passed");
    expect(fs.existsSync(play.telemetryPath)).toBe(true);
    expect(fs.existsSync(play.captureManifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(play.captureManifestPath, "utf8")) as {
      hasHitboxOverlay?: boolean;
    };
    expect(manifest.hasHitboxOverlay).toBe(false);

    const bundle = await buildWebH5OfflineBundle({
      projectRoot,
      repoRoot: REPO_ROOT,
      outputDir: "exports/douyin-handoff",
    });
    const exportManifest = JSON.parse(fs.readFileSync(bundle.manifestPath, "utf8")) as {
      packagingNote?: string;
    };
    expect(exportManifest.packagingNote).toMatch(/dynamic import/i);

    const caps = webH5Capabilities();
    expect(
      caps.find((c) => c.capability === WEB_H5_RESOURCE_SET_IDS.scaffold)?.supportsWorkers,
    ).toBe(true);
    expect(caps.find((c) => c.capability === WEB_H5_RESOURCE_SET_IDS.author)?.supportsWorkers).toBe(
      true,
    );
    expect(caps.find((c) => c.capability === WEB_H5_RESOURCE_SET_IDS.report)?.supportsWorkers).toBe(
      false,
    );
  });

  it("emits Web/H5 advisories via analyzeGameProjectDirection, getGameAdvisories, and game_verify(workspace_lint)", async () => {
    const direct = analyzeGameProjectDirection({
      engineId: "web_h5",
      hasHitboxOverlay: false,
      publishTargets: ["douyin_mobile"],
      hasContainerCompatCheck: false,
      startupTimingByViewport: { pc: { firstAnimationFrameMs: 2400 } },
      maxFirstFrameMs: 1500,
      hasSharedCoreLayout: false,
      hasDualTargetCopies: true,
    });
    const codes = new Set(direct.map((a) => a.code));
    expect(codes.has("missing_hitbox_overlay_evidence")).toBe(true);
    expect(codes.has("container_compat_unverified")).toBe(true);
    expect(codes.has("slow_first_frame")).toBe(true);
    expect(codes.has("dual_platform_copy_drift_risk")).toBe(true);

    const projectRoot = makeTmpDir("af-adv-webh5-");
    scaffoldWebH5Project({
      projectRoot,
      workspaceId: "main",
      publishTargets: ["douyin_mobile"],
    });
    // Record a completed Web/H5 capture without hitbox overlay and with slow PC startup timing
    const stateDir = resolveGameStateDir(projectRoot);
    const ledger = new GameJobLedger(stateDir);
    const capDir = path.join(stateDir, "captures", "job-web-1");
    fs.mkdirSync(capDir, { recursive: true });
    const manifestBuf = Buffer.from(
      JSON.stringify({ schemaVersion: 1, hasHitboxOverlay: false, frames: [] }),
    );
    fs.writeFileSync(path.join(capDir, "capture-manifest.json"), manifestBuf);
    fs.writeFileSync(
      path.join(capDir, "playtest-telemetry.json"),
      JSON.stringify({ startupTiming: { pc: { firstAnimationFrameMs: 2100 } } }),
    );
    const contentHash = computeGameWorkspaceContentHash(projectRoot);
    ledger.upsert({
      jobId: "job-web-1",
      kind: "playtest_verify",
      status: "completed",
      cacheKey: computeGameJobCacheKey({
        kind: "playtest_verify",
        workspaceRevision: 1,
        contentHash,
        engineId: "web_h5",
      }),
      workspaceRevision: 1,
      contentHash,
      engineId: "web_h5",
      artifacts: [
        {
          relativePath: path.join(capDir, "capture-manifest.json"),
          sha256: sha256Buffer(manifestBuf),
          bytes: manifestBuf.length,
          kind: "capture_manifest",
        },
      ],
      summary: "ok",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const advisories = getGameAdvisories({ projectRoot });
    const advCodes = new Set(advisories.map((a) => a.code));
    expect(advCodes.has("missing_hitbox_overlay_evidence")).toBe(true);
    expect(advCodes.has("container_compat_unverified")).toBe(true);
    expect(advCodes.has("slow_first_frame")).toBe(true);

    const srv = createGameMcpServer({ repoRoot: REPO_ROOT, dataRoot: makeTmpDir("af-adv-data-") });
    const client = new Client({ name: "webh5-adv-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([srv.server.connect(st), client.connect(ct)]);
    try {
      const lint = parseToolJson(
        await client.callTool({
          name: "game_verify",
          arguments: { projectId: "p-adv", projectDir: projectRoot, check: "workspace_lint" },
        }),
      );
      expect(lint.engineId).toBe("web_h5");
      expect(Array.isArray(lint.advisories)).toBe(true);
    } finally {
      await client.close();
      await srv.server.close();
    }
  });
});
