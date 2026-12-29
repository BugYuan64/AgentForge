import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaHandlers } from "../../domains/video/src/mcp/server.js";
import {
  extractAudioStructureFromSamples,
  parseLrcToCaptions,
} from "../../domains/video/src/shared/audio.js";
import { AudioAnalysisSchema } from "../../domains/video/src/shared/contracts/project.js";
import { QcReportSchema } from "../../domains/video/src/shared/contracts/qc.js";
import { sha256String } from "../../domains/video/src/shared/hash.js";
import {
  importReference,
  prepareReferenceGeneration,
} from "../../domains/video/src/shared/reference.js";
import { ReportBuilder } from "../../domains/video/src/video-code/report.js";
import {
  DiffusionJobLedger,
  DiffusionJobRecordSchema,
} from "../../domains/video/src/video-diffusion/jobLedger.js";
import { startVideoWorkerBatchAsync } from "../../domains/video/src/videoWorkers.js";
import { GATEWAY_INSTRUCTIONS } from "../../gateway/src/server.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import { UnifiedResourceRegistryFileSchema } from "../../platform/resources/contracts.js";
import {
  defaultBrainGatePort,
  PersistedWorkerJobManager,
  startWorkerPoolBatchAsync,
} from "../../platform/roles/index.js";

const REPO_ROOT = path.resolve(".");
const tempDirs: string[] = [];
const closers: Array<() => void> = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (closers.length > 0) {
    try {
      closers.pop()!();
    } catch {
      // Ignore already closed stores.
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  }
});

function makeMockDirectRegistry(
  writer: (workDir: string, metadata?: Record<string, unknown>) => Promise<void> | void,
): RoleExecutorRegistry {
  const registry = new RoleExecutorRegistry();
  registry.register({
    kind: "deterministic_local",
    supportsMultimodal: false,
    supportsZeroMcp: true,
    supportsStructuredJson: true,
    async executeDirect(req) {
      await writer(req.workDir, req.metadata);
      return {
        ok: true,
        stdout: '{"ok":true}',
        exitCode: 0,
        text: "done",
      };
    },
    parseOutput(raw) {
      return { rawStdout: raw.stdout, text: raw.stdout };
    },
    classifyError() {
      return null;
    },
  });
  return registry;
}

function makeTinyPng(outPath: string): void {
  const pngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
  fs.writeFileSync(outPath, Buffer.from(pngBase64, "base64"));
}

