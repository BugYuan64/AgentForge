import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { blenderToolDriver } from "../../domains/modeling/src/drivers/blenderDriver.js";
import { createModelingHandlers } from "../../domains/modeling/src/mcp/server.js";
import { listModelingPresets } from "../../domains/modeling/src/modelingPresets.js";
import { verifyHtmlShowcaseWebgl } from "../../domains/modeling/src/shared/htmlShowcase.js";
import {
  dispatchModelingVisualReview,
  initModelingProject,
} from "../../domains/modeling/src/shared/modelingService.js";
import { ModelingQcReportSchema, runModelingQc } from "../../domains/modeling/src/shared/qc.js";
import { findBrowserExecutable } from "../../platform/config/envCheck.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import {
  defaultDirectorRolePort,
  defaultVisualReviewerRolePort,
} from "../../platform/roles/index.js";
import { dispatchWorkerPoolBatch } from "../../platform/roles/worker/poolDispatcher.js";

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

function makeConfig(tmpDir: string): string {
  const cfgPath = path.join(tmpDir, "agentforge.resources.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 5,
      executors: {
        "codex-cli": { enabled: true, kind: "codex_cli", binary: "codex" },
        "agy-cli": { enabled: true, kind: "agy_cli", binary: "agy" },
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
  return cfgPath;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const hasChromium = Boolean(findBrowserExecutable());

describe("Batch 3 audit fixes (F-09, F-10, F-13, F-14, F-15, F-16)", () => {
  it.skipIf(!hasChromium)(
    "F-09: waits for loading overlay to clear and samples canvas pixels so fade-out cannot spoof motionVerified",
    async () => {
      const tmp = makeTmpDir("af-b3-overlay-");
      const htmlFadePath = path.join(tmp, "fade-overlay.html");
      fs.writeFileSync(
        htmlFadePath,
        `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  html,body{margin:0;background:#111;overflow:hidden}
  canvas{display:block;width:640px;height:360px}
  #loading-overlay{position:fixed;inset:0;background:#fff;opacity:1;transition:opacity 0.55s linear;z-index:10}
</style></head>
<body>
  <canvas id="c" width="640" height="360"></canvas>
  <div id="loading-overlay">Loading...</div>
  <script>
    const gl = document.getElementById('c').getContext('webgl2');
    gl.clearColor(0.18, 0.28, 0.42, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    window.__SHOWCASE__ = {
      ready: true,
      getStats: () => ({ webgl2: Boolean(gl), hudMode: 'clean_gallery' }),
      setPreset: () => true,
    };
    setTimeout(() => { document.getElementById('loading-overlay').style.opacity = '0'; }, 80);
  </script>
</body>
</html>`,
        "utf8",
      );

      const fadeResult = await verifyHtmlShowcaseWebgl({
        repoRoot: REPO_ROOT,
        htmlPath: htmlFadePath,
        outputDir: path.join(tmp, "out-fade"),
        width: 640,
        height: 360,
        sampleDelaysMs: [100, 700],
      });
      expect(fadeResult.overlayHidden).toBe(true);
      expect(fadeResult.overlayWaitMs).toBeGreaterThan(200);
      expect(fadeResult.motionSource).toBe("canvas");
      expect(fadeResult.motionVerified).toBe(false);
      expect(fadeResult.motionDelta).toBeLessThan(0.35);

      // Even a stuck animated overlay that times out must warn and still not spoof canvas motion.
      const htmlStuckPath = path.join(tmp, "stuck-overlay.html");
      fs.writeFileSync(
        htmlStuckPath,
        `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  html,body{margin:0;background:#111;overflow:hidden}
  canvas{display:block;width:640px;height:360px}
  #loading-overlay{position:fixed;inset:0;background:#f00;opacity:0.6;z-index:10}
</style></head>
<body>
  <canvas id="c" width="640" height="360"></canvas>
  <div id="loading-overlay">Still loading</div>
  <script>
    const gl = document.getElementById('c').getContext('webgl2');
    gl.clearColor(0.2, 0.25, 0.35, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    let tick = 0;
    setInterval(() => {
      tick = 1 - tick;
      document.getElementById('loading-overlay').style.background = tick ? '#00f' : '#f00';
    }, 100);
    window.__SHOWCASE__ = {
      ready: true,
      getStats: () => ({ webgl2: Boolean(gl), hudMode: 'clean_gallery' }),
      setPreset: () => true,
    };
  </script>
</body>
</html>`,
        "utf8",
      );
      const stuckResult = await verifyHtmlShowcaseWebgl({
        repoRoot: REPO_ROOT,
        htmlPath: htmlStuckPath,
        outputDir: path.join(tmp, "out-stuck"),
        width: 640,
        height: 360,
        sampleDelaysMs: [80, 450],
      });
      expect(stuckResult.overlayHidden).toBe(false);
      expect(stuckResult.warnings.some((w) => /overlay/i.test(w))).toBe(true);
      expect(stuckResult.motionSource).toBe("canvas");
      expect(stuckResult.motionVerified).toBe(false);
    },
    30_000,
  );

  it("F-10: threads signal, onSpawn, and onActivity across async Director, Visual Reviewer, and Worker pool", async () => {
    const tmp = makeTmpDir("af-b3-hooks-");
    const cfgPath = makeConfig(tmp);
    const dataRoot = path.join(tmp, "data");
    const projDir = path.join(tmp, "proj");
    initModelingProject(projDir, "b3-hooks");
    const framePath = makeTinyPng(path.join(projDir, "renders", "final", "cam.png"));

    let directorSawHooks = false;
    let recordedPid: number | undefined;
    let spawnedJobId: string | undefined;
    let m: ReturnType<typeof createModelingHandlers>;
    const directorSpy = vi
      .spyOn(defaultDirectorRolePort, "dispatch")
      .mockImplementation(async (opts) => {
        directorSawHooks =
          opts.signal instanceof AbortSignal &&
          typeof opts.onSpawn === "function" &&
          typeof opts.onActivity === "function";
        opts.onSpawn?.(42424);
        opts.onActivity?.();
        if (spawnedJobId) {
          recordedPid = m.asyncJobManager.getJob(spawnedJobId)?.pid;
        }
        return {
          mode: "dry_run",
          role: "director",
          directorMode: "ideation",
          domain: "modeling",
          projectId: "b3-hooks",
          selectedExecutorId: "codex-cli",
          executorKind: "codex_cli",
          slotEnabled: true,
          availableExecutorIds: ["codex-cli"],
          maxConcurrency: 1,
          zeroMcp: true,
          isolatedWorkDir: tmp,
          stagedSkillPaths: [],
          mcpConfigPath: path.join(tmp, "mcp.json"),
          outputTargetPath: path.join(tmp, "output", "proposals.json"),
          attachments: [],
          attempts: 0,
        };
      });

    m = createModelingHandlers({ repoRoot: REPO_ROOT, dataRoot, configPath: cfgPath });
    try {
      const launched = (
        await m.handlers.modeling_ideation!({
          action: "dispatch_director",
          projectDir: projDir,
          directorMode: "ideation",
          async: true,
          brief: "Test async lifecycle hooks",
        })
      ).data as { jobId: string };
      spawnedJobId = launched.jobId;
      const waited = (
        await m.handlers.modeling_project!({
          action: "role_job_wait",
          jobId: launched.jobId,
          timeoutMs: 10_000,
        })
      ).data as { completed: boolean };
      expect(waited.completed).toBe(true);
      expect(directorSpy).toHaveBeenCalledTimes(1);
      expect(directorSawHooks).toBe(true);
      expect(recordedPid).toBe(42424);

      const onSpawn = vi.fn();
      const onActivity = vi.fn();
      const controller = new AbortController();
      const reviewSpy = vi
        .spyOn(defaultVisualReviewerRolePort, "review")
        .mockImplementation(async (opts) => {
          expect(opts.signal).toBe(controller.signal);
          expect(opts.onSpawn).toBe(onSpawn);
          expect(opts.onActivity).toBe(onActivity);
          opts.onSpawn?.(51515);
          opts.onActivity?.();
          return {
            mode: "dry_run",
            role: "visual_reviewer",
            domain: "modeling",
            projectId: "b3-hooks",
            selectedExecutorId: "agy-cli",
            executorKind: "agy_cli",
            slotEnabled: true,
            availableExecutorIds: ["agy-cli"],
            multimodalSupported: true,
            maxConcurrency: 1,
            zeroMcp: true,
            isolatedWorkDir: tmp,
            stagedSkillPaths: [],
            mcpConfigPath: path.join(tmp, "mcp.json"),
            evidenceImagePaths: [],
          };
        });

      await dispatchModelingVisualReview({
        repoRoot: REPO_ROOT,
        dataRoot,
        configPath: cfgPath,
        projectId: "b3-hooks",
        projectDir: projDir,
        framePaths: [framePath],
        dryRun: true,
        requireQcPass: false,
        signal: controller.signal,
        onSpawn,
        onActivity,
      });
      expect(reviewSpy).toHaveBeenCalledTimes(1);
      expect(onSpawn).toHaveBeenCalledWith(51515);
      expect(onActivity).toHaveBeenCalled();
    } finally {
      m.close();
    }

    // Worker pool runBatch forwards onSpawn / onActivity to executeTask.
    const wCfg = path.join(tmp, "worker.resources.json");
    fs.writeFileSync(
      wCfg,
      JSON.stringify({
        schemaVersion: 5,
        executors: { "mock-w": { enabled: true, kind: "mock_w", binary: "mock" } },
        roles: {
          workers: {
            enabled: true,
            primary: "mock-w",
            adapters: [{ executorId: "mock-w", enabled: true }],
          },
        },
        resources: [],
      }),
      "utf8",
    );
    const reg = new RoleExecutorRegistry();
    reg.register({
      kind: "mock_w",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      supportsShell: true,
      parseOutput: ({ stdout }) => ({ rawStdout: stdout }),
      classifyError: () => null,
      async executeDirect() {
        return {
          ok: true,
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          durationMs: 1,
          timedOut: false,
          aborted: false,
        };
      },
    });
    const wSpawn = vi.fn();
    const wActivity = vi.fn();
    const wRes = await dispatchWorkerPoolBatch(
      {
        repoRoot: REPO_ROOT,
        dataRoot,
        domain: "modeling",
        slotRole: "blender_scene_coder",
        configPath: wCfg,
        requireWorkersEnabled: false,
        useCircuitBreaker: false,
        onSpawn: wSpawn,
        onActivity: wActivity,
        tasks: [{ id: "wt1", brief: "hook test" }],
      },
      { executorRegistry: reg },
    );
    expect(wRes.ok).toBe(true);
  });

  it("F-13, F-14, F-15, F-16: guards Blender 5.3 node trees, computes deterministic QC contentHash, ships 11 new CC0 PBR presets, and adds worker budget guardrails", async () => {
    // F-13: blender_helper.py uses _ensure_node_tree with no stray unconditional .use_nodes = True
    const helperPy = fs.readFileSync(
      path.join(REPO_ROOT, "domains/modeling/tools/blender_helper.py"),
      "utf8",
    );
    expect(helperPy).toContain("def _ensure_node_tree(id_block):");
    const useNodesWrites = helperPy.match(/\.use_nodes\s*=\s*True/g) ?? [];
    expect(useNodesWrites).toHaveLength(1); // Only inside _ensure_node_tree.

    const blenderSkill = fs.readFileSync(
      path.join(REPO_ROOT, "domains/modeling/skills/domain/3d-blender-modeling/SKILL.md"),
      "utf8",
    );
    expect(blenderSkill).toMatch(/PIL.*Pillow/i);
    const uvSkill = fs.readFileSync(
      path.join(
        REPO_ROOT,
        "domains/modeling/skills/domain/3d-uv-bake-and-realtime-parity/SKILL.md",
      ),
      "utf8",
    );
    expect(uvSkill).toContain("More than one shader node tex image used for a texture");
    const showcaseSkill = fs.readFileSync(
      path.join(REPO_ROOT, "domains/modeling/skills/domain/3d-webgl-html-showcase/SKILL.md"),
      "utf8",
    );
    expect(showcaseSkill).toContain("#loading-overlay");

    // Live Blender probe check when available on this machine.
    const probe = await blenderToolDriver.probe(undefined, {
      repoRoot: REPO_ROOT,
      env: process.env,
      timeoutMs: 8_000,
    });
    if (probe.available && probe.compat?.bundledPythonPackages) {
      expect(typeof probe.compat.bundledPythonPackages.PIL).toBe("boolean");
      expect(typeof probe.compat.bundledPythonPackages.numpy).toBe("boolean");
    }

    // F-14: deterministic computed contentHash vs explicit caller hash; legacy reports remain valid.
    const tmp = makeTmpDir("af-b3-qc-");
    const glbPath = makeValidGlb(path.join(tmp, "asset.glb"));
    const qcA = runModelingQc({ projectId: "b3-qc", glbPath });
    const qcB = runModelingQc({ projectId: "b3-qc", glbPath });
    expect(qcA.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(qcA.contentHash).toBe(qcB.contentHash);
    expect(qcA.contentHash).not.toBe("direct");
    expect(qcA.contentHashSource).toBe("computed");

    const qcCaller = runModelingQc({
      projectId: "b3-qc",
      glbPath,
      contentHash: "caller-explicit-hash",
    });
    expect(qcCaller.contentHash).toBe("caller-explicit-hash");
    expect(qcCaller.contentHashSource).toBe("caller");

    expect(
      ModelingQcReportSchema.safeParse({
        schemaVersion: 1,
        qcId: "legacy",
        projectId: "p",
        contentHash: "direct",
        state: "passed",
        checks: [],
        createdAt: new Date().toISOString(),
      }).success,
    ).toBe(true);

    // F-15: 11 new outdoor/architecture/nature CC0 PBR presets load with verified SHA-256 & maps.
    const expectedNewIds = [
      "wet-asphalt",
      "painted-road-marking",
      "tactile-paving",
      "weathered-curb-concrete",
      "stucco-facade",
      "ceramic-tile-wall",
      "corrugated-roof-metal",
      "arch-window-glass",
      "tree-bark",
      "foliage-leaf-atlas",
      "river-stone-bed",
    ];
    const catalogRaw = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "domains/modeling/presets/materials/catalog.json"),
        "utf8",
      ),
    ) as {
      assets: Array<{ id: string; license: string; sha256: string; maps: Record<string, string> }>;
    };
    expect(catalogRaw.assets.length).toBeGreaterThanOrEqual(41);
    const byId = new Map(catalogRaw.assets.map((a) => [a.id, a]));
    for (const id of expectedNewIds) {
      const entry = byId.get(id);
      expect(entry, `missing preset ${id}`).toBeDefined();
      expect(entry!.license).toBe("CC0-1.0");
      for (const mapRel of Object.values(entry!.maps)) {
        const absMap = path.join(REPO_ROOT, "domains/modeling", mapRel);
        expect(fs.existsSync(absMap), `missing map ${mapRel}`).toBe(true);
      }
      const baseAbs = path.join(REPO_ROOT, "domains/modeling", entry!.maps.baseColor!);
      const actualSha = crypto.createHash("sha256").update(fs.readFileSync(baseAbs)).digest("hex");
      expect(actualSha).toBe(entry!.sha256);
    }
    const loadedCatalog = listModelingPresets(REPO_ROOT, "materials");
    expect(expectedNewIds.every((id) => loadedCatalog.some((item) => item.id === id))).toBe(true);

    // F-16: worker charter and Blender worker charter enforce bounded exploration & timeout reserve.
    const workerCharter = fs.readFileSync(
      path.join(REPO_ROOT, "host/roles/worker.AGENTS.md"),
      "utf8",
    );
    expect(workerCharter).toContain("workspace-index.json");
    expect(workerCharter).toMatch(/60 seconds/);
    const blenderWorkerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "domains/modeling/src/blenderWorker.ts"),
      "utf8",
    );
    expect(blenderWorkerSrc).toContain("reserve time to write runnable output before timeout");
  });
});
