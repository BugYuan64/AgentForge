import fs from "node:fs";
import {
  type Artifact,
  type CheckResult,
  CheckResultSchema,
  type CreationProject,
  type PlanTaskRecord,
  type TaskAttempt,
} from "../contracts/index.js";
import { platformShortId, sha256FileStream } from "./hash.js";
import { resolveContainedPlatformPath } from "./paths.js";
import type { PlatformStore } from "./store.js";

type AutomaticCheckContext = {
  project: CreationProject;
  task?: PlanTaskRecord;
  attempt?: TaskAttempt;
  artifact?: Artifact;
  artifactAbsolutePath?: string;
  workspaceRootOverride?: string;
  candidateWorkspaceRoots?: Record<string, string>;
  params?: Record<string, unknown>;
};

type UnsavedCheckResult = Omit<CheckResult, "id" | "createdAt">;

export type AutomaticCheckerFn = (
  input: AutomaticCheckContext,
) => Promise<UnsavedCheckResult> | UnsavedCheckResult;

type AutomaticCheckInput = AutomaticCheckContext & {
  checkerId: string;
  fallbackAdapterCheck?: (checkerId: string) => Promise<UnsavedCheckResult | undefined>;
};

type CreativeReviewInput = Pick<
  CheckResult,
  "projectId" | "planId" | "taskId" | "attemptId" | "artifactId" | "summary"
> & {
  reviewer: string;
  verdict: "passed" | "failed";
  blocking?: boolean;
  metrics?: Record<string, unknown>;
  evidence?: CheckResult["evidence"];
};

const INTEGRITY_CHECKER_ID = "core.artifact_integrity";

export class CheckRegistry {
  private readonly checkers = new Map<string, AutomaticCheckerFn>();

  constructor(private readonly store: PlatformStore) {
    this.registerChecker(INTEGRITY_CHECKER_ID, (input) => this.checkArtifactIntegrity(input));
  }

  registerChecker(checkerId: string, fn: AutomaticCheckerFn): void {
    this.checkers.set(checkerId, fn);
  }

  listRegisteredCheckers(): string[] {
    return [...this.checkers.keys()];
  }

  async runAutomaticCheck(input: AutomaticCheckInput): Promise<CheckResult> {
    const { checkerId, fallbackAdapterCheck, ...context } = input;
    const { project, task, attempt, artifact } = context;
    const checker = this.checkers.get(checkerId);
    let result: UnsavedCheckResult | undefined;
    let summary = `Automatic checker '${checkerId}' is unavailable`;
    try {
      result = checker ? await checker(context) : await fallbackAdapterCheck?.(checkerId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      summary = `Automatic checker '${checkerId}' could not run: ${detail}`.slice(0, 600);
    }
    const binding = task?.checks.find((check) => check.checkerId === checkerId);
    return this.recordCheck(
      {
        verdict: "unavailable",
        summary,
        ...result,
        checkerId,
        kind: "automatic",
        blocking: binding?.required ?? result?.blocking ?? true,
        projectId: project.id,
        planId: task?.planId ?? attempt?.planId ?? artifact?.planId ?? result?.planId,
        taskId: task?.id ?? attempt?.taskId ?? artifact?.producerTaskId ?? result?.taskId,
        attemptId: attempt?.attemptId ?? artifact?.producerAttemptId ?? result?.attemptId,
        artifactId: artifact?.id ?? result?.artifactId,
      },
      "check.recorded",
    );
  }

  recordCreativeReview(input: CreativeReviewInput): CheckResult {
    return this.recordCheck(
      { ...input, checkerId: "creative.review", kind: "creative" },
      "check.creative_recorded",
    );
  }

  listChecks(filter?: Parameters<PlatformStore["listCheckResults"]>[0]): CheckResult[] {
    return this.store.listCheckResults(filter);
  }

  hasBlockingFailure(checks: CheckResult[]): boolean {
    return checks.some(
      (check) => check.blocking && (check.verdict === "failed" || check.verdict === "unavailable"),
    );
  }

  private checkArtifactIntegrity(input: AutomaticCheckContext): UnsavedCheckResult {
    const { artifact, artifactAbsolutePath, project } = input;
    const check: UnsavedCheckResult = {
      projectId: project.id,
      artifactId: artifact?.id,
      checkerId: INTEGRITY_CHECKER_ID,
      kind: "automatic",
      verdict: "failed",
      blocking: true,
      summary: "Artifact is missing",
      metrics: {},
      evidence: [],
    };
    if (!artifact) return check;
    check.metrics = { expectedSha256: artifact.sha256 };
    try {
      const filename =
        artifactAbsolutePath ??
        resolveContainedPlatformPath(this.store.dataRoot, artifact.casRelativePath);
      if (!fs.statSync(filename).isFile()) {
        return { ...check, summary: "Artifact path does not refer to a regular file" };
      }
      const { sha256, size } = sha256FileStream(filename);
      check.metrics = { ...check.metrics, actualSha256: sha256, size };
      if (size === 0) return { ...check, summary: "Artifact file is empty" };
      if (sha256 !== artifact.sha256)
        return { ...check, summary: "Artifact SHA-256 does not match" };
      if (size !== artifact.size) return { ...check, summary: "Artifact size does not match" };
      return {
        ...check,
        verdict: "passed",
        summary: "Artifact size and SHA-256 verified",
        evidence: [{ label: "Verified artifact", artifactId: artifact.id, sha256, detail: "" }],
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ...check, summary: `Artifact could not be read: ${detail}`.slice(0, 600) };
    }
  }

  private recordCheck(
    input: Omit<CheckResult, "id" | "createdAt" | "blocking" | "metrics" | "evidence"> &
      Partial<Pick<CheckResult, "blocking" | "metrics" | "evidence">>,
    eventType: string,
  ): CheckResult {
    const check = CheckResultSchema.parse({
      ...input,
      id: platformShortId("check"),
      createdAt: new Date().toISOString(),
    });
    return this.store.transaction(() => {
      const saved = this.store.saveCheckResult(check);
      this.store.appendPlatformEvent({
        projectId: saved.projectId,
        planId: saved.planId,
        taskId: saved.taskId,
        attemptId: saved.attemptId,
        type: eventType,
        payload: {
          checkId: saved.id,
          artifactId: saved.artifactId,
          checkerId: saved.checkerId,
          verdict: saved.verdict,
          blocking: saved.blocking,
        },
      });
      return saved;
    });
  }
}
