import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../domains/modeling/src/roleProfiles.js";
import { createGameHandlers } from "../../domains/game/src/mcp/server.js";
import { createModelingHandlers } from "../../domains/modeling/src/mcp/server.js";
import { evaluateModelingApprovalPolicy } from "../../domains/modeling/src/roleProfiles.js";
import {
  dispatchModelingVisualReview,
  initModelingProject,
  loadModelingRoleProvenance,
} from "../../domains/modeling/src/shared/modelingService.js";
import { extractVisualReviewerChecksDetailed } from "../../domains/modeling/src/shared/promptBridge.js";
import type { MediaHandlerContext } from "../../domains/video/src/mcp/handlers/context.js";
import { createRenderAndQcHandlers } from "../../domains/video/src/mcp/handlers/renderAndQcHandlers.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import {
  ExecutionTokensSchema,
  normalizeVisualReviewerChecksDetailed,
  PlatformVisualEvidenceBundleSchema,
  PlatformVisualReviewReportSchema,
  VISUAL_REVIEW_CHECK_MAX_CHARS,
  VISUAL_REVIEW_CHECK_MAX_COUNT,
} from "../../platform/contracts/index.js";
import { defaultVisualReviewerRolePort } from "../../platform/roles/index.js";
import { PersistedWorkerJobManager } from "../../platform/roles/shared/asyncJobs.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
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

function makeValidGlb(targetPath: string): string {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const norm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const binRaw = Buffer.concat([
    Buffer.from(pos.buffer),
    Buffer.from(norm.buffer),
    Buffer.from(uv.buffer),
  ]);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const binChunk = Buffer.concat([binRaw, Buffer.alloc(binPad)]);
  const doc = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: binChunk.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: norm.byteLength },
      { buffer: 0, byteOffset: pos.byteLength + norm.byteLength, byteLength: uv.byteLength },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 3, type: "VEC2" },
    ],
    meshes: [
      { name: "TriMesh", primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 } }] },
    ],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };
  const jsonRaw = Buffer.from(JSON.stringify(doc), "utf8");
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + binChunk.length, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(jsonChunk.length, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(binChunk.length, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, Buffer.concat([header, jh, jsonChunk, bh, binChunk]));
  return targetPath;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeModelingConfig(tmpDir: string, options?: { localOverride?: boolean }) {
  const cfgPath = path.join(tmpDir, "agentforge.resources.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 5,
      executors: {
        "codex-cli": { enabled: true, kind: "codex_cli", binary: "codex" },
        "agy-cli": { enabled: true, kind: "agy_cli", binary: "agy" },
        "deterministic-local": { enabled: true, kind: "deterministic_local" },
      },
      roles: {
        director: {
          enabled: true,
          primary: "codex-cli",
          fallback: "agy-cli",
          candidates: [{ executorId: "codex-cli", enabled: true }],
        },
        visualReviewer: {
          enabled: true,
          primary: "agy-cli",
          fallback: "codex-cli",
          candidates: [{ executorId: "agy-cli", enabled: true }],
        },
        workers: {
          enabled: true,
          primary: "codex-cli",
          fallback: "agy-cli",
          adapters: [{ executorId: "codex-cli", enabled: true }],
        },
      },
      resources: [],
    }),
    "utf8",
  );
  if (options?.localOverride) {
    fs.writeFileSync(
      path.join(tmpDir, "agentforge.resources.local.json"),
      JSON.stringify({
        schemaVersion: 5,
        executors: { "deterministic-local": { enabled: false } },
      }),
      "utf8",
    );
  }
  return cfgPath;
}

