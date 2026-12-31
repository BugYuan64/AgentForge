import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  PlatformModelingScorecardSchema,
  RoleProvenanceSummarySchema,
  UnifiedDeliveryGateStatusSchema,
} from "../../../../platform/contracts/index.js";
import { platformShortId, sha256Buffer, sha256FileStream } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";
import { defaultBrainGatePort } from "../../../../platform/roles/index.js";
import { inspectGlbFile } from "./glbInspect.js";
import {
  loadModelingReviewHistory,
  loadModelingRoleProvenance,
  MODELING_REVIEW_HISTORY_REL,
  MODELING_ROLE_PROVENANCE_REL,
} from "./modelingService.js";
import { showModelingQc } from "./qc.js";

export const ModelingReportArtifactRefSchema = z.object({
  relativePath: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
  kind: z.string().min(1),
});
export type ModelingReportArtifactRef = z.infer<typeof ModelingReportArtifactRefSchema>;

export const ModelingReportPackageSchema = z.object({
  modelingScorecard: z
    .object({
      ...PlatformModelingScorecardSchema.shape,
      minAxisScore: z.number().min(0).max(10),
      meanScore: z.number().min(0).max(10),
      passedFloor: z.boolean(),
    })
    .optional(),
  deliveryGateStatus: UnifiedDeliveryGateStatusSchema.optional(),
  roleProvenance: RoleProvenanceSummarySchema.optional(),
  schemaVersion: z.literal(1).default(1),
  reportId: z.string().min(1),
  projectId: z.string().min(1),
  createdAt: z.string(),
  contentHash: z.string().min(1),
  reportDirRelativePath: z.string().min(1),
  compiledSpecPath: z.string().optional(),
  compiledSpecSha256: z.string().optional(),
  previewReceiptPath: z.string().optional(),
  previewReceiptSha256: z.string().optional(),
  jobLedgerPath: z.string().optional(),
  jobCount: z.number().int().nonnegative().default(0),
  approvedDraftCount: z.number().int().nonnegative().default(0),
  finalJobCount: z.number().int().nonnegative().default(0),
  failedJobCount: z.number().int().nonnegative().default(0),
  qcReportPath: z.string().optional(),
  qcState: z.string().optional(),
  glbInspections: z.array(z.unknown()).default([]),
  visualReviews: z.array(z.unknown()).default([]),
  latestReviewVerdict: z.string().optional(),
  latestReviewRound: z.number().int().positive().optional(),
  visualReviewCount: z.number().int().nonnegative().optional(),
  handoffBundlePaths: z.array(z.string()).default([]),
  notes: z.string().optional(),
  artifacts: z.array(ModelingReportArtifactRefSchema).default([]),
});
export type ModelingReportPackage = z.infer<typeof ModelingReportPackageSchema>;

function computeModelingReportContentHash(
  input: Pick<
    ModelingReportPackage,
    "projectId" | "artifacts" | "qcState" | "jobCount" | "approvedDraftCount" | "finalJobCount"
  >,
): string {
  return sha256Buffer(
    JSON.stringify({
      projectId: input.projectId,
      artifacts: input.artifacts.map((a) => ({ p: a.relativePath, h: a.sha256 })),
      qcState: input.qcState,
      jobCount: input.jobCount,
      approvedDraftCount: input.approvedDraftCount,
      finalJobCount: input.finalJobCount,
    }),
  );
}

