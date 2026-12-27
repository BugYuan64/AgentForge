import {
  AdaptiveConcurrencyLimiter,
  computeFullJitterBackoffMs,
  parseRetryAfterMs,
} from "../../../../platform/core/httpResilience.js";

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

export interface ThreeStageDiffusionBatchOptions<TItem, TSubmitResult, TPollResult, TDoneResult> {
  items: readonly TItem[];
  getItemKey: (item: TItem) => string;
  getDependsOnKey: (item: TItem) => string | undefined;
  maxConcurrency: number;
  pollIntervalMs: number;
  signal?: AbortSignal;
  submit: (
    item: TItem,
    options: { poll: false; signal?: AbortSignal; dependency?: TDoneResult },
  ) => Promise<DiffusionBatchSubmitResult<TSubmitResult>>;
  poll: (
    item: TItem,
    providerJobId: string,
    signal?: AbortSignal,
  ) => Promise<DiffusionBatchPollResult<TPollResult>>;
  finalize: (
    item: TItem,
    generated: DiffusionBatchFinalizeInput<TSubmitResult, TPollResult>,
    signal?: AbortSignal,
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
        headers?: { get(name: string): string | null };
        details?: { errorCode?: string; retryableOnPoll?: boolean; retryAfterSec?: number };
      }
    | undefined;
  const message = typeof error === "string" ? error : (failure?.message ?? "");
  const code = failure?.details?.errorCode ?? failure?.code;
  const queueStalled =
    code === "UPSTREAM_QUEUE_STALLED" || /\bUPSTREAM_QUEUE_STALLED\b/i.test(message);
  const rateLimited =
    code === "RATE_LIMITED" ||
    failure?.status === 429 ||
    failure?.statusCode === 429 ||
    /\b(?:HTTP\s+429|RATE_LIMITED)\b/i.test(message);
  return {
    congestion: queueStalled || rateLimited,
    retryableOnPoll: !queueStalled && (failure?.details?.retryableOnPoll ?? rateLimited),
    retryAfterMs: getRetryAfterMs({
      retryAfterMs: (failure?.details?.retryAfterSec ?? NaN) * 1000,
      retryAfter: failure?.headers?.get?.("retry-after"),
    }),
  };
}

/**
 * Run one provider's batch. Dependencies receive the finalized, verified result of their parent.
 * The poll callback reports terminal provider failures. The signal bounds the lifetime of the batch.
 */
export async function runThreeStageDiffusionBatch<TItem, TSubmitResult, TPollResult, TDoneResult>(
  options: ThreeStageDiffusionBatchOptions<TItem, TSubmitResult, TPollResult, TDoneResult>,
): Promise<DiffusionBatchOutcome<TDoneResult>[]> {
  const { signal, maxConcurrency, pollIntervalMs } = options;
  signal?.throwIfAborted();
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new RangeError("pollIntervalMs must be positive and finite.");
  }
  const limiter = new AdaptiveConcurrencyLimiter({
    initialLimit: maxConcurrency,
    maxLimit: maxConcurrency,
  });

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
  }
  const entries: Entry[] = options.items.map((item) => ({
    item,
    key: options.getItemKey(item),
    dependsOn: options.getDependsOnKey(item),
    state: { stage: "waiting" },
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

  function noteCongestion(failure: ReturnType<typeof getFailureInfo>): void {
    if (!failure.congestion) return;
    limiter.recordCongestion();
    submitAfter = Math.max(submitAfter, Date.now() + (failure.retryAfterMs ?? 0));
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

  async function submitEntry(entry: Entry, dependency: TDoneResult | undefined): Promise<void> {
    entry.state = { stage: "submitting" };
    submitting++;
    let release: (() => void) | undefined;
    try {
      release = await limiter.acquire(signal);
      signal?.throwIfAborted();
      const submitted = await options.submit(entry.item, { poll: false, signal, dependency });
      if ("providerJobId" in submitted) remoteJobs++;
      entry.state =
        "providerJobId" in submitted
          ? {
              stage: "active",
              jobId: submitted.providerJobId,
              attempt: 0,
              nextPollAt: Date.now() + pollDelay(0, getRetryAfterMs(submitted)),
            }
          : { stage: "generated", generated: { source: "submit", result: submitted.result } };
    } catch (error) {
      noteCongestion(getFailureInfo(error));
      fail(entry, error);
    } finally {
      release?.();
      submitting--;
      notify();
    }
  }

  async function pollEntry(
    entry: Entry,
    active: Extract<State, { stage: "active" }>,
  ): Promise<void> {
    entry.state = { stage: "polling" };
    try {
      const result = await options.poll(entry.item, active.jobId, signal);
      if (result.status === "succeeded") {
        remoteJobs--;
        entry.state = {
          stage: "generated",
          generated: { source: "poll", result: result.result, providerJobId: active.jobId },
        };
      } else if (result.status === "failed") {
        remoteJobs--;
        noteCongestion(getFailureInfo(result.error));
        fail(entry, result.error);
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
      noteCongestion(failure);
      if (failure.retryableOnPoll && !signal?.aborted) {
        const attempt = active.attempt + 1;
        entry.state = {
          ...active,
          attempt,
          nextPollAt: Date.now() + pollDelay(attempt, failure.retryAfterMs),
        };
      } else {
        remoteJobs--;
        fail(entry, error);
      }
    } finally {
      notify();
    }
  }

  async function finalizeEntry(entry: Entry, generated: Generated): Promise<void> {
    entry.state = { stage: "finalizing" };
    finalizing++;
    try {
      const result = await options.finalize(entry.item, generated, signal);
      signal?.throwIfAborted();
      await options.verify?.(entry.item, result, signal);
      signal?.throwIfAborted();
      limiter.recordSuccess();
      finish(entry, { key: entry.key, ok: true, result });
    } catch (error) {
      noteCongestion(getFailureInfo(error));
      fail(entry, error);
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
        } else if (
          (!parent || outcome?.ok) &&
          submitting < limiter.limit &&
          // Submitting jobs reserve remote capacity until their response identifies an immediate result.
          remoteJobs + submitting < maxConcurrency
        ) {
          if (submitAfter > now) nextWakeAt = Math.min(nextWakeAt, submitAfter);
          else void submitEntry(entry, outcome?.ok ? outcome.result : undefined);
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
