import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GodotWorkspaceDriver } from "../../domains/game/src/gameWorkspace.js";
import { createVerifyAndExportHandlers } from "../../domains/game/src/mcp/handlers/verifyAndExportHandlers.js";
import {
  evaluateGameApprovalPolicy,
  gameReviewProfile,
} from "../../domains/game/src/roleProfiles.js";
import { captureGameSheet } from "../../domains/game/src/shared/gameCapture.js";
import {
  analyzeGameCaptureFrame,
  detectFrozenCaptureStates,
  runGameQc,
  showGameQc,
} from "../../domains/game/src/shared/gameQc.js";
import {
  extractOpenFindingsFromGameReviewHistory,
  type GameStoredVisualReview,
} from "../../domains/game/src/shared/gameService.js";
import {
  type PlatformOpenFinding,
  type PlatformVisualReviewReport,
  PlatformVisualReviewReportSchema,
} from "../../platform/contracts/expertSlots.js";
import { CreationProjectSchema } from "../../platform/contracts/index.js";
import { runFfmpegSync } from "../../platform/drivers/ffmpegDriver.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeReport(
  overrides: Partial<PlatformVisualReviewReport> = {},
): PlatformVisualReviewReport {
  return PlatformVisualReviewReportSchema.parse({
    reviewId: "rev-b2",
    domain: "game",
    projectId: "proj-b2",
    round: 1,
    reviewerExecutor: "mock-reviewer",
    multimodalVerified: true,
    verdict: "approve",
    summary: "Looks clean",
    evidenceImagePaths: ["captures/boot.png"],
    gameScorecard: {
      figureGroundReadability: 8,
      hudSafeZones: 8,
      hitboxAlignment: 8,
      stateClarity: 8,
      visualCohesion: 8,
    },
    createdAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  });
}

function writeMinimalGodotProject(
  root: string,
  scriptBody = "extends Node\nvar initialized := false\nfunc _ready() -> void:\n\tinitialized = true\n",
): void {
  const driver = new GodotWorkspaceDriver(makeTmpDir("af-b2-wsdata-"));
  const project = CreationProjectSchema.parse({
    id: "proj-b2",
    name: "B2 Test",
    goal: "Game hardening B2",
    workspaceKinds: ["game"],
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
  });
  driver.ensureWorkspace(project, "main", root);
  fs.mkdirSync(path.join(root, "scenes"), { recursive: true });
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "scenes", "main.tscn"),
    '[gd_scene format=3]\n[node name="Main" type="Node2D"]\n',
    "utf8",
  );
  fs.writeFileSync(path.join(root, "scripts", "main.gd"), scriptBody, "utf8");
}

