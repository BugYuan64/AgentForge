export interface ProviderPoolNode {
  id: string;
  maxConcurrency: number;
  isDefault?: boolean;
  failoverGroup?: string;
}

export interface ProviderFailoverEvent {
  itemKey: string;
  fromProviderId: string;
  toProviderId: string;
  reason: string;
  stage?: "submit" | "poll" | "finalize" | "generate";
  at: string;
}

export interface ProviderPoolNodeStats {
  providerId: string;
  maxConcurrency: number;
  attempted: number;
  succeeded: number;
  failed: number;
  degraded: boolean;
  degradedReason?: string;
}

export interface ProviderPoolSummary {
  providerPool: ProviderPoolNodeStats[];
  degradedProviders: Array<{ providerId: string; reason: string }>;
  failovers: ProviderFailoverEvent[];
  failoverReport?: string;
}

export interface SharedProviderNodeState {
  inFlight: number;
  degradedUntil: number;
  degradedReason?: string;
  consecutiveFailures: number;
}

const DEFAULT_DEGRADE_COOLDOWN_MS = 60_000;
const HARD_DEGRADE_COOLDOWN_MS = 5 * 60_000;

const sharedProviderStates = new Map<string, SharedProviderNodeState>();

function stateKey(scope: string, providerId: string): string {
  return `${scope}:${providerId}`;
}

function getOrCreateSharedState(scope: string, providerId: string): SharedProviderNodeState {
  const key = stateKey(scope, providerId);
  let state = sharedProviderStates.get(key);
  if (!state) {
    state = {
      inFlight: 0,
      degradedUntil: 0,
      consecutiveFailures: 0,
    };
    sharedProviderStates.set(key, state);
  }
  return state;
}

/** Reset in-process provider health/inFlight state (intended for unit tests). */
export function resetSharedProviderPoolState(scope?: string): void {
  if (!scope) {
    sharedProviderStates.clear();
    return;
  }
  const prefix = `${scope}:`;
  for (const key of sharedProviderStates.keys()) {
    if (key.startsWith(prefix)) sharedProviderStates.delete(key);
  }
}

export function getSharedProviderInFlight(scope: string, providerId: string): number {
  return sharedProviderStates.get(stateKey(scope, providerId))?.inFlight ?? 0;
}

export function isSharedProviderDegraded(
  scope: string,
  providerId: string,
  nowMs = Date.now(),
): { degraded: boolean; reason?: string } {
  const state = sharedProviderStates.get(stateKey(scope, providerId));
  if (!state || state.degradedUntil <= nowMs) return { degraded: false };
  return { degraded: true, reason: state.degradedReason };
}

export function markSharedProviderDegraded(
  scope: string,
  providerId: string,
  reason: string,
  cooldownMs = DEFAULT_DEGRADE_COOLDOWN_MS,
  nowMs = Date.now(),
): void {
  const state = getOrCreateSharedState(scope, providerId);
  state.consecutiveFailures += 1;
  state.degradedReason = reason.slice(0, 300);
  state.degradedUntil = Math.max(state.degradedUntil, nowMs + Math.max(1_000, cooldownMs));
}

export function markSharedProviderHealthy(scope: string, providerId: string): void {
  const state = sharedProviderStates.get(stateKey(scope, providerId));
  if (!state) return;
  state.consecutiveFailures = 0;
  state.degradedUntil = 0;
  delete state.degradedReason;
}

export function acquireSharedProviderSlot(scope: string, providerId: string): () => void {
  const state = getOrCreateSharedState(scope, providerId);
  state.inFlight += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.inFlight = Math.max(0, state.inFlight - 1);
  };
}

const VALIDATION_ERROR_RE =
  /\b(?:durationSec\s*>=|supports only durations|does not support mode|sizeOverride must be|invalid prompt|prompt is required|unsupported resolution|prompt exceeds|requires an existing projectId|missing reference|not found in project)\b/i;

const HARD_NODE_FAILURE_RE =
  /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|socket hang up|fetch failed|HTTP\s+(?:40[13]|5\d\d)|status[:=\s]+(?:40[13]|5\d\d)|UPSTREAM_(?:QUEUE|RUNNING)_STALLED|AUTH_ERROR|QUOTA_EXHAUSTED|insufficient_quota|unauthorized|forbidden|invalid[_\s]+api[_\s]+key|service unavailable|bad gateway|gateway timeout|internal server error|terminated|EPIPE)\b/i;

const RATE_LIMIT_RE = /\b(?:HTTP\s+429|RATE_LIMITED|too many requests|rate[_\s]+limit)\b/i;

const UPSTREAM_MISSING_JOB_RE = /\b(?:http(?:\/\d+(?:\.\d+)?)?[\s:]+404|not[_\s]+found|expired)\b/i;

/**
 * Shared Layer-2B check identifying a missing/expired remote job (e.g. HTTP 404
 * after upstream restart) without degrading the entire provider node.
 */
