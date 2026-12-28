import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { prepareGameAssetImports } from "../../domains/game/src/shared/assetPipeline.js";
import { classifyBlenderFailure } from "../../domains/modeling/src/drivers/blenderDriver.js";
import {
  classifyScultaFailure,
  scultaToolDriver,
} from "../../domains/modeling/src/drivers/scultaDriver.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import {
  allocateRevisionedOutputPath,
  runModelingBatch,
} from "../../domains/modeling/src/modeling-code/batch.js";
import type { ModelGenProviderModule } from "../../domains/modeling/src/modeling-gen/index.js";
import { ModelingDomainAdapter } from "../../domains/modeling/src/modelingAdapter.js";
import {
  listModelingPresets,
  matchesModelingPresetQuery,
  resolveActiveBlenderRigsDir,
} from "../../domains/modeling/src/modelingPresets.js";
import {
  cleanupModelingProjectBuild,
  clearModelingCache,
} from "../../domains/modeling/src/shared/cleanup.js";
import {
  inspectGlbBuffer,
  inspectGlbFile,
  validateSvgBlueprint,
} from "../../domains/modeling/src/shared/glbInspect.js";
import { ModelingJobLedger } from "../../domains/modeling/src/shared/jobLedger.js";
import { writeDerivedModelingAsset } from "../../domains/modeling/src/shared/meshEdit.js";
import {
  ensureModelingIdeationRulesRegistered,
  evaluateModelingAdvisories,
  MODELING_IDEATION_RULES,
} from "../../domains/modeling/src/shared/modelingAdvisories.js";
import {
  composeModelingPreviewStrip,
  verifyModelingPreviewReceipt,
} from "../../domains/modeling/src/shared/previewInspect.js";
import {
  extractVisualReviewerChecks,
  formatBlenderExecutionGuidance,
  loadCompiledModelingSpec,
} from "../../domains/modeling/src/shared/promptBridge.js";
import { runModelingQc, showModelingQc } from "../../domains/modeling/src/shared/qc.js";
import {
  buildModelingReport,
  showModelingReport,
} from "../../domains/modeling/src/shared/report.js";
import {
  ModelingHandoffMetadataSchema,
  ModelingPromptSpecSchema,
} from "../../platform/contracts/index.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";
import { BUILT_IN_WORKFLOW_NODES } from "../../platform/orchestration/workflowNodeRegistry.js";
import { compilePromptSpec } from "../../platform/prompt/compiler.js";
import { lintPromptSpec } from "../../platform/prompt/linter.js";
import { assessPromptEntryClarity } from "../../platform/prompt/methodology.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const phoneGlb = path.join(repoRoot, "domains/modeling/presets/models/phone.glb");
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-p123-mod-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestGlbBuffer(options: { includeUv?: boolean; includeNormal?: boolean } = {}): Buffer {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const norm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const chunks: Buffer[] = [Buffer.from(pos.buffer)];
  const bufferViews: Array<Record<string, unknown>> = [
    { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
  ];
  const accessors: Array<Record<string, unknown>> = [
    {
      bufferView: 0,
      componentType: 5126,
      count: 3,
      type: "VEC3",
      min: [0, 0, 0],
      max: [1, 1, 0],
    },
  ];
  const attributes: Record<string, number> = { POSITION: 0 };
  let offset = pos.byteLength;
  if (options.includeUv) {
    chunks.push(Buffer.from(uv.buffer));
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: uv.byteLength });
    accessors.push({
      bufferView: bufferViews.length - 1,
      componentType: 5126,
      count: 3,
      type: "VEC2",
    });
    attributes.TEXCOORD_0 = accessors.length - 1;
    offset += uv.byteLength;
  }
  if (options.includeNormal) {
    chunks.push(Buffer.from(norm.buffer));
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: norm.byteLength });
    accessors.push({
      bufferView: bufferViews.length - 1,
      componentType: 5126,
      count: 3,
      type: "VEC3",
    });
    attributes.NORMAL = accessors.length - 1;
    offset += norm.byteLength;
  }
  const binRaw = Buffer.concat(chunks);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const binChunk = Buffer.concat([binRaw, Buffer.alloc(binPad)]);
  const doc = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: binChunk.length }],
    bufferViews,
    accessors,
    meshes: [{ name: "TriMesh", primitives: [{ attributes }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };
  const jsonRaw = Buffer.from(JSON.stringify(doc), "utf8");
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
  const totalLen = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);
  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonChunk.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4);
  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binChunk.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonHdr, jsonChunk, binHdr, binChunk]);
}

