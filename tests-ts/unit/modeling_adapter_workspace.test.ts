import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultPlatformRuntime, ModelingDomainAdapter } from "../../adapters/index.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import { QcVerifier } from "../../domains/media/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/media/src/video-code/renderer.js";
import { CreationProjectSchema, type PlanTaskInput } from "../../platform/contracts/index.js";
import { sha256Buffer } from "../../platform/core/hash.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRuntime() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-modeling-workspace-"));
  dirs.push(dataRoot);
  const videoWorkspace = new VideoWorkspace(dataRoot);
  return {
    dataRoot,
    runtime: createDefaultPlatformRuntime({
      repoRoot: process.cwd(),
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot: process.cwd() }),
      qcVerifier: new QcVerifier(videoWorkspace),
    }),
  };
}

function project(runtime: ReturnType<typeof makeRuntime>["runtime"]) {
  const now = new Date().toISOString();
  return runtime.workspaces.ensureProjectWorkspaces(
    CreationProjectSchema.parse({
      id: "modeling-workspace-test",
      name: "Modeling workspace test",
      goal: "Verify scene patches",
      workspaceKinds: ["modeling"],
      createdAt: now,
      updatedAt: now,
    }),
  );
}

function task(overrides: Partial<PlanTaskInput> = {}): PlanTaskInput {
  return {
    id: "build",
    title: "Build",
    objective: "Build a GLB",
    workspaceKind: "modeling",
    capability: "modeling.generate_glb",
    executorPolicy: { mode: "adapter" },
    parameters: { source: "procedural", outputFilename: "hero.glb", modelKey: "hero" },
    outputSpec: { kind: "model_3d", autoAccept: false },
    checks: [{ checkerId: "modeling.glb_verify", required: true }],
    ...overrides,
  };
}

