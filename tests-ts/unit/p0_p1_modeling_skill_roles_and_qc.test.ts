import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import "../../domains/modeling/src/roleProfiles.js";
import { verifyBlenderScript } from "../../domains/modeling/src/blenderVerify.js";
import { prepareBlenderSceneWorkerBundle } from "../../domains/modeling/src/blenderWorker.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { modelingReviewProfile } from "../../domains/modeling/src/roleProfiles.js";
import { evaluateModelingAdvisories } from "../../domains/modeling/src/shared/modelingAdvisories.js";
import {
  dispatchModelingVisualReview,
  initModelingProject,
  loadModelingReviewHistory,
} from "../../domains/modeling/src/shared/modelingService.js";
import { composeModelingPreviewStrip } from "../../domains/modeling/src/shared/previewInspect.js";
import { runModelingQc } from "../../domains/modeling/src/shared/qc.js";
import { buildModelingReport } from "../../domains/modeling/src/shared/report.js";
import {
  ModelingPromptSpecSchema,
  PlatformVisualEvidenceBundleSchema,
} from "../../platform/contracts/index.js";
import { compilePromptSpec } from "../../platform/prompt/compiler.js";
import { lintPromptSpec } from "../../platform/prompt/linter.js";
import { evaluateMetaPromptEnrichment } from "../../platform/prompt/methodology.js";
import {
  dispatchPlatformDirector,
  dispatchPlatformVisualReview,
} from "../../platform/roles/index.js";
import { matchDomainStyleSkills } from "../../platform/skills/resolver.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function makeFfmpegPng(outPath: string, width: number, height: number, color: string): boolean {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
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
      `color=c=${color}:s=${width}x${height}:d=1`,
      "-frames:v",
      "1",
      outPath,
    ],
    { windowsHide: true },
  );
  return res.status === 0 && fs.existsSync(outPath);
}