function writeHeaderOnlyPng(filePath: string, width = 64, height = 64): void {
  const buf = Buffer.alloc(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  fs.writeFileSync(filePath, buf);
}

function generateSolidPng(filePath: string, hexColor: string): boolean {
  try {
    const res = runFfmpegSync([
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${hexColor}:s=64x64:d=1`,
      "-frames:v",
      "1",
      filePath,
    ]);
    return res.status === 0 && fs.existsSync(filePath) && fs.statSync(filePath).size >= 64;
  } catch {
    return false;
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Game Domain Hardening Batch 2", () => {
  it("enforces all 6 evaluateGameApprovalPolicy rules including hitbox overlay cap and finding closure", () => {
    // Rule 1: graphics unavailable or 0 captures -> needs_brain_visual_review
    const r1 = evaluateGameApprovalPolicy(makeReport({ verdict: "approve" }), {
      graphicalSessionAvailable: false,
      captureCount: 0,
    });
    expect(r1.verdict).toBe("needs_brain_visual_review");
    expect(r1.multimodalVerified).toBe(false);
    expect(r1.issues.some((i) => i.category === "graphics_unavailable")).toBe(true);

    // Rule 2: qcPassed=false or headlessPassed=false -> revise
    const r2 = evaluateGameApprovalPolicy(makeReport({ verdict: "approve" }), {
      captureCount: 2,
      qcPassed: false,
    });
    expect(r2.verdict).toBe("revise");
    const r2b = evaluateGameApprovalPolicy(makeReport({ verdict: "approve" }), {
      captureCount: 2,
      headlessPassed: false,
    });
    expect(r2b.verdict).toBe("revise");

    // Rule 3: < 6 scorecard axis -> revise with axis name
    const r3 = evaluateGameApprovalPolicy(
      makeReport({
        verdict: "approve",
        gameScorecard: {
          figureGroundReadability: 5,
          hudSafeZones: 8,
          hitboxAlignment: 8,
          stateClarity: 8,
          visualCohesion: 8,
        },
      }),
      { captureCount: 2 },
    );
    expect(r3.verdict).toBe("revise");
    expect(r3.issues.some((i) => i.message.includes("figureGroundReadability"))).toBe(true);

    // Rule 4: openFindings require resolved+evidenceRef or waived+note; score-floor auto-closes when axes >= 6
    const openFindings: PlatformOpenFinding[] = [
      {
        findingId: "f_hud",
        targetId: "proj-b2",
        severity: "blocking",
        category: "style_fidelity",
        message: "HUD overlaps minimap",
        round: 1,
        source: "issue",
      },
      {
        findingId: "f_floor",
        targetId: "proj-b2",
        severity: "blocking",
        category: "style_fidelity",
        message: "Scores below 6/10 include visualCohesion.",
        round: 1,
        source: "issue",
      },
    ];
    const r4Blocked = evaluateGameApprovalPolicy(makeReport({ verdict: "approve" }), {
      captureCount: 2,
      openFindings,
    });
    expect(r4Blocked.verdict).toBe("revise");
    expect(r4Blocked.issues.some((i) => i.category === "continuity")).toBe(true);

    const r4Resolved = evaluateGameApprovalPolicy(
      makeReport({
        verdict: "approve",
        findingResolutions: [
          { findingId: "f_hud", status: "resolved", evidenceRef: "captures/hud_v2.png" },
        ],
      }),
      { captureCount: 2, openFindings },
    );
    expect(r4Resolved.verdict).toBe("approve");

    const r4Waived = evaluateGameApprovalPolicy(
      makeReport({
        verdict: "approve",
        findingResolutions: [
          { findingId: "f_hud", status: "waived", note: "Deferred to post-slice polish." },
        ],
      }),
      { captureCount: 2, openFindings },
    );
    expect(r4Waived.verdict).toBe("approve");

    // Rule 5: hitboxAlignment capped at 7 without overlay, preserved at 8 with overlay
    const r5NoOverlay = evaluateGameApprovalPolicy(makeReport({ verdict: "approve" }), {
      captureCount: 2,
      hasHitboxOverlay: false,
    });
    expect(r5NoOverlay.gameScorecard?.hitboxAlignment).toBe(7);
    expect(r5NoOverlay.domainAssessment?.hitboxBasis).toBe("visual_only");

    const r5WithOverlay = evaluateGameApprovalPolicy(makeReport({ verdict: "approve" }), {
      captureCount: 2,
      hasHitboxOverlay: true,
    });
    expect(r5WithOverlay.gameScorecard?.hitboxAlignment).toBe(8);
    expect(r5WithOverlay.domainAssessment?.hitboxBasis).toBe("hitbox_overlay");

    // gameReviewProfile.evaluateDomainVerdict also applies visual-only cap when no hitbox filename present
    const viaProfile = gameReviewProfile.evaluateDomainVerdict!(
      makeReport({ evidenceImagePaths: ["captures/boot.png"] }),
      {
        domain: "game",
        projectId: "proj-b2",
        round: 1,
        evidenceImages: [{ path: "captures/boot.png", kind: "keyframe" }],
        referenceImagePaths: [],
        styleFidelityChecks: [],
        previousIssues: [],
        openFindings: [],
        graphicalSessionAvailable: true,
      },
    );
    expect(viaProfile.gameScorecard?.hitboxAlignment).toBe(7);
    expect(viaProfile.domainAssessment?.hitboxBasis).toBe("visual_only");
  });

  it("checks header-only stubs softly, detects black/default-grey/frozen real PNGs via FFmpeg, and marks QC stale on edit", () => {
    const projectRoot = makeTmpDir("af-b2-qc-");
    writeMinimalGodotProject(projectRoot);
    const stubPng = path.join(projectRoot, "stub.png");
    writeHeaderOnlyPng(stubPng);

    const stubAnalysis = analyzeGameCaptureFrame(stubPng);
    expect(stubAnalysis.decoded).toBe(false);
    expect(stubAnalysis.skippedReason).toBe("header_only_stub");
    const stubQc = runGameQc({ projectId: "qc-stub", projectRoot, capturePaths: [stubPng] });
    expect(stubQc.state).toBe("passed");
    expect(stubQc.unverifiedItems).toContain("capture_pixel_health");

    const greyPng = path.join(projectRoot, "grey.png");
    const blackPng = path.join(projectRoot, "black.png");
    const amberPng = path.join(projectRoot, "amber.png");
    const amberCopyPng = path.join(projectRoot, "amber_copy.png");
    const tealPng = path.join(projectRoot, "teal.png");

    const hasFfmpeg =
      generateSolidPng(greyPng, "0x4d4d4d") &&
      generateSolidPng(blackPng, "0x000000") &&
      generateSolidPng(amberPng, "0xff9900") &&
      generateSolidPng(tealPng, "0x11aa99");
    if (!hasFfmpeg) return;
    fs.copyFileSync(amberPng, amberCopyPng);

    const greyAnalysis = analyzeGameCaptureFrame(greyPng);
    expect(greyAnalysis.decoded).toBe(true);
    expect(greyAnalysis.isDefaultGodotGrey).toBe(true);
    expect(runGameQc({ projectId: "qc-grey", projectRoot, capturePaths: [greyPng] }).state).toBe(
      "failed",
    );

    const blackAnalysis = analyzeGameCaptureFrame(blackPng);
    expect(blackAnalysis.decoded).toBe(true);
    expect(blackAnalysis.isNearBlack).toBe(true);
    expect(runGameQc({ projectId: "qc-black", projectRoot, capturePaths: [blackPng] }).state).toBe(
      "failed",
    );

    const amberAnalysis = analyzeGameCaptureFrame(amberPng);
    const amberCopyAnalysis = analyzeGameCaptureFrame(amberCopyPng);
    const tealAnalysis = analyzeGameCaptureFrame(tealPng);
    expect(
      detectFrozenCaptureStates([
        { label: "boot", path: amberPng, rgb64: amberAnalysis.rgb64 },
        { label: "moved", path: amberCopyPng, rgb64: amberCopyAnalysis.rgb64 },
      ]).alert,
    ).toBe(true);
    expect(
      detectFrozenCaptureStates([
        { label: "boot", path: amberPng, rgb64: amberAnalysis.rgb64 },
        { label: "moved", path: tealPng, rgb64: tealAnalysis.rgb64 },
      ]).alert,
    ).toBe(false);

    const okQc = runGameQc({
      projectId: "qc-ok",
      projectRoot,
      capturePaths: [amberPng, tealPng],
      failOnFrozen: true,
    });
    expect(okQc.state).toBe("passed");
    expect(showGameQc(projectRoot)?.effectiveState).toBe("passed");

    fs.writeFileSync(path.join(projectRoot, "scripts", "main.gd"), "extends Node\nvar x := 1\n");
    expect(showGameQc(projectRoot)?.effectiveState).toBe("stale");
  });

  it("extracts and closes prior-round open findings safely across rounds with surrogate-safe truncation", () => {
    const longMsg = `${"A".repeat(1799)}\uD83D\uDE00tail`;
    const history: GameStoredVisualReview[] = [
      {
        reviewId: "r1",
        round: 1,
        reviewer: "critic",
        verdict: "revise",
        summary: "Round 1 issues",
        blockingCount: 1,
        report: makeReport({
          reviewId: "r1",
          round: 1,
          verdict: "revise",
          issues: [
            {
              targetId: "proj-b2",
              severity: "blocking",
              category: "style_fidelity",
              message: longMsg,
              suggestedFix: "Fix it",
            },
          ],
        }),
        createdAt: "2026-12-30T00:00:00.000Z",
      },
    ];
    const open = extractOpenFindingsFromGameReviewHistory(history);
    expect(open).toHaveLength(1);
    const finding = open[0]!;
    expect(finding.message.endsWith("\uD83D")).toBe(false);

    history.push({
      reviewId: "r2",
      round: 2,
      reviewer: "critic",
      verdict: "approve",
      summary: "Resolved",
      blockingCount: 0,
      report: makeReport({
        reviewId: "r2",
        round: 2,
        verdict: "approve",
        findingResolutions: [
          { findingId: finding.findingId, status: "resolved", evidenceRef: "captures/v2.png" },
        ],
      }),
      createdAt: "2026-12-30T00:01:00.000Z",
    });
    expect(extractOpenFindingsFromGameReviewHistory(history)).toHaveLength(0);
  });

  it("writes capture-plan.json and appends hitbox overlay capture when includeHitboxOverlay is true", async () => {
    const projectRoot = makeTmpDir("af-b2-sheet-");
    const stateDir = path.join(projectRoot, ".vc-game");
    writeMinimalGodotProject(projectRoot);
    const mockDir = makeTmpDir("af-b2-mockgodot-");
    const pngTemplate = path.join(mockDir, "stub.png");
    writeHeaderOnlyPng(pngTemplate);

    const isWin = process.platform === "win32";
    const mockGodot = path.join(mockDir, isWin ? "mock-godot.cmd" : "mock-godot.sh");
    if (isWin) {
      fs.writeFileSync(
        mockGodot,
        [
          "@echo off",
          'if "%~1"=="--version" (',
          "  echo 4.8.stable.official",
          "  exit /b 0",
          ")",
          ":loop",
          'if "%~1"=="" goto done',
          'if "%~1"=="--" goto found',
          "shift",
          "goto loop",
          ":found",
          "shift",
          `copy /y "${pngTemplate}" "%~2" >nul`,
          "exit /b 0",
          ":done",
          "exit /b 0",
          "",
        ].join("\r\n"),
        "utf8",
      );
    } else {
      fs.writeFileSync(
        mockGodot,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then echo "4.8.stable.official"; exit 0; fi',
          'while [ "$#" -gt 0 ]; do',
          `  if [ "$1" = "--" ]; then cp "${pngTemplate}" "$3"; exit 0; fi`,
          "  shift",
          "done",
          "exit 0",
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o755 },
      );
    }

    const sheet = await captureGameSheet({
      projectRoot,
      stateDir,
      godotCommand: mockGodot,
      godotSlot: { id: "godot", enabled: true, command: mockGodot },
      hasDisplaySession: true,
      includeHitboxOverlay: true,
      states: [
        {
          label: "boot",
          scene: "scenes/main.tscn",
          actions: [{ action: "move_right", holdFrames: 6 }],
        },
      ],
    });
    expect(sheet.verdict).toBe("passed");
    expect(sheet.hasHitboxOverlay).toBe(true);
    expect(sheet.capturePaths).toHaveLength(2);
    const planFiles = fs
      .readdirSync(path.dirname(sheet.manifestPath))
      .filter((name) => name.endsWith(".capture-plan.json"));
    expect(planFiles.length).toBeGreaterThanOrEqual(2);
  });

  it("reports ignoredFields in submit_review and blocks qcPassed:true override when persisted QC failed", async () => {
    const projectRoot = makeTmpDir("af-b2-handlers-");
    const dataRoot = makeTmpDir("af-b2-hdata-");
    writeMinimalGodotProject(projectRoot);
    // Write a broken res:// reference so runGameQc persists a failed state.
    fs.writeFileSync(
      path.join(projectRoot, "scenes", "main.tscn"),
      '[gd_scene format=3]\n[ext_resource type="Script" path="res://scripts/missing.gd" id="1"]\n[node name="Main" type="Node2D"]\n',
      "utf8",
    );
    const qc = runGameQc({ projectId: "proj-h", projectRoot });
    expect(qc.state).toBe("failed");

    const handlers = createVerifyAndExportHandlers({
      repoRoot: process.cwd(),
      dataRoot,
      explicitCustomConfigPath: undefined,
      roleJobManager: {} as never,
      makeGameFailedRunVerifier: () => () => false,
      enqueueAsyncGameRoleJob: () => ({ data: {} }),
      resolveGodotProjectRoot: () => projectRoot,
      effectiveProbeOptions: () => ({}),
      bypassOpt: () => true,
      ensureGameEnabled: () => {},
    } as unknown as Parameters<typeof createVerifyAndExportHandlers>[0]);

    const submitted = (await handlers.godot_verify!({
      projectId: "proj-h",
      workspaceId: "main",
      check: "submit_review",
      review: {
        verdict: "approve",
        summary: "Checking ignoredFields",
        mysteryExtraField: true,
        gameScorecard: {
          figureGroundReadability: 8,
          hudSafeZones: 8,
          hitboxAlignment: 8,
          stateClarity: 8,
          visualCohesion: 8,
        },
      },
    })) as { data: { ignoredFields?: string[]; warnings?: string[] } };
    expect(submitted.data.ignoredFields).toEqual(["mysteryExtraField"]);
    expect(submitted.data.warnings?.[0]).toContain("mysteryExtraField");

    await expect(
      handlers.godot_verify!({
        projectId: "proj-h",
        workspaceId: "main",
        check: "visual_review",
        qcPassed: true,
      }),
    ).rejects.toThrow(/Cannot override failed persisted game QC/i);
  });
});