function escMd(value: string | number): string {
  return String(value)
    .replace(/[\\`*_{}[\]<>|]/g, "\\$&")
    .replace(/\r?\n|\r/g, " ");
}

function artifactRelativePath(projectDir: string, relOrAbs: string): string {
  return path.relative(projectDir, path.resolve(projectDir, relOrAbs)).replaceAll("\\", "/");
}

function isArtifactDirectory(directory: string): boolean {
  return fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function readArtifactDirectory(directory: string): string[] {
  return isArtifactDirectory(directory) ? fs.readdirSync(directory).sort() : [];
}

function addArtifactIfExists(
  projectDir: string,
  relOrAbs: string,
  kind: string,
  seen: Set<string>,
  artifacts: ModelingReportArtifactRef[],
): ModelingReportArtifactRef | undefined {
  const rel = artifactRelativePath(projectDir, relOrAbs);
  let abs: string;
  try {
    abs = resolveContainedPlatformPath(projectDir, rel);
  } catch {
    return undefined;
  }
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink()) return undefined;
  if (seen.has(rel)) return artifacts.find((a) => a.relativePath === rel);
  seen.add(rel);
  const { sha256, size } = sha256FileStream(abs);
  const ref: ModelingReportArtifactRef = { relativePath: rel, sha256, bytes: size, kind };
  artifacts.push(ref);
  return ref;
}

export function buildModelingReport(options: {
  projectDir: string;
  projectId: string;
  reportId?: string;
  glbInspections?: unknown[];
  visualReviews?: unknown[];
  handoffBundlePaths?: string[];
  extraArtifactPaths?: string[];
  notes?: string;
}): { report: ModelingReportPackage; reportJsonPath: string; reportMarkdownPath: string } {
  const root = path.resolve(options.projectDir);
  const reportId = options.reportId ?? platformShortId("mrpt");
  const reportDirRel = `reports/${reportId}`;
  const artifacts: ModelingReportArtifactRef[] = [];
  const seen = new Set<string>();

  const compiledSpecRef = addArtifactIfExists(
    root,
    "prompts/compiled-spec.json",
    "compiled_spec",
    seen,
    artifacts,
  );
  const previewRef = addArtifactIfExists(
    root,
    "renders/stills/latest-verified-preview.json",
    "preview_receipt",
    seen,
    artifacts,
  );
  const discoveredGlbs: ModelingReportArtifactRef[] = [];
  const outputKinds = new Map([
    [".glb", "model_glb"],
    [".blend", "blender_scene"],
    [".html", "interactive_html_showcase"],
    [".mp4", "render_video"],
  ]);
  for (const name of readArtifactDirectory(path.join(root, "outputs"))) {
    const kind = outputKinds.get(path.extname(name).toLowerCase());
    if (!kind) continue;
    const artifact = addArtifactIfExists(root, path.join("outputs", name), kind, seen, artifacts);
    if (artifact?.relativePath.toLowerCase().endsWith(".glb")) discoveredGlbs.push(artifact);
  }
  if (isArtifactDirectory(path.join(root, "renders"))) {
    for (const directory of ["renders/final", "renders/stills"]) {
      for (const name of readArtifactDirectory(path.join(root, directory))) {
        if (path.extname(name).toLowerCase() === ".png") {
          addArtifactIfExists(root, path.join(directory, name), "render_image", seen, artifacts);
        }
      }
    }
  }

  const handoffBundlePaths: string[] = [];
  const seenHandoffPaths = new Set<string>();
  for (const bundlePath of options.handoffBundlePaths ?? []) {
    const relativePath = artifactRelativePath(root, bundlePath);
    if (seenHandoffPaths.has(relativePath)) continue;
    seenHandoffPaths.add(relativePath);
    handoffBundlePaths.push(bundlePath);
    addArtifactIfExists(root, bundlePath, "handoff_bundle", seen, artifacts);
  }
  for (const name of readArtifactDirectory(path.join(root, "handoffs"))) {
    const directory = path.join("handoffs", name);
    if (!isArtifactDirectory(path.join(root, directory))) continue;
    const artifact = addArtifactIfExists(
      root,
      path.join(directory, "handoff.manifest.json"),
      "handoff_bundle",
      seen,
      artifacts,
    );
    if (artifact && !seenHandoffPaths.has(artifact.relativePath)) {
      handoffBundlePaths.push(artifact.relativePath);
    }
  }

  const glbInspections: unknown[] = options.glbInspections?.length ? options.glbInspections : [];
  if (!glbInspections.length) {
    for (const { relativePath } of discoveredGlbs) {
      try {
        const inspection = inspectGlbFile(path.join(root, relativePath));
        glbInspections.push({ relativePath, ...inspection });
      } catch {
        // Keep the artifact in the report if inspection fails.
      }
    }
  }

  const ledgerRef = addArtifactIfExists(root, "modeling/jobs.json", "job_ledger", seen, artifacts);
  let jobCount = 0;
  let approvedDraftCount = 0;
  let finalJobCount = 0;
  let failedJobCount = 0;
  if (ledgerRef) {
    try {
      const ledger = JSON.parse(
        fs.readFileSync(path.join(root, ledgerRef.relativePath), "utf8"),
      ) as {
        jobs?: Array<{
          stage?: string;
          status?: string;
          draftVerdict?: string;
          outputPaths?: string[];
        }>;
      };
      for (const job of ledger.jobs ?? []) {
        jobCount++;
        if (job.draftVerdict === "approved") approvedDraftCount++;
        if (job.stage === "final" && job.status === "completed") finalJobCount++;
        if (job.status === "failed") failedJobCount++;
        for (const out of job.outputPaths ?? []) {
          addArtifactIfExists(root, out, "job_output", seen, artifacts);
        }
      }
    } catch {
      // Keep counts zero if ledger is unreadable.
    }
  }

  const qcRef = addArtifactIfExists(root, "qc/latest.json", "qc_report", seen, artifacts);
  let liveQc: ReturnType<typeof showModelingQc> | undefined;
  if (qcRef) {
    try {
      liveQc = showModelingQc(root);
    } catch {
      // An unavailable or unreadable QC receipt cannot support delivery approval.
    }
  }
  const qcState = liveQc?.effectiveState;

  const reviewHistoryRef = addArtifactIfExists(
    root,
    MODELING_REVIEW_HISTORY_REL,
    "visual_review_history",
    seen,
    artifacts,
  );
  const visualReviews =
    options.visualReviews ?? (reviewHistoryRef ? loadModelingReviewHistory(root) : []);
  const reviewFields = z.object({
    verdict: z.string().optional(),
    round: z.number().int().positive().optional(),
    modelingScorecard: z.unknown(),
    blockingCount: z.number().optional(),
    issues: z.array(z.object({ severity: z.string().optional() })).optional(),
  });
  const latestRaw = reviewFields
    .extend({ report: reviewFields.optional() })
    .safeParse(visualReviews.at(-1)).data;
  const latestReviewVerdict = latestRaw?.verdict ?? latestRaw?.report?.verdict;
  const hasBlockingIssues = [latestRaw, latestRaw?.report].some(
    (review) =>
      (review?.blockingCount ?? 0) > 0 ||
      review?.issues?.some((issue) => issue.severity === "blocking"),
  );
  const rawCard = latestRaw?.report?.modelingScorecard ?? latestRaw?.modelingScorecard;
  const scores = PlatformModelingScorecardSchema.safeParse(rawCard).data;
  let modelingScorecard: ModelingReportPackage["modelingScorecard"];
  if (scores) {
    const values = Object.values(scores);
    const minAxisScore = Math.min(...values);
    modelingScorecard = {
      ...scores,
      minAxisScore,
      meanScore: values.reduce((sum, value) => sum + value, 0) / values.length,
      passedFloor: minAxisScore >= 6,
    };
  }

  const roleProvenanceRef = addArtifactIfExists(
    root,
    MODELING_ROLE_PROVENANCE_REL,
    "role_provenance",
    seen,
    artifacts,
  );
  const entries = roleProvenanceRef ? loadModelingRoleProvenance(root) : [];
  const roleProvenance =
    entries.length > 0 ? defaultBrainGatePort.summarizeRoleProvenance(entries) : undefined;

  let deliveryGateStatus: ModelingReportPackage["deliveryGateStatus"] = "pending_visual_review";
  const notes = options.notes ? [options.notes] : [];
  if (qcState === "stale") {
    deliveryGateStatus = "stale";
    notes.push(
      ["Stale QC artifacts were detected.", liveQc?.staleReason].filter(Boolean).join(" "),
    );
  } else if (qcState === "failed") {
    deliveryGateStatus = "tech_qc_failed";
  } else if (latestReviewVerdict && latestReviewVerdict !== "needs_brain_visual_review") {
    if (
      latestReviewVerdict === "revise" ||
      hasBlockingIssues ||
      modelingScorecard?.passedFloor === false
    ) {
      deliveryGateStatus = "visual_review_failed";
    } else if (
      qcState === "passed" &&
      latestReviewVerdict === "approve" &&
      modelingScorecard?.passedFloor === true
    ) {
      deliveryGateStatus = "delivery_approved";
    }
  }

  if (deliveryGateStatus === "delivery_approved" && roleProvenance?.downgraded) {
    deliveryGateStatus = "approved_with_role_bypass_warning";
  }

  for (const extra of options.extraArtifactPaths ?? []) {
    addArtifactIfExists(root, extra, "artifact", seen, artifacts);
  }

  const contentHash = computeModelingReportContentHash({
    projectId: options.projectId,
    artifacts,
    qcState,
    jobCount,
    approvedDraftCount,
    finalJobCount,
  });

  const report = ModelingReportPackageSchema.parse({
    schemaVersion: 1,
    reportId,
    projectId: options.projectId,
    createdAt: new Date().toISOString(),
    contentHash,
    reportDirRelativePath: reportDirRel,
    compiledSpecPath: compiledSpecRef?.relativePath,
    compiledSpecSha256: compiledSpecRef?.sha256,
    previewReceiptPath: previewRef?.relativePath,
    previewReceiptSha256: previewRef?.sha256,
    jobLedgerPath: ledgerRef?.relativePath,
    jobCount,
    approvedDraftCount,
    finalJobCount,
    failedJobCount,
    qcReportPath: qcRef?.relativePath,
    qcState,
    glbInspections,
    visualReviews,
    ...(modelingScorecard ? { modelingScorecard } : {}),
    ...(roleProvenance ? { roleProvenance } : {}),
    deliveryGateStatus,
    latestReviewVerdict,
    latestReviewRound: latestRaw?.round ?? latestRaw?.report?.round,
    visualReviewCount: visualReviews.length,
    handoffBundlePaths,
    notes: notes.length ? notes.join(" ") : options.notes,
    artifacts,
  });

  const mdLines = [
    `# Modeling Delivery Report: ${escMd(report.projectId)}`,
    "",
    `- **Report ID**: \`${report.reportId}\``,
    `- **Created At**: \`${report.createdAt}\``,
    `- **Content Hash**: \`${report.contentHash}\``,
    `- **Jobs**: total=${report.jobCount}, approvedDrafts=${report.approvedDraftCount}, finals=${report.finalJobCount}, failed=${report.failedJobCount}`,
    `- **QC State**: \`${report.qcState ?? "unavailable"}\``,
    `- **Visual Review**: verdict=\`${escMd(report.latestReviewVerdict ?? "unavailable")}\`, round=${report.latestReviewRound ?? "unavailable"}, total=${report.visualReviewCount ?? 0}`,
    `- **Delivery Gate**: \`${report.deliveryGateStatus}\``,
    ...(report.notes ? [`- **Notes**: ${escMd(report.notes)}`] : []),
    "",
    ...(roleProvenance?.downgraded
      ? [
          "> [!CAUTION]",
          `> **ROLE BYPASS DETECTED — DELIVERY REPORT DOWNGRADED** — ${escMd(roleProvenance.warningBanner ?? "")}`,
          "",
        ]
      : []),
    "## Verified Artifacts",
    "",
    "| Kind | Relative Path | Bytes | SHA-256 |",
    "| --- | --- | ---: | --- |",
    ...report.artifacts.map(
      (a) =>
        `| ${escMd(a.kind)} | [${escMd(a.relativePath)}](../../${a.relativePath.split("/").map(encodeURIComponent).join("/")}) | ${a.bytes} | \`${a.sha256}\` |`,
    ),
    "",
  ];
  const card = report.modelingScorecard;
  if (card) {
    mdLines.push("", "## Modeling Scorecard", "", "| Axis | Score |", "| --- | ---: |");
    for (const axis of PlatformModelingScorecardSchema.keyof().options) {
      mdLines.push(`| ${axis} | ${card[axis]} |`);
    }
    mdLines.push(
      "",
      `Minimum: ${card.minAxisScore} · Mean: ${card.meanScore.toFixed(2)} · Floor (≥ 6): ${card.passedFloor ? "passed" : "failed"}`,
    );
  }

  if (roleProvenance && roleProvenance.entries.length > 0) {
    const failedPlatformRoles = roleProvenance.failedPlatformRoleCount ?? 0;
    mdLines.push(
      "",
      "## Role Provenance",
      "",
      `- Total events: ${roleProvenance.totalEntries} · platform role: ${roleProvenance.platformRoleCount} · justified fallback: ${roleProvenance.justifiedFallbackCount} · unjustified bypass: ${roleProvenance.unjustifiedBypassCount}` +
        (failedPlatformRoles > 0 ? ` · failed platform role: ${failedPlatformRoles}` : ""),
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
        entry.outcome ? `${entry.authoredBy} (${entry.outcome})` : entry.authoredBy,
        executorAndModel || "—",
        runIds || "—",
        entry.bypassSeverity,
      ];
      mdLines.push(`| ${cells.map(escMd).join(" | ")} |`);
    }
  }

  const reportJsonPath = resolveContainedPlatformPath(root, `${reportDirRel}/report.json`);
  const reportMarkdownPath = resolveContainedPlatformPath(root, `${reportDirRel}/report.md`);
  const latestPath = resolveContainedPlatformPath(root, "reports/latest.json");
  atomicWritePlatformFile(root, reportJsonPath, `${JSON.stringify(report, null, 2)}\n`);
  atomicWritePlatformFile(root, reportMarkdownPath, `${mdLines.join("\n")}\n`);
  atomicWritePlatformFile(
    root,
    latestPath,
    `${JSON.stringify({ reportId: report.reportId, createdAt: report.createdAt, contentHash: report.contentHash }, null, 2)}\n`,
  );

  return { report, reportJsonPath, reportMarkdownPath };
}

