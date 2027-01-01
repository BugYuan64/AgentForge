import fs from "node:fs";
import path from "node:path";
import {
  type GamePromptSpec,
  type PlatformGameScorecard,
  type PlatformOpenFinding,
  type PlatformVisualReviewReport,
  type RoleProvenanceEntry,
  RoleProvenanceEntrySchema,
} from "../../../../platform/contracts/index.js";
import { atomicWritePlatformFile } from "../../../../platform/core/paths.js";
import {
  extractOpenFindingsFromReviewHistory,
  resolveReadyDomainRoleExecutors,
} from "../../../../platform/roles/shared/domainRoleHelpers.js";
import { SingleInstanceSlotLock } from "../../../../platform/roles/shared/singleInstanceLock.js";
import { readWebH5Workspace } from "../engines/webH5/webH5Workspace.js";
import { isFile, readGameWorkspace, resolveGamePath } from "../gameWorkspace.js";
import { isGameReviewFindingClosed } from "../roleProfiles.js";
import { analyzeGameProjectDirection, type GameAdvisory } from "./gameAdvisories.js";
import {
  computeGameWorkspaceContentHash,
  GameJobLedger,
  resolveGameStateDir,
} from "./gameJobLedger.js";
import { showGameQc } from "./gameQc.js";

export const gameReviewLock = new SingleInstanceSlotLock();

export const GAME_ROLE_PROVENANCE_REL = "role-provenance.jsonl" as const;

export function recordGameRoleProvenance(
  projectRoot: string,
  entry: RoleProvenanceEntry,
): RoleProvenanceEntry {
  const parsed = RoleProvenanceEntrySchema.parse(entry);
  const stateDir = resolveGameStateDir(projectRoot);
  fs.mkdirSync(stateDir, { recursive: true });
  const target = path.join(stateDir, GAME_ROLE_PROVENANCE_REL);
  fs.appendFileSync(target, `${JSON.stringify(parsed)}\n`, "utf8");
  return parsed;
}

export function loadGameRoleProvenance(projectRoot: string): RoleProvenanceEntry[] {
  const target = path.join(resolveGameStateDir(projectRoot), GAME_ROLE_PROVENANCE_REL);
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return [];
  const entries: RoleProvenanceEntry[] = [];
  for (const rawLine of fs.readFileSync(target, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = RoleProvenanceEntrySchema.safeParse(JSON.parse(line));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // Ignore malformed trailing line.
    }
  }
  return entries;
}

export function resolveReadyGameRoleExecutors(
  repoRoot: string,
  role:
    | "director"
    | "visual_reviewer"
    | "game_world_architect"
    | "game_gameplay_coder"
    | "game_level_math_coder"
    | "game_scene_ui_coder"
    | "game_audio_feel_coder"
    | "game_playtest_coder"
    | "game_script_coder"
    | "game_scene_coder",
  configPath?: string,
): { enabled: boolean; readyExecutorIds: string[] } {
  return resolveReadyDomainRoleExecutors({ repoRoot, role, configPath });
}

export interface GameStoredVisualReview {
  reviewId: string;
  round: number;
  reviewer: string;
  verdict: string;
  summary: string;
  blockingCount: number;
  gameScorecard?: PlatformGameScorecard;
  report?: PlatformVisualReviewReport;
  openFindings?: PlatformOpenFinding[];
  contentHash?: string;
  createdAt: string;
}

