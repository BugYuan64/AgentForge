import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type Artifact, EntityIdSchema, WorkerSubmissionSchema } from "../contracts/index.js";
import { platformShortId, sha256Buffer } from "../core/hash.js";
import { resolveContainedPlatformPath } from "../core/paths.js";
import type { PlatformRuntime } from "../orchestration/index.js";
import { buildMcpErrorResult } from "./errorEnvelope.js";
import {
  assertTaskCapabilityAccess,
  assertTaskInputAccess,
  assertTaskProjectAccess,
  assertTaskStagingWriteAccess,
  PLATFORM_WORKER_TOOLS,
  PlatformScopeError,
  type PlatformWorkerToolName,
  type TaskScopeContext,
} from "./policy.js";

const DEFAULT_MAX_INPUT_BYTES = 512 * 1024;

function inputMetadata(artifact: Artifact) {
  const { id, kind, filename, mimeType, size, sha256, metadata } = artifact;
  return { id, kind, filename, mimeType, size, sha256, metadata };
}

function readPrefix(filename: string, size: number): Buffer {
  const content = Buffer.alloc(size);
  const file = fs.openSync(filename, "r");
  try {
    let offset = 0;
    while (offset < size) {
      const bytes = fs.readSync(file, content, offset, size - offset, offset);
      if (bytes === 0) throw new Error("Artifact file changed while being read");
      offset += bytes;
    }
    return content;
  } finally {
    fs.closeSync(file);
  }
}