export function isUpstreamMissingJobError(errOrMessage: unknown): boolean {
  if (errOrMessage && typeof errOrMessage === "object") {
    const record = errOrMessage as {
      status?: number;
      statusCode?: number;
      message?: string;
      details?: { status?: number; errorCode?: string };
    };
    if (
      record.status === 404 ||
      record.statusCode === 404 ||
      record.details?.status === 404 ||
      record.details?.errorCode === "NOT_FOUND"
    ) {
      return true;
    }
    return typeof record.message === "string" && UPSTREAM_MISSING_JOB_RE.test(record.message);
  }
  return typeof errOrMessage === "string" && UPSTREAM_MISSING_JOB_RE.test(errOrMessage);
}

export interface NodeFailureClassification {
  isNodeFailure: boolean;
  isHardOutage: boolean;
  isRateLimited: boolean;
  isUpstreamMissing: boolean;
  cooldownMs: number;
  reason: string;
}

/**
 * Distinguish upstream node outages / crashes / rate limits from caller parameter validation
 * errors and single-job 404/expired errors.
 */
export function classifyProviderNodeFailure(error: unknown): NodeFailureClassification {
  const record = error as
    | {
        message?: string;
        status?: number;
        statusCode?: number;
        code?: string;
        details?: { errorCode?: string; providerStatus?: string; retryable?: boolean };
      }
    | undefined;
  const message = typeof error === "string" ? error : (record?.message ?? String(error ?? ""));
  const code = record?.details?.errorCode ?? record?.code;
  const status = record?.status ?? record?.statusCode;

  if (VALIDATION_ERROR_RE.test(message)) {
    return {
      isNodeFailure: false,
      isHardOutage: false,
      isRateLimited: false,
      isUpstreamMissing: false,
      cooldownMs: 0,
      reason: message.slice(0, 240),
    };
  }
  if (status === 404 || isUpstreamMissingJobError(message)) {
    return {
      isNodeFailure: false,
      isHardOutage: false,
      isRateLimited: false,
      isUpstreamMissing: true,
      cooldownMs: 0,
      reason: message.slice(0, 240),
    };
  }

  const isRateLimited = status === 429 || code === "RATE_LIMITED" || RATE_LIMIT_RE.test(message);
  const isHardHttp =
    (typeof status === "number" && (status >= 500 || status === 401 || status === 403)) ||
    code === "AUTH_ERROR" ||
    code === "QUOTA_EXHAUSTED" ||
    code === "UPSTREAM_QUEUE_STALLED" ||
    code === "UPSTREAM_RUNNING_STALLED" ||
    code === "TIMEOUT" ||
    HARD_NODE_FAILURE_RE.test(message);
  const isGenericProviderCrash =
    code === "PROVIDER_ERROR" ||
    record?.details?.providerStatus === "failed" ||
    record?.details?.retryable === true ||
    /\b(?:timed?\s*out|timeout|network|connection|upstream|crash|aborted by server)\b/i.test(
      message,
    );

  if (isHardHttp) {
    return {
      isNodeFailure: true,
      isHardOutage: true,
      isRateLimited,
      isUpstreamMissing: false,
      cooldownMs: HARD_DEGRADE_COOLDOWN_MS,
      reason: message.slice(0, 240),
    };
  }
  if (isRateLimited) {
    return {
      isNodeFailure: true,
      isHardOutage: false,
      isRateLimited: true,
      isUpstreamMissing: false,
      cooldownMs: DEFAULT_DEGRADE_COOLDOWN_MS,
      reason: message.slice(0, 240),
    };
  }
  if (isGenericProviderCrash) {
    return {
      isNodeFailure: true,
      isHardOutage: false,
      isRateLimited: false,
      isUpstreamMissing: false,
      cooldownMs: DEFAULT_DEGRADE_COOLDOWN_MS,
      reason: message.slice(0, 240),
    };
  }
  return {
    isNodeFailure: false,
    isHardOutage: false,
    isRateLimited: false,
    isUpstreamMissing: false,
    cooldownMs: 0,
    reason: message.slice(0, 240),
  };
}

/**
 * Pick the healthy provider with the lowest utilization ratio.
 * Remote active jobs contribute to ranking. Local in-flight jobs determine slot eligibility.
 * Ties prefer higher capacity (`maxConcurrency`), then `isDefault`, then input order.
 */
