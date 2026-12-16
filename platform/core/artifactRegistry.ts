import fs from "node:fs";
import path from "node:path";
import { type Artifact, ArtifactSchema, type CreationProject } from "../contracts/index.js";
import { platformShortId, sha256Buffer, sha256FileStream } from "./hash.js";
import {
  copyFileSafeCow,
  normalizePlatformRelativePath,
  resolveContainedPlatformPath,
} from "./paths.js";
import {
  PlatformNotFoundError,
  PlatformRevisionConflictError,
  type PlatformStore,
} from "./store.js";

type CommitFileInput = Pick<Artifact, "projectId" | "kind"> &
  Partial<
    Pick<
      Artifact,
      | "filename"
      | "mimeType"
      | "metadata"
      | "producerTaskId"
      | "producerAttemptId"
      | "planId"
      | "planRevision"
      | "inputArtifactHashes"
      | "sourceMode"
      | "status"
      | "verified"
      | "supersedesArtifactId"
    >
  > & { sourcePath: string; targetRelativePath?: string; bumpProjectRevision?: boolean };

type DirectArtifactInput = Pick<Artifact, "projectId" | "kind" | "filename"> &
  Partial<Pick<Artifact, "mimeType" | "metadata">> & { sourcePath?: string; buffer?: Buffer };

type AcceptArtifactOptions = {
  expectedPlanRevision?: number;
  expectedInputHashes?: Record<string, string>;
  deliverableId?: string;
  acceptedBy?: string;
  note?: string;
};

type FileDigest = ReturnType<typeof sha256FileStream>;

function safeFilename(raw: string): string {
  const basename = path.posix.basename(raw.replaceAll("\\", "/"));
  let filename = basename
    .replace(/[<>:"|?*\x00-\x1f]/g, "_")
    .trim()
    .replace(/[. ]+$/, "");
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[. ]|$)/i.test(filename)) {
    filename = `_${filename}`;
  }
  filename = filename.slice(0, 180);
  while (Buffer.byteLength(filename) > 240) filename = filename.slice(0, -1);
  return filename.replace(/[. ]+$/, "") || "artifact";
}

function digestFile(filename: string): FileDigest {
  if (!fs.statSync(filename).isFile()) throw new Error(`Expected a regular file: ${filename}`);
  return sha256FileStream(filename);
}

export class ArtifactRegistry {
  constructor(private readonly store: PlatformStore) {}

  resolveCasAbsolutePath(artifact: Artifact): string {
    return resolveContainedPlatformPath(this.store.dataRoot, artifact.casRelativePath);
  }

  resolveArtifactAbsolutePath(artifact: Artifact): string {
    const casPath = this.resolveCasAbsolutePath(artifact);
    return fs.existsSync(casPath)
      ? casPath
      : resolveContainedPlatformPath(this.store.dataRoot, artifact.relativePath);
  }

  stageInputCopy(artifact: Artifact, destinationPath: string): FileDigest {
    const casPath = this.resolveCasAbsolutePath(artifact);
    this.assertDigest(casPath, artifact);

    const destination = path.resolve(destinationPath);
    const parent = path.dirname(destination);
    const casRoot = resolveContainedPlatformPath(this.store.dataRoot, "artifacts/cas");
    const assertOutsideCas = (directory: string) => {
      const relative = path.relative(casRoot, directory);
      if (relative === "" || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..")) {
        throw new Error("Staged input destination must be outside the CAS");
      }
    };
    assertOutsideCas(parent);
    fs.mkdirSync(parent, { recursive: true });
    assertOutsideCas(fs.realpathSync(parent));

    const temporaryPath = path.join(parent, platformShortId(".artifact-stage"));
    try {
      copyFileSafeCow(casPath, temporaryPath);
      const digest = this.assertDigest(temporaryPath, artifact);
      fs.renameSync(temporaryPath, destination);
      return digest;
    } finally {
      fs.rmSync(temporaryPath, { force: true });
    }
  }

  commitFile(input: CommitFileInput): Artifact {
    return this.commit(input, input.sourcePath).artifact;
  }

  registerDirectArtifact(input: DirectArtifactInput): {
    artifact: Artifact;
    projectRevision: number;
  } {
    const { buffer, sourcePath, ...artifact } = input;
    const source = sourcePath ?? buffer;
    if (source === undefined || (sourcePath !== undefined && buffer !== undefined)) {
      throw new Error("Provide exactly one direct artifact sourcePath or buffer");
    }
    return this.commit(
      { ...artifact, sourceMode: "direct", status: "recorded", verified: false },
      source,
    );
  }

  markVerified(artifactId: string, options: { note?: string } = {}): Artifact {
    return this.store.transaction(() => {
      const artifact = this.requireArtifact(artifactId);
      if (artifact.status === "superseded" || artifact.status === "rejected") {
        throw new Error(`Cannot verify ${artifact.status} artifact '${artifactId}'`);
      }
      this.assertDigest(this.resolveCasAbsolutePath(artifact), artifact);
      return this.saveDecision(artifact, "verified", true, options.note);
    });
  }

