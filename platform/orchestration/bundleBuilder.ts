import fs from "node:fs";
import path from "node:path";
import type {
  Artifact,
  CreationProject,
  Plan,
  PlanTaskRecord,
  TaskAttempt,
} from "../contracts/index.js";
import type { ArtifactRegistry } from "../core/artifactRegistry.js";
import { PlatformPathError, resolveContainedPlatformPath } from "../core/paths.js";
import {
  formatSkillDesignationSection,
  type SkillCatalogEntryLike,
  type StagedSkillRecord,
  stageDesignatedSkills,
} from "../skills/staging.js";

export interface TaskAttemptBundle {
  workDir: string;
  inputsDir: string;
  stagingDir: string;
  logPath: string;
  contractPath: string;
  mcpConfigPath: string;
  stagedSkills?: StagedSkillRecord[];
  skillPaths?: string[];
  compiledSpecPath?: string;
  zeroMcp?: boolean;
  stagedInputs: Record<
    string,
    {
      artifactId: string;
      kind: string;
      filename: string;
      sha256: string;
      stagedInputPath: string;
      metadata: Record<string, unknown>;
    }
  >;
}

type BundleInput = {
  repoRoot: string;
  dataRoot: string;
  project: CreationProject;
  plan: Plan;
  task: PlanTaskRecord;
  attempt: TaskAttempt;
  resolvedInputs: Record<string, Artifact>;
  artifactRegistry: ArtifactRegistry;
  mcpServerEntryArgs?: string[];
  skills?: ReadonlyArray<string>;
  skillSearchRoots?: ReadonlyArray<string>;
  skillCatalog?: ReadonlyArray<SkillCatalogEntryLike>;
  compiledSpecPath?: string;
  zeroMcp?: boolean;
};

export class TaskInputIntegrityError extends Error {}

function findUpstreamInput(
  input: BundleInput,
  artifactId: string,
  alias?: string,
): Artifact | undefined {
  const { artifactRegistry, project, plan, task, attempt } = input;
  for (const [id, sha256] of Object.entries(attempt.inputHashes)) {
    const output = artifactRegistry.getArtifact(id);
    if (
      !output ||
      output.projectId !== project.id ||
      output.planId !== plan.id ||
      output.sha256 !== sha256 ||
      !output.producerTaskId ||
      !task.dependsOn.includes(output.producerTaskId) ||
      (output.status !== "accepted" && output.status !== "candidate")
    )
      continue;
    if (
      id === artifactId ||
      output.producerTaskId === artifactId ||
      (alias !== undefined &&
        [
          output.id,
          output.producerTaskId,
          output.kind,
          output.filename,
          output.metadata.alias,
        ].includes(alias))
    ) {
      return output;
    }
  }
  return undefined;
}

function resolveInputs(input: BundleInput) {
  const { task, resolvedInputs, artifactRegistry } = input;
  const inputs = new Map(Object.entries(resolvedInputs));
  const byId = new Map([...inputs.values()].map((artifact) => [artifact.id, artifact]));
  for (const ref of task.inputArtifacts) {
    const registered = artifactRegistry.getArtifact(ref.artifactId);
    const artifact =
      byId.get(ref.artifactId) ??
      (registered?.status === "candidate" || registered?.status === "accepted"
        ? registered
        : undefined) ??
      inputs.get(ref.artifactId) ??
      (ref.alias === undefined ? undefined : inputs.get(ref.alias)) ??
      findUpstreamInput(input, ref.artifactId, ref.alias);
    if (!artifact) {
      if (ref.required)
        throw new TaskInputIntegrityError(`Required input '${ref.artifactId}' is missing`);
      continue;
    }
    if (ref.sha256 !== undefined && artifact.sha256 !== ref.sha256) {
      throw new TaskInputIntegrityError(
        `Input artifact '${artifact.id}' does not match the declared SHA-256`,
      );
    }
    const key = ref.alias ?? artifact.id;
    const existing = inputs.get(key);
    if (existing && existing.id !== artifact.id) {
      throw new TaskInputIntegrityError(`Input key '${key}' refers to multiple artifacts`);
    }
    inputs.set(key, artifact);
  }
  return inputs;
}

