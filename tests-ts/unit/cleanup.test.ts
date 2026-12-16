import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CleanableRenderer,
  cleanupProjectBuild,
  clearCache,
} from "../../video/core/cleanup.js";
import { sha256String } from "../../video/core/hash.js";
import { VideoWorkspace } from "../../video/core/workspace.js";
import { ROLE_TOOL_ALLOWLIST } from "../../video/mcp/policy.js";
import { createVideoMcpServer } from "../../video/mcp/server.js";
import { createControlPlaneServer } from "../../video/server/app.js";

const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "videocreator-cleanup-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filename: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, content);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    const resolved = path.resolve(dir);
    if (path.dirname(resolved) !== tempRoot) throw new Error(`Unexpected fixture path: ${dir}`);
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

function makeStubRenderer(options: { active?: boolean; memoryEntries?: number } = {}) {
  let cleared = 0;
  const renderer: CleanableRenderer = {
    hasActiveRenderJobs: () => options.active === true,
    clearBundleCache: () => {
      if (options.active) throw new Error("Active render job");
      cleared += 1;
      return { clearedMemoryEntries: options.memoryEntries ?? 2 };
    },
  };
  return { renderer, getClearCalls: () => cleared };
}

describe("clearCache", () => {
  it("supports dryRun and cleans Webpack & Remotion bundle caches while protecting presets and tools", () => {
    const fakeRepo = makeTempDir("vc-cache-repo-");
    const fakeData = path.join(fakeRepo, ".local", "video-platform");
    const webpackPack = path.join(
      fakeRepo,
      "node_modules",
      ".cache",
      "webpack",
      "bucket-a",
      "0.pack",
    );
    const vitestFile = path.join(fakeRepo, "node_modules", ".cache", ".vitest-cache", "state.json");
    const bundleFile = path.join(fakeData, ".bundles", "hash-1", "bundle.js");
    const workerRunFile = path.join(fakeData, "runs", "run-1", "worker.log");
    const protectedPreset = path.join(fakeRepo, "presets", "keep.txt");
    const protectedTool = path.join(fakeRepo, ".local", "media-tools", "sox.exe");

    writeFile(webpackPack, Buffer.alloc(1024, 1));
    writeFile(vitestFile, Buffer.alloc(256, 2));
    writeFile(bundleFile, Buffer.alloc(512, 3));
    writeFile(workerRunFile, Buffer.alloc(128, 4));
    writeFile(protectedPreset, "keep-preset");
    writeFile(protectedTool, "keep-tool");

    const stub = makeStubRenderer({ memoryEntries: 3 });

    // Dry run measures exact bytes without mutating disk or memory bundles
    const dry = clearCache(
      { repoRoot: fakeRepo, dataRoot: fakeData, renderer: stub.renderer },
      { dryRun: true },
    );
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.freedBytes).toBe(1024 + 512);
    expect(dry.removedFiles).toBe(2);
    expect(dry.clearedMemoryBundleEntries).toBe(0);
    expect(stub.getClearCalls()).toBe(0);
    expect(fs.existsSync(webpackPack)).toBe(true);
    expect(fs.existsSync(bundleFile)).toBe(true);

    // Real default cleanup removes webpack + bundles, keeps vitest/runs/presets/tools
    const real = clearCache({ repoRoot: fakeRepo, dataRoot: fakeData, renderer: stub.renderer });
    expect(real.dryRun).toBe(false);
    expect(real.freedBytes).toBe(1024 + 512);
    expect(real.clearedMemoryBundleEntries).toBe(3);
    expect(stub.getClearCalls()).toBe(1);
    expect(fs.existsSync(webpackPack)).toBe(false);
    expect(fs.existsSync(bundleFile)).toBe(false);
    expect(fs.existsSync(vitestFile)).toBe(true);
    expect(fs.existsSync(workerRunFile)).toBe(true);
    expect(fs.existsSync(protectedPreset)).toBe(true);
    expect(fs.existsSync(protectedTool)).toBe(true);

    // Opt-in vitest + workerRuns cleanup
    const extra = clearCache(
      { repoRoot: fakeRepo, dataRoot: fakeData, renderer: stub.renderer },
      { webpackCache: false, remotionBundles: false, vitestCache: true, workerRuns: true },
    );
    expect(extra.freedBytes).toBe(256 + 128);
    expect(fs.existsSync(vitestFile)).toBe(false);
    expect(fs.existsSync(workerRunFile)).toBe(false);
    expect(fs.existsSync(protectedPreset)).toBe(true);
    expect(fs.existsSync(protectedTool)).toBe(true);
  });

  it("skips Remotion bundle cleanup safely when a render job is active", () => {
    const fakeRepo = makeTempDir("vc-cache-active-");
    const fakeData = path.join(fakeRepo, ".local", "video-platform");
    const bundleFile = path.join(fakeData, ".bundles", "active-hash", "bundle.js");
    writeFile(bundleFile, "bundle");

    const stub = makeStubRenderer({ active: true });
    const report = clearCache(
      { repoRoot: fakeRepo, dataRoot: fakeData, renderer: stub.renderer },
      { webpackCache: false, remotionBundles: true },
    );
    expect(report.removedFiles).toBe(0);
    expect(report.skipped).toEqual([
      expect.objectContaining({
        target: ".bundles",
        reason: expect.stringContaining("Active render"),
      }),
    ]);
    expect(fs.existsSync(bundleFile)).toBe(true);
  });
});

