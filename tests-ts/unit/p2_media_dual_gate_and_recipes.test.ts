import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  StoryboardSchema,
  VisualReviewReportSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { sha256File } from "../../domains/video/src/shared/hash.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  extractTripleReviewSheets,
  measureCrossShotStyleDrift,
  QcVerifier,
} from "../../domains/video/src/video-code/qc.js";
import { ReportBuilder } from "../../domains/video/src/video-code/report.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-p2-mv-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function makeThreeShotCliffVideo(filepath: string): void {
  // Shot 1 (0..2s): rich textured testsrc2; Shot 2 (2..4s): rich textured testsrc2; Shot 3 (4..6s): flat gray solid (simulates AI->flat SVG cliff!)
  const res = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x320:rate=24:duration=2",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x320:rate=24:duration=2",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x808080:s=320x320:r=24:d=2",
      "-filter_complex",
      "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map",
      "[v]",
      "-pix_fmt",
      "yuv420p",
      filepath,
    ],
    { windowsHide: true },
  );
  if (res.status !== 0) throw new Error(`ffmpeg concat failed: ${res.stderr?.toString()}`);
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P2 Dual-Track Acceptance, Cross-Shot Style Drift, Triple Review Sheets & 4 Recipes", () => {
  it("loads all 4 built-in recipe blueprints via media_catalog(action='recipes')", async () => {
    const dir = makeTempDir("vc-p2-recipes-");
    const cfgFile = path.join(dir, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, "resources/registry/agentforge.resources.json"), cfgFile);
    const { server } = createMediaMcpServer({
      repoRoot,
      dataRoot: path.join(dir, "data"),
      legacyPluginsConfigPath: cfgFile,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p2-test", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const listRes = await client.callTool({
        name: "media_catalog",
        arguments: { action: "recipes" },
      });
      const listData = JSON.parse(
        (listRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? "{}",
      ) as { recipes: Array<{ id: string }> };
      expect(listData.recipes.map((r) => r.id).sort()).toEqual([
        "anime-cinematic-beat-mv",
        "kinetic-cyber-typography-mv",
        "procedural-data-editorial",
        "procedural-shadowbox-story",
      ]);

      const detailRes = await client.callTool({
        name: "media_catalog",
        arguments: { action: "recipes", recipeId: "anime-cinematic-beat-mv" },
      });
      const detailData = JSON.parse(
        (detailRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? "{}",
      ) as { recipe: { audioMasteringMode: string; lutId: string; lookPreset: string } };
      expect(detailData.recipe.audioMasteringMode).toBe("music_preserve");
      expect(detailData.recipe.lutId).toBe("film-print");
      expect(detailData.recipe.lookPreset).toBe("film_warm");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("detects cross-shot style drift cliffs, generates triple review sheets, and enforces dual-track deliveryGateStatus", () => {
    const dir = makeTempDir("vc-p2-gate-");
    const workspace = new VideoWorkspace(path.join(dir, "data"));
    const projDir = path.join(dir, "proj");
    const proj = workspace.createProject({
      id: "mv-p2-gate",
      name: "P2 Gate MV",
      category: "music_video",
      fps: 24,
      projectDir: projDir,
    });
    const sb = StoryboardSchema.parse({
      ...proj.storyboard,
      width: 320,
      height: 320,
      fps: 24,
      musicSections: [
        { id: "sec-1", role: "verse", startFrame: 0, endFrame: 96, targetEnergy: 3 },
        { id: "sec-2", role: "drop", startFrame: 96, endFrame: 144, targetEnergy: 5 },
      ],
      shots: [
        {
          id: "s1",
          title: "A",
          durationInFrames: 48,
          kind: "custom",
          customFile: "shots/s1.tsx",
          transition: "cut",
          props: {},
        },
        {
          id: "s2",
          title: "B",
          durationInFrames: 48,
          kind: "custom",
          customFile: "shots/s2.tsx",
          transition: "cut",
          props: {},
        },
        {
          id: "s3",
          title: "C",
          durationInFrames: 48,
          kind: "custom",
          customFile: "shots/s3.tsx",
          transition: "cut",
          beatIntent: "payoff",
          props: {},
        },
      ],
    });
    workspace.updateStoryboard(proj.id, sb);

    const videoPath = path.join(dir, "cliff.mp4");
    makeThreeShotCliffVideo(videoPath);

    // 1. Style drift catches the flat gray cliff shot s3!
    const drift = measureCrossShotStyleDrift(videoPath, sb, 6.0)!;
    expect(drift.sampledShotIds).toEqual(["s1", "s2", "s3"]);
    expect(drift.outlierShotIds).toContain("s3");
    expect(drift.passed).toBe(false);

    // 2. Triple review sheets extract all 3 PNGs cleanly
    const sheetsDir = path.join(dir, "sheets");
    const sheets = extractTripleReviewSheets(videoPath, sheetsDir, sb, 6.0);
    expect(
      fs.existsSync(path.join(sheetsDir, path.basename(sheets.openingStripRelativePath!))),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(sheetsDir, path.basename(sheets.continuitySheetRelativePath!))),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(sheetsDir, path.basename(sheets.dropClimaxStripRelativePath!))),
    ).toBe(true);

    // 3. Machine QC passes -> Report with NO visual review MUST be pending_visual_review (NEVER delivery_approved!)
    const rendersDir = path.join(projDir, "renders");
    fs.mkdirSync(rendersDir, { recursive: true });
    const finalRel = "renders/final-p2.mp4";
    const finalAbs = path.join(projDir, finalRel);
    fs.copyFileSync(videoPath, finalAbs);
    const { sha256: finalSha, bytes: finalBytes } = sha256File(finalAbs);
    workspace.recordFinalRender(proj.id, {
      renderId: "render-p2",
      kind: "final",
      relativePath: finalRel,
      sha256: finalSha,
      bytes: finalBytes,
      durationMs: 1000,
      cacheHit: false,
      inputHash: finalSha,
      width: 320,
      height: 320,
      fps: 24,
      createdAt: new Date().toISOString(),
    });
    const current = workspace.loadProject(proj.id);
    const qcVerifier = new QcVerifier(workspace);
    const qc = qcVerifier.verifyProject(proj.id, {
      requireAudio: false,
      includeTripleSheets: true,
    });
    expect(qc.state).toBe("passed");
    expect(qc.crossShotStyleDrift?.outlierShotIds).toContain("s3");
    expect(qc.tripleReviewSheets?.openingStripRelativePath).toBeTruthy();

    // Update latest.json/project pointer as if rendered so report picks up latestQc
    const reportBuilder = new ReportBuilder(workspace);
    const pendingReport = reportBuilder.buildReport(proj.id);
    expect(pendingReport.recordedState).toBe("passed");
    expect(pendingReport.deliveryGateStatus).toBe("pending_visual_review");
    const pendingMd = fs.readFileSync(
      path.join(projDir, pendingReport.reportMarkdownRelativePath),
      "utf8",
    );
    expect(pendingMd).toContain("PENDING VISUAL REVIEW");
    expect(pendingReport.reviewSheets?.openingStripRelativePath).toBeTruthy();

    // 4. Visual review with axis < 6 marks visual_review_failed
    const liveHash = workspace.computeLiveContentHash(proj.id);
    workspace.saveVisualReview(
      proj.id,
      VisualReviewReportSchema.parse({
        reviewId: "rev-low",
        projectId: current.id,
        reviewScope: "final",
        round: 1,
        reviewerExecutor: "external_brain",
        contentHash: liveHash,
        verdict: "approve",
        aestheticScorecard: {
          openingHook: 8,
          compositionDepth: 7,
          identityCohesion: 4, // below floor!
          motionBeatEnergy: 8,
          typographyIntegration: 7,
          lightingFinish: 7,
        },
        summary: "Good hook but character drifted in shot 3.",
        issues: [],
        affectedShotIds: ["s3"],
        createdAt: new Date().toISOString(),
      }),
    );
    const failedReport = reportBuilder.buildReport(proj.id);
    expect(failedReport.deliveryGateStatus).toBe("visual_review_failed");
    expect(failedReport.aestheticScorecard?.passedFloor).toBe(false);
    expect(failedReport.aestheticScorecard?.minAxisScore).toBe(4);

    // 5. Visual review with all axes >= 6 unlocks delivery_approved!
    workspace.saveVisualReview(
      proj.id,
      VisualReviewReportSchema.parse({
        reviewId: "rev-ok",
        projectId: current.id,
        reviewScope: "final",
        round: 2,
        reviewerExecutor: "external_brain",
        contentHash: liveHash,
        verdict: "approve",
        aestheticScorecard: {
          openingHook: 8.5,
          compositionDepth: 8,
          identityCohesion: 8,
          motionBeatEnergy: 8.5,
          typographyIntegration: 8,
          lightingFinish: 8,
        },
        summary: "All 3 sheets inspected; cohesion, hook, and beat pacing pass.",
        issues: [],
        affectedShotIds: [],
        createdAt: new Date().toISOString(),
      }),
    );
    const approvedReport = reportBuilder.buildReport(proj.id);
    expect(approvedReport.deliveryGateStatus).toBe("delivery_approved");
    expect(approvedReport.aestheticScorecard?.passedFloor).toBe(true);
    expect(approvedReport.aestheticScorecard?.meanScore).toBeGreaterThanOrEqual(8);
  });
});