export function buildTaskAttemptBundle(input: BundleInput): TaskAttemptBundle {
  const { repoRoot, dataRoot, project, plan, task, attempt, artifactRegistry, mcpServerEntryArgs } =
    input;
  const workDir = resolveContainedPlatformPath(
    dataRoot,
    `task-runs/${plan.id}/${task.id}/${attempt.attemptId}`,
  );
  const inputsDir = resolveContainedPlatformPath(workDir, "inputs");
  const stagingDir = resolveContainedPlatformPath(workDir, "staging");
  const logPath = resolveContainedPlatformPath(workDir, "worker.log");
  const contractPath = resolveContainedPlatformPath(workDir, "TASK_CONTRACT.md");
  const mcpConfigPath = resolveContainedPlatformPath(workDir, "mcp-config.json");
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  const stagedInputs: TaskAttemptBundle["stagedInputs"] = Object.create(null);
  for (const [key, artifact] of resolveInputs(input)) {
    if (artifact.projectId !== project.id) {
      throw new TaskInputIntegrityError(
        `Input artifact '${artifact.id}' belongs to a different project`,
      );
    }
    if (
      [key, artifact.id].some(
        (name) => stagedInputs[name] && stagedInputs[name]?.artifactId !== artifact.id,
      )
    ) {
      throw new TaskInputIntegrityError(
        `Input key '${key}' conflicts with another artifact ID or alias`,
      );
    }
    const pinnedHash = attempt.inputHashes[artifact.id];
    if (pinnedHash !== undefined && pinnedHash !== artifact.sha256) {
      throw new TaskInputIntegrityError(
        `Input artifact '${artifact.id}' differs from the pinned attempt hash`,
      );
    }
    let staged = stagedInputs[artifact.id];
    if (!staged) {
      const filename = path.posix.basename(artifact.filename.replaceAll("\\", "/"));
      if (!filename || filename === "." || filename === ".." || filename.includes(":")) {
        throw new PlatformPathError(`Invalid staged input filename '${artifact.filename}'`);
      }
      const stagedInputPath = resolveContainedPlatformPath(inputsDir, `${artifact.id}/${filename}`);
      try {
        artifactRegistry.stageInputCopy(artifact, stagedInputPath);
      } catch (error) {
        // Copy and digest errors must never allow an unverified input into execution.
        throw new TaskInputIntegrityError(
          `Could not stage input artifact '${artifact.id}': ${String(error)}`,
          { cause: error },
        );
      }
      staged = {
        artifactId: artifact.id,
        kind: artifact.kind,
        filename: artifact.filename,
        sha256: artifact.sha256,
        stagedInputPath,
        metadata: artifact.metadata,
      };
      stagedInputs[artifact.id] = staged;
    }
    stagedInputs[key] = staged;
  }

  const requestedSkills = input.skills
    ? [...input.skills]
    : Array.isArray(task.parameters.skills)
      ? task.parameters.skills.filter(
          (s): s is string => typeof s === "string" && s.trim().length > 0,
        )
      : [];
  const skillSearchRoots = input.skillSearchRoots
    ? [...input.skillSearchRoots]
    : Array.isArray(task.parameters._skillSearchRoots)
      ? task.parameters._skillSearchRoots.filter(
          (r): r is string => typeof r === "string" && r.trim().length > 0,
        )
      : [];
  const stagedSkills =
    requestedSkills.length > 0
      ? stageDesignatedSkills({
          repoRoot,
          targetDir: workDir,
          skills: requestedSkills,
          skillSearchRoots,
          skillCatalog: input.skillCatalog,
        })
      : [];
  const skillPaths = stagedSkills.map((s) => s.stagedSkillPath);
  const zeroMcp = input.zeroMcp === true || task.parameters.zeroMcp === true;

  const rawCompiledSpecPath =
    input.compiledSpecPath ??
    (typeof task.parameters.compiledSpecPath === "string"
      ? task.parameters.compiledSpecPath
      : undefined);
  let stagedCompiledSpecPath: string | undefined;
  if (rawCompiledSpecPath) {
    const resolvedSpec = path.resolve(rawCompiledSpecPath);
    if (fs.statSync(resolvedSpec, { throwIfNoEntry: false })?.isFile()) {
      const contextDir = resolveContainedPlatformPath(workDir, "context");
      fs.mkdirSync(contextDir, { recursive: true });
      stagedCompiledSpecPath = resolveContainedPlatformPath(contextDir, "compiled-spec.json");
      fs.copyFileSync(resolvedSpec, stagedCompiledSpecPath);
    }
  }

  const contract = [
    `# Task ${task.id} — ${task.title}`,
    "## Objective",
    task.objective,
    `Capability: \`${task.capability}\``,
    formatSkillDesignationSection(stagedSkills),
    ...(stagedCompiledSpecPath
      ? [
          "## Staged Compiled Spec (Read-Only)",
          "- `context/compiled-spec.json` (refined prompt spec, anti-drift guardrails, and engine execution tokens)",
        ]
      : []),
    "## Parameters",
    `\`\`\`json\n${JSON.stringify(task.parameters, null, 2)}\n\`\`\``,
    "## Allowed input artifacts",
    ...Object.entries(stagedInputs).map(
      ([key, artifact]) =>
        `- \`${key}\` — artifact \`${artifact.artifactId}\`, SHA-256 \`${artifact.sha256}\`, staged at \`${artifact.stagedInputPath}\``,
    ),
    "## Output specification",
    `\`\`\`json\n${JSON.stringify(task.outputSpec, null, 2)}\n\`\`\``,
    "## Checks",
    `\`\`\`json\n${JSON.stringify(task.checks, null, 2)}\n\`\`\``,
    "## Budget",
    `\`\`\`json\n${JSON.stringify(task.budget, null, 2)}\n\`\`\``,
    "## Staging rules",
    zeroMcp
      ? "Zero-MCP mode: no MCP servers are attached. Write ALL output files strictly inside `staging/`; never modify shared project files directly."
      : "Write ALL output files strictly inside `staging/`; never modify shared project files directly; return structured domain patches via `worker_submit_result`.",
    `Staging directory: \`${stagingDir}\``,
  ].join("\n\n");
  fs.writeFileSync(contractPath, `${contract}\n`, { flag: "wx" });

  const tsxCli = path.resolve(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
  const tsxEntry = fs.existsSync(tsxCli) ? [tsxCli] : ["--import", "tsx"];
  const workerMcpEntry = path.resolve(repoRoot, "platform", "mcp", "workerCli.ts");
  const allowedInputArtifactIds = [
    ...new Set([
      ...Object.keys(attempt.inputHashes),
      ...task.inputArtifacts.map((ref) => ref.artifactId),
    ]),
  ];
  const args = mcpServerEntryArgs ?? [
    ...tsxEntry,
    workerMcpEntry,
    "--project",
    project.id,
    "--plan",
    plan.id,
    "--task",
    task.id,
    "--attempt",
    attempt.attemptId,
    "--staging-dir",
    stagingDir,
    "--capability",
    task.capability,
    "--allowed-inputs",
    allowedInputArtifactIds.join(","),
    "--data-root",
    path.resolve(dataRoot),
  ];
  const mcpServers = zeroMcp
    ? {}
    : {
        videocreator: { command: process.execPath, args, cwd: path.resolve(repoRoot) },
      };
  fs.writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers }, null, 2)}\n`, { flag: "wx" });

  return {
    workDir,
    inputsDir,
    stagingDir,
    logPath,
    contractPath,
    mcpConfigPath,
    stagedSkills,
    skillPaths,
    ...(stagedCompiledSpecPath ? { compiledSpecPath: stagedCompiledSpecPath } : {}),
    zeroMcp,
    stagedInputs,
  };
}
