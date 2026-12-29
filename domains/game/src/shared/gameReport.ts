import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  PlatformGameScorecardSchema,
  type RoleProvenanceEntry,
  RoleProvenanceEntrySchema,
  type RoleProvenanceSummary,
  RoleProvenanceSummarySchema,
} from "../../../../platform/contracts/index.js";
import { platformShortId, sha256Buffer, sha256FileStream } from "../../../../platform/core/hash.js";
import { atomicWritePlatformFile } from "../../../../platform/core/paths.js";
import { defaultBrainGatePort } from "../../../../platform/roles/index.js";
import { computeGameWorkspaceContentHash, GameJobLedger } from "./gameJobLedger.js";

export const GameReportArtifactRefSchema = z.object({
  key: z.string().min(1),
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  bytes: z.number().int().nonnegative(),
});
export type GameReportArtifactRef = z.infer<typeof GameReportArtifactRefSchema>;

export const GameReportReviewEntrySchema = z.object({
  reviewId: z.string().min(1),
  round: z.number().int().positive(),
  reviewer: z.string().min(1),
  verdict: z.string().min(1),
  summary: z.string(),
  blockingCount: z.number().int().nonnegative(),
  gameScorecard: PlatformGameScorecardSchema.optional(),
  createdAt: z.string(),
});

export const GameReportPackageSchema = z.object({
  gameScorecard: z
    .object({
      ...PlatformGameScorecardSchema.shape,
      minAxisScore: z.number().min(0).max(10),
      meanScore: z.number().min(0).max(10),
      passedFloor: z.boolean(),
    })
    .optional(),
  roleProvenance: RoleProvenanceSummarySchema.optional(),
  deliveryGateStatus: z
    .enum([
      "tech_qc_failed",
      "pending_visual_review",
      "visual_review_failed",
      "delivery_approved",
      "approved_with_role_bypass_warning",
    ])
    .optional(),
  schemaVersion: z.literal(1).default(1),
  reportId: z.string().min(1),
  projectId: z.string().min(1),
  engineId: z.string().min(1),
  workspaceRevision: z.number().int().positive().optional(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/i),
  recordedState: z.enum(["passed", "failed", "unverified", "stale"]),
  effectiveState: z.enum(["passed", "failed", "unverified", "stale"]),
  artifacts: z.array(GameReportArtifactRefSchema).default([]),
  visualReviews: z.array(GameReportReviewEntrySchema).default([]),
  unverifiedItems: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  reportJsonPath: z.string().optional(),
  reportMarkdownPath: z.string().optional(),
  createdAt: z.string(),
});
export type GameReportPackage = z.infer<typeof GameReportPackageSchema>;

const LatestPointerSchema = z.object({
  reportId: z.string().min(1),
  reportJsonSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  createdAt: z.string(),
});

function collectIfFile(refs: GameReportArtifactRef[], key: string, filePath: string): boolean {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  const digest = sha256FileStream(filePath);
  refs.push({
    key,
    path: filePath,
    sha256: digest.sha256,
    bytes: digest.size,
  });
  return true;
}

function renderReportMarkdown(pkg: GameReportPackage): string {
  const lines = [
    `# Game Delivery Report — ${pkg.projectId}`,
    "",
    `- **Report ID**: \`${pkg.reportId}\``,
    `- **Engine**: \`${pkg.engineId}\``,
    `- **Workspace Revision**: ${pkg.workspaceRevision ?? "n/a"}`,
    `- **Content Hash**: \`${pkg.contentHash}\``,
    `- **Recorded State**: \`${pkg.recordedState}\``,
    `- **Effective State**: \`${pkg.effectiveState}\``,
    `- **Delivery Gate**: \`${pkg.deliveryGateStatus}\``,
    `- **Created At**: ${pkg.createdAt}`,
    "",
    "## Collected Evidence",
    "",
  ];
  if (pkg.artifacts.length === 0) {
    lines.push("_No evidence artifacts found._");
  } else {
    lines.push("| Key | Bytes | SHA-256 (prefix) | Path |");
    lines.push("| --- | ---: | --- | --- |");
    for (const ref of pkg.artifacts) {
      lines.push(
        `| ${ref.key} | ${ref.bytes} | \`${ref.sha256.slice(0, 12)}\` | \`${ref.path.replaceAll("|", "\\|")}\` |`,
      );
    }
  }
  if (pkg.roleProvenance?.downgraded) {
    lines.push(
      "",
      "> [!CAUTION]",
      `> **ROLE BYPASS DETECTED — DELIVERY REPORT DOWNGRADED** — ${pkg.roleProvenance.warningBanner ?? ""}`,
    );
  }
  if (pkg.visualReviews.length > 0) {
    lines.push("", "## Visual Reviews", "");
    for (const review of pkg.visualReviews) {
      lines.push(
        `- **${review.reviewId}** (round ${review.round}, \`${review.reviewer}\`): \`${review.verdict}\` — ${review.summary} (blocking: ${review.blockingCount})`,
      );
    }
  }
  const card = pkg.gameScorecard;
  if (card) {
    lines.push("", "## Game Scorecard", "", "| Axis | Score |", "| --- | ---: |");
    for (const axis of PlatformGameScorecardSchema.keyof().options) {
      lines.push(`| ${axis} | ${card[axis]} |`);
    }
    lines.push(
      "",
      `Minimum: ${card.minAxisScore} · Mean: ${card.meanScore.toFixed(2)} · Floor (≥ 6): ${card.passedFloor ? "passed" : "failed"}`,
    );
  }
  if (pkg.unverifiedItems.length > 0) {
    lines.push("", "## Unverified Items", "");
    for (const item of pkg.unverifiedItems) lines.push(`- ${item}`);
  }
  if (pkg.warnings.length > 0) {
    lines.push("", "## Warnings", "");
    for (const warn of pkg.warnings) lines.push(`- ${warn}`);
  }
  return `${lines.join("\n")}\n`;
}

