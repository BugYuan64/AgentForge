import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGameHandlers } from "../../domains/game/src/mcp/server.js";
import { createImageHandlers } from "../../domains/image/src/mcp/server.js";
import { validateShowcaseSource } from "../../domains/modeling/src/htmlShowcaseWorker.js";
import { modelingDirectorProfile } from "../../domains/modeling/src/roleProfiles.js";
import { defaultImageProviderRegistry as videoReExportedImageRegistry } from "../../domains/video/src/image/imageProviderRegistry.js";
import { mediaDirectorProfile } from "../../domains/video/src/roleProfiles.js";
import { StoryboardSchema } from "../../domains/video/src/shared/contracts/project.js";
import { evaluateCodeAnimationVitality } from "../../domains/video/src/video-code/qc.js";
import {
  assessPromptEntryClarity,
  evaluateWorkflowTier,
} from "../../platform/prompt/methodology.js";
import { createFailedRunVerifier, defaultBrainGatePort } from "../../platform/roles/brain/index.js";
import { PersistedWorkerJobManager } from "../../platform/roles/shared/asyncJobs.js";
import { executePlatformRoleTask } from "../../platform/roles/shared/roleKernel.js";
import { defaultImageProviderRegistry as resourcesImageRegistry } from "../../resources/src/imageProviders/registry.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isVerifyOk(result: boolean | { ok: boolean; reason?: string }): boolean {
  return typeof result === "boolean" ? result : result.ok;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Tier 2 negative-ROI fixes & Tier 3 convergence", () => {
  it("#1 roleKernel uses compact delta repair prompt and honors repairAttachmentsOnly", async () => {
    const tmp = makeTempDir("af-tier2-kernel-");
    const longBasePrompt = `Headline: Build kinetic opening\n${"BULK_CONTEXT_BODY ".repeat(80)}`; // > 800 chars
    const seenPrompts: string[] = [];
    const seenAttachments: string[][] = [];

    const result = await executePlatformRoleTask({
      task: { id: "t1" },
      workerDir: tmp,
      outputDir: tmp,
      basePrompt: longBasePrompt,
      initialAttachments: ["big-context.json"],
      maxRepairAttempts: 1,
      compactRepairPrompt: true,
      executeAttempt: async ({ prompt, attachments }) => {
        seenPrompts.push(prompt);
        seenAttachments.push([...attachments]);
        return { ok: true, rawText: "attempt" };
      },
      validator: {
        validate: ({ attempt }) =>
          attempt === 1
            ? {
                ok: false,
                blockingIssues: ["Missing field pacingBlueprint.contrastRatio"],
                repairPromptHint: "Add contrastRatio >= 2.2",
                repairAttachments: ["error-report.txt"],
                repairAttachmentsOnly: true,
              }
            : { ok: true, artifact: { ok: true }, blockingIssues: [] },
      },
    });

    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(seenPrompts[0]).toBe(longBasePrompt);
    expect(seenPrompts[1]!.length).toBeLessThan(longBasePrompt.length);
    expect(seenPrompts[1]).toContain("Headline: Build kinetic opening");
    expect(seenPrompts[1]).not.toContain("BULK_CONTEXT_BODY");
    expect(seenPrompts[1]).toContain("Missing field pacingBlueprint.contrastRatio");
    expect(seenAttachments[0]).toEqual(["big-context.json"]);
    expect(seenAttachments[1]).toEqual(["error-report.txt"]);
  });

  it("#2 evaluateWorkflowTier separates fast vs full and honors explicit overrides", async () => {
    const directAssessment = assessPromptEntryClarity({
      targetDomain: "video",
      userMetaPrompt:
        "12s cyberpunk launch card in 16:9 dark navy #0b1020 with cyan #00e5ff kinetic typography, hero title 'NOVA', crisp sans-serif, energetic spring motion, no photos.",
      requirePerSceneReference: false,
      allowCodeOnlyExemption: true,
    });
    const fastDecision = evaluateWorkflowTier({
      domain: "video",
      entryAssessment: { ...directAssessment, effectiveEntryMode: "direct_refine" },
      targetDurationSec: 12,
      shotCount: 3,
    });
    expect(fastDecision.tier).toBe("fast");
    expect(fastDecision.skipPhase1ProposalGate).toBe(true);
    expect(fastDecision.relaxHeavySchemaFields).toBe(true);

    const fullDecision = evaluateWorkflowTier({
      domain: "video",
      entryAssessment: { ...directAssessment, effectiveEntryMode: "direct_refine" },
      targetDurationSec: 60,
      shotCount: 12,
    });
    expect(fullDecision.tier).toBe("full");
    expect(fullDecision.skipPhase1ProposalGate).toBe(false);

    const forcedFast = evaluateWorkflowTier({
      domain: "video",
      requestedTier: "fast",
      entryAssessment: { ...directAssessment, effectiveEntryMode: "ideation_then_refine" },
      targetDurationSec: 60,
    });
    expect(forcedFast.tier).toBe("fast");
    expect(forcedFast.reason).toBe("explicit_user_override");

    const shortBundleValidation = await mediaDirectorProfile.validateOutput?.({
      mode: "ideation",
      domain: "video",
      rawObj: {
        schemaVersion: 1,
        domain: "video",
        proposals: [
          {
            id: "opt-1",
            title: "Short Kinetic Card",
            productionTrack: "code_motion",
            pacingBlueprint: {
              totalTargetDurationSec: 12,
              contrastRatio: 1.5,
              segments: [],
            },
          },
        ],
      },
      parsedArtifact: {
        schemaVersion: 1,
        domain: "video",
        proposals: [
          {
            id: "opt-1",
            title: "Short Kinetic Card",
            productionTrack: "code_motion",
            pacingBlueprint: {
              totalTargetDurationSec: 12,
              contrastRatio: 1.5,
              segments: [],
            },
          },
        ],
      },
      outputDir: makeTempDir("af-tier2-val-"),
      workerDir: makeTempDir("af-tier2-wkr-"),
    });
    const issuesText = (shortBundleValidation?.blockingIssues ?? []).join(" ");
    expect(issuesText).not.toContain("contrastRatio");
  });

  it("#3 normalizeProposalOption coerces common video/modeling aliases with zero tokens", () => {
    const videoOpt = mediaDirectorProfile.normalizeProposalOption?.(
      {
        id: "v1",
        worldEngineSpec: {
          sharedModuleName: "world_core",
          renderMedium: "canvas2d",
          depthLayers: ["sky", "stage"],
          reusableEntities: ["hero"],
          lightingMode: "rim neon",
        },
      },
      { id: "v1" },
    ) as { worldEngineSpec?: { renderMedium?: string } };
    expect(videoOpt?.worldEngineSpec?.renderMedium).toBe("canvas2d_theater");

    const modelOpt = modelingDirectorProfile.normalizeProposalOption?.(
      {
        id: "m1",
        purposeMode: "hero-prop-asset",
      },
      { id: "m1" },
    ) as { purposeMode?: string };
    expect(modelOpt?.purposeMode).toBe("hero_prop_asset");
  });

  it("#4 createFailedRunVerifier validates failed jobs and provenance entries", () => {
    const dataRoot = makeTempDir("af-tier2-frv-");
    const jobManager = new PersistedWorkerJobManager(dataRoot);
    const failedJob = jobManager.createJob({
      projectId: "proj-a",
      domain: "image",
      role: "image_template_coder",
      executorId: "codex_cli",
    });
    jobManager.updateJob(failedJob.jobId, { status: "failed", error: "boom" });

    const verifier = createFailedRunVerifier({
      domain: "image",
      projectId: "proj-a",
      jobManager,
      loadProvenance: () => [
        {
          action: "image_ideation(dispatch_director)",
          role: "director",
          roleInstance: "image_director",
          authoredBy: "platform_role",
          bypassSeverity: "none",
          outcome: "failed",
          runId: "prov-fail-1",
          recordedAt: new Date().toISOString(),
        },
      ],
    });

    expect(isVerifyOk(verifier("forged-id", { projectId: "proj-a", role: "worker" }))).toBe(false);
    expect(isVerifyOk(verifier(failedJob.jobId, { projectId: "proj-a", role: "worker" }))).toBe(
      true,
    );
    expect(isVerifyOk(verifier(failedJob.jobId, { projectId: "proj-a", role: "director" }))).toBe(
      false,
    );
    expect(isVerifyOk(verifier("prov-fail-1", { projectId: "proj-a", role: "director" }))).toBe(
      true,
    );

    const gate = defaultBrainGatePort.evaluateRoleDispatchGate({
      projectId: "proj-a",
      role: "worker",
      action: "image_generate(render_html)",
      roleEnabled: true,
      readyExecutorIds: ["codex_cli"],
      usedPlatformRole: false,
      bypassReason: "Worker failed twice",
      failedRunId: failedJob.jobId,
      verifyFailedRunId: verifier,
    });
    expect(gate.provenance.authoredBy).toBe("external_brain_fallback");
    expect(gate.provenance.bypassSeverity).toBe("justified_fallback");
  });

  it("#4 Image & Game MCP expose role_job_* actions on image_project and godot_verify", async () => {
    const imageRoot = makeTempDir("af-tier2-img-mcp-");
    const gameRoot = makeTempDir("af-tier2-game-mcp-");
    const imageSrv = createImageHandlers({ repoRoot: REPO_ROOT, dataRoot: imageRoot });
    const gameSrv = createGameHandlers({ repoRoot: REPO_ROOT, dataRoot: gameRoot });
    try {
      const imgJobs = await imageSrv.handlers.image_project!({ action: "role_job_list" });
      expect(Array.isArray((imgJobs.data as { jobs: unknown[] }).jobs)).toBe(true);

      const gameJobs = await gameSrv.handlers.godot_verify!({ check: "role_job_list" });
      expect(Array.isArray((gameJobs.data as { jobs: unknown[] }).jobs)).toBe(true);
    } finally {
      imageSrv.close();
      gameSrv.close();
    }
  });

  it("#4 Modeling HTML showcase worker pre-smoke catches broken relative imports offline", async () => {
    const outDir = makeTempDir("af-tier2-showcase-");
    const entryFile = path.join(outDir, "main.ts");
    const badCode =
      'import { missingThing } from "./does-not-exist.js";\nconsole.log(missingThing);\n';
    fs.writeFileSync(entryFile, badCode, "utf8");
    const issue = await validateShowcaseSource(badCode, "main.ts", {
      entryFile,
      repoRoot: REPO_ROOT,
      smokeBundle: true,
    });
    expect(issue).toContain("offline bundle smoke failed");

    const skipped = await validateShowcaseSource(badCode, "main.ts", {
      entryFile,
      repoRoot: REPO_ROOT,
      smokeBundle: false,
    });
    expect(skipped).toBeUndefined();
  });

  it("#5 userArtworkMotionPolicy allows user_import <Img> with real motion and still bans legacy 2.5D / remote / generated_ai", () => {
    const projectDir = makeTempDir("af-tier2-artwork-");
    fs.mkdirSync(path.join(projectDir, "shots"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "shots", "s1.tsx"),
      [
        'import { Img, interpolate, useCurrentFrame } from "remotion";',
        "export const Shot1 = () => {",
        "  const f = useCurrentFrame();",
        "  const x = interpolate(f, [0, 90], [0, 40]);",
        '  return <div style={{ transform: "translateX(" + x + "px)" }}><Img src={props.artworkUrl} data-asset-id="user-art-1" /></div>;',
        "};",
      ].join("\n"),
      "utf8",
    );

    const baseStoryboard = {
      title: "Artwork test",
      category: "tech_explainer" as const,
      width: 1280,
      height: 720,
      fps: 30,
      productionTrack: "code_motion" as const,
      shots: [
        {
          id: "s1",
          kind: "custom" as const,
          customFile: "shots/s1.tsx",
          title: "Shot 1",
          durationInFrames: 90,
          visualDriver: "code_motion" as const,
          assetId: "user-art-1",
          props: { artworkAssetId: "user-art-1" },
        },
      ],
    };

    const strictDefault = evaluateCodeAnimationVitality(
      projectDir,
      StoryboardSchema.parse(baseStoryboard),
      [{ id: "user-art-1", kind: "image", origin: "user_import" }],
    );
    expect(strictDefault?.passed).toBe(false);
    expect(strictDefault?.flaggedShotIds).toContain("s1");

    const optInUserOnly = evaluateCodeAnimationVitality(
      projectDir,
      StoryboardSchema.parse({
        ...baseStoryboard,
        userArtworkMotionPolicy: "user_supplied_only",
      }),
      [{ id: "user-art-1", kind: "image", origin: "user_import" }],
    );
    expect(optInUserOnly?.passed).toBe(true);
    expect(optInUserOnly?.flaggedShotIds).not.toContain("s1");

    const generatedAiBlocked = evaluateCodeAnimationVitality(
      projectDir,
      StoryboardSchema.parse({
        ...baseStoryboard,
        userArtworkMotionPolicy: "user_supplied_only",
      }),
      [{ id: "user-art-1", kind: "image", origin: "generated_ai" }],
    );
    expect(generatedAiBlocked?.passed).toBe(false);
    expect(generatedAiBlocked?.flaggedShotIds).toContain("s1");

    fs.writeFileSync(
      path.join(projectDir, "shots", "s1.tsx"),
      [
        'import { LayeredParallaxScene, interpolate, useCurrentFrame } from "remotion";',
        "export const Shot1 = () => {",
        "  const f = useCurrentFrame();",
        "  return <LayeredParallaxScene progress={interpolate(f, [0, 90], [0, 1])} />;",
        "};",
      ].join("\n"),
      "utf8",
    );
    const legacyBanned = evaluateCodeAnimationVitality(
      projectDir,
      StoryboardSchema.parse({
        ...baseStoryboard,
        userArtworkMotionPolicy: "user_supplied_only",
      }),
      [{ id: "user-art-1", kind: "image", origin: "user_import" }],
    );
    expect(legacyBanned?.passed).toBe(false);
    expect(legacyBanned?.flaggedShotIds).toContain("s1");
  });

  it("#6 Tier 3 re-export preserves exact defaultImageProviderRegistry singleton", () => {
    expect(videoReExportedImageRegistry).toBe(resourcesImageRegistry);
  });
});
