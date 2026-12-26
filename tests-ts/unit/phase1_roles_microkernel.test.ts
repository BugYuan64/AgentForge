import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import "../../domains/game/src/roleProfiles.js";
import "../../domains/video/src/roleProfiles.js";
import "../../domains/modeling/src/roleProfiles.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { parseRoleOutput } from "../../domains/video/src/workers/executors/apiAdapter.js";
import { prepareIsolatedWorkerBundle } from "../../domains/video/src/workers/injector.js";
import { PlatformVisualEvidenceBundleSchema } from "../../platform/contracts/expertSlots.js";
import type { RoleExecutorPlugin } from "../../platform/executors/plugin.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import {
  DefaultBrainGatePort,
  DefaultDirectorRolePort,
  DefaultVisualReviewerRolePort,
  DefaultWorkerPoolRolePort,
  DirectorProfileRegistry,
  defaultDirectorProfileRegistry,
  defaultVisualReviewProfileRegistry,
  resolveWorkerAllocationSet,
  VisualReviewProfileRegistry,
  WorkerRoleSlotRegistry,
} from "../../platform/roles/index.js";
import { resolveRoleTaskSkills } from "../../platform/skills/resolver.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeTinyPng(targetPath: string): string {
  // Valid 1x1 transparent PNG
  const bytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6360000000020001e221bc330000000049454e44ae426082",
    "hex",
  );
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, bytes);
  return targetPath;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1: Microkernel Role Subdirectories & Typed Role Ports", () => {
  it("exposes BrainGatePort for proposal gates, creationMode, Option B approvals, and deliverable acceptance", () => {
    const brain = new DefaultBrainGatePort();
    expect(brain.evaluateProposalGate({ approvalMode: "waived_by_user" }).status).toBe(
      "waived_by_user",
    );
    expect(brain.evaluateProposalGate({ availableOptionIds: ["opt-a", "opt-b"] }).status).toBe(
      "awaiting_user_selection",
    );
    expect(
      brain.evaluateProposalGate({
        selectedOptionId: "opt-z",
        availableOptionIds: ["opt-a", "opt-b"],
      }).status,
    ).toBe("invalid_selection");
    expect(
      brain.evaluateProposalGate({
        selectedOptionId: "OPT-A",
        availableOptionIds: ["opt-a", "opt-b"],
      }).status,
    ).toBe("approved");

    expect(brain.evaluateCreationMode({}).resolved).toBe(false);
    expect(brain.evaluateCreationMode({ creationMode: "guided_debug" })).toMatchObject({
      resolved: true,
      requiresDecisionGatePause: true,
    });

    const unapproved = brain.evaluateEnableApproval({
      changes: [
        {
          category: "imageProviders",
          id: "muse-image",
          action: "toggled",
          previousEnabled: false,
          requestedEnabled: true,
        },
      ],
    });
    expect(unapproved.approved).toBe(false);
    const approved = brain.evaluateEnableApproval({
      changes: unapproved.pendingApproval,
      userApprovedEnableToggle: true,
      approvalNote: "User enabled muse-image",
    });
    expect(approved.approved).toBe(true);

    expect(
      brain.evaluateDeliverableAcceptance({
        deliverableId: "final-mp4",
        artifactSha256: "a".repeat(64),
        qcPassed: true,
        visualReviewVerdict: "approve",
      }).acceptable,
    ).toBe(true);
    expect(
      brain.evaluateDeliverableAcceptance({
        deliverableId: "final-mp4",
        artifactSha256: "a".repeat(64),
        qcPassed: false,
        visualReviewVerdict: "approve",
      }).acceptable,
    ).toBe(false);
  });

  it("registers domain Director & VisualReviewer profiles including video/media alias resolution", () => {
    expect(defaultDirectorProfileRegistry.get("media")?.domain).toBe("media");
    expect(defaultDirectorProfileRegistry.get("video")?.domain).toBe("media");
    expect(defaultDirectorProfileRegistry.get("modeling")?.domain).toBe("modeling");
    expect(defaultDirectorProfileRegistry.get("game")?.domain).toBe("game");

    expect(defaultVisualReviewProfileRegistry.get("video")?.domain).toBe("media");
    expect(defaultVisualReviewProfileRegistry.get("modeling")?.domain).toBe("modeling");
    expect(defaultVisualReviewProfileRegistry.get("game")?.domain).toBe("game");
  });

  it("dispatches DirectorRolePort through a custom domain profile without hardcoded video leaks", async () => {
    const tmp = makeTmpDir("af-p1-dir-");
    const profiles = new DirectorProfileRegistry();
    const port = new DefaultDirectorRolePort(profiles);
    port.registerProfile({
      domain: "image",
      supportedModes: ["ideation", "refine"],
      buildModeRules: ({ mode }) => `CUSTOM_IMAGE_RULES:${mode}`,
      defaultToolingFallback: () => ["image-core"],
    });

    let capturedPrompt = "";
    const result = await port.dispatch({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectId: "img-p1",
      domain: "image",
      mode: "ideation",
      brief: "Create 3 distinct editorial poster directions",
      profileRegistry: profiles,
      executorOverride: {
        id: "mock-director",
        kind: "codex_cli",
        async execute(req) {
          capturedPrompt = req.prompt;
          return {
            ok: true,
            output: {
              domain: "image",
              briefSummary: "Three editorial poster options",
              recommendedProposalId: "opt-a",
              comparisonSummary: "Distinct layout grids and lighting.",
              proposals: [
                {
                  id: "opt-a",
                  title: "Swiss Editorial",
                  styleDirection: "High contrast matte print with Swiss grid",
                  flowStructure: ["Hero cover", "Detail card"],
                  differentiators: ["Swiss grid", "Matte grain"],
                  tradeoffs: "Clean typography focus",
                },
                {
                  id: "opt-b",
                  title: "Warm Film",
                  styleDirection: "Warm tungsten film stock with soft shadows",
                  flowStructure: ["Hero frame", "Supporting diptych"],
                  differentiators: ["Film grain", "Warm shadows"],
                  tradeoffs: "Lower contrast text",
                },
                {
                  id: "opt-c",
                  title: "Bold Cutout",
                  styleDirection: "Diagonal graphic cut with single accent",
                  flowStructure: ["Cutout cover", "Feature breakdown"],
                  differentiators: ["Diagonal geometry", "Single accent"],
                  tradeoffs: "Requires crisp alpha cutout",
                },
              ],
            },
          };
        },
      },
    });

    expect(capturedPrompt).toContain("CUSTOM_IMAGE_RULES:ideation");
    expect(capturedPrompt).not.toContain("pacingBlueprint");
    expect(result.mode).toBe("executed");
    expect(result.proposals?.proposals[0]?.toolingAndAssets).toEqual(["image-core"]);
  });

  it("dispatches VisualReviewerRolePort with custom DomainReviewProfile hints & verdict hook", async () => {
    const tmp = makeTmpDir("af-p1-rev-");
    const imgPath = makeTinyPng(path.join(tmp, "still.png"));
    const profiles = new VisualReviewProfileRegistry();
    const port = new DefaultVisualReviewerRolePort(profiles);
    port.registerProfile({
      domain: "image",
      evidencePromptHints: ["IMAGE_HINT_CHECK_BLEED_AND_CONTRAST"],
      evaluateDomainVerdict(report) {
        return {
          ...report,
          styleFidelityFindings: [...report.styleFidelityFindings, "domain-profile-hook-ran"],
        };
      },
    });

    let capturedPrompt = "";
    const review = await port.review({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      profileRegistry: profiles,
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "image",
        projectId: "img-p2",
        evidenceImages: [{ path: imgPath, kind: "still" }],
        qcPassed: true,
      }),
      executorOverride: {
        id: "mock-vlm",
        kind: "claude_cli",
        supportsMultimodal: true,
        async execute(req) {
          capturedPrompt = req.prompt;
          return {
            ok: true,
            output: {
              verdict: "approve",
              summary: "Crisp layout and safe margins.",
              issues: [],
            },
          };
        },
      },
    });

    expect(capturedPrompt).toContain("IMAGE_HINT_CHECK_BLEED_AND_CONTRAST");
    expect(capturedPrompt).not.toContain("opening-strip-0-3s.png");
    expect(review.report?.verdict).toBe("approve");
    expect(review.report?.styleFidelityFindings).toContain("domain-profile-hook-ran");
  });

  it("dispatches WorkerPoolRolePort batches with allocationSet and bounded self-repair retries", async () => {
    const tmp = makeTmpDir("af-p1-wrk-");
    const cfgPath = path.join(tmp, "agentforge.plugins.json");
    const baseCfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "agentforge.plugins.json"), "utf8"),
    );
    baseCfg.roles.workers.enabled = true;
    baseCfg.workers.enabled = true;
    fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), "utf8");

    const promptsSeen: string[] = [];
    const mockPlugin: RoleExecutorPlugin = {
      kind: "mock_worker",
      supportsMultimodal: true,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      async executeDirect(req) {
        promptsSeen.push(req.prompt);
        const attempt = promptsSeen.length;
        const outPath = path.join(req.workDir, "output", "result.txt");
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, attempt === 1 ? "BROKEN" : "FIXED_OK", "utf8");
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({ attempt }),
          stderr: "",
          parsed: { text: attempt === 1 ? "BROKEN" : "FIXED_OK", rawStdout: "" },
        };
      },
      parseOutput(raw) {
        return { text: raw.stdout, rawStdout: raw.stdout };
      },
      classifyError() {
        return null;
      },
      async listModels() {
        return { kind: "mock_worker", available: true, models: [] };
      },
      async validateModel(_def, model) {
        return {
          ok: true,
          normalizedModel: model,
          supportsMultimodal: true,
          detail: "ok",
          availableModels: [model],
        };
      },
    };
    const registry = new RoleExecutorRegistry();
    registry.register(mockPlugin);
    const slotRegistry = new WorkerRoleSlotRegistry();
    const workerPort = new DefaultWorkerPoolRolePort({
      executorRegistry: registry,
      slotRegistry,
    });
    workerPort.registerSlot({
      role: "image_template_coder",
      domain: "image",
      description: "Parallel image HTML template coder",
      defaultSkills: [],
      defaultMaxConcurrency: 2,
      defaultTimeoutSec: 60,
    });

    // Inject mock executor into temp plugins config
    baseCfg.executors["mock-exec"] = {
      kind: "mock_worker",
      enabled: true,
      currentModel: "mock-v1",
      maxConcurrency: 2,
    };
    baseCfg.workers.executors["mock-exec"] = baseCfg.executors["mock-exec"];
    fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), "utf8");

    const batch = await workerPort.runBatch<string>({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      configPath: cfgPath,
      domain: "image",
      slotRole: "image_template_coder",
      allocationOverride: [{ slotIndex: 0, adapterId: "mock-exec", model: "mock-v1" }],
      maxRepairAttempts: 1,
      tasks: [{ id: "card-1", brief: "Generate poster card HTML" }],
      validator: {
        validate({ outputDir }) {
          const text = fs.readFileSync(path.join(outputDir, "result.txt"), "utf8");
          if (text !== "FIXED_OK") {
            return {
              ok: false,
              blockingIssues: ["Output must equal FIXED_OK"],
              repairPromptHint: "Write FIXED_OK into output/result.txt",
            };
          }
          return { ok: true, artifact: text, blockingIssues: [] };
        },
      },
    });

    expect(batch.ok).toBe(true);
    expect(batch.succeeded).toBe(1);
    expect(batch.results[0]?.attempts).toBe(2);
    expect(batch.results[0]?.artifact).toBe("FIXED_OK");
    expect(promptsSeen[1]).toContain("Output must equal FIXED_OK");
  });

  it("enforces the shared media <6/10 aestheticScorecard floor inside legacy parseRoleOutput (Divergence #5 parity)", () => {
    const tmp = makeTmpDir("af-p1-legacy-floor-");
    const ws = new VideoWorkspace(tmp, { repoRoot: REPO_ROOT });
    const project = ws.createProject({
      id: "legacy-floor-demo",
      name: "Floor Parity Demo",
      templateId: "tpl-product-promo",
    });
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      runId: "run_floor",
      role: "visual_reviewer",
      projectId: project.id,
      project,
      skills: [],
      taskBrief: "Inspect rendered frames",
    });
    const parsed = parseRoleOutput(
      {
        review: {
          verdict: "approve",
          multimodalVerified: true,
          evidencePaths: [],
          summary: "Overall clean except weak typography integration.",
          aestheticScorecard: {
            openingHook: 8,
            compositionDepth: 8,
            identityCohesion: 8,
            motionBeatEnergy: 8,
            typographyIntegration: 4.5,
            lightingFinish: 8,
          },
          issues: [],
          affectedShotIds: [],
        },
      },
      {
        role: "visual_reviewer",
        projectId: project.id,
        brief: "Inspect rendered frames",
        project,
        bundle,
        timeoutSec: 30,
        round: 1,
      },
      "mock-vlm",
      5,
    );
    expect(parsed.review?.verdict).toBe("revise");
    expect(parsed.review?.issues.some((i) => i.message.includes("typographyIntegration"))).toBe(
      true,
    );
  });

  it("runs bounded self-repair retries on DirectorRolePort and preserves domain='image' without falling back to video", async () => {
    const tmp = makeTmpDir("af-p1-dir-repair-");
    const profiles = new DirectorProfileRegistry();
    const port = new DefaultDirectorRolePort(profiles);
    port.registerProfile({
      domain: "image",
      supportedModes: ["ideation"],
      resolveRoleInstance: () => "image_art_director",
      validateOutput({ parsedArtifact }) {
        const bundle = parsedArtifact as { proposals?: Array<{ id: string }> };
        if (!bundle.proposals || bundle.proposals.length < 3) {
          return {
            ok: false,
            blockingIssues: ["Need at least 3 distinct proposals"],
            repairPromptHint: "Add a 3rd distinct option.",
          };
        }
        return { ok: true, artifact: parsedArtifact, blockingIssues: [] };
      },
    });

    const seenPrompts: string[] = [];
    let attempt = 0;
    const result = await port.dispatch({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectId: "img-repair",
      domain: "image",
      mode: "ideation",
      brief: "Editorial coffee poster series",
      maxRepairAttempts: 1,
      profileRegistry: profiles,
      executorOverride: {
        id: "mock-director",
        kind: "codex_cli",
        async execute(req) {
          seenPrompts.push(req.prompt);
          attempt += 1;
          if (attempt === 1) {
            // Intentionally broken/incomplete JSON on attempt 1 to trigger self-repair
            return { ok: true, output: { proposals: [{ id: "only-one" }] } };
          }
          return {
            ok: true,
            output: {
              // Intentionally omit `domain` so dispatcher must infer "image" (not "video")!
              briefSummary: "Three editorial poster directions",
              recommendedProposalId: "opt-a",
              comparisonSummary: "Distinct layout and lighting contrast.",
              proposals: [
                {
                  id: "opt-a",
                  title: "Swiss Editorial",
                  styleDirection: "High contrast matte print with Swiss grid",
                  flowStructure: ["Cover", "Detail"],
                  differentiators: ["Swiss grid", "Matte paper"],
                  tradeoffs: "Clean typography focus",
                },
                {
                  id: "opt-b",
                  title: "Warm Tungsten",
                  styleDirection: "Warm tungsten film stock with soft shadows",
                  flowStructure: ["Cover", "Diptych"],
                  differentiators: ["Film grain", "Warm shadows"],
                  tradeoffs: "Softer contrast",
                },
                {
                  id: "opt-c",
                  title: "Crisp Cutout",
                  styleDirection: "Diagonal graphic cut with single accent",
                  flowStructure: ["Cutout", "Spec"],
                  differentiators: ["Diagonal geometry", "Single accent"],
                  tradeoffs: "Strict edge cleanup",
                },
              ],
            },
          };
        },
      },
    });

    expect(result.mode).toBe("executed");
    expect(result.roleInstance).toBe("image_art_director");
    expect(result.attempts).toBe(2);
    expect(result.proposals?.domain).toBe("image");
    expect(seenPrompts[1]).toContain("## Repair required");
  });

  it("runs bounded self-repair retries and stages domain contextFiles on VisualReviewerRolePort", async () => {
    const tmp = makeTmpDir("af-p1-rev-repair-");
    const imgPath = makeTinyPng(path.join(tmp, "frame.png"));
    const profiles = new VisualReviewProfileRegistry();
    const port = new DefaultVisualReviewerRolePort(profiles);
    port.registerProfile({
      domain: "image",
      resolveRoleInstance: () => "image_critic",
      validateReport({ report, rawBody }) {
        if (!rawBody.imageScorecard) {
          return {
            ok: false,
            blockingIssues: ["Missing imageScorecard"],
            repairPromptHint: "Include imageScorecard with all 5 numeric axes.",
          };
        }
        return { ok: true, artifact: report, blockingIssues: [] };
      },
    });

    const seenPrompts: string[] = [];
    let attempt = 0;
    const review = await port.review({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      profileRegistry: profiles,
      maxRepairAttempts: 1,
      contextFiles: {
        "image-review-brief.json": JSON.stringify({ lockedHeadline: "NOCTURNE 01" }),
      },
      evidence: PlatformVisualEvidenceBundleSchema.parse({
        domain: "image",
        projectId: "img-rev-repair",
        evidenceImages: [{ path: imgPath, kind: "still" }],
        qcPassed: true,
      }),
      executorOverride: {
        id: "mock-vlm",
        kind: "claude_cli",
        supportsMultimodal: true,
        async execute(req) {
          seenPrompts.push(req.prompt);
          attempt += 1;
          if (attempt === 1) {
            return { ok: true, output: { verdict: "approve", summary: "Looks fine.", issues: [] } };
          }
          return {
            ok: true,
            output: {
              verdict: "approve",
              summary: "Verified framing, typography, and cutout edges.",
              imageScorecard: {
                framingAspect: 9,
                typographyAccuracy: 9,
                materialLighting: 8.5,
                seriesContinuity: 8.5,
                cutoutCleanliness: 9,
              },
              issues: [],
            },
          };
        },
      },
    });

    expect(review.roleInstance).toBe("image_critic");
    expect(review.attempts).toBe(2);
    expect(review.report?.imageScorecard?.typographyAccuracy).toBe(9);
    expect(seenPrompts[0]).toContain("context/image-review-brief.json");
    expect(seenPrompts[1]).toContain("Missing imageScorecard");
    expect(
      fs.existsSync(path.join(review.isolatedWorkDir, "context", "image-review-brief.json")),
    ).toBe(true);
  });

  it("routes <baseRole>:<instance> skills via SkillResolver and runs dynamic worker instances without static global slots", () => {
    const tmp = makeTmpDir("af-p1-instance-skills-");
    const skillRoot = path.join(tmp, "skills");
    const targetDir = path.join(tmp, "work");
    const makeSkill = (id: string, targetRoles: string[]) => {
      const dir = path.join(skillRoot, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "SKILL.md"),
        [
          "---",
          `name: ${id}`,
          `description: Test skill ${id}`,
          "domain: video",
          "kind: domain_workflow",
          "loadPolicy: auto_on_domain_task",
          `targetRoles: [${targetRoles.join(", ")}]`,
          "---",
          `# ${id}`,
        ].join("\n"),
        "utf8",
      );
    };
    makeSkill("dir-story-inst", ["director:video_story_ideator"]);
    makeSkill("dir-board-inst", ["director:video_storyboard_architect"]);
    makeSkill("rev-story-inst", ["visual_reviewer:video_story_critic"]);

    const dirResolved = resolveRoleTaskSkills({
      repoRoot: tmp,
      targetDir,
      domain: "video",
      role: "director:video_story_ideator",
      skillSearchRoots: [skillRoot],
      autoDiscoverByMetadata: true,
    });
    expect(dirResolved.roleInstance).toBe("video_story_ideator");
    expect(dirResolved.resolvedSkillIds).toContain("dir-story-inst");
    expect(dirResolved.resolvedSkillIds).not.toContain("dir-board-inst");

    const revResolved = resolveRoleTaskSkills({
      repoRoot: tmp,
      targetDir: path.join(tmp, "work-rev"),
      domain: "video",
      role: "visual_reviewer:video_story_critic",
      skillSearchRoots: [skillRoot],
      autoDiscoverByMetadata: true,
    });
    expect(revResolved.roleInstance).toBe("video_story_critic");
    expect(revResolved.resolvedSkillIds).toContain("rev-story-inst");

    // Verify global configs have zero static domain worker slots while allocationSet still resolves dynamically
    const rootPlugins = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "agentforge.plugins.json"), "utf8"),
    );
    const rootResources = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "resources", "registry", "agentforge.resources.json"),
        "utf8",
      ),
    );
    expect(rootPlugins.roles.workers.slots).toBeUndefined();
    expect(rootResources.roles.workers.slots).toBeUndefined();

    const alloc = resolveWorkerAllocationSet({
      repoRoot: REPO_ROOT,
      role: "video_world_architect",
    });
    expect(alloc.source).toBe("role_last_used");
    expect(alloc.allocationSet.length).toBeGreaterThanOrEqual(1);
  });
});