function makeNoUvGlb(targetPath: string): string {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const norm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const binRaw = Buffer.concat([Buffer.from(pos.buffer), Buffer.from(norm.buffer)]);
  const binPad = (4 - (binRaw.length % 4)) % 4;
  const binChunk = Buffer.concat([binRaw, Buffer.alloc(binPad)]);
  const doc = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: binChunk.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: norm.byteLength },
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
    ],
    meshes: [{ name: "BareMesh", primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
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
  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonChunk.length, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4);
  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binChunk.length, 0);
  binHdr.writeUInt32LE(0x004e4942, 4);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, Buffer.concat([header, jsonHdr, jsonChunk, binHdr, binChunk]));
  return targetPath;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Modeling Domain P0 + P1: Skill-Driven 4-Role Control, Visual Review Gates & QC Hardening", () => {
  it("keeps role-core and domain workflow/rubric skills additive when explicit skills are passed to Director and Visual Reviewer", async () => {
    const tmp = makeTmpDir("af-p0p1-add-");
    const refPng = makeTinyPng(path.join(tmp, "douyin_ref.png"));

    const dirRun = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectId: "mod-add-dir",
      domain: "modeling",
      mode: "ideation",
      brief: "复刻参考视频中的池畔黑猫与青苹果白模vs渲染对比",
      skills: ["modeling-reference-replication"],
      attachments: [refPng],
      dryRun: true,
    });
    const dirSkills = dirRun.stagedSkillPaths.map((p) => path.basename(path.dirname(p)));
    expect(dirSkills).toContain("role-director-core");
    expect(dirSkills).toContain("modeling-director-workflow");
    expect(dirSkills).toContain("modeling-domain-orchestration");
    expect(dirSkills).toContain("modeling-reference-replication");
    expect(dirSkills).toContain("style-clay-vs-cycles-showcase");

    const dirBrief = fs.readFileSync(path.join(dirRun.isolatedWorkDir, "TASK_BRIEF.md"), "utf8");
    expect(dirBrief).toContain("## Staged Reference Attachments");
    expect(dirBrief).toContain("attachments/01-douyin_ref");

    const candPng = makeTinyPng(path.join(tmp, "hero_cycles.png"));
    const revRun = await dispatchPlatformVisualReview({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "modeling",
        projectId: "mod-add-rev",
        evidenceImages: [{ path: candPng, kind: "clay_vs_render" }],
        referenceImagePaths: [refPng],
        qcPassed: true,
      }),
      skills: ["modeling-reference-replication"],
      dryRun: true,
    });
    const revSkills = revRun.stagedSkillPaths.map((p) => path.basename(path.dirname(p)));
    expect(revSkills).toContain("role-visual-reviewer-core");
    expect(revSkills).toContain("modeling-visual-review-rubric");
    expect(revSkills).toContain("modeling-reference-replication");
    expect(revSkills).not.toContain("visual-qc-review");

    const revBrief = fs.readFileSync(path.join(revRun.isolatedWorkDir, "TASK_BRIEF.md"), "utf8");
    expect(revBrief).toContain("## Reference Anchors vs Rendered Candidates");
    expect(revBrief).toContain("REF_01-douyin_ref");
    expect(revBrief).toContain("CAND_01-hero_cycles");
  });

  it("routes single-scene Blender worker through bundleAssembler with role-worker-core, 3d-blender-modeling, and on-demand modeling styles", () => {
    const tmp = makeTmpDir("af-p0p1-worker-");
    const styledBundle = prepareBlenderSceneWorkerBundle({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      sceneId: "lakeside_clay",
      brief: "制作一个白模vs渲染的池畔自然生态微景动画场景",
    });
    const styledSkillNames = styledBundle.skillPaths.map((p) => path.basename(path.dirname(p)));
    expect(styledSkillNames).toContain("role-worker-core");
    expect(styledSkillNames).toContain("3d-blender-modeling");
    expect(styledSkillNames).toContain("style-clay-vs-cycles-showcase");
    expect(styledSkillNames).toContain("style-photoreal-nature-diorama");

    const neutralBundle = prepareBlenderSceneWorkerBundle({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      sceneId: "neutral_part",
      brief: "Model a brushed aluminum wristwatch enclosure with 2mm bevels",
    });
    const neutralSkillNames = neutralBundle.skillPaths.map((p) => path.basename(path.dirname(p)));
    expect(neutralSkillNames).toContain("role-worker-core");
    expect(neutralSkillNames).toContain("3d-blender-modeling");
    expect(neutralSkillNames.some((s) => s.startsWith("style-"))).toBe(false);

    // Anime stylized style skill triggers only on explicit anime keywords
    expect(
      matchDomainStyleSkills({
        repoRoot: REPO_ROOT,
        domain: "modeling",
        taskText: "做一个日系三渲二动漫少女草地场景",
      }).matchedStyleSkillIds,
    ).toEqual(["style-anime-stylized-3d"]);
  });

  it("blocks empty visual evidence in modeling preCheckGate and enforces <6 modelingScorecard floor in evaluateDomainVerdict", async () => {
    const tmp = makeTmpDir("af-p0p1-revgate-");
    const emptyGate = await dispatchPlatformVisualReview({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "modeling",
        projectId: "mod-empty",
        evidenceImages: [],
        qcPassed: true,
      }),
      executorOverride: {
        id: "mock-vlm",
        kind: "claude_cli",
        supportsMultimodal: true,
        async execute() {
          throw new Error("Executor should NOT be called when candidate evidence is empty");
        },
      },
    });
    expect(emptyGate.report?.verdict).toBe("needs_brain_visual_review");
    expect(emptyGate.report?.multimodalVerified).toBe(false);
    expect(emptyGate.report?.issues[0]?.category).toBe("graphics_unavailable");

    const candPng = makeTinyPng(path.join(tmp, "blurry_still.png"));
    const lowSharpnessReview = await dispatchPlatformVisualReview({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "modeling",
        projectId: "mod-low-sharp",
        evidenceImages: [{ path: candPng, kind: "still" }],
        qcPassed: true,
      }),
      executorOverride: {
        id: "mock-vlm",
        kind: "claude_cli",
        supportsMultimodal: true,
        async execute() {
          return {
            ok: true,
            output: {
              verdict: "approve",
              summary: "Looks mostly okay except foreground blur.",
              modelingScorecard: {
                geometryCraft: 7,
                referenceFidelity: 7,
                opticalSharpness: 4,
                materialLighting: 7,
                groundingCleanEdges: 8,
                deliveryParity: 6,
              },
              issues: [],
            },
          };
        },
      },
    });
    expect(lowSharpnessReview.report?.verdict).toBe("revise");
    expect(
      lowSharpnessReview.report?.issues.some(
        (i) => i.severity === "blocking" && i.message.includes("opticalSharpness"),
      ),
    ).toBe(true);
    expect(modelingReviewProfile.defaultRubricSkills).toEqual(["modeling-visual-review-rubric"]);
  });

  it("eliminates compiler ellipsis truncation and catches modeling modality/reference/organic/DoF/bake defects in linter & methodology", () => {
    const richSpec = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      title: "Lakeside Black Cat & Apple Clay vs Cycles",
      purposeMode: "3d_scene_env",
      targetDelivery: "blender_still",
      assetRoute: "procedural_bpy",
      structureKind: "organic",
      subjectTruth:
        "An 8-second animated video inspired by Douyin reference link https://v.douyin.com/example showing a black cat with groomed fur and a green apple on grass.",
      materials: ["Black Cat Fur", "Green Apple", "Black Leather"],
      pbrMaterialSpecs: ["Cycles Principled Hair BSDF", "Waxy Granny Smith clearcoat"],
      lookdevLighting:
        "Blender 5.3.1 Cycles (HIP GPU, OpenImageDenoise, AgX - Medium High Contrast): warm angled Sun lamp passing through overhead tree canopy gobo leaves for dappled light pools plus outdoor Nishita sky dome reflected in pond water plus subtle warm rim light and shallow DoF f/2.0 bokeh across the foreground",
      animationPlan: {
        durationSec: 8,
        fps: 30,
        frameStart: 1,
        frameEnd: 240,
        cameraMotion: "gentle breathing push-in",
      },
      clayVsRenderSpec: {
        mode: "hard_cut",
        clayDurationSec: 4,
        beautyDurationSec: 4,
        flatClayWater: true,
      },
      bakePolicy: {
        required: true,
        resolution: 2048,
        maps: ["baseColor", "normal", "roughness"],
      },
      antiDriftNegatives: [
        "no human uncanny-valley face or mannequin limbs",
        "no studio white void background",
        "no neon cyberpunk or oversaturated cartoon shaders",
        "no water ripples visible in clay white-model mode",
        "no stray floating branches entering frame corners",
        "no blurry f/2.0 foreground obscuring hero subject",
      ],
    });

    const compiled = compilePromptSpec(richSpec);
    expect(compiled.executionTokens?.forBlender.colorManagement).toBe("AgX - Medium High Contrast");
    expect(compiled.executionTokens?.forBlender.colorManagement).not.toContain("…");
    expect(compiled.executionTokens?.forBlender.lightingSetup).not.toContain("…");
    expect(compiled.executionTokens?.forBlender.assetRoute).toBe("procedural_bpy");
    expect(compiled.executionTokens?.forBlender.animationPlan).toContain("8s");
    expect(compiled.executionTokens?.forBlender.clayVsRender).toContain("hard_cut");
    expect(compiled.executionTokens?.forBlender.bakePolicy).toContain("2048");
    for (const check of compiled.executionTokens?.forVisualReviewer ?? []) {
      expect(check).not.toContain("…");
    }

    // Now test a static-downgraded Douyin spec without animationPlan or references
    const flawedSpec = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      purposeMode: "3d_scene_env",
      targetDelivery: "blender_still",
      structureKind: "organic",
      subjectTruth:
        "8-second video inspired by Douyin reference link: schoolgirl with pleated skirt and black cat fur tossing a green apple.",
      materials: ["Cat Fur", "Cotton Cloth"],
      lookdevLighting: "Cycles AgX outdoor sunlight with shallow DoF f/2.0 bokeh",
      references: [],
    });
    const lintCodes = new Set(lintPromptSpec(flawedSpec).map((i) => i.code));
    expect(lintCodes.has("MODELING_DELIVERY_MODALITY_MISMATCH")).toBe(true);
    expect(lintCodes.has("MODELING_MISSING_REFERENCE_ANCHORS")).toBe(true);
    expect(lintCodes.has("MODELING_ORGANIC_PROCEDURAL_RISK")).toBe(true);
    expect(lintCodes.has("MODELING_EXCESSIVE_DOF_BLUR_RISK")).toBe(true);

    const evaluation = evaluateMetaPromptEnrichment(flawedSpec);
    expect(evaluation.overallScore).toBeLessThan(90);

    const webSpec = ModelingPromptSpecSchema.parse({
      domain: "modeling",
      purposeMode: "hero_prop_asset",
      targetDelivery: "web_threejs",
      structureKind: "hard_surface",
      subjectTruth: "Machined desk lamp for browser showcase",
      materials: ["brushed brass"],
      polycountBudget: 50000,
    });
    expect(lintPromptSpec(webSpec).some((i) => i.code === "MODELING_REALTIME_BAKE_REQUIRED")).toBe(
      true,
    );
    expect(
      evaluateModelingAdvisories(flawedSpec).some(
        (a) => a.code === "organic_procedural_feasibility_warning",
      ),
    ).toBe(true);
    expect(
      evaluateModelingAdvisories(flawedSpec).some((a) => a.code === "shallow_dof_blur_risk"),
    ).toBe(true);
  });

  it("composes multi-aspect contact strips without FFmpeg concat failure, enforces blocking UV/texture QC for web_threejs, and catches Blender 5.3 hair/DoF AST issues", () => {
    const projectDir = makeTmpDir("af-p0p1-qc-");
    initModelingProject(projectDir, "multi-aspect-proj");

    const f916 = path.join(projectDir, "renders", "hero_9x16.png");
    const f45 = path.join(projectDir, "renders", "macro_4x5.png");
    const f169 = path.join(projectDir, "renders", "wide_16x9.png");
    const hasFfmpeg =
      makeFfmpegPng(f916, 108, 192, "0x226633") &&
      makeFfmpegPng(f45, 120, 150, "0x448844") &&
      makeFfmpegPng(f169, 192, 108, "0x3377aa");

    if (hasFfmpeg) {
      const stripOut = path.join(projectDir, "qc", "mixed-strip.png");
      const strip = composeModelingPreviewStrip({
        framePaths: [f916, f45, f169],
        outputStripPath: stripOut,
        projectDir,
      });
      expect(strip.ok).toBe(true);
      expect(strip.stripPath).toBe(stripOut);
      expect(fs.existsSync(stripOut)).toBe(true);
      expect(strip.warnings.some((w) => /composition failed/i.test(w))).toBe(false);
    }

    // Real-time web_threejs compiled spec forces blocking UV + texture checks in runModelingQc
    fs.writeFileSync(
      path.join(projectDir, "prompts", "compiled-spec.json"),
      JSON.stringify(
        {
          spec: {
            domain: "modeling",
            subjectTruth: "Real-time hero asset",
            targetDelivery: "web_threejs",
            materials: ["Black Leather"],
            bakePolicy: { required: true, resolution: 1024, maps: ["baseColor", "normal"] },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const bareGlb = makeNoUvGlb(path.join(projectDir, "outputs", "bare.glb"));
    const qc = runModelingQc({
      projectDir,
      projectId: "multi-aspect-proj",
      glbPath: bareGlb,
    });
    expect(qc.state).toBe("failed");
    expect(
      qc.checks.some((c) => c.id === "glb_structure_and_budget" && c.verdict === "failed"),
    ).toBe(true);
    expect(
      qc.checks.some(
        (c) => c.id === "glb_baked_textures_required" && c.blocking && c.verdict === "failed",
      ),
    ).toBe(true);

    // Blender 5.3 Hair / DoF AST verification
    const badBlenderPy = [
      "import bpy",
      "pset.child_nbr = 40",
      "hair.parametrization = 'DIRECT_COLORING'",
      "cam.data.dof.aperture_fstop = 2.0",
    ].join("\n");
    const verify = verifyBlenderScript({
      scriptCode: badBlenderPy,
      framePaths: hasFfmpeg ? [f916] : undefined,
      repoRoot: REPO_ROOT,
    });
    expect(verify.ok).toBe(false);
    expect(
      verify.deprecatedApiIssues.some((i) => i.code === "BLENDER_5_HAIR_PARTICLE_CHILD_NBR"),
    ).toBe(true);
    expect(
      verify.deprecatedApiIssues.some((i) => i.code === "BLENDER_53_HAIR_BSDF_DIRECT_COLORING"),
    ).toBe(true);
    expect(verify.deprecatedApiIssues.some((i) => i.code === "OPTICS_EXCESSIVE_SHALLOW_DOF")).toBe(
      true,
    );
    if (hasFfmpeg) {
      expect(typeof verify.frameChecks[0]?.centerSharpness).toBe("number");
    }
  });

  it("persists visual review history across rounds, forwards unresolved issues, and exposes review state via modeling_project & buildModelingReport", async () => {
    const dataRoot = makeTmpDir("af-p0p1-mcpdata-");
    const projectDir = makeTmpDir("af-p0p1-mcpproj-");
    initModelingProject(projectDir, "review-hist-proj");
    const refPng = makeTinyPng(path.join(projectDir, "references", "ref.png"));
    const candPng = makeTinyPng(path.join(projectDir, "renders", "cand.png"));

    // Seed passing QC so visual review runs cleanly
    fs.writeFileSync(
      path.join(projectDir, "qc", "latest.json"),
      JSON.stringify({ state: "passed" }),
      "utf8",
    );

    // Dry-run round 1 via service checks reference forwarding + default round=1
    const r1Dry = await dispatchModelingVisualReview({
      repoRoot: REPO_ROOT,
      dataRoot,
      projectId: "review-hist-proj",
      projectDir,
      framePaths: [candPng],
      referenceImagePaths: [refPng],
      dryRun: true,
    });
    const manifest1 = JSON.parse(
      fs.readFileSync(
        path.join(r1Dry.isolatedWorkDir, "context", "evidence.manifest.json"),
        "utf8",
      ),
    ) as { round: number; referenceImagePaths?: string[] };
    expect(manifest1.round).toBe(1);
    expect(manifest1.referenceImagePaths).toEqual([refPng]);

    // Persist a simulated round-1 blocking review into history and verify round-2 auto-increments + carries previousIssues
    const historyDir = path.join(projectDir, "qc", "reviews");
    fs.mkdirSync(historyDir, { recursive: true });
    fs.writeFileSync(
      path.join(historyDir, "history.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          reviews: [
            {
              reviewId: "review_r1",
              round: 1,
              verdict: "revise",
              summary: "Top-right branch stub and blurry satchel.",
              createdAt: "2026-12-25T12:00:00.000Z",
              report: {
                reviewId: "review_r1",
                domain: "modeling",
                projectId: "review-hist-proj",
                round: 1,
                reviewerExecutor: "mock-vlm",
                multimodalVerified: true,
                verdict: "revise",
                summary: "Top-right branch stub and blurry satchel.",
                issues: [
                  {
                    targetId: "hero_9x16",
                    severity: "blocking",
                    category: "layout",
                    message: "Stray dark cylinder stub intruding in top-right corner",
                    suggestedFix: "Remove stray branch proxy outside camera frustum",
                  },
                ],
              },
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    expect(loadModelingReviewHistory(projectDir)).toHaveLength(1);

    const r2Dry = await dispatchModelingVisualReview({
      repoRoot: REPO_ROOT,
      dataRoot,
      projectId: "review-hist-proj",
      projectDir,
      framePaths: [candPng],
      referenceImagePaths: [refPng],
      dryRun: true,
    });
    const manifest2 = JSON.parse(
      fs.readFileSync(
        path.join(r2Dry.isolatedWorkDir, "context", "evidence.manifest.json"),
        "utf8",
      ),
    ) as { round: number; previousIssues: string[] };
    expect(manifest2.round).toBe(2);
    expect(manifest2.previousIssues).toContain(
      "Stray dark cylinder stub intruding in top-right corner",
    );

    const rpt = buildModelingReport({
      projectDir,
      projectId: "review-hist-proj",
    });
    expect(rpt.report.latestReviewVerdict).toBe("revise");
    expect(rpt.report.latestReviewRound).toBe(1);
    expect(rpt.report.visualReviewCount).toBe(1);
    expect(fs.readFileSync(rpt.reportMarkdownPath, "utf8")).toContain("Visual Review");

    // Verify MCP server exposes attachments on dispatch_director and visualReviews on modeling_project(status)
    const srv = createModelingMcpServer({ repoRoot: REPO_ROOT, dataRoot });
    const client = new Client({ name: "p0p1-mcp-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([srv.server.connect(st), client.connect(ct)]);
    try {
      const dirRes = await client.callTool({
        name: "modeling_ideation",
        arguments: {
          action: "dispatch_director",
          projectId: "review-hist-proj",
          directorMode: "ideation",
          brief: "Replicate lakeside black cat reference",
          attachments: [refPng],
          dryRun: true,
        },
      });
      const dirData = JSON.parse((dirRes.content as Array<{ text: string }>)[0]!.text) as {
        isolatedWorkDir: string;
      };
      expect(
        fs.readFileSync(path.join(dirData.isolatedWorkDir, "TASK_BRIEF.md"), "utf8"),
      ).toContain("01-ref");

      const statusRes = await client.callTool({
        name: "modeling_project",
        arguments: {
          action: "status",
          projectId: "review-hist-proj",
          projectDir,
        },
      });
      const statusData = JSON.parse((statusRes.content as Array<{ text: string }>)[0]!.text) as {
        visualReviews: Array<{ reviewId: string }>;
      };
      expect(statusData.visualReviews).toHaveLength(1);
      expect(statusData.visualReviews[0]?.reviewId).toBe("review_r1");
    } finally {
      await client.close();
      await srv.server.close();
    }
  });
});
