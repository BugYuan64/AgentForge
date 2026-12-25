import type { PlatformExpertRole } from "../../contracts/expertSlots.js";

export class ExpertSlotConcurrencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpertSlotConcurrencyError";
  }
}

/**
 * Enforces strict single-instance execution (`maxConcurrency = 1`) per `(projectId, role)`
 * for platform expert roles (`director` and `visual_reviewer`).
 */
export class SingleInstanceSlotLock {
  private readonly active = new Map<string, symbol>();
  private readonly queues = new Map<string, Promise<void>>();

  acquire(projectId: string, role: PlatformExpertRole): () => void {
    const key = `${projectId}:${role}`;
    if (this.active.has(key)) {
      throw new ExpertSlotConcurrencyError(
        `Expert slot '${role}' is already locked for project '${projectId}'.`,
      );
    }
    const owner = Symbol(key);
    this.active.set(key, owner);
    return () => {
      if (this.active.get(key) === owner) this.active.delete(key);
    };
  }

  /**
   * Serializes async work on a single-instance expert slot (strict maxConcurrency=1)
   * while holding the same active slot key so overlapping direct calls still observe it locked.
   */
  async withExclusiveSlot<T>(
    projectId: string,
    role: PlatformExpertRole,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${projectId}:${role}`;
    const prev = this.queues.get(key) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const tail = prev.then(() => current);
    this.queues.set(key, tail);
    await prev;
    const releaseActive = this.acquire(projectId, role);
    try {
      return await fn();
    } finally {
      releaseActive();
      releaseQueue();
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    }
  }

  isLocked(projectId: string, role: PlatformExpertRole): boolean {
    return this.active.has(`${projectId}:${role}`);
  }

  activeKeys(): string[] {
    return [...this.active.keys()];
  }
}

export const defaultExpertSlotLock = new SingleInstanceSlotLock();