describe("Modeling adapter workspace closure", () => {
  it("declares workspace mutation and derives the modeling workspace write claim", async () => {
    const { runtime } = makeRuntime();
    try {
      const p = project(runtime);
      const adapter = new ModelingDomainAdapter({
        repoRoot: process.cwd(),
        dataRoot: runtime.dataRoot,
      });
      const declarations = adapter.capabilities();
      expect(
        declarations.find((item) => item.capability === "modeling.generate_glb"),
      ).toMatchObject({ mutatesWorkspace: true });
      expect(
        declarations.find((item) => item.capability === "modeling.apply_material"),
      ).toMatchObject({ mutatesWorkspace: true });
      expect(
        declarations.find((item) => item.capability === "modeling.render_still"),
      ).toMatchObject({ mutatesWorkspace: false });
      const ref = p.workspaceRefs.find((item) => item.kind === "modeling")!;
      const plan = runtime.planService.createPlan({
        projectId: p.id,
        title: "claims",
        activate: true,
        tasks: [
          task({ id: "generate" }),
          task({
            id: "material",
            capability: "modeling.apply_material",
            parameters: { source: "procedural", outputFilename: "hero.glb", modelKey: "hero" },
          }),
        ],
      }).plan;
      const records = runtime.store.listTasks(plan.id);
      for (const record of records) {
        expect(runtime.adapters.deriveRequiredWriteClaims(p, record)).toContain(
          `workspace:modeling:${p.id}:${ref.workspaceId}`,
        );
      }
    } finally {
      await runtime.close();
    }
  });

  it("writes generated GLB metadata and render settings into scene.json after verification", async () => {
    const { runtime, dataRoot } = makeRuntime();
    try {
      const p = project(runtime);
      const plan = runtime.planService.createPlan({
        projectId: p.id,
        title: "generate scene",
        activate: true,
        tasks: [
          task({
            parameters: {
              presetModelId: "phone",
              outputFilename: "phone.glb",
              modelKey: "hero",
              materialId: "brushed-metal",
              scale: [1, 2, 3],
              notes: "hero mesh",
              engine: "CYCLES",
              samples: 48,
              width: 1280,
              height: 720,
              hdriId: "photostudio-softbox",
            },
          }),
        ],
      }).plan;
      const result = await runtime.coordinator.runPlanUntilSettled(plan.id, {
        pollMs: 10,
        timeoutMs: 10_000,
      });
      expect(
        result.plan.status,
        JSON.stringify(
          result.tasks.map((t) => ({ id: t.id, status: t.status, lastError: t.lastError })),
        ),
      ).toBe("completed");
      const artifact = result.artifacts.find((item) => item.kind === "model_3d");
      expect(artifact).toMatchObject({ status: "verified", verified: true });
      const ref = runtime.store
        .requireCreationProject(p.id)
        .workspaceRefs.find((item) => item.kind === "modeling")!;
      const scene = JSON.parse(
        fs.readFileSync(path.join(dataRoot, ref.rootRelativePath, "scene.json"), "utf8"),
      );
      expect(scene).toMatchObject({
        revision: 2,
        models: {
          hero: {
            artifactId: artifact!.id,
            relativePath: `assets/models/${artifact!.sha256}/phone.glb`,
            materialId: "brushed-metal",
            scale: [1, 2, 3],
            notes: "hero mesh",
          },
        },
        renderSettings: {
          engine: "CYCLES",
          samples: 48,
          width: 1280,
          height: 720,
          hdriId: "photostudio-softbox",
        },
      });
      const workspaceModel = path.join(
        dataRoot,
        ref.rootRelativePath,
        `assets/models/${artifact!.sha256}/phone.glb`,
      );
      expect(fs.readFileSync(workspaceModel).subarray(0, 4).toString("ascii")).toBe("glTF");
      expect(sha256Buffer(fs.readFileSync(workspaceModel))).toBe(artifact!.sha256);
      expect(
        sha256Buffer(fs.readFileSync(runtime.artifacts.resolveCasAbsolutePath(artifact!))),
      ).toBe(artifact!.sha256);

      const updatePlan = runtime.planService.createPlan({
        projectId: p.id,
        title: "regenerate scene model",
        activate: true,
        tasks: [
          task({
            parameters: { source: "procedural", outputFilename: "phone.glb", modelKey: "hero" },
          }),
        ],
      }).plan;
      const update = await runtime.coordinator.runPlanUntilSettled(updatePlan.id, {
        pollMs: 10,
        timeoutMs: 10_000,
      });
      expect(update.plan.status, JSON.stringify(update.tasks)).toBe("completed");
      const nextArtifact = update.artifacts.find((entry) => entry.kind === "model_3d")!;
      expect(nextArtifact.sha256).not.toBe(artifact!.sha256);
      const updatedScene = JSON.parse(
        fs.readFileSync(path.join(dataRoot, ref.rootRelativePath, "scene.json"), "utf8"),
      );
      expect(updatedScene.revision).toBe(3);
      expect(updatedScene.models.hero).toEqual({
        ...scene.models.hero,
        materialId: undefined,
        artifactId: nextArtifact.id,
        relativePath: `assets/models/${nextArtifact.sha256}/phone.glb`,
      });
      expect(updatedScene.renderSettings).toEqual(scene.renderSettings);
      expect(sha256Buffer(fs.readFileSync(workspaceModel))).toBe(artifact!.sha256);
      const nextModel = path.join(
        dataRoot,
        ref.rootRelativePath,
        updatedScene.models.hero.relativePath,
      );
      expect(sha256Buffer(fs.readFileSync(nextModel))).toBe(nextArtifact.sha256);
    } finally {
      await runtime.close();
    }
  });

  it("binds an applied material in scene.json", async () => {
    const { runtime, dataRoot } = makeRuntime();
    try {
      const p = project(runtime);
      const plan = runtime.planService.createPlan({
        projectId: p.id,
        title: "apply material",
        activate: true,
        tasks: [
          task({
            capability: "modeling.apply_material",
            parameters: {
              presetModelId: "phone",
              materialId: "brushed-metal",
              outputFilename: "phone.glb",
              modelKey: "phone",
            },
          }),
        ],
      }).plan;
      const result = await runtime.coordinator.runPlanUntilSettled(plan.id, {
        pollMs: 10,
        timeoutMs: 10_000,
      });
      expect(result.plan.status).toBe("completed");
      const ref = runtime.store
        .requireCreationProject(p.id)
        .workspaceRefs.find((item) => item.kind === "modeling")!;
      const scene = JSON.parse(
        fs.readFileSync(path.join(dataRoot, ref.rootRelativePath, "scene.json"), "utf8"),
      );
      const artifact = result.artifacts.find((item) => item.kind === "model_3d");
      expect(artifact).toBeDefined();
      expect(scene.models.phone).toMatchObject({
        artifactId: artifact!.id,
        relativePath: `assets/models/${artifact!.sha256}/phone.glb`,
        materialId: "brushed-metal",
      });
      expect(
        fs.existsSync(
          path.join(dataRoot, ref.rootRelativePath, `assets/models/${artifact!.sha256}/phone.glb`),
        ),
      ).toBe(true);
    } finally {
      await runtime.close();
    }
  });
});
