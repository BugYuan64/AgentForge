import fs from "node:fs";
import path from "node:path";
import {
  ROLE_NEEDS_INPUT_FILENAME,
  type RoleContextFileValue,
  type RoleInstanceTarget,
} from "../../contracts/roles.js";
import { resolveContainedPlatformPath } from "../../core/paths.js";
import type { ToolDriverRegistry } from "../../plugins/toolDriver.js";
import { resolveRoleTaskSkills, type SkillStyleMode } from "../../skills/resolver.js";
import type { SkillCatalogEntryLike } from "../../skills/staging.js";
import { prepareVisionAttachment } from "./imageAttachmentPrep.js";

export interface BundleAttachmentSpec {
  path: string;
  prefix?: string;
  maxEdge?: number;
  quality?: number;
  maxBytesWithoutReencode?: number;
}

export interface AssembleWorkerBundleOptions {
  repoRoot: string;
  workerDir: string;
  agentsMd: string;
  /** Optional file path for AGENTS.md charter; falls back to `agentsMd` text when absent. */
  agentsMdSourcePath?: string;
  taskBrief: string;
  /** Optional hook to render the final TASK_BRIEF.md after context, attachments, and skills are staged. */
  buildTaskBrief?: (ctx: {
    workerDir: string;
    contextDir: string;
    outputDir: string;
    attachmentsDir: string;
    stagedContextPaths: string[];
    stagedAttachmentPaths: string[];
    skillSection: string;
    styleMode: SkillStyleMode;
    matchedStyleSkillIds: string[];
    availableStyleSkillIds: string[];
  }) => string;
  userStyleNotes?: string;
  briefFilename?: string;
  contextFiles?: Record<string, RoleContextFileValue>;
  attachments?: Array<string | BundleAttachmentSpec>;
  /** When true, prepares PNG/JPEG/WebP attachments via `prepareVisionAttachment` (resize + optimize). */
  prepareVisionAttachments?: boolean;
  defaultVisionMaxEdge?: number;
  defaultVisionQuality?: number;
  defaultVisionMaxBytesWithoutReencode?: number;
  domain?: string;
  role?: RoleInstanceTarget;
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
  resumeFromWorkDir?: string;
  resolvedAnswers?: Record<string, string>;
}

export interface AssembledWorkerBundle {
  workerDir: string;
  outputDir: string;
  contextDir: string;
  attachmentsDir: string;
  agentsMdPath: string;
  briefPath: string;
  fullBrief: string;
  mcpConfigPath: string;
  stagedContextPaths: string[];
  stagedAttachmentPaths: string[];
  stagedSkillPaths: string[];
  restoredDraftPaths?: string[];
  resolvedAnswersPath?: string;
  roleInstance?: string;
  styleMode: SkillStyleMode;
  matchedStyleSkillIds: string[];
  availableStyleSkillIds: string[];
  resolvedByTier: {
    role: string[];
    domain: string[];
    style: string[];
    platform: string[];
  };
  skippedDisabledSkills: string[];
  skillSection: string;
}

function sanitizeAttachmentName(filePath: string, index: number, prefix?: string): string {
  const base = path.basename(filePath).replace(/[^A-Za-z0-9._-]+/g, "_");
  const safe = base.replace(/^\.+/, "") || `attachment_${index + 1}`;
  if (prefix) {
    return `${prefix}-${safe}`;
  }
  return `${String(index + 1).padStart(2, "0")}_${safe}`;
}

function sanitizeVisionStem(filePath: string, index: number, prefix?: string): string {
  const stem =
    path.basename(filePath, path.extname(filePath)).replace(/[^a-zA-Z0-9._-]+/g, "_") ||
    `attachment_${index + 1}`;
  if (prefix) {
    return `${prefix}-${stem}`;
  }
  return `${String(index + 1).padStart(2, "0")}-${stem}`;
}