export function buildGameReport(input: {
  projectId: string;
  projectRoot: string;
  stateDir?: string;
  engineId?: string;
  workspaceRevision?: number;
  visualReviews?: Array<z.input<typeof GameReportReviewEntrySchema>>;
  roleProvenanceEntries?: RoleProvenanceEntry[];
}): GameReportPackage {
  const projectRoot = path.resolve(input.projectRoot);
  const stateDir = path.resolve(input.stateDir ?? path.join(projectRoot, ".vc-game"));
  const initialHash = computeGameWorkspaceContentHash(projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const artifacts: GameReportArtifactRef[] = [];
  const unverifiedItems: string[] = [];
  const warnings: string[] = [];

  collectIfFile(artifacts, "workspace.json", path.join(projectRoot, "workspace.json"));
  collectIfFile(artifacts, "project.godot", path.join(projectRoot, "project.godot"));
  collectIfFile(
    artifacts,
    "prompts/compiled-spec.json",
    path.join(projectRoot, "prompts", "compiled-spec.json"),
  );
  collectIfFile(
    artifacts,
    "prompts/game-design-manifest.json",
    path.join(projectRoot, "prompts", "game-design-manifest.json"),
  );
  collectIfFile(artifacts, "jobs.json", ledger.ledgerPath);
  const hasReceipt = collectIfFile(artifacts, "latest-verified-slice.json", ledger.receiptPath);

  const receipt = hasReceipt ? ledger.readSliceReceipt() : undefined;
  if (!receipt) {
    unverifiedItems.push("No verified slice receipt recorded");
  } else {
    if (receipt.contentHash.toLowerCase() !== initialHash.toLowerCase()) {
      warnings.push("Verified slice receipt contentHash does not match current workspace.");
    }
    if (receipt.captureVerdict !== "passed") {
      unverifiedItems.push(`Graphical capture verdict is '${receipt.captureVerdict}'`);
    }
    unverifiedItems.push(...receipt.unverifiedItems);
  }

  const latestExportJob = ledger
    .list({ status: "completed" })
    .find((j) => j.kind === "export_release" || j.kind === "export_debug");
  if (
    latestExportJob?.targetPath &&
    fs.statSync(latestExportJob.targetPath, { throwIfNoEntry: false })?.isFile()
  ) {
    collectIfFile(artifacts, `export:${latestExportJob.jobId}`, latestExportJob.targetPath);
  } else {
    unverifiedItems.push("No verified export package artifact found");
  }

  const visualReviews = (input.visualReviews ?? []).map((entry) =>
    GameReportReviewEntrySchema.parse(entry),
  );

  const recordedState: GameReportPackage["recordedState"] =
    receipt?.verdict === "rejected"
      ? "failed"
      : receipt?.verdict === "approved" &&
          receipt.contentHash.toLowerCase() === initialHash.toLowerCase() &&
          receipt.captureVerdict === "passed"
        ? "passed"
        : "unverified";

  const latestReview = visualReviews.at(-1);
  const scores = latestReview?.gameScorecard;
  let gameScorecard: GameReportPackage["gameScorecard"];
  if (scores) {
    const values = Object.values(scores);
    const minAxisScore = Math.min(...values);
    gameScorecard = {
      ...scores,
      minAxisScore,
      meanScore: values.reduce((sum, value) => sum + value, 0) / values.length,
      passedFloor: minAxisScore >= 6,
    };
  }

  const roleProvenanceEntries =
    input.roleProvenanceEntries ??
    (() => {
      const target = path.join(stateDir, "role-provenance.jsonl");
      if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return [];
      const parsed: RoleProvenanceEntry[] = [];
      for (const rawLine of fs.readFileSync(target, "utf8").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const entry = RoleProvenanceEntrySchema.safeParse(JSON.parse(line));
          if (entry.success) parsed.push(entry.data);
        } catch {
          // Ignore malformed trailing line.
        }
      }
      return parsed;
    })();
  const roleProvenance: RoleProvenanceSummary | undefined =
    roleProvenanceEntries.length > 0
      ? defaultBrainGatePort.summarizeRoleProvenance(roleProvenanceEntries)
      : undefined;

  let deliveryGateStatus: GameReportPackage["deliveryGateStatus"] = "pending_visual_review";
  if (recordedState === "failed") {
    deliveryGateStatus = "tech_qc_failed";
  } else if (latestReview && latestReview.verdict !== "needs_brain_visual_review") {
    if (
      latestReview.verdict === "revise" ||
      latestReview.blockingCount > 0 ||
      gameScorecard?.passedFloor === false
    ) {
      deliveryGateStatus = "visual_review_failed";
    } else if (recordedState === "passed") {
      deliveryGateStatus = "delivery_approved";
    }
  }
  if (deliveryGateStatus === "delivery_approved" && roleProvenance?.downgraded) {
    deliveryGateStatus = "approved_with_role_bypass_warning";
    warnings.push(roleProvenance.warningBanner ?? "Role bypass detected.");
    unverifiedItems.push(roleProvenance.warningBanner ?? "Role bypass detected.");
  }

  const reportId = platformShortId("grep");
  const reportDir = path.join(stateDir, "reports", reportId);
  const reportJsonPath = path.join(reportDir, "report.json");
  const reportMarkdownPath = path.join(reportDir, "report.md");

  const pkg = GameReportPackageSchema.parse({
    schemaVersion: 1,
    reportId,
    projectId: input.projectId,
    engineId: input.engineId ?? "godot4",
    ...(input.workspaceRevision ? { workspaceRevision: input.workspaceRevision } : {}),
    contentHash: initialHash,
    recordedState,
    effectiveState: recordedState,
    artifacts,
    visualReviews,
    ...(gameScorecard ? { gameScorecard } : {}),
    ...(roleProvenance ? { roleProvenance } : {}),
    deliveryGateStatus,
    unverifiedItems: [...new Set(unverifiedItems)],
    warnings,
    reportJsonPath,
    reportMarkdownPath,
    createdAt: new Date().toISOString(),
  });

  const liveHashBeforeCommit = computeGameWorkspaceContentHash(projectRoot);
  if (liveHashBeforeCommit !== initialHash) {
    throw new Error(
      "Game workspace mutated while building report; aborting report commit to preserve digest integrity.",
    );
  }

  const reportJsonText = `${JSON.stringify(pkg, null, 2)}\n`;
  atomicWritePlatformFile(stateDir, reportJsonPath, reportJsonText);
  atomicWritePlatformFile(stateDir, reportMarkdownPath, renderReportMarkdown(pkg));
  atomicWritePlatformFile(
    stateDir,
    path.join(stateDir, "reports", "latest.json"),
    `${JSON.stringify(
      {
        reportId,
        reportJsonSha256: sha256Buffer(reportJsonText),
        createdAt: pkg.createdAt,
      },
      null,
      2,
    )}\n`,
  );
  return pkg;
}

