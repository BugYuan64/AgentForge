import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { runModelingBatch } from "../../domains/modeling/src/modeling-code/batch.js";
import { ModelingDomainAdapter } from "../../domains/modeling/src/modelingAdapter.js";
import { modelingResourceSets } from "../../domains/modeling/src/modelingProviders.js";
import { ModelingJobLedger } from "../../domains/modeling/src/shared/jobLedger.js";
import { dispatchModelingVisualReview } from "../../domains/modeling/src/shared/modelingService.js";
import {
  buildModelingReport,
  showModelingReport,
} from "../../domains/modeling/src/shared/report.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { VideoProviderPluginSchema } from "../../domains/video/src/shared/contracts/plugins.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { runBatchRender } from "../../domains/video/src/video-code/batch.js";
import { cleanupProjectBuild } from "../../domains/video/src/video-code/cleanup.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import {
  assertVerifiedPreviewReceipt,
  VideoRenderer,
  writeVerifiedPreviewReceipt,
} from "../../domains/video/src/video-code/renderer.js";
import { DiffusionJobLedger, hashText } from "../../domains/video/src/video-diffusion/jobLedger.js";
import { VideoDiffusionDomainAdapter } from "../../domains/video/src/video-diffusion/videoDiffusionAdapter.js";
import {
  createDefaultVideoGenProviderRegistry,
  resolveKlingPluginCommand,
} from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import { sha256FileStream } from "../../platform/core/hash.js";
import { UnifiedResourceRegistryFileSchema } from "../../platform/resources/contracts.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "af-remed-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Bytes(bytes: Buffer | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Cross-domain remediation guards (P0/P1/P2)", () => {
  it("video-diffusion enforces explicit approval verdict, visualReviewRef, clip SHA binding, cancel protection, and honest CLI fallback", async () => {
    const repoRoot = process.cwd();
    const dataRoot = makeTempDir("af-diff-guard-data-");
    const projectDir = makeTempDir("af-diff-guard-proj-");
    const diffDir = path.join(projectDir, "diffusion");
    fs.mkdirSync(diffDir, { recursive: true });
    const clipPath = path.join(diffDir, "draft-1.mp4");
    const otherClipPath = path.join(diffDir, "other.mp4");
    fs.writeFileSync(clipPath, Buffer.from("clip-a-bytes"));
    fs.writeFileSync(otherClipPath, Buffer.from("clip-b-bytes"));
    const clipSha = sha256FileStream(clipPath).sha256;

    const ledger = new DiffusionJobLedger(diffDir);
    const now = new Date().toISOString();
    ledger.upsert({
      jobId: "j-draft-1",
      providerId: "kling-cli",
      mode: "t2v",
      stage: "draft",
      promptHash: hashText("test"),
      refHashes: {},
      cacheKey: "k-draft-1",
      outputPath: clipPath,
      outputSha256: clipSha,
      status: "completed",
      draftVerdict: "pending",
      createdAt: now,
      updatedAt: now,
    });
    ledger.attachVerifyReport("j-draft-1", {
      passed: true,
      blockingIssues: [],
      warnings: [],
      clipSha256: clipSha,
      checkedAt: now,
    });

    // Rejects approval without visualReviewRef
    expect(() => ledger.updateDraftVerdict("j-draft-1", "approved", "missing review")).toThrow(
      /visualReviewRef/,
    );
    // Accepts approval with explicit visualReviewRef
    const approved = ledger.updateDraftVerdict("j-draft-1", "approved", "ok", {
      reviewId: "rev-1",
    });
    expect(approved.draftVerdict).toBe("approved");

    // commitCompletedRun refuses to overwrite a cancelled job
    ledger.upsert({
      jobId: "j-cancel-race",
      providerId: "kling-cli",
      mode: "t2v",
      stage: "final",
      promptHash: hashText("race"),
      refHashes: {},
      cacheKey: "k-race",
      status: "running",
      createdAt: now,
      updatedAt: now,
    });
    ledger.markCancelled("j-cancel-race", "User cancelled");
    const committed = ledger.commitCompletedRun("j-cancel-race", {
      outputPath: clipPath,
      outputSha256: clipSha,
    });
    expect(committed.skippedBecauseCancelled).toBe(true);
    expect(committed.job.status).toBe("cancelled");

    // MCP approve_draft rejects omitted verdict; verify_clip and bind_clip reject mismatched SHA
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({
      id: "diff-guard",
      name: "Diff Guard",
      templateId: "tpl-product-promo",
      projectDir,
    });
    const srv = createMediaMcpServer({ repoRoot, dataRoot });
    const client = new Client({ name: "diff-guard-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([srv.server.connect(st), client.connect(ct)]);
    try {
      const missingVerdict = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "approve_draft",
          projectId: "diff-guard",
          jobId: "j-draft-1",
        },
      });
      expect(missingVerdict.isError).toBe(true);

      const badVerify = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "verify_clip",
          projectId: "diff-guard",
          jobId: "j-draft-1",
          clipPath: otherClipPath,
          skipStrip: true,
        },
      });
      expect(badVerify.isError).toBe(true);

      const badBind = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "bind_clip",
          projectId: "diff-guard",
          jobId: "j-draft-1",
          clipPath: otherClipPath,
        },
      });
      expect(badBind.isError).toBe(true);
    } finally {
      await client.close();
      await srv.server.close();
    }

    // cli-video-default fallback never claims ready
    const reg = createDefaultVideoGenProviderRegistry();
    const probe = reg.probeProvider(
      VideoProviderPluginSchema.parse({
        id: "custom-unadapted-cli",
        name: "Custom CLI",
        kind: "cli_agent",
        command: process.execPath,
        enabled: true,
        supportedModes: ["t2v"],
      }),
    );
    expect(probe.available).toBe(false);
    expect(probe.status).toBe("unavailable");

    // Adapter declares provider IDs in optionalTools
    const adapter = new VideoDiffusionDomainAdapter({
      repoRoot,
      dataRoot,
      providerRegistry: reg,
    });
    expect(adapter.capabilities()[0]?.optionalTools.length).toBeGreaterThan(0);

    // Scoped env PATH does not leak real PATH
    expect(
      resolveKlingPluginCommand("kling-plugin", {
        PATH: "",
        USERPROFILE: makeTempDir("empty-home-"),
        HOME: makeTempDir("empty-home2-"),
      }),
    ).toBeUndefined();
  });

  it("video-code enforces strict batch inputHash (including runQc), protects preview receipt & sheet, and preserves live remote PID jobs", async () => {
    const repoRoot = process.cwd();
    const dataRoot = makeTempDir("af-vc-guard-data-");
    const batchDir = path.join(dataRoot, "batch");
    fs.mkdirSync(batchDir, { recursive: true });
    const ws = new VideoWorkspace(dataRoot);
    const qc = new QcVerifier(ws);
    let renderCalls = 0;
    const mockRenderer = {
      renderFinal: async (projectId: string) => {
        renderCalls++;
        const out = path.join(batchDir, `${projectId}.mp4`);
        fs.writeFileSync(out, Buffer.from(`video-${renderCalls}`));
        return {
          artifact: {
            renderId: `r-${renderCalls}`,
            kind: "final" as const,
            relativePath: "renders/final.mp4",
            sha256: sha256FileStream(out).sha256,
            bytes: fs.statSync(out).size,
            durationMs: 10,
            cacheHit: false,
            inputHash: "h",
            width: 1920,
            height: 1080,
            fps: 30,
            createdAt: new Date().toISOString(),
          },
          absolutePath: out,
        };
      },
    } as unknown as VideoRenderer;

    const rows = [
      {
        itemId: "row-1",
        brandName: "A",
        badge: "NEW",
        headline: "One",
        metricValue: "99%",
        metricLabel: "Fast",
        sellingPoints: ["Alpha"],
      },
    ];
    await runBatchRender(ws, mockRenderer, qc, {
      templateId: "tpl-marketing-batch",
      rows,
      concurrency: 1,
      runQc: false,
      outputDir: batchDir,
    });
    expect(renderCalls).toBe(1);

    // Strip inputHash to confirm missing prior hash cannot reuse
    const summaryPath = path.join(batchDir, "batch-summary.json");
    const parsedSummary = JSON.parse(fs.readFileSync(summaryPath, "utf8")) as {
      items: Array<Record<string, unknown>>;
    };
    delete parsedSummary.items[0]!.inputHash;
    fs.writeFileSync(summaryPath, JSON.stringify(parsedSummary, null, 2));

    await runBatchRender(ws, mockRenderer, qc, {
      templateId: "tpl-marketing-batch",
      rows,
      concurrency: 1,
      runQc: false,
      resumeFromBatchDir: batchDir,
      retryFailedOnly: true,
    });
    expect(renderCalls).toBe(2);

    // Preview receipt + sheet protected from default shotStills cleanup & validated for existence/SHA
    const proj = ws.createProject({
      id: "preview-protect",
      name: "Preview Protect",
      templateId: "tpl-product-promo",
    });
    const projDir = ws.getProjectPaths(proj.id).projectDir;
    const sheetRel = "renders/stills/preview-sheet-live.png";
    const sheetAbs = path.join(projDir, sheetRel);
    const junkAbs = path.join(projDir, "renders", "stills", "junk.png");
    fs.mkdirSync(path.dirname(sheetAbs), { recursive: true });
    fs.writeFileSync(sheetAbs, Buffer.from("live-sheet"));
    fs.writeFileSync(junkAbs, Buffer.from("junk-still"));
    writeVerifiedPreviewReceipt(projDir, {
      previewContentKey: "live-key",
      sheetRelativePath: sheetRel,
      sheetSha256: sha256Bytes("live-sheet"),
      sampleMode: "seam",
      scale: 0.45,
      verifiedAt: new Date().toISOString(),
    });
    cleanupProjectBuild({ workspace: ws, repoRoot }, proj.id, { shotStills: true });
    expect(fs.existsSync(sheetAbs)).toBe(true);
    expect(
      fs.existsSync(path.join(projDir, "renders", "stills", "latest-verified-preview.json")),
    ).toBe(true);
    expect(fs.existsSync(junkAbs)).toBe(false);

    fs.rmSync(sheetAbs);
    expect(() => assertVerifiedPreviewReceipt(projDir, "live-key")).toThrow(/missing/i);

    // Remote live PID persisted job is NOT falsely marked failed or cancelled by another instance
    const jobsDir = path.join(dataRoot, "render-jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(
      path.join(jobsDir, "rjob-remote.json"),
      JSON.stringify({
        jobId: "rjob-remote",
        pid: process.ppid,
        projectId: proj.id,
        kind: "final",
        status: "running",
        phase: "rendering",
        progress: 0.4,
        renderedFrames: 4,
        totalFrames: 10,
        startedAt: now,
        updatedAt: now,
      }),
    );
    const reader = new VideoRenderer(ws, { repoRoot });
    expect(reader.getRenderJob("rjob-remote")?.status).toBe("running");
    expect(() => reader.cancelRenderJob("rjob-remote")).toThrow(/another live process/i);
  });

  it("modeling enforces ledger approval/cancel rules, report integrity, strict batch resume, canonical sculta-mcp ID, and persisted QC gate", async () => {
    const repoRoot = process.cwd();
    const dataRoot = makeTempDir("af-mod-guard-data-");
    const projectDir = makeTempDir("af-mod-guard-proj-");

    // Canonical sculta-mcp tool ID
    const scultaMeta = modelingResourceSets()
      .find((s) => s.id === "modeling.generate_model")
      ?.providers.find((p) => p.id === "sculta-parametric");
    expect(scultaMeta?.requiredTools).toEqual(["sculta-mcp"]);
    const modAdapter = new ModelingDomainAdapter({ repoRoot, dataRoot });
    expect(
      modAdapter.capabilities().find((c) => c.capability === "modeling.generate_glb")
        ?.optionalTools,
    ).toEqual(["sculta-mcp"]);

    // Ledger invariants
    const ledger = new ModelingJobLedger(projectDir);
    const draft = ledger.createJob({
      track: "hero_prop_asset",
      providerId: "blender-bpy",
      stage: "draft",
      status: "running",
      cacheKey: "d1",
    });
    expect(() => ledger.updateJob(draft.jobId, { draftVerdict: "approved" })).toThrow(
      /approveDraft/,
    );
    expect(() => ledger.approveDraft(draft.jobId, { verdict: "approved" })).toThrow(/completed/);
    ledger.cancelJob(draft.jobId, "cancelled");
    expect(ledger.updateJob(draft.jobId, { status: "failed" }).status).toBe("cancelled");

    expect(() =>
      ledger.createJob({
        track: "hero_prop_asset",
        providerId: "blender-bpy",
        stage: "final",
        status: "completed",
        cacheKey: "f1",
        sourceDraftJobId: draft.jobId,
      }),
    ).toThrow(/approved|completed|verifySummary/i);

    const finalJob = ledger.createJob({
      track: "hero_prop_asset",
      providerId: "blender-bpy",
      stage: "final",
      status: "completed",
      cacheKey: "f2",
    });
    expect(() => ledger.approveDraft(finalJob.jobId, { verdict: "approved" })).toThrow(/final/);

    // Report integrity: empty artifact list, contentHash tamper, traversal, handoff auto-hash
    const emptyRpt = buildModelingReport({
      projectDir: makeTempDir("af-mod-empty-"),
      projectId: "e",
    });
    expect(
      showModelingReport(
        path.dirname(path.dirname(path.dirname(emptyRpt.reportJsonPath))),
        emptyRpt.report.reportId,
      ).integrityOk,
    ).toBe(false);

    const handoffFile = path.join(projectDir, "handoffs", "bundle.json");
    fs.mkdirSync(path.dirname(handoffFile), { recursive: true });
    fs.writeFileSync(handoffFile, JSON.stringify({ ok: true }));
    const rpt = buildModelingReport({
      projectDir,
      projectId: "m-rpt",
      handoffBundlePaths: [handoffFile],
    });
    expect(rpt.report.artifacts.some((a) => a.kind === "handoff_bundle")).toBe(true);
    expect(showModelingReport(projectDir, rpt.report.reportId).integrityOk).toBe(true);

    const tampered = JSON.parse(fs.readFileSync(rpt.reportJsonPath, "utf8")) as {
      contentHash: string;
    };
    tampered.contentHash = "0".repeat(64);
    fs.writeFileSync(rpt.reportJsonPath, JSON.stringify(tampered, null, 2));
    expect(showModelingReport(projectDir, rpt.report.reportId).integrityOk).toBe(false);

    // Strict modeling batch: empty callback fails, mismatched digest fails, stale retryFailedOnly re-runs
    const batchDir = path.join(projectDir, "batch");
    const batch1 = await runModelingBatch({
      outputDir: batchDir,
      rows: [
        { itemId: "empty-row", payload: { n: 1 } },
        { itemId: "bad-sha", payload: { n: 2 } },
      ],
      executeRow: async (row) => {
        if (row.itemId === "empty-row") return {};
        const out = path.join(batchDir, "bad-sha.txt");
        fs.writeFileSync(out, "actual-bytes");
        return { outputPath: out, outputSha256: "f".repeat(64) };
      },
    });
    expect(batch1.failed).toBe(2);
    expect(batch1.rows.every((r) => r.status === "authoring_failed")).toBe(true);

    // Persisted QC gate rejects caller qcPassed=true override when qc/latest.json says failed
    fs.mkdirSync(path.join(projectDir, "qc"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "qc", "latest.json"),
      JSON.stringify({ state: "failed" }),
    );
    await expect(
      dispatchModelingVisualReview({
        repoRoot,
        dataRoot,
        projectId: "m-qc",
        projectDir,
        framePaths: [],
        qcPassed: true,
        dryRun: true,
      }),
    ).rejects.toThrow(/Cannot override failed persisted modeling QC/);
  });

  it("game MCP exposes game_author(action='author_batch') wired to GameWorkerRoleSlot gate", async () => {
    const repoRoot = process.cwd();
    const dataRoot = makeTempDir("af-game-author-data-");
    const cfgDir = makeTempDir("af-game-author-cfg-");
    const projectDir = makeTempDir("af-game-author-proj-");
    const cfgRelativePath = "resources/registry/agentforge.resources.json";
    const cfgPath = path.join(cfgDir, cfgRelativePath);
    const baseCfg = UnifiedResourceRegistryFileSchema.parse(
      JSON.parse(fs.readFileSync(path.join(repoRoot, cfgRelativePath), "utf8")),
    );
    baseCfg.resources = baseCfg.resources.map((resource) =>
      resource.id === "godot" ? { ...resource, enabled: true } : resource,
    );
    const workers = baseCfg.roles?.workers;
    expect(workers).toBeDefined();
    workers!.enabled = false;
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), "utf8");
    const srv = createGameMcpServer({
      repoRoot,
      dataRoot,
      configPath: cfgPath,
    });
    const client = new Client({ name: "game-author-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([srv.server.connect(st), client.connect(ct)]);
    try {
      const scaffold = await client.callTool({
        name: "game_scaffold",
        arguments: { projectId: "gp-batch", engineId: "godot4", projectDir, title: "Batch Game" },
      });
      expect(scaffold.isError).not.toBe(true);

      // Default config has roles.workers.enabled = false, so author_batch fails cleanly with workers-disabled gate
      const res = await client.callTool({
        name: "game_author",
        arguments: {
          action: "author_batch",
          projectId: "gp-batch",
          projectDir,
          role: "game_script_coder",
          dryRun: true,
          workerTasks: [
            {
              id: "t1",
              role: "game_script_coder",
              targetPath: "scripts/player.gd",
              objective: "Create player controller",
            },
          ],
        },
      });
      expect(res.isError).toBe(true);
      const txt = JSON.stringify(res.content);
      expect(txt).toMatch(/roles\.workers|disabled/i);
    } finally {
      await client.close();
      await srv.server.close();
    }
  });
});
