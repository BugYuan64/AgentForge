import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaHandlers } from "../domains/media/src/mcp/server.js";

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

function makeProposalOption(
  id: string,
  title: string,
  theme: "amber-studio" | "obsidian-editorial" | "ivory-press",
) {
  return {
    id,
    title,
    styleDirection: `${title} handcrafted cinematic visual aesthetic with rich lighting and crisp motion.`,
    flowStructure: [
      `[${title}] 0-3s cold open hook revealing signature ${id} hero motif on exact downbeat`,
      `[${title}] Verse visual progression with synced lyrics and ${theme} color arc`,
      `[${title}] Chorus drop climax with beat-locked cuts and warm calm outro`,
    ],
    differentiators: [
      `Signature tactile craft tailored to ${title}`,
      "Exact beat-locked cut cadence and clean lyric framing",
    ],
    toolingAndAssets: ["codex-image", "imagemagick", "remotion-core"],
    tradeoffs: "High illustration consistency requires upfront VisualBibleLock anchor plates.",
    recommendedTheme: theme,
    preservedUserConstraints: ["1080p beat-sync MV"],
    creativeExpansions: [`${title} signature visual motif`],
  };
}

describe("Audio-first proposal gate, compact Director context, and media_env preflight readiness", () => {
  it("enforces workflowGate on media_project(create) and proposalGate on media_ideation(save/select)", async () => {
    const root = makeTmp("af-gate-");
    const repoRoot = path.resolve(".");
    const ctx = createMediaHandlers({
      repoRoot,
      dataRoot: path.join(root, "data"),
    });
    closers.push(ctx.close);
    const invoke = (tool: string, args: Record<string, unknown>) => ctx.handlers[tool]!(args);

    // 1. Creating a video project without a proposal bundle returns a structured workflowGate warning.
    const projDir1 = path.join(root, "proj1");
    const created1 = await invoke("media_project", {
      action: "create",
      projectId: "mv-no-proposal",
      projectDir: projDir1,
      category: "music_video",
      title: "No Proposal MV",
      checkAccounts: false,
    });
    const gate1 = (created1.data as Record<string, any>).workflowGate;
    expect(gate1?.status).toBe("proposal_not_selected");
    expect(gate1?.requiresUserProposalConfirmation).toBe(true);

    // 2. strictProposalGate=true blocks creation without a proposal unless waived_by_user.
    await expect(
      invoke("media_project", {
        action: "create",
        projectId: "mv-strict-block",
        projectDir: path.join(root, "proj2"),
        category: "music_video",
        strictProposalGate: true,
        checkAccounts: false,
      }),
    ).rejects.toThrow(/proposal/i);

    // 3. Explicit user waiver passes cleanly.
    const waived = await invoke("media_project", {
      action: "create",
      projectId: "mv-waived",
      projectDir: path.join(root, "proj3"),
      category: "music_video",
      proposalApprovalMode: "waived_by_user",
      strictProposalGate: true,
      checkAccounts: false,
    });
    expect((waived.data as Record<string, any>).workflowGate?.status).toBe("waived_by_user");

    // 4. media_ideation(save) returns awaiting_user_selection; select returns approved; create persists linkage.
    const bundlePayload = {
      domain: "video",
      briefSummary: "1080p beat-sync MV crafted from supplied song audio and lyrics",
      entryMode: "guided_ideation",
      recommendedProposalId: "opt-a",
      comparisonSummary:
        "Option A emphasizes tactile Kintsugi diorama craft; Option B leans into moody rain cinema; Option C uses sunlit pressed-paper nostalgia.",
      proposals: [
        makeProposalOption("opt-a", "Kintsugi Memory Box", "amber-studio"),
        makeProposalOption("opt-b", "Neon Rain Cinema", "obsidian-editorial"),
        makeProposalOption("opt-c", "Pressed Botanical Postcards", "ivory-press"),
      ],
    };

    const saved = await invoke("media_ideation", {
      action: "save",
      projectId: "mv-no-proposal",
      title: "Test MV Proposals",
      bundle: bundlePayload,
    });
    const savedData = saved.data as Record<string, any>;
    expect(savedData.proposalGate?.status).toBe("awaiting_user_selection");
    expect(savedData.proposalGate?.requiresUserConfirmation).toBe(true);

    const selected = await invoke("media_ideation", {
      action: "select",
      bundleId: savedData.id,
      selectedProposalId: "opt-a",
    });
    expect((selected.data as Record<string, any>).proposalGate?.status).toBe("approved");

    const linkedProj = await invoke("media_project", {
      action: "create",
      projectId: "mv-approved",
      projectDir: path.join(root, "proj4"),
      category: "music_video",
      proposalBundleId: savedData.id,
      proposalOptionId: "opt-a",
      checkAccounts: false,
    });
    const linkedData = linkedProj.data as Record<string, any>;
    expect(linkedData.workflowGate?.status).toBe("proposal_approved");
    const loadedApproved = ctx.workspace.loadProject("mv-approved");
    expect(loadedApproved.storyboard.proposalBundleId).toBe(savedData.id);
    expect(loadedApproved.storyboard.proposalOptionId).toBe("opt-a");
  });

  it("stages compacted audio-analysis without giant frameEnergyEnvelope arrays in dispatch_director dryRun", async () => {
    const root = makeTmp("af-dir-compact-");
    const ctx = createMediaHandlers({
      repoRoot: path.resolve("."),
      dataRoot: path.join(root, "data"),
    });
    closers.push(ctx.close);
    const projDir = path.join(root, "proj-audio");
    await ctx.handlers.media_project!({
      action: "create",
      projectId: "mv-compact-ctx",
      projectDir: projDir,
      category: "music_video",
      proposalApprovalMode: "waived_by_user",
      checkAccounts: false,
    });

    const audioDir = path.join(projDir, "audio-analysis");
    fs.mkdirSync(audioDir, { recursive: true });
    const hugeArray = Array.from({ length: 2000 }, (_, i) => Number(((i % 100) / 100).toFixed(3)));
    fs.writeFileSync(
      path.join(audioDir, "bgm-main.json"),
      JSON.stringify({
        assetId: "bgm-main",
        durationSec: 66.6,
        fps: 30,
        estimatedBpm: 140.75,
        bpmConfidence: 0.92,
        beatPhaseSec: 0.095,
        beatGridFrames: Array.from({ length: 150 }, (_, i) => i * 13),
        beatFrames: Array.from({ length: 150 }, (_, i) => i * 13),
        dropFrames: [54, 457, 841],
        sections: [{ id: "sec-1", role: "intro", startFrame: 0, endFrame: 54, targetEnergy: 2 }],
        integratedLufs: -7.6,
        audioMasteringRecommendation: "music_preserve",
        recommendedBackgroundVolume: 0.49,
        frameEnergyEnvelope: {
          fps: 30,
          kick: hugeArray,
          vocal: hugeArray,
          hihat: hugeArray,
          rms: hugeArray,
        },
        silenceRanges: [],
        analysisRelativePath: "audio-analysis/bgm-main.json",
      }),
      "utf8",
    );

    const dispatched = await ctx.handlers.media_ideation!({
      action: "dispatch_director",
      projectId: "mv-compact-ctx",
      directorMode: "ideation",
      brief: "Create 3 MV proposals for this track",
      dryRun: true,
    });
    const data = dispatched.data as Record<string, any>;
    expect(data.audioBriefSummary?.estimatedBpm).toBe(140.75);
    expect(data.audioBriefSummary?.beatGridCount).toBe(150);
    expect(data.proposalGate?.status).toBe("awaiting_user_selection");
    const stagedAudio = path.join(data.isolatedWorkDir, "context", "audio-analysis-compact.json");
    expect(fs.existsSync(stagedAudio)).toBe(true);
    const stagedText = fs.readFileSync(stagedAudio, "utf8");
    expect(stagedText.length).toBeLessThan(8_000);
    expect(stagedText).not.toContain("frameEnergyEnvelope");
  });

  it("returns structured readinessSummary from media_env(preflight)", async () => {
    const root = makeTmp("af-preflight-");
    const ctx = createMediaHandlers({
      repoRoot: path.resolve("."),
      dataRoot: path.join(root, "data"),
    });
    closers.push(ctx.close);
    const res = await ctx.handlers.media_env!({
      action: "preflight",
      targets: ["ffmpeg"],
    });
    const summary = (res.data as Record<string, any>).readinessSummary;
    expect(summary).toBeDefined();
    expect(Array.isArray(summary.enabledImageProviders)).toBe(true);
    expect(Array.isArray(summary.enabledVideoProviders)).toBe(true);
    expect(summary.roles?.director).toBeDefined();
    expect(summary.roles?.visualReviewer).toBeDefined();
    expect(summary.roles?.workers).toBeDefined();
    expect(typeof summary.disabledOptionalCount).toBe("number");
  });
});
