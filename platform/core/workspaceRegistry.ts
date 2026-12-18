import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type CreationProject,
  CreationProjectSchema,
  type DomainPatchBatchResult,
  type DomainPatchConflict,
  type DomainPatchOperation,
  DomainPatchOperationSchema,
  type DomainPatchResult,
  DomainPatchResultSchema,
  type DomainWorkspaceHandler,
  EntityIdSchema,
  type WorkspaceArtifactResolver,
  type WorkspaceCommitRecord,
  type WorkspaceKind,
  WorkspaceKindSchema,
  type WorkspaceRef,
  WorkspaceRefSchema,
} from "../contracts/index.js";
import { platformShortId } from "./hash.js";
import {
  atomicWritePlatformFile,
  copyFileSafeCow,
  normalizePlatformRelativePath,
  resolveContainedPlatformPath,
} from "./paths.js";
import { PlatformLeaseLostError, PlatformNotFoundError, type PlatformStore } from "./store.js";

export function workspaceClaimKey(
  projectId: string,
  workspaceKind: WorkspaceKind,
  workspaceId: string,
): string {
  return `workspace:${workspaceKind}:${projectId}:${workspaceId}`;
}

function copyWorkspaceTree(source: string, destination: string): void {
  fs.mkdirSync(destination, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    const from = path.join(source, name);
    const to = path.join(destination, name);
    const stat = fs.lstatSync(from);
    if (stat.isDirectory()) copyWorkspaceTree(from, to);
    else if (stat.isFile()) copyFileSafeCow(from, to);
    else throw new Error(`Unsupported workspace snapshot entry '${from}'`);
  }
}

function backupDirectory(commitId: string): string {
  return `workspace-backups/${EntityIdSchema.parse(commitId)}`;
}

function resolveWorkspaceRoot(dataRoot: string, rootRelativePath: string): string {
  const normalized = normalizePlatformRelativePath(rootRelativePath);
  const root = resolveContainedPlatformPath(dataRoot, normalized);
  const relative = path.relative(fs.realpathSync(dataRoot), root);
  const topLevel = relative.split(path.sep)[0]?.toLowerCase();
  if (!relative || topLevel === "workspace-backups" || topLevel === "workspace-candidates") {
    throw new Error(`Invalid workspace root '${rootRelativePath}'`);
  }
  return root;
}