function makeTestPngViaFfmpeg(outPath: string, color = "0x336699"): boolean {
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
      `color=c=${color}:s=64x64:d=1`,
      "-frames:v",
      "1",
      outPath,
    ],
    { windowsHide: true },
  );
  return res.status === 0 && fs.existsSync(outPath);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Modeling Domain P1-P3 Closed-Loop Architecture", () => {
  it("supports 3D clarity gate, 7 modeling lint rules, tiered prompt compilation, and ideation advisories", () => {
    const clarity = assessPromptEntryClarity({
      targetDomain: "modeling",
      userMetaPrompt:
        "Design a watertight brushed aluminum enclosure 120x80x35mm with front/side/top ortho views for Godot game, Z-up, max 5000 tris, beveled seams and PBR matte textures",
      requirePerSceneReference: false,
      allowCodeOnlyExemption: true,
    });
    expect(["direct_refine", "guided_ideation"]).toContain(clarity.recommendedMode);

    const sparseSpec = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      subjectTruth: "Handheld console enclosure",
      purposeMode: "cad_precision",
      targetDelivery: "godot_game",
      watertight: true,
    });
    const issues = lintPromptSpec(sparseSpec);
    const codes = new Set(issues.map((i) => i.code));
    expect(codes.has("MISSING_MODEL_SCALE_CONSTRAINT")).toBe(true);
    expect(codes.has("MISSING_MODEL_POLYCOUNT_BUDGET")).toBe(true);
    expect(codes.has("MISSING_GAME_COLLISION_OR_LOD")).toBe(true);
    expect(codes.has("MISSING_WATERTIGHT_BLUEPRINT_VIEWS")).toBe(true);

    const dimsAndMatSpec = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      subjectTruth: "Machined aluminum bracket",
      dimensionsMm: [120, 80, 35],
      materials: ["anodized aluminum"],
    });
    const dmCodes = new Set(lintPromptSpec(dimsAndMatSpec).map((i) => i.code));
    expect(dmCodes.has("MISSING_MODEL_TARGET_DELIVERY")).toBe(true);
    expect(dmCodes.has("MISSING_MODEL_UV_OR_MATERIAL_SPEC")).toBe(true);
    expect(dmCodes.has("MISSING_MODEL_UP_AXIS_OR_UNITS")).toBe(true);

    const richSpec = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      subjectTruth: "Precision aluminum chassis",
      purposeMode: "cad_precision",
      targetDelivery: "godot_game",
      units: "mm",
      upAxis: "Y",
      dimensionsMm: [120, 80, 35],
      watertight: true,
      polycountBudget: 8000,
      collisionShape: "convex",
      uvPolicy: "non-overlapping hero island",
      views: ["front", "top", "side"],
      materials: ["anodized aluminum"],
    });
    const compiled = compilePromptSpec(richSpec, {
      target: {
        providerId: "sculta-parametric",
        domain: "modeling",
        acceptedInputs: ["text"],
        supportsNativeAudio: false,
        promptCharLimit: 4000,
        negativeCharLimit: 1000,
        supportedRefRoles: [],
        deindexRequired: false,
        supportsExactTypography: false,
        preferredLanguage: "en",
      },
    });
    expect(compiled.positivePrompt).toContain("godot_game");
    expect(compiled.positivePrompt).toContain("convex");
    expect(compiled.positivePrompt).toContain("8000");

    ensureModelingIdeationRulesRegistered();
    expect(MODELING_IDEATION_RULES).toContain("userIntentAnchor");
    const advisories = evaluateModelingAdvisories(sparseSpec);
    expect(advisories.some((a) => a.code === "cad_missing_ortho_views")).toBe(true);
    expect(advisories.some((a) => a.code === "realtime_missing_polycount_budget")).toBe(true);
    expect(advisories.some((a) => a.code === "godot_missing_collision_shape")).toBe(true);
    expect(advisories.some((a) => a.code === "watertight_missing_scale")).toBe(true);
  });

  it("enriches GLB inspection, enforces SVG blueprint safety, and classifies Blender/Sculta failures", async () => {
    const dir = makeTempDir();
    const noUv = inspectGlbBuffer(makeTestGlbBuffer({ includeUv: false }), {
      requireUv: true,
      polycountBudget: 1,
    });
    expect(noUv.valid).toBe(false);
    expect(noUv.hasUv).toBe(false);
    expect(noUv.triangleCount).toBe(1);
    expect(noUv.errors.some((e) => /uv/i.test(e))).toBe(true);

    const withUv = inspectGlbBuffer(makeTestGlbBuffer({ includeUv: true, includeNormal: true }), {
      requireUv: true,
      polycountBudget: 10,
    });
    expect(withUv.valid).toBe(true);
    expect(withUv.hasUv).toBe(true);
    expect(withUv.hasNormals).toBe(true);

    const validSvg = path.join(dir, "part.svg");
    fs.writeFileSync(
      validSvg,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="10" y="10" width="80" height="80"/></svg>',
      "utf8",
    );
    const badSvg = path.join(dir, "xss.svg");
    fs.writeFileSync(
      badSvg,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script></svg>',
      "utf8",
    );
    expect(validateSvgBlueprint(validSvg, { isPath: true }).ok).toBe(true);
    expect((await scultaToolDriver.verifyArtifact?.({ filePath: validSvg }))?.ok).toBe(true);
    expect((await scultaToolDriver.verifyArtifact?.({ filePath: badSvg }))?.ok).toBe(false);
    expect((await scultaToolDriver.verifyArtifact?.({ filePath: phoneGlb }))?.ok).toBe(true);

    expect(classifyScultaFailure("non-manifold boolean error").code).toBe(
      "CAD_SYNTAX_OR_GEOMETRY_ERROR",
    );
    expect(classifyBlenderFailure("CUDA error in Cycles").code).toBe("GPU_BACKEND_ERROR");
    expect(classifyBlenderFailure("Shadow buffer full").code).toBe("SHADOW_BUFFER_FULL");
  });

  it("loads rich preset catalog metadata, resolves blender-rigs, and honors modeling-gen contract without empty pool", () => {
    const models = listModelingPresets(repoRoot, "models");
    expect(models.length).toBeGreaterThan(0);
    const phone = models.find((m) => m.id === "phone");
    expect(phone).toBeDefined();
    expect(matchesModelingPresetQuery(phone!, phone!.id)).toBe(true);
    expect(fs.existsSync(resolveActiveBlenderRigsDir(repoRoot))).toBe(true);

    const registryRaw = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "resources/registry/agentforge.resources.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(registryRaw.schemaVersion).toBe(5);
    expect("modelGenProviders" in registryRaw).toBe(false);

    const mockProvider: ModelGenProviderModule = {
      providerId: "mock-gen",
      name: "Mock Gen",
      description: "Contract verification stub",
      supportedModes: ["text_to_3d"],
      supportsDraftToFinal: true,
      probeTools: () => [],
      generate: async () => ({ ok: false, error: "stub" }),
    };
    expect(mockProvider.supportsDraftToFinal).toBe(true);
  });

  it("enforces job ledger durability, secret redaction, cancel race protection, and approval gating", () => {
    const projectDir = makeTempDir();
    const ledger = new ModelingJobLedger(projectDir);
    const job = ledger.createJob({
      sceneId: "hero_chassis",
      track: "cad_precision",
      providerId: "sculta-parametric",
      stage: "draft",
      status: "running",
      cacheKey: "abc123",
      metadata: { apiKey: "sk-1234567890abcdef", note: "Bearer super-secret-token" },
    });
    expect(job.metadata?.apiKey).toBe("[REDACTED]");
    expect(job.metadata?.note).toBe("[REDACTED]");

    expect(() => ledger.approveDraft(job.jobId, { verdict: "approved" })).toThrow(
      /verifySummary\.passed/,
    );

    const cancelled = ledger.cancelJob(job.jobId, "User cancelled");
    expect(cancelled.status).toBe("cancelled");
    const afterLateComplete = ledger.updateJob(job.jobId, { status: "completed" });
    expect(afterLateComplete.status).toBe("cancelled");

    const passedDraft = ledger.createJob({
      track: "3d_scene_env",
      providerId: "blender-bpy",
      stage: "smoke",
      status: "completed",
      cacheKey: "smoke-ok",
    });
    ledger.updateJob(passedDraft.jobId, {
      verifySummary: {
        passed: true,
        blockingIssues: [],
        warnings: [],
        checkedAt: new Date().toISOString(),
      },
    });
    expect(ledger.approveDraft(passedDraft.jobId, { verdict: "approved" }).draftVerdict).toBe(
      "approved",
    );

    const staleJob = ledger.createJob({
      track: "hero_prop_asset",
      providerId: "blender-bpy",
      stage: "final",
      status: "running",
      cacheKey: "stale-key",
    });
    const raw = JSON.parse(fs.readFileSync(ledger.ledgerPath, "utf8")) as {
      jobs: Array<{ jobId: string; updatedAt: string }>;
    };
    raw.jobs.find((j) => j.jobId === staleJob.jobId)!.updatedAt = "2020-01-01T00:00:00.000Z";
    fs.writeFileSync(ledger.ledgerPath, JSON.stringify(raw, null, 2), "utf8");
    const reconciled = ledger.reconcileStaleRunningJobs(60_000);
    expect(reconciled.some((j) => j.jobId === staleJob.jobId && j.status === "failed")).toBe(true);
  });

  it("handles derived asset lineage, preview strip/QC staleness, report integrity, batch resume, and safe cleanup", async () => {
    const projectDir = makeTempDir();
    const glbCopy = path.join(projectDir, "outputs", "hero.glb");
    fs.mkdirSync(path.dirname(glbCopy), { recursive: true });
    fs.copyFileSync(phoneGlb, glbCopy);

    const derived = writeDerivedModelingAsset({
      projectDir,
      filename: "hero-derived.glb",
      bytes: fs.readFileSync(glbCopy),
      operation: "center",
      params: { center: true },
      sourcePath: glbCopy,
    });
    expect(derived.outputRelativePath.startsWith("assets/derived/")).toBe(true);
    expect(fs.existsSync(`${derived.outputPath}.lineage.json`)).toBe(true);

    const promptDir = path.join(projectDir, "prompts");
    fs.mkdirSync(promptDir, { recursive: true });
    fs.writeFileSync(
      path.join(promptDir, "compiled-spec.json"),
      JSON.stringify({
        spec: {
          domain: "modeling",
          subjectTruth: "Hero",
          purposeMode: "hero_prop_asset",
          upAxis: "Y",
        },
        executionTokens: {
          forBlender: { colorManagement: "AgX" },
          forVisualReviewer: ["Check chamfer reflection"],
        },
        negativePrompt: "floating shadow",
      }),
      "utf8",
    );
    const loadedSpec = loadCompiledModelingSpec(projectDir);
    expect(formatBlenderExecutionGuidance(loadedSpec)).toContain("AgX");
    // Caller-supplied checks take priority so they are not dropped by the 20-item cap.
    expect(extractVisualReviewerChecks(loadedSpec, ["Check grounding"])).toEqual([
      "Check grounding",
      "Check chamfer reflection",
    ]);

    const f1 = path.join(projectDir, "renders", "f1.png");
    const f2 = path.join(projectDir, "renders", "f2.png");
    fs.mkdirSync(path.dirname(f1), { recursive: true });
    const hasFfmpeg = makeTestPngViaFfmpeg(f1, "0x336699") && makeTestPngViaFfmpeg(f2, "0xcc6633");

    if (hasFfmpeg) {
      const strip = composeModelingPreviewStrip({
        framePaths: [f1, f2],
        outputStripPath: path.join(projectDir, "renders", "strip.png"),
        projectDir,
        sourcePath: glbCopy,
        contentHash: "hash-v1",
      });
      expect(strip.ok).toBe(true);
      expect(verifyModelingPreviewReceipt(projectDir, "hash-v1").stale).toBe(false);
      expect(verifyModelingPreviewReceipt(projectDir, "hash-v2").stale).toBe(true);
    }

    const qc = runModelingQc({
      projectDir,
      projectId: "proj-qc",
      contentHash: "hash-v1",
      glbPath: glbCopy,
      framePaths: hasFfmpeg ? [f1, f2] : [],
      composeContactSheet: hasFfmpeg,
    });
    expect(qc.state).toBe("passed");
    expect(showModelingQc(projectDir, "hash-v1").effectiveState).toBe("passed");
    expect(showModelingQc(projectDir, "hash-other").effectiveState).toBe("stale");

    // Batch resume + retryFailedOnly + revisioned script output
    const revDir = path.join(projectDir, "scripts");
    fs.mkdirSync(revDir, { recursive: true });
    const r1 = allocateRevisionedOutputPath(revDir, "shot", ".py");
    fs.writeFileSync(r1, "# v1\n", "utf8");
    const r2 = allocateRevisionedOutputPath(revDir, "shot", ".py");
    expect(r2).toMatch(/shot\.r2\.py$/);

    const batchDir = path.join(projectDir, "batch");
    let failSecond = true;
    const firstBatch = await runModelingBatch({
      outputDir: batchDir,
      rows: [
        { itemId: "row-a", payload: { n: 1 } },
        { itemId: "row-b", payload: { n: 2 } },
      ],
      executeRow: async (row) => {
        if (row.itemId === "row-b" && failSecond) {
          throw new Error("transient boom");
        }
        const out = path.join(batchDir, `${row.itemId}.txt`);
        fs.writeFileSync(out, `ok-${row.itemId}`, "utf8");
        return { outputPath: out };
      },
    });
    expect(firstBatch.succeeded).toBe(1);
    expect(firstBatch.failed).toBe(1);

    failSecond = false;
    const resumedBatch = await runModelingBatch({
      outputDir: batchDir,
      resumeFromBatchDir: batchDir,
      retryFailedOnly: true,
      rows: [
        { itemId: "row-a", payload: { n: 1 } },
        { itemId: "row-b", payload: { n: 2 } },
      ],
      executeRow: async (row) => {
        const out = path.join(batchDir, `${row.itemId}.txt`);
        fs.writeFileSync(out, `ok-${row.itemId}`, "utf8");
        return { outputPath: out };
      },
    });
    expect(resumedBatch.succeeded).toBe(2);
    expect(resumedBatch.resumed).toBe(1);

    // Report + tamper check
    const rpt = buildModelingReport({
      projectDir,
      projectId: "proj-qc",
      extraArtifactPaths: [glbCopy],
    });
    expect(showModelingReport(projectDir, rpt.report.reportId).integrityOk).toBe(true);

    // Safe cleanup dryRun & protection
    const backup = path.join(projectDir, "scene.blend1");
    fs.writeFileSync(backup, "backup", "utf8");
    const dryClean = cleanupModelingProjectBuild(projectDir, { dryRun: true });
    expect(dryClean.removedPaths).toContain("scene.blend1");
    expect(fs.existsSync(backup)).toBe(true);
    const liveClean = cleanupModelingProjectBuild(projectDir, { dryRun: false });
    expect(liveClean.removedPaths).toContain("scene.blend1");
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(path.join(projectDir, "prompts/compiled-spec.json"))).toBe(true);
    expect(fs.existsSync(rpt.reportJsonPath)).toBe(true);
    expect(fs.existsSync(glbCopy)).toBe(true);

    const cacheDir = makeTempDir();
    fs.mkdirSync(path.join(cacheDir, "tmp"), { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "tmp", "junk.bin"), "x", "utf8");
    expect(clearModelingCache(cacheDir, { dryRun: true }).removedPaths).toContain("tmp");
    expect(fs.existsSync(path.join(cacheDir, "tmp", "junk.bin"))).toBe(true);
    clearModelingCache(cacheDir, { dryRun: false });
    expect(fs.existsSync(path.join(cacheDir, "tmp"))).toBe(false);

    // Tamper GLB and ensure report detects mismatch
    fs.appendFileSync(glbCopy, Buffer.from("tamper"));
    expect(showModelingReport(projectDir, rpt.report.reportId).integrityOk).toBe(false);
  });

  it("wires 11-tool modeling MCP (modeling_project, derived apply_material, qcPassed hard gate, handoff metadata -> game consumer)", async () => {
    const dataRoot = makeTempDir("af-mod-data-");
    const projectDir = makeTempDir("af-mod-proj-");
    const srv = createModelingMcpServer({ repoRoot, dataRoot });
    const client = new Client({ name: "p123-mod-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([srv.server.connect(st), client.connect(ct)]);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(11);
      expect(tools.some((t) => t.name === "modeling_project")).toBe(true);

      const parse = (res: Awaited<ReturnType<typeof client.callTool>>) =>
        JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as Record<string, any>;

      const initRes = parse(
        await client.callTool({
          name: "modeling_project",
          arguments: { action: "init", projectId: "demo-3d", projectDir },
        }),
      );
      expect(initRes.projectDir).toBe(fs.realpathSync(projectDir));

      // Non-destructive apply_material writes under assets/derived/ when projectDir is provided
      const matRes = parse(
        await client.callTool({
          name: "apply_material",
          arguments: {
            projectId: "demo-3d",
            projectDir,
            presetModelId: "phone",
            materialId: "brushed-metal",
          },
        }),
      );
      expect(matRes.outputPath).toContain(path.join("assets", "derived"));
      expect(matRes.lineage.operation).toBe("apply_material");
      expect(fs.existsSync(`${matRes.outputPath}.lineage.json`)).toBe(true);

      // visual_review hard-blocks when qcPassed === false
      const blockedReview = await client.callTool({
        name: "inspect_glb",
        arguments: {
          action: "visual_review",
          projectId: "demo-3d",
          projectDir,
          qcPassed: false,
          dryRun: true,
        },
      });
      expect(blockedReview.isError).toBe(true);

      // Export handoff with SVG blueprint & ModelingHandoffMetadata
      const svgPath = path.join(projectDir, "blueprint.svg");
      fs.writeFileSync(
        svgPath,
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>',
        "utf8",
      );
      const exported = parse(
        await client.callTool({
          name: "handoff_bundle",
          arguments: {
            action: "export",
            projectId: "demo-3d",
            projectDir,
            glbPath: matRes.outputPath,
            blueprintSvgPath: svgPath,
            units: "mm",
            upAxis: "Y",
            materialId: "brushed-metal",
            collisionShape: "box",
          },
        }),
      );
      const glbEntry = (
        exported.manifest.assets as Array<{ kind: string; metadata: Record<string, unknown> }>
      ).find((a) => a.kind === "model_3d");
      expect(glbEntry).toBeDefined();
      const parsedMeta = ModelingHandoffMetadataSchema.parse(glbEntry!.metadata);
      expect(parsedMeta.units).toBe("mm");
      expect(parsedMeta.upAxis).toBe("Y");
      expect(parsedMeta.collisionShape).toBe("box");
      expect(parsedMeta.blueprintRelPath).toBe("assets/blueprint.svg");

      // Cross-domain P3: Game consumer preserves ModelingHandoffMetadata from handoff.v1
      const gameRoot = makeTempDir("af-game-proj-");
      const prepared = prepareGameAssetImports({
        projectRoot: gameRoot,
        handoffBundlePath: exported.bundleDir,
        expectedKinds: ["model_3d"],
      });
      expect(prepared.assets).toHaveLength(1);
      const importedMeta = prepared.assets[0]?.importSettings?.handoffMetadata as
        | Record<string, unknown>
        | undefined;
      expect(importedMeta?.units).toBe("mm");
      expect(importedMeta?.collisionShape).toBe("box");
      expect(importedMeta?.blueprintRelPath).toBe("assets/blueprint.svg");

      // Status, report, and cleanup actions succeed
      const rpt = parse(
        await client.callTool({
          name: "modeling_project",
          arguments: {
            action: "build_report",
            projectId: "demo-3d",
            projectDir,
            cleanupBuild: true,
            dryRun: true,
          },
        }),
      );
      expect(rpt.report.projectId).toBe("demo-3d");
      expect(rpt.cleanup.dryRun).toBe(true);
    } finally {
      await client.close();
      await srv.server.close();
    }
  });

  it("registers 10 modeling workflow nodes and valid modeling DAG templates backed by adapter capabilities", () => {
    const adapter = new ModelingDomainAdapter({ repoRoot, dataRoot: makeTempDir() });
    const caps = new Set(adapter.capabilities().map((c) => c.capability));
    expect(caps.has("modeling.render_scene")).toBe(true);
    expect(caps.has("modeling.turntable")).toBe(true);
    expect(caps.has("modeling.convert")).toBe(true);
    expect(caps.has("modeling.qc")).toBe(true);

    const modelingNodes = BUILT_IN_WORKFLOW_NODES.filter((n) => n.domain === "modeling");
    expect(modelingNodes.length).toBe(10);

    const blenderTpl = BUILT_IN_PLAN_TEMPLATES.find((t) => t.id === "dag-modeling-blender-scene");
    const scultaTpl = BUILT_IN_PLAN_TEMPLATES.find((t) => t.id === "dag-modeling-sculta-cad");
    expect(blenderTpl).toBeDefined();
    expect(scultaTpl).toBeDefined();
    for (const tpl of [blenderTpl!, scultaTpl!]) {
      for (const task of tpl.tasks) {
        if (task.capability.startsWith("modeling.")) {
          expect(caps.has(task.capability)).toBe(true);
        }
      }
    }
    expect(inspectGlbFile(phoneGlb).valid).toBe(true);
  });
});
