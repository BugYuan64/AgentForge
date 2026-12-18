import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  type PipelineRunState,
  PipelineRunStateSchema,
  type ProjectLock,
  ProjectLockSchema,
  type StreamEvent,
  StreamEventSchema,
} from "../contracts/index.js";

export class ProjectBusyError extends Error {}

export interface PlatformEventMirror {
  appendPlatformEvent(input: {
    projectId?: string;
    planId?: string;
    taskId?: string;
    attemptId?: string;
    type: string;
    payload: Record<string, unknown>;
  }): unknown;
}

type Row = Record<string, SQLOutputValue>;
type EventInput = Omit<StreamEvent, "seq" | "timestamp">;

function expiry(now: number, ttlSec: number): string {
  if (!Number.isFinite(ttlSec) || ttlSec < 0)
    throw new RangeError("TTL must be finite and nonnegative");
  return new Date(now + ttlSec * 1_000).toISOString();
}

function jsonColumn(row: Row, name = "payload_json"): unknown {
  return JSON.parse(row[name] as string) as unknown;
}

function projectLock(row: Row): ProjectLock {
  return ProjectLockSchema.parse({
    projectId: row.project_id,
    owner: row.owner,
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at,
  });
}

export class ControlPlaneStore {
  private readonly db: DatabaseSync;
  private readonly eventListeners = new Set<(event: StreamEvent) => void>();

  private platformMirror?: PlatformEventMirror;