describe("Batch 1 audit fixes (F-01, F-05, F-06, F-11, F-12)", () => {
  it("F-01: enforces single-source 20/320 visual review check contract with UTF-16 safety across platform, modeling, video, and game", async () => {
    expect(VISUAL_REVIEW_CHECK_MAX_COUNT).toBe(20);
    expect(VISUAL_REVIEW_CHECK_MAX_CHARS).toBe(320);

    // Surrogate-safe truncation, caller-priority order, dedupe, and drop/truncate counters.
    const surrogateEdge = `${"中".repeat(318)}😀tail`;
    const overlongDupA = `${"A".repeat(340)}1`;
    const overlongDupB = `${"A".repeat(340)}2`;
    const normalized = normalizeVisualReviewerChecksDetailed([
      "  Caller   first  ",
      "caller first",
      surrogateEdge,
      overlongDupA,
      overlongDupB,
      ...Array.from({ length: 22 }, (_, i) => `check-${i + 1}`),
    ]);
    expect(normalized.checks).toHaveLength(20);
    expect(normalized.checks[0]).toBe("Caller first");
    expect(normalized.checks[1]!.length).toBeLessThanOrEqual(320);
    // Ensure high surrogate was not orphaned before ellipsis.
    const beforeEllipsis = normalized.checks[1]!.charCodeAt(normalized.checks[1]!.length - 2);
    expect(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff).toBe(false);
    expect(normalized.checks[2]!.endsWith("…")).toBe(true);
    expect(normalized.truncatedCount).toBe(2);
    expect(normalized.droppedCount).toBe(5);

    const maxChecks = Array.from({ length: 20 }, () => "x".repeat(320));
    expect(
      PlatformVisualEvidenceBundleSchema.safeParse({
        domain: "modeling",
        projectId: "p1",
        styleFidelityChecks: maxChecks,
      }).success,
    ).toBe(true);
    expect(
      PlatformVisualEvidenceBundleSchema.safeParse({
        domain: "modeling",
        projectId: "p1",
        styleFidelityChecks: [...maxChecks, "extra"],
      }).success,
    ).toBe(false);
    expect(
      ExecutionTokensSchema.safeParse({
        forDiffusion: {},
        forRemotion: {},
        forBlender: {},
        forGodot: {},
        forVisualReviewer: maxChecks,
      }).success,
    ).toBe(true);
    expect(
      ExecutionTokensSchema.safeParse({
        forDiffusion: {},
        forRemotion: {},
        forBlender: {},
        forGodot: {},
        forVisualReviewer: [...maxChecks, "extra"],
      }).success,
    ).toBe(false);

    // Modeling promptBridge puts caller checks first and truncates/caps cleanly.
    const detailed = extractVisualReviewerChecksDetailed(
      {
        path: "compiled-spec.json",
        executionTokens: {
          forDiffusion: { conciseStyleDirectives: [], antiDriftNegatives: [] },
          forRemotion: { paletteTokens: [] },
          forBlender: { bsdfGuidance: [] },
          forGodot: { gameFeelTokens: [] },
          forVisualReviewer: Array.from({ length: 18 }, (_, i) => `spec-${i}-${"b".repeat(310)}`),
          forVisualReviewerChecks: [
            { id: "c1", requirement: `struct-1-${"c".repeat(400)}` },
            { id: "c2", requirement: `struct-2-${"d".repeat(400)}` },
            { id: "c3", requirement: `struct-3-${"e".repeat(400)}` },
          ],
        },
      },
      ["caller-priority-check"],
    );
    expect(detailed.checks[0]).toBe("caller-priority-check");
    expect(detailed.checks).toHaveLength(20);
    expect(detailed.checks.every((c) => c.length <= 320)).toBe(true);
    expect(detailed.droppedCount).toBeGreaterThanOrEqual(2);
    expect(detailed.truncatedCount).toBeGreaterThan(0);

    // Video visual_review normalizes >20 / >320 compiled-spec checks and records metadata.
    const vDataRoot = makeTmpDir("af-b1-vid-");
    const vCfg = makeModelingConfig(vDataRoot);
    const workspace = new VideoWorkspace(vDataRoot);
    const vProjectDir = makeTmpDir("af-b1-vid-proj-");
    workspace.createProject({ id: "vid-b1", name: "Vid B1", projectDir: vProjectDir });
    const vCompiledPath = path.join(vProjectDir, "prompts", "compiled-spec.json");
    fs.mkdirSync(path.dirname(vCompiledPath), { recursive: true });
    fs.writeFileSync(
      vCompiledPath,
      JSON.stringify({
        executionTokens: {
          forVisualReviewer: Array.from({ length: 24 }, (_, i) => `vid-${i}-${"z".repeat(350)}`),
        },
      }),
      "utf8",
    );
    const reviewSpy = vi.spyOn(defaultVisualReviewerRolePort, "review").mockResolvedValue({
      mode: "dry_run",
      role: "visual_reviewer",
      domain: "video",
      projectId: "vid-b1",
      selectedExecutorId: "agy-cli",
      executorKind: "agy_cli",
      slotEnabled: true,
      availableExecutorIds: ["agy-cli"],
      multimodalSupported: true,
      maxConcurrency: 1,
      zeroMcp: true,
      isolatedWorkDir: vDataRoot,
      stagedSkillPaths: [],
      mcpConfigPath: path.join(vDataRoot, "mcp.json"),
      evidenceImagePaths: [],
    });
    const vHandler = createRenderAndQcHandlers({
      dataRoot: vDataRoot,
      repoRoot: REPO_ROOT,
      workspace,
      qcVerifier: new QcVerifier(workspace),
      jobManager: new PersistedWorkerJobManager(vDataRoot),
    } as MediaHandlerContext).qc_and_report!;
    await vHandler({ action: "visual_review", projectId: "vid-b1", dryRun: true });
    const vCall = reviewSpy.mock.calls.at(-1)?.[0] as {
      evidence: { styleFidelityChecks: string[] };
      contextFiles: Record<string, { kind: string; content: string }>;
    };
    expect(vCall.evidence.styleFidelityChecks).toHaveLength(20);
    expect(vCall.evidence.styleFidelityChecks.every((c) => c.length <= 320)).toBe(true);
    const storyBrief = JSON.parse(vCall.contextFiles["story-review-brief.json"]!.content);
    expect(storyBrief.styleFidelityChecksNormalized).toEqual({
      count: 20,
      droppedCount: 4,
      truncatedCount: 20,
    });

    // Game visual_review preserves >12 checks up to 20 and normalizes >320 chars.
    const gDataRoot = makeTmpDir("af-b1-game-");
    const gCfg = makeModelingConfig(gDataRoot);
    const gProjDir = path.join(gDataRoot, "game-proj");
    fs.mkdirSync(path.join(gProjDir, "prompts"), { recursive: true });
    fs.writeFileSync(
      path.join(gProjDir, "prompts", "game-design-manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        coreLoop: "Explore and avoid hazards",
        verificationCriteria: Array.from(
          { length: 18 },
          (_, i) => `g-crit-${i}-${"k".repeat(330)}`,
        ),
        executionTokens: { forVisualReviewer: ["g-tok-1", "g-tok-2", "g-tok-3"] },
      }),
      "utf8",
    );
    const gameHandlers = createGameHandlers({
      repoRoot: REPO_ROOT,
      dataRoot: gDataRoot,
      configPath: gCfg,
    });
    try {
      reviewSpy.mockClear();
      await gameHandlers.handlers.godot_verify!({
        check: "visual_review",
        projectId: "game-b1",
        projectDir: gProjDir,
        styleFidelityChecks: ["caller-game-check"],
        dryRun: true,
      });
      const gCall = reviewSpy.mock.calls.at(-1)?.[0] as {
        evidence: { styleFidelityChecks: string[] };
      };
      expect(gCall.evidence.styleFidelityChecks[0]).toBe("caller-game-check");
      expect(gCall.evidence.styleFidelityChecks).toHaveLength(20);
      expect(gCall.evidence.styleFidelityChecks.every((c) => c.length <= 320)).toBe(true);
    } finally {
      gameHandlers.close();
    }
    void vCfg;
  });

  it("F-05 & F-06: unifies submit_review aliases, flags ignored fields, records verifiedReferenceImagePaths, and logs failure provenance", async () => {
    const tmp = makeTmpDir("af-b1-mod-");
    const cfgPath = makeModelingConfig(tmp);
    const projDir = path.join(tmp, "yunagi-like");
    initModelingProject(projDir, "yunagi-like");
    const img = makeTinyPng(path.join(projDir, "renders", "final", "cam_01.png"));
    const refImg = makeTinyPng(path.join(projDir, "references", "ref_01.png"));

    const m = createModelingHandlers({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(tmp, "data"),
      configPath: cfgPath,
    });
    try {
      // Failed visual_review due to qcPassed=true conflict with failed persisted QC logs provenance.
      fs.writeFileSync(
        path.join(projDir, "qc", "latest.json"),
        JSON.stringify({
          schemaVersion: 1,
          qcId: "mqc_fail",
          projectId: "yunagi-like",
          state: "failed",
          checks: [],
        }),
        "utf8",
      );
      await expect(
        dispatchModelingVisualReview({
          repoRoot: REPO_ROOT,
          dataRoot: path.join(tmp, "data"),
          configPath: cfgPath,
          projectId: "yunagi-like",
          projectDir: projDir,
          framePaths: [img],
          qcPassed: true,
          runId: "job_fail_vr_1",
        }),
      ).rejects.toThrow(/Cannot override failed persisted modeling QC/);

      // Failed dispatch_director logs failure provenance too.
      await expect(
        m.handlers.modeling_ideation!({
          action: "dispatch_director",
          projectDir: projDir,
          directorMode: "refine",
          executorId: "nonexistent-executor",
          brief: "test failure provenance",
        }),
      ).rejects.toThrow();

      const prov = loadModelingRoleProvenance(projDir);
      expect(
        prov.some(
          (e) =>
            e.role === "visual_reviewer" && e.outcome === "failed" && e.runId === "job_fail_vr_1",
        ),
      ).toBe(true);
      expect(prov.some((e) => e.role === "director" && e.outcome === "failed")).toBe(true);

      // Mark QC passed for submit_review check.
      fs.writeFileSync(
        path.join(projDir, "qc", "latest.json"),
        JSON.stringify({
          schemaVersion: 1,
          qcId: "mqc_ok",
          projectId: "yunagi-like",
          state: "passed",
          checks: [],
        }),
        "utf8",
      );

      // selfReviewReason + failedRunId => justified_fallback; unknown review keys => ignoredFields + warnings.
      const revRes = (
        await m.handlers.inspect_glb!({
          action: "submit_review",
          projectDir: projDir,
          framePaths: [img],
          referenceImagePaths: [refImg],
          review: {
            verdict: "approve",
            summary: "Direct Brain review after crash",
            failedRunId: "job_fail_vr_1",
            selfReviewReason: "visual_review crashed on schema validation",
            evidenceBasis: "staged_ref_images",
            reviewerSource: "external_brain",
            modelingScorecard: {
              geometryCraft: 8,
              referenceFidelity: 9,
              opticalSharpness: 8,
              materialLighting: 8,
              groundingCleanEdges: 8,
              deliveryParity: 8,
            },
          },
        })
      ).data as Record<string, any>;

      expect(revRes.roleProvenance?.bypassSeverity).toBe("justified_fallback");
      expect(revRes.report.domainAssessment?.referenceBasis).toBe("staged_ref_images");
      expect(revRes.report.domainAssessment?.verifiedReferenceImagePaths).toEqual([
        path.resolve(refImg),
      ]);
      expect(revRes.report.modelingScorecard?.referenceFidelity).toBe(9);
      expect(revRes.ignoredFields).toEqual(
        expect.arrayContaining(["evidenceBasis", "reviewerSource"]),
      );
      expect((revRes.warnings as string[]).some((w) => w.includes("referenceImagePaths"))).toBe(
        true,
      );

      // Pure policy helper keeps prompt_only cap at 7 without verified refs.
      const capped = evaluateModelingApprovalPolicy(
        PlatformVisualReviewReportSchema.parse({
          reviewId: "rev_cap",
          domain: "modeling",
          projectId: "yunagi-like",
          round: 1,
          reviewerExecutor: "external_brain",
          multimodalVerified: true,
          verdict: "approve",
          summary: "Prompt only",
          modelingScorecard: {
            geometryCraft: 8,
            referenceFidelity: 9,
            opticalSharpness: 8,
            materialLighting: 8,
            groundingCleanEdges: 8,
            deliveryParity: 8,
          },
          createdAt: new Date().toISOString(),
        }),
        { hasVerifiedReferenceImages: false },
      );
      expect(capped.domainAssessment?.referenceBasis).toBe("prompt_only");
      expect(capped.modelingScorecard?.referenceFidelity).toBe(7);
    } finally {
      m.close();
    }

    // Game submit_review accepts bypass aliases & failedRunId.
    const gTmp = makeTmpDir("af-b1-game-rev-");
    const gCfg = makeModelingConfig(gTmp);
    const gProj = path.join(gTmp, "gproj");
    const gameHandlers = createGameHandlers({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(gTmp, "data"),
      configPath: gCfg,
    });
    try {
      await gameHandlers.handlers.godot_scaffold!({
        projectId: "g-rev",
        title: "Game Alias",
        projectDir: gProj,
      });
      const gRev = (
        await gameHandlers.handlers.godot_verify!({
          check: "submit_review",
          projectId: "g-rev",
          projectDir: gProj,
          verdict: "approve",
          bypassReason: "fallback reason",
          failedRunId: "vrev_99",
          gameScorecard: {
            figureGroundReadability: 8,
            hudSafeZones: 8,
            hitboxAlignment: 8,
            stateClarity: 8,
            visualCohesion: 8,
          },
        })
      ).data as Record<string, any>;
      expect(gRev.review.bypassReason).toBe("fallback reason");
      expect(gRev.review.failedRunId).toBe("vrev_99");
    } finally {
      gameHandlers.close();
    }
  });

  it("F-11 & F-12: inherits projectId from state.json, exposes configSource/rolesSummary, and clamps role_job_wait", async () => {
    const tmp = makeTmpDir("af-b1-ergo-");
    const cfgPath = makeModelingConfig(tmp, { localOverride: true });
    const dataRoot = path.join(tmp, "data");
    const projDir = path.join(tmp, "dir-name-fallback");
    initModelingProject(projDir, "state-project-id");
    const glbPath = makeValidGlb(path.join(projDir, "outputs", "box.glb"));

    const m = createModelingHandlers({
      repoRoot: REPO_ROOT,
      dataRoot,
      configPath: cfgPath,
    });
    try {
      // F-11: omit projectId -> inherited from modeling/state.json.
      const compiled = (
        await m.handlers.modeling_prompt!({
          action: "compile",
          projectDir: projDir,
          spec: {
            domain: "modeling",
            subjectTruth: "A precision anodized aluminum bracket",
            structureKind: "hard_surface",
            materials: ["Anodized aluminum"],
          },
        })
      ).data as Record<string, any>;
      const persisted = JSON.parse(fs.readFileSync(compiled.persistedSpecPath, "utf8"));
      expect(persisted.projectId).toBe("state-project-id");

      const qc = (
        await m.handlers.inspect_glb!({
          action: "qc",
          projectDir: projDir,
          glbPath,
        })
      ).data as Record<string, any>;
      expect(qc.projectId).toBe("state-project-id");

      const exported = (
        await m.handlers.handoff_bundle!({
          action: "export",
          projectDir: projDir,
          glbPath,
        })
      ).data as Record<string, any>;
      const manifest = JSON.parse(fs.readFileSync(exported.manifestPath, "utf8"));
      expect(manifest.producer.projectId).toBe("state-project-id");

      // F-12: info exposes configSource & rolesSummary; list_models exposes configSource.
      const info = (await m.handlers.modeling_env!({ action: "info" })).data as Record<string, any>;
      expect(info.configSource).toBe("explicit_config");
      expect(info.rolesSummary?.director?.primary).toBe("codex-cli");
      expect(info.rolesSummary?.visual_reviewer?.primary).toBe("agy-cli");
      expect(info.rolesSummary?.workers?.blender_scene_coder?.primary).toBe("codex-cli");

      const models = (await m.handlers.modeling_env!({ action: "list_models", probeMode: "fast" }))
        .data as Record<string, any>;
      expect(models.configSource).toBe("explicit_config");

      // F-12: role_job_wait clamps timeoutMs > 120_000 and returns suggestedNextPollMs when pending.
      const queued = m.asyncJobManager.createJob({
        projectId: "state-project-id",
        domain: "modeling",
        role: "director",
        executorId: "codex-cli",
      });
      const pendingWait = (
        await m.handlers.modeling_project!({
          action: "role_job_wait",
          jobId: queued.jobId,
          timeoutMs: 10,
        })
      ).data as Record<string, any>;
      expect(pendingWait.completed).toBe(false);
      expect(pendingWait.suggestedNextPollMs).toBe(5_000);

      m.asyncJobManager.updateJob(queued.jobId, { status: "succeeded" });
      const clampedWait = (
        await m.handlers.modeling_project!({
          action: "role_job_wait",
          jobId: queued.jobId,
          timeoutMs: 2_500_000,
        })
      ).data as Record<string, any>;
      expect(clampedWait.completed).toBe(true);
      expect(clampedWait.effectiveTimeoutMs).toBe(1_800_000);
      expect(clampedWait.timeoutClamped).toBe(true);
      expect(clampedWait.maxTimeoutMs).toBe(1_800_000);
    } finally {
      m.close();
    }
  });
});