export function showModelingReport(
  projectDir: string,
  reportId?: string,
): { report: ModelingReportPackage; integrityOk: boolean; staleArtifacts: string[] } {
  const root = path.resolve(projectDir);
  let targetId = reportId;
  if (!targetId) {
    const latestPath = resolveContainedPlatformPath(root, "reports/latest.json");
    const pointer = JSON.parse(fs.readFileSync(latestPath, "utf8")) as { reportId: string };
    targetId = pointer.reportId;
  }
  const reportJsonPath = resolveContainedPlatformPath(root, `reports/${targetId}/report.json`);
  const report = ModelingReportPackageSchema.parse(
    JSON.parse(fs.readFileSync(reportJsonPath, "utf8")),
  );
  const staleArtifacts: string[] = [];
  for (const art of report.artifacts) {
    try {
      const abs = resolveContainedPlatformPath(root, art.relativePath);
      const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        staleArtifacts.push(`${art.relativePath} (symlink)`);
      } else if (!stat?.isFile()) {
        staleArtifacts.push(`${art.relativePath} (missing)`);
      } else if (sha256FileStream(abs).sha256 !== art.sha256) {
        staleArtifacts.push(`${art.relativePath} (sha256 mismatch)`);
      }
    } catch (error) {
      staleArtifacts.push(
        `${art.relativePath} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
  const expectedContentHash = computeModelingReportContentHash(report);
  if (expectedContentHash !== report.contentHash) {
    staleArtifacts.push("report.json (contentHash mismatch)");
  }
  if (report.artifacts.length === 0) {
    staleArtifacts.push("report.json (empty artifact list)");
  }
  try {
    const qc = showModelingQc(root);
    if (qc.effectiveState === "stale") {
      staleArtifacts.push(
        ["qc/latest.json (stale QC artifacts)", qc.staleReason].filter(Boolean).join(" "),
      );
    }
  } catch {
    // Report artifact integrity still applies when live QC is unavailable.
  }
  if (staleArtifacts.length > 0) {
    return {
      report: { ...report, deliveryGateStatus: "stale" },
      integrityOk: false,
      staleArtifacts,
    };
  }
  return { report, integrityOk: true, staleArtifacts };
}
