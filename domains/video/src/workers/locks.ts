const shotConcurrency = 6;

export class ShotLockError extends Error {
  constructor(projectId: string, shotId: string) {
    super(`Shot '${projectId}:${shotId}' is already locked`);
    this.name = "ShotLockError";
  }
}

export class ShotLockManager {
  private readonly locks = new Map<string, symbol>();

  acquire(projectId: string, shotId: string): () => void {
    const key = `${projectId}:${shotId}`;
    if (this.locks.has(key)) throw new ShotLockError(projectId, shotId);
    const token = Symbol(key);
    this.locks.set(key, token);
    return () => {
      if (this.locks.get(key) === token) this.locks.delete(key);
    };
  }

  release(projectId: string, shotId: string): void {
    this.locks.delete(`${projectId}:${shotId}`);
  }
}

export class ExecutorConcurrencyGate {
  private readonly active = new Map<string, number>();
  private readonly queues = new Map<string, Array<() => void>>();

  async acquire(executorId: string, limit?: number): Promise<() => void> {
    if (limit === undefined || !Number.isFinite(limit) || limit <= 0) {
      return () => {};
    }
    const cap = Math.max(1, limit);
    const running = this.active.get(executorId) ?? 0;
    if (running >= cap) {
      await new Promise<void>((resolve) => {
        const q = this.queues.get(executorId) ?? [];
        q.push(resolve);
        this.queues.set(executorId, q);
      });
    }
    this.active.set(executorId, (this.active.get(executorId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const nextCount = Math.max(0, (this.active.get(executorId) ?? 1) - 1);
      if (nextCount === 0) this.active.delete(executorId);
      else this.active.set(executorId, nextCount);
      const q = this.queues.get(executorId);
      const wake = q?.shift();
      if (q && q.length === 0) this.queues.delete(executorId);
      wake?.();
    };
  }
}

// Pipelines and individual reruns share locks & per-executor concurrency caps in this process.
export const shotLocks = new ShotLockManager();
export const executorGate = new ExecutorConcurrencyGate();

export async function runLimited<T>(
  items: T[],
  work: (item: T, slotIndex: number) => Promise<void>,
  concurrency = shotConcurrency,
): Promise<void> {
  const queue = items.values();
  let failure: { error: unknown } | undefined;
  await Promise.all(
    Array.from(
      { length: Math.min(items.length, Math.max(1, concurrency)) },
      async (_, slotIndex) => {
        while (!failure) {
          const next = queue.next();
          if (next.done) return;
          try {
            await work(next.value, slotIndex);
          } catch (error) {
            failure ??= { error };
          }
        }
      },
    ),
  );
  if (failure) throw failure.error;
}