export function readGameVisualReviews(projectRoot: string): GameStoredVisualReview[] {
  const reviewsPath = path.join(resolveGameStateDir(projectRoot), "reviews.json");
  if (!isFile(reviewsPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(reviewsPath, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as GameStoredVisualReview[]) : [];
  } catch {
    return [];
  }
}

export function recordGameVisualReview(
  projectRoot: string,
  entry: Omit<GameStoredVisualReview, "round" | "contentHash" | "createdAt"> & {
    round?: number;
    contentHash?: string;
    createdAt?: string;
  },
): GameStoredVisualReview {
  const stateDir = resolveGameStateDir(projectRoot);
  fs.mkdirSync(stateDir, { recursive: true });
  const existing = readGameVisualReviews(projectRoot);
  const record: GameStoredVisualReview = {
    reviewId: entry.reviewId,
    round: entry.round ?? existing.length + 1,
    reviewer: entry.reviewer,
    verdict: entry.verdict,
    summary: entry.summary,
    blockingCount: entry.blockingCount,
    ...(entry.gameScorecard ? { gameScorecard: entry.gameScorecard } : {}),
    ...(entry.report ? { report: entry.report } : {}),
    ...(entry.openFindings ? { openFindings: entry.openFindings } : {}),
    contentHash:
      entry.contentHash ??
      (fs.existsSync(projectRoot) ? computeGameWorkspaceContentHash(projectRoot) : undefined),
    createdAt: entry.createdAt ?? new Date().toISOString(),
  };
  existing.push(record);
  atomicWritePlatformFile(
    stateDir,
    path.join(stateDir, "reviews.json"),
    `${JSON.stringify(existing, null, 2)}\n`,
  );
  return record;
}

export function extractOpenFindingsFromGameReviewHistory(
  history: GameStoredVisualReview[],
  callerIssues?: string[],
): PlatformOpenFinding[] {
  const maxFindings = 32;
  let closedFindings: ReadonlySet<string> | undefined;
  const open = extractOpenFindingsFromReviewHistory(history, {
    defaultTargetId: "game",
    maxFindings,
    closeFindings(findings, closed, report) {
      closedFindings = closed;
      for (const [findingId, finding] of findings) {
        if (!isGameReviewFindingClosed(finding, report)) continue;
        findings.delete(findingId);
        closed.add(findingId);
      }
    },
  });
  if (!callerIssues?.length || open.length === maxFindings) return open;

  // Game deduplicates against the truncated history message, including any trailing space.
  const seen = new Set(open.map((finding) => finding.message.toLowerCase()));
  const callers = extractOpenFindingsFromReviewHistory([{ round: history.at(-1)?.round ?? 0 }], {
    callerIssues,
    defaultTargetId: history.findLast((entry) => entry.report)?.report?.projectId ?? "game",
    maxFindings: callerIssues.length,
  });
  for (const finding of callers) {
    if (closedFindings?.has(finding.findingId) || seen.has(finding.message.toLowerCase())) continue;
    open.push(finding);
    if (open.length === maxFindings) break;
  }
  return open;
}

function detectDualTargetCopyDrift(projectRoot: string): {
  hasSharedCoreLayout: boolean;
  hasDualTargetCopies: boolean;
} {
  const hasSharedCoreLayout = fs.existsSync(resolveGamePath(projectRoot, "src/core"));
  const collectBasenames = (relDir: string): Set<string> => {
    const names = new Set<string>();
    const abs = resolveGamePath(projectRoot, relDir);
    if (!fs.existsSync(abs)) return names;
    try {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (entry.isFile() && /\.(?:[mc]?js|m?ts|html?)$/i.test(entry.name)) {
          names.add(entry.name.toLowerCase());
        }
      }
    } catch {
      return names;
    }
    return names;
  };
  const mobileFiles = collectBasenames("targets/mobile");
  const pcFiles = collectBasenames("targets/pc");
  const duplicated = [...mobileFiles].some((name) => pcFiles.has(name) && name !== "index.html");
  return {
    hasSharedCoreLayout,
    hasDualTargetCopies: duplicated,
  };
}

