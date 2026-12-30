import {
  AdaptiveConcurrencyLimiter,
  computeFullJitterBackoffMs,
  parseRetryAfterMs,
} from "../../../../platform/core/httpResilience.js";
import {
  classifyProviderNodeFailure,
  type ProviderPoolNode,
  selectLeastUtilizedProvider,
} from "../../../../platform/core/providerPool.js";
import { classifyVideoProviderFailure, VideoGenExecutionError } from "./videoGenRegistry.js";

type PollDelay = { retryAfter?: string | null; retryAfterMs?: number };

export type DiffusionBatchSubmitResult<T> = ({ providerJobId: string } & PollDelay) | { result: T };

export type DiffusionBatchPollResult<T> =
  | ({ status: "queued" | "running" } & PollDelay)
  | { status: "succeeded"; result: T }
  | { status: "failed"; error: unknown };

export type DiffusionBatchFinalizeInput<TSubmitResult, TPollResult> =
  | { source: "submit"; result: TSubmitResult }
  | { source: "poll"; result: TPollResult; providerJobId: string };

export type DiffusionBatchOutcome<T> =
  | { key: string; ok: true; result: T }
  | { key: string; ok: false; error: unknown };

export interface DiffusionBatchProviderContext {
  providerId?: string;
}

export interface DiffusionBatchFailoverEvent {
  key: string;
  fromProviderId: string;
  toProviderId: string;
  reason: string;
  stage: "submit" | "poll" | "finalize";
}

export interface DiffusionBatchProviderPoolOptions<TItem> {
  providers: readonly ProviderPoolNode[];
  /** When set, normal scheduling strictly pins to this provider until it degrades/fails over. */
  strictPrimaryId?: string;
  canAssign?: (item: TItem, providerId: string) => boolean;
  isFailoverEligible?: (error: unknown, stage: "submit" | "poll" | "finalize") => boolean;
  onAttempt?: (item: TItem, providerId: string) => void;
  onSuccess?: (item: TItem, providerId: string) => void;
  onFailure?: (item: TItem, providerId: string, error: unknown, degraded: boolean) => void;
  onFailover?: (event: DiffusionBatchFailoverEvent) => void;
  onBeforeRequeue?: (
    item: TItem,
    fromProviderId: string,
    stage: "submit" | "poll" | "finalize",
  ) => void;
  onNodeDegraded?: (providerId: string, reason: string) => void;
}

export interface ThreeStageDiffusionBatchOptions<TItem, TSubmitResult, TPollResult, TDoneResult> {
  items: readonly TItem[];
  getItemKey: (item: TItem) => string;
  getDependsOnKey: (item: TItem) => string | undefined;
  maxConcurrency: number;
  pollIntervalMs: number;
  signal?: AbortSignal;
  providerPool?: DiffusionBatchProviderPoolOptions<TItem>;
  submit: (
    item: TItem,
    options: {
      poll: false;
      signal?: AbortSignal;
      dependency?: TDoneResult;
      providerId?: string;
    },
  ) => Promise<DiffusionBatchSubmitResult<TSubmitResult>>;
  poll: (
    item: TItem,
    providerJobId: string,
    signal?: AbortSignal,
    context?: DiffusionBatchProviderContext,
  ) => Promise<DiffusionBatchPollResult<TPollResult>>;
  finalize: (
    item: TItem,
    generated: DiffusionBatchFinalizeInput<TSubmitResult, TPollResult>,
    signal?: AbortSignal,
    context?: DiffusionBatchProviderContext,
  ) => Promise<TDoneResult>;
  verify?: (item: TItem, result: TDoneResult, signal?: AbortSignal) => Promise<void> | void;
}

function getRetryAfterMs(hint: PollDelay): number | undefined {
  const { retryAfterMs } = hint;
  return retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
    ? retryAfterMs
    : parseRetryAfterMs(hint.retryAfter);
}

