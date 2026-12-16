import fs from "node:fs";
import { z } from "zod";
import { normalizePlatformRelativePath, resolveContainedPlatformPath } from "../core/paths.js";

export const PlatformToolSetSchema = z.enum(["full", "control", "direct", "worker"]);
export type PlatformToolSet = z.infer<typeof PlatformToolSetSchema>;

export const PLATFORM_CONTROL_TOOLS = [
  "platform_capabilities",
  "creation_project",
  "plan_manage",
  "run_control",
  "artifact_manage",
  "patch_submit",
] as const;
export type PlatformControlToolName = (typeof PLATFORM_CONTROL_TOOLS)[number];

export const PLATFORM_WORKER_TOOLS = [
  "worker_get_task_contract",
  "worker_read_input_artifact",
  "worker_stage_output",
  "worker_submit_result",
] as const;
export type PlatformWorkerToolName = (typeof PLATFORM_WORKER_TOOLS)[number];

export interface TaskScopeContext {
  projectId: string;
  planId: string;
  taskId: string;
  attemptId: string;
  capabilities: string[];
  allowedInputArtifactIds: string[];
  stagingDir: string;
}

export class PlatformScopeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PlatformScopeError";
  }
}

export function assertTaskProjectAccess(scope: TaskScopeContext, projectId: string): void {
  if (scope.projectId !== projectId) {
    throw new PlatformScopeError(`Project '${projectId}' is outside the worker task scope`);
  }
}

export function assertTaskInputAccess(scope: TaskScopeContext, artifactId: string): void {
  if (!scope.allowedInputArtifactIds.includes(artifactId)) {
    throw new PlatformScopeError(`Artifact '${artifactId}' is outside the worker input scope`);
  }
}

export function assertTaskCapabilityAccess(scope: TaskScopeContext, capability: string): void {
  if (scope.capabilities.length > 0 && !scope.capabilities.includes(capability)) {
    throw new PlatformScopeError(`Capability '${capability}' is outside the worker task scope`);
  }
}

export function assertTaskStagingWriteAccess(
  scope: TaskScopeContext,
  stagedRelativePath: string,
): string {
  try {
    const relativePath = normalizePlatformRelativePath(stagedRelativePath);
    if (relativePath.includes(":")) {
      throw new Error("Staged output paths cannot contain a colon");
    }
    if (
      process.platform === "win32" &&
      relativePath.split("/").some((segment) => /[. ]$/.test(segment))
    ) {
      throw new Error("Windows path segments cannot end with a dot or space");
    }
    const root = fs.lstatSync(scope.stagingDir, { throwIfNoEntry: false });
    if (root && !root.isDirectory()) {
      throw new Error("Staging root must be a directory");
    }
    return resolveContainedPlatformPath(scope.stagingDir, stagedRelativePath);
  } catch (error) {
    throw new PlatformScopeError(`Invalid staged output path '${stagedRelativePath}'`, {
      cause: error,
    });
  }
}