  constructor(dataRoot: string, options?: { platformMirror?: PlatformEventMirror }) {
    this.platformMirror = options?.platformMirror;
    fs.mkdirSync(dataRoot, { recursive: true });
    this.db = new DatabaseSync(path.resolve(dataRoot, "control-plane.sqlite"));
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS pipeline_runs (
          run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL,
          payload_json TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT
        );
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, run_id TEXT,
          type TEXT NOT NULL, timestamp TEXT NOT NULL, payload_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_locks (
          project_id TEXT PRIMARY KEY, owner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS pipeline_runs_project_started ON pipeline_runs(project_id, started_at);
        CREATE INDEX IF NOT EXISTS events_project_seq ON events(project_id, seq);
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  attachPlatformMirror(mirror: PlatformEventMirror | undefined): void {
    this.platformMirror = mirror;
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveRun(run: PipelineRunState): void {
    const state = PipelineRunStateSchema.parse(run);
    this.db
      .prepare(`
      INSERT INTO pipeline_runs (run_id, project_id, status, payload_json, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET project_id = excluded.project_id, status = excluded.status,
        payload_json = excluded.payload_json, started_at = excluded.started_at, finished_at = excluded.finished_at
    `)
      .run(
        state.runId,
        state.projectId,
        state.status,
        JSON.stringify(state),
        state.startedAt,
        state.finishedAt ?? null,
      );
  }

  getRun(runId: string): PipelineRunState | undefined {
    const row = this.db
      .prepare("SELECT payload_json FROM pipeline_runs WHERE run_id = ?")
      .get(runId);
    return row && PipelineRunStateSchema.parse(jsonColumn(row));
  }

  listRuns(projectId?: string): PipelineRunState[] {
    const rows =
      projectId === undefined
        ? this.db
            .prepare("SELECT payload_json FROM pipeline_runs ORDER BY started_at DESC, rowid DESC")
            .all()
        : this.db
            .prepare(`
          SELECT payload_json FROM pipeline_runs WHERE project_id = ? ORDER BY started_at DESC, rowid DESC
        `)
            .all(projectId);
    return rows.map((row) => PipelineRunStateSchema.parse(jsonColumn(row)));
  }

  appendEvent(input: EventInput): StreamEvent {
    const event = StreamEventSchema.parse({
      ...input,
      seq: 1,
      timestamp: new Date().toISOString(),
    });
    const payload = JSON.stringify(event.payload);
    const { lastInsertRowid } = this.db
      .prepare(`
      INSERT INTO events (project_id, run_id, type, timestamp, payload_json) VALUES (?, ?, ?, ?, ?)
    `)
      .run(event.projectId, event.runId ?? null, event.type, event.timestamp, payload);
    const saved = {
      ...event,
      seq: Number(lastInsertRowid),
      payload: JSON.parse(payload) as StreamEvent["payload"],
    };
    try {
      this.platformMirror?.appendPlatformEvent({
        projectId: saved.projectId,
        type: `legacy_video.${saved.type}`,
        payload: { runId: saved.runId, seq: saved.seq, ...saved.payload },
      });
    } catch {
      // The legacy event has already been saved. Mirroring is best effort.
    }
    for (const listener of this.eventListeners) listener(saved);
    return saved;
  }

  listEvents({
    projectId,
    afterSeq = 0,
    limit = 100,
  }: {
    projectId?: string;
    afterSeq?: number;
    limit?: number;
  }): StreamEvent[] {
    const rows =
      projectId === undefined
        ? this.db
            .prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?")
            .all(afterSeq, limit)
        : this.db
            .prepare("SELECT * FROM events WHERE project_id = ? AND seq > ? ORDER BY seq LIMIT ?")
            .all(projectId, afterSeq, limit);
    return rows.map((row) =>
      StreamEventSchema.parse({
        seq: row.seq,
        projectId: row.project_id,
        runId: row.run_id ?? undefined,
        type: row.type,
        timestamp: row.timestamp,
        payload: jsonColumn(row),
      }),
    );
  }

  subscribe(listener: (event: StreamEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  acquireLock(
    projectId: string,
    owner: string,
    ttlSec = 30,
  ): { ok: true; lock: ProjectLock } | { ok: false; heldBy: ProjectLock } {
    return this.transaction(() => {
      const now = Date.now();
      const lock = ProjectLockSchema.parse({
        projectId,
        owner,
        acquiredAt: new Date(now).toISOString(),
        expiresAt: expiry(now, ttlSec),
      });
      this.db
        .prepare("DELETE FROM project_locks WHERE project_id = ? AND expires_at <= ?")
        .run(projectId, lock.acquiredAt);
      const held = this.db
        .prepare("SELECT * FROM project_locks WHERE project_id = ?")
        .get(projectId);
      if (held) return { ok: false, heldBy: projectLock(held) };
      this.db
        .prepare(
          "INSERT INTO project_locks (project_id, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?)",
        )
        .run(projectId, owner, lock.acquiredAt, lock.expiresAt);
      return { ok: true, lock };
    });
  }

  releaseLock(projectId: string, owner: string): boolean {
    return (
      Number(
        this.db
          .prepare("DELETE FROM project_locks WHERE project_id = ? AND owner = ?")
          .run(projectId, owner).changes,
      ) > 0
    );
  }

  getLock(projectId: string): ProjectLock | undefined {
    const row = this.db
      .prepare("SELECT * FROM project_locks WHERE project_id = ? AND expires_at > ?")
      .get(projectId, new Date().toISOString());
    return row && projectLock(row);
  }

  async withProjectLock<T>(
    projectId: string,
    owner: string,
    work: () => T | Promise<T>,
    ttlSec = 30,
  ): Promise<T> {
    const acquired = this.acquireLock(projectId, owner, ttlSec);
    if (!acquired.ok) {
      throw new ProjectBusyError(
        `Project '${projectId}' is locked by ${acquired.heldBy.owner} until ${acquired.heldBy.expiresAt}. Try again when it finishes.`,
      );
    }
    let renewal: NodeJS.Timeout | undefined;
    try {
      const running = this.db
        .prepare(`
        SELECT run_id FROM pipeline_runs WHERE project_id = ? AND status IN ('queued', 'running') LIMIT 1
      `)
        .get(projectId);
      if (running)
        throw new ProjectBusyError(
          `Pipeline run '${running.run_id}' is active for project '${projectId}'. Try again when it finishes.`,
        );
      const renew = this.db.prepare(`
        UPDATE project_locks SET expires_at = ? WHERE project_id = ? AND owner = ? AND acquired_at = ?
      `);
      renewal = setInterval(
        () => {
          try {
            renew.run(expiry(Date.now(), ttlSec), projectId, owner, acquired.lock.acquiredAt);
          } catch (error) {
            if ((error as { errcode?: number }).errcode !== 5) throw error;
          }
        },
        (ttlSec * 1_000) / 3,
      ).unref();
      return await work();
    } finally {
      clearInterval(renewal);
      this.db
        .prepare("DELETE FROM project_locks WHERE project_id = ? AND owner = ? AND acquired_at = ?")
        .run(projectId, owner, acquired.lock.acquiredAt);
    }
  }

  close(): void {
    this.eventListeners.clear();
    this.db.close();
  }
}
