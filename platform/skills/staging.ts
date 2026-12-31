import fs from "node:fs";
import path from "node:path";
import { PlatformPathError, resolveContainedPlatformPath } from "../core/paths.js";
import { discoverDomainSkills } from "./loader.js";

export interface SkillCatalogEntryLike {
  id: string;
  path: string;
  enabled?: boolean;
}

export interface StagedSkillRecord {
  name: string;
  relativeSkillFile: string;
  stagedSkillPath: string;
  sourceSkillPath: string;
  stagedSupportFiles: string[];
}

const MAX_STAGED_SKILL_FILE_BYTES = 64 * 1024;
const MAX_STAGED_SKILL_TOTAL_BYTES = 512 * 1024;
const ALLOWED_SKILL_SUBDIRS = new Set(["references", "styles"]);
const SUPPORTED_STAGED_EXTENSIONS = /\.(?:md|json|txt)$/i;

function safeSkillSegment(value: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) || value.endsWith(".")) {
    throw new PlatformPathError(`Invalid skill identifier '${value}'`);
  }
  return value;
}

function readStagedSkillFile(source: string): Buffer | undefined {
  const file = fs.openSync(source, "r");
  try {
    const buffer = Buffer.alloc(MAX_STAGED_SKILL_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(file, buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) return buffer.subarray(0, offset);
      offset += bytesRead;
    }
    // Skip oversized entry files, as with supporting docs.
    return undefined;
  } finally {
    fs.closeSync(file);
  }
}

export function collectSafeSkillSupportFiles(
  skillRootDir: string,
  options?: { maxFileBytes?: number; maxTotalBytes?: number },
): string[] {
  const maxFileBytes = options?.maxFileBytes ?? MAX_STAGED_SKILL_FILE_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_STAGED_SKILL_TOTAL_BYTES;
  const realRoot = fs.realpathSync(skillRootDir);
  const collected: string[] = [];
  let totalBytes = 0;

  const walk = (currentDir: string, relPrefix: string) => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const nextAbs = path.join(currentDir, entry.name);
      const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(nextAbs);
      } catch {
        continue;
      }
      const relativeFromRoot = path.relative(realRoot, realTarget);
      if (relativeFromRoot.startsWith("..") || path.isAbsolute(relativeFromRoot)) {
        continue;
      }
      if (entry.isDirectory()) {
        if (relPrefix === "" && !ALLOWED_SKILL_SUBDIRS.has(entry.name)) {
          continue;
        }
        if (
          relPrefix !== "" &&
          fs.statSync(path.join(nextAbs, "SKILL.md"), { throwIfNoEntry: false })?.isFile()
        ) {
          continue;
        }
        walk(nextAbs, nextRel);
      } else if (
        entry.isFile() &&
        relPrefix !== "" &&
        SUPPORTED_STAGED_EXTENSIONS.test(entry.name)
      ) {
        const stat = fs.statSync(realTarget, { throwIfNoEntry: false });
        if (!stat || stat.size > maxFileBytes) continue;
        if (totalBytes + stat.size > maxTotalBytes) continue;
        totalBytes += stat.size;
        collected.push(nextRel);
      }
    }
  };

  walk(skillRootDir, "");
  return collected.sort();
}

export function resolveSafeSkillSource(options: {
  repoRoot: string;
  skillName: string;
  skillSearchRoots?: ReadonlyArray<string>;
  skillCatalog?: ReadonlyArray<SkillCatalogEntryLike>;
}): { source: string; origin: "registry" | "search_root" } | undefined {
  const safeName = safeSkillSegment(options.skillName);
  const repoRoot = path.resolve(options.repoRoot);

  if (options.skillCatalog?.length) {
    const entry = options.skillCatalog.find((skill) => skill.id === safeName);
    if (entry?.enabled === false) return undefined;
    if (entry && !path.isAbsolute(entry.path)) {
      try {
        const candidate = resolveContainedPlatformPath(repoRoot, entry.path);
        if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          return { source: candidate, origin: "registry" };
        }
      } catch {
        // Reject out-of-tree or malformed skill paths.
      }
    }
    if (entry) return undefined;
  }

  for (const rootEntry of options.skillSearchRoots ?? []) {
    try {
      const rootDir = path.isAbsolute(rootEntry)
        ? path.resolve(rootEntry)
        : resolveContainedPlatformPath(repoRoot, rootEntry);
      const relFromRepo = path.relative(repoRoot, rootDir);
      if (relFromRepo.startsWith("..") || path.isAbsolute(relFromRepo)) continue;
      const candidate = resolveContainedPlatformPath(rootDir, `${safeName}/SKILL.md`);
      if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        return { source: candidate, origin: "search_root" };
      }
      // Also resolve skills nested inside structured subdirs (roles/*, workflows/*, styles/*)
      const nested = discoverDomainSkills([rootDir]).find(
        (entry) => entry.id === safeName || entry.name === safeName,
      );
      if (nested && fs.lstatSync(nested.skillFile, { throwIfNoEntry: false })?.isFile()) {
        const nestedRel = path.relative(repoRoot, nested.skillFile);
        if (!nestedRel.startsWith("..") && !path.isAbsolute(nestedRel)) {
          return { source: nested.skillFile, origin: "search_root" };
        }
      }
    } catch {
      // Skip invalid search roots.
    }
  }
  return undefined;
}

