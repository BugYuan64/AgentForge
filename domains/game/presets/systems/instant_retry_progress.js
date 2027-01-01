// SPDX-License-Identifier: MIT

/** The injected clock, when used, shares a time origin with explicit nowMs values. */
export function createInstantRetryTracker(options = {}) {
  const { maxRetryBudgetMs = 1000, clock = () => globalThis.performance.now() } = options;
  const clampRatio = (ratio) => (Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0);
  let attempt = 0;
  let progress = 0;
  let bestProgress = 0;
  let bestBeforeAttempt = 0;
  let lastFailProgress = 0;
  let nearMissRatio = 0;
  let lastRetryDurationMs = null;
  let withinRetryBudget = null;
  let attemptStartedAtMs = null;
  let failedAtMs = null;
  let resetting = false;

  function snapshot() {
    return {
      attempt,
      progress,
      bestProgress,
      lastFailProgress,
      nearMissRatio,
      lastRetryDurationMs,
      withinRetryBudget,
      attemptStartedAtMs,
    };
  }

  function startAttempt(nowMs) {
    attempt += 1;
    progress = 0;
    bestBeforeAttempt = bestProgress;
    attemptStartedAtMs = nowMs;
    failedAtMs = null;
    return snapshot();
  }

  function updateProgress(ratio) {
    progress = clampRatio(ratio);
    bestProgress = Math.max(bestProgress, progress);
  }

  return {
    beginAttempt(nowMs = clock()) {
      return resetting ? snapshot() : startAttempt(nowMs);
    },
    updateProgress(ratio) {
      if (!resetting && failedAtMs === null) updateProgress(ratio);
      return snapshot();
    },
    recordFailure(progressRatio, nowMs = clock()) {
      if (resetting || failedAtMs !== null) return snapshot();
      updateProgress(progressRatio);
      failedAtMs = nowMs;
      lastFailProgress = progress;
      // On a first attempt, the finish line is the comparison target.
      nearMissRatio = Math.min(1, progress / (bestBeforeAttempt || 1));
      return snapshot();
    },
    triggerInstantRetry(resetCallback, nowMs = clock()) {
      if (resetting) return snapshot();
      const resetStartedAtMs = clock();
      resetting = true;
      try {
        const result = resetCallback();
        if (typeof result?.then === "function") {
          throw new TypeError("Instant retry requires a synchronous reset callback");
        }
        const resetDurationMs = Math.max(0, clock() - resetStartedAtMs);
        lastRetryDurationMs = Math.max(0, nowMs - (failedAtMs ?? nowMs)) + resetDurationMs;
        withinRetryBudget = lastRetryDurationMs < maxRetryBudgetMs;
        return startAttempt(nowMs + resetDurationMs);
      } finally {
        resetting = false;
      }
    },
    snapshot,
  };
}
