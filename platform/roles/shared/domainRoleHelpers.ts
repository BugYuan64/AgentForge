import type { PlatformOpenFinding } from "../../contracts/expertSlots.js";
import { sha256CanonicalJson } from "../../core/hash.js";
import { defaultRoleExecutorRegistry } from "../../executors/builtin/index.js";
import { loadPlatformRoleSlotConfig } from "./slotConfig.js";

function truncateFindingMessage(raw: string, maxChars: number): string {
  return raw
    .trim()
    .slice(0, maxChars)
    .replace(/[\uD800-\uDBFF]$/u, "");
}

interface ReviewReport {
  projectId?: string;
  issues?: Array<{ severity?: string; targetId?: string; category?: string; message: string }>;
  styleFidelityFindings?: string[];
  findingResolutions?: Array<{ findingId: string; status: string }>;
}

export interface GenericStoredReviewEntry<TReport extends ReviewReport> {
  round: number;
  report?: TReport;
  openFindings?: PlatformOpenFinding[];
}

export function extractOpenFindingsFromReviewHistory<TReport extends ReviewReport>(
  history: readonly GenericStoredReviewEntry<TReport>[],
  options: {
    callerIssues?: string[];
    defaultTargetId?: string;
    maxFindings?: number;
    maxMessageChars?: number;
    closeFindings?: (
      findings: Map<string, PlatformOpenFinding>,
      closed: Set<string>,
      report: TReport,
    ) => void;
  } = {},
): PlatformOpenFinding[] {
  const {
    callerIssues,
    defaultTargetId = "project",
    maxFindings = 32,
    maxMessageChars = 1800,
    closeFindings,
  } = options;
  const truncate = (message: string) => truncateFindingMessage(message, maxMessageChars);
  const findings = new Map<string, PlatformOpenFinding>();
  const closed = new Set<string>();
  for (const { round, report, openFindings } of history) {
    for (const finding of openFindings ?? []) {
      if (closed.has(finding.findingId)) continue;
      findings.set(finding.findingId, {
        ...finding,
        message: truncate(finding.message) || "Visual review finding",
      });
    }
    if (!report) continue;
    (report.issues ?? []).forEach((issue, index) => {
      if (issue.severity !== "blocking") return;
      if (/^Unresolved prior-round open findings block approval:/i.test(issue.message.trim())) {
        return;
      }
      const slug = issue.message
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .slice(0, 40)
        .replace(/_$/, "");
      const findingId = `r${round}_issue_${index + 1}_${slug || "blocking"}`;
      if (closed.has(findingId)) return;
      findings.set(findingId, {
        findingId,
        targetId: issue.targetId ?? report.projectId ?? defaultTargetId,
        severity: "blocking",
        category: issue.category ?? "style_fidelity",
        message: truncate(issue.message) || "Visual review finding",
        round,
        source: "issue",
      });
    });
    (report.styleFidelityFindings ?? []).forEach((finding, index) => {
      const status = /^\s*(?:\[(partial|fail)\]|(partial|fail)\b)/i.exec(finding);
      if (!status) return;
      const findingId = `r${round}_finding_${index + 1}`;
      if (closed.has(findingId)) return;
      findings.set(findingId, {
        findingId,
        targetId: report.projectId ?? defaultTargetId,
        severity: (status[1] ?? status[2])?.toLowerCase() === "fail" ? "blocking" : "partial",
        category: "style_fidelity",
        message: truncate(finding),
        round,
        source: "finding",
      });
    });
    if (closeFindings) {
      closeFindings(findings, closed, report);
      continue;
    }
    for (const resolution of report.findingResolutions ?? []) {
      if (resolution.status === "still_open") continue;
      closed.add(resolution.findingId);
      findings.delete(resolution.findingId);
    }
  }
  const priority = { blocking: 0, partial: 1, suggestion: 2 };
  const open = [...findings.values()]
    .sort((left, right) => {
      return (
        Number(left.source === "caller") - Number(right.source === "caller") ||
        priority[left.severity] - priority[right.severity] ||
        right.round - left.round
      );
    })
    .slice(0, maxFindings);
  const seen = new Set(
    [...findings.values()].map((finding) => finding.message.trim().toLowerCase()),
  );
  const latest = history.at(-1);
  const targetId = history.findLast((entry) => entry.report)?.report?.projectId ?? defaultTargetId;
  for (const issue of callerIssues ?? []) {
    if (open.length >= maxFindings) break;
    const message = truncate(issue);
    const key = message.toLowerCase();
    const findingId = `caller_${sha256CanonicalJson(key).slice(0, 16)}`;
    if (!message || seen.has(key) || closed.has(findingId)) continue;
    seen.add(key);
    open.push({
      findingId,
      targetId,
      severity: "blocking",
      category: "style_fidelity",
      message,
      round: (latest?.round ?? 0) + 1,
      source: "caller",
    });
  }
  return open;
}

export function resolveReadyDomainRoleExecutors(options: {
  repoRoot: string;
  role: string;
  configPath?: string;
}): { enabled: boolean; readyExecutorIds: string[] } {
  const { role } = options;
  try {
    const slot = loadPlatformRoleSlotConfig(options);
    const isSingle = role === "director" || role === "visual_reviewer";
    const enabled = isSingle ? slot.enabled : slot.workersEnabled && slot.enabled;
    if (!enabled) return { enabled: false, readyExecutorIds: [] };
    const ready = new Set<string>();
    for (const adapter of slot.adapters) {
      if (!adapter.effectiveEnabled) continue;
      if (adapter.kind === "deterministic_local") continue;
      if (adapter.kind === "builtin_api") {
        ready.add(adapter.executorId);
        continue;
      }
      const plugin = defaultRoleExecutorRegistry.get(adapter.kind);
      const binary = adapter.executorId === slot.primary ? slot.primaryBinary : undefined;
      if (!plugin?.resolveBinary || plugin.resolveBinary({ binary })) {
        ready.add(adapter.executorId);
      }
    }
    return { enabled: true, readyExecutorIds: [...ready] };
  } catch {
    return { enabled: false, readyExecutorIds: [] };
  }
}
