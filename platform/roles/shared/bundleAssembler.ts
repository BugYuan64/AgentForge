import fs from "node:fs";
import path from "node:path";
import { resolveContainedPlatformPath } from "../../core/paths.js";
import type { ToolDriverRegistry } from "../../plugins/toolDriver.js";
import { resolveRoleTaskSkills, type SkillStyleMode } from "../../skills/resolver.js";
import type { SkillCatalogEntryLike } from "../../skills/staging.js";

export interface AssembleWorkerBundleOptions {
  repoRoot: string;
  workerDir: string;
  agentsMd: string;
  taskBrief: string;
  userStyleNotes?: string;
  briefFilename?: string;
  contextFiles?: Record<string, string>;
  attachments?: string[];
  domain?: string;
  role?: "brain" | "director" | "visual_reviewer" | "worker" | `worker:${string}`;
  taskMode?: string;
  designatedSkills?: string[];
  requiredSkills?: string[];
  defaultSkills?: string[];
  styleSkills?: string[];
  autoMatchStyles?: boolean;
  skillCatalog?: readonly SkillCatalogEntryLike[];
  toolDriverIds?: string[];
  toolDriverRegistry?: ToolDriverRegistry;
  skillSearchRoots?: string[];
  configPath?: string;
  autoDiscoverByMetadata?: boolean;
  writeEmptyMcpConfig?: boolean;
  createOutputDir?: boolean;
}

export interface AssembledWorkerBundle {
  workerDir: string;
  outputDir: string;
  contextDir: string;
  attachmentsDir: string;
  agentsMdPath: string;
  briefPath: string;
  mcpConfigPath: string;
  stagedAttachmentPaths: string[];
  stagedSkillPaths: string[];
  styleMode: SkillStyleMode;
  matchedStyleSkillIds: string[];
  availableStyleSkillIds: string[];
  skippedDisabledSkills: string[];
  skillSection: string;
}

function sanitizeAttachmentName(filePath: string, index: number): string {
  const base = path.basename(filePath).replace(/[^A-Za-z0-9._-]+/g, "_");
  const safe = base.replace(/^\.+/, "") || `attachment_${index + 1}`;
  return `${String(index + 1).padStart(2, "0")}_${safe}`;
}

/**
 * Shared isolated bundle builder for Platform Director, Platform Visual Reviewer,
 * Modeling/Game/Video/Image coders, and custom Zero-MCP workers.
 */
export function assembleWorkerBundle(options: AssembleWorkerBundleOptions): AssembledWorkerBundle {
  const workerDir = path.resolve(options.workerDir);
  const outputDir = path.join(workerDir, "output");
  const contextDir = path.join(workerDir, "context");
  const attachmentsDir = path.join(workerDir, "attachments");

  fs.mkdirSync(workerDir, { recursive: true });
  if (options.createOutputDir !== false) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  fs.mkdirSync(contextDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const agentsMdPath = path.join(workerDir, "AGENTS.md");
  fs.writeFileSync(agentsMdPath, `${options.agentsMd.trim()}\n`, "utf8");

  if (options.contextFiles) {
    for (const [relPath, content] of Object.entries(options.contextFiles)) {
      const target = resolveContainedPlatformPath(contextDir, relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf8");
    }
  }

  const stagedAttachmentPaths: string[] = [];
  for (const [index, rawAttachment] of (options.attachments ?? []).entries()) {
    const resolved = path.resolve(rawAttachment);
    const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink()) continue;
    const dest = path.join(attachmentsDir, sanitizeAttachmentName(resolved, index));
    fs.copyFileSync(resolved, dest);
    stagedAttachmentPaths.push(dest);
  }

  const resolvedSkills = resolveRoleTaskSkills({
    repoRoot: options.repoRoot,
    targetDir: workerDir,
    domain: options.domain,
    role: options.role,
    taskMode: options.taskMode,
    taskBrief: options.taskBrief,
    userStyleNotes: options.userStyleNotes,
    explicitSkills: options.designatedSkills,
    requiredSkills: options.requiredSkills,
    defaultSkills: options.defaultSkills,
    styleSkills: options.styleSkills,
    autoMatchStyles: options.autoMatchStyles,
    toolDriverIds: options.toolDriverIds,
    toolDriverRegistry: options.toolDriverRegistry,
    skillSearchRoots: options.skillSearchRoots,
    skillCatalog: options.skillCatalog,
    configPath: options.configPath,
    autoDiscoverByMetadata: options.autoDiscoverByMetadata,
  });

  const briefFilename = options.briefFilename ?? "TASK_BRIEF.md";
  const briefPath = resolveContainedPlatformPath(workerDir, briefFilename);
  const fullBrief = [options.taskBrief.trim(), resolvedSkills.skillSection]
    .filter(Boolean)
    .join("\n\n");
  fs.writeFileSync(briefPath, `${fullBrief}\n`, "utf8");

  const mcpConfigPath = path.join(workerDir, "mcp-config.json");
  if (options.writeEmptyMcpConfig !== false) {
    fs.writeFileSync(mcpConfigPath, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`, "utf8");
  }

  return {
    workerDir,
    outputDir,
    contextDir,
    attachmentsDir,
    agentsMdPath,
    briefPath,
    mcpConfigPath,
    stagedAttachmentPaths,
    stagedSkillPaths: resolvedSkills.stagedSkillPaths,
    styleMode: resolvedSkills.styleMode,
    matchedStyleSkillIds: resolvedSkills.matchedStyleSkillIds,
    availableStyleSkillIds: resolvedSkills.availableStyleSkillIds,
    skippedDisabledSkills: resolvedSkills.skippedDisabledSkills,
    skillSection: resolvedSkills.skillSection,
  };
}
