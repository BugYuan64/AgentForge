import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  classifyReviewOutcome,
  ReviewOutcomeClassSchema,
} from "../../../../platform/contracts/expertSlots.js";
import {
  PlatformGameScorecardSchema,
  type RoleProvenanceEntry,
  RoleProvenanceEntrySchema,
  type RoleProvenanceSummary,
  RoleProvenanceSummarySchema,
} from "../../../../platform/contracts/index.js";
import { platformShortId, sha256Buffer, sha256FileStream } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { defaultBrainGatePort } from "../../../../platform/roles/index.js";
import { computeGameWorkspaceContentHash, GameJobLedger } from "./gameJobLedger.js";
import { GAME_QC_LATEST_REL, showGameQc } from "./gameQc.js";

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
  contentHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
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
  roleCoverage: z
    .object({
      directorRuns: z.number().int().nonnegative(),
      workerRuns: z.number().int().nonnegative(),
      visualReviewerRuns: z.number().int().nonnegative(),
      usedExecutors: z.array(z.string()),
      usedModels: z.array(z.string()),
      hasAllThreeRoles: z.boolean(),
    })
    .optional(),
  deliveryGateStatus: z
    .enum([
      "stale",
      "tech_qc_failed",
      "pending_visual_review",
      "visual_review_failed",
      "delivery_approved",
      "approved_with_role_bypass_warning",
    ])
    .optional(),
  reviewOutcomeClass: ReviewOutcomeClassSchema.optional(),
  currentVisualReviewId: z.string().optional(),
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
  orphanFiles: z.array(z.string()).default([]),
  unverifiedItems: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  reportJsonPath: z.string().optional(),
  reportMarkdownPath: z.string().optional(),
  createdAt: z.string(),
});
export type GameReportPackage = z.infer<typeof GameReportPackageSchema>;

const ReportIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]+$/, "Invalid game report ID")
  .refine((id) => id !== "." && id !== "..", "Invalid game report ID");

const LatestPointerSchema = z.object({
  reportId: ReportIdSchema,
  reportJsonSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  createdAt: z.string(),
});

function collectIfFile(refs: GameReportArtifactRef[], key: string, filePath: string): boolean {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  const digest = sha256FileStream(filePath);
  refs.push({
    key,
    path: filePath,
    sha256: digest.sha256,
    bytes: digest.size,
  });
  return true;
}

const ORPHAN_SCAN_DIRS = new Set(["scenes", "scripts", "assets"]);
const ORPHAN_EXCLUDED_DIRS = new Set([
  ".godot",
  ".vc-game",
  ".git",
  "node_modules",
  "exports",
  "dist",
  "reports",
]);
const ORPHAN_FILE_EXTENSION = /\.(?:gd|tscn|tres|gdshader|glb|gltf|png|jpe?g|webp|wav|ogg|mp3)$/i;
const REFERENCE_FILE_EXTENSION = /\.(?:tscn|tres|gd)$/i;
const WorkspaceReferencesSchema = z.object({
  mainScene: z.string().optional(),
  autoloads: z.record(z.string(), z.string()).optional(),
  scenes: z.array(z.string()).optional(),
  assets: z.array(z.object({ relativePath: z.string() })).optional(),
});

