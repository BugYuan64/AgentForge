import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ControlPlaneStore } from "../../video/core/controlStore.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-store-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("ControlPlaneStore SQLite Persistence, Locks & Event Replay", () => {
  it("persists runs, locks, and stream events across SQLite restarts", () => {
    const root = makeTempRoot();
    const store1 = new ControlPlaneStore(root);
    const ev1 = store1.appendEvent({
      projectId: "proj-1",
      type: "project.created",
      payload: { revision: 1 },
    });
    const ev2 = store1.appendEvent({
      projectId: "proj-1",
      type: "render.completed",
      payload: { bytes: 1234 },
    });

    const lockRes = store1.acquireLock("proj-1", "external_brain", 60);
    expect(lockRes.ok).toBe(true);
    const conflict = store1.acquireLock("proj-1", "other_session", 60);
    expect(conflict.ok).toBe(false);
    expect(store1.releaseLock("proj-1", "external_brain")).toBe(true);
    store1.close();

    const store2 = new ControlPlaneStore(root);
    try {
      const replayed = store2.listEvents({ projectId: "proj-1", afterSeq: ev1.seq });
      expect(replayed).toHaveLength(1);
      expect(replayed[0]?.seq).toBe(ev2.seq);
    } finally {
      store2.close();
    }
  });
});