function readLatestWebH5CaptureSignals(
  stateDir: string,
  ledger: GameJobLedger,
): {
  hasHitboxOverlay?: boolean;
  startupTimingByViewport?: Record<
    string,
    { loadMs?: number; firstAnimationFrameMs?: number; firstTelemetryMs?: number | null }
  >;
} {
  const latest = ledger
    .list({ status: "completed" })
    .find(
      (job) =>
        job.engineId === "web_h5" &&
        (job.kind === "playtest_verify" ||
          job.kind === "visual_capture" ||
          job.kind === "capture_sheet"),
    );
  if (!latest) return {};
  const captureDir = path.join(stateDir, "captures", latest.jobId);
  let hasHitboxOverlay: boolean | undefined;
  let startupTimingByViewport:
    | Record<
        string,
        { loadMs?: number; firstAnimationFrameMs?: number; firstTelemetryMs?: number | null }
      >
    | undefined;
  const manifestPath = path.join(captureDir, "capture-manifest.json");
  if (isFile(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        hasHitboxOverlay?: unknown;
        frames?: Array<{ relativePath?: string }>;
      };
      hasHitboxOverlay =
        manifest.hasHitboxOverlay === true ||
        (manifest.frames ?? []).some((frame) =>
          /hitbox/i.test(path.basename(String(frame.relativePath ?? ""))),
        );
    } catch {
      // Ignore unreadable capture manifest.
    }
  }
  const telemetryPath = path.join(captureDir, "playtest-telemetry.json");
  if (isFile(telemetryPath)) {
    try {
      const telemetry = JSON.parse(fs.readFileSync(telemetryPath, "utf8")) as {
        startupTiming?: Record<
          string,
          { loadMs?: number; firstAnimationFrameMs?: number; firstTelemetryMs?: number | null }
        >;
      };
      if (telemetry.startupTiming && typeof telemetry.startupTiming === "object") {
        startupTimingByViewport = telemetry.startupTiming;
      }
    } catch {
      // Ignore unreadable telemetry file.
    }
  }
  return { hasHitboxOverlay, startupTimingByViewport };
}

export function getGameAdvisories(input: {
  projectRoot: string;
  spec?: GamePromptSpec;
  hasGraphicalSession?: boolean;
  reviewerSameFamily?: boolean;
  maxFirstFrameMs?: number;
}): GameAdvisory[] {
  const webWs = fs.existsSync(input.projectRoot)
    ? readWebH5Workspace(input.projectRoot)
    : undefined;
  const ws = webWs
    ? {
        engine: "web_h5" as const,
        engineId: "web_h5" as const,
        scenes: webWs.scenes,
        scripts: webWs.scripts,
        assets: webWs.assets,
        inputActions: {},
        autoloads: {},
      }
    : readGameWorkspace(input.projectRoot);
  const stateDir = resolveGameStateDir(input.projectRoot);
  const ledger = new GameJobLedger(stateDir);
  const receipt = ledger.readSliceReceipt();
  const liveContentHash = fs.existsSync(input.projectRoot)
    ? computeGameWorkspaceContentHash(input.projectRoot)
    : undefined;
  const qc = fs.existsSync(input.projectRoot) ? showGameQc(input.projectRoot) : undefined;
  const hasContainerCompatCheck = Boolean(
    qc &&
      qc.effectiveState !== "stale" &&
      qc.checks.some((check) => check.id === "web_h5_platform_compat"),
  );
  const webSignals = webWs ? readLatestWebH5CaptureSignals(stateDir, ledger) : {};
  const layoutSignals = webWs ? detectDualTargetCopyDrift(input.projectRoot) : undefined;
  return analyzeGameProjectDirection({
    spec: input.spec,
    engineId: webWs ? "web_h5" : undefined,
    workspace: ws,
    hasExportPresetsCfg: isFile(resolveGamePath(input.projectRoot, "export_presets.cfg")),
    hasGraphicalSession: input.hasGraphicalSession,
    sliceReceiptContentHash: receipt?.contentHash,
    liveContentHash,
    reviewerSameFamily: input.reviewerSameFamily,
    publishTargets: webWs?.publishTargets,
    hasContainerCompatCheck,
    hasHitboxOverlay: webSignals.hasHitboxOverlay,
    startupTimingByViewport: webSignals.startupTimingByViewport,
    maxFirstFrameMs: input.maxFirstFrameMs,
    hasSharedCoreLayout: layoutSignals?.hasSharedCoreLayout,
    hasDualTargetCopies: layoutSignals?.hasDualTargetCopies,
  });
}
