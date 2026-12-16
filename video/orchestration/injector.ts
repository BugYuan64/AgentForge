import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type ExternalMcpPlugin,
  type SkillPlugin,
  type WorkerRole,
  WorkerRoleSchema,
} from "../contracts/index.js";
import { shortId } from "../core/hash.js";
import { PathSecurityError, resolveContainedPath } from "../core/paths.js";

export interface IsolatedWorkerBundle {
  workerId: string;
  role: WorkerRole;
  workerDir: string;
  agentsMdPath: string;
  skillPaths: string[];
  mcpConfigPath: string;
  mcpArgs: string[];
  companionMcpIds: string[];
  companionMcps: ExternalMcpPlugin[];
}

function segment(value: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) || value.endsWith(".")) {
    throw new PathSecurityError(`Invalid worker bundle path segment: ${value}`);
  }
  return value;
}

/**
 * Resolves a designated skill from project-local `presets/skills/` first, then
 * falls back (read-only) to the user's mirrored Codex/Antigravity skill catalogs.
 * Never mutates global directories.
 */
export function resolveSkillSourceFile(
  repoRoot: string,
  skillName: string,
  skillCatalog?: SkillPlugin[],
): { source: string; origin: "registry" | "project" | "user_catalog" } | undefined {
  const safeName = segment(skillName);
  if (skillCatalog?.length) {
    const entry = skillCatalog.find((skill) => skill.id === safeName && skill.enabled);
    if (entry) {
      const candidate = path.isAbsolute(entry.path)
        ? entry.path
        : path.resolve(repoRoot, entry.path);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { source: candidate, origin: "registry" };
      }
    }
  }
  const projectSource = resolveContainedPath(repoRoot, `presets/skills/${safeName}/SKILL.md`);
  if (fs.lstatSync(projectSource, { throwIfNoEntry: false })?.isFile()) {
    return { source: projectSource, origin: "project" };
  }

  const home = os.homedir();
  const catalogRoots = [
    process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, "skills") : undefined,
    path.join(home, ".codex", "skills"),
    path.join(home, ".gemini", "config", "skills"),
  ].filter((root): root is string => Boolean(root));

  for (const catalogRoot of catalogRoots) {
    const candidate = path.join(catalogRoot, safeName, "SKILL.md");
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return { source: candidate, origin: "user_catalog" };
    }
  }
  return undefined;
}

export function prepareIsolatedWorkerBundle(options: {
  repoRoot: string;
  dataRoot: string;
  runId: string;
  workerId?: string;
  role: WorkerRole;
  projectId: string;
  shotId?: string;
  skills: string[];
  skillCatalog?: SkillPlugin[];
  companionMcps?: ExternalMcpPlugin[];
  taskBrief: string;
}): IsolatedWorkerBundle {
  const { repoRoot, projectId, shotId } = options;
  const role = WorkerRoleSchema.parse(options.role);
  const dataRoot = path.resolve(options.dataRoot);
  const workerId = segment(options.workerId ?? shortId(role));
  const workerDir = resolveContainedPath(
    dataRoot,
    `runs/${segment(options.runId)}/workers/${workerId}`,
  );
  const charter = resolveContainedPath(repoRoot, `presets/roles/${role}.AGENTS.md`);
  const resolvedSkills = [...new Set(options.skills)].flatMap((skill) => {
    const safeName = segment(skill);
    const found = resolveSkillSourceFile(repoRoot, safeName, options.skillCatalog);
    return found
      ? [{ name: safeName, relative: `skills/${safeName}/SKILL.md`, source: found.source }]
      : [];
  });
  const selectedMcps = (options.companionMcps ?? []).filter((mcp) => {
    if (!mcp.enabled || mcp.id === "videocreator") return false;
    segment(mcp.id);
    return mcp.transport === "http" ? Boolean(mcp.url) : Boolean(mcp.command);
  });

  fs.mkdirSync(path.dirname(workerDir), { recursive: true });
  fs.mkdirSync(workerDir);
  const agentsMdPath = path.join(workerDir, "AGENTS.md");
  fs.copyFileSync(charter, agentsMdPath);
  const skillPaths = resolvedSkills.map(({ relative, source }) => {
    const destination = path.join(workerDir, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    return destination;
  });

  const skillSection =
    resolvedSkills.length > 0
      ? [
          "## Skill Designation (MANDATORY — Orchestrator-Triaged)",
          "Explicitly read and apply ONLY the following designated skills staged in this worker directory:",
          ...resolvedSkills.map(
            (s) => `- \`${s.name}\`: \`${s.relative}\` (source: \`${s.source}\`)`,
          ),
          "- Scope override: skip dev/preview server startup, browser visual QA, Git commit/push, and `memory-and-audit` — those belong exclusively to the Brain/Orchestrator.",
          "- Do NOT read unspecified skills or `MEMORY.md`.",
        ].join("\n")
      : "## Skill Designation (MANDATORY)\n- No skill is designated for this task; do NOT read any `SKILL.md` files.";

  const mcpSection =
    selectedMcps.length > 0
      ? [
          "## Companion MCP Servers (Orchestrator-Selected)",
          "In addition to the role-scoped `videocreator` MCP server, the following companion MCPs are attached for this task:",
          ...selectedMcps.map((m) => `- \`${m.id}\` (${m.name}): ${m.purpose || m.transport}`),
        ].join("\n")
      : "## Companion MCP Servers\n- Only the role-scoped `videocreator` MCP server is attached for this task.";

  const briefDocument = `${options.taskBrief.trim()}\n\n${skillSection}\n\n${mcpSection}\n`;
  fs.writeFileSync(path.join(workerDir, "TASK_BRIEF.md"), briefDocument, "utf8");

  const mcpConfigPath = path.join(workerDir, "mcp-config.json");
  const tsxCli = path.resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
  const mcpEntry = path.resolve(repoRoot, "video/mcp/cli.ts");
  const mcpArgs = [tsxCli, mcpEntry, "--role", role, "--project", projectId];
  if (shotId !== undefined) mcpArgs.push("--shot", shotId);
  mcpArgs.push("--data-root", dataRoot);
  const mcpServers: Record<string, unknown> = {
    videocreator: {
      command: process.execPath,
      args: mcpArgs,
      cwd: path.resolve(repoRoot),
    },
  };
  for (const mcp of selectedMcps) {
    if (mcp.transport === "http" && mcp.url) {
      mcpServers[mcp.id] = { type: "http", url: mcp.url };
    } else if (mcp.command) {
      mcpServers[mcp.id] = {
        command: mcp.command,
        args: mcp.args,
        ...(Object.keys(mcp.env).length > 0 ? { env: mcp.env } : {}),
      };
    }
  }
  fs.writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers }, null, 2)}\n`, "utf8");
  return {
    workerId,
    role,
    workerDir,
    agentsMdPath,
    skillPaths,
    mcpConfigPath,
    mcpArgs,
    companionMcpIds: selectedMcps.map((m) => m.id),
    companionMcps: selectedMcps,
  };
}