function collectOrphanFiles(projectRoot: string, workspacePath?: string): string[] {
  if (!fs.lstatSync(projectRoot, { throwIfNoEntry: false })?.isDirectory()) return [];

  const referenced = new Set<string>();
  const addReference = (value: string) => {
    const relativePath = value.replace(/^\*?(?:res:\/\/)?/, "").replaceAll("\\", "/");
    referenced.add(path.posix.normalize(relativePath));
  };
  if (workspacePath) {
    try {
      const workspace = WorkspaceReferencesSchema.parse(
        JSON.parse(fs.readFileSync(workspacePath, "utf8")),
      );
      if (workspace.mainScene) addReference(workspace.mainScene);
      for (const resource of Object.values(workspace.autoloads ?? {})) addReference(resource);
      for (const scene of workspace.scenes ?? []) addReference(scene);
      for (const asset of workspace.assets ?? []) addReference(asset.relativePath);
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      // Keep scanning resource references when the workspace manifest is malformed.
    }
  }

  const candidates: string[] = [];
  const scan = (relativeDir: string, collectCandidates: boolean) => {
    const dir = path.join(projectRoot, relativeDir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relativePath = path.posix.join(relativeDir, entry.name);
      if (entry.isDirectory() && !ORPHAN_EXCLUDED_DIRS.has(entry.name)) {
        scan(relativePath, collectCandidates || ORPHAN_SCAN_DIRS.has(relativePath));
      }
      if (!entry.isFile()) continue;
      if (collectCandidates && ORPHAN_FILE_EXTENSION.test(entry.name))
        candidates.push(relativePath);
      if (relativePath === "project.godot" || REFERENCE_FILE_EXTENSION.test(entry.name)) {
        const source = fs.readFileSync(path.join(projectRoot, relativePath), "utf8");
        // Quoted resource paths can contain spaces. Also accept bare res:// references.
        for (const match of source.matchAll(
          /(["'])\*?res:\/\/([^\r\n]*?)\1|res:\/\/([^\s"');,]+)/g,
        )) {
          const resource = match[2] ?? match[3];
          if (resource) addReference(resource);
        }
      }
    }
  };
  scan("", false);
  return candidates
    .filter((file) => !referenced.has(file))
    .sort()
    .slice(0, 50);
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
  if (pkg.roleCoverage) {
    const coverage = pkg.roleCoverage;
    const formatList = (values: string[]) =>
      values.map((value) => value.replace(/[\\|]/g, "\\$&").replace(/[\r\n]+/g, " ")).join(", ") ||
      "—";
    lines.push(
      "",
      "## Role & Executor Coverage",
      "",
      "| Coverage | Recorded value |",
      "| --- | --- |",
      `| Director runs | ${coverage.directorRuns} |`,
      `| Worker runs | ${coverage.workerRuns} |`,
      `| Visual reviewer runs | ${coverage.visualReviewerRuns} |`,
      `| All three roles | ${coverage.hasAllThreeRoles ? "Yes" : "No"} |`,
      `| Executors | ${formatList(coverage.usedExecutors)} |`,
      `| Models | ${formatList(coverage.usedModels)} |`,
    );
  }
  if (pkg.roleProvenance?.entries.length) {
    lines.push(
      "",
      "## Role Provenance",
      "",
      "| Role | Instance | Action | Outcome | Executor | Model | Run ID |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const entry of pkg.roleProvenance.entries) {
      const cells = [
        entry.role,
        entry.roleInstance,
        entry.action,
        entry.outcome ?? entry.authoredBy,
        entry.executorId,
        entry.model,
        entry.runId ?? entry.failedRunId,
      ].map((value) => (value ?? "—").replace(/[\\|]/g, "\\$&").replace(/[\r\n]+/g, " "));
      lines.push(`| ${cells.join(" | ")} |`);
    }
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
      if (card[axis] !== undefined) lines.push(`| ${axis} | ${card[axis]} |`);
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

  const workspacePath = path.join(projectRoot, "workspace.json");
  const hasWorkspace = collectIfFile(artifacts, "workspace.json", workspacePath);
  collectIfFile(artifacts, "project.godot", path.join(projectRoot, "project.godot"));
  collectIfFile(artifacts, "index.html", path.join(projectRoot, "index.html"));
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
  const hasJobLedger = collectIfFile(artifacts, "jobs.json", ledger.ledgerPath);
  const qcPath = path.join(stateDir, GAME_QC_LATEST_REL);
  collectIfFile(artifacts, GAME_QC_LATEST_REL, qcPath);
  const qcResult = (() => {
    try {
      return fs.statSync(qcPath, { throwIfNoEntry: false })?.isFile()
        ? showGameQc(projectRoot, stateDir)
        : undefined;
    } catch {
      return undefined;
    }
  })();
  if (qcResult === undefined) {
    unverifiedItems.push("Game QC has not been run for the current workspace revision.");
  }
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
    const capturePath = receipt.contactSheetPath ?? receipt.capturePaths[0];
    if (capturePath) {
      const captureDir = path.dirname(capturePath);
      if (fs.lstatSync(captureDir, { throwIfNoEntry: false })?.isDirectory()) {
        for (const name of [
          "capture-manifest.json",
          "contact-sheet.png",
          "motion-strip.png",
          "playtest-telemetry.json",
          "game-review-sheet.png",
        ]) {
          collectIfFile(artifacts, name, path.join(captureDir, name));
        }
      }
    }
  }

  const latestExportJob = (hasJobLedger ? ledger.list({ status: "completed" }) : []).find(
    (j) => j.kind === "export_release" || j.kind === "export_debug",
  );
  if (
    !latestExportJob?.targetPath ||
    !collectIfFile(artifacts, `export:${latestExportJob.jobId}`, latestExportJob.targetPath)
  ) {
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

  const latestCurrentReview = visualReviews.findLast(
    (entry) => !entry.contentHash || entry.contentHash.toLowerCase() === initialHash.toLowerCase(),
  );
  if (visualReviews.length > 0 && !latestCurrentReview) {
    warnings.push(
      "All recorded visual reviews belong to a previous workspace contentHash and were ignored for delivery gating.",
    );
  }
  const orphanFiles = collectOrphanFiles(projectRoot, hasWorkspace ? workspacePath : undefined);
  if (orphanFiles.length > 0) {
    warnings.push("Unreferenced workspace files were found. See orphanFiles for up to 50 paths.");
  }
  const scores = latestCurrentReview?.gameScorecard;
  let gameScorecard: GameReportPackage["gameScorecard"];
  if (scores) {
    const values = Object.values(scores).filter(
      (score): score is number => typeof score === "number",
    );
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
      if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) return [];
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
  const roleRuns = roleProvenanceEntries.filter(
    (entry) => entry.authoredBy === "platform_role" || entry.failedRunId,
  );
  const directorRuns = roleRuns.filter((entry) => entry.role === "director").length;
  const workerRuns = roleRuns.filter((entry) => entry.role === "worker").length;
  const visualReviewerRuns = roleRuns.filter((entry) => entry.role === "visual_reviewer").length;
  const roleCoverage = {
    directorRuns,
    workerRuns,
    visualReviewerRuns,
    usedExecutors: [
      ...new Set(roleRuns.flatMap((entry) => (entry.executorId ? [entry.executorId] : []))),
    ].sort(),
    usedModels: [
      ...new Set(roleRuns.flatMap((entry) => (entry.model ? [entry.model] : []))),
    ].sort(),
    hasAllThreeRoles: directorRuns > 0 && workerRuns > 0 && visualReviewerRuns > 0,
  };

  let deliveryGateStatus: GameReportPackage["deliveryGateStatus"] = "pending_visual_review";
  if (qcResult?.effectiveState === "stale") {
    deliveryGateStatus = "stale";
    warnings.push("The latest game QC belongs to a previous workspace state. Rerun game_qc.");
  } else if (qcResult?.effectiveState === "failed") {
    deliveryGateStatus = "tech_qc_failed";
    warnings.push("The latest game QC failed. Resolve the blocking checks and rerun game_qc.");
  } else if (recordedState === "failed") {
    deliveryGateStatus = "tech_qc_failed";
  } else if (latestCurrentReview && latestCurrentReview.verdict !== "needs_brain_visual_review") {
    if (
      latestCurrentReview.verdict === "revise" ||
      latestCurrentReview.blockingCount > 0 ||
      gameScorecard?.passedFloor === false
    ) {
      deliveryGateStatus = "visual_review_failed";
    } else if (
      recordedState === "passed" &&
      latestCurrentReview.verdict === "approve" &&
      gameScorecard?.passedFloor === true
    ) {
      deliveryGateStatus = "delivery_approved";
    }
  }
  if (deliveryGateStatus === "delivery_approved" && roleProvenance?.downgraded) {
    deliveryGateStatus = "approved_with_role_bypass_warning";
    warnings.push(roleProvenance.warningBanner ?? "Role bypass detected.");
    unverifiedItems.push(roleProvenance.warningBanner ?? "Role bypass detected.");
  }
  const reviewOutcomeClass = classifyReviewOutcome({
    deliveryGateStatus,
    // The aggregate review entries do not carry issue categories for blocking findings.
    issues: latestCurrentReview?.blockingCount === 0 ? [] : undefined,
  });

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
    orphanFiles,
    ...(latestCurrentReview ? { currentVisualReviewId: latestCurrentReview.reviewId } : {}),
    ...(gameScorecard ? { gameScorecard } : {}),
    ...(roleProvenance ? { roleProvenance } : {}),
    roleCoverage,
    deliveryGateStatus,
    ...(reviewOutcomeClass ? { reviewOutcomeClass } : {}),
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
  reportId?: string;
}): GameReportPackage {
  const projectRoot = path.resolve(input.projectRoot);
  const stateDir = path.resolve(input.stateDir ?? path.join(projectRoot, ".vc-game"));
  let reportId: string;
  let pointer: z.infer<typeof LatestPointerSchema> | undefined;
  if (input.reportId !== undefined) {
    reportId = ReportIdSchema.parse(input.reportId);
  } else {
    const latestPath = resolveContainedPlatformPath(stateDir, "reports/latest.json");
    if (!fs.lstatSync(latestPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`No game delivery report found at '${latestPath}'. Run build_report first.`);
    }
    pointer = LatestPointerSchema.parse(JSON.parse(fs.readFileSync(latestPath, "utf8")));
    reportId = pointer.reportId;
  }
  const reportJsonPath = resolveContainedPlatformPath(stateDir, `reports/${reportId}/report.json`);
  if (!fs.lstatSync(reportJsonPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Game report file '${reportJsonPath}' is missing.`);
  }
  const rawJson = fs.readFileSync(reportJsonPath, "utf8");
  const parsed = GameReportPackageSchema.parse(JSON.parse(rawJson));
  const warnings = [...parsed.warnings];
  let effectiveState = parsed.recordedState;

  if (pointer && sha256Buffer(rawJson).toLowerCase() !== pointer.reportJsonSha256.toLowerCase()) {
    warnings.push("Report JSON SHA-256 does not match reports/latest.json pointer (tampered).");
    effectiveState = "unverified";
  }

  for (const ref of parsed.artifacts) {
    const stat = fs.lstatSync(ref.path, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      warnings.push(`Referenced report artifact '${ref.key}' is a symlink: ${ref.path}`);
      effectiveState = "unverified";
      continue;
    }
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

  try {
    const liveHash = computeGameWorkspaceContentHash(projectRoot);
    if (liveHash.toLowerCase() !== parsed.contentHash.toLowerCase()) {
      warnings.push("Workspace contentHash changed since this report was generated.");
      if (effectiveState !== "unverified") {
        effectiveState = "stale";
      }
    }
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.startsWith("Symlink rejected while hashing game workspace:")
    ) {
      throw error;
    }
    warnings.push(error.message);
    effectiveState = "unverified";
  }

  let deliveryGateStatus = parsed.deliveryGateStatus;
  if (effectiveState === "stale") {
    deliveryGateStatus = "stale";
  } else if (
    effectiveState === "unverified" &&
    (deliveryGateStatus === "delivery_approved" ||
      deliveryGateStatus === "approved_with_role_bypass_warning")
  ) {
    deliveryGateStatus = "pending_visual_review";
  }

  return {
    ...parsed,
    effectiveState,
    deliveryGateStatus,
    warnings: [...new Set(warnings)],
  };
}
