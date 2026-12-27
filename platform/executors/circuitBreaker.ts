export type UpstreamFailureKind = "http_403_auth" | "http_429_rate_limit" | "transient" | "other";

export interface UpstreamFailureClassification {
  kind: UpstreamFailureKind;
  shouldTripCircuit: boolean;
  cooldownMs: number;
  reason: string;
}

export interface CircuitCheckResult {
  open: boolean;
  key: string;
  kind?: UpstreamFailureKind;
  reason?: string;
  cooldownUntil?: string;
  remainingMs?: number;
}

export interface CircuitRecord {
  key: string;
  executorId: string;
  model?: string;
  kind: UpstreamFailureKind;
  reason: string;
  openedAt: number;
  cooldownUntil: number;
  failureCount: number;
}

const HTTP_403_PATTERN =
  /\b(?:http\s*403|status\s*403|403\s+forbidden|client_not_allowed|forbidden:\s*[^\n]*client)\b/i;
const HTTP_429_PATTERN =
  /\b(?:http\s*429|status\s*429|429\s+too\s+many\s+requests|rate[_\s-]?limit(?:ed|exceeded)?|quota[_\s-]?exceeded|resource_exhausted|insufficient_quota)\b/i;

export function classifyUpstreamWorkerFailure(errorText: string): UpstreamFailureClassification {
  const normalized = errorText.trim();
  if (/\bUPSTREAM_STREAM_ERROR\b|consecutive upstream error_message/i.test(normalized)) {
    return {
      kind: "transient",
      shouldTripCircuit: true,
      cooldownMs: 45_000,
      reason: "Upstream reasoning stream emitted consecutive internal errors",
    };
  }
  if (HTTP_403_PATTERN.test(normalized)) {
    return {
      kind: "http_403_auth",
      shouldTripCircuit: true,
      cooldownMs: 300_000,
      reason: "Upstream rejected worker client or credentials with HTTP 403",
    };
  }
  if (HTTP_429_PATTERN.test(normalized)) {
    return {
      kind: "http_429_rate_limit",
      shouldTripCircuit: true,
      cooldownMs: 60_000,
      reason: "Upstream rate-limited or exhausted worker quota with HTTP 429",
    };
  }
  if (/\b(?:http\s*50[234]|status\s*50[234]|econnreset|etimedout|timed out)\b/i.test(normalized)) {
    return {
      kind: "transient",
      shouldTripCircuit: false,
      cooldownMs: 0,
      reason: "Transient upstream or timeout error",
    };
  }
  return {
    kind: "other",
    shouldTripCircuit: false,
    cooldownMs: 0,
    reason: "Non-circuit-breaking worker failure",
  };
}

/**
 * In-memory per-(executorId, model) circuit breaker that prevents blind retries on
 * upstream stream failures, HTTP 403 client rejections, and HTTP 429 rate-limit/quota stalls,
 * enabling instant fallback routing.
 */
export class WorkerCircuitBreaker {
  private readonly openCircuits = new Map<string, CircuitRecord>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  key(executorId: string, model?: string): string {
    const cleanModel = model?.trim().toLowerCase();
    return cleanModel && cleanModel !== "inherit" ? `${executorId}::${cleanModel}` : executorId;
  }

  check(executorId: string, model?: string): CircuitCheckResult {
    const now = this.now();
    const keys = [this.key(executorId, model)];
    if (keys[0] !== executorId) keys.push(executorId);
    for (const k of keys) {
      const record = this.openCircuits.get(k);
      if (!record) continue;
      if (record.cooldownUntil <= now) {
        this.openCircuits.delete(k);
        continue;
      }
      return {
        open: true,
        key: k,
        kind: record.kind,
        reason: record.reason,
        cooldownUntil: new Date(record.cooldownUntil).toISOString(),
        remainingMs: record.cooldownUntil - now,
      };
    }
    return { open: false, key: keys[0]! };
  }

  recordFailure(
    executorId: string,
    errorText: string,
    model?: string,
    cooldownOverrideMs?: number,
  ): { tripped: boolean; classification: UpstreamFailureClassification; record?: CircuitRecord } {
    const classification = classifyUpstreamWorkerFailure(errorText);
    if (!classification.shouldTripCircuit) {
      return { tripped: false, classification };
    }
    const now = this.now();
    const k = this.key(executorId, model);
    const existing = this.openCircuits.get(k);
    const cooldownMs = Math.max(1_000, cooldownOverrideMs ?? classification.cooldownMs);
    const record: CircuitRecord = {
      key: k,
      executorId,
      ...(model?.trim() && model.trim().toLowerCase() !== "inherit" ? { model: model.trim() } : {}),
      kind: classification.kind,
      reason: `${classification.reason}: ${errorText.trim().slice(0, 220)}`,
      openedAt: now,
      cooldownUntil: now + cooldownMs,
      failureCount: (existing?.failureCount ?? 0) + 1,
    };
    this.openCircuits.set(k, record);
    return { tripped: true, classification, record };
  }

  recordSuccess(executorId: string, model?: string): void {
    this.openCircuits.delete(this.key(executorId, model));
    this.openCircuits.delete(executorId);
  }

  snapshot(): CircuitRecord[] {
    const now = this.now();
    const active: CircuitRecord[] = [];
    for (const [k, record] of this.openCircuits.entries()) {
      if (record.cooldownUntil <= now) {
        this.openCircuits.delete(k);
      } else {
        active.push({ ...record });
      }
    }
    return active;
  }

  reset(): void {
    this.openCircuits.clear();
  }
}

export const defaultWorkerCircuitBreaker = new WorkerCircuitBreaker();