  markConflict(artifactId: string, note: string): Artifact {
    return this.store.transaction(() =>
      this.saveDecision(this.requireArtifact(artifactId), "conflict", false, note),
    );
  }

  acceptArtifact(
    artifactId: string,
    options: AcceptArtifactOptions = {},
  ): { artifact: Artifact; project: CreationProject } {
    return this.store.transaction(() => {
      const artifact = this.requireArtifact(artifactId);
      if (artifact.status === "superseded" || artifact.status === "rejected") {
        throw new Error(`Cannot accept ${artifact.status} artifact '${artifactId}'`);
      }
      this.verifyAcceptancePlan(artifact, options.expectedPlanRevision);
      this.verifyAcceptanceInputs(artifact, options.expectedInputHashes);
      this.assertDigest(this.resolveCasAbsolutePath(artifact), artifact);

      const project = this.store.requireCreationProject(artifact.projectId);
      if (
        options.deliverableId !== undefined &&
        !project.deliverables.some((d) => d.id === options.deliverableId)
      ) {
        throw new PlatformNotFoundError(`Deliverable '${options.deliverableId}' not found`);
      }
      const now = new Date().toISOString();
      const saved = this.store.saveArtifact(
        ArtifactSchema.parse({
          ...artifact,
          status: "accepted",
          verified: true,
          decisionNote: options.note ?? artifact.decisionNote,
          updatedAt: now,
        }),
      );
      const updatedProject = this.store.bumpCreationProjectRevision(project.id, (current) => ({
        ...current,
        deliverables: current.deliverables.map((deliverable) =>
          deliverable.id === options.deliverableId
            ? {
                ...deliverable,
                selectedArtifactId: artifactId,
                acceptedAt: now,
                acceptedBy: options.acceptedBy,
              }
            : deliverable,
        ),
      }));
      this.recordArtifactEvent(saved, "artifact.accepted", {
        deliverableId: options.deliverableId,
        acceptedBy: options.acceptedBy,
        note: options.note,
        projectRevision: updatedProject.revision,
      });
      return { artifact: saved, project: updatedProject };
    });
  }

  rejectArtifact(artifactId: string, note: string): Artifact {
    return this.recordDecision(artifactId, "rejected", note);
  }

  supersedeArtifact(artifactId: string, note?: string): Artifact {
    return this.recordDecision(artifactId, "superseded", note);
  }