export function showGameReport(input: {
  projectId: string;
  projectRoot: string;
  stateDir?: string;
}): GameReportPackage {
  const projectRoot = path.resolve(input.projectRoot);
  const stateDir = path.resolve(input.stateDir ?? path.join(projectRoot, ".vc-game"));
  const latestPath = path.join(stateDir, "reports", "latest.json");
  if (!fs.existsSync(latestPath)) {
    throw new Error(`No game delivery report found at '${latestPath}'. Run build_report first.`);
  }
  const pointer = LatestPointerSchema.parse(JSON.parse(fs.readFileSync(latestPath, "utf8")));
  const reportJsonPath = path.join(stateDir, "reports", pointer.reportId, "report.json");
  if (!fs.existsSync(reportJsonPath)) {
    throw new Error(`Latest report file '${reportJsonPath}' is missing.`);
  }
  const rawJson = fs.readFileSync(reportJsonPath, "utf8");
  const liveReportSha = sha256Buffer(rawJson);
  const parsed = GameReportPackageSchema.parse(JSON.parse(rawJson));
  const warnings = [...parsed.warnings];
  let effectiveState = parsed.recordedState;

  if (liveReportSha.toLowerCase() !== pointer.reportJsonSha256.toLowerCase()) {
    warnings.push("Report JSON SHA-256 does not match reports/latest.json pointer (tampered).");
    effectiveState = "unverified";
  }

  for (const ref of parsed.artifacts) {
    const stat = fs.statSync(ref.path, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      warnings.push(`Referenced report artifact '${ref.key}' is missing: ${ref.path}`);
      effectiveState = "unverified";
      continue;
    }
    const digest = sha256FileStream(ref.path);
    if (digest.size !== ref.bytes || digest.sha256.toLowerCase() !== ref.sha256.toLowerCase()) {
      warnings.push(`Referenced report artifact '${ref.key}' changed since report creation.`);
      effectiveState = "unverified";
    }
  }

  const liveHash = computeGameWorkspaceContentHash(projectRoot);
  if (liveHash.toLowerCase() !== parsed.contentHash.toLowerCase()) {
    warnings.push("Workspace contentHash changed since this report was generated.");
    if (effectiveState !== "unverified") {
      effectiveState = "stale";
    }
  }

  return {
    ...parsed,
    effectiveState,
    warnings: [...new Set(warnings)],
  };
}
