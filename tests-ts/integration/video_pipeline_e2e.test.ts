import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureUiPage } from "../../domains/media/src/image/capture.js";
import { syncAudioTimeline } from "../../domains/media/src/shared/audio.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import { parseCsvRows, runBatchRender } from "../../domains/media/src/video-code/batch.js";
import { writeCustomShot } from "../../domains/media/src/video-code/customShotSandbox.js";
import { QcVerifier } from "../../domains/media/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/media/src/video-code/renderer.js";
import { ReportBuilder } from "../../domains/media/src/video-code/report.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Stage 1 & Stage 3 real rendering, Playwright capture, QC, report, and batch E2E", () => {
  it("captures real UI via Playwright, syncs audio, renders single-shot + final MP4, passes QC, detects stale & tamper, and builds report", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    const renderer = new VideoRenderer(ws, { repoRoot: process.cwd() });
    const qc = new QcVerifier(ws);
    const reports = new ReportBuilder(ws);

    const project = ws.createProject({
      id: "e2e-promo",
      name: "E2E Promo",
      templateId: "tpl-product-promo",
    });

    // 1. Real Playwright UI capture from inline HTML
    const captured = await captureUiPage(ws, project.id, {
      assetId: "captured-ui",
      filename: "dashboard.png",
      width: 1280,
      height: 720,
      htmlContent: `<!doctype html><html><body style="margin:0;background:#0f172a;color:#f8fafc;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;"><div style="padding:40px 64px;border:2px solid #38bdf8;border-radius:16px;background:#1e293b;"><h1 style="margin:0 0 12px;font-size:44px;">VideoCreator Live Dashboard</h1><p style="margin:0;font-size:22px;color:#94a3b8;">Captured via Playwright Core</p></div></body></html>`,
    });
    expect(captured.asset.width).toBe(1280);
    expect(captured.asset.height).toBe(720);
    expect(fs.existsSync(captured.absolutePath)).toBe(true);

    // Attach captured UI asset to ui-showcase shot
    ws.setShotProps(project.id, "ui-showcase", {
      assetId: "captured-ui",
    });

    // 2. Sync audio timeline deterministically
    const synced = await syncAudioTimeline(ws, project.id, { paddingSec: 0.2 });
    expect(synced.syncedShots.length).toBe(3);

    // 3. Single-shot render preview + cache hit verification
    const firstShot = await renderer.renderShotPreview(project.id, "intro", {
      scale: 0.5,
      ensureAudioTrack: true,
    });
    expect(firstShot.artifact.cacheHit).toBe(false);
    expect(fs.existsSync(firstShot.absolutePath)).toBe(true);

    const cachedShot = await renderer.renderShotPreview(project.id, "intro", {
      scale: 0.5,
      ensureAudioTrack: true,
    });
    expect(cachedShot.artifact.cacheHit).toBe(true);
    expect(cachedShot.artifact.sha256).toBe(firstShot.artifact.sha256);

    // 4. Final full render
    const finalRender = await renderer.renderFinal(project.id, {
      scale: 0.5,
      ensureAudioTrack: true,
    });
    expect(fs.existsSync(finalRender.absolutePath)).toBe(true);
    expect(finalRender.artifact.bytes).toBeGreaterThan(10000);

    // 5. Real Machine QC (ffprobe + blackdetect + silencedetect + 3x2 contact sheet)
    const qcReport = qc.verifyProject(project.id);
    expect(qcReport.state, JSON.stringify(qcReport.checks, null, 2)).toBe("passed");
    expect(qcReport.probe.hasAudio).toBe(true);
    expect(qcReport.keyframeRelativePaths.length).toBe(6);
    const contactSheetAbs = path.join(
      ws.getProjectPaths(project.id).projectDir,
      qcReport.contactSheetRelativePath,
    );
    expect(fs.existsSync(contactSheetAbs)).toBe(true);
    expect(qcReport.unverifiedItems.length).toBeGreaterThan(0);

    // 6. Build & verify tamper-evident Report package
    const builtReport = reports.buildReport(project.id);
    expect(builtReport.recordedState).toBe("passed");
    expect(builtReport.validForCurrentProject).toBe(true);
    expect(builtReport.artifacts.length).toBeGreaterThanOrEqual(3);

    const shownOk = reports.showReport(project.id);
    expect(shownOk.effectiveState).toBe("passed");
    expect(shownOk.validForCurrentProject).toBe(true);

    // 7. Mutate project -> both QC and Report MUST become stale!
    ws.setShotProps(project.id, "intro", { headline: "Changed After QC" });
    const shownQcStale = qc.showQc(project.id);
    expect(shownQcStale.effectiveState).toBe("stale");
    expect(shownQcStale.validForCurrentProject).toBe(false);

    const shownReportStale = reports.showReport(project.id);
    expect(shownReportStale.effectiveState).toBe("stale");
    expect(shownReportStale.validForCurrentProject).toBe(false);
  }, 180000);

  it("renders a custom sandboxed TSX shot end-to-end via Remotion", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    const renderer = new VideoRenderer(ws, { repoRoot: process.cwd() });
    const qc = new QcVerifier(ws);

    ws.createProject({
      id: "custom-e2e",
      name: "Custom Shot E2E",
      storyboard: {
        schemaVersion: 1,
        title: "Custom Shot Video",
        category: "tech_explainer",
        theme: "obsidian-editorial",
        fps: 30,
        width: 1280,
        height: 720,
        shots: [
          {
            kind: "custom",
            id: "kinetic-badge",
            title: "Custom Kinetic Badge",
            customFile: "shots/kinetic-badge.tsx",
            durationInFrames: 45,
            transition: "fade",
            props: {},
          },
        ],
      },
    });

    const tsx = `import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame } from "remotion";

export const CustomShot: React.FC = () => {
  const frame = useCurrentFrame();
  const scale = interpolate(frame, [0, 20], [0.85, 1], { extrapolateRight: "clamp" });
  return (
    <AbsoluteFill style={{ backgroundColor: "#0B1120", alignItems: "center", justifyContent: "center", color: "#38BDF8", fontFamily: "sans-serif" }}>
      <div style={{ padding: "36px 56px", border: "3px solid #38BDF8", borderRadius: 20, scale: String(scale), fontSize: 54, fontWeight: 700 }}>
        CUSTOM SHOT SANDBOX
      </div>
    </AbsoluteFill>
  );
};
`;
    const writeRes = await writeCustomShot(ws, "custom-e2e", "kinetic-badge", tsx, {
      repoRoot: process.cwd(),
    });
    expect(writeRes.ok, writeRes.diagnostics.join("\n")).toBe(true);

    const rendered = await renderer.renderFinal("custom-e2e", {
      scale: 0.5,
      ensureAudioTrack: false,
    });
    expect(fs.existsSync(rendered.absolutePath)).toBe(true);

    const qcRes = qc.verifyProject("custom-e2e", { requireAudio: false });
    expect(qcRes.state, JSON.stringify(qcRes.checks, null, 2)).toBe("passed");
  }, 180000);

  it("executes batch_render from CSV with per-row failure isolation and real QC", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    const renderer = new VideoRenderer(ws, { repoRoot: process.cwd() });
    const qc = new QcVerifier(ws);

    const csv = [
      "brandName,badge,headline,metricValue,metricLabel,sellingPoints,ctaText",
      'VideoCreator,BATCH 01,"Launch Promo Variant A",10x,"Faster Renders","Deterministic;No glitches;Auto QC",Start Now',
      'VideoCreator,BATCH 02,"",5x,"Missing Headline Should Fail","Invalid row",Skip',
      'VideoCreator,BATCH 03,"Launch Promo Variant C",99%,"QC Pass Rate","Schema checked;Brand locked;Batch ready",Try Free',
    ].join("\n");

    const rows = parseCsvRows(csv);
    const summary = await runBatchRender(ws, renderer, qc, {
      templateId: "tpl-marketing-batch",
      rows,
      concurrency: 2,
      runQc: true,
      scale: 0.5,
    });

    expect(summary.total).toBe(3);
    expect(summary.succeeded).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.items[1]?.status).toBe("validation_failed");
    expect(summary.items[0]?.status).toBe("succeeded");
    expect(summary.items[2]?.status).toBe("succeeded");
    expect(fs.existsSync(summary.summaryJsonPath)).toBe(true);
    expect(fs.existsSync(summary.summaryMarkdownPath)).toBe(true);
  }, 240000);
});
