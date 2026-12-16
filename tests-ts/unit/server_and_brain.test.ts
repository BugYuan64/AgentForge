import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createControlPlaneServer } from "../../video/server/app.js";
import { ControlPlaneStore } from "../../video/server/store.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-server-unit-"));
  tempDirs.push(dir);
  return dir;
}

function makeSamplePng(outFile: string, color = "0x1d4ed8"): void {
  execFileSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=1`, "-frames:v", "1", outFile],
    { windowsHide: true, stdio: "ignore" },
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Headless Pluggable Control Plane, SQLite Persistence, SSE Replay & Reference APIs", () => {
  it("persists runs, locks, and SSE events across SQLite restarts", () => {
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
    const conflict = store1.acquireLock("proj-1", "web_studio", 60);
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

  it("exposes headless pluggable health, plugin registry CRUD, shots CRUD, reference import/promote, HTTP 409 lock, and SSE replay with zero built-in brain", async () => {
    const root = makeTempRoot();
    const pluginsPath = path.join(root, "plugins.json");
    const cp = createControlPlaneServer({
      repoRoot: process.cwd(),
      dataRoot: root,
      pluginsConfigPath: pluginsPath,
      port: 0,
    });
    const baseUrl = await cp.listen();
    try {
      // 1. Health check confirms zero built-in brain
      const health = await (await fetch(`${baseUrl}/api/health`)).json();
      expect(health.ok).toBe(true);
      expect(health.mode).toBe("headless_pluggable");
      expect(health.hasBuiltinBrain).toBe(false);

      // 2. Removed built-in brain chat & llm routes return 404
      const legacyLlm = await fetch(`${baseUrl}/api/llm/config`);
      expect(legacyLlm.status).toBe(404);

      // 3. Pluggable resource registry GET / PUT / probe
      const pluginsRes = await (await fetch(`${baseUrl}/api/plugins`)).json();
      expect(pluginsRes.config.mode).toBe("headless_pluggable");
      expect(pluginsRes.config.diffusionProviders.length).toBeGreaterThanOrEqual(2);
      expect(
        pluginsRes.config.engines.some((e: { id: string }) => e.id === "remotion-three-3d"),
      ).toBe(true);

      const nextPlugins = structuredClone(pluginsRes.config);
      nextPlugins.mcps[0].enabled = false;
      const putPlugins = await fetch(`${baseUrl}/api/plugins`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: nextPlugins }),
      });
      expect(putPlugins.status).toBe(200);

      const probed = await (await fetch(`${baseUrl}/api/plugins/probe`, { method: "POST" })).json();
      expect(Array.isArray(probed.probes)).toBe(true);

      // 4. Create project & verify HTTP 409 revision conflict
      const createRes = await fetch(`${baseUrl}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "studio-e2e",
          name: "Studio E2E",
          templateId: "tpl-product-promo",
        }),
      });
      expect(createRes.status).toBe(201);
      const { project } = await createRes.json();
      expect(project.revision).toBe(1);

      cp.workspace.setShotProps("studio-e2e", "intro", {
        headline: "Updated by External MCP Brain",
      });

      const stalePut = await fetch(`${baseUrl}/api/projects/studio-e2e/storyboard`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storyboard: project.storyboard,
          expectedRevision: 1,
        }),
      });
      expect(stalePut.status).toBe(409);

      // 5. Upsert & delete shot via REST
      const upsertRes = await fetch(`${baseUrl}/api/projects/studio-e2e/shots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shot: {
            kind: "template",
            id: "hardware-3d",
            title: "3D Module",
            componentId: "model_3d_showcase",
            durationInFrames: 60,
            transition: "fade",
            props: { title: "Sculta 3D Core" },
          },
        }),
      });
      expect(upsertRes.status).toBe(200);
      const afterUpsert = await upsertRes.json();
      expect(
        afterUpsert.project.storyboard.shots.some((s: { id: string }) => s.id === "hardware-3d"),
      ).toBe(true);

      // 6. Optional diffusion reference import & promote to asset
      const samplePng = path.join(root, "ref-sample.png");
      makeSamplePng(samplePng, "0x0ea5e9");
      const importRefRes = await fetch(`${baseUrl}/api/projects/studio-e2e/references/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shotId: "intro",
          sourcePath: samplePng,
          role: "style_anchor",
          prompt: "Deep cyan futuristic studio lighting",
        }),
      });
      expect(importRefRes.status).toBe(200);
      const importedRef = await importRefRes.json();
      expect(importedRef.reference.visualTokens.dominantColors.length).toBeGreaterThanOrEqual(1);
      expect(importedRef.reference.visualTokens.compositionGrid3x3).toHaveLength(9);

      const promoteRes = await fetch(
        `${baseUrl}/api/projects/studio-e2e/references/${importedRef.reference.id}/promote`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ assetId: "ref-bg-1" }),
        },
      );
      expect(promoteRes.status).toBe(200);
      const promoted = await promoteRes.json();
      expect(promoted.asset.id).toBe("ref-bg-1");

      // Delete added shot
      const delRes = await fetch(`${baseUrl}/api/projects/studio-e2e/shots/hardware-3d`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);

      // 7. SSE stream replays persisted events
      const controller = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/events?projectId=studio-e2e&afterSeq=0`, {
        signal: controller.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const firstChunk = await reader.read();
      const chunkText = new TextDecoder().decode(firstChunk.value);
      expect(chunkText).toContain("event: project.created");
      controller.abort();
    } finally {
      await cp.close();
    }
  });
});