export function stageDesignatedSkills(options: {
  repoRoot: string;
  targetDir: string;
  skills: ReadonlyArray<string>;
  skillSearchRoots?: ReadonlyArray<string>;
  skillCatalog?: ReadonlyArray<SkillCatalogEntryLike>;
}): StagedSkillRecord[] {
  const targetDir = path.resolve(options.targetDir);
  const staged: StagedSkillRecord[] = [];
  const seen = new Set<string>();

  for (const rawSkill of options.skills) {
    const safeName = safeSkillSegment(rawSkill);
    if (seen.has(safeName)) continue;
    seen.add(safeName);

    const resolved = resolveSafeSkillSource({
      repoRoot: options.repoRoot,
      skillName: safeName,
      skillSearchRoots: options.skillSearchRoots,
      skillCatalog: options.skillCatalog,
    });
    if (!resolved) continue;
    const skillContent = readStagedSkillFile(resolved.source);
    if (!skillContent) continue;

    const relativeSkillFile = `skills/${safeName}/SKILL.md`;
    const stagedSkillPath = resolveContainedPlatformPath(targetDir, relativeSkillFile);
    fs.mkdirSync(path.dirname(stagedSkillPath), { recursive: true });
    fs.writeFileSync(stagedSkillPath, skillContent);

    const skillRootDir = path.dirname(resolved.source);
    const supportRelPaths = collectSafeSkillSupportFiles(skillRootDir);
    const stagedSupportFiles: string[] = [];
    for (const relDoc of supportRelPaths) {
      const srcDoc = resolveContainedPlatformPath(skillRootDir, relDoc);
      const dstRel = `skills/${safeName}/${relDoc}`;
      const dstDoc = resolveContainedPlatformPath(targetDir, dstRel);
      fs.mkdirSync(path.dirname(dstDoc), { recursive: true });
      fs.copyFileSync(srcDoc, dstDoc);
      stagedSupportFiles.push(dstRel);
    }

    staged.push({
      name: safeName,
      relativeSkillFile,
      stagedSkillPath,
      sourceSkillPath: resolved.source,
      stagedSupportFiles,
    });
  }
  return staged;
}

export function formatSkillDesignationSection(staged: ReadonlyArray<StagedSkillRecord>): string {
  if (staged.length === 0) {
    return "## Skill Designation (MANDATORY)\n- No skill is designated for this task; do NOT read any `SKILL.md` files or `MEMORY.md`.";
  }
  return [
    "## Skill Designation (MANDATORY — Orchestrator-Triaged Built-in Skills)",
    "Explicitly read and apply ONLY the following designated built-in skills staged in this worker directory (load sibling `references/` or `styles/` files only when triggered):",
    ...staged.map((item) =>
      item.stagedSupportFiles.length > 0
        ? `- \`${item.name}\`: \`${item.relativeSkillFile}\` (staged references: ${item.stagedSupportFiles.map((p) => `\`${p}\``).join(", ")})`
        : `- \`${item.name}\`: \`${item.relativeSkillFile}\``,
    ),
    "- Scope override: skip dev/preview server startup, browser visual QA, Git commit/push, and `memory-and-audit` — those belong exclusively to the Brain/Orchestrator.",
    "- Do NOT read unspecified host skills or `MEMORY.md`.",
  ].join("\n");
}
