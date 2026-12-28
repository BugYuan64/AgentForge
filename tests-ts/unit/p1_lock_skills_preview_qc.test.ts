import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ProjectState,
  StoryboardSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  analyzeFrameImageMetrics,
  composePreviewStrip,
  planBeatSampleFrames,
} from "../../domains/video/src/video-code/previewInspect.js";
import { classifyShotMotionRisk, QcVerifier } from "../../domains/video/src/video-code/qc.js";
import {
  planPreviewSheetTargets,
  VideoRenderer,
} from "../../domains/video/src/video-code/renderer.js";
import { ReportBuilder } from "../../domains/video/src/video-code/report.js";
import { buildDefaultAgentsConfig } from "../../domains/video/src/workers/discovery.js";
import { PipelineOrchestrator } from "../../domains/video/src/workers/orchestrator.js";
import {
  CreationProjectSchema,
  PlanSchema,
  PlanTaskRecordSchema,
  TaskAttemptSchema,
} from "../../platform/contracts/index.js";
import { ArtifactRegistry } from "../../platform/core/artifactRegistry.js";
import { PlatformStore } from "../../platform/core/store.js";
import { buildTaskAttemptBundle } from "../../platform/orchestration/bundleBuilder.js";
import { buildDefaultCliWorkerCommand } from "../../platform/orchestration/cliWorkerExecutor.js";
import {
  acquireRenderLock,
  inspectActiveRenderLocks,
  withRenderLock,
} from "../../platform/roles/shared/renderLock.js";
import { stageDesignatedSkills } from "../../platform/skills/staging.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-p1-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function makeColorPng(outPath: string, color: string, size = "320x180"): void {
  execFileSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", `color=c=${color}:s=${size}:d=1`, "-frames:v", "1", outPath],
    { windowsHide: true, stdio: "ignore" },
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("P1: Cross-process render lock, platform skill staging, seam sheet, QC upgrades & bounded self-repair", () => {
  it("#9 serializes gpu_render across real OS processes, reaps dead-PID locks, and supports multi-slot preview_render", async () => {
    const lockDir = makeTempDir("af-p1-lock-");

    // 1. Reap dead-PID stale lock immediately
    const staleLock = path.join(lockDir, "gpu_render.slot-0.lock");
    fs.writeFileSync(
      staleLock,
      JSON.stringify({
        lockName: "gpu_render",
        slot: 0,
        ownerId: "dead-owner",
        pid: 999_999,
        label: "crashed-blender",
        acquiredAt: new Date(Date.now() - 10_000).toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    const reaped = await acquireRenderLock({
      lockName: "gpu_render",
      lockDir,
      label: "fresh-owner",
    });
    expect(reaped.slot).toBe(0);
    expect(inspectActiveRenderLocks({ lockDir, lockName: "gpu_render" })).toHaveLength(1);
    reaped.release();
    expect(inspectActiveRenderLocks({ lockDir, lockName: "gpu_render" })).toHaveLength(0);

    // 2. Real cross-process contention: child holds slot-0 for ~350ms before releasing
    const childCode = `
      const fs = require("node:fs");
      const path = require("node:path");
      const lockFile = path.join(process.argv[1], "gpu_render.slot-0.lock");
      const rec = {
        lockName: "gpu_render",
        slot: 0,
        ownerId: "child-proc",
        pid: process.pid,
        label: "blender-child",
        acquiredAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30000).toISOString(),
      };
      fs.writeFileSync(lockFile, JSON.stringify(rec), { flag: "wx" });
      console.log("LOCKED");
      setTimeout(() => {
        fs.rmSync(lockFile, { force: true });
        process.exit(0);
      }, 350);
    `;
    const child = spawn(process.execPath, ["-e", childCode, lockDir], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const childClosed = new Promise<void>((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once("close", () => resolve());
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (d: Buffer) => {
        if (d.toString().includes("LOCKED")) resolve();
      });
      child.once("error", reject);
      child.once("close", () => resolve());
    });

    const lease = await acquireRenderLock({
      lockName: "gpu_render",
      lockDir,
      maxConcurrency: 1,
      pollIntervalMs: 30,
      waitTimeoutMs: 5_000,
      label: "remotion-parent",
    });
    expect(lease.waitedMs).toBeGreaterThanOrEqual(200);
    lease.release();
    await childClosed;

    // 3. Multi-slot preview_render allows 2 simultaneous holders
    const slotA = await acquireRenderLock({
      lockName: "preview_render",
      lockDir,
      maxConcurrency: 2,
    });
    const slotB = await acquireRenderLock({
      lockName: "preview_render",
      lockDir,
      maxConcurrency: 2,
    });
    expect(new Set([slotA.slot, slotB.slot]).size).toBe(2);
    let ranThird = false;
    const thirdPromise = withRenderLock(
      { lockName: "preview_render", lockDir, maxConcurrency: 2, pollIntervalMs: 25 },
      async () => {
        ranThird = true;
      },
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(ranThird).toBe(false);
    slotA.release();
    await thirdPromise;
    expect(ranThird).toBe(true);
    slotB.release();
  });

  it("#2 & #3 stages built-in skills in platform bundles and supports Zero-MCP Codex worker profile", () => {
    const isolatedCodexHome = makeTempDir("af-p1-codexhome-");
    fs.writeFileSync(path.join(isolatedCodexHome, "config.toml"), 'model = "gpt-5"\n', "utf8");
    vi.stubEnv("CODEX_HOME", isolatedCodexHome);
    const dataRoot = makeTempDir("af-p1-bundle-");
    const store = new PlatformStore(dataRoot);
    const artifacts = new ArtifactRegistry(store);
    try {
      const targetDir = makeTempDir("af-p1-skillstage-");
      const staged = stageDesignatedSkills({
        repoRoot,
        targetDir,
        skills: ["3d-blender-modeling"],
        skillSearchRoots: ["domains/modeling/skills"],
      });
      expect(staged).toHaveLength(1);
      expect(fs.existsSync(staged[0]!.stagedSkillPath)).toBe(true);
      expect(
        staged[0]!.stagedSupportFiles.some((f) => f.endsWith("blender-5.3-eevee-compat.md")),
      ).toBe(true);

      const now = new Date().toISOString();
      const project = CreationProjectSchema.parse({
        id: "proj-p1",
        name: "P1 Platform",
        goal: "Zero-MCP modeling worker test",
        workspaceKinds: ["modeling"],
        createdAt: now,
        updatedAt: now,
      });
      const plan = PlanSchema.parse({
        id: "plan-p1",
        projectId: project.id,
        revision: 1,
        title: "P1 Plan",
        summary: "Stage skills & Zero-MCP",
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      const task = PlanTaskRecordSchema.parse({
        id: "task-p1",
        planId: plan.id,
        projectId: project.id,
        planRevision: 1,
        title: "Author 3D Scene",
        objective: "Write scene.py",
        workspaceKind: "modeling",
        capability: "modeling.author_blender_scene",
        parameters: {
          skills: ["3d-blender-modeling"],
          _skillSearchRoots: ["domains/modeling/skills"],
          zeroMcp: true,
        },
        outputSpec: { kind: "script" },
        status: "running",
        attemptCount: 1,
        createdAt: now,
        updatedAt: now,
      });
      const attempt = TaskAttemptSchema.parse({
        attemptId: "att-p1",
        projectId: project.id,
        planId: plan.id,
        planRevision: 1,
        taskId: task.id,
        attemptNumber: 1,
        ownerId: "orch",
        executorId: "codex-cli",
        status: "running",
        summary: "",
        inputHashes: {},
        outputArtifactIds: [],
        checkIds: [],
        stagingDir: path.join(dataRoot, "staging"),
        selectionReasons: [],
        startedAt: now,
      });

      const bundle = buildTaskAttemptBundle({
        repoRoot,
        dataRoot,
        project,
        plan,
        task,
        attempt,
        resolvedInputs: {},
        artifactRegistry: artifacts,
      });
      expect(bundle.zeroMcp).toBe(true);
      expect(bundle.stagedSkills).toHaveLength(1);
      expect(fs.readFileSync(bundle.contractPath, "utf8")).toContain("3d-blender-modeling");
      expect(fs.readFileSync(bundle.contractPath, "utf8")).toContain("Zero-MCP mode");
      expect(JSON.parse(fs.readFileSync(bundle.mcpConfigPath, "utf8"))).toEqual({
        mcpServers: {},
      });

      const codexSpec = buildDefaultCliWorkerCommand(
        {
          project,
          plan,
          task,
          attempt,
          executionMode: "worker",
          executorId: "codex-cli",
          claimKeys: [],
          resolvedInputs: {},
        },
        bundle,
      );
      try {
        expect(codexSpec.allowedMcpIds).toEqual([]);
      } finally {
        codexSpec.cleanup?.();
      }
    } finally {
      store.close();
    }
  });

  it("#4 composes 3-5 frame beat preview strip, flags near-black & frozen alerts, and executes max-1 bounded self-repair with image feedback", async () => {
    const tmp = makeTempDir("af-p1-strip-");
    const black1 = path.join(tmp, "b1.png");
    const black2 = path.join(tmp, "b2.png");
    const black3 = path.join(tmp, "b3.png");
    const colorA = path.join(tmp, "ca.png");
    const colorB = path.join(tmp, "cb.png");
    const colorC = path.join(tmp, "cc.png");
    makeColorPng(black1, "0x000000");
    makeColorPng(black2, "0x000000");
    makeColorPng(black3, "0x000000");
    makeColorPng(colorA, "0x224488");
    makeColorPng(colorB, "0xaa5522");
    makeColorPng(colorC, "0x22aa66");

    expect(analyzeFrameImageMetrics(black1).isNearBlack).toBe(true);
    expect(analyzeFrameImageMetrics(colorA).isNearBlack).toBe(false);

    const blackStrip = await composePreviewStrip(
      [
        { frame: 2, tag: "open", timeSec: 0.067, imagePath: black1 },
        { frame: 45, tag: "mid", timeSec: 1.5, imagePath: black2 },
        { frame: 85, tag: "end", timeSec: 2.833, imagePath: black3 },
      ],
      path.join(tmp, "black-strip.png"),
      { tileWidth: 320 },
    );
    expect(blackStrip.hasBlockingAlert).toBe(true);
    expect(blackStrip.frozenFrameAlert).toBe(true);
    expect(fs.existsSync(blackStrip.stripPath)).toBe(true);

    const healthyStrip = await composePreviewStrip(
      [
        { frame: 2, tag: "open", timeSec: 0.067, imagePath: colorA },
        { frame: 45, tag: "mid", timeSec: 1.5, imagePath: colorB },
        { frame: 85, tag: "end", timeSec: 2.833, imagePath: colorC },
      ],
      path.join(tmp, "healthy-strip.png"),
      { tileWidth: 320 },
    );
    expect(healthyStrip.hasBlockingAlert).toBe(false);
    expect(healthyStrip.frozenFrameAlert).toBe(false);

    // Test bounded 1-round self-repair in PipelineOrchestrator
    const dataRoot = makeTempDir("af-p1-orch-");
    const projectDir = makeTempDir("af-p1-orch-proj-");
    const ws = new VideoWorkspace(dataRoot, { repoRoot });
    const project = ws.createProject({
      id: "self-repair-demo",
      name: "Self Repair",
      blankCustom: true,
      projectDir,
    });
    const beatFrames = planBeatSampleFrames(project.storyboard.shots[0]!, 30);
    expect(beatFrames.length).toBeGreaterThanOrEqual(3);
    expect(beatFrames.length).toBeLessThanOrEqual(5);

    const renderer = new VideoRenderer(ws, { repoRoot });
    let renderCalls = 0;
    renderer.renderIsolatedShotPreviewStrip = async () => {
      renderCalls++;
      return renderCalls === 1 ? blackStrip : healthyStrip;
    };

    const seenAttachments: string[][] = [];
    const seenPreviousIssues: number[] = [];
    let workerPass = 0;
    const goodCode = `import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
export const CustomShot: React.FC = () => {
  const frame = useCurrentFrame();
  return <AbsoluteFill style={{ background: frame > 20 ? "#aa5522" : "#224488" }} />;
};
`;
    const config = buildDefaultAgentsConfig([]);
    const mockExecutorId = config.workers.shot_coder!.primary;
    const orchestrator = new PipelineOrchestrator({
      workspace: ws,
      renderer,
      qcVerifier: new QcVerifier(ws),
      reportBuilder: new ReportBuilder(ws),
      repoRoot,
      config,
    });
    // Inject a deterministic custom executor into the orchestrator factory for unit testing
    (orchestrator as unknown as { factory: { getExecutor: () => unknown } }).factory.getExecutor =
      () => ({
        id: mockExecutorId,
        kind: "codex_cli",
        isAvailable: () => true,
        execute: async (req: { attachments?: string[]; previousIssues?: unknown[] }) => {
          workerPass++;
          seenAttachments.push(req.attachments ?? []);
          seenPreviousIssues.push(req.previousIssues?.length ?? 0);
          return {
            ok: true,
            executorId: mockExecutorId,
            durationMs: 10,
            summary: `pass-${workerPass}`,
            customShotCode: goodCode,
          };
        },
      });

    const dispatched = await orchestrator.dispatchWorker({
      projectId: project.id,
      triggeredBy: "external_brain",
      role: "shot_coder",
      shotId: "shot-01",
      brief: "Animate warm daylight shot",
      smokePreview: true,
      maxSelfRepairs: 1,
    });
    expect(dispatched.applied).toBe(true);
    expect(dispatched.selfRepairCount).toBe(1);
    expect(workerPass).toBe(2);
    expect(seenPreviousIssues).toEqual([0, 4]);
    expect(seenAttachments[1]).toContain(blackStrip.stripPath);
    expect(dispatched.previewStrip?.hasBlockingAlert).toBe(false);
  });

  it("#5 builds seam boundary pairs, classifies motion risk, and verifies exact frame count, ebur128 loudness & tail hold frame in QC", () => {
    const storyboard = StoryboardSchema.parse({
      title: "Seam and QC Test",
      category: "cinematic_short",
      fps: 30,
      width: 640,
      height: 360,
      shots: [
        {
          id: "shot-a",
          kind: "template",
          componentId: "title_card",
          title: "Opening Editorial Card",
          durationInFrames: 45,
          transition: "cut",
          props: { headline: "Act 1" },
        },
        {
          id: "shot-b",
          kind: "template",
          componentId: "model_3d_showcase",
          title: "3D Flight Orbit",
          durationInFrames: 45,
          transition: "fade",
          transitionDurationInFrames: 6,
          cameraMove: "orbit",
          props: { title: "Hero 3D" },
        },
      ],
    });
    const seamTargets = planPreviewSheetTargets(storyboard, { sampleMode: "seam" });
    expect(seamTargets).toHaveLength(3);
    expect(seamTargets[0]!.shotId).toBe("shot-a");
    expect(seamTargets[0]!.tag).toBe("end");
    expect(seamTargets[1]!.shotId).toBe("shot-b");
    expect(seamTargets[1]!.tag).toBe("mid");
    expect(seamTargets[2]!.shotId).toBe("shot-b");
    expect(seamTargets[2]!.tag).toBe("open");

    expect(classifyShotMotionRisk(storyboard.shots[0]!).level).toBe("standard");
    expect(classifyShotMotionRisk(storyboard.shots[1]!).level).toBe("high");

    // Generate a real 2.8s (84 frames @ 30fps matching 45+45-6=84 frames) MP4 with sine audio
    const dataRoot = makeTempDir("af-p1-qc-");
    const projectDir = makeTempDir("af-p1-qc-proj-");
    const ws = new VideoWorkspace(dataRoot, { repoRoot });
    const proj: ProjectState = ws.createProject({
      id: "qc-demo",
      name: "QC Demo",
      storyboard,
      projectDir,
    });
    const videoFile = path.join(projectDir, "renders", "final.mp4");
    fs.mkdirSync(path.dirname(videoFile), { recursive: true });
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=2.8:size=640x360:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2.8",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-shortest",
        videoFile,
      ],
      { windowsHide: true, stdio: "ignore" },
    );

    const qc = new QcVerifier(ws).verifyProject(proj.id, {
      videoPath: videoFile,
      sampleMode: "per_shot",
      requireAudio: true,
    });
    expect(qc.state).toBe("passed");
    expect(qc.expectedFrames).toBe(84);
    expect(qc.probe.nbFrames).toBeGreaterThanOrEqual(83);
    expect(qc.checks.some((c) => c.id === "frame_count_match" && c.passed)).toBe(true);
    expect(qc.checks.some((c) => c.id === "audio_loudness_ebur128")).toBe(true);
    expect(typeof qc.loudnessLufs).toBe("number");
    expect(qc.tailHoldKeyframeRelativePath).toBeTruthy();
    expect(fs.existsSync(path.join(projectDir, qc.tailHoldKeyframeRelativePath!))).toBe(true);
    expect(qc.highMotionRiskShotIds).toEqual(["shot-b"]);
  });
});