function restorePreviousOutputDrafts(resumeFromWorkDir: string, outputDir: string): string[] {
  const prevOutputDir = path.join(path.resolve(resumeFromWorkDir), "output");
  const rootStat = fs.lstatSync(prevOutputDir, { throwIfNoEntry: false });
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return [];
  const restored: string[] = [];
  const visit = (relDir: string, depth: number) => {
    const absDir = relDir ? path.join(prevOutputDir, relDir) : prevOutputDir;
    for (const entry of fs.readdirSync(absDir)) {
      if (entry === ".git" || entry === "node_modules" || entry === "__pycache__") continue;
      const relPosix = relDir ? `${relDir}/${entry}` : entry;
      if (relPosix === ROLE_NEEDS_INPUT_FILENAME || entry.endsWith(".bak")) continue;
      const absPath = path.join(prevOutputDir, relPosix);
      const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (depth < 6) visit(relPosix, depth + 1);
      } else if (stat.isFile()) {
        const dest = resolveContainedPlatformPath(outputDir, relPosix);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(absPath, dest);
        restored.push(`output/${relPosix}`);
      }
    }
  };
  visit("", 1);
  return restored.sort();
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
  if (
    options.agentsMdSourcePath &&
    fs.statSync(options.agentsMdSourcePath, { throwIfNoEntry: false })?.isFile()
  ) {
    fs.copyFileSync(options.agentsMdSourcePath, agentsMdPath);
  } else {
    fs.writeFileSync(agentsMdPath, `${options.agentsMd.trim()}\n`, "utf8");
  }

  const stagedContextPaths: string[] = [];
  if (options.contextFiles) {
    for (const [relPath, value] of Object.entries(options.contextFiles)) {
      const target = resolveContainedPlatformPath(contextDir, relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (typeof value === "string") {
        fs.writeFileSync(target, value, "utf8");
        stagedContextPaths.push(target);
      } else if (value.kind === "inline") {
        fs.writeFileSync(target, value.content, "utf8");
        stagedContextPaths.push(target);
      } else if (value.kind === "copy") {
        const resolvedSrc = path.resolve(value.sourcePath);
        const stat = fs.lstatSync(resolvedSrc, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.isSymbolicLink()) continue;
        fs.copyFileSync(resolvedSrc, target);
        stagedContextPaths.push(target);
      }
    }
  }

  const stagedAttachmentPaths: string[] = [];
  for (const [index, rawAttachment] of (options.attachments ?? []).entries()) {
    const spec: BundleAttachmentSpec =
      typeof rawAttachment === "string" ? { path: rawAttachment } : rawAttachment;
    const resolved = path.resolve(spec.path);
    const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink()) continue;

    if (options.prepareVisionAttachments && /\.(?:png|jpe?g|webp)$/i.test(resolved)) {
      const prepared = prepareVisionAttachment(resolved, {
        stagingDir: attachmentsDir,
        maxEdge: spec.maxEdge ?? options.defaultVisionMaxEdge ?? 1400,
        quality: spec.quality ?? options.defaultVisionQuality ?? 85,
        maxBytesWithoutReencode:
          spec.maxBytesWithoutReencode ??
          options.defaultVisionMaxBytesWithoutReencode ??
          400 * 1024,
        outputStem: sanitizeVisionStem(resolved, index, spec.prefix),
      });
      stagedAttachmentPaths.push(prepared.preparedPath);
    } else {
      const dest = path.join(attachmentsDir, sanitizeAttachmentName(resolved, index, spec.prefix));
      fs.copyFileSync(resolved, dest);
      stagedAttachmentPaths.push(dest);
    }
  }

  const restoredDraftPaths =
    options.resumeFromWorkDir && options.createOutputDir !== false
      ? restorePreviousOutputDrafts(options.resumeFromWorkDir, outputDir)
      : [];

  let resolvedAnswersPath: string | undefined;
  const normalizedAnswers: Record<string, string> = {};
  if (options.resolvedAnswers) {
    for (const [rawKey, rawVal] of Object.entries(options.resolvedAnswers)) {
      const key = rawKey.trim();
      const val = typeof rawVal === "string" ? rawVal.trim() : "";
      if (key && val) normalizedAnswers[key] = val;
    }
    if (Object.keys(normalizedAnswers).length > 0) {
      resolvedAnswersPath = resolveContainedPlatformPath(contextDir, "resolved-answers.json");
      fs.writeFileSync(
        resolvedAnswersPath,
        `${JSON.stringify({ schemaVersion: 1, answers: normalizedAnswers }, null, 2)}\n`,
        "utf8",
      );
      stagedContextPaths.push(resolvedAnswersPath);
    }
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
  const baseBrief = options.buildTaskBrief
    ? options.buildTaskBrief({
        workerDir,
        contextDir,
        outputDir,
        attachmentsDir,
        stagedContextPaths,
        stagedAttachmentPaths,
        skillSection: resolvedSkills.skillSection,
        styleMode: resolvedSkills.styleMode,
        matchedStyleSkillIds: resolvedSkills.matchedStyleSkillIds,
        availableStyleSkillIds: resolvedSkills.availableStyleSkillIds,
      })
    : [options.taskBrief.trim(), resolvedSkills.skillSection].filter(Boolean).join("\n\n");
  const answerEntries = Object.entries(normalizedAnswers);
  const resolvedAnswersSection =
    answerEntries.length > 0
      ? [
          "## Resolved User Decisions (Authoritative)",
          "The External Brain resolved your previous blocking questions. Apply these answers directly without asking again:",
          ...answerEntries.map(([id, answer]) => `- \`${id}\`: ${answer}`),
        ].join("\n")
      : "";
  const restoredDraftsSection =
    restoredDraftPaths.length > 0
      ? [
          "## Restored Draft Artifacts (Previous Run)",
          "These draft files from the previous run were copied into `output/` so you can continue in place:",
          ...restoredDraftPaths.map((p) => `- \`${p}\``),
        ].join("\n")
      : "";
  const fullBrief = [baseBrief, resolvedAnswersSection, restoredDraftsSection]
    .filter(Boolean)
    .join("\n\n");
  fs.writeFileSync(briefPath, `${fullBrief}\n`, "utf8");
  refreshWorkspaceIndex(workerDir, { briefFile: briefFilename });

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
    fullBrief,
    mcpConfigPath,
    stagedContextPaths,
    stagedAttachmentPaths,
    stagedSkillPaths: resolvedSkills.stagedSkillPaths,
    ...(restoredDraftPaths.length > 0 ? { restoredDraftPaths } : {}),
    ...(resolvedAnswersPath ? { resolvedAnswersPath } : {}),
    ...(resolvedSkills.roleInstance ? { roleInstance: resolvedSkills.roleInstance } : {}),
    styleMode: resolvedSkills.styleMode,
    matchedStyleSkillIds: resolvedSkills.matchedStyleSkillIds,
    availableStyleSkillIds: resolvedSkills.availableStyleSkillIds,
    resolvedByTier: resolvedSkills.resolvedByTier,
    skippedDisabledSkills: resolvedSkills.skippedDisabledSkills,
    skillSection: resolvedSkills.skillSection,
  };
}

