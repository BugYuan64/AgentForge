import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { CreationProjectSchema } from "../../platform/contracts/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRuntime() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-resource-set-"));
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

describe("resource set scheduling", () => {
  it("records provider selection and reasons in attempts and events", async () => {
    const { runtime } = makeRuntime();
    try {
      const now = new Date().toISOString();
      const project = runtime.workspaces.ensureProjectWorkspaces(
        CreationProjectSchema.parse({
          id: "resource-set-project",
          name: "Resource set project",
          goal: "Select a model provider",
          workspaceKinds: ["modeling"],
          createdAt: now,
          updatedAt: now,
        }),
      );
      const plan = runtime.planService.createPlan({
        projectId: project.id,
        title: "Model provider selection",
        activate: true,
        tasks: [
          {
            id: "model",
            title: "Model",
            objective: "Generate a model with the selected provider",
            workspaceKind: "modeling",
            capability: "modeling.generate_glb",
            executorPolicy: {
              mode: "adapter",
              resourceSetId: "modeling.generate_model",
              requiredFeatures: ["procedural"],
            },
            parameters: { source: "procedural", outputFilename: "box.glb" },
            outputSpec: { kind: "model_3d" },
            checks: [{ checkerId: "modeling.glb_verify", required: true }],
          },
        ],
      }).plan;
      const result = await runtime.coordinator.runPlanUntilSettled(plan.id, {
        pollMs: 10,
        timeoutMs: 10_000,
      });
      expect(result.plan.status).toBe("completed");
      const attempt = runtime.store.listAttempts({ planId: plan.id })[0]!;
      expect(attempt).toMatchObject({
        resourceSetId: "modeling.generate_model",
        providerId: "builtin-procedural",
      });
      expect(attempt.selectionReasons.join(" ")).toMatch(/selected provider.*builtin-procedural/);
      expect(
        runtime.store
          .listPlatformEvents({ planId: plan.id })
          .find((event) => event.type === "task.scheduled")?.payload,
      ).toMatchObject({
        resourceSetId: "modeling.generate_model",
        providerId: "builtin-procedural",
      });
    } finally {
      await runtime.close();
    }
  });
});
