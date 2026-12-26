import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  type Artifact,
  ArtifactSchema,
  type CheckResult,
  CheckResultSchema,
  type CoordinatorLease,
  CoordinatorLeaseSchema,
  type CreationProject,
  CreationProjectSchema,
  type CreativeDomain,
  type CreativeProposalBundle,
  CreativeProposalBundleSchema,
  type ExecutorLease,
  ExecutorLeaseSchema,
  type Plan,
  type PlanRevision,
  PlanRevisionSchema,
  PlanSchema,
  type PlanTaskRecord,
  PlanTaskRecordSchema,
  type PlanTemplate,
  PlanTemplateSchema,
  type PlatformEvent,
  PlatformEventSchema,
  type PromptDomain,
  type PromptSpecRecord,
  PromptSpecRecordSchema,
  type PromptSpecRevision,
  PromptSpecRevisionSchema,
  type ProposalBundleRecord,
  ProposalBundleRecordSchema,
  type ResourceClaim,
  ResourceClaimSchema,
  type RoleProvenanceEntry,
  type TaskAttempt,
  TaskAttemptSchema,
  type WorkspaceCommitRecord,
  WorkspaceCommitRecordSchema,
  type WorkspaceCommitStatus,
} from "../contracts/index.js";
import { platformShortId } from "./hash.js";

export class PlatformRevisionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlatformRevisionConflictError";
  }
}

export class PlatformNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlatformNotFoundError";
  }
}

export class PlatformLeaseLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlatformLeaseLostError";
  }
}

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const DEFAULT_WORKSPACE_WRITE_LOCK_TTL_SEC = 60;

type Row = Record<string, SQLOutputValue>;
type PayloadSchema<T> = { parse(value: unknown): T };
type EventListener = (event: PlatformEvent) => void;

function jsonColumn(row: Row): unknown {
  return JSON.parse(row.payload_json as string) as unknown;
}

function equalityFilters(filters: Record<string, string | undefined>) {
  const conditions: string[] = [];
  const values: string[] = [];
  for (const [column, value] of Object.entries(filters)) {
    if (value === undefined) continue;
    conditions.push(`${column} = ?`);
    values.push(value);
  }
  return { conditions, values };
}

function leaseTimes(nowMs: number, ttlSec: number) {
  if (!Number.isFinite(ttlSec) || ttlSec < 0) {
    throw new RangeError("TTL must be finite and nonnegative");
  }
  return {
    heartbeatAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlSec * 1_000).toISOString(),
  };
}

function claimFromRow(row: Row): ResourceClaim {
  return ResourceClaimSchema.parse({
    claimKey: row.claim_key,
    projectId: row.project_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    ownerId: row.owner_id,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  });
}

function executorLeaseFromRow(row: Row): ExecutorLease {
  return ExecutorLeaseSchema.parse({
    leaseId: row.lease_id,
    executorId: row.executor_id,
    projectId: row.project_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    ownerId: row.owner_id,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  });
}

function coordinatorLeaseFromRow(row: Row): CoordinatorLease {
  return CoordinatorLeaseSchema.parse({
    slot: row.slot,
    ownerId: row.owner_id,
    pid: row.pid,
    hostname: row.hostname,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  });
}

export class PlatformStore {
  readonly dataRoot: string;
  private readonly db: DatabaseSync;
  private readonly eventListeners = new Set<EventListener>();
  private transactionDepth = 0;
  private pendingEvents: PlatformEvent[] = [];
  private readonly committedEvents: PlatformEvent[] = [];
  private publishingEvents = false;

