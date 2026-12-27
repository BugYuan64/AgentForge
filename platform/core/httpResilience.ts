const MAX_RETRY_AFTER_MS = 300_000;
const HTTP_DATE =
  /^(?:[a-z]{3}, (\d{2}) [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[a-z]+, (\d{2})-[a-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[a-z]{3} [a-z]{3} ([ \d]\d) \d{2}:\d{2}:\d{2} \d{4})$/i;

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  const value = headerValue?.trim();
  if (!value) return undefined;

  let delayMs: number;
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) {
    delayMs = Number(value) * 1000;
  } else {
    const match = HTTP_DATE.exec(value);
    if (!match) return undefined;
    // The obsolete asctime format implies GMT without naming a time zone.
    const date = new Date(match[3] ? `${value} GMT` : value);
    const day = Number(match[1] ?? match[2] ?? match[3]);
    if (date.getUTCDate() !== day) return undefined;
    delayMs = date.getTime() - nowMs;
  }
  return Number.isNaN(delayMs) ? undefined : Math.max(0, Math.min(MAX_RETRY_AFTER_MS, delayMs));
}

export function computeFullJitterBackoffMs(
  attempt: number,
  {
    baseMs = 500,
    maxMs = 30_000,
    random = Math.random,
  }: {
    baseMs?: number;
    maxMs?: number;
    random?: () => number;
  } = {},
): number {
  return Math.floor(random() * Math.min(maxMs, baseMs * 2 ** attempt));
}

/** LRU for data URLs keyed by `${fileSha256}:${maxEdge}:${quality}`. */
export class DataUrlCache {
  private readonly entries = new Map<string, { dataUrl: string; bytes: number }>();
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private totalBytes = 0;

  constructor({ maxEntries = 32, maxTotalBytes = 64 * 1024 * 1024 } = {}) {
    this.maxEntries = maxEntries;
    this.maxTotalBytes = maxTotalBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): string | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.dataUrl;
  }

  set(key: string, dataUrl: string): void {
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.totalBytes -= previous.bytes;
    }

    const bytes = Buffer.byteLength(dataUrl);
    if (this.maxEntries < 1 || bytes > this.maxTotalBytes) return;

    this.entries.set(key, { dataUrl, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const [oldestKey, oldestEntry] = this.entries.entries().next().value!;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldestEntry.bytes;
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

export class AdaptiveConcurrencyLimiter {
  private readonly minLimit: number;
  private readonly maxLimit: number;
  private readonly successStreakToIncrease: number;
  private readonly waiters = new Set<() => void>();
  private currentLimit: number;
  private active = 0;
  private successStreak = 0;

  constructor({
    initialLimit,
    minLimit = 1,
    maxLimit,
    successStreakToIncrease = 4,
  }: {
    initialLimit: number;
    minLimit?: number;
    maxLimit: number;
    successStreakToIncrease?: number;
  }) {
    if (
      ![initialLimit, minLimit, maxLimit, successStreakToIncrease].every(
        (value) => Number.isSafeInteger(value) && value >= 1,
      ) ||
      minLimit > maxLimit
    ) {
      throw new RangeError(
        "Concurrency and streak limits must be positive integers with minLimit <= maxLimit",
      );
    }
    this.minLimit = minLimit;
    this.maxLimit = maxLimit;
    this.successStreakToIncrease = successStreakToIncrease;
    this.currentLimit = Math.max(minLimit, Math.min(initialLimit, maxLimit));
  }

  get limit(): number {
    return this.currentLimit;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();

      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        this.active++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.active--;
          this.wakeWaiters();
        });
      };
      const onAbort = () => {
        this.waiters.delete(grant);
        reject(signal?.reason);
      };

      this.waiters.add(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.wakeWaiters();
    });
  }

  recordSuccess(): void {
    this.successStreak++;
    if (this.successStreak < this.successStreakToIncrease) return;
    this.successStreak = 0;
    this.currentLimit = Math.min(this.currentLimit + 1, this.maxLimit);
    this.wakeWaiters();
  }

  recordCongestion(): void {
    this.successStreak = 0;
    this.currentLimit = Math.max(this.minLimit, Math.floor(this.currentLimit / 2));
  }

  private wakeWaiters(): void {
    for (const grant of this.waiters) {
      if (this.active >= this.currentLimit) break;
      this.waiters.delete(grant);
      grant();
    }
  }
}

/**
 * Node 22 global fetch natively pools HTTP/1.1 keep-alive connections via built-in undici.
 */
export function sharedFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (!headers.has("connection")) headers.set("connection", "keep-alive");
  return fetch(url, { ...init, headers });
}