  verifyIntegrity(artifactId: string): {
    ok: boolean;
    expectedSha256: string;
    actualSha256?: string;
    reason?: string;
  } {
    const artifact = this.requireArtifact(artifactId);
    const expectedSha256 = artifact.sha256;
    try {
      const actual = digestFile(this.resolveCasAbsolutePath(artifact));
      if (actual.sha256 !== expectedSha256 || actual.size !== artifact.size) {
        return {
          ok: false,
          expectedSha256,
          actualSha256: actual.sha256,
          reason: "CAS digest mismatch",
        };
      }
      return { ok: true, expectedSha256, actualSha256: actual.sha256 };
    } catch (error) {
      return {
        ok: false,
        expectedSha256,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  getArtifact(artifactId: string): Artifact | undefined {
    return this.store.getArtifact(artifactId);
  }

  listArtifacts(filter?: Parameters<PlatformStore["listArtifacts"]>[0]): Artifact[] {
    return this.store.listArtifacts(filter);
  }

  private commit(
    input: Omit<CommitFileInput, "sourcePath">,
    source: string | Buffer,
  ): { artifact: Artifact; projectRevision: number } {
    let logicalPath: string | undefined;
    try {
      return this.store.transaction(() => {
        const project = this.store.requireCreationProject(input.projectId);
        const digest =
          typeof source === "string"
            ? digestFile(source)
            : { sha256: sha256Buffer(source), size: source.byteLength };
        const id = platformShortId("artifact");
        const targetRelativePath =
          input.targetRelativePath === undefined
            ? undefined
            : normalizePlatformRelativePath(input.targetRelativePath);
        const filename = safeFilename(
          input.filename ??
            targetRelativePath ??
            (typeof source === "string" ? source : "artifact"),
        );
        const now = new Date().toISOString();
        const artifact = ArtifactSchema.parse({
          ...input,
          ...digest,
          id,
          filename,
          relativePath: `creation-projects/${project.id}/artifacts/${id}/${filename}`,
          casRelativePath: `artifacts/cas/${digest.sha256.slice(0, 2)}/${digest.sha256}`,
          metadata:
            targetRelativePath === undefined
              ? input.metadata
              : { ...input.metadata, targetRelativePath },
          createdAt: now,
          updatedAt: now,
        });
        const casPath = this.resolveCasAbsolutePath(artifact);
        this.writeCas(casPath, source, digest);
        logicalPath = resolveContainedPlatformPath(this.store.dataRoot, artifact.relativePath);
        copyFileSafeCow(casPath, logicalPath);
        const saved = this.store.saveArtifact(artifact);
        const updatedProject =
          artifact.sourceMode === "direct" || input.bumpProjectRevision === true
            ? this.store.bumpCreationProjectRevision(project.id)
            : project;
        const event =
          saved.sourceMode === "direct" && saved.status === "recorded"
            ? "artifact.direct_recorded"
            : "artifact.committed";
        this.recordArtifactEvent(saved, event, {
          sha256: saved.sha256,
          kind: saved.kind,
          sourceMode: saved.sourceMode,
          projectRevision: updatedProject.revision,
        });
        return { artifact: saved, projectRevision: updatedProject.revision };
      });
    } catch (error) {
      if (logicalPath !== undefined) fs.rmSync(logicalPath, { force: true });
      throw error;
    }
  }

  private writeCas(casPath: string, source: string | Buffer, expected: FileDigest): void {
    if (fs.existsSync(casPath)) {
      this.assertDigest(casPath, expected);
      return;
    }
    const directory = path.dirname(casPath);
    fs.mkdirSync(directory, { recursive: true });
    const temporaryPath = path.join(directory, platformShortId(".artifact-commit"));
    try {
      if (typeof source === "string") copyFileSafeCow(source, temporaryPath);
      else fs.writeFileSync(temporaryPath, source, { flag: "wx" });
      this.assertDigest(temporaryPath, expected);
      // Publication is serialized by the store write transaction.
      if (fs.existsSync(casPath)) this.assertDigest(casPath, expected);
      else fs.renameSync(temporaryPath, casPath);
    } finally {
      fs.rmSync(temporaryPath, { force: true });
    }
  }

  private assertDigest(filename: string, expected: FileDigest): FileDigest {
    const actual = digestFile(filename);
    if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) {
      throw new Error(
        `Artifact integrity check failed for '${filename}' (expected ${expected.sha256} / ${expected.size} bytes, found ${actual.sha256} / ${actual.size} bytes)`,
      );
    }
    return actual;
  }

  private verifyAcceptancePlan(artifact: Artifact, expectedRevision?: number): void {
    const { planId, planRevision, producerTaskId } = artifact;
    if (planId === undefined || planRevision === undefined) return;
    if (expectedRevision !== undefined && planRevision !== expectedRevision) {
      throw new PlatformRevisionConflictError(
        `Artifact '${artifact.id}' expected plan revision ${expectedRevision}, found ${planRevision}`,
      );
    }
    const plan = this.store.getPlan(planId);
    if (!plan || plan.revision <= planRevision) return;
    const task =
      producerTaskId === undefined ? undefined : this.store.getTask(planId, producerTaskId);
    if (
      plan.status === "superseded" ||
      (producerTaskId !== undefined && !task) ||
      task?.status === "superseded" ||
      (task !== undefined && task.planRevision > planRevision)
    ) {
      throw new PlatformRevisionConflictError(
        `Artifact '${artifact.id}' belongs to a superseded task from plan revision ${planRevision}; current revision is ${plan.revision}`,
      );
    }
  }

  private verifyAcceptanceInputs(
    artifact: Artifact,
    expectedHashes: Record<string, string> = {},
  ): void {
    const hashes = new Map(Object.entries(artifact.inputArtifactHashes));
    for (const [id, expected] of Object.entries(expectedHashes)) {
      if (hashes.has(id) && hashes.get(id) !== expected) {
        throw new Error(`Expected input hash differs from the recorded hash for artifact '${id}'`);
      }
      hashes.set(id, expected);
    }
    for (const [id, expected] of hashes) {
      const input = this.requireArtifact(id);
      if (input.sha256 !== expected) throw new Error(`Input artifact '${id}' hash changed`);
      this.assertDigest(this.resolveCasAbsolutePath(input), input);
    }
  }

  private requireArtifact(id: string): Artifact {
    const artifact = this.store.getArtifact(id);
    if (!artifact) throw new PlatformNotFoundError(`Artifact '${id}' not found`);
    return artifact;
  }

  private recordDecision(id: string, status: "rejected" | "superseded", note?: string): Artifact {
    return this.store.transaction(() => {
      const artifact = this.requireArtifact(id);
      return this.saveDecision(artifact, status, artifact.verified, note);
    });
  }

  private saveDecision(
    artifact: Artifact,
    status: Artifact["status"],
    verified: boolean,
    note?: string,
  ): Artifact {
    const truncatedNote = note?.slice(0, 400);
    const saved = this.store.saveArtifact(
      ArtifactSchema.parse({
        ...artifact,
        status,
        verified,
        decisionNote: truncatedNote ?? artifact.decisionNote,
        updatedAt: new Date().toISOString(),
      }),
    );
    this.recordArtifactEvent(saved, `artifact.${status}`, { note: truncatedNote });
    return saved;
  }

  private recordArtifactEvent(
    artifact: Artifact,
    type: string,
    payload: Record<string, unknown>,
  ): void {
    this.store.appendPlatformEvent({
      projectId: artifact.projectId,
      planId: artifact.planId,
      taskId: artifact.producerTaskId,
      attemptId: artifact.producerAttemptId,
      type,
      payload: { ...payload, artifactId: artifact.id, status: artifact.status },
    });
  }
}