  constructor(dataRoot: string) {
    this.dataRoot = dataRoot;
    fs.mkdirSync(dataRoot, { recursive: true });
    this.db = new DatabaseSync(path.resolve(dataRoot, "control-plane.sqlite"));
    try {
      this.db.exec(`
        PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
      `);
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS creation_projects (
            id TEXT PRIMARY KEY, status TEXT NOT NULL, revision INTEGER NOT NULL,
            payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS plans (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL,
            status TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS plan_revisions (
            plan_id TEXT NOT NULL, revision INTEGER NOT NULL, payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL, PRIMARY KEY (plan_id, revision)
          );
          CREATE TABLE IF NOT EXISTS tasks (
            plan_id TEXT NOT NULL, task_id TEXT NOT NULL, project_id TEXT NOT NULL,
            plan_revision INTEGER NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (plan_id, task_id)
          );
          CREATE TABLE IF NOT EXISTS task_dependencies (
            plan_id TEXT NOT NULL, task_id TEXT NOT NULL, depends_on_task_id TEXT NOT NULL,
            PRIMARY KEY (plan_id, task_id, depends_on_task_id)
          );
          CREATE TABLE IF NOT EXISTS task_attempts (
            attempt_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, project_id TEXT NOT NULL,
            task_id TEXT NOT NULL, status TEXT NOT NULL, owner_id TEXT NOT NULL,
            payload_json TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT
          );
          CREATE TABLE IF NOT EXISTS workspace_commits (
            commit_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            workspace_kind TEXT NOT NULL,
            workspace_id TEXT NOT NULL,
            attempt_id TEXT,
            owner_id TEXT NOT NULL,
            status TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_workspace_commits_status_project
            ON workspace_commits (status, project_id);
          CREATE TABLE IF NOT EXISTS artifacts (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, sha256 TEXT NOT NULL,
            status TEXT NOT NULL, producer_task_id TEXT, payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS resource_claims (
            claim_key TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
            attempt_id TEXT NOT NULL, owner_id TEXT NOT NULL, acquired_at TEXT NOT NULL,
            heartbeat_at TEXT NOT NULL, expires_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS executor_leases (
            lease_id TEXT PRIMARY KEY, executor_id TEXT NOT NULL, project_id TEXT NOT NULL,
            task_id TEXT NOT NULL, attempt_id TEXT NOT NULL, owner_id TEXT NOT NULL,
            acquired_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, expires_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS coordinator_leases (
            slot TEXT PRIMARY KEY, owner_id TEXT NOT NULL, pid INTEGER NOT NULL, hostname TEXT NOT NULL,
            acquired_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, expires_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS check_results (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL, plan_id TEXT, task_id TEXT,
            attempt_id TEXT, artifact_id TEXT, checker_id TEXT NOT NULL, kind TEXT NOT NULL,
            verdict TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS platform_events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, plan_id TEXT,
            run_id TEXT, task_id TEXT, attempt_id TEXT, type TEXT NOT NULL, timestamp TEXT NOT NULL,
            payload_json TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS plan_templates (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS prompt_specs (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL, domain TEXT NOT NULL,
            title TEXT NOT NULL, revision INTEGER NOT NULL, payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS prompt_spec_revisions (
            spec_id TEXT NOT NULL, revision INTEGER NOT NULL, payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL, PRIMARY KEY (spec_id, revision)
          );
          CREATE TABLE IF NOT EXISTS proposal_bundles (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL, domain TEXT NOT NULL,
            title TEXT NOT NULL, selected_proposal_id TEXT, payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS proposal_bundles_project_domain ON proposal_bundles(project_id, domain);
          CREATE INDEX IF NOT EXISTS prompt_specs_project_domain ON prompt_specs(project_id, domain);
          CREATE INDEX IF NOT EXISTS plans_project ON plans(project_id);
          CREATE INDEX IF NOT EXISTS tasks_project_status ON tasks(project_id, status);
          CREATE INDEX IF NOT EXISTS attempts_task ON task_attempts(plan_id, task_id);
          CREATE INDEX IF NOT EXISTS artifacts_project_status ON artifacts(project_id, status);
          CREATE INDEX IF NOT EXISTS claims_attempt ON resource_claims(attempt_id);
          CREATE INDEX IF NOT EXISTS exec_leases_executor ON executor_leases(executor_id);
          CREATE INDEX IF NOT EXISTS checks_project_task ON check_results(project_id, task_id);
          CREATE INDEX IF NOT EXISTS platform_events_project_seq ON platform_events(project_id, seq);
        `);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction<T>(work: () => T): T {
    const outermost = this.transactionDepth === 0;
    if (outermost) this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth += 1;
    let result: T;
    try {
      result = work();
      if (outermost) this.db.exec("COMMIT");
    } catch (error) {
      if (outermost) {
        this.pendingEvents = [];
        this.db.exec("ROLLBACK");
      }
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
    if (outermost && this.pendingEvents.length > 0) {
      const events = this.pendingEvents;
      this.pendingEvents = [];
      this.publishEvents(events);
    }
    return result;
  }

  private getPayload<T>(
    schema: PayloadSchema<T>,
    query: string,
    ...values: string[]
  ): T | undefined {
    const row = this.db.prepare(query).get(...values);
    return row && schema.parse(jsonColumn(row));
  }

  private listPayloads<T>(
    schema: PayloadSchema<T>,
    table: string,
    orderBy: string,
    filters: Record<string, string | undefined> = {},
  ): T[] {
    const { conditions, values } = equalityFilters(filters);
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT payload_json FROM ${table} ${where} ORDER BY ${orderBy}`)
      .all(...values);
    return rows.map((row) => schema.parse(jsonColumn(row)));
  }

  saveCreationProject(project: CreationProject, expectedRevision?: number): CreationProject {
    const saved = CreationProjectSchema.parse(project);
    return this.transaction(() => {
      if (expectedRevision !== undefined) {
        const row = this.db
          .prepare("SELECT revision FROM creation_projects WHERE id = ?")
          .get(saved.id);
        if (row?.revision !== expectedRevision) {
          throw new PlatformRevisionConflictError(
            `Creation project '${saved.id}' expected revision ${expectedRevision}, found ${row?.revision ?? "no project"}`,
          );
        }
      }
      this.db
        .prepare(`
          INSERT INTO creation_projects (id, status, revision, payload_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET status = excluded.status, revision = excluded.revision,
            payload_json = excluded.payload_json, created_at = excluded.created_at,
            updated_at = excluded.updated_at
        `)
        .run(
          saved.id,
          saved.status,
          saved.revision,
          JSON.stringify(saved),
          saved.createdAt,
          saved.updatedAt,
        );
      return saved;
    });
  }

  getCreationProject(projectId: string): CreationProject | undefined {
    return this.getPayload(
      CreationProjectSchema,
      "SELECT payload_json FROM creation_projects WHERE id = ?",
      projectId,
    );
  }

  requireCreationProject(projectId: string): CreationProject {
    const project = this.getCreationProject(projectId);
    if (!project) throw new PlatformNotFoundError(`Creation project '${projectId}' was not found`);
    return project;
  }

  listCreationProjects(): CreationProject[] {
    return this.listPayloads(CreationProjectSchema, "creation_projects", "updated_at DESC, id");
  }

  bumpCreationProjectRevision(
    projectId: string,
    mutate?: (project: CreationProject) => CreationProject,
  ): CreationProject {
    return this.transaction(() => {
      const project = this.requireCreationProject(projectId);
      const { revision } = project;
      const updated = mutate ? mutate(project) : project;
      return this.saveCreationProject(
        { ...updated, id: projectId, revision: revision + 1, updatedAt: new Date().toISOString() },
        revision,
      );
    });
  }

  savePlan(plan: Plan): Plan {
    const saved = PlanSchema.parse(plan);
    this.db
      .prepare(`
        INSERT INTO plans (id, project_id, revision, status, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, revision = excluded.revision,
          status = excluded.status, payload_json = excluded.payload_json,
          created_at = excluded.created_at, updated_at = excluded.updated_at
      `)
      .run(
        saved.id,
        saved.projectId,
        saved.revision,
        saved.status,
        JSON.stringify(saved),
        saved.createdAt,
        saved.updatedAt,
      );
    return saved;
  }

  getPlan(planId: string): Plan | undefined {
    return this.getPayload(PlanSchema, "SELECT payload_json FROM plans WHERE id = ?", planId);
  }

  listPlans(projectId?: string): Plan[] {
    return this.listPayloads(PlanSchema, "plans", "updated_at DESC, id", { project_id: projectId });
  }

  savePlanRevision(rev: PlanRevision): PlanRevision {
    const saved = PlanRevisionSchema.parse(rev);
    this.db
      .prepare(`
        INSERT INTO plan_revisions (plan_id, revision, payload_json, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(plan_id, revision) DO UPDATE SET payload_json = excluded.payload_json,
          created_at = excluded.created_at
      `)
      .run(saved.planId, saved.revision, JSON.stringify(saved), saved.createdAt);
    return saved;
  }

  listPlanRevisions(planId: string): PlanRevision[] {
    return this.listPayloads(PlanRevisionSchema, "plan_revisions", "revision", { plan_id: planId });
  }

  saveTask(task: PlanTaskRecord): PlanTaskRecord {
    const saved = PlanTaskRecordSchema.parse(task);
    return this.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO tasks (plan_id, task_id, project_id, plan_revision, status, payload_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(plan_id, task_id) DO UPDATE SET project_id = excluded.project_id,
            plan_revision = excluded.plan_revision, status = excluded.status,
            payload_json = excluded.payload_json, created_at = excluded.created_at,
            updated_at = excluded.updated_at
        `)
        .run(
          saved.planId,
          saved.id,
          saved.projectId,
          saved.planRevision,
          saved.status,
          JSON.stringify(saved),
          saved.createdAt,
          saved.updatedAt,
        );
      this.db
        .prepare("DELETE FROM task_dependencies WHERE plan_id = ? AND task_id = ?")
        .run(saved.planId, saved.id);
      if (saved.dependsOn.length > 0) {
        const insertDependency = this.db.prepare(`
          INSERT INTO task_dependencies (plan_id, task_id, depends_on_task_id) VALUES (?, ?, ?)
        `);
        for (const dependency of new Set(saved.dependsOn)) {
          insertDependency.run(saved.planId, saved.id, dependency);
        }
      }
      return saved;
    });
  }

  getTask(planId: string, taskId: string): PlanTaskRecord | undefined {
    return this.getPayload(
      PlanTaskRecordSchema,
      "SELECT payload_json FROM tasks WHERE plan_id = ? AND task_id = ?",
      planId,
      taskId,
    );
  }

  listTasks(planId: string): PlanTaskRecord[] {
    return this.listPayloads(PlanTaskRecordSchema, "tasks", "created_at, task_id", {
      plan_id: planId,
    });
  }

  listTasksByProject(projectId: string): PlanTaskRecord[] {
    return this.listPayloads(PlanTaskRecordSchema, "tasks", "created_at, plan_id, task_id", {
      project_id: projectId,
    });
  }

  listDependencies(planId: string): Array<{ taskId: string; dependsOnTaskId: string }> {
    return this.db
      .prepare(`
        SELECT task_id, depends_on_task_id FROM task_dependencies WHERE plan_id = ?
        ORDER BY task_id, depends_on_task_id
      `)
      .all(planId)
      .map((row) => ({
        taskId: row.task_id as string,
        dependsOnTaskId: row.depends_on_task_id as string,
      }));
  }

  saveAttempt(attempt: TaskAttempt): TaskAttempt {
    const saved = TaskAttemptSchema.parse({
      ...attempt,
      selectionReasons: attempt.selectionReasons ?? [],
    });
    this.db
      .prepare(`
        INSERT INTO task_attempts (attempt_id, plan_id, project_id, task_id, status, owner_id, payload_json, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(attempt_id) DO UPDATE SET plan_id = excluded.plan_id,
          project_id = excluded.project_id, task_id = excluded.task_id, status = excluded.status,
          owner_id = excluded.owner_id, payload_json = excluded.payload_json,
          started_at = excluded.started_at, finished_at = excluded.finished_at
      `)
      .run(
        saved.attemptId,
        saved.planId,
        saved.projectId,
        saved.taskId,
        saved.status,
        saved.ownerId,
        JSON.stringify(saved),
        saved.startedAt,
        saved.finishedAt ?? null,
      );
    return saved;
  }

  getAttempt(attemptId: string): TaskAttempt | undefined {
    return this.getPayload(
      TaskAttemptSchema,
      "SELECT payload_json FROM task_attempts WHERE attempt_id = ?",
      attemptId,
    );
  }

  listAttempts(filter: {
    projectId?: string;
    planId?: string;
    taskId?: string;
    status?: TaskAttempt["status"];
  }): TaskAttempt[] {
    return this.listPayloads(TaskAttemptSchema, "task_attempts", "started_at DESC, attempt_id", {
      project_id: filter.projectId,
      plan_id: filter.planId,
      task_id: filter.taskId,
      status: filter.status,
    });
  }

  updateAttemptWorkerPid(
    attemptId: string,
    ownerId: string,
    workerPid?: number,
  ): TaskAttempt | undefined {
    return this.transaction(() => {
      const attempt = this.getAttempt(attemptId);
      if (!attempt || attempt.ownerId !== ownerId) return undefined;
      return this.saveAttempt({ ...attempt, workerPid });
    });
  }

  saveWorkspaceCommit(record: WorkspaceCommitRecord): WorkspaceCommitRecord {
    const saved = WorkspaceCommitRecordSchema.parse(record);
    this.db
      .prepare(`
        INSERT INTO workspace_commits (
          commit_id, project_id, workspace_kind, workspace_id, attempt_id, owner_id,
          status, payload_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(commit_id) DO UPDATE SET project_id = excluded.project_id,
          workspace_kind = excluded.workspace_kind, workspace_id = excluded.workspace_id,
          attempt_id = excluded.attempt_id, owner_id = excluded.owner_id, status = excluded.status,
          payload_json = excluded.payload_json, created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `)
      .run(
        saved.commitId,
        saved.projectId,
        saved.workspaceKind,
        saved.workspaceId,
        saved.attemptId ?? null,
        saved.ownerId,
        saved.status,
        JSON.stringify(saved),
        saved.createdAt,
        saved.updatedAt,
      );
    return saved;
  }

  getWorkspaceCommit(commitId: string): WorkspaceCommitRecord | undefined {
    return this.getPayload(
      WorkspaceCommitRecordSchema,
      "SELECT payload_json FROM workspace_commits WHERE commit_id = ?",
      commitId,
    );
  }

  listWorkspaceCommits(
    filter: { projectId?: string; status?: WorkspaceCommitStatus; attemptId?: string } = {},
  ): WorkspaceCommitRecord[] {
    return this.listPayloads(
      WorkspaceCommitRecordSchema,
      "workspace_commits",
      "created_at, commit_id",
      {
        project_id: filter.projectId,
        status: filter.status,
        attempt_id: filter.attemptId,
      },
    );
  }

  saveArtifact(artifact: Artifact): Artifact {
    const saved = ArtifactSchema.parse(artifact);
    this.db
      .prepare(`
        INSERT INTO artifacts (id, project_id, kind, sha256, status, producer_task_id, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, kind = excluded.kind,
          sha256 = excluded.sha256, status = excluded.status, producer_task_id = excluded.producer_task_id,
          payload_json = excluded.payload_json, created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `)
      .run(
        saved.id,
        saved.projectId,
        saved.kind,
        saved.sha256,
        saved.status,
        saved.producerTaskId ?? null,
        JSON.stringify(saved),
        saved.createdAt,
        saved.updatedAt,
      );
    return saved;
  }

  getArtifact(artifactId: string): Artifact | undefined {
    return this.getPayload(
      ArtifactSchema,
      "SELECT payload_json FROM artifacts WHERE id = ?",
      artifactId,
    );
  }

  listArtifacts(
    filter: {
      projectId?: string;
      kind?: string;
      status?: Artifact["status"];
      producerTaskId?: string;
    } = {},
  ): Artifact[] {
    return this.listPayloads(ArtifactSchema, "artifacts", "created_at DESC, id", {
      project_id: filter.projectId,
      kind: filter.kind,
      status: filter.status,
      producer_task_id: filter.producerTaskId,
    });
  }

  saveCheckResult(check: CheckResult): CheckResult {
    const saved = CheckResultSchema.parse(check);
    this.db
      .prepare(`
        INSERT INTO check_results (id, project_id, plan_id, task_id, attempt_id, artifact_id, checker_id, kind, verdict, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, plan_id = excluded.plan_id,
          task_id = excluded.task_id, attempt_id = excluded.attempt_id, artifact_id = excluded.artifact_id,
          checker_id = excluded.checker_id, kind = excluded.kind, verdict = excluded.verdict,
          payload_json = excluded.payload_json, created_at = excluded.created_at
      `)
      .run(
        saved.id,
        saved.projectId,
        saved.planId ?? null,
        saved.taskId ?? null,
        saved.attemptId ?? null,
        saved.artifactId ?? null,
        saved.checkerId,
        saved.kind,
        saved.verdict,
        JSON.stringify(saved),
        saved.createdAt,
      );
    return saved;
  }

  getCheckResult(checkId: string): CheckResult | undefined {
    return this.getPayload(
      CheckResultSchema,
      "SELECT payload_json FROM check_results WHERE id = ?",
      checkId,
    );
  }

  listCheckResults(
    filter: {
      projectId?: string;
      planId?: string;
      taskId?: string;
      attemptId?: string;
      artifactId?: string;
      kind?: CheckResult["kind"];
    } = {},
  ): CheckResult[] {
    return this.listPayloads(CheckResultSchema, "check_results", "created_at DESC, id", {
      project_id: filter.projectId,
      plan_id: filter.planId,
      task_id: filter.taskId,
      attempt_id: filter.attemptId,
      artifact_id: filter.artifactId,
      kind: filter.kind,
    });
  }

  appendPlatformEvent(input: Omit<PlatformEvent, "seq" | "timestamp">): PlatformEvent {
    const event = PlatformEventSchema.parse({
      seq: 1,
      projectId: input.projectId,
      planId: input.planId,
      runId: input.runId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      type: input.type,
      timestamp: new Date().toISOString(),
      payload: input.payload,
    });
    const payload = JSON.stringify(event.payload);
    const { lastInsertRowid } = this.db
      .prepare(`
        INSERT INTO platform_events (project_id, plan_id, run_id, task_id, attempt_id, type, timestamp, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        event.projectId,
        event.planId ?? null,
        event.runId ?? null,
        event.taskId ?? null,
        event.attemptId ?? null,
        event.type,
        event.timestamp,
        payload,
      );
    const saved = {
      ...event,
      seq: Number(lastInsertRowid),
      payload: JSON.parse(payload) as PlatformEvent["payload"],
    };
    if (this.transactionDepth > 0) this.pendingEvents.push(saved);
    else this.publishEvents([saved]);
    return saved;
  }

  listPlatformEvents({
    projectId,
    planId,
    taskId,
    afterSeq = 0,
    limit = 100,
    order = "asc",
  }: {
    projectId?: string;
    planId?: string;
    taskId?: string;
    afterSeq?: number;
    limit?: number;
    order?: "asc" | "desc";
  } = {}): PlatformEvent[] {
    const { conditions, values } = equalityFilters({
      project_id: projectId,
      plan_id: planId,
      task_id: taskId,
    });
    const where = ["seq > ?", ...conditions].join(" AND ");
    const direction = order === "desc" ? "DESC" : "ASC";
    return this.db
      .prepare(`SELECT * FROM platform_events WHERE ${where} ORDER BY seq ${direction} LIMIT ?`)
      .all(afterSeq, ...values, limit)
      .map((row) =>
        PlatformEventSchema.parse({
          seq: row.seq,
          projectId: row.project_id,
          planId: row.plan_id ?? undefined,
          runId: row.run_id ?? undefined,
          taskId: row.task_id ?? undefined,
          attemptId: row.attempt_id ?? undefined,
          type: row.type,
          timestamp: row.timestamp,
          payload: jsonColumn(row),
        }),
      );
  }

  subscribeEvents(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private publishEvents(events: PlatformEvent[]): void {
    for (const event of events) this.committedEvents.push(event);
    if (this.publishingEvents) return;
    this.publishingEvents = true;
    try {
      // A listener can append events. Drain the queue in sequence after each notification.
      for (const event of this.committedEvents) {
        for (const listener of this.eventListeners) {
          try {
            listener(event);
          } catch {
            // A subscriber failure must not interrupt delivery or invalidate a committed write.
          }
        }
      }
    } finally {
      this.committedEvents.length = 0;
      this.publishingEvents = false;
    }
  }

  savePlanTemplate(template: PlanTemplate): PlanTemplate {
    const saved = PlanTemplateSchema.parse(template);
    this.db
      .prepare(`
        INSERT INTO plan_templates (id, name, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, payload_json = excluded.payload_json,
          created_at = excluded.created_at, updated_at = excluded.updated_at
      `)
      .run(saved.id, saved.name, JSON.stringify(saved), saved.createdAt, saved.updatedAt);
    return saved;
  }

  getPlanTemplate(templateId: string): PlanTemplate | undefined {
    return this.getPayload(
      PlanTemplateSchema,
      "SELECT payload_json FROM plan_templates WHERE id = ?",
      templateId,
    );
  }

  listPlanTemplates(): PlanTemplate[] {
    return this.listPayloads(PlanTemplateSchema, "plan_templates", "name, id");
  }

  tryAcquireTaskExecutionLeases(input: {
    projectId: string;
    taskId: string;
    attemptId: string;
    ownerId: string;
    claimKeys: string[];
    executorId: string;
    /** Optional concurrency ceiling. Omitted/undefined means unlimited executor resource concurrency. */
    maxConcurrency?: number;
    ttlSec: number;
    nowMs?: number;
  }):
    | { acquired: true; claims: ResourceClaim[]; executorLease: ExecutorLease }
    | {
        acquired: false;
        reason: "claim_busy" | "executor_saturated";
        conflictingClaims?: string[];
        activeExecutorCount?: number;
      } {
    return this.transaction(() => {
      const { heartbeatAt, expiresAt } = leaseTimes(input.nowMs ?? Date.now(), input.ttlSec);
      this.deleteExpiredTaskLeases(heartbeatAt);

      const claimKeys = [...new Set(input.claimKeys)].sort();
      const findClaim = this.db.prepare("SELECT 1 FROM resource_claims WHERE claim_key = ?");
      const conflictingClaims = claimKeys.filter(
        (claimKey) => findClaim.get(claimKey) !== undefined,
      );
      if (conflictingClaims.length > 0) {
        return { acquired: false, reason: "claim_busy", conflictingClaims };
      }

      if (
        typeof input.maxConcurrency === "number" &&
        Number.isFinite(input.maxConcurrency) &&
        input.maxConcurrency > 0
      ) {
        const count = this.db
          .prepare("SELECT COUNT(*) AS active_count FROM executor_leases WHERE executor_id = ?")
          .get(input.executorId);
        const activeExecutorCount = Number(count?.active_count);
        if (activeExecutorCount >= Math.max(1, input.maxConcurrency)) {
          return { acquired: false, reason: "executor_saturated", activeExecutorCount };
        }
      }

      const leaseFields = {
        projectId: input.projectId,
        taskId: input.taskId,
        attemptId: input.attemptId,
        ownerId: input.ownerId,
        acquiredAt: heartbeatAt,
        heartbeatAt,
        expiresAt,
      };
      const claims = claimKeys.map((claimKey) =>
        ResourceClaimSchema.parse({ ...leaseFields, claimKey }),
      );
      const executorLease = ExecutorLeaseSchema.parse({
        ...leaseFields,
        leaseId: platformShortId("lease"),
        executorId: input.executorId,
      });
      this.insertResourceClaims(claims);
      this.db
        .prepare(`
          INSERT INTO executor_leases (lease_id, executor_id, project_id, task_id, attempt_id, owner_id, acquired_at, heartbeat_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          executorLease.leaseId,
          executorLease.executorId,
          executorLease.projectId,
          executorLease.taskId,
          executorLease.attemptId,
          executorLease.ownerId,
          executorLease.acquiredAt,
          executorLease.heartbeatAt,
          executorLease.expiresAt,
        );
      return { acquired: true, claims, executorLease };
    });
  }

  private insertResourceClaims(claims: ResourceClaim[]): void {
    if (claims.length === 0) return;
    const insertClaim = this.db.prepare(`
      INSERT INTO resource_claims (claim_key, project_id, task_id, attempt_id, owner_id, acquired_at, heartbeat_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const claim of claims) {
      insertClaim.run(
        claim.claimKey,
        claim.projectId,
        claim.taskId,
        claim.attemptId,
        claim.ownerId,
        claim.acquiredAt,
        claim.heartbeatAt,
        claim.expiresAt,
      );
    }
  }

  assertAttemptLeaseHeld(
    attemptId: string,
    ownerId: string,
    requiredClaimKeys: string[] = [],
    nowMs = Date.now(),
  ): void {
    this.transaction(() => {
      const attempt = this.db
        .prepare("SELECT status, owner_id FROM task_attempts WHERE attempt_id = ?")
        .get(attemptId);
      if (!attempt) throw new PlatformLeaseLostError(`Attempt '${attemptId}' is missing`);
      if (attempt.owner_id !== ownerId) {
        throw new PlatformLeaseLostError(
          `Attempt '${attemptId}' is no longer owned by '${ownerId}'`,
        );
      }
      if (attempt.status !== "running") {
        throw new PlatformLeaseLostError(
          `Attempt '${attemptId}' is no longer running (status: ${attempt.status})`,
        );
      }
      const nowIso = new Date(nowMs).toISOString();
      const executorLease = this.db
        .prepare(`
          SELECT 1 FROM executor_leases WHERE attempt_id = ? AND owner_id = ? AND expires_at > ?
        `)
        .get(attemptId, ownerId, nowIso);
      if (!executorLease) {
        throw new PlatformLeaseLostError(
          `Active executor lease for attempt '${attemptId}' and owner '${ownerId}' was lost`,
        );
      }
      for (const claimKey of new Set(requiredClaimKeys)) {
        if (!this.isClaimHeldByAttempt(claimKey, attemptId, ownerId, nowMs)) {
          throw new PlatformLeaseLostError(
            `Active resource claim '${claimKey}' for attempt '${attemptId}' and owner '${ownerId}' was lost`,
          );
        }
      }
    });
  }

  isClaimHeldByAttempt(
    claimKey: string,
    attemptId: string,
    ownerId: string,
    nowMs = Date.now(),
  ): boolean {
    return (
      this.db
        .prepare(`
        SELECT 1 FROM resource_claims
        WHERE claim_key = ? AND attempt_id = ? AND owner_id = ? AND expires_at > ?
      `)
        .get(claimKey, attemptId, ownerId, new Date(nowMs).toISOString()) !== undefined
    );
  }

  tryAcquireWorkspaceWriteLocks(input: {
    claimKeys: string[];
    projectId: string;
    ownerId: string;
    holderId: string;
    ttlSec?: number;
    nowMs?: number;
  }):
    | { acquired: true; claims: ResourceClaim[] }
    | { acquired: false; conflictingClaims: string[] } {
    const acquire = () =>
      this.transaction(() => {
        const { heartbeatAt, expiresAt } = leaseTimes(
          input.nowMs ?? Date.now(),
          input.ttlSec ?? DEFAULT_WORKSPACE_WRITE_LOCK_TTL_SEC,
        );
        this.db.prepare("DELETE FROM resource_claims WHERE expires_at <= ?").run(heartbeatAt);
        const claimKeys = [...new Set(input.claimKeys)].sort();
        const findClaim = this.db.prepare("SELECT 1 FROM resource_claims WHERE claim_key = ?");
        const conflictingClaims = claimKeys.filter(
          (claimKey) => findClaim.get(claimKey) !== undefined,
        );
        if (conflictingClaims.length > 0) return { acquired: false, conflictingClaims } as const;

        const claims = claimKeys.map((claimKey) =>
          ResourceClaimSchema.parse({
            claimKey,
            projectId: input.projectId,
            taskId: input.holderId,
            attemptId: input.holderId,
            ownerId: input.ownerId,
            acquiredAt: heartbeatAt,
            heartbeatAt,
            expiresAt,
          }),
        );
        this.insertResourceClaims(claims);
        return { acquired: true, claims } as const;
      });

    if (this.transactionDepth > 0) return acquire();
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      return acquire();
    } catch (error) {
      // SQLite's writer is busy, so no specific claim conflict could be established.
      if (error instanceof Error && "errcode" in error && typeof error.errcode === "number") {
        // Extended SQLite error codes retain the primary result code in their low byte.
        const resultCode = error.errcode & 0xff;
        if (resultCode === SQLITE_BUSY || resultCode === SQLITE_LOCKED) {
          return { acquired: false, conflictingClaims: [] };
        }
      }
      throw error;
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    }
  }

  releaseWorkspaceWriteLocks(claimKeys: string[], ownerId: string, holderId: string): number {
    if (claimKeys.length === 0) return 0;
    const result = this.db
      .prepare(`
        DELETE FROM resource_claims
        WHERE claim_key IN (SELECT value FROM json_each(?)) AND owner_id = ? AND attempt_id = ?
      `)
      .run(JSON.stringify(claimKeys), ownerId, holderId);
    return Number(result.changes);
  }

  renewAttemptLeases(
    attemptId: string,
    ownerId: string,
    ttlSec: number,
    nowMs?: number,
  ): { renewedClaims: number; renewedExecutorLeases: number } {
    return this.transaction(() => {
      const { heartbeatAt, expiresAt } = leaseTimes(nowMs ?? Date.now(), ttlSec);
      const assignments =
        "SET heartbeat_at = ?, expires_at = ? WHERE attempt_id = ? AND owner_id = ? AND expires_at > ?";
      const values = [heartbeatAt, expiresAt, attemptId, ownerId, heartbeatAt];
      const claims = this.db.prepare(`UPDATE resource_claims ${assignments}`).run(...values);
      const leases = this.db.prepare(`UPDATE executor_leases ${assignments}`).run(...values);
      return {
        renewedClaims: Number(claims.changes),
        renewedExecutorLeases: Number(leases.changes),
      };
    });
  }

  releaseAttemptLeases(
    attemptId: string,
    ownerId?: string,
  ): {
    releasedClaims: number;
    releasedExecutorLeases: number;
  } {
    return this.transaction(() => {
      const { conditions, values } = equalityFilters({ attempt_id: attemptId, owner_id: ownerId });
      const where = conditions.join(" AND ");
      const claims = this.db.prepare(`DELETE FROM resource_claims WHERE ${where}`).run(...values);
      const leases = this.db.prepare(`DELETE FROM executor_leases WHERE ${where}`).run(...values);
      return {
        releasedClaims: Number(claims.changes),
        releasedExecutorLeases: Number(leases.changes),
      };
    });
  }

  listResourceClaims(projectId?: string): ResourceClaim[] {
    const rows =
      projectId === undefined
        ? this.db.prepare("SELECT * FROM resource_claims ORDER BY claim_key").all()
        : this.db
            .prepare("SELECT * FROM resource_claims WHERE project_id = ? ORDER BY claim_key")
            .all(projectId);
    return rows.map(claimFromRow);
  }

  listExecutorLeases(executorId?: string): ExecutorLease[] {
    const rows =
      executorId === undefined
        ? this.db.prepare("SELECT * FROM executor_leases ORDER BY acquired_at, lease_id").all()
        : this.db
            .prepare(
              "SELECT * FROM executor_leases WHERE executor_id = ? ORDER BY acquired_at, lease_id",
            )
            .all(executorId);
    return rows.map(executorLeaseFromRow);
  }

  private deleteExpiredTaskLeases(nowIso: string): {
    removedClaims: number;
    removedExecutorLeases: number;
  } {
    const claims = this.db.prepare("DELETE FROM resource_claims WHERE expires_at <= ?").run(nowIso);
    const leases = this.db.prepare("DELETE FROM executor_leases WHERE expires_at <= ?").run(nowIso);
    return { removedClaims: Number(claims.changes), removedExecutorLeases: Number(leases.changes) };
  }

  reapExpiredLeases(nowMs?: number): {
    expiredAttemptIds: string[];
    removedClaims: number;
    removedExecutorLeases: number;
  } {
    return this.transaction(() => {
      const nowIso = new Date(nowMs ?? Date.now()).toISOString();
      // Workspace locks use the holder ID for both IDs. Report these as expired attempts
      // only when the claim also matches a persisted task attempt.
      const expiredAttemptIds = this.db
        .prepare(`
          SELECT claim.attempt_id FROM resource_claims AS claim
          WHERE claim.expires_at <= ? AND (
            claim.task_id <> claim.attempt_id OR EXISTS (
              SELECT 1 FROM task_attempts AS attempt
              WHERE attempt.attempt_id = claim.attempt_id AND attempt.task_id = claim.task_id
                AND attempt.project_id = claim.project_id AND attempt.owner_id = claim.owner_id
            )
          )
          UNION
          SELECT attempt_id FROM executor_leases WHERE expires_at <= ?
          ORDER BY attempt_id
        `)
        .all(nowIso, nowIso)
        .map((row) => row.attempt_id as string);
      return { expiredAttemptIds, ...this.deleteExpiredTaskLeases(nowIso) };
    });
  }

  tryAcquireCoordinatorLease(input: {
    ownerId: string;
    pid: number;
    hostname: string;
    ttlSec: number;
    nowMs?: number;
  }): { acquired: true; lease: CoordinatorLease } | { acquired: false; holder: CoordinatorLease } {
    return this.transaction(() => {
      const nowMs = input.nowMs ?? Date.now();
      const holder = this.getCoordinatorLease(nowMs);
      if (holder) return { acquired: false, holder };
      const { heartbeatAt, expiresAt } = leaseTimes(nowMs, input.ttlSec);
      const lease = CoordinatorLeaseSchema.parse({
        slot: "primary",
        ownerId: input.ownerId,
        pid: input.pid,
        hostname: input.hostname,
        acquiredAt: heartbeatAt,
        heartbeatAt,
        expiresAt,
      });
      this.db
        .prepare(`
          INSERT INTO coordinator_leases (slot, owner_id, pid, hostname, acquired_at, heartbeat_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(slot) DO UPDATE SET owner_id = excluded.owner_id, pid = excluded.pid,
            hostname = excluded.hostname, acquired_at = excluded.acquired_at,
            heartbeat_at = excluded.heartbeat_at, expires_at = excluded.expires_at
        `)
        .run(
          lease.slot,
          lease.ownerId,
          lease.pid,
          lease.hostname,
          lease.acquiredAt,
          lease.heartbeatAt,
          lease.expiresAt,
        );
      return { acquired: true, lease };
    });
  }

  renewCoordinatorLease(
    ownerId: string,
    ttlSec: number,
    nowMs = Date.now(),
  ): CoordinatorLease | undefined {
    const { heartbeatAt, expiresAt } = leaseTimes(nowMs, ttlSec);
    const row = this.db
      .prepare(`
        UPDATE coordinator_leases SET heartbeat_at = ?, expires_at = ?
        WHERE slot = 'primary' AND owner_id = ? AND expires_at > ? RETURNING *
      `)
      .get(heartbeatAt, expiresAt, ownerId, heartbeatAt);
    return row && coordinatorLeaseFromRow(row);
  }

  releaseCoordinatorLease(ownerId: string): boolean {
    const result = this.db
      .prepare("DELETE FROM coordinator_leases WHERE slot = 'primary' AND owner_id = ?")
      .run(ownerId);
    return Number(result.changes) > 0;
  }

  getCoordinatorLease(nowMs = Date.now()): CoordinatorLease | undefined {
    const row = this.db
      .prepare("SELECT * FROM coordinator_leases WHERE slot = 'primary' AND expires_at > ?")
      .get(new Date(nowMs).toISOString());
    return row && coordinatorLeaseFromRow(row);
  }

  savePromptSpec(input: {
    id: string;
    projectId: string;
    title: string;
    bible?: PromptSpecRecord["bible"];
    spec: PromptSpecRecord["spec"];
    compiled?: PromptSpecRecord["latestCompiled"];
    author?: string;
    reason?: string;
    expectedRevision?: number;
    artifactHash?: string;
  }): PromptSpecRecord {
    return this.transaction(() => {
      const now = new Date().toISOString();
      const existing = this.getPromptSpec(input.id);
      if (input.expectedRevision !== undefined) {
        const actual = existing?.revision ?? 0;
        if (actual !== input.expectedRevision) {
          throw new PlatformRevisionConflictError(
            `Prompt spec '${input.id}' revision conflict: expected ${input.expectedRevision}, found ${actual}`,
          );
        }
      }
      const nextRevision = existing ? existing.revision + 1 : 1;
      const compiled = input.compiled
        ? { ...input.compiled, specId: input.id, revision: nextRevision }
        : undefined;
      const record = PromptSpecRecordSchema.parse({
        id: input.id,
        projectId: input.projectId,
        domain: input.spec.domain,
        title: input.title,
        revision: nextRevision,
        ...(input.bible !== undefined ? { bible: input.bible } : {}),
        spec: input.spec,
        ...(compiled !== undefined ? { latestCompiled: compiled } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      this.db
        .prepare(`
          INSERT INTO prompt_specs (id, project_id, domain, title, revision, payload_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            project_id = excluded.project_id,
            domain = excluded.domain,
            title = excluded.title,
            revision = excluded.revision,
            payload_json = excluded.payload_json,
            updated_at = excluded.updated_at
        `)
        .run(
          record.id,
          record.projectId,
          record.domain,
          record.title,
          record.revision,
          JSON.stringify(record),
          record.createdAt,
          record.updatedAt,
        );
      const rev = PromptSpecRevisionSchema.parse({
        specId: record.id,
        revision: nextRevision,
        author: input.author ?? "external_brain",
        reason: input.reason ?? "",
        ...(record.bible !== undefined ? { bible: record.bible } : {}),
        spec: record.spec,
        ...(compiled !== undefined ? { compiled } : {}),
        ...(input.artifactHash !== undefined ? { artifactHash: input.artifactHash } : {}),
        createdAt: now,
      });
      this.db
        .prepare(
          "INSERT INTO prompt_spec_revisions (spec_id, revision, payload_json, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(rev.specId, rev.revision, JSON.stringify(rev), rev.createdAt);
      this.appendPlatformEvent({
        projectId: record.projectId,
        type: "prompt.spec_saved",
        payload: {
          specId: record.id,
          domain: record.domain,
          revision: record.revision,
          reason: rev.reason,
        },
      });
      return record;
    });
  }

  getPromptSpec(specId: string): PromptSpecRecord | undefined {
    const row = this.db.prepare("SELECT payload_json FROM prompt_specs WHERE id = ?").get(specId);
    return row ? PromptSpecRecordSchema.parse(jsonColumn(row)) : undefined;
  }

  listPromptSpecs(filters?: { projectId?: string; domain?: PromptDomain }): PromptSpecRecord[] {
    const { conditions, values } = equalityFilters({
      project_id: filters?.projectId,
      domain: filters?.domain,
    });
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT payload_json FROM prompt_specs ${where} ORDER BY updated_at DESC, id ASC`)
      .all(...values);
    return rows.map((row) => PromptSpecRecordSchema.parse(jsonColumn(row)));
  }

  listPromptSpecRevisions(specId: string): PromptSpecRevision[] {
    const rows = this.db
      .prepare(
        "SELECT payload_json FROM prompt_spec_revisions WHERE spec_id = ? ORDER BY revision ASC",
      )
      .all(specId);
    return rows.map((row) => PromptSpecRevisionSchema.parse(jsonColumn(row)));
  }

  rollbackPromptSpec(
    specId: string,
    targetRevision: number,
    options?: { author?: string; reason?: string },
  ): PromptSpecRecord {
    return this.transaction(() => {
      const current = this.getPromptSpec(specId);
      if (!current) throw new PlatformNotFoundError(`Prompt spec '${specId}' not found`);
      const targetRow = this.db
        .prepare(
          "SELECT payload_json FROM prompt_spec_revisions WHERE spec_id = ? AND revision = ?",
        )
        .get(specId, targetRevision);
      if (!targetRow) {
        throw new PlatformNotFoundError(
          `Prompt spec '${specId}' revision ${targetRevision} not found`,
        );
      }
      const target = PromptSpecRevisionSchema.parse(jsonColumn(targetRow));
      return this.savePromptSpec({
        id: current.id,
        projectId: current.projectId,
        title: current.title,
        bible: target.bible,
        spec: target.spec,
        compiled: target.compiled,
        author: options?.author ?? "external_brain",
        reason: options?.reason ?? `Rollback to revision ${targetRevision}`,
        expectedRevision: current.revision,
        artifactHash: target.artifactHash,
      });
    });
  }

  saveProposalBundle(input: {
    id?: string;
    projectId: string;
    title?: string;
    bundle: CreativeProposalBundle;
    directorRunId?: string;
    roleProvenance?: RoleProvenanceEntry;
    selectedProposalId?: string;
    selectionNotes?: string;
    selectedBy?: string;
  }): ProposalBundleRecord {
    return this.transaction(() => {
      const parsedBundle = CreativeProposalBundleSchema.parse(input.bundle);
      const id = input.id ?? platformShortId("prop");
      const existing = this.getProposalBundle(id);
      const now = new Date().toISOString();
      if (
        input.selectedProposalId !== undefined &&
        !parsedBundle.proposals.some(
          (option) => option.id.toLowerCase() === input.selectedProposalId!.toLowerCase(),
        )
      ) {
        throw new Error(`Unknown proposal option '${input.selectedProposalId}' in bundle '${id}'`);
      }
      const selectedProposalId = input.selectedProposalId ?? existing?.selectedProposalId;
      const directorRunId = input.directorRunId ?? existing?.directorRunId;
      const roleProvenance = input.roleProvenance ?? existing?.roleProvenance;
      const record = ProposalBundleRecordSchema.parse({
        schemaVersion: 1,
        id,
        projectId: input.projectId,
        domain: parsedBundle.domain,
        title: input.title ?? existing?.title ?? parsedBundle.briefSummary.slice(0, 120),
        bundle: parsedBundle,
        ...(directorRunId ? { directorRunId } : {}),
        ...(roleProvenance ? { roleProvenance } : {}),
        ...(selectedProposalId ? { selectedProposalId } : {}),
        ...(input.selectionNotes !== undefined
          ? { selectionNotes: input.selectionNotes }
          : existing?.selectionNotes !== undefined
            ? { selectionNotes: existing.selectionNotes }
            : {}),
        ...(input.selectedProposalId
          ? { selectedBy: input.selectedBy ?? "user", selectedAt: now }
          : existing?.selectedBy
            ? { selectedBy: existing.selectedBy, selectedAt: existing.selectedAt }
            : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      this.db
        .prepare(
          `INSERT INTO proposal_bundles (id, project_id, domain, title, selected_proposal_id, payload_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             project_id = excluded.project_id,
             domain = excluded.domain,
             title = excluded.title,
             selected_proposal_id = excluded.selected_proposal_id,
             payload_json = excluded.payload_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.id,
          record.projectId,
          record.domain,
          record.title,
          record.selectedProposalId ?? null,
          JSON.stringify(record),
          record.createdAt,
          record.updatedAt,
        );
      this.appendPlatformEvent({
        projectId: record.projectId,
        type: "proposal.bundle_saved",
        payload: {
          bundleId: record.id,
          domain: record.domain,
          optionCount: record.bundle.proposals.length,
          recommendedProposalId: record.bundle.recommendedProposalId,
          selectedProposalId: record.selectedProposalId,
        },
      });
      return record;
    });
  }

  getProposalBundle(bundleId: string): ProposalBundleRecord | undefined {
    const row = this.db
      .prepare("SELECT payload_json FROM proposal_bundles WHERE id = ?")
      .get(bundleId);
    return row ? ProposalBundleRecordSchema.parse(jsonColumn(row)) : undefined;
  }

  listProposalBundles(filters?: {
    projectId?: string;
    domain?: CreativeDomain;
  }): ProposalBundleRecord[] {
    const { conditions, values } = equalityFilters({
      project_id: filters?.projectId,
      domain: filters?.domain,
    });
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM proposal_bundles ${where} ORDER BY updated_at DESC, id ASC`,
      )
      .all(...values);
    return rows.map((row) => ProposalBundleRecordSchema.parse(jsonColumn(row)));
  }

  selectProposalOption(
    bundleId: string,
    selectedProposalId: string,
    options?: { notes?: string; selectedBy?: string },
  ): ProposalBundleRecord {
    return this.transaction(() => {
      const current = this.getProposalBundle(bundleId);
      if (!current) {
        throw new PlatformNotFoundError(`Proposal bundle '${bundleId}' not found`);
      }
      return this.saveProposalBundle({
        id: current.id,
        projectId: current.projectId,
        title: current.title,
        bundle: current.bundle,
        selectedProposalId,
        selectionNotes: options?.notes,
        selectedBy: options?.selectedBy ?? "user",
      });
    });
  }

  close(): void {
    this.eventListeners.clear();
    this.db.close();
  }
}