function getFailureInfo(error: unknown) {
  const failure = error as
    | {
        message?: string;
        status?: number;
        statusCode?: number;
        code?: string;
        providerJobId?: string;
        needsReconcile?: boolean;
        timedOut?: boolean;
        headers?: { get(name: string): string | null };
        details?: VideoGenExecutionError["details"] & {
          providerJobId?: string;
        };
      }
    | undefined;
  const message = typeof error === "string" ? error : (failure?.message ?? "");
  const code = failure?.details?.errorCode ?? failure?.code;
  const upstreamStalled =
    code === "UPSTREAM_QUEUE_STALLED" ||
    code === "UPSTREAM_RUNNING_STALLED" ||
    /\bUPSTREAM_(?:QUEUE|RUNNING)_STALLED\b/i.test(message);
  const rateLimited =
    code === "RATE_LIMITED" ||
    failure?.status === 429 ||
    failure?.statusCode === 429 ||
    /\b(?:HTTP\s+429|RATE_LIMITED)\b/i.test(message);
  const providerJobId =
    failure?.providerJobId || failure?.details?.providerJobId || failure?.details?.jobId;
  const providerStatus = failure?.details?.providerStatus;
  const classified = classifyVideoProviderFailure({
    errorMessage: message,
    operationKind: "submit",
  });
  const reconcile = failure?.needsReconcile ?? failure?.details?.needsReconcile;
  const connectionRejected =
    /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b/i.test(code ?? message);
  const ambiguous =
    failure?.needsReconcile === true ||
    failure?.details?.needsReconcile === true ||
    failure?.timedOut === true ||
    providerStatus === "queued" ||
    providerStatus === "running" ||
    code === "TIMEOUT" ||
    code === "UNKNOWN_SUBMIT_STATE" ||
    upstreamStalled ||
    classified.code === "TIMEOUT" ||
    /\b(?:timeout|UNKNOWN_SUBMIT_STATE|needsReconcile)\b/i.test(message);
  return {
    message,
    details: failure?.details,
    providerJobId,
    ambiguous,
    definitelyNotAccepted:
      !providerJobId &&
      !ambiguous &&
      (reconcile === false ||
        connectionRejected ||
        rateLimited ||
        code === "AUTH_ERROR" ||
        code === "QUOTA_EXHAUSTED" ||
        classified.code === "AUTH_ERROR" ||
        classified.code === "QUOTA_EXHAUSTED"),
    congestion: upstreamStalled || rateLimited,
    retryableOnPoll: !ambiguous && (failure?.details?.retryableOnPoll ?? rateLimited),
    retryAfterMs: getRetryAfterMs({
      retryAfterMs: (failure?.details?.retryAfterSec ?? NaN) * 1000,
      retryAfter: failure?.headers?.get?.("retry-after"),
    }),
  };
}

function reconciliationError(
  failure: ReturnType<typeof getFailureInfo>,
  providerId?: string,
  providerJobId?: string,
): VideoGenExecutionError {
  const { message, details, providerJobId: knownJobId } = failure;
  const reason = message || "Upstream job state is unknown.";
  return new VideoGenExecutionError(`${reason} Check diffusion_status before retrying.`, {
    ...details,
    providerId: details?.providerId ?? providerId,
    jobId: providerJobId ?? knownJobId,
    needsReconcile: true,
    retryable: false,
    retryableOnSubmit: false,
    retryableOnPoll: false,
  });
}

/**
 * Run one provider's batch. Dependencies receive the finalized, verified result of their parent.
 * The poll callback reports terminal provider failures. The signal bounds the lifetime of the batch.
 */