export function selectLeastUtilizedProvider<T extends ProviderPoolNode>(
  candidates: readonly T[],
  options: {
    getInFlight: (providerId: string) => number;
    getLimit?: (provider: T) => number;
    isDegraded?: (providerId: string) => boolean;
    excludeIds?: ReadonlySet<string>;
    requireCapacity?: boolean;
    remoteActiveCountByProvider?: Readonly<Record<string, number>>;
  },
): T | undefined {
  const requireCapacity = options.requireCapacity !== false;
  const eligible = candidates.filter((candidate) => !options.excludeIds?.has(candidate.id));
  if (eligible.length === 0) return undefined;

  const healthy = eligible.filter((candidate) => !options.isDegraded?.(candidate.id));
  const pool = healthy.length > 0 ? healthy : [];
  if (pool.length === 0) return undefined;

  const available = pool
    .map((provider, index) => {
      const cap = Math.max(
        1,
        options.getLimit ? options.getLimit(provider) : provider.maxConcurrency,
      );
      const inFlight = Math.max(0, options.getInFlight(provider.id));
      const remoteActive = options.remoteActiveCountByProvider?.[provider.id] ?? 0;
      return {
        provider,
        index,
        cap,
        inFlight,
        utilization: (inFlight + remoteActive) / cap,
      };
    })
    .filter((entry) => !requireCapacity || entry.inFlight < entry.cap);

  if (available.length === 0) return undefined;

  available.sort((a, b) => {
    if (Math.abs(a.utilization - b.utilization) > 1e-9) return a.utilization - b.utilization;
    if (b.cap !== a.cap) return b.cap - a.cap;
    const aDef = a.provider.isDefault ? 1 : 0;
    const bDef = b.provider.isDefault ? 1 : 0;
    if (bDef !== aDef) return bDef - aDef;
    return a.index - b.index;
  });
  return available[0]!.provider;
}

export function formatFailoverReport(
  degradedProviders: readonly { providerId: string; reason: string }[],
  failovers: readonly ProviderFailoverEvent[],
): string | undefined {
  if (degradedProviders.length === 0 && failovers.length === 0) return undefined;
  const parts: string[] = [];
  if (degradedProviders.length > 0) {
    parts.push(
      `Degraded node(s): ${degradedProviders.map((d) => `${d.providerId} (${d.reason})`).join("; ")}.`,
    );
  }
  if (failovers.length > 0) {
    const grouped = new Map<string, number>();
    for (const ev of failovers) {
      const key = `${ev.fromProviderId}->${ev.toProviderId}`;
      grouped.set(key, (grouped.get(key) ?? 0) + 1);
    }
    const routes = [...grouped.entries()]
      .map(([route, count]) => `${route} (${count}x)`)
      .join(", ");
    parts.push(`Failover rerouted ${failovers.length} item(s): ${routes}.`);
  }
  return parts.join(" ");
}

export class ProviderPoolTracker {
  private readonly nodes = new Map<string, ProviderPoolNode>();
  private readonly stats = new Map<
    string,
    {
      attempted: number;
      succeeded: number;
      failed: number;
      degraded: boolean;
      degradedReason?: string;
    }
  >();
  private readonly failovers: ProviderFailoverEvent[] = [];

  constructor(nodes: readonly ProviderPoolNode[]) {
    for (const node of nodes) {
      this.nodes.set(node.id, node);
      this.stats.set(node.id, {
        attempted: 0,
        succeeded: 0,
        failed: 0,
        degraded: false,
      });
    }
  }

  ensureNode(node: ProviderPoolNode): void {
    if (this.nodes.has(node.id)) return;
    this.nodes.set(node.id, node);
    this.stats.set(node.id, {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      degraded: false,
    });
  }

  recordAttempt(providerId: string): void {
    const s = this.stats.get(providerId);
    if (s) s.attempted += 1;
  }

  recordSuccess(providerId: string): void {
    const s = this.stats.get(providerId);
    if (s) s.succeeded += 1;
  }

  recordFailure(providerId: string, reason?: string, degrade = false): void {
    const s = this.stats.get(providerId);
    if (!s) return;
    s.failed += 1;
    if (degrade) {
      s.degraded = true;
      s.degradedReason = reason?.slice(0, 240) || "node failure";
    }
  }

  isDegraded(providerId: string): boolean {
    return this.stats.get(providerId)?.degraded === true;
  }

  recordFailover(event: Omit<ProviderFailoverEvent, "at"> & { at?: string }): void {
    this.failovers.push({
      ...event,
      reason: event.reason.slice(0, 240),
      at: event.at ?? new Date().toISOString(),
    });
  }

  hasFailoverOrDegradation(): boolean {
    if (this.failovers.length > 0) return true;
    for (const s of this.stats.values()) {
      if (s.degraded) return true;
    }
    return false;
  }

  buildSummary(): ProviderPoolSummary {
    const providerPool: ProviderPoolNodeStats[] = [];
    const degradedProviders: Array<{ providerId: string; reason: string }> = [];
    for (const [providerId, node] of this.nodes.entries()) {
      const s = this.stats.get(providerId)!;
      providerPool.push({
        providerId,
        maxConcurrency: node.maxConcurrency,
        attempted: s.attempted,
        succeeded: s.succeeded,
        failed: s.failed,
        degraded: s.degraded,
        ...(s.degradedReason ? { degradedReason: s.degradedReason } : {}),
      });
      if (s.degraded) {
        degradedProviders.push({
          providerId,
          reason: s.degradedReason ?? "node failure",
        });
      }
    }
    const failoverReport = formatFailoverReport(degradedProviders, this.failovers);
    return {
      providerPool,
      degradedProviders,
      failovers: [...this.failovers],
      ...(failoverReport ? { failoverReport } : {}),
    };
  }
}
