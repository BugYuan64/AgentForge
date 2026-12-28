import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyReviewOutcome } from "../../../../platform/contracts/index.js";
import { defaultBrainGatePort } from "../../../../platform/roles/index.js";
import {
  computeShotTimeline,
  type ProjectState,
  type QcReport,
  type ReportArtifactRef,
  type ReviewReportPackage,
  ReviewReportPackageSchema,
  type TripleReviewSheets,
  totalStoryboardFrames,
} from "../shared/contracts/index.js";
import { sha256File, sha256String, shortId } from "../shared/hash.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import { resolveContainedPath } from "../shared/paths.js";
import { QcVerifier } from "./qc.js";

const maxEvidenceBytes = 16 * 1024 * 1024;
const reviewSheetSpecs = [
  {
    key: "openingStripRelativePath",
    name: "opening-strip-0-3s.png",
    label: "Opening strip (0–3s)",
  },
  { key: "continuitySheetRelativePath", name: "continuity-sheet.png", label: "Continuity sheet" },
  { key: "dropClimaxStripRelativePath", name: "drop-climax-strip.png", label: "Drop climax strip" },
] as const satisfies ReadonlyArray<{ key: keyof TripleReviewSheets; name: string; label: string }>;

function hashArtifact(filename: string): { sha256: string; bytes: number } {
  if (fs.statSync(filename).size <= maxEvidenceBytes) return sha256File(filename);
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(filename, "r");
  let bytes = 0;
  try {
    let length = fs.readSync(fd, chunk);
    while (length > 0) {
      hash.update(chunk.subarray(0, length));
      bytes += length;
      length = fs.readSync(fd, chunk);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hash.digest("hex"), bytes };
}

function projectRelativePath(projectDir: string, filename: string): string {
  return path.relative(projectDir, filename).replaceAll("\\", "/");
}

function fileExists(filename: string): boolean {
  return fs.statSync(filename, { throwIfNoEntry: false })?.isFile() ?? false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function markdownText(value: string | number): string {
  return String(value)
    .replace(/[\\`*_{}[\]<>|]/g, "\\$&")
    .replace(/\r?\n|\r/g, " ");
}

function markdownLink(reportDir: string, projectDir: string, relativePath: string): string {
  const filename = path.isAbsolute(relativePath)
    ? relativePath
    : path.join(projectDir, relativePath);
  return projectRelativePath(reportDir, filename).split("/").map(encodeURIComponent).join("/");
}

function reportMetadata(
  project: ProjectState,
  reportId: string,
  contentHash: string,
  createdAt: string,
) {
  const { storyboard } = project;
  const totalFrames = totalStoryboardFrames(storyboard);
  const reportDirRelativePath = `reports/${reportId}`;
  return {
    reportId,
    projectId: project.id,
    projectName: project.name,
    projectRevision: project.revision,
    contentHash,
    createdAt,
    reportDirRelativePath,
    reportMarkdownRelativePath: `${reportDirRelativePath}/report.md`,
    storyboardSummary: {
      title: storyboard.title,
      category: storyboard.category,
      theme: storyboard.theme,
      resolution: `${storyboard.width} × ${storyboard.height}`,
      fps: storyboard.fps,
      totalFrames,
      durationSec: totalFrames / storyboard.fps,
      shotCount: storyboard.shots.length,
    },
  };
}

function renderMarkdown(
  report: ReviewReportPackage,
  project: ProjectState,
  reportDir: string,
  projectDir: string,
  qc: QcReport | undefined,
): string {
  const { storyboardSummary: sb, roleProvenance } = report;
  const lines = [
    `# Review report · ${markdownText(report.projectName)}`,
    "",
    `- Project ID \`${report.projectId}\`, revision ${report.projectRevision}`,
    `- Generated ${report.createdAt}`,
    `- Recorded state **${report.recordedState}**`,
    `- Content SHA256 \`${report.contentHash}\``,
    `- Delivery gate: **${report.deliveryGateStatus ?? "pending_visual_review"}**`,
    ...(report.reviewOutcomeClass
      ? [`- Visual review outcome **${report.reviewOutcomeClass}**`]
      : []),
    ...(report.staleOrTamperReason ? [`- ${markdownText(report.staleOrTamperReason)}`] : []),
    "",
    ...(report.deliveryGateStatus === "pending_visual_review"
      ? [
          "> [!WARNING] **PENDING VISUAL REVIEW** — Machine QC passing alone does not constitute final delivery approval. Inspect review sheets and submit a visual review bound to this contentHash.",
          "",
        ]
      : []),
    ...(roleProvenance?.downgraded
      ? [
          "> [!CAUTION]",
          `> **ROLE BYPASS DETECTED — DELIVERY REPORT DOWNGRADED** — ${markdownText(roleProvenance.warningBanner ?? "")}`,
          "",
        ]
      : []),
    "## Storyboard",
    "",
    `${markdownText(sb.title)} · ${markdownText(sb.category)} · ${markdownText(sb.theme)}`,
    "",
    `${sb.resolution} at ${sb.fps} fps · ${sb.totalFrames} frames · ${sb.durationSec.toFixed(2)}s`,
    "",
    "| Shot | Title | Component or source | Start (s) | Duration (s) | Transition | Audio asset |",
    "| --- | --- | --- | ---: | ---: | --- | --- |",
  ];
  for (const { shot, startFrame } of computeShotTimeline(project.storyboard)) {
    const component = shot.kind === "template" ? shot.componentId : shot.customFile;
    const shotEndFrame = startFrame + shot.durationInFrames;
    const audioLabels: string[] = [];
    if (shot.audioAssetId) audioLabels.push(shot.audioAssetId);
    if (project.storyboard.backgroundAudioAssetId) {
      audioLabels.push(`bgm:${project.storyboard.backgroundAudioAssetId}`);
    }
    for (const track of project.storyboard.musicTracks ?? []) {
      const trackEnd = track.endFrame ?? Number.POSITIVE_INFINITY;
      if (track.startFrame < shotEndFrame && trackEnd > startFrame) {
        audioLabels.push(`music:${track.assetId}`);
      }
    }
    const audioDisplay = audioLabels.length > 0 ? audioLabels.join(", ") : "—";
    lines.push(
      `| ${markdownText(shot.id)} | ${markdownText(shot.title)} | ${markdownText(component)} | ${(startFrame / sb.fps).toFixed(2)} | ${(shot.durationInFrames / sb.fps).toFixed(2)} | ${markdownText(shot.transition)} | ${markdownText(audioDisplay)} |`,
    );
  }
  if (project.storyboard.backgroundAudioAssetId) {
    lines.push(
      "",
      `Background audio asset ${markdownText(project.storyboard.backgroundAudioAssetId)}`,
    );
  }
  const shotsDir = path.join(projectDir, "shots");
  if (fs.statSync(shotsDir, { throwIfNoEntry: false })?.isDirectory()) {
    const referencedCustom = new Set(
      project.storyboard.shots
        .filter((shot): shot is Extract<typeof shot, { kind: "custom" }> => shot.kind === "custom")
        .map((shot) => shot.customFile.replaceAll("\\", "/").toLowerCase()),
    );
    const orphanShots = fs
      .readdirSync(shotsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".tsx"))
      .map((entry) => `shots/${entry.name}`)
      .filter((rel) => !referencedCustom.has(rel.toLowerCase()))
      .sort();
    if (orphanShots.length > 0) {
      lines.push(
        "",
        "## Orphan shot files",
        "",
        "Unreferenced `.tsx` files found under `shots/` (kept on disk; pass `orphanCustomShots=true` in cleanup or `pruneOrphanShots=true` in `storyboard_manage(replace)` to remove):",
        "",
        ...orphanShots.map((rel) => `- \`${markdownText(rel)}\``),
      );
    }
  }
  lines.push("", "## Machine QC", "");
  if (qc) {
    lines.push(
      `QC ${markdownText(qc.qcId)} recorded **${qc.state}** for revision ${qc.projectRevision}.`,
      "",
      "| Check | Severity | Result | Expected | Actual | Details |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const check of qc.checks) {
      lines.push(
        `| ${markdownText(check.name)} | ${check.severity} | ${check.passed ? "Pass" : "Fail"} | ${markdownText(check.expected)} | ${markdownText(check.actual)} | ${markdownText(check.message)} |`,
      );
    }
    const sheet = report.qcSummary?.contactSheetRelativePath;
    if (sheet)
      lines.push("", `![Keyframe contact sheet](${markdownLink(reportDir, projectDir, sheet)})`);
    for (const { key, label } of reviewSheetSpecs) {
      const relativePath = report.reviewSheets?.[key];
      if (relativePath) {
        lines.push("", `![${label}](${markdownLink(reportDir, projectDir, relativePath)})`);
      }
    }
  } else {
    lines.push("QC evidence is unavailable.");
  }
  lines.push("", "## Visual reviews", "");
  const scores = report.aestheticScorecard;
  if (scores) {
    const hasNarrativeArc = typeof scores.narrativeArc === "number";
    lines.push(
      `| Opening hook | Composition depth | Identity cohesion | Motion beat energy | Typography integration | Lighting finish |${hasNarrativeArc ? " Narrative arc |" : ""} Minimum | Mean | Passed floor (≥6) |`,
      `| ---: | ---: | ---: | ---: | ---: | ---: |${hasNarrativeArc ? " ---: |" : ""} ---: | ---: | --- |`,
      `| ${scores.openingHook}/10 | ${scores.compositionDepth}/10 | ${scores.identityCohesion}/10 | ${scores.motionBeatEnergy}/10 | ${scores.typographyIntegration}/10 | ${scores.lightingFinish}/10 |${hasNarrativeArc ? ` ${scores.narrativeArc}/10 |` : ""} ${scores.minAxisScore}/10 | ${scores.meanScore.toFixed(2)}/10 | ${scores.passedFloor ? "Yes" : "No"} |`,
      "",
    );
  }
  if (report.visualReviews.length === 0) lines.push("No visual reviews have been recorded.");
  for (const review of report.visualReviews) {
    lines.push(
      `- Round ${review.round} by ${markdownText(review.reviewer)} · **${review.verdict}** · ${review.blockingCount} blocking issues · ${review.createdAt}`,
      `  ${markdownText(review.summary)}`,
    );
  }
  if (report.diffusionSummary) {
    const d = report.diffusionSummary;
    lines.push(
      "",
      "## Diffusion provenance",
      "",
      `- Total jobs: ${d.totalJobs} · drafts: ${d.draftCount} (${d.approvedDrafts} approved) · finals: ${d.finalCount} · failed/cancelled: ${d.failedOrCancelled}`,
    );
  }
  if (roleProvenance && roleProvenance.entries.length > 0) {
    lines.push(
      "",
      "## Role provenance",
      "",
      `- Total events: ${roleProvenance.totalEntries} · platform role: ${roleProvenance.platformRoleCount} · justified fallback: ${roleProvenance.justifiedFallbackCount} · unjustified bypass: ${roleProvenance.unjustifiedBypassCount}`,
      "",
      "| Role | Instance | Action | Authored by | Executor / Model | Run / Failed Run | Bypass status |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const entry of roleProvenance.entries) {
      const executorAndModel = [entry.executorId, entry.model].filter(Boolean).join(" / ");
      const runIds = [entry.runId, entry.failedRunId].filter(Boolean).join(" / ");
      const cells = [
        entry.role,
        entry.roleInstance ?? "—",
        entry.action,
        entry.authoredBy,
        executorAndModel || "—",
        runIds || "—",
        entry.bypassSeverity,
      ];
      lines.push(`| ${cells.map(markdownText).join(" | ")} |`);
    }
  }
  lines.push(
    "",
    "## Change inventory",
    "",
    "| Path | Kind | Bytes | SHA256 |",
    "| --- | --- | ---: | --- |",
  );
  for (const change of report.changes) {
    lines.push(
      `| ${markdownText(change.path)} | ${markdownText(change.kind)} | ${change.bytes} | \`${change.sha256}\` |`,
    );
  }
  lines.push(
    "",
    "## Evidence artifacts",
    "",
    "| Artifact | Bytes | SHA256 |",
    "| --- | ---: | --- |",
  );
  for (const artifact of report.artifacts) {
    lines.push(
      `| [${markdownText(artifact.name)}](${markdownLink(reportDir, projectDir, artifact.relativePath)}) | ${artifact.bytes} | \`${artifact.sha256}\` |`,
    );
  }
  lines.push(
    "",
    "## Unverified items",
    "",
    ...report.unverifiedItems.map((item) => `- ${markdownText(item)}`),
    "",
  );
  return lines.join("\n");
}

export class ReportBuilder {
  constructor(private readonly workspace: IVideoWorkspace) {}

  buildReport(projectId: string): ReviewReportPackage {
    const project = this.workspace.loadProject(projectId);
    const roleProvenanceEntries =
      this.workspace.listRoleProvenance?.(projectId) ?? project.roleProvenance ?? [];
    const roleProvenance =
      roleProvenanceEntries.length > 0
        ? defaultBrainGatePort.summarizeRoleProvenance(roleProvenanceEntries)
        : undefined;
    const { projectDir, storyboardFile } = this.workspace.getProjectPaths(projectId);
    const contentHash = this.workspace.computeLiveContentHash(projectId);
    const reportId = shortId("report");
    const createdAt = new Date().toISOString();
    const metadata = reportMetadata(project, reportId, contentHash, createdAt);
    const reportDir = resolveContainedPath(projectDir, metadata.reportDirRelativePath);
    fs.mkdirSync(reportDir, { recursive: true });

    const artifacts: ReportArtifactRef[] = [];
    const changes: ReviewReportPackage["changes"] = [];
    const unverifiedItems = new Set<string>([
      "Subjective visual aesthetics and typography harmony require human or VLM review",
      "Copy factual accuracy and brand tone require human review",
      "Human acceptance requires a separate decision",
    ]);
    const addArtifact = (name: string, filename: string): ReportArtifactRef => {
      const ref = {
        name,
        relativePath: projectRelativePath(projectDir, filename),
        ...hashArtifact(filename),
      };
      artifacts.push(ref);
      return ref;
    };
    const writeSnapshot = (name: string, value: unknown): ReportArtifactRef | undefined => {
      const text = `${JSON.stringify(value, null, 2)}\n`;
      if (Buffer.byteLength(text) > maxEvidenceBytes) {
        unverifiedItems.add(`${name} exceeds the 16 MiB evidence copy limit`);
        return undefined;
      }
      const filename = resolveContainedPath(reportDir, name);
      fs.writeFileSync(filename, text);
      return addArtifact(name, filename);
    };
    const collectEvidence = (name: string, source: string): ReportArtifactRef | undefined => {
      if (!fileExists(source)) {
        unverifiedItems.add(`${name} evidence is unavailable`);
        return undefined;
      }
      if (fs.statSync(source).size > maxEvidenceBytes) return addArtifact(name, source);
      const destination = resolveContainedPath(reportDir, name);
      fs.copyFileSync(source, destination);
      return addArtifact(name, destination);
    };
    const inventory = (
      relativePath: string,
      kind: ReviewReportPackage["changes"][number]["kind"],
      required = true,
    ) => {
      const filename = resolveContainedPath(projectDir, relativePath);
      if (fileExists(filename))
        changes.push({ path: relativePath, kind, ...hashArtifact(filename) });
      else if (required) unverifiedItems.add(`Missing ${kind} inventory file ${relativePath}`);
    };

    inventory(projectRelativePath(projectDir, storyboardFile), "storyboard");
    if (fileExists(storyboardFile)) collectEvidence("storyboard.json", storyboardFile);
    else writeSnapshot("storyboard.json", project.storyboard);
    const referencedCustomShotIds = new Set(
      project.storyboard.shots.filter((shot) => shot.kind === "custom").map((shot) => shot.id),
    );
    for (const [shotId, shot] of Object.entries(project.customShots)) {
      inventory(shot.relativePath, "custom_shot", referencedCustomShotIds.has(shotId));
    }
    for (const asset of project.assets) inventory(asset.relativePath, "asset");
    if (project.latestFinalRender) {
      const relative = project.latestFinalRender.relativePath;
      inventory(relative, "render");
      collectEvidence("final.mp4", resolveContainedPath(projectDir, relative));
    }

    const reviews = this.workspace.listVisualReviews(projectId);
    const currentReviews = reviews
      .filter((review) => review.contentHash === contentHash)
      .sort(
        (a, b) =>
          b.round - a.round ||
          b.createdAt.localeCompare(a.createdAt) ||
          a.reviewId.localeCompare(b.reviewId),
      );
    const latestReview = currentReviews[0];
    const scores = latestReview?.aestheticScorecard;
    let aestheticScorecard: ReviewReportPackage["aestheticScorecard"];
    if (scores) {
      const axes = [
        scores.openingHook,
        scores.compositionDepth,
        scores.identityCohesion,
        scores.motionBeatEnergy,
        scores.typographyIntegration,
        scores.lightingFinish,
        ...(typeof scores.narrativeArc === "number" ? [scores.narrativeArc] : []),
      ];
      const minAxisScore = Math.min(...axes);
      const meanScore =
        Math.round((axes.reduce((sum, score) => sum + score, 0) / axes.length) * 100) / 100;
      aestheticScorecard = { ...scores, minAxisScore, meanScore, passedFloor: minAxisScore >= 6 };
    }
    writeSnapshot("reviews.json", reviews);
    const visualReviews = reviews.map((review) => ({
      reviewId: review.reviewId,
      round: review.round,
      reviewer: review.reviewerExecutor,
      verdict: review.verdict,
      summary: review.summary,
      blockingCount: review.issues.filter((issue) => issue.severity === "blocking").length,
      createdAt: review.createdAt,
    }));
    if (reviews.length === 0) unverifiedItems.add("No visual review is recorded");
    else if (!latestReview) {
      unverifiedItems.add("Recorded visual reviews apply to earlier project content");
    }

    const compiledSpecFile = resolveContainedPath(projectDir, "prompts/compiled-spec.json");
    if (fileExists(compiledSpecFile)) {
      collectEvidence("compiled-spec.json", compiledSpecFile);
    }
    const previewReceiptFile = resolveContainedPath(
      projectDir,
      "renders/stills/latest-verified-preview.json",
    );
    if (fileExists(previewReceiptFile)) {
      collectEvidence("latest-verified-preview.json", previewReceiptFile);
    }
    let diffusionSummary: ReviewReportPackage["diffusionSummary"];
    const diffusionJobsFile = resolveContainedPath(projectDir, "diffusion/jobs.json");
    if (fileExists(diffusionJobsFile)) {
      collectEvidence("diffusion-jobs.json", diffusionJobsFile);
      try {
        const parsedLedger = JSON.parse(fs.readFileSync(diffusionJobsFile, "utf8")) as {
          jobs?: Array<{ stage?: string; status?: string; draftVerdict?: string }>;
        };
        const jobs = Array.isArray(parsedLedger.jobs) ? parsedLedger.jobs : [];
        diffusionSummary = {
          totalJobs: jobs.length,
          draftCount: jobs.filter((j) => j.stage === "draft").length,
          finalCount: jobs.filter((j) => j.stage === "final").length,
          approvedDrafts: jobs.filter((j) => j.stage === "draft" && j.draftVerdict === "approved")
            .length,
          failedOrCancelled: jobs.filter((j) => j.status === "failed" || j.status === "cancelled")
            .length,
        };
      } catch (error) {
        unverifiedItems.add(`Diffusion job ledger summary unavailable (${errorMessage(error)})`);
      }
    }

    let qc: QcReport | undefined;
    let qcSummary: ReviewReportPackage["qcSummary"];
    let reviewSheets: TripleReviewSheets | undefined;
    let recordedState: ReviewReportPackage["recordedState"] = "unverified";
    let staleOrTamperReason: string | undefined;
    const qcLatest = resolveContainedPath(projectDir, "qc/latest.json");
    if (fileExists(qcLatest)) {
      try {
        const shown = new QcVerifier(this.workspace).showQc(projectId);
        qc = shown.report;
        recordedState = shown.effectiveState === "error" ? "failed" : shown.effectiveState;
        staleOrTamperReason = shown.staleReason;
      } catch (error) {
        staleOrTamperReason = `QC record could not be read (${errorMessage(error)})`;
      }
    }
    if (qc) {
      collectEvidence("qc.json", qcLatest);
      let sheet: ReportArtifactRef | undefined;
      try {
        sheet = collectEvidence(
          "contact-sheet.png",
          resolveContainedPath(projectDir, qc.contactSheetRelativePath),
        );
      } catch (error) {
        unverifiedItems.add(`Contact sheet could not be collected (${errorMessage(error)})`);
      }
      for (const item of qc.unverifiedItems) unverifiedItems.add(item);
      if (qc.tripleReviewSheets) {
        reviewSheets = {};
        for (const { key, name } of reviewSheetSpecs) {
          const source = qc.tripleReviewSheets[key];
          if (!source) continue;
          try {
            const artifact = collectEvidence(name, resolveContainedPath(projectDir, source));
            if (artifact) reviewSheets[key] = artifact.relativePath;
          } catch (error) {
            unverifiedItems.add(`${name} could not be collected (${errorMessage(error)})`);
          }
        }
      }
      qcSummary = {
        qcId: qc.qcId,
        state: qc.state,
        checksPassed: qc.checks.filter((check) => check.passed).length,
        checksTotal: qc.checks.length,
        blockingFailures: qc.checks
          .filter((check) => !check.passed && check.severity === "blocking")
          .map((check) => check.name),
        contactSheetRelativePath: sheet?.relativePath ?? "",
      };
    } else {
      unverifiedItems.add("Machine QC evidence is unavailable");
    }

    let deliveryGateStatus: NonNullable<ReviewReportPackage["deliveryGateStatus"]>;
    if (recordedState === "stale" || staleOrTamperReason) {
      deliveryGateStatus = "stale";
    } else if (recordedState !== "passed") {
      deliveryGateStatus = "tech_qc_failed";
    } else if (!latestReview || latestReview.verdict === "needs_brain_visual_review") {
      deliveryGateStatus = "pending_visual_review";
    } else if (
      latestReview.verdict === "revise" ||
      latestReview.issues.some((issue) => issue.severity === "blocking") ||
      (aestheticScorecard && !aestheticScorecard.passedFloor)
    ) {
      deliveryGateStatus = "visual_review_failed";
    } else {
      deliveryGateStatus = "delivery_approved";
    }
    if (deliveryGateStatus === "delivery_approved" && roleProvenance?.downgraded) {
      deliveryGateStatus = "approved_with_role_bypass_warning";
    }
    const reviewOutcomeClass = classifyReviewOutcome({
      deliveryGateStatus,
      issues: latestReview?.issues,
    });
    if (roleProvenance?.downgraded && roleProvenance.warningBanner) {
      unverifiedItems.add(roleProvenance.warningBanner);
    }

    const report: ReviewReportPackage = {
      ...metadata,
      recordedState,
      effectiveState: recordedState,
      deliveryGateStatus,
      ...(reviewOutcomeClass ? { reviewOutcomeClass } : {}),
      validForCurrentProject: recordedState !== "stale" && !staleOrTamperReason,
      staleOrTamperReason,
      changes,
      qcSummary,
      ...(reviewSheets ? { reviewSheets } : {}),
      ...(aestheticScorecard ? { aestheticScorecard } : {}),
      visualReviews,
      ...(diffusionSummary ? { diffusionSummary } : {}),
      ...(roleProvenance ? { roleProvenance } : {}),
      artifacts,
      unverifiedItems: [...unverifiedItems],
    };
    const markdown = resolveContainedPath(projectDir, metadata.reportMarkdownRelativePath);
    fs.writeFileSync(markdown, renderMarkdown(report, project, reportDir, projectDir, qc));
    addArtifact("report.md", markdown);
    const reportJson = resolveContainedPath(reportDir, "report.json");
    fs.writeFileSync(
      reportJson,
      `${JSON.stringify(ReviewReportPackageSchema.parse(report), null, 2)}\n`,
    );
    if (this.workspace.computeLiveContentHash(projectId) !== contentHash) {
      throw new Error(`Project ${projectId} changed while building its review report`);
    }
    const latest = resolveContainedPath(projectDir, "reports/latest.json");
    const temp = resolveContainedPath(projectDir, `reports/${reportId}.latest.tmp`);
    fs.writeFileSync(
      temp,
      `${JSON.stringify({ reportId, reportJsonSha256: sha256File(reportJson).sha256, createdAt }, null, 2)}\n`,
    );
    try {
      fs.renameSync(temp, latest);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    this.workspace.saveProject(
      { ...this.workspace.loadProject(projectId), latestReportId: reportId },
      false,
    );
    return report;
  }

  showReport(projectId: string): ReviewReportPackage {
    const project = this.workspace.loadProject(projectId);
    const { projectDir } = this.workspace.getProjectPaths(projectId);
    const latest = resolveContainedPath(projectDir, "reports/latest.json");
    let report: ReviewReportPackage | undefined;
    let reportId = project.latestReportId ?? "unavailable";
    let createdAt = project.updatedAt;
    try {
      const pointer = JSON.parse(fs.readFileSync(latest, "utf8")) as {
        reportId?: string;
        reportJsonSha256?: string;
        createdAt?: string;
      };
      if (
        typeof pointer.reportId !== "string" ||
        !/^[\w-]+$/.test(pointer.reportId) ||
        typeof pointer.reportJsonSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(pointer.reportJsonSha256) ||
        typeof pointer.createdAt !== "string"
      ) {
        throw new Error("Invalid reports/latest.json pointer");
      }
      reportId = pointer.reportId;
      createdAt = pointer.createdAt;
      const filename = resolveContainedPath(projectDir, `reports/${reportId}/report.json`);
      const json = fs.readFileSync(filename);
      if (sha256String(json) !== pointer.reportJsonSha256)
        throw new Error("report.json SHA256 mismatch");
      report = ReviewReportPackageSchema.parse(JSON.parse(json.toString("utf8")));
      if (report.reportId !== reportId || report.projectId !== projectId) {
        throw new Error("Report identity does not match its project and latest pointer");
      }
      for (const artifact of report.artifacts) {
        const filename = resolveContainedPath(projectDir, artifact.relativePath);
        if (!fileExists(filename))
          throw new Error(`Missing report artifact ${artifact.relativePath}`);
        const actual = hashArtifact(filename);
        if (actual.bytes !== artifact.bytes)
          throw new Error(`Byte size mismatch for ${artifact.relativePath}`);
        if (actual.sha256 !== artifact.sha256)
          throw new Error(`SHA256 mismatch for ${artifact.relativePath}`);
      }
      if (this.workspace.computeLiveContentHash(projectId) !== report.contentHash) {
        return {
          ...report,
          validForCurrentProject: false,
          effectiveState: "stale",
          ...(report.deliveryGateStatus ? { deliveryGateStatus: "stale" as const } : {}),
          ...(report.reviewOutcomeClass ? { reviewOutcomeClass: undefined } : {}),
          staleOrTamperReason: "Project content changed since the report was generated",
        };
      }
      return report;
    } catch (error) {
      const staleOrTamperReason = errorMessage(error);
      return {
        ...(report ?? {
          ...reportMetadata(project, reportId, project.contentHash, createdAt),
          recordedState: "unverified",
          changes: [],
          visualReviews: [],
          artifacts: [],
          unverifiedItems: ["Report evidence could not be verified"],
        }),
        validForCurrentProject: false,
        effectiveState: "unverified",
        ...(report?.deliveryGateStatus ? { deliveryGateStatus: "stale" as const } : {}),
        ...(report?.reviewOutcomeClass ? { reviewOutcomeClass: undefined } : {}),
        staleOrTamperReason,
      };
    }
  }
}