export async function runThreeStageDiffusionBatch<TItem, TSubmitResult, TPollResult, TDoneResult>(
  options: ThreeStageDiffusionBatchOptions<TItem, TSubmitResult, TPollResult, TDoneResult>,
): Promise<DiffusionBatchOutcome<TDoneResult>[]> {
  const { signal, maxConcurrency, pollIntervalMs, providerPool } = options;
  signal?.throwIfAborted();
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new RangeError("pollIntervalMs must be positive and finite.");
  }
  const limiter = new AdaptiveConcurrencyLimiter({
    initialLimit: maxConcurrency,
    maxLimit: maxConcurrency,
  });

  interface PoolNodeRuntime {
    node: ProviderPoolNode;
    limiter: AdaptiveConcurrencyLimiter;
    submitting: number;
    remoteJobs: number;
    submitAfter: number;
    degraded: boolean;
    degradedReason?: string;
    consecutiveRateLimits: number;
  }
  const poolNodes = providerPool?.providers ?? [];
  const nodeRuntimes = new Map<string, PoolNodeRuntime>();
  for (const node of poolNodes) {
    const cap = Math.max(1, node.maxConcurrency);
    nodeRuntimes.set(node.id, {
      node: { ...node, maxConcurrency: cap },
      limiter: new AdaptiveConcurrencyLimiter({
        initialLimit: cap,
        maxLimit: cap,
      }),
      submitting: 0,
      remoteJobs: 0,
      submitAfter: 0,
      degraded: false,
      consecutiveRateLimits: 0,
    });
  }

  type Generated = DiffusionBatchFinalizeInput<TSubmitResult, TPollResult>;
  type State =
    | { stage: "waiting" | "submitting" | "polling" | "finalizing" }
    | {
        stage: "active";
        jobId: string;
        nextPollAt: number;
        attempt: number;
        status?: "queued" | "running";
      }
    | { stage: "generated"; generated: Generated }
    | { stage: "done"; outcome: DiffusionBatchOutcome<TDoneResult> };
  interface Entry {
    key: string;
    item: TItem;
    dependsOn?: string;
    state: State;
    assignedProviderId?: string;
    triedProviders: Set<string>;
    lastError?: unknown;
  }
  const entries: Entry[] = options.items.map((item) => ({
    item,
    key: options.getItemKey(item),
    dependsOn: options.getDependsOnKey(item),
    state: { stage: "waiting" },
    triedProviders: new Set<string>(),
  }));
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  if (byKey.size !== entries.length) throw new Error("Diffusion batch item keys must be unique.");

  const checked = new Set<string>();
  for (const entry of entries) {
    const chain = new Set<string>();
    let current: Entry | undefined = entry;
    while (current && !checked.has(current.key)) {
      if (chain.has(current.key))
        throw new Error(`Circular diffusion dependency at '${current.key}'.`);
      chain.add(current.key);
      current = current.dependsOn === undefined ? undefined : byKey.get(current.dependsOn);
    }
    for (const key of chain) checked.add(key);
  }

  let submitting = 0;
  let remoteJobs = 0;
  let finalizing = 0;
  let finished = 0;
  let submitAfter = 0;
  let changed = false;
  let wake: (() => void) | undefined;

  function notify(): void {
    changed = true;
    wake?.();
  }

  function finish(entry: Entry, outcome: DiffusionBatchOutcome<TDoneResult>): void {
    entry.state = { stage: "done", outcome };
    finished++;
    notify();
  }

  function fail(entry: Entry, error: unknown): void {
    finish(entry, { key: entry.key, ok: false, error });
  }

  function getEligibleNodes(entry: Entry): ProviderPoolNode[] {
    if (!providerPool || poolNodes.length === 0) return [];
    const base = poolNodes.filter(
      (node) =>
        !entry.triedProviders.has(node.id) &&
        (!providerPool.canAssign || providerPool.canAssign(entry.item, node.id)),
    );
    const strictId = providerPool.strictPrimaryId;
    if (strictId) {
      const strictRuntime = nodeRuntimes.get(strictId);
      if (
        strictRuntime &&
        !strictRuntime.degraded &&
        !entry.triedProviders.has(strictId) &&
        base.some((node) => node.id === strictId)
      ) {
        return base.filter((node) => node.id === strictId);
      }
    }
    return base;
  }

  function noteCongestion(failure: ReturnType<typeof getFailureInfo>, providerId?: string): void {
    if (!failure.congestion) return;
    if (providerId) {
      const rt = nodeRuntimes.get(providerId);
      if (rt) {
        rt.limiter.recordCongestion();
        rt.submitAfter = Math.max(rt.submitAfter, Date.now() + (failure.retryAfterMs ?? 0));
        return;
      }
    }
    limiter.recordCongestion();
    submitAfter = Math.max(submitAfter, Date.now() + (failure.retryAfterMs ?? 0));
  }

  function tryHandlePooledFailure(
    entry: Entry,
    providerId: string | undefined,
    stage: "submit" | "poll" | "finalize",
    error: unknown,
    failure: ReturnType<typeof getFailureInfo>,
  ): boolean {
    if (!providerPool || !providerId) return false;
    const rt = nodeRuntimes.get(providerId);
    if (!rt) return false;
    const nodeFailure = classifyProviderNodeFailure(error);
    entry.lastError = error;

    let trippedNow = false;
    if (nodeFailure.isNodeFailure) {
      if (nodeFailure.isHardOutage || !nodeFailure.isRateLimited) {
        if (!rt.degraded) {
          rt.degraded = true;
          rt.degradedReason = nodeFailure.reason;
          trippedNow = true;
        }
      } else {
        rt.consecutiveRateLimits += 1;
        if (rt.consecutiveRateLimits >= 2 && !rt.degraded) {
          rt.degraded = true;
          rt.degradedReason = nodeFailure.reason;
          trippedNow = true;
        }
      }
    }
    providerPool.onFailure?.(entry.item, providerId, error, rt.degraded);
    if (trippedNow) providerPool.onNodeDegraded?.(providerId, nodeFailure.reason);

    // A successful submission or any later stage may already have incurred a charge.
    if (stage !== "submit" || !failure.definitelyNotAccepted) return false;
    const eligibleForFailover = providerPool.isFailoverEligible
      ? providerPool.isFailoverEligible(error, stage)
      : nodeFailure.isNodeFailure;
    entry.triedProviders.add(providerId);
    if (!eligibleForFailover) return false;

    const peer = selectLeastUtilizedProvider(
      poolNodes.filter(
        (node) =>
          !entry.triedProviders.has(node.id) &&
          (!providerPool.canAssign || providerPool.canAssign(entry.item, node.id)),
      ),
      {
        getInFlight: (id) => {
          const peerRt = nodeRuntimes.get(id);
          return peerRt ? peerRt.submitting + peerRt.remoteJobs : 0;
        },
        isDegraded: (id) => nodeRuntimes.get(id)?.degraded === true,
        requireCapacity: false,
      },
    );
    if (!peer) return false;

    providerPool.onFailover?.({
      key: entry.key,
      fromProviderId: providerId,
      toProviderId: peer.id,
      reason: nodeFailure.reason,
      stage,
    });
    providerPool.onBeforeRequeue?.(entry.item, providerId, stage);
    entry.assignedProviderId = undefined;
    entry.state = { stage: "waiting" };
    notify();
    return true;
  }

  function pollDelay(attempt: number, retryAfterMs: number | undefined): number {
    const floorMs = Math.max(1, Math.floor(pollIntervalMs / 2));
    return Math.max(
      retryAfterMs ?? 0,
      floorMs +
        computeFullJitterBackoffMs(attempt, {
          baseMs: pollIntervalMs,
          maxMs: Math.max(8_000, pollIntervalMs) - floorMs,
        }),
    );
  }

  async function submitEntry(
    entry: Entry,
    dependency: TDoneResult | undefined,
    providerId?: string,
  ): Promise<void> {
    entry.state = { stage: "submitting" };
    entry.assignedProviderId = providerId;
    submitting++;
    const rt = providerId ? nodeRuntimes.get(providerId) : undefined;
    if (rt) rt.submitting++;
    const activeLimiter = rt?.limiter ?? limiter;
    let release: (() => void) | undefined;
    let acceptedJobId: string | undefined;
    try {
      release = await activeLimiter.acquire(signal);
      signal?.throwIfAborted();
      if (providerId) providerPool?.onAttempt?.(entry.item, providerId);
      const submitted = await options.submit(entry.item, {
        poll: false,
        signal,
        dependency,
        ...(providerId ? { providerId } : {}),
      });
      if ("providerJobId" in submitted) {
        acceptedJobId = submitted.providerJobId;
        const nextPollAt = Date.now() + pollDelay(0, getRetryAfterMs(submitted));
        remoteJobs++;
        if (rt) rt.remoteJobs++;
        entry.state = {
          stage: "active",
          jobId: acceptedJobId,
          attempt: 0,
          nextPollAt,
        };
      } else {
        entry.state = {
          stage: "generated",
          generated: { source: "submit", result: submitted.result },
        };
      }
    } catch (error) {
      const failure = getFailureInfo(error);
      noteCongestion(failure, providerId);
      if (
        !acceptedJobId &&
        !signal?.aborted &&
        tryHandlePooledFailure(entry, providerId, "submit", error, failure)
      ) {
        return;
      }
      const ambiguous =
        failure.ambiguous ||
        !!acceptedJobId ||
        !!failure.providerJobId ||
        (!failure.definitelyNotAccepted && classifyProviderNodeFailure(error).isNodeFailure);
      fail(
        entry,
        ambiguous && !signal?.aborted
          ? reconciliationError(failure, providerId, acceptedJobId)
          : error,
      );
    } finally {
      release?.();
      submitting--;
      if (rt) rt.submitting--;
      notify();
    }
  }

  async function pollEntry(
    entry: Entry,
    active: Extract<State, { stage: "active" }>,
  ): Promise<void> {
    const providerId = entry.assignedProviderId;
    const rt = providerId ? nodeRuntimes.get(providerId) : undefined;
    entry.state = { stage: "polling" };
    try {
      const result = await options.poll(
        entry.item,
        active.jobId,
        signal,
        providerId ? { providerId } : undefined,
      );
      if (result.status === "succeeded") {
        remoteJobs--;
        if (rt) rt.remoteJobs--;
        entry.state = {
          stage: "generated",
          generated: {
            source: "poll",
            result: result.result,
            providerJobId: active.jobId,
          },
        };
      } else if (result.status === "failed") {
        remoteJobs--;
        if (rt) rt.remoteJobs--;
        const failure = getFailureInfo(result.error);
        noteCongestion(failure, providerId);
        if (!signal?.aborted) {
          tryHandlePooledFailure(entry, providerId, "poll", result.error, failure);
        }
        fail(
          entry,
          failure.ambiguous ? reconciliationError(failure, providerId, active.jobId) : result.error,
        );
      } else {
        const attempt = result.status === active.status ? active.attempt + 1 : 0;
        entry.state = {
          ...active,
          attempt,
          status: result.status,
          nextPollAt: Date.now() + pollDelay(attempt, getRetryAfterMs(result)),
        };
      }
    } catch (error) {
      const failure = getFailureInfo(error);
      noteCongestion(failure, providerId);
      if (failure.retryableOnPoll && !signal?.aborted) {
        const attempt = active.attempt + 1;
        entry.state = {
          ...active,
          attempt,
          nextPollAt: Date.now() + pollDelay(attempt, failure.retryAfterMs),
        };
      } else {
        remoteJobs--;
        if (rt) rt.remoteJobs--;
        if (!signal?.aborted) {
          tryHandlePooledFailure(entry, providerId, "poll", error, failure);
        }
        fail(entry, reconciliationError(failure, providerId, active.jobId));
      }
    } finally {
      notify();
    }
  }

  async function finalizeEntry(entry: Entry, generated: Generated): Promise<void> {
    const providerId = entry.assignedProviderId;
    const rt = providerId ? nodeRuntimes.get(providerId) : undefined;
    entry.state = { stage: "finalizing" };
    finalizing++;
    try {
      const result = await options.finalize(
        entry.item,
        generated,
        signal,
        providerId ? { providerId } : undefined,
      );
      signal?.throwIfAborted();
      await options.verify?.(entry.item, result, signal);
      signal?.throwIfAborted();
      if (rt) {
        rt.limiter.recordSuccess();
        rt.consecutiveRateLimits = 0;
      } else {
        limiter.recordSuccess();
      }
      if (providerId) providerPool?.onSuccess?.(entry.item, providerId);
      finish(entry, { key: entry.key, ok: true, result });
    } catch (error) {
      const failure = getFailureInfo(error);
      noteCongestion(failure, providerId);
      if (!signal?.aborted) {
        tryHandlePooledFailure(entry, providerId, "finalize", error, failure);
      }
      fail(
        entry,
        failure.ambiguous
          ? reconciliationError(
              failure,
              providerId,
              generated.source === "poll" ? generated.providerJobId : undefined,
            )
          : error,
      );
    } finally {
      finalizing--;
      notify();
    }
  }

  while (finished < entries.length) {
    signal?.throwIfAborted();
    const now = Date.now();
    let nextWakeAt = Infinity;
    changed = false;
    for (const entry of entries) {
      signal?.throwIfAborted();
      const state = entry.state;
      if (state.stage === "active") {
        if (state.nextPollAt <= now) void pollEntry(entry, state);
        else nextWakeAt = Math.min(nextWakeAt, state.nextPollAt);
      } else if (state.stage === "generated" && finalizing < maxConcurrency) {
        void finalizeEntry(entry, state.generated);
      } else if (state.stage === "waiting") {
        const parent = entry.dependsOn === undefined ? undefined : byKey.get(entry.dependsOn);
        const outcome = parent?.state.stage === "done" ? parent.state.outcome : undefined;
        if (entry.dependsOn !== undefined && (!parent || outcome?.ok === false)) {
          fail(
            entry,
            new Error(
              `Dependency '${entry.dependsOn}' has no successful result for '${entry.key}'.`,
            ),
          );
        } else if (!parent || outcome?.ok) {
          if (providerPool && poolNodes.length > 0) {
            const eligible = getEligibleNodes(entry);
            const healthyEligible = eligible.filter((n) => !nodeRuntimes.get(n.id)?.degraded);
            if (healthyEligible.length === 0) {
              fail(
                entry,
                entry.lastError ??
                  new Error(`No healthy provider left in pool for '${entry.key}'.`),
              );
            } else if (remoteJobs + submitting < maxConcurrency) {
              const readyNow = healthyEligible.filter((n) => {
                const rt = nodeRuntimes.get(n.id)!;
                return (
                  rt.submitAfter <= now &&
                  rt.submitting < rt.limiter.limit &&
                  rt.remoteJobs + rt.submitting < rt.node.maxConcurrency
                );
              });
              if (readyNow.length > 0) {
                const chosen = selectLeastUtilizedProvider(readyNow, {
                  getInFlight: (id) => {
                    const rt = nodeRuntimes.get(id)!;
                    return rt.submitting + rt.remoteJobs;
                  },
                  isDegraded: (id) => nodeRuntimes.get(id)?.degraded === true,
                });
                if (chosen) {
                  void submitEntry(entry, outcome?.ok ? outcome.result : undefined, chosen.id);
                }
              } else {
                const soonest = Math.min(
                  ...healthyEligible
                    .map((n) => nodeRuntimes.get(n.id)!.submitAfter)
                    .filter((ts) => ts > now),
                );
                if (Number.isFinite(soonest)) nextWakeAt = Math.min(nextWakeAt, soonest);
              }
            }
          } else if (
            submitting < limiter.limit &&
            // Submitting jobs reserve remote capacity until their response identifies an immediate result.
            remoteJobs + submitting < maxConcurrency
          ) {
            if (submitAfter > now) nextWakeAt = Math.min(nextWakeAt, submitAfter);
            else void submitEntry(entry, outcome?.ok ? outcome.result : undefined);
          }
        }
      }
    }

    // A synchronous callback failure can make work ready before the coordinator starts waiting.
    if (changed) continue;
    await new Promise<void>((resolve) => {
      const resume = () => {
        wake = undefined;
        clearTimeout(timer);
        signal?.removeEventListener("abort", resume);
        resolve();
      };
      const timer = Number.isFinite(nextWakeAt)
        ? setTimeout(resume, Math.min(2_147_483_647, Math.max(0, nextWakeAt - Date.now())))
        : undefined;
      wake = resume;
      signal?.addEventListener("abort", resume, { once: true });
      if (signal?.aborted) resume();
    });
  }

  signal?.throwIfAborted();
  return entries.map((entry) => (entry.state as Extract<State, { stage: "done" }>).outcome);
}