describe("cleanupProjectBuild", () => {
  function seedCompletedProject() {
    const fakeRepo = makeTempDir("vc-proj-repo-");
    const fakeData = path.join(fakeRepo, ".local", "video-platform");
    const ws = new VideoWorkspace(fakeData);
    const created = ws.createProject({
      id: "demo-clean",
      name: "Cleanup Demo",
      templateId: "tpl-product-promo",
    });

    // Add 1 referenced asset + 1 unreferenced asset
    const refAsset = ws.writeAssetBuffer(created.id, Buffer.from("ref-bytes"), {
      id: "bg-audio",
      kind: "audio",
      filename: "bg.wav",
    });
    const unusedAsset = ws.writeAssetBuffer(created.id, Buffer.from("unused-asset-bytes"), {
      id: "orphan-img",
      kind: "image",
      filename: "orphan.png",
    });
    const updatedSb = ws.updateStoryboard(created.id, {
      ...refAsset.project.storyboard,
      backgroundAudioAssetId: "bg-audio",
    });

    const { projectDir } = ws.getProjectPaths(created.id);
    // Disposable build artifacts
    writeFile(path.join(projectDir, ".tmp", "scratch.txt"), Buffer.alloc(100, 1));
    writeFile(path.join(projectDir, ".cache", "meta.json"), Buffer.alloc(80, 2));
    writeFile(path.join(projectDir, "renders", "shots", "intro.mp4"), Buffer.alloc(300, 3));
    writeFile(path.join(projectDir, "renders", "stills", "intro-0.png"), Buffer.alloc(200, 4));
    writeFile(path.join(projectDir, "renders", "intro.video-only.mp4"), Buffer.alloc(150, 5));
    writeFile(path.join(projectDir, "renders", "final-old.mp4"), Buffer.alloc(400, 6));
    writeFile(path.join(projectDir, "comparisons", "cmp-1.png"), Buffer.alloc(120, 7));

    // Protected deliverables
    const latestFinal = path.join(projectDir, "renders", "final-latest.mp4");
    const reportArchivedFinal = path.join(projectDir, "renders", "final-archived-large.mp4");
    writeFile(latestFinal, Buffer.alloc(500, 8));
    writeFile(reportArchivedFinal, Buffer.alloc(600, 9));

    const now = new Date().toISOString();
    const dummyHash = sha256String("artifact");
    ws.recordShotRender(created.id, {
      renderId: "r_shot",
      kind: "shot_preview",
      shotId: updatedSb.storyboard.shots[0]!.id,
      relativePath: "renders/shots/intro.mp4",
      sha256: dummyHash,
      bytes: 300,
      durationMs: 50,
      cacheHit: false,
      inputHash: dummyHash,
      width: 1280,
      height: 720,
      fps: 30,
      createdAt: now,
    });
    ws.recordShotStill(created.id, {
      renderId: "r_still",
      kind: "shot_still",
      shotId: updatedSb.storyboard.shots[0]!.id,
      frame: 0,
      relativePath: "renders/stills/intro-0.png",
      sha256: dummyHash,
      bytes: 200,
      durationMs: 20,
      cacheHit: false,
      inputHash: dummyHash,
      width: 1280,
      height: 720,
      fps: 30,
      createdAt: now,
    });
    ws.recordFinalRender(created.id, {
      renderId: "r_final",
      kind: "final",
      relativePath: "renders/final-latest.mp4",
      sha256: dummyHash,
      bytes: 500,
      durationMs: 100,
      cacheHit: false,
      inputHash: dummyHash,
      width: 1920,
      height: 1080,
      fps: 30,
      createdAt: now,
    });
    const tokens = {
      width: 1280,
      height: 720,
      aspectRatio: "16:9",
      dominantColors: ["#0F172A", "#38BDF8"],
      suggestedBackgroundHex: "#0F172A",
      suggestedAccentHex: "#38BDF8",
      polarity: "dark" as const,
      meanLuma: 32,
      contrastScore: 60,
      compositionGrid3x3: [10, 20, 10, 20, 100, 20, 10, 20, 10],
      focalRegion: "center" as const,
    };
    ws.recordComparison(created.id, {
      comparisonId: "cmp_1",
      projectId: created.id,
      shotId: updatedSb.storyboard.shots[0]!.id,
      referenceId: "ref_1",
      frame: 0,
      renderedStillRelativePath: "renders/stills/intro-0.png",
      referenceImageRelativePath: "references/ref_1.png",
      comparisonImageRelativePath: "comparisons/cmp-1.png",
      renderedTokens: tokens,
      referenceTokens: tokens,
      metrics: {
        colorHarmonyScore: 92,
        lumaDelta: 1,
        contrastDelta: 1,
        layoutSimilarity: 90,
        overallAlignmentHint: "strong",
        advisoryNote: "Fixture alignment ok",
      },
      createdAt: now,
    });

    // Latest report referencing an in-place large final render
    writeFile(
      path.join(projectDir, "reports", "latest.json"),
      JSON.stringify({ reportId: "report_001" }),
    );
    writeFile(
      path.join(projectDir, "reports", "report_001", "report.json"),
      JSON.stringify({
        artifacts: [{ name: "final.mp4", relativePath: "renders/final-archived-large.mp4" }],
      }),
    );

    // Fake global webpack + bundle cache
    writeFile(
      path.join(fakeRepo, "node_modules", ".cache", "webpack", "b1", "0.pack"),
      Buffer.alloc(250, 10),
    );
    writeFile(path.join(fakeData, ".bundles", "h1", "bundle.js"), Buffer.alloc(150, 11));

    // Mark project qc_passed without bumping revision
    const loaded = ws.loadProject(created.id);
    const saved = ws.saveProject({ ...loaded, status: "qc_passed" }, false);
    return {
      fakeRepo,
      fakeData,
      ws,
      projectDir,
      projectId: created.id,
      beforeRevision: saved.revision,
      beforeContentHash: saved.contentHash,
      unusedAssetId: unusedAsset.asset.id,
      latestFinal,
      reportArchivedFinal,
    };
  }

  it("cleans build artifacts while strictly preserving latestFinalRender, report artifacts, and qc_passed validity", () => {
    const env = seedCompletedProject();
    const stub = makeStubRenderer({ memoryEntries: 1 });

    // Dry run must not mutate anything
    const dry = cleanupProjectBuild(
      { workspace: env.ws, repoRoot: env.fakeRepo, renderer: stub.renderer },
      env.projectId,
      { dryRun: true },
    );
    expect(dry.dryRun).toBe(true);
    expect(dry.freedBytes).toBe(100 + 80 + 300 + 200 + 150 + 400 + 250 + 150);
    expect(dry.preservedPaths).toContain("renders/final-latest.mp4");
    expect(dry.preservedPaths).toContain("renders/final-archived-large.mp4");
    expect(fs.existsSync(path.join(env.projectDir, "renders", "final-old.mp4"))).toBe(true);

    // Real default cleanup
    const real = cleanupProjectBuild(
      { workspace: env.ws, repoRoot: env.fakeRepo, renderer: stub.renderer },
      env.projectId,
    );
    expect(real.dryRun).toBe(false);
    expect(real.freedBytes).toBe(dry.freedBytes);
    expect(real.stateUpdated).toBe(true);
    expect(real.clearedMemoryBundleEntries).toBe(1);

    // Disposable build artifacts removed
    expect(fs.existsSync(path.join(env.projectDir, ".tmp"))).toBe(false);
    expect(fs.existsSync(path.join(env.projectDir, ".cache"))).toBe(false);
    expect(fs.existsSync(path.join(env.projectDir, "renders", "shots", "intro.mp4"))).toBe(false);
    expect(fs.existsSync(path.join(env.projectDir, "renders", "stills", "intro-0.png"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(env.projectDir, "renders", "intro.video-only.mp4"))).toBe(false);
    expect(fs.existsSync(path.join(env.projectDir, "renders", "final-old.mp4"))).toBe(false);

    // Deliverables and state invariants preserved
    expect(fs.existsSync(env.latestFinal)).toBe(true);
    expect(fs.existsSync(env.reportArchivedFinal)).toBe(true);
    expect(fs.existsSync(path.join(env.projectDir, "comparisons", "cmp-1.png"))).toBe(true);

    const after = env.ws.loadProject(env.projectId);
    expect(after.status).toBe("qc_passed");
    expect(after.revision).toBe(env.beforeRevision);
    expect(after.contentHash).toBe(env.beforeContentHash);
    expect(env.ws.computeLiveContentHash(env.projectId)).toBe(env.beforeContentHash);
    expect(after.shotRenders).toEqual({});
    expect(after.shotStills).toEqual({});
    expect(after.latestFinalRender?.relativePath).toBe("renders/final-latest.mp4");
    expect(after.assets).toHaveLength(2);

    // Optional comparisons + unusedAssets cleanup
    const optDry = cleanupProjectBuild(
      { workspace: env.ws, repoRoot: env.fakeRepo, renderer: stub.renderer },
      env.projectId,
      {
        tempFiles: false,
        shotPreviews: false,
        shotStills: false,
        supersededFinalRenders: false,
        remotionBundles: false,
        webpackCache: false,
        comparisons: true,
        unusedAssets: true,
        dryRun: true,
      },
    );
    expect(optDry.removedAssetIds).toEqual([env.unusedAssetId]);
    expect(optDry.freedBytes).toBe(120 + Buffer.byteLength("unused-asset-bytes"));

    const optReal = cleanupProjectBuild(
      { workspace: env.ws, repoRoot: env.fakeRepo, renderer: stub.renderer },
      env.projectId,
      {
        tempFiles: false,
        shotPreviews: false,
        shotStills: false,
        supersededFinalRenders: false,
        remotionBundles: false,
        webpackCache: false,
        comparisons: true,
        unusedAssets: true,
      },
    );
    expect(optReal.removedAssetIds).toEqual([env.unusedAssetId]);
    expect(fs.existsSync(path.join(env.projectDir, "comparisons", "cmp-1.png"))).toBe(false);
    const finalState = env.ws.loadProject(env.projectId);
    expect(finalState.comparisons).toEqual([]);
    expect(finalState.assets.map((a) => a.id)).toEqual(["bg-audio"]);
  });

  it("refuses project cleanup while a render job is active for that project", () => {
    const env = seedCompletedProject();
    const stub = makeStubRenderer({ active: true });
    expect(() =>
      cleanupProjectBuild(
        { workspace: env.ws, repoRoot: env.fakeRepo, renderer: stub.renderer },
        env.projectId,
      ),
    ).toThrow(/queued or running/);
  });

  it("exposes clear_cache, cleanup_project_build, and build_report(cleanupBuild=true) via MCP and HTTP with role boundaries", async () => {
    const fakeRepo = makeTempDir("vc-mcp-cleanup-repo-");
    const fakeData = path.join(fakeRepo, ".local", "video-platform");
    const pluginsConfigPath = path.join(fakeRepo, "plugins.json");
    writeFile(
      path.join(fakeRepo, "node_modules", ".cache", "webpack", "w1", "0.pack"),
      Buffer.alloc(320, 1),
    );
    writeFile(path.join(fakeData, ".bundles", "b1", "bundle.js"), Buffer.alloc(180, 2));

    // Role allowlist boundary: only external_brain may run cleanup tools
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("clear_cache");
    expect(ROLE_TOOL_ALLOWLIST.external_brain).toContain("cleanup_project_build");
    for (const role of ["director", "template_filler", "shot_coder", "visual_reviewer"] as const) {
      expect(ROLE_TOOL_ALLOWLIST[role]).not.toContain("clear_cache");
      expect(ROLE_TOOL_ALLOWLIST[role]).not.toContain("cleanup_project_build");
    }

    const created = createVideoMcpServer({
      role: "external_brain",
      dataRoot: fakeData,
      repoRoot: fakeRepo,
      pluginsConfigPath,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await created.server.connect(serverTransport);
    const client = new Client({ name: "cleanup-mcp-test", version: "1.0.0" });
    await client.connect(clientTransport);

    try {
      await client.callTool({
        name: "create_project",
        arguments: { id: "mcp-clean", name: "MCP Clean", templateId: "tpl-product-promo" },
      });
      const { projectDir } = created.workspace.getProjectPaths("mcp-clean");
      writeFile(path.join(projectDir, "renders", "stills", "intro-0.png"), Buffer.alloc(140, 3));

      const cacheDry = await client.callTool({
        name: "clear_cache",
        arguments: { dryRun: true },
      });
      expect(cacheDry.isError).not.toBe(true);
      expect(JSON.parse((cacheDry.content as Array<{ text: string }>)[0]!.text).freedBytes).toBe(
        500,
      );

      const built = await client.callTool({
        name: "build_report",
        arguments: { projectId: "mcp-clean", cleanupBuild: true },
      });
      expect(built.isError).not.toBe(true);
      const builtJson = JSON.parse((built.content as Array<{ text: string }>)[0]!.text) as {
        reportId: string;
        buildCleanup?: { freedBytes: number; scope: string };
      };
      expect(builtJson.reportId).toMatch(/^report_/);
      expect(builtJson.buildCleanup?.scope).toBe("project_build");
      expect(builtJson.buildCleanup?.freedBytes).toBe(640);
      expect(fs.existsSync(path.join(projectDir, "renders", "stills", "intro-0.png"))).toBe(false);

      // Report must remain valid right after cleanup
      const shown = await client.callTool({
        name: "show_report",
        arguments: { projectId: "mcp-clean" },
      });
      expect(shown.isError).not.toBe(true);
      const shownJson = JSON.parse((shown.content as Array<{ text: string }>)[0]!.text) as {
        validForCurrentProject: boolean;
      };
      expect(shownJson.validForCurrentProject).toBe(true);
    } finally {
      await client.close();
      await created.server.close();
    }

    // HTTP Control Plane endpoints
    writeFile(
      path.join(fakeRepo, "node_modules", ".cache", "webpack", "http-w", "0.pack"),
      Buffer.alloc(220, 4),
    );
    const cp = createControlPlaneServer({
      repoRoot: fakeRepo,
      dataRoot: fakeData,
      pluginsConfigPath,
      port: 0,
    });
    const baseUrl = await cp.listen();
    try {
      const { projectDir } = cp.workspace.getProjectPaths("mcp-clean");
      writeFile(path.join(projectDir, "renders", "shots", "intro.mp4"), Buffer.alloc(110, 5));

      const cleanupRes = await fetch(`${baseUrl}/api/projects/mcp-clean/cleanup-build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: false, webpackCache: false }),
      });
      expect(cleanupRes.status).toBe(200);
      const cleanupJson = (await cleanupRes.json()) as { freedBytes: number; scope: string };
      expect(cleanupJson.scope).toBe("project_build");
      expect(cleanupJson.freedBytes).toBe(110);

      const cacheRes = await fetch(`${baseUrl}/api/cache/clear`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: false }),
      });
      expect(cacheRes.status).toBe(200);
      const cacheJson = (await cacheRes.json()) as { freedBytes: number; scope: string };
      expect(cacheJson.scope).toBe("cache");
      expect(cacheJson.freedBytes).toBe(220);

      writeFile(path.join(projectDir, ".tmp", "after-report.tmp"), Buffer.alloc(50, 6));
      const reportRes = await fetch(`${baseUrl}/api/projects/mcp-clean/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cleanupBuild: true }),
      });
      expect(reportRes.status).toBe(200);
      const reportJson = (await reportRes.json()) as {
        report: { reportId: string };
        buildCleanup?: { freedBytes: number };
      };
      expect(reportJson.report.reportId).toMatch(/^report_/);
      expect(reportJson.buildCleanup?.freedBytes).toBe(50);
    } finally {
      await cp.close();
    }
  });
});