function makeSyntheticMp4(outPath: string, durationSec = 0.6): void {
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x1e293b:s=320x180:d=${durationSec}:r=24`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      outPath,
    ],
    { windowsHide: true, stdio: "ignore" },
  );
}

function writeAllRolesEnabledPluginsConfig(configPath: string): void {
  const raw = UnifiedResourceRegistryFileSchema.parse(
    JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"), "utf8"),
    ),
  );
  const executors = {
    ...raw.executors,
    "mock-local": {
      kind: "deterministic_local",
      enabled: true,
      currentModel: "local-test-model",
    },
  };
  const roles = {
    ...raw.roles,
    director: {
      enabled: true,
      primary: "mock-local",
      adapters: [{ executorId: "mock-local", enabled: true }],
      lastUsed: { adapterId: "mock-local", model: "local-test-model" },
    },
    visualReviewer: {
      enabled: true,
      primary: "mock-local",
      adapters: [{ executorId: "mock-local", enabled: true }],
      lastUsed: { adapterId: "mock-local", model: "local-test-model" },
    },
    workers: {
      enabled: true,
      adapters: [{ executorId: "mock-local", enabled: true }],
      lastUsed: {
        allocationSet: [
          { slotIndex: 0, adapterId: "mock-local", model: "local-test-model", effort: "high" },
        ],
      },
    },
  };
  fs.writeFileSync(
    configPath,
    `${JSON.stringify({ ...raw, executors, roles }, null, 2)}\n`,
    "utf8",
  );
}

function makeProposalBundle() {
  const mk = (
    id: string,
    title: string,
    theme: "amber-studio" | "obsidian-editorial" | "ivory-press",
  ) => ({
    id,
    title,
    styleDirection: `${title} distinct handcrafted direction with clear spatial depth and pacing.`,
    flowStructure: [
      `[${title}] 0-3s cold open reveal`,
      `[${title}] Verse emotional build`,
      `[${title}] Chorus peak and calm outro`,
    ],
    differentiators: [`Distinct visual grammar for ${title}`, "Beat-locked contrast pacing"],
    toolingAndAssets: ["remotion-core"],
    tradeoffs: "Requires shared world cohesion.",
    recommendedTheme: theme,
    preservedUserConstraints: ["1080p MV"],
  });
  return {
    domain: "video",
    briefSummary: "Full-length 1080p beat-sync MV with rain and lantern atmosphere",
    recommendedProposalId: "opt-a",
    comparisonSummary: "Three distinct worlds.",
    proposals: [
      mk("opt-a", "Amber Lantern Rain", "amber-studio"),
      mk("opt-b", "Obsidian Neon Dusk", "obsidian-editorial"),
      mk("opt-c", "Ivory Ink Postcard", "ivory-press"),
    ],
  };
}

describe("Wave 1 + Wave 2 — Decoupled Platform Role Gate, Async Sharded Workers, and Video Reliability", () => {
  it("evaluates soft-gate role dispatch and summarizes provenance in platform/roles/brain", () => {
    const okRole = defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "director",
      roleInstance: "video_story_ideator",
      action: "media_ideation(dispatch_director:ideation)",
      roleEnabled: true,
      readyExecutorIds: ["codex-cli"],
      usedPlatformRole: true,
      executorId: "codex-cli",
      model: "gpt-5.4",
      runId: "dir-run-1",
    });
    expect(okRole.bypassed).toBe(false);
    expect(okRole.severity).toBe("none");
    expect(okRole.downgradesDeliveryReport).toBe(false);
    expect(okRole.provenance.authoredBy).toBe("platform_role");

    const disabledRole = defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "worker",
      action: "shot_code(write_shot)",
      roleEnabled: false,
      readyExecutorIds: [],
      usedPlatformRole: false,
    });
    expect(disabledRole.bypassed).toBe(false);
    expect(disabledRole.downgradesDeliveryReport).toBe(false);

    const justified = defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "visual_reviewer",
      action: "qc_and_report(submit_review)",
      roleEnabled: true,
      readyExecutorIds: ["claude-cli"],
      usedPlatformRole: false,
      bypassReason: "Upstream reviewer timed out after 300s",
      failedRunId: "rev-fail-009",
    });
    expect(justified.bypassed).toBe(true);
    expect(justified.severity).toBe("justified_fallback");
    expect(justified.downgradesDeliveryReport).toBe(false);
    expect(justified.provenance.authoredBy).toBe("external_brain_fallback");

    const unjustified = defaultBrainGatePort.evaluateRoleDispatchGate({
      role: "worker",
      action: "shot_code(write_batch)",
      roleEnabled: true,
      readyExecutorIds: ["codex-cli"],
      usedPlatformRole: false,
    });
    expect(unjustified.bypassed).toBe(true);
    expect(unjustified.severity).toBe("unjustified_bypass");
    expect(unjustified.downgradesDeliveryReport).toBe(true);
    expect(unjustified.advisory).toContain("[ROLE_BYPASS_WARNING]");

    const summary = defaultBrainGatePort.summarizeRoleProvenance([
      okRole.provenance,
      justified.provenance,
      unjustified.provenance,
    ]);
    expect(summary.totalEntries).toBe(3);
    expect(summary.platformRoleCount).toBe(1);
    expect(summary.justifiedFallbackCount).toBe(1);
    expect(summary.unjustifiedBypassCount).toBe(1);
    expect(summary.downgraded).toBe(true);
    expect(summary.bypassedRoles).toEqual(["worker"]);
    expect(summary.warningBanner).toContain("ROLE BYPASS DETECTED");
  });

  it("runs domain-agnostic startWorkerPoolBatchAsync backed by PersistedWorkerJobManager and supports wait/cancel", async () => {
    const root = makeTmp("af-async-pool-");
    const dataRoot = path.join(root, "data");
    const pluginsPath = path.join(root, "plugins.json");
    writeAllRolesEnabledPluginsConfig(pluginsPath);
    const jobManager = new PersistedWorkerJobManager(dataRoot);
    const registry = makeMockDirectRegistry(async (workDir, meta) => {
      if (meta?.delayMs) {
        await new Promise((r) => setTimeout(r, Number(meta.delayMs)));
      }
      fs.writeFileSync(
        path.join(workDir, "output", "result.txt"),
        `ok:${String(meta?.tag)}`,
        "utf8",
      );
    });

    const started = startWorkerPoolBatchAsync<string>(
      {
        repoRoot: REPO_ROOT,
        dataRoot,
        domain: "video",
        slotRole: "test_async_slot",
        projectId: "proj-async",
        configPath: pluginsPath,
        jobManager,
        allocationOverride: [
          { slotIndex: 0, adapterId: "mock-local", model: "local-1" },
          { slotIndex: 1, adapterId: "mock-local", model: "local-2" },
        ],
        tasks: [
          { id: "t1", brief: "Task 1", metadata: { tag: "one" } },
          { id: "t2", brief: "Task 2", metadata: { tag: "two" } },
          { id: "t3", brief: "Task 3", metadata: { tag: "three" } },
        ],
        validator: {
          validate({ outputDir }) {
            const txt = fs.readFileSync(path.join(outputDir, "result.txt"), "utf8");
            return { ok: true, artifact: txt, blockingIssues: [] };
          },
        },
        onTaskComplete({ result }) {
          return { applied: result.ok, outputMeta: { artifact: result.artifact } };
        },
      },
      { executorRegistry: registry },
    );

    expect(started.async).toBe(true);
    expect(started.concurrency).toBe(2);
    expect(started.jobIds).toHaveLength(3);

    const waited = await jobManager.waitForJobs(started.jobIds, 10_000);
    expect(waited.completed).toBe(true);
    expect(waited.jobs.every((job) => job.status === "succeeded" && job.applied === true)).toBe(
      true,
    );
    const outcome = await started.waitForCompletion();
    expect(outcome.ok).toBe(true);
    expect(outcome.succeeded).toBe(3);

    // Verify queued cancellation skips starting cleanly.
    const cancelStart = startWorkerPoolBatchAsync(
      {
        repoRoot: REPO_ROOT,
        dataRoot,
        domain: "video",
        slotRole: "test_async_slot",
        projectId: "proj-cancel",
        configPath: pluginsPath,
        jobManager,
        allocationOverride: [{ slotIndex: 0, adapterId: "mock-local", model: "local-1" }],
        tasks: [
          { id: "c1", brief: "Slow 1", metadata: { tag: "c1", delayMs: 120 } },
          { id: "c2", brief: "Queued 2", metadata: { tag: "c2" } },
        ],
      },
      { executorRegistry: registry },
    );
    const cancelledJob = jobManager.cancelJob(cancelStart.jobIds[1]!);
    expect(cancelledJob.status).toBe("cancelled");
    const cancelWait = await jobManager.waitForJobs(cancelStart.jobIds, 10_000);
    expect(cancelWait.completed).toBe(true);
    expect(cancelWait.jobs[1]!.status).toBe("cancelled");
  });

  it("consolidates 305s+ long-form audio sections to <=24 and honors LRC blank timestamp terminators", () => {
    const sampleRate = 16_000;
    const durationSec = 305;
    const totalSamples = sampleRate * durationSec;
    const samples = new Int16Array(totalSamples);
    // Alternate energy windows every 4s across 305s so raw section segmentation creates >40 sections.
    for (let s = 0; s < totalSamples; s++) {
      const sec = s / sampleRate;
      const win = Math.floor(sec / 4);
      const amp = win % 2 === 0 ? 0.08 : 0.72;
      samples[s] = Math.round(
        Math.sin(2 * Math.PI * (win % 2 === 0 ? 220 : 90) * sec) * amp * 32767,
      );
    }
    const fps = 30;
    const beatFrames = Array.from({ length: 600 }, (_, i) => i * 15);
    const tempo = {
      estimatedBpm: 120,
      bpmConfidence: 0.9,
      bpmCandidates: [{ bpm: 120, confidence: 1 }],
      beatPhaseSec: 0,
      beatGridFrames: beatFrames,
      analysisMethod: "multiband_spectral_flux_comb" as const,
      beatFrames,
      dropFrames: [900, 3600, 6300],
    };
    const structure = extractAudioStructureFromSamples(samples, sampleRate, fps, tempo);
    expect(structure.sections.length).toBeGreaterThan(2);
    expect(structure.sections.length).toBeLessThanOrEqual(24);
    expect(structure.sections[0]!.id).toMatch(/^sec-1-/);
    for (let i = 1; i < structure.sections.length; i++) {
      expect(structure.sections[i]!.startFrame).toBe(structure.sections[i - 1]!.endFrame);
      expect(structure.sections[i]!.id).toMatch(new RegExp(`^sec-${i + 1}-`));
    }
    expect(() =>
      AudioAnalysisSchema.parse({
        assetId: "song-305s",
        durationSec,
        fps,
        estimatedBpm: 120,
        beatFrames: tempo.beatFrames,
        dropFrames: tempo.dropFrames,
        sections: structure.sections,
        silenceRanges: [],
        analysisRelativePath: "audio-analysis/song-305s.json",
      }),
    ).not.toThrow();

    const lrc = [
      "[00:08.00]First verse line before interlude",
      "[00:12.50]",
      "[00:32.50]Second verse line after 20s instrumental",
      "[00:36.00]",
    ].join("\n");
    const captions = parseLrcToCaptions(lrc, 60);
    expect(captions).toHaveLength(2);
    expect(captions[0]!.text).toBe("First verse line before interlude");
    expect(captions[0]!.startMs).toBe(8000);
    expect(captions[0]!.endMs).toBe(12500);
    expect(captions[1]!.text).toBe(" Second verse line after 20s instrumental");
    expect(captions[1]!.startMs).toBe(32500);
    expect(captions[1]!.endMs).toBe(36000);
  });

  it("restricts inheritProjectReferences to global anchors and enforces the <=8 cap without a blueprint", () => {
    const root = makeTmp("af-ref-cap-");
    const ctx = createMediaHandlers({ repoRoot: REPO_ROOT, dataRoot: path.join(root, "data") });
    closers.push(ctx.close);
    const projDir = path.join(root, "proj");
    ctx.workspace.createProject({
      id: "ref-cap-proj",
      projectDir: projDir,
      name: "Ref Cap Test",
      category: "music_video",
      blankCustom: true,
    });

    const imgFile = (name: string) => {
      const p = path.join(root, name);
      makeTinyPng(p);
      return p;
    };

    // Register 2 shot-like plates that MUST NOT be inherited + 10 global anchors that MUST cap at 8.
    importReference(ctx.workspace, "ref-cap-proj", {
      sourcePath: imgFile("first_frame.png"),
      scope: "project",
      role: "first_frame",
    });
    importReference(ctx.workspace, "ref-cap-proj", {
      sourcePath: imgFile("last_frame.png"),
      scope: "project",
      role: "last_frame",
    });
    for (let i = 0; i < 10; i++) {
      importReference(ctx.workspace, "ref-cap-proj", {
        sourcePath: imgFile(`anchor_${i}.png`),
        scope: "project",
        role: i === 0 ? "identity_truth" : i === 1 ? "style_anchor" : "prop_sheet",
      });
    }

    const prepared = prepareReferenceGeneration(
      ctx.workspace,
      "ref-cap-proj",
      ctx.workspace.loadProject("ref-cap-proj"),
      {
        prompt: "Rainy bus stop neon reflection",
        inheritProjectReferences: true,
      },
      REPO_ROOT,
    );

    expect(prepared.referenceImages).toHaveLength(8);
    expect(
      prepared.referenceImages.some((r) => r.role === "first_frame" || r.role === "last_frame"),
    ).toBe(false);
    expect(prepared.droppedReferences).toHaveLength(2);
    expect(prepared.lintIssues.some((i) => i.code === "PROJECT_REFERENCES_OVER_LIMIT")).toBe(true);
  });

  it("fixes asset_manage(id), storyboard_manage(validate) missing assets, renderer fail-fast, and extend_clip ledger lookup", async () => {
    const root = makeTmp("af-wave1b-");
    const ctx = createMediaHandlers({ repoRoot: REPO_ROOT, dataRoot: path.join(root, "data") });
    closers.push(ctx.close);
    const invoke = (tool: string, args: Record<string, unknown>) => ctx.handlers[tool]!(args);
    const projDir = path.join(root, "proj");
    await invoke("media_project", {
      action: "create",
      projectId: "w1b-proj",
      projectDir: projDir,
      category: "music_video",
      blankCustom: true,
      proposalApprovalMode: "waived_by_user",
      checkAccounts: false,
    });

    // 1. asset_manage(import) respects `id` alias and echoes top-level `assetId`.
    const samplePng = path.join(root, "cover.png");
    makeTinyPng(samplePng);
    const imp = (
      await invoke("asset_manage", {
        action: "import",
        projectId: "w1b-proj",
        sourcePath: samplePng,
        kind: "image",
        id: "hero-cover-alias",
      })
    ).data as Record<string, any>;
    expect(imp.asset.id).toBe("hero-cover-alias");
    expect(imp.assetId).toBe("hero-cover-alias");

    // 2. storyboard_manage(validate) catches missing backgroundAudioAssetId.
    const current = ctx.workspace.loadProject("w1b-proj");
    const badSb = { ...current.storyboard, backgroundAudioAssetId: "nonexistent-bgm-id" };
    const validated = (
      await invoke("storyboard_manage", {
        action: "validate",
        projectId: "w1b-proj",
        storyboard: badSb,
      })
    ).data as Record<string, any>;
    expect(validated.ok).toBe(false);
    expect(validated.missingAssets).toHaveLength(1);
    expect(validated.missingAssets[0].assetId).toBe("nonexistent-bgm-id");

    // 3. VideoRenderer.renderFinal fails fast before bundling when audio asset is unregistered.
    ctx.workspace.updateStoryboard("w1b-proj", badSb);
    await expect(ctx.renderer.renderFinal("w1b-proj")).rejects.toThrow(/Render preflight failed/i);

    // 4. extend_clip finds jobId inside `<projectDir>/diffusion/jobs.json` and extracts tail frame.
    const diffusionDir = path.join(projDir, "diffusion");
    fs.mkdirSync(diffusionDir, { recursive: true });
    const mp4Path = path.join(diffusionDir, "clip-01.mp4");
    makeSyntheticMp4(mp4Path, 0.5);
    const ledger = new DiffusionJobLedger(diffusionDir);
    const nowIso = new Date().toISOString();
    ledger.upsert(
      DiffusionJobRecordSchema.parse({
        jobId: "diff-job-42",
        providerId: "kling-cli",
        mode: "i2v",
        stage: "final",
        status: "completed",
        prompt: "Rainy Tokyo alley",
        promptHash: sha256String("Rainy Tokyo alley"),
        cacheKey: sha256String("diff-job-42-cache"),
        outputPath: mp4Path,
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
    );

    // Extending will locate diff-job-42 in diffusion/jobs.json, extract its tail frame, and then
    // invoke diffusion_video (which fails only on disabled provider, NOT on missing jobId!).
    await expect(
      invoke("media_produce", {
        action: "extend_clip",
        projectId: "w1b-proj",
        jobId: "diff-job-42",
        prompt: "Continue walking under neon rain",
      }),
    ).rejects.not.toThrow(/could not find a completed clip for jobId/i);
    // Verify tail frame asset was actually extracted and registered into the project!
    const afterExtend = ctx.workspace.loadProject("w1b-proj");
    expect(afterExtend.assets.some((a) => a.id.includes("_tail_"))).toBe(true);
  });

  it("authors multi-shot shards via startVideoWorkerBatchAsync with real tsc and records platform_role provenance", async () => {
    const root = makeTmp("af-sharded-worker-");
    const dataRoot = path.join(root, "data");
    const projDir = path.join(root, "proj");
    const pluginsPath = path.join(root, "plugins.json");
    writeAllRolesEnabledPluginsConfig(pluginsPath);
    const jobManager = new PersistedWorkerJobManager(dataRoot);
    const ctx = createMediaHandlers({
      repoRoot: REPO_ROOT,
      dataRoot,
      legacyPluginsConfigPath: pluginsPath,
    });
    closers.push(ctx.close);
    const proj = ctx.workspace.createProject({
      id: "shard-mv",
      projectDir: projDir,
      name: "Sharded MV",
      category: "music_video",
      blankCustom: true,
    });
    ctx.workspace.updateStoryboard(proj.id, {
      ...proj.storyboard,
      shots: [
        {
          id: "s01",
          title: "Shot 1",
          kind: "custom",
          customFile: "shots/s01.tsx",
          durationInFrames: 90,
          transition: "cut",
          props: {},
        },
        {
          id: "s02",
          title: "Shot 2",
          kind: "custom",
          customFile: "shots/s02.tsx",
          durationInFrames: 90,
          transition: "fade",
          props: {},
        },
      ],
    });

    const validShot = (label: string) => `
import type React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import type { CustomShotProps } from "videocreator/primitives";

export const CustomShot: React.FC<CustomShotProps> = () => {
  const frame = useCurrentFrame();
  return (
    <AbsoluteFill style={{ backgroundColor: "#0a0f1f" }}>
      <svg width={1920} height={1080} viewBox="0 0 1920 1080">
        <circle cx={960} cy={540} r={80 + (frame % 30)} fill="#f4c95d" />
        <text x={960} y={540} fill="#ffffff">${label}</text>
      </svg>
    </AbsoluteFill>
  );
};
`;

    const registry = makeMockDirectRegistry((workDir) => {
      fs.writeFileSync(path.join(workDir, "output", "s01.tsx"), validShot("S01"), "utf8");
      fs.writeFileSync(path.join(workDir, "output", "s02.tsx"), validShot("S02"), "utf8");
    });

    const started = startVideoWorkerBatchAsync({
      repoRoot: REPO_ROOT,
      dataRoot,
      workspace: ctx.workspace,
      projectId: proj.id,
      roleInstance: "video_shot_coder",
      configPath: pluginsPath,
      jobManager,
      registry,
      allocationOverride: [{ slotIndex: 0, adapterId: "mock-local", model: "local-coder" }],
      tasks: [
        {
          id: "shard-s01-s02",
          roleInstance: "video_shot_coder",
          shotIds: ["s01", "s02"],
          objective: "Author shots s01 and s02 together",
        },
      ],
    });

    expect(started.async).toBe(true);
    expect(started.jobIds).toHaveLength(1);
    const waited = await jobManager.waitForJobs(started.jobIds, 30_000);
    expect(waited.completed).toBe(true);
    expect(waited.jobs[0]!.status).toBe("succeeded");
    expect(waited.jobs[0]!.applied).toBe(true);
    expect(waited.jobs[0]!.outputMeta?.relativePaths).toEqual(["shots/s01.tsx", "shots/s02.tsx"]);
    expect(fs.existsSync(path.join(projDir, "shots", "s01.tsx"))).toBe(true);
    expect(fs.existsSync(path.join(projDir, "shots", "s02.tsx"))).toBe(true);

    const prov = ctx.workspace.listRoleProvenance(proj.id);
    expect(prov.some((p) => p.role === "worker" && p.authoredBy === "platform_role")).toBe(true);

    // Mixed-role dryRun batch via worker_and_handoff groups both microkernel roles cleanly.
    const mixedDry = (
      await ctx.handlers.worker_and_handoff!({
        action: "worker_batch",
        projectId: proj.id,
        dryRun: true,
        tasks: [
          { role: "video_world_architect", moduleName: "rain_world", brief: "Build shared world" },
          { role: "video_shot_coder", shotIds: ["s01", "s02"], brief: "Build shots s01-s02" },
        ],
      })
    ).data as Record<string, any>;
    expect(mixedDry.ok).toBe(true);
    expect(mixedDry.groups).toHaveLength(2);
    expect(mixedDry.total).toBe(2);
  });

  it("soft-gates unjustified External Brain role bypasses and downgrades the delivery report with a red CAUTION banner", async () => {
    const root = makeTmp("af-softgate-report-");
    const pluginsPath = path.join(root, "plugins.json");
    writeAllRolesEnabledPluginsConfig(pluginsPath);
    const ctx = createMediaHandlers({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(root, "data"),
      legacyPluginsConfigPath: pluginsPath,
    });
    closers.push(ctx.close);
    const invoke = (tool: string, args: Record<string, unknown>) => ctx.handlers[tool]!(args);

    // 1. Direct media_ideation(save) without directorRunId triggers soft-gate warning.
    const savedIdeation = (
      await invoke("media_ideation", {
        action: "save",
        projectId: "bypass-proj",
        bundle: makeProposalBundle(),
      })
    ).data as Record<string, any>;
    expect(savedIdeation.roleDispatchAdvisory).toContain("[ROLE_BYPASS_WARNING]");
    expect(savedIdeation.roleProvenance.bypassSeverity).toBe("unjustified_bypass");

    await invoke("media_ideation", {
      action: "select",
      bundleId: savedIdeation.id,
      selectedProposalId: "opt-a",
    });

    // 2. media_project(create) inherits Director bypass provenance from the proposal bundle.
    const projDir = path.join(root, "proj-bypass");
    await invoke("media_project", {
      action: "create",
      projectId: "bypass-proj",
      projectDir: projDir,
      category: "music_video",
      blankCustom: true,
      proposalBundleId: savedIdeation.id,
      proposalOptionId: "opt-a",
      checkAccounts: false,
    });
    expect(ctx.workspace.listRoleProvenance("bypass-proj")).toHaveLength(1);
    expect(ctx.workspace.listRoleProvenance("bypass-proj")[0]!.role).toBe("director");

    // 3. Direct shot_code(write_shot) triggers worker bypass warning.
    const shotCode = `
import type React from "react";
import { AbsoluteFill } from "remotion";
import type { CustomShotProps } from "videocreator/primitives";
export const CustomShot: React.FC<CustomShotProps> = () => (
  <AbsoluteFill style={{ backgroundColor: "#111" }}>
    <svg width={1920} height={1080}><rect width={1920} height={1080} fill="#111" /></svg>
  </AbsoluteFill>
);
`;
    const firstShotId = ctx.workspace.loadProject("bypass-proj").storyboard.shots[0]!.id;
    const shotWrite = (
      await invoke("shot_code", {
        action: "write_shot",
        projectId: "bypass-proj",
        shotId: firstShotId,
        code: shotCode,
      })
    ).data as Record<string, any>;
    expect(shotWrite.ok).toBe(true);
    expect(shotWrite.roleDispatchAdvisory).toContain("[ROLE_BYPASS_WARNING]");

    // 4. Direct submit_review as external_brain without failedRunId triggers visual_reviewer bypass warning.
    const reviewSubmit = (
      await invoke("qc_and_report", {
        action: "submit_review",
        projectId: "bypass-proj",
        reviewerExecutor: "external_brain",
        verdict: "approve",
        summary: "Self-approved without platform reviewer",
        aestheticScorecard: {
          openingHook: 8,
          compositionDepth: 8,
          identityCohesion: 8,
          motionBeatEnergy: 8,
          typographyIntegration: 8,
          lightingFinish: 8,
          narrativeArc: 8,
        },
      })
    ).data as Record<string, any>;
    expect(reviewSubmit.roleDispatchAdvisory).toContain("[ROLE_BYPASS_WARNING]");

    // 5. Write valid passing QC bound to live contentHash and build report -> soft-downgraded!
    const project = ctx.workspace.loadProject("bypass-proj");
    const liveHash = ctx.workspace.computeLiveContentHash("bypass-proj");
    const contactSheetPath = path.join(projDir, "qc", "contact-sheet.png");
    fs.mkdirSync(path.dirname(contactSheetPath), { recursive: true });
    makeTinyPng(contactSheetPath);
    const finalMp4 = path.join(projDir, "renders", "final.mp4");
    fs.mkdirSync(path.dirname(finalMp4), { recursive: true });
    makeSyntheticMp4(finalMp4, 0.4);
    const videoSha = sha256String(fs.readFileSync(finalMp4));
    const sheetSha = sha256String(fs.readFileSync(contactSheetPath));
    const qcReport = QcReportSchema.parse({
      qcId: "qc-pass-1",
      projectId: "bypass-proj",
      projectRevision: project.revision,
      contentHash: liveHash,
      videoRelativePath: "renders/final.mp4",
      videoSha256: videoSha,
      expectedWidth: project.storyboard.width,
      expectedHeight: project.storyboard.height,
      expectedFps: project.storyboard.fps,
      expectedDurationSec: 3,
      requireAudio: false,
      probe: {
        durationSec: 3,
        width: project.storyboard.width,
        height: project.storyboard.height,
        fps: project.storyboard.fps,
        videoCodec: "h264",
        hasAudio: false,
        fileBytes: fs.statSync(finalMp4).size,
      },
      blackFrameRatio: 0,
      contactSheetRelativePath: "qc/contact-sheet.png",
      contactSheetSha256: sheetSha,
      keyframeRelativePaths: [],
      checks: [
        {
          id: "resolution",
          name: "Resolution",
          passed: true,
          severity: "blocking",
          expected: "1920x1080",
          actual: "1920x1080",
          message: "ok",
        },
      ],
      state: "passed",
      unverifiedItems: [],
      createdAt: new Date().toISOString(),
    });
    fs.writeFileSync(path.join(projDir, "qc", "latest.json"), JSON.stringify(qcReport, null, 2));

    const built = new ReportBuilder(ctx.workspace).buildReport("bypass-proj");
    expect(built.deliveryGateStatus).toBe("approved_with_role_bypass_warning");
    expect(built.roleProvenance?.downgraded).toBe(true);
    expect(built.roleProvenance?.bypassedRoles.sort()).toEqual([
      "director",
      "visual_reviewer",
      "worker",
    ]);
    const reportMd = fs.readFileSync(path.join(projDir, built.reportMarkdownRelativePath), "utf8");
    expect(reportMd).toContain("> [!CAUTION]");
    expect(reportMd).toContain("ROLE BYPASS DETECTED — DELIVERY REPORT DOWNGRADED");
    expect(reportMd).toContain("## Role provenance");

    // 6. Clean project with justified fallback + platform_role provenance stays delivery_approved!
    const cleanDir = path.join(root, "proj-clean");
    await invoke("media_project", {
      action: "create",
      projectId: "clean-proj",
      projectDir: cleanDir,
      category: "music_video",
      blankCustom: true,
      proposalApprovalMode: "waived_by_user",
      checkAccounts: false,
    });
    ctx.workspace.recordRoleProvenance("clean-proj", {
      role: "visual_reviewer",
      roleInstance: "video_aesthetic_critic",
      action: "qc_and_report(visual_review)",
      authoredBy: "platform_role",
      bypassSeverity: "none",
      outcome: "failed",
      runId: "rev-fail-404",
      recordedAt: new Date().toISOString(),
    });
    const cleanReview = (
      await invoke("qc_and_report", {
        action: "submit_review",
        projectId: "clean-proj",
        reviewerExecutor: "external_brain",
        failedRunId: "rev-fail-404",
        selfReviewReason: "Platform VLM unavailable after upstream 503",
        verdict: "approve",
        summary: "Justified fallback review",
        aestheticScorecard: {
          openingHook: 8,
          compositionDepth: 8,
          identityCohesion: 8,
          motionBeatEnergy: 8,
          typographyIntegration: 8,
          lightingFinish: 8,
          narrativeArc: 8,
        },
      })
    ).data as Record<string, any>;
    expect(cleanReview.roleProvenance.bypassSeverity).toBe("justified_fallback");
    const cleanProj = ctx.workspace.loadProject("clean-proj");
    const cleanHash = ctx.workspace.computeLiveContentHash("clean-proj");
    const cleanSheet = path.join(cleanDir, "qc", "contact-sheet.png");
    fs.mkdirSync(path.dirname(cleanSheet), { recursive: true });
    makeTinyPng(cleanSheet);
    const cleanMp4 = path.join(cleanDir, "renders", "final.mp4");
    fs.mkdirSync(path.dirname(cleanMp4), { recursive: true });
    makeSyntheticMp4(cleanMp4, 0.4);
    fs.writeFileSync(
      path.join(cleanDir, "qc", "latest.json"),
      JSON.stringify({
        ...qcReport,
        projectId: "clean-proj",
        projectRevision: cleanProj.revision,
        contentHash: cleanHash,
        videoSha256: sha256String(fs.readFileSync(cleanMp4)),
        contactSheetSha256: sha256String(fs.readFileSync(cleanSheet)),
      }),
    );
    const cleanBuilt = new ReportBuilder(ctx.workspace).buildReport("clean-proj");
    expect(cleanBuilt.deliveryGateStatus).toBe("delivery_approved");
    expect(cleanBuilt.roleProvenance?.downgraded).toBe(false);
    const cleanMd = fs.readFileSync(
      path.join(cleanDir, cleanBuilt.reportMarkdownRelativePath),
      "utf8",
    );
    expect(cleanMd).not.toContain("> [!CAUTION]");
    expect(cleanMd).toContain("## Role provenance");

    // 7. Gateway instructions reflect mandatory-by-default platform role dispatch.
    expect(GATEWAY_INSTRUCTIONS).toContain("role-brain-core");
    expect(GATEWAY_INSTRUCTIONS).toContain("soft-gate");
  });
});
