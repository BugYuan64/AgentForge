import fs from "node:fs";
import path from "node:path";
import { isSkillDisabled, ResourceDisabledError } from "../config/runtimeContext.js";
import { resolveContainedPlatformPath } from "../core/paths.js";
import { defaultToolDriverRegistry, type ToolDriverRegistry } from "../plugins/toolDriver.js";
import {
  formatSkillDesignationSection,
  type SkillCatalogEntryLike,
  stageDesignatedSkills,
} from "../skills/staging.js";

export interface AssembleWorkerBundleOptions {
  repoRoot: string;
  workerDir: string;
  agentsMd: string;
  taskBrief: string;
  briefFilename?: string;
  contextFiles?: Record<string, string>;
  attachments?: string[];
  designatedSkills?: string[];
  skillCatalog?: readonly SkillCatalogEntryLike[];
  toolDriverIds?: string[];
  toolDriverRegistry?: ToolDriverRegistry;
  skillSearchRoots?: string[];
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
  skillSection: string;
}

function sanitizeAttachmentName(filePath: string, index: number): string {
  const base = path.basename(filePath).replace(/[^A-Za-z0-9._-]+/g, "_");
  const safe = base.replace(/^\.+/, "") || `attachment_${index + 1}`;
  return `${String(index + 1).padStart(2, "0")}_${safe}`;
}

/**
 * Shared isolated bundle builder for Platform Director, Platform Visual Reviewer,
 * Modeling scene coders, and custom Zero-MCP workers.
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

  const driverRefs = options.toolDriverIds?.length
    ? (options.toolDriverRegistry ?? defaultToolDriverRegistry).collectWorkerSkillRefs(
        options.toolDriverIds,
      )
    : { skillIds: [], referenceHints: [] };
  const mergedSkillIds = [
    ...new Set([...(options.designatedSkills ?? []), ...driverRefs.skillIds]),
  ];
  for (const skillId of mergedSkillIds) {
    if (isSkillDisabled(skillId)) {
      throw new ResourceDisabledError("skills", skillId);
    }
  }
  const stagedSkills = mergedSkillIds.length
    ? stageDesignatedSkills({
        repoRoot: options.repoRoot,
        targetDir: workerDir,
        skills: mergedSkillIds,
        skillCatalog: options.skillCatalog,
        skillSearchRoots: options.skillSearchRoots,
      })
    : [];
  const stagedSkillPaths = stagedSkills.map((item) => item.stagedSkillPath);
  const driverHintsSection = driverRefs.referenceHints.length
    ? [
        "## Selected Tool Driver Compatibility Guides",
        ...driverRefs.referenceHints.map((hint) =>
          hint.referencePath
            ? `- \`${hint.toolId}\`: read \`skills/${hint.skillId}/${hint.referencePath}\``
            : `- \`${hint.toolId}\`: read \`skills/${hint.skillId}/SKILL.md\``,
        ),
      ].join("\n")
    : "";
  const skillSection = [formatSkillDesignationSection(stagedSkills), driverHintsSection]
    .filter(Boolean)
    .join("\n\n");

  const briefFilename = options.briefFilename ?? "TASK_BRIEF.md";
  const briefPath = resolveContainedPlatformPath(workerDir, briefFilename);
  const fullBrief = [options.taskBrief.trim(), skillSection].filter(Boolean).join("\n\n");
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
    stagedSkillPaths,
    skillSection,
  };
}