function writeAtomically(root: string, target: string, content: Buffer | string): void {
  const relative = path.relative(root, target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const destination = resolveContainedPlatformPath(root, relative);
  const temporary = path.join(path.dirname(destination), platformShortId(".worker-write"));
  const file = fs.openSync(temporary, "wx");
  try {
    try {
      fs.writeFileSync(file, content);
    } finally {
      fs.closeSync(file);
    }
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function registerPlatformWorkerTools(
  server: McpServer,
  runtime: PlatformRuntime,
  scope: TaskScopeContext,
  options?: { onToolRegistered?: (name: PlatformWorkerToolName) => void },
): PlatformWorkerToolName[] {
  const { store, artifacts } = runtime;
  const { projectId, planId, taskId, attemptId } = scope;
  const stagingDir = path.resolve(scope.stagingDir);
  const allowedInputIds = new Set(scope.allowedInputArtifactIds);

  function taskContext() {
    const task = store.getTask(planId, taskId);
    const attempt = store.getAttempt(attemptId);
    if (!task || !attempt || attempt.planId !== planId || attempt.taskId !== taskId) {
      throw new PlatformScopeError("The bound task or attempt is unavailable");
    }
    assertTaskProjectAccess(scope, task.projectId);
    assertTaskProjectAccess(scope, attempt.projectId);
    assertTaskCapabilityAccess(scope, task.capability);
    if (path.relative(stagingDir, path.resolve(attempt.stagingDir)) !== "") {
      throw new PlatformScopeError("The staging directory does not belong to the bound attempt");
    }
    return { task, attempt };
  }

  function attemptWorkDir() {
    const workDir = path.dirname(stagingDir);
    if (path.relative(workDir, fs.realpathSync(workDir)) !== "") {
      throw new PlatformScopeError("Attempt work directory cannot pass through a symbolic link");
    }
    // Resolve from the work directory as well, so a replaced staging root is rejected.
    resolveContainedPlatformPath(workDir, path.basename(stagingDir));
    return workDir;
  }

  function scopedInput(artifactId: string) {
    assertTaskInputAccess(scope, artifactId);
    const artifact = artifacts.getArtifact(artifactId);
    if (!artifact || artifact.projectId !== projectId) {
      throw new PlatformScopeError(`Artifact '${artifactId}' is unavailable to the bound task`);
    }
    return artifact;
  }

  const registered: PlatformWorkerToolName[] = [];
  function register<Shape extends z.ZodRawShape>(
    name: PlatformWorkerToolName,
    description: string,
    inputSchema: z.ZodObject<Shape>,
    action: (input: z.output<z.ZodObject<Shape>>) => unknown,
  ) {
    server.registerTool(
      name,
      { description, inputSchema: inputSchema.strict() },
      (input): CallToolResult => {
        try {
          return { content: [{ type: "text", text: JSON.stringify(action(input), null, 2) }] };
        } catch (error) {
          return buildMcpErrorResult(error, name);
        }
      },
    );
    registered.push(name);
    options?.onToolRegistered?.(name);
  }

  register(
    PLATFORM_WORKER_TOOLS[0],
    "Read the bound task, attempt, allowed input metadata and output requirements.",
    z.object({}).describe("Uses the task and attempt bound to this session."),
    () => {
      const { task, attempt } = taskContext();
      const inputArtifacts = [...allowedInputIds].flatMap((artifactId) => {
        const artifact = artifacts.getArtifact(artifactId);
        return artifact?.projectId === projectId ? [inputMetadata(artifact)] : [];
      });
      const visibleInputs = new Set(inputArtifacts.map(({ id }) => id));
      const { outputSpec, checks, budget } = task;
      return {
        task: {
          ...task,
          inputArtifacts: task.inputArtifacts.filter(({ artifactId }) =>
            visibleInputs.has(artifactId),
          ),
          outputArtifactIds: task.outputArtifactIds.filter((id) => visibleInputs.has(id)),
          activeAttemptId: task.activeAttemptId === attemptId ? attemptId : undefined,
        },
        attempt: {
          ...attempt,
          inputHashes: Object.fromEntries(
            Object.entries(attempt.inputHashes).filter(([id]) => visibleInputs.has(id)),
          ),
          outputArtifactIds: attempt.outputArtifactIds.filter((id) => visibleInputs.has(id)),
        },
        inputArtifacts,
        stagingDir,
        outputSpec,
        checks,
        budget,
      };
    },
  );

  register(
    PLATFORM_WORKER_TOOLS[1],
    "Read a declared input artifact after verifying its immutable content.",
    z.object({
      artifactId: EntityIdSchema.describe("A declared input artifact ID from the task contract."),
      encoding: z
        .enum(["utf8", "base64", "metadata_only"])
        .optional()
        .describe("Response format. Defaults to UTF-8."),
      maxBytes: z
        .number()
        .int()
        .nonnegative()
        .safe()
        .optional()
        .describe("Maximum content bytes to read. Defaults to 512 KiB."),
    }),
    ({ artifactId, encoding = "utf8", maxBytes = DEFAULT_MAX_INPUT_BYTES }) => {
      const artifact = scopedInput(artifactId);
      const { attempt } = taskContext();
      const pinnedHash = Object.hasOwn(attempt.inputHashes, artifactId)
        ? attempt.inputHashes[artifactId]
        : undefined;
      if (
        (pinnedHash !== undefined && artifact.sha256 !== pinnedHash) ||
        !artifacts.verifyIntegrity(artifactId).ok
      ) {
        throw new Error(`Input artifact '${artifactId}' failed CAS integrity verification`);
      }
      const metadata = inputMetadata(artifact);
      if (encoding === "metadata_only") return { artifact: metadata };
      const content = readPrefix(
        artifacts.resolveCasAbsolutePath(artifact),
        Math.min(maxBytes, artifact.size),
      );
      return {
        artifact: metadata,
        encoding,
        content: content.toString(encoding),
        bytesRead: content.length,
        truncated: content.length < artifact.size,
      };
    },
  );

  register(
    PLATFORM_WORKER_TOOLS[2],
    "Write one UTF-8 or base64-encoded file into the bound attempt staging directory.",
    z.object({
      stagedRelativePath: z
        .string()
        .min(1)
        .max(260)
        .describe("File path relative to the attempt staging directory."),
      contentUtf8: z
        .string()
        .optional()
        .describe("Text content. Supply exactly one content field."),
      contentBase64: z
        .string()
        .base64()
        .optional()
        .describe("Binary content as base64. Supply exactly one content field."),
    }),
    ({ stagedRelativePath, contentUtf8, contentBase64 }) => {
      if ((contentUtf8 === undefined) === (contentBase64 === undefined)) {
        throw new Error("Provide exactly one of 'contentUtf8' or 'contentBase64'");
      }
      taskContext();
      attemptWorkDir();
      const absolutePath = assertTaskStagingWriteAccess(scope, stagedRelativePath);
      const content =
        contentUtf8 !== undefined
          ? Buffer.from(contentUtf8, "utf8")
          : Buffer.from(contentBase64 ?? "", "base64");
      writeAtomically(stagingDir, absolutePath, content);
      return {
        stagedRelativePath,
        absolutePath,
        size: content.length,
        sha256: sha256Buffer(content),
      };
    },
  );

  register(
    PLATFORM_WORKER_TOOLS[3],
    "Record a result manifest for the bound attempt for coordinator validation.",
    WorkerSubmissionSchema.omit({ attemptId: true, taskId: true }).extend({
      summary: WorkerSubmissionSchema.shape.summary.describe(
        "Brief summary of the attempt result.",
      ),
      outputs: WorkerSubmissionSchema.shape.outputs.describe(
        "Files already written to the attempt staging directory.",
      ),
      patches: WorkerSubmissionSchema.shape.patches.describe(
        "Domain patches for the coordinator to validate.",
      ),
      selfChecks: WorkerSubmissionSchema.shape.selfChecks.describe(
        "Checks performed by the worker.",
      ),
    }),
    (input) => {
      taskContext();
      const workDir = attemptWorkDir();
      const submission = WorkerSubmissionSchema.parse({ ...input, attemptId, taskId });
      for (const { stagedRelativePath } of submission.outputs) {
        const filename = assertTaskStagingWriteAccess(scope, stagedRelativePath);
        if (!fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) {
          throw new Error(`Expected a staged regular file at '${stagedRelativePath}'`);
        }
      }
      const submissionPath = resolveContainedPlatformPath(workDir, "submission.json");
      writeAtomically(workDir, submissionPath, JSON.stringify(submission, null, 2));
      store.appendPlatformEvent({
        projectId,
        planId,
        taskId,
        attemptId,
        type: "worker.submission_recorded",
        payload: {
          submissionPath,
          outputCount: submission.outputs.length,
          patchCount: submission.patches.length,
        },
      });
      return { attemptId, taskId, submissionPath, outputCount: submission.outputs.length };
    },
  );

  return registered;
}