export function snapshotWorkspaceDirectory(
  dataRoot: string,
  commitId: string,
  workspaceKind: WorkspaceKind,
  workspaceId: string,
  rootRelativePath: string,
): string {
  const kind = WorkspaceKindSchema.parse(workspaceKind);
  const id = EntityIdSchema.parse(workspaceId);
  const backupRelativePath = `${backupDirectory(commitId)}/${kind}__${id}`;
  const source = resolveWorkspaceRoot(dataRoot, rootRelativePath);
  const backup = resolveContainedPlatformPath(dataRoot, backupRelativePath);
  const stat = fs.lstatSync(source, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`Expected a workspace directory '${source}'`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.mkdirSync(backup);
  if (stat) copyWorkspaceTree(source, path.join(backup, "files"));
  fs.writeFileSync(
    path.join(backup, "snapshot.json"),
    JSON.stringify({ rootRelativePath, existed: Boolean(stat) }),
  );
  return backupRelativePath;
}

export function restoreWorkspaceDirectory(dataRoot: string, backupRelativePath: string): void {
  const backupPath = normalizePlatformRelativePath(backupRelativePath);
  if (backupPath.split("/").length !== 3 || !backupPath.startsWith("workspace-backups/")) {
    throw new Error(`Invalid workspace backup path '${backupRelativePath}'`);
  }
  const snapshotFile = resolveContainedPlatformPath(dataRoot, `${backupPath}/snapshot.json`);
  const metadata = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
  if (typeof metadata?.rootRelativePath !== "string" || typeof metadata.existed !== "boolean") {
    throw new Error(`Invalid workspace snapshot '${backupRelativePath}'`);
  }
  const target = resolveWorkspaceRoot(dataRoot, metadata.rootRelativePath);
  const backupFiles = resolveContainedPlatformPath(dataRoot, `${backupPath}/files`);
  if (metadata.existed && !fs.statSync(backupFiles).isDirectory()) {
    throw new Error(`Missing workspace snapshot files for '${backupRelativePath}'`);
  }
  fs.rmSync(target, { recursive: true, force: true });
  if (metadata.existed) copyWorkspaceTree(backupFiles, target);
}

type PatchOptions = {
  attemptId?: string;
  ownerId?: string;
  verifyAttemptClaims?: boolean;
  lockTimeoutMs?: number;
};

type PatchBatchInput = PatchOptions & {
  projectId: string;
  patches: DomainPatchOperation[];
  preCommitCheck?: (candidateWorkspaceRoots: Record<string, string>) => Promise<void> | void;
  /** Optional immutable artifact resolver used by domain patches that copy CAS objects into workspaces. */
  resolveArtifact?: WorkspaceArtifactResolver;
};

type WorkspaceHandler = DomainWorkspaceHandler & {
  // Handlers with a nonstandard layout can resolve a first-time target without initializing it.
  resolveWorkspaceRoot?(project: CreationProject, workspaceId: string): string;
};

type BatchFailure = Extract<DomainPatchBatchResult, { ok: false }>;
type PatchSuccess = Extract<DomainPatchResult, { ok: true }>;
type PatchTarget = {
  patch: DomainPatchOperation;
  index: number;
  handler: DomainWorkspaceHandler;
  previousRef?: WorkspaceRef;
  rootRelativePath: string;
  patchesCount: number;
};

type PatchConflict = Extract<DomainPatchResult, { ok: false }>;
type PatchScope = Pick<DomainPatchOperation, "workspaceKind" | "workspaceId" | "baseRevision">;

function conflict(
  patch: PatchScope,
  code: DomainPatchConflict["code"],
  actualRevision: number,
  message: string,
  details: Record<string, unknown> = {},
): PatchConflict {
  return {
    ok: false,
    conflict: {
      code,
      workspaceKind: patch.workspaceKind,
      workspaceId: patch.workspaceId,
      expectedRevision: patch.baseRevision,
      actualRevision,
      message,
      details,
    },
  };
}

function revisionConflict(patch: PatchScope, actualRevision: number): PatchConflict {
  return conflict(
    patch,
    "revision_conflict",
    actualRevision,
    `Expected workspace revision ${patch.baseRevision}, found ${actualRevision}`,
  );
}

class CustomWorkspaceHandler implements DomainWorkspaceHandler {
  readonly kind = "custom";

  constructor(private readonly dataRoot: string) {}

  ensureWorkspace(
    project: CreationProject,
    workspaceId: string,
    metadata: Record<string, unknown> = {},
  ): WorkspaceRef {
    return this.ensureWorkspaceAtRoot(
      project,
      workspaceId,
      this.formalRoot(project, workspaceId),
      metadata,
    );
  }

  ensureWorkspaceAtRoot(
    project: CreationProject,
    workspaceId: string,
    rootAbsolutePath: string,
    metadata: Record<string, unknown> = {},
  ): WorkspaceRef {
    const state = this.workspaceState(project, workspaceId, rootAbsolutePath);
    if (fs.existsSync(state.filename)) return this.readWorkspace(state);
    const workspace = WorkspaceRefSchema.parse({
      kind: this.kind,
      workspaceId,
      rootRelativePath: state.rootRelativePath,
      metadata,
    });
    this.writeWorkspace(state.filename, workspace);
    return workspace;
  }

  getRevision(project: CreationProject, workspaceId: string): number {
    return this.getRevisionAtRoot(project, workspaceId, this.formalRoot(project, workspaceId));
  }

  getRevisionAtRoot(
    project: CreationProject,
    workspaceId: string,
    rootAbsolutePath: string,
  ): number {
    const state = this.workspaceState(project, workspaceId, rootAbsolutePath);
    return fs.existsSync(state.filename) ? this.readWorkspace(state).revision : 1;
  }

  applyPatch(project: CreationProject, patch: DomainPatchOperation): DomainPatchResult {
    return this.applyPatchAtRoot(project, patch, this.formalRoot(project, patch.workspaceId));
  }

  applyPatchAtRoot(
    project: CreationProject,
    patch: DomainPatchOperation,
    rootAbsolutePath: string,
  ): DomainPatchResult {
    const state = this.workspaceState(project, patch.workspaceId, rootAbsolutePath);
    const current = this.readWorkspace(state);
    if (current.revision !== patch.baseRevision) return revisionConflict(patch, current.revision);
    if (patch.patchKind !== "metadata.merge") {
      return conflict(
        patch,
        "unsupported_patch",
        current.revision,
        `Unsupported custom patch '${patch.patchKind}'`,
        { supportedPatchKinds: ["metadata.merge"] },
      );
    }
    const revision = current.revision + 1;
    this.writeWorkspace(state.filename, {
      revision,
      metadata: { ...current.metadata, ...patch.payload },
    });
    return {
      ok: true,
      workspaceKind: this.kind,
      workspaceId: patch.workspaceId,
      newRevision: revision,
      changedPaths: [`${state.rootRelativePath}/workspace.json`],
      summary: patch.summary || "Merged workspace metadata",
    };
  }

  private formalRoot(project: CreationProject, workspaceId: string): string {
    return resolveWorkspaceRoot(this.dataRoot, this.rootRelativePath(project, workspaceId));
  }

  private rootRelativePath(project: CreationProject, workspaceId: string): string {
    const projectId = EntityIdSchema.parse(project.id);
    const id = EntityIdSchema.parse(workspaceId);
    return (
      project.workspaceRefs.find((ref) => ref.kind === this.kind && ref.workspaceId === id)
        ?.rootRelativePath ?? `creation-projects/${projectId}/workspaces/custom/${id}`
    );
  }

  private workspaceState(project: CreationProject, workspaceId: string, rootAbsolutePath: string) {
    return {
      workspaceId,
      rootRelativePath: this.rootRelativePath(project, workspaceId),
      filename: resolveContainedPlatformPath(rootAbsolutePath, "workspace.json"),
    };
  }

  private readWorkspace(state: ReturnType<CustomWorkspaceHandler["workspaceState"]>): WorkspaceRef {
    const { revision, metadata } = JSON.parse(fs.readFileSync(state.filename, "utf8"));
    return WorkspaceRefSchema.parse({
      kind: this.kind,
      workspaceId: state.workspaceId,
      rootRelativePath: state.rootRelativePath,
      revision,
      metadata,
    });
  }

  private writeWorkspace(
    filename: string,
    state: Pick<WorkspaceRef, "revision" | "metadata">,
  ): void {
    const { revision, metadata } = state;
    atomicWritePlatformFile(
      path.dirname(filename),
      filename,
      JSON.stringify({ revision, metadata }, null, 2),
    );
  }
}

export class WorkspaceRegistry {
  private readonly handlers = new Map<WorkspaceKind, WorkspaceHandler>();

  constructor(private readonly store: PlatformStore) {
    this.register(new CustomWorkspaceHandler(store.dataRoot));
  }

  register(handler: WorkspaceHandler): void {
    this.handlers.set(handler.kind, handler);
  }

  get(kind: WorkspaceKind): WorkspaceHandler | undefined {
    return this.handlers.get(kind);
  }

  listRegisteredKinds(): WorkspaceKind[] {
    return [...this.handlers.keys()];
  }

  ensureProjectWorkspaces(project: CreationProject): CreationProject {
    return this.store.transaction(() => {
      let current: CreationProject;
      try {
        current = this.store.requireCreationProject(project.id);
      } catch (error) {
        if (!(error instanceof PlatformNotFoundError)) throw error;
        current = this.store.saveCreationProject(CreationProjectSchema.parse(project));
      }
      const workspaceRefs = [...current.workspaceRefs];
      for (const kind of current.workspaceKinds) {
        const handler = this.get(kind);
        if (handler && !workspaceRefs.some((ref) => ref.kind === kind)) {
          workspaceRefs.push(this.ensureWorkspace(handler, current, kind));
        }
      }
      if (workspaceRefs.length === current.workspaceRefs.length) return current;
      return this.store.saveCreationProject(
        { ...current, workspaceRefs, updatedAt: new Date().toISOString() },
        current.revision,
      );
    });
  }

  async applyDomainPatch(
    projectId: string,
    input: DomainPatchOperation,
    options: PatchOptions = {},
  ): Promise<DomainPatchResult> {
    const result = await this.applyDomainPatchBatch({ ...options, projectId, patches: [input] });
    return result.ok ? result.results[0]! : { ok: false, conflict: result.conflict };
  }

  async applyDomainPatchBatch(input: PatchBatchInput): Promise<DomainPatchBatchResult> {
    const { projectId, attemptId } = input;
    const commitId = platformShortId("commit");
    const patches: DomainPatchOperation[] = [];
    const fail = (index: number, result: PatchConflict, rolledBack = false): BatchFailure => {
      this.store.appendPlatformEvent({
        projectId,
        attemptId,
        type: "workspace.patch_conflict",
        payload: { ...result.conflict, commitId, failedPatchIndex: index, rolledBack },
      });
      return { ...result, commitId, failedPatchIndex: index, rolledBack };
    };
    for (const [index, raw] of input.patches.entries()) {
      const parsed = DomainPatchOperationSchema.safeParse(raw);
      if (!parsed.success) {
        const scope = this.invalidPatchScope(raw);
        const project = this.store.requireCreationProject(projectId);
        return fail(
          index,
          conflict(
            scope,
            "schema_invalid",
            this.findRef(project, scope)?.revision ?? 1,
            "Invalid domain patch",
            { issues: parsed.error.issues },
          ),
        );
      }
      patches.push(parsed.data);
    }

    const ownerId = input.ownerId ?? commitId;
    const attemptOwner =
      attemptId && input.ownerId && input.verifyAttemptClaims !== false
        ? { attemptId, ownerId: input.ownerId }
        : undefined;
    const keyFor = (scope: PatchScope) =>
      workspaceClaimKey(projectId, scope.workspaceKind, scope.workspaceId);
    const claimKeys = [...new Set(patches.map(keyFor))].sort();
    const assertFence = () => {
      if (attemptOwner) {
        this.store.assertAttemptLeaseHeld(attemptOwner.attemptId, attemptOwner.ownerId, claimKeys);
      } else if (
        claimKeys.some((key) => !this.store.isClaimHeldByAttempt(key, commitId, ownerId))
      ) {
        throw new PlatformLeaseLostError(`Workspace write locks for '${commitId}' were lost`);
      }
    };
    if (patches.length === 0) {
      this.store.requireCreationProject(projectId);
      assertFence();
      await input.preCommitCheck?.({});
      assertFence();
      return { ok: true, commitId, results: [], finalRevisions: {} };
    }
    if (!attemptOwner) {
      const timeout = input.lockTimeoutMs ?? 5_000;
      if (!Number.isFinite(timeout) || timeout < 0)
        throw new RangeError("Invalid workspace lock timeout");
      const deadline = Date.now() + timeout;
      for (;;) {
        const lock = this.store.tryAcquireWorkspaceWriteLocks({
          claimKeys,
          projectId,
          ownerId,
          holderId: commitId,
        });
        if (lock.acquired) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          const index = Math.max(
            0,
            patches.findIndex((patch) => lock.conflictingClaims.includes(keyFor(patch))),
          );
          const patch = patches[index]!;
          const project = this.store.requireCreationProject(projectId);
          return fail(
            index,
            conflict(
              patch,
              "revision_conflict",
              this.findRef(project, patch)?.revision ?? 1,
              "Workspace is busy",
              { conflictingClaims: lock.conflictingClaims },
            ),
          );
        }
        await sleep(Math.min(20, remaining));
      }
    }

    const records: WorkspaceCommitRecord[] = [];
    const changedWorkspaces = new Set<string>();
    const dataRoot = this.store.dataRoot;
    let candidateDirectory: string | undefined;
    let journaled = false;
    const rollback = (message: string) => {
      if (!journaled) return;
      this.rollbackCommits(records, message, false, changedWorkspaces);
      journaled = false;
    };
    try {
      const prepared = this.store.transaction(() => {
        assertFence();
        const project = this.store.requireCreationProject(projectId);
        const targets = new Map<string, PatchTarget>();
        const pending = new Set(
          this.store.listWorkspaceCommits({ projectId, status: "pending" }).map(keyFor),
        );
        for (const [index, patch] of patches.entries()) {
          const key = keyFor(patch);
          const target = targets.get(key);
          if (target) {
            target.patchesCount++;
            continue;
          }
          const previousRef = this.findRef(project, patch);
          const revision = previousRef?.revision ?? 1;
          const handler = this.get(patch.workspaceKind);
          if (!handler)
            return fail(
              index,
              conflict(
                patch,
                "unsupported_patch",
                revision,
                `No handler is registered for '${patch.workspaceKind}'`,
              ),
            );
          if (!project.workspaceKinds.includes(patch.workspaceKind)) {
            return fail(
              index,
              conflict(
                patch,
                "scope_violation",
                revision,
                `Workspace kind '${patch.workspaceKind}' is not enabled for project '${projectId}'`,
              ),
            );
          }
          if (pending.has(key))
            return fail(
              index,
              conflict(patch, "revision_conflict", revision, "Workspace has a pending commit"),
            );
          targets.set(key, {
            patch,
            index,
            handler,
            previousRef,
            patchesCount: 1,
            rootRelativePath: this.workspaceRoot(project, handler, patch, previousRef),
          });
        }
        return { ok: true as const, project, targets };
      });
      if (!prepared.ok) return prepared;
      const { targets } = prepared;
      let project = prepared.project;
      const refs = new Map<string, WorkspaceRef>();
      const candidateRoots = new Map<string, string>();
      const legacyKeys = new Set<string>();

      for (const [key, target] of targets) {
        if (!target.handler.applyPatchAtRoot) {
          legacyKeys.add(key);
          continue;
        }
        candidateDirectory ??= `workspace-candidates/${EntityIdSchema.parse(commitId)}`;
        const { patch, handler, previousRef, rootRelativePath } = target;
        const candidateRoot = resolveContainedPlatformPath(
          dataRoot,
          `${candidateDirectory}/${patch.workspaceKind}__${patch.workspaceId}`,
        );
        const formalRoot = resolveWorkspaceRoot(dataRoot, rootRelativePath);
        const stat = fs.lstatSync(formalRoot, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) {
          throw new Error(`Expected a workspace directory '${formalRoot}'`);
        }
        fs.mkdirSync(path.dirname(candidateRoot), { recursive: true });
        fs.mkdirSync(candidateRoot);
        if (stat) copyWorkspaceTree(formalRoot, candidateRoot);
        if (!stat && !handler.ensureWorkspaceAtRoot) {
          throw new Error(`Workspace handler '${handler.kind}' cannot initialize a candidate`);
        }
        const initialized =
          !stat || !previousRef
            ? handler.ensureWorkspaceAtRoot?.(
                project,
                patch.workspaceId,
                candidateRoot,
                previousRef?.metadata,
              )
            : undefined;
        refs.set(
          key,
          previousRef ??
            WorkspaceRefSchema.parse({
              kind: patch.workspaceKind,
              workspaceId: patch.workspaceId,
              rootRelativePath,
              revision:
                initialized?.revision ??
                handler.getRevisionAtRoot?.(project, patch.workspaceId, candidateRoot) ??
                handler.getRevision(project, patch.workspaceId),
              metadata: initialized?.metadata,
            }),
        );
        candidateRoots.set(key, candidateRoot);
      }
      project = this.withWorkspaceRefs(project, refs);

      const verifyBindings = () => {
        assertFence();
        const latest = this.store.requireCreationProject(projectId);
        for (const { patch, index, previousRef } of targets.values()) {
          const current = this.findRef(latest, patch);
          if (
            !latest.workspaceKinds.includes(patch.workspaceKind) ||
            current?.rootRelativePath !== previousRef?.rootRelativePath
          ) {
            return {
              index,
              result: conflict(
                patch,
                "scope_violation",
                current?.revision ?? 1,
                "Workspace binding changed while the patch was running",
              ),
            };
          }
          if (current?.revision !== previousRef?.revision) {
            return { index, result: revisionConflict(patch, current?.revision ?? 1) };
          }
        }
        return undefined;
      };
      const journal = (keys: { has(key: string): boolean }) => {
        const outcome = this.store.transaction(() => {
          const rejected = verifyBindings();
          if (rejected) return { ok: false as const, ...rejected };
          const now = new Date().toISOString();
          const pending: WorkspaceCommitRecord[] = [];
          for (const [index, key] of claimKeys.entries()) {
            if (!keys.has(key)) continue;
            const { patch, handler, previousRef, rootRelativePath, patchesCount } =
              targets.get(key)!;
            const exists = fs.existsSync(resolveWorkspaceRoot(dataRoot, rootRelativePath));
            const baseRevision =
              previousRef?.revision ??
              (exists ? handler.getRevision(prepared.project, patch.workspaceId) : 1);
            pending.push(
              this.store.saveWorkspaceCommit({
                // The store keys rows by commit ID. Each workspace shares the batch's backup parent.
                commitId: index === 0 ? commitId : `${commitId}_${index}`,
                projectId,
                workspaceKind: patch.workspaceKind,
                workspaceId: patch.workspaceId,
                attemptId,
                ownerId,
                baseRevision,
                status: "pending",
                backupRelativePath: snapshotWorkspaceDirectory(
                  dataRoot,
                  commitId,
                  patch.workspaceKind,
                  patch.workspaceId,
                  rootRelativePath,
                ),
                patchesCount,
                createdAt: now,
                updatedAt: now,
              }),
            );
          }
          return { ok: true as const, records: pending };
        });
        if (!outcome.ok) return outcome;
        records.push(...outcome.records);
        journaled = true;
        return undefined;
      };
      const reject = ({ index, result }: { index: number; result: PatchConflict }) => {
        rollback(result.conflict.message);
        return fail(index, result, true);
      };

      const results: PatchSuccess[] = [];
      const applyPatches = async (candidateMode: boolean) => {
        for (const [index, patch] of patches.entries()) {
          const key = keyFor(patch);
          const candidateRoot = candidateRoots.get(key);
          if ((candidateRoot !== undefined) !== candidateMode) continue;
          const { handler } = targets.get(key)!;
          const previous = refs.get(key)!;
          const result = await this.applyPatch(
            handler,
            project,
            patch,
            previous,
            candidateRoot,
            input.resolveArtifact,
          );
          if (!result.ok) return { index, result };
          refs.set(key, { ...previous, revision: result.newRevision });
          project = this.withWorkspaceRefs(project, refs);
          results[index] = result;
        }
        return undefined;
      };
      // Complete candidate patches before any handler on the legacy path can write in place.
      if (candidateRoots.size > 0) {
        const rejected = await applyPatches(true);
        if (rejected) return reject(rejected);
      }
      if (legacyKeys.size > 0) {
        const rejected = journal(legacyKeys);
        if (rejected) return reject(rejected);
        for (const key of legacyKeys) {
          const { patch, handler, previousRef, rootRelativePath } = targets.get(key)!;
          changedWorkspaces.add(key);
          const ensured = this.ensureWorkspace(
            handler,
            project,
            patch.workspaceId,
            previousRef?.metadata,
          );
          if (
            normalizePlatformRelativePath(ensured.rootRelativePath) !==
            normalizePlatformRelativePath(rootRelativePath)
          ) {
            throw new Error(
              `Workspace '${key}' returned a root that differs from its snapshot path`,
            );
          }
          refs.set(key, previousRef ?? ensured);
        }
        project = this.withWorkspaceRefs(project, refs);
        const rejectedPatch = await applyPatches(false);
        if (rejectedPatch) return reject(rejectedPatch);
      }

      await input.preCommitCheck?.(
        Object.fromEntries(
          [...candidateRoots].map(([key, root]) => {
            const { workspaceKind, workspaceId } = targets.get(key)!.patch;
            return [`${workspaceKind}:${workspaceId}`, root];
          }),
        ),
      );
      if (candidateRoots.size > 0) {
        const rejected = journal(candidateRoots);
        if (rejected) return reject(rejected);
      }
      const outcome = this.store.transaction(() => {
        const rejected = verifyBindings();
        if (rejected) return rejected;
        for (const [key, candidateRoot] of candidateRoots) {
          const formalRoot = resolveWorkspaceRoot(dataRoot, targets.get(key)!.rootRelativePath);
          changedWorkspaces.add(key);
          fs.mkdirSync(path.dirname(formalRoot), { recursive: true });
          fs.rmSync(formalRoot, { recursive: true, force: true });
          try {
            fs.renameSync(candidateRoot, formalRoot);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
            copyWorkspaceTree(candidateRoot, formalRoot);
          }
        }
        const updated = this.store.bumpCreationProjectRevision(projectId, (current) =>
          this.withWorkspaceRefs(current, refs),
        );
        const now = new Date().toISOString();
        for (const record of records) {
          const key = workspaceClaimKey(projectId, record.workspaceKind, record.workspaceId);
          this.store.saveWorkspaceCommit({
            ...record,
            status: "committed",
            targetRevision: refs.get(key)!.revision,
            updatedAt: now,
          });
        }
        for (const [index, result] of results.entries()) {
          const { patchKind, baseRevision } = patches[index]!;
          this.store.appendPlatformEvent({
            projectId,
            attemptId,
            type: "workspace.patch_applied",
            payload: {
              ...result,
              commitId,
              patchKind,
              baseRevision,
              projectRevision: updated.revision,
            },
          });
        }
        return undefined;
      });
      if (outcome) return reject(outcome);
      journaled = false;
      return {
        ok: true,
        commitId,
        results,
        finalRevisions: Object.fromEntries([...refs].map(([key, ref]) => [key, ref.revision])),
      };
    } catch (error) {
      if (journaled) {
        try {
          rollback(String(error));
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            `Failed to roll back workspace commit '${commitId}'`,
          );
        }
      }
      throw error;
    } finally {
      try {
        if (candidateDirectory) {
          fs.rmSync(resolveContainedPlatformPath(dataRoot, candidateDirectory), {
            recursive: true,
            force: true,
          });
        }
      } finally {
        try {
          // Recovery still needs the journal's backup if an immediate rollback failed.
          if (!journaled) this.removeBackup(backupDirectory(commitId));
        } finally {
          if (!attemptOwner) this.store.releaseWorkspaceWriteLocks(claimKeys, ownerId, commitId);
        }
      }
    }
  }

  recoverPendingWorkspaceCommits(): { rolledBackCommitIds: string[]; errors: string[] } {
    const rolledBackCommitIds: string[] = [];
    const errors: string[] = [];
    const groups = new Map<string, WorkspaceCommitRecord[]>();
    for (const commit of this.store.listWorkspaceCommits({ status: "pending" })) {
      try {
        const backup = commit.backupRelativePath
          ? path.posix.dirname(normalizePlatformRelativePath(commit.backupRelativePath))
          : backupDirectory(commit.commitId);
        const group = groups.get(backup) ?? [];
        group.push(commit);
        groups.set(backup, group);
      } catch (error) {
        errors.push(`${commit.commitId}: ${String(error)}`);
      }
    }
    for (const [backup, group] of groups) {
      try {
        const recovered = this.store.transaction(() => {
          const records = group.flatMap(({ commitId }) => {
            const current = this.store.getWorkspaceCommit(commitId);
            return current?.status === "pending" ? [current] : [];
          });
          if (
            records.some((record) => {
              const key = workspaceClaimKey(
                record.projectId,
                record.workspaceKind,
                record.workspaceId,
              );
              const holderId = path.posix.basename(backup);
              return (
                this.store.isClaimHeldByAttempt(key, holderId, record.ownerId) ||
                (record.attemptId !== undefined &&
                  this.store.isClaimHeldByAttempt(key, record.attemptId, record.ownerId))
              );
            })
          )
            return [];
          this.rollbackCommits(records, "Recovered pending workspace commit", true);
          return records.map(({ commitId }) => commitId);
        });
        rolledBackCommitIds.push(...recovered);
        if (recovered.length > 0) this.removeBackup(backup);
      } catch (error) {
        errors.push(`${backup}: ${String(error)}`);
      }
    }
    return { rolledBackCommitIds, errors };
  }

  private rollbackCommits(
    records: WorkspaceCommitRecord[],
    error: string,
    recovering = false,
    changedWorkspaces?: ReadonlySet<string>,
  ): void {
    this.store.transaction(() => {
      for (const { commitId } of records) {
        const record = this.store.getWorkspaceCommit(commitId);
        if (record?.status !== "pending") continue;
        const key = workspaceClaimKey(record.projectId, record.workspaceKind, record.workspaceId);
        if (record.backupRelativePath && (!changedWorkspaces || changedWorkspaces.has(key))) {
          restoreWorkspaceDirectory(this.store.dataRoot, record.backupRelativePath);
        }
        const updatedAt = new Date().toISOString();
        if (recovering) {
          const project = this.store.requireCreationProject(record.projectId);
          const ref = this.findRef(project, record);
          if (ref && ref.revision !== record.baseRevision) {
            const key = workspaceClaimKey(project.id, ref.kind, ref.workspaceId);
            const refs = new Map([[key, { ...ref, revision: record.baseRevision }]]);
            this.store.saveCreationProject(
              { ...this.withWorkspaceRefs(project, refs), updatedAt },
              project.revision,
            );
          }
          this.store.appendPlatformEvent({
            projectId: record.projectId,
            attemptId: record.attemptId,
            type: "workspace.commit_recovered",
            payload: {
              commitId,
              workspaceKind: record.workspaceKind,
              workspaceId: record.workspaceId,
            },
          });
        }
        this.store.saveWorkspaceCommit({
          ...record,
          status: "rolled_back",
          error: error.slice(0, 500),
          updatedAt,
        });
      }
    });
  }

  private removeBackup(relativePath: string): void {
    if (!/^workspace-backups\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(relativePath)) {
      throw new Error(`Invalid workspace backup directory '${relativePath}'`);
    }
    const directory = resolveContainedPlatformPath(this.store.dataRoot, relativePath);
    fs.rmSync(directory, { recursive: true, force: true });
  }

  private invalidPatchScope(input: DomainPatchOperation): PatchScope {
    const kind = WorkspaceKindSchema.safeParse(input?.workspaceKind);
    const id = EntityIdSchema.safeParse(input?.workspaceId);
    const requestedRevision = input?.baseRevision;
    return {
      workspaceKind: kind.success ? kind.data : "custom",
      workspaceId: id.success ? id.data : "invalid",
      baseRevision:
        Number.isInteger(requestedRevision) && requestedRevision >= 1 ? requestedRevision : 1,
    };
  }

  private findRef(
    project: CreationProject,
    scope: Pick<PatchScope, "workspaceKind" | "workspaceId">,
  ): WorkspaceRef | undefined {
    return project.workspaceRefs.find(
      (ref) => ref.kind === scope.workspaceKind && ref.workspaceId === scope.workspaceId,
    );
  }

  private withWorkspaceRefs(
    project: CreationProject,
    refs: Map<string, WorkspaceRef>,
  ): CreationProject {
    const merged = new Map(
      project.workspaceRefs.map((ref) => [
        workspaceClaimKey(project.id, ref.kind, ref.workspaceId),
        ref,
      ]),
    );
    for (const [key, ref] of refs) merged.set(key, ref);
    return { ...project, workspaceRefs: [...merged.values()] };
  }

  private workspaceRoot(
    project: CreationProject,
    handler: WorkspaceHandler,
    patch: PatchScope,
    ref?: WorkspaceRef,
  ): string {
    // Resolve the formal location without initializing the workspace.
    return (
      ref?.rootRelativePath ??
      handler.resolveWorkspaceRoot?.(project, patch.workspaceId) ??
      (patch.workspaceKind === "video"
        ? `projects/${patch.workspaceId}`
        : `creation-projects/${project.id}/workspaces/${patch.workspaceKind}/${patch.workspaceId}`)
    );
  }

  private ensureWorkspace(
    handler: DomainWorkspaceHandler,
    project: CreationProject,
    workspaceId: string,
    metadata?: Record<string, unknown>,
  ): WorkspaceRef {
    const ref = WorkspaceRefSchema.parse({
      ...handler.ensureWorkspace(project, workspaceId, metadata),
      kind: handler.kind,
      workspaceId,
    });
    resolveWorkspaceRoot(this.store.dataRoot, ref.rootRelativePath);
    return ref;
  }

  private async applyPatch(
    handler: DomainWorkspaceHandler,
    project: CreationProject,
    patch: DomainPatchOperation,
    previous: WorkspaceRef,
    candidateRoot?: string,
    resolveArtifact?: WorkspaceArtifactResolver,
  ): Promise<DomainPatchResult> {
    const revision = candidateRoot
      ? (handler.getRevisionAtRoot?.(project, patch.workspaceId, candidateRoot) ??
        previous.revision)
      : handler.getRevision(project, patch.workspaceId);
    if (patch.baseRevision !== revision) return revisionConflict(patch, revision);
    const resultAtRoot = candidateRoot
      ? await handler.applyPatchAtRoot!(project, patch, candidateRoot, resolveArtifact)
      : await handler.applyPatch(project, patch);
    const parsed = DomainPatchResultSchema.safeParse(resultAtRoot);
    if (!parsed.success) {
      return conflict(patch, "schema_invalid", revision, "Invalid domain patch result", {
        issues: parsed.error.issues,
      });
    }
    const result = parsed.data;
    if (!result.ok) return result;
    if (
      result.workspaceKind !== patch.workspaceKind ||
      result.workspaceId !== patch.workspaceId ||
      result.newRevision <= Math.max(patch.baseRevision, previous.revision)
    ) {
      return conflict(
        patch,
        "schema_invalid",
        revision,
        "Handler returned an invalid workspace or revision",
      );
    }
    return result;
  }
}
