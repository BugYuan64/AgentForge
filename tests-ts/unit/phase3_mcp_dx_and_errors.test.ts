import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  RenderArtifactRecord,
  RenderJob,
} from "../../domains/media/src/shared/contracts/index.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import { VideoRenderer } from "../../domains/media/src/video-code/renderer.js";
import { PlatformNotFoundError, PlatformRevisionConflictError } from "../../platform/core/store.js";
import {
  buildMcpErrorResult,
  formatMcpErrorEnvelope,
  type McpErrorEnvelope,
  PlatformScopeError,
  registerPlatformControlTools,
  registerPlatformWorkerTools,
} from "../../platform/mcp/index.js";
import { createPlatformRuntime } from "../../platform/orchestration/index.js";

const tempDirs: string[] = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "vc-mcp-dx-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe("MCP error envelopes", () => {
  const revisionHint =
    "Reload the latest revision and retry with updated expectedRevision/baseRevision.";

  it.each([
    [new PlatformRevisionConflictError("Stale write"), "revision_conflict", revisionHint],
    [
      Object.assign(new Error("Stale write"), { name: "RevisionConflictError" }),
      "revision_conflict",
      revisionHint,
    ],
    [new Error("Revision conflict for plan"), "revision_conflict", revisionHint],
    [new PlatformNotFoundError("Project is missing"), "not_found"],
    [new PlatformScopeError("Outside task scope"), "scope_violation"],
    [
      Object.assign(new Error("Outside task scope"), { name: "ScopeViolationError" }),
      "scope_violation",
    ],
    [
      Object.assign(new Error("Invalid path"), { name: "PathSecurityError" }),
      "path_security_violation",
    ],
    [new Error('An error with a "quoted field".\nTry again.'), "tool_error"],
  ] as const)("formats %s as %s", (error, code, hint?) => {
    const envelope: McpErrorEnvelope = {
      ok: false,
      code,
      tool: "creation_project",
      message: error.message,
      ...(hint && { hint }),
    };
    expect(formatMcpErrorEnvelope(error, "creation_project")).toStrictEqual(envelope);
    expect(buildMcpErrorResult(error, "creation_project")).toEqual({
      isError: true,
      content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }],
    });
  });

  it("preserves the Zod error and includes at most eight validation issues", () => {
    const result = z.array(z.number()).safeParse(Array<string>(10).fill("invalid"));
    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected a Zod validation error");
    expect(formatMcpErrorEnvelope(result.error)).toStrictEqual({
      ok: false,
      code: "validation_error",
      message: result.error.message,
      details: { issues: result.error.issues.slice(0, 8) },
    });
  });

  it("returns JSON for missing entities and invalid actions in registered handlers", async () => {
    const dataRoot = tempDir();
    const runtime = createPlatformRuntime({ repoRoot: process.cwd(), dataRoot });
    const server = new McpServer({ name: "mcp-dx-test", version: "1.0.0" });
    const client = new Client({ name: "mcp-dx-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      registerPlatformControlTools(server, runtime, { registerResources: false });
      registerPlatformWorkerTools(server, runtime, {
        projectId: "missing-project",
        planId: "missing-plan",
        taskId: "missing-task",
        attemptId: "missing-attempt",
        stagingDir: path.join(dataRoot, "staging"),
        capabilities: [],
        allowedInputArtifactIds: [],
      });
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      const { tools } = await client.listTools();
      expect(tools).toHaveLength(10);
      for (const tool of tools) {
        if (tool.name === "worker_get_task_contract") {
          expect(tool.inputSchema.description).toBe(
            "Uses the task and attempt bound to this session.",
          );
        } else {
          expect(Object.values(tool.inputSchema.properties ?? {})).toContainEqual(
            expect.objectContaining({ description: expect.any(String) }),
          );
        }
      }

      for (const [tool, args, code, message] of [
        [
          "creation_project",
          { action: "get", projectId: "missing-project" },
          "not_found",
          "Creation project 'missing-project' was not found",
        ],
        ["plan_manage", { action: "get" }, "tool_error", "'planId' is required for this action"],
        [
          "worker_get_task_contract",
          {},
          "scope_violation",
          "The bound task or attempt is unavailable",
        ],
        [
          "worker_read_input_artifact",
          { artifactId: "missing-artifact" },
          "scope_violation",
          "Artifact 'missing-artifact' is outside the worker input scope",
        ],
        [
          "worker_stage_output",
          { stagedRelativePath: "result.txt" },
          "tool_error",
          "Provide exactly one of 'contentUtf8' or 'contentBase64'",
        ],
      ] as const) {
        const result = await client.callTool({ name: tool, arguments: args });
        expect(result.isError).toBe(true);
        const content = result.content;
        if (!Array.isArray(content) || content[0]?.type !== "text") {
          throw new Error(`Expected a JSON text response from ${tool}`);
        }
        expect(JSON.parse(content[0].text)).toStrictEqual({ ok: false, code, tool, message });
      }
    } finally {
      await client.close();
      await server.close();
      await runtime.close();
    }
  });
});

describe("async render completion", () => {
  it.each(["final", "shot_preview"] as const)(
    "invokes the %s callback after persisting the completed job",
    async (kind) => {
      const dataRoot = tempDir();
      const workspace = new VideoWorkspace(dataRoot);
      const project = workspace.createProject({
        name: "Render callback",
        templateId: "tpl-product-promo",
      });
      const shotId = kind === "shot_preview" ? project.storyboard.shots[0]!.id : undefined;
      const renderer = new VideoRenderer(workspace);
      const artifact: RenderArtifactRecord = {
        renderId: "stubbed-render",
        kind,
        shotId,
        relativePath: "renders/stub.mp4",
        sha256: "0".repeat(64),
        bytes: 1,
        durationMs: 1,
        cacheHit: false,
        inputHash: "1".repeat(64),
        width: 1280,
        height: 720,
        fps: 30,
        createdAt: new Date().toISOString(),
      };
      const absolutePath = path.join(dataRoot, artifact.relativePath);
      const render = vi
        .spyOn(renderer, shotId ? "renderShotPreview" : "renderFinal")
        .mockResolvedValue({ artifact, absolutePath });
      let persistedJob: RenderJob | undefined;
      const onJobCompleted = vi.fn((job: RenderJob) => {
        persistedJob = new VideoRenderer(workspace).getRenderJob(job.jobId);
        throw new Error("Callback failure");
      });

      const started = shotId
        ? renderer.startShotPreviewJob(project.id, shotId, { onJobCompleted })
        : renderer.startFinalRenderJob(project.id, { onJobCompleted });
      expect(started.status).toBe("queued");
      expect(onJobCompleted).not.toHaveBeenCalled();
      await Promise.resolve();

      expect(render).toHaveBeenCalledOnce();
      expect(onJobCompleted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          jobId: started.jobId,
          kind,
          shotId,
          status: "completed",
          phase: "completed",
          absolutePath,
          artifact,
        }),
      );
      const completedJob = onJobCompleted.mock.calls[0]?.[0];
      expect(persistedJob).toEqual(completedJob);
      expect(renderer.getRenderJob(started.jobId)).toEqual(completedJob);
    },
  );
});
