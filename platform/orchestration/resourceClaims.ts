import type { ExecutorLease, ResourceClaim } from "../contracts/index.js";
import type { PlatformStore } from "../core/store.js";

const DEFAULT_LEASE_TTL_SEC = 60;

export class ResourceClaimManager {
  private readonly executorLimits = new Map<string, number>();

  /**
   * Underlying executors are pure resources with no theoretical concurrency cap by default.
   * Concurrency limits are enforced only when explicitly configured (e.g. role-level or caller-specified quotas).
   */
  constructor(
    private readonly store: PlatformStore,
    private readonly defaultExecutorLimits: Record<string, number> = {},
  ) {}

  setExecutorLimit(executorId: string, maxConcurrency: number): void {
    this.executorLimits.set(executorId, maxConcurrency);
  }

  getExecutorLimit(executorId: string): number | undefined {
    const defaultLimit = Object.hasOwn(this.defaultExecutorLimits, executorId)
      ? this.defaultExecutorLimits[executorId]
      : undefined;
    return this.executorLimits.get(executorId) ?? defaultLimit;
  }

  tryAcquireForAttempt(input: {
    projectId: string;
    taskId: string;
    attemptId: string;
    ownerId: string;
    claimKeys: string[];
    executorId: string;
    maxConcurrency?: number;
    ttlSec?: number;
    nowMs?: number;
  }): ReturnType<PlatformStore["tryAcquireTaskExecutionLeases"]> {
    return this.store.transaction(() => {
      const result = this.store.tryAcquireTaskExecutionLeases({
        ...input,
        maxConcurrency: input.maxConcurrency ?? this.getExecutorLimit(input.executorId),
        ttlSec: input.ttlSec ?? DEFAULT_LEASE_TTL_SEC,
      });
      if (result.acquired) {
        this.store.appendPlatformEvent({
          projectId: input.projectId,
          taskId: input.taskId,
          attemptId: input.attemptId,
          type: "claim.acquired",
          payload: {
            ownerId: input.ownerId,
            claimKeys: result.claims.map(({ claimKey }) => claimKey),
            executorId: input.executorId,
            leaseId: result.executorLease.leaseId,
          },
        });
      }
      return result;
    });
  }

  renewAttempt(
    attemptId: string,
    ownerId: string,
    ttlSec = DEFAULT_LEASE_TTL_SEC,
    nowMs?: number,
  ): { renewedClaims: number; renewedExecutorLeases: number } {
    return this.store.renewAttemptLeases(attemptId, ownerId, ttlSec, nowMs);
  }

  releaseAttempt(
    attemptId: string,
    ownerId?: string,
  ): { releasedClaims: number; releasedExecutorLeases: number } {
    return this.store.transaction(() => {
      const attempt = this.store.getAttempt(attemptId);
      const matches = (lease: ResourceClaim | ExecutorLease) =>
        lease.attemptId === attemptId && (ownerId === undefined || lease.ownerId === ownerId);
      const context =
        attempt ??
        this.store.listExecutorLeases().find(matches) ??
        this.store.listResourceClaims().find(matches);
      const released = this.store.releaseAttemptLeases(attemptId, ownerId);
      if (context && (released.releasedClaims > 0 || released.releasedExecutorLeases > 0)) {
        this.store.appendPlatformEvent({
          projectId: context.projectId,
          planId: attempt?.planId,
          taskId: context.taskId,
          attemptId,
          type: "claim.released",
          payload: { ownerId, ...released },
        });
      }
      return released;
    });
  }

  reapExpired(nowMs?: number): {
    expiredAttemptIds: string[];
    removedClaims: number;
    removedExecutorLeases: number;
  } {
    return this.store.reapExpiredLeases(nowMs);
  }

  listActiveClaims(projectId?: string): ResourceClaim[] {
    const now = new Date().toISOString();
    return this.store.listResourceClaims(projectId).filter(({ expiresAt }) => expiresAt > now);
  }

  listActiveExecutorLeases(executorId?: string): ExecutorLease[] {
    const now = new Date().toISOString();
    return this.store.listExecutorLeases(executorId).filter(({ expiresAt }) => expiresAt > now);
  }
}
