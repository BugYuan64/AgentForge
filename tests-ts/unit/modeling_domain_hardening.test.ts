import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { inspectGlbBuffer } from "../../domains/modeling/src/shared/glbInspect.js";
import {
  buildHtmlShowcase,
  verifyHtmlShowcaseWebgl,
} from "../../domains/modeling/src/shared/htmlShowcase.js";
import { generateParityStarterShowcaseTs } from "../../domains/modeling/src/shared/modelingParity.js";
import {
  extractOpenFindingsFromReviewHistory,
  type ModelingReviewEntry,
} from "../../domains/modeling/src/shared/modelingService.js";
import { runModelingQc } from "../../domains/modeling/src/shared/qc.js";
import { findBrowserExecutable } from "../../platform/config/envCheck.js";
import { UPSTREAM_STREAM_ERROR_CODE } from "../../platform/contracts/executorRuntime.js";
import {
  PlatformOpenFindingSchema,
  PlatformVisualEvidenceBundleSchema,
} from "../../platform/contracts/expertSlots.js";
import { sha256Buffer } from "../../platform/core/hash.js";
import { runFfmpegSync } from "../../platform/drivers/ffmpegDriver.js";
import { runExecutorPreflight } from "../../platform/executors/preflight.js";
import { executePlatformRoleTask } from "../../platform/roles/shared/roleKernel.js";
import { dispatchPlatformVisualReview } from "../../platform/roles/visual-reviewer/dispatcher.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-mod-hardening-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeGlbWithMaterial(material: Record<string, unknown>): Buffer {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const norm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const binRaw = Buffer.concat([
    Buffer.from(pos.buffer),
    Buffer.from(uv.buffer),
    Buffer.from(norm.buffer),
  ]);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const bin = binPad ? Buffer.concat([binRaw, Buffer.alloc(binPad)]) : binRaw;
  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, TEXCOORD_0: 1, NORMAL: 2 },
            material: 0,
          },
        ],
      },
    ],
    materials: [material],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: uv.byteLength },
      { buffer: 0, byteOffset: pos.byteLength + uv.byteLength, byteLength: norm.byteLength },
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
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC2" },
      { bufferView: 2, componentType: 5126, count: 3, type: "VEC3" },
    ],
  };
  const jsonRaw = Buffer.from(JSON.stringify(doc), "utf8");
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const json = jsonPad ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;
  const total = 12 + 8 + json.length + 8 + bin.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(json.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  json.copy(out, 20);
  const binOff = 20 + json.length;
  out.writeUInt32LE(bin.length, binOff);
  out.writeUInt32LE(0x004e4942, binOff + 4);
  bin.copy(out, binOff + 8);
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("modeling domain hardening regressions", () => {
  it("truncates long open findings and previousIssues to 1800 chars without Zod failure", () => {
    const longText = `${"A".repeat(1950)}\uD83D\uDE00`;
    const history: ModelingReviewEntry[] = [
      {
        round: 1,
        reviewId: "rev_1",
        verdict: "revise",
        summary: "Needs material polish.",
        createdAt: "2026-12-30T00:00:00Z",
        openFindings: [
          {
            findingId: "r1_prior",
            targetId: "car_body",
            severity: "blocking",
            category: "lighting_material",
            message: "B".repeat(1800),
            round: 1,
            source: "issue",
          },
        ],
        report: {
          reviewId: "rev_1",
          domain: "modeling",
          projectId: "proj_test",
          round: 1,
          reviewerExecutor: "agy-cli",
          multimodalVerified: true,
          verdict: "revise",
          summary: "Needs material polish.",
          styleFidelityFindings: [`[fail] ${longText}`],
          issues: [
            {
              targetId: "fault_rock",
              severity: "blocking",
              category: "lighting_material",
              message: longText,
              suggestedFix: "Bake seamless PBR maps.",
            },
          ],
          affectedTargetIds: ["fault_rock"],
          evidenceImagePaths: [],
          createdAt: "2026-12-30T00:00:00Z",
        },
      },
    ];

    const findings = extractOpenFindingsFromReviewHistory(history, [longText]);
    expect(findings.length).toBeGreaterThanOrEqual(3);
    for (const finding of findings) {
      expect(finding.message.length).toBeLessThanOrEqual(1800);
      expect(PlatformOpenFindingSchema.safeParse(finding).success).toBe(true);
    }

    const bundle = PlatformVisualEvidenceBundleSchema.safeParse({
      domain: "modeling",
      projectId: "proj_test",
      evidenceImages: [],
      round: 2,
      previousIssues: [longText.slice(0, 1800)],
      openFindings: findings,
    });
    expect(bundle.success).toBe(true);
  });

  it("recovers valid staged role output only when errorCode matches recoverOnErrorCodes", async () => {
    const dir = makeTempDir();
    const outDir = path.join(dir, "output");
    fs.mkdirSync(outDir, { recursive: true });
    const artifactFile = path.join(outDir, "review.json");
    fs.writeFileSync(artifactFile, JSON.stringify({ verdict: "revise" }), "utf8");

    const validator = {
      validate: () => {
        if (!fs.existsSync(artifactFile)) {
          return { ok: false, blockingIssues: ["missing artifact"] };
        }
        return {
          ok: true,
          artifact: JSON.parse(fs.readFileSync(artifactFile, "utf8")) as { verdict: string },
          blockingIssues: [],
        };
      },
    };

    const recovered = await executePlatformRoleTask({
      task: {},
      workerDir: dir,
      outputDir: outDir,
      basePrompt: "Review",
      initialAttachments: [],
      recoverOnErrorCodes: [UPSTREAM_STREAM_ERROR_CODE],
      executeAttempt: async () => ({
        ok: false,
        errorCode: UPSTREAM_STREAM_ERROR_CODE,
        error: "upstream stream interrupted after write",
      }),
      validator,
    });
    expect(recovered.ok).toBe(true);
    expect(recovered.recoveredFromFailure).toBe(true);
    expect(recovered.recoveredErrorCode).toBe(UPSTREAM_STREAM_ERROR_CODE);
    expect(recovered.artifact?.verdict).toBe("revise");
    expect(recovered.validationIssues.some((v) => v.includes(UPSTREAM_STREAM_ERROR_CODE))).toBe(
      true,
    );

    const wrongCode = await executePlatformRoleTask({
      task: {},
      workerDir: dir,
      outputDir: outDir,
      basePrompt: "Review",
      initialAttachments: [],
      recoverOnErrorCodes: [UPSTREAM_STREAM_ERROR_CODE],
      executeAttempt: async () => ({
        ok: false,
        errorCode: "NON_RECOVERABLE_ERROR",
        error: "fatal error",
      }),
      validator,
    });
    expect(wrongCode.ok).toBe(false);

    fs.rmSync(artifactFile);
    const missingOutput = await executePlatformRoleTask({
      task: {},
      workerDir: dir,
      outputDir: outDir,
      basePrompt: "Review",
      initialAttachments: [],
      recoverOnErrorCodes: [UPSTREAM_STREAM_ERROR_CODE],
      executeAttempt: async () => ({
        ok: false,
        errorCode: UPSTREAM_STREAM_ERROR_CODE,
        error: "stream failed before write",
      }),
      validator,
    });
    expect(missingOutput.ok).toBe(false);
  });

  it("honors contained outputHtmlPath in build_html_showcase and rejects traversal escapes", async () => {
    const dir = makeTempDir();
    const projectDir = path.join(dir, "proj");
    fs.mkdirSync(projectDir, { recursive: true });
    const entry = path.join(projectDir, "entry.ts");
    fs.writeFileSync(entry, "export const ok = true;\n", "utf8");
    const customRel = "outputs/custom-showcase.html";

    const srv = createModelingMcpServer({
      repoRoot,
      dataRoot: path.join(dir, "data"),
    });
    const client = new Client({ name: "hardening-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([srv.server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const okRes = await client.callTool({
        name: "render_studio_still",
        arguments: {
          action: "build_html_showcase",
          projectDir,
          entryScriptPath: entry,
          outputHtmlPath: customRel,
          bypassRoleReason: "Unit test deterministic fixture",
        },
      });
      const okPayload = JSON.parse((okRes.content as Array<{ text: string }>)[0]!.text) as {
        outputHtmlPath?: string;
      };
      expect(okRes.isError).toBeFalsy();
      expect(path.resolve(okPayload.outputHtmlPath ?? "")).toBe(
        path.resolve(projectDir, customRel),
      );
      expect(fs.existsSync(path.resolve(projectDir, customRel))).toBe(true);

      const escRes = await client.callTool({
        name: "render_studio_still",
        arguments: {
          action: "build_html_showcase",
          projectDir,
          entryScriptPath: entry,
          outputHtmlPath: "../outside.html",
        },
      });
      expect(escRes.isError).toBe(true);
      expect(fs.existsSync(path.resolve(projectDir, "../outside.html"))).toBe(false);
    } finally {
      await Promise.all([client.close(), srv.server.close()]);
    }
  });

  it("supports caller-supplied targetSpecs and deduplicates exact tuples in runExecutorPreflight", async () => {
    const results = await runExecutorPreflight({
      targets: [],
      targetSpecs: [
        { target: "deterministic-local", model: "local-a", label: "director:cand1" },
        { target: "deterministic-local", model: "local-a", label: "worker:cand1" },
        { target: "deterministic-local", model: "local-b", label: "worker:cand2" },
      ],
      executors: {
        "deterministic-local": {
          enabled: true,
          kind: "deterministic_local",
          extraArgs: [],
          tier: "fast",
          capabilities: [],
          recommendedRoles: [],
          notes: "",
        },
      },
      probeMode: "fast",
    });
    expect(results).toHaveLength(2);
    expect(results[0]?.requestedModel).toBe("local-a");
    expect(results[0]?.status).toBe("ready");
    expect(results[1]?.requestedModel).toBe("local-b");
    expect(results[1]?.label).toBe("worker:cand2");
  });

  it("warns on untextured default-white materials and emits HDRLoader in starter showcase", () => {
    const bare = inspectGlbBuffer(makeGlbWithMaterial({ name: "fault_rock" }));
    expect(bare.valid).toBe(true);
    expect(bare.sceneDiagnostics?.materialCoverage[0]?.hasBaseColorFactor).toBe(false);
    expect(bare.warnings?.some((w) => w.includes("fault_rock"))).toBe(true);

    const colored = inspectGlbBuffer(
      makeGlbWithMaterial({
        name: "painted_metal",
        pbrMetallicRoughness: { baseColorFactor: [0.8, 0.1, 0.1, 1] },
      }),
    );
    expect(colored.valid).toBe(true);
    expect(colored.sceneDiagnostics?.materialCoverage[0]?.hasBaseColorFactor).toBe(true);
    expect(colored.warnings?.some((w) => w.includes("painted_metal"))).toBe(false);

    const starter = generateParityStarterShowcaseTs();
    expect(starter).toContain('from "three/addons/loaders/HDRLoader.js"');
    expect(starter).not.toContain("RGBELoader");
  });

  it("flags HDRI SHA-256 mismatch and passes matching parity manifest in runModelingQc", () => {
    const dir = makeTempDir();
    const hdriBytes = Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n\0\0\0\0");
    const hdriPath = path.join(dir, "env.hdr");
    fs.writeFileSync(hdriPath, hdriBytes);
    const actualSha = sha256Buffer(hdriBytes);
    const manifestPath = path.join(dir, "parity-manifest.json");

    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: "agentforge.modeling.parity.v1",
        resolution: { width: 1280, height: 720 },
        fps: 30,
        world: { hdriPath: "env.hdr", hdriSha256: "0".repeat(64) },
        cameras: [],
      }),
      "utf8",
    );
    const bad = runModelingQc({
      projectId: "proj_qc_bad",
      parityManifestPath: manifestPath,
    });
    expect(bad.state).toBe("failed");
    expect(bad.checks.find((c) => c.id === "parity_hdri_consistency")?.verdict).toBe("failed");

    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: "agentforge.modeling.parity.v1",
        resolution: { width: 1280, height: 720 },
        fps: 30,
        world: { hdriPath: "env.hdr", hdriSha256: actualSha },
        cameras: [],
      }),
      "utf8",
    );
    const good = runModelingQc({
      projectId: "proj_qc_good",
      parityManifestPath: manifestPath,
    });
    expect(good.state).toBe("passed");
    expect(good.checks.find((c) => c.id === "parity_hdri_consistency")?.verdict).toBe("passed");
    expect(good.parityManifestSha256).toBeTruthy();
  });

  it("compiles Blender rig Python helpers and matches catalog.json SHA-256 digests", () => {
    const rigsDir = path.join(repoRoot, "domains/modeling/presets/blender-rigs");
    const py = spawnSync(
      "python",
      [
        "-B",
        "-c",
        "import ast, pathlib, sys; [ast.parse(pathlib.Path(p).read_text(encoding='utf-8'), filename=p) for p in sys.argv[1:]]",
        path.join(rigsDir, "texture_baker.py"),
        path.join(rigsDir, "camera_frustum.py"),
      ],
      { encoding: "utf8" },
    );
    expect(py.status).toBe(0);

    const catalog = JSON.parse(fs.readFileSync(path.join(rigsDir, "catalog.json"), "utf8")) as {
      assets: Array<{ id: string; relativePath: string; sha256: string }>;
    };
    for (const id of ["procedural-texture-baker", "camera-frustum-checks"]) {
      const entry = catalog.assets.find((a) => a.id === id);
      expect(entry).toBeDefined();
      const abs = path.join(repoRoot, "domains/modeling", entry!.relativePath);
      expect(sha256Buffer(fs.readFileSync(abs))).toBe(entry!.sha256);
    }
  });

  it.skipIf(!findBrowserExecutable())(
    "runs verifyHtmlShowcaseWebgl without __name ReferenceError and evaluates HUD cleanly",
    async () => {
      const dir = makeTempDir();
      const htmlPath = path.join(dir, "showcase.html");
      const outDir = path.join(dir, "qa");
      fs.writeFileSync(
        htmlPath,
        `<!doctype html>
<html><body style="margin:0;overflow:hidden;background:#111">
  <div id="loading-overlay" hidden style="display:none"></div>
  <canvas id="c" width="640" height="360" style="width:100vw;height:100vh;display:block"></canvas>
  <nav style="position:fixed;bottom:16px;left:16px;padding:6px 10px;background:rgba(0,0,0,0.4);color:#fff">Preset</nav>
  <script>
    const gl = document.getElementById("c").getContext("webgl2");
    if (gl) { gl.clearColor(0.1, 0.25, 0.4, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
    window.__SHOWCASE__ = {
      ready: true,
      setPreset: () => true,
      getPresets: () => ["hero"],
      setTime: () => {},
      toggleComparison: () => {},
      getStats: () => ({ webgl2: Boolean(gl), hudMode: "clean_gallery" }),
    };
  </script>
</body></html>`,
        "utf8",
      );

      const res = await verifyHtmlShowcaseWebgl({
        repoRoot,
        htmlPath,
        outputDir: outDir,
        width: 640,
        height: 360,
        sampleDelaysMs: [100],
        expectedHudMode: "clean_gallery",
        requireOffline: true,
      });
      expect(res.ok, res.blockingIssues.join("; ")).toBe(true);
      expect(res.pageErrors).toEqual([]);
      expect(res.consoleErrors).toEqual([]);
      expect(res.hudAudit?.cleanGalleryPassed).toBe(true);
      expect(res.overlayHidden).toBe(true);
    },
    30_000,
  );

  it("recovers valid output/review.json end-to-end inside dispatchPlatformVisualReview on UPSTREAM_STREAM_ERROR", async () => {
    const dir = makeTempDir();
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    );
    const framePath = path.join(dir, "frame.png");
    fs.writeFileSync(framePath, tinyPng);

    const result = await dispatchPlatformVisualReview({
      repoRoot,
      dataRoot: path.join(dir, "data"),
      projectDir: dir,
      maxRepairAttempts: 0,
      evidence: {
        domain: "modeling",
        projectId: "proj_stream_recover",
        evidenceImages: [{ path: framePath, kind: "still" }],
        round: 1,
        qcPassed: true,
        styleFidelityChecks: [],
        previousIssues: [],
      },
      executorOverride: {
        id: "mock-stream-abort",
        kind: "agy_cli",
        supportsMultimodal: true,
        async execute(req) {
          fs.mkdirSync(path.dirname(req.outputFilePath), { recursive: true });
          fs.writeFileSync(
            req.outputFilePath,
            JSON.stringify({
              verdict: "revise",
              summary: "Recovered review written before stream abort.",
              issues: [],
              styleFidelityFindings: [],
              affectedTargetIds: [],
            }),
            "utf8",
          );
          return {
            ok: false,
            errorCode: UPSTREAM_STREAM_ERROR_CODE,
            error: "Simulated mid-stream disconnect after writing review.json",
          };
        },
      },
    });
    expect(result.recoveredFromFailure).toBe(true);
    expect(result.recoveredErrorCode).toBe(UPSTREAM_STREAM_ERROR_CODE);
    expect(result.report?.verdict).toBe("revise");
    expect(result.report?.summary).toContain("Recovered review");
  });

  it.skipIf(!findBrowserExecutable())(
    "auto-transcodes oversized inline video previews and audits healthy vs broken <video> elements",
    async () => {
      const dir = makeTempDir();
      const bigVideoPath = path.join(dir, "big-cycles.mp4");
      const gen = runFfmpegSync([
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=1.5:size=1280x720:rate=24",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "10",
        "-pix_fmt",
        "yuv420p",
        bigVideoPath,
      ]);
      expect(gen.status, String(gen.stderr)).toBe(0);
      const originalSize = fs.statSync(bigVideoPath).size;
      const limitBytes = Math.max(20_000, Math.floor(originalSize * 0.7));
      expect(originalSize).toBeGreaterThan(limitBytes);

      const entryPath = path.join(dir, "entry.ts");
      fs.writeFileSync(
        entryPath,
        `
const c = document.createElement("canvas");
c.width = 640; c.height = 360;
c.style.cssText = "width:100vw;height:100vh;display:block";
document.body.appendChild(c);
const gl = c.getContext("webgl2");
if (gl) { gl.clearColor(0.08, 0.14, 0.22, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
const v = document.createElement("video");
v.muted = true;
v.playsInline = true;
v.preload = "metadata";
v.src = (window as { __AGENTFORGE_CYCLES_VIDEO_URL__?: string }).__AGENTFORGE_CYCLES_VIDEO_URL__ || "";
v.style.cssText = "position:fixed;bottom:8px;right:8px;width:120px;height:68px";
document.body.appendChild(v);
(window as Record<string, unknown>).__SHOWCASE__ = {
  ready: true,
  setPreset: () => true,
  getPresets: () => ["hero"],
  setTime: () => {},
  toggleComparison: () => {},
  getStats: () => ({ webgl2: Boolean(gl), hudMode: "clean_gallery" }),
};
`,
        "utf8",
      );
      const outHtml = path.join(dir, "transcoded-showcase.html");
      const built = await buildHtmlShowcase({
        repoRoot,
        entryScriptPath: entryPath,
        outputHtmlPath: outHtml,
        cyclesVideoPath: bigVideoPath,
        maxInlineVideoBytes: limitBytes,
        autoTranscodeInlinePreview: true,
        singleFileOffline: true,
      });
      expect(built.ok).toBe(true);
      expect(built.embeddedVideoBytes).toBeGreaterThan(0);
      expect(built.embeddedVideoBytes!).toBeLessThanOrEqual(limitBytes);
      expect(built.warnings.some((w) => /transcod/i.test(w))).toBe(true);

      const goodVerify = await verifyHtmlShowcaseWebgl({
        repoRoot,
        htmlPath: outHtml,
        outputDir: path.join(dir, "qa-good"),
        width: 640,
        height: 360,
        sampleDelaysMs: [100],
        expectedHudMode: "clean_gallery",
        requireOffline: true,
      });
      expect(goodVerify.videoAudit?.videoCount).toBe(1);
      expect(goodVerify.videoAudit?.allHealthy).toBe(true);
      expect(goodVerify.videoAudit?.videos[0]?.videoWidth).toBeGreaterThan(0);
      expect(goodVerify.blockingIssues).toEqual([]);

      const brokenHtml = path.join(dir, "broken-video.html");
      fs.writeFileSync(
        brokenHtml,
        `<!doctype html><html><body style="margin:0;overflow:hidden">
  <canvas id="c" width="640" height="360" style="width:100vw;height:100vh;display:block"></canvas>
  <video src="data:video/mp4;base64,AAAA" preload="metadata"></video>
  <script>
    const gl = document.getElementById("c").getContext("webgl2");
    if (gl) { gl.clearColor(0.1, 0.2, 0.3, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
    window.__SHOWCASE__ = {
      ready: true,
      setPreset: () => true,
      getPresets: () => ["hero"],
      setTime: () => {},
      toggleComparison: () => {},
      getStats: () => ({ webgl2: Boolean(gl), hudMode: "clean_gallery" }),
    };
  </script>
</body></html>`,
        "utf8",
      );
      const badVerify = await verifyHtmlShowcaseWebgl({
        repoRoot,
        htmlPath: brokenHtml,
        outputDir: path.join(dir, "qa-bad"),
        width: 640,
        height: 360,
        sampleDelaysMs: [100],
        expectedHudMode: "clean_gallery",
        requireOffline: true,
      });
      expect(badVerify.videoAudit?.videoCount).toBe(1);
      expect(badVerify.videoAudit?.allHealthy).toBe(false);
      expect(badVerify.videoAudit?.videos[0]?.errorCode).not.toBeNull();
      expect(badVerify.blockingIssues.some((b) => /media error code/i.test(b))).toBe(true);
    },
    60_000,
  );
});