export function refreshWorkspaceIndex(
  workerDir: string,
  options?: { briefFile?: string; outputDir?: string },
): string {
  const workspaceDir = path.resolve(workerDir);
  const contextDir = path.join(workspaceDir, "context");
  const indexRelativePath = "context/workspace-index.json";
  const indexPath = path.join(workspaceDir, indexRelativePath);
  fs.mkdirSync(contextDir, { recursive: true });
  if (
    !fs.lstatSync(contextDir).isDirectory() ||
    fs.lstatSync(indexPath, { throwIfNoEntry: false })?.isSymbolicLink()
  ) {
    throw new Error(`Cannot write workspace index through a symbolic link: ${indexPath}`);
  }

  const toRelativePath = (filePath: string) =>
    path
      .relative(workspaceDir, path.resolve(workspaceDir, filePath.replaceAll("\\", "/")))
      .split(path.sep)
      .join("/");
  const scan = (root: string): string[] => {
    if (!fs.lstatSync(path.join(workspaceDir, root), { throwIfNoEntry: false })?.isDirectory()) {
      return [];
    }
    const files: string[] = [];
    const visit = (relativeDir: string, depth: number) => {
      for (const entry of fs.readdirSync(path.join(workspaceDir, relativeDir), {
        withFileTypes: true,
      })) {
        if (entry.name.startsWith(".") || entry.name === "__pycache__") continue;
        const relativePath = `${relativeDir}/${entry.name}`;
        if (entry.isFile() && relativePath !== indexRelativePath) files.push(relativePath);
        if (entry.isDirectory() && depth < 3) visit(relativePath, depth + 1);
      }
    };
    visit(root, 1);
    return files.sort();
  };
  const index = {
    schemaVersion: 1,
    briefFile: toRelativePath(options?.briefFile ?? "TASK_BRIEF.md"),
    allowedWriteDir: toRelativePath(options?.outputDir ?? "output"),
    context: scan("context"),
    attachments: scan("attachments"),
    skills: scan("skills"),
  };
  fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
  return indexPath;
}
