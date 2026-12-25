import fs from "node:fs";
import path from "node:path";
import { resolveContainedPlatformPath } from "../core/paths.js";

export type SkillKind = "role_core" | "workflow" | "style" | "tool_guide";
export type SkillLoadPolicy = "always_for_role" | "auto_on_domain_task" | "on_demand";
export type SkillTier = "role" | "domain" | "style" | "platform";

export interface DomainSkillEntry {
  id: string;
  name: string;
  description: string;
  skillDir: string;
  skillFile: string;
  references: string[];
  tier: SkillTier;
  domain?: string;
  domains?: string[];
  kind?: SkillKind;
  targetRoles?: string[];
  taskModes?: string[];
  loadPolicy?: SkillLoadPolicy;
  styleKeywords?: string[];
  tags?: string[];
}

export interface GroupedSkillsByTier {
  role: DomainSkillEntry[];
  domain: DomainSkillEntry[];
  style: DomainSkillEntry[];
  platform: DomainSkillEntry[];
}

function extractFrontmatterBlock(text: string): string | undefined {
  const cleaned = text.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(cleaned);
  return match?.[1];
}

function parseFrontmatterField(text: string, field: string): string | undefined {
  const block = extractFrontmatterBlock(text);
  if (!block) return undefined;
  const lines = block.split(/\r?\n/);
  const pattern = new RegExp(`^${field}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fieldMatch = pattern.exec(line);
    if (!fieldMatch) continue;
    const raw = fieldMatch[1]!.trim();
    if (raw && raw !== ">-" && raw !== ">" && raw !== "|" && raw !== "|-") {
      return raw.replace(/^["']|["']$/g, "").slice(0, 320);
    }
    const collected: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (/^[A-Za-z0-9_-]+:/.test(next)) break;
      if (next.trim()) collected.push(next.trim());
    }
    if (collected.length > 0) return collected.join(" ").slice(0, 320);
  }
  return undefined;
}

function parseFrontmatterList(text: string, field: string): string[] | undefined {
  const block = extractFrontmatterBlock(text);
  if (!block) return undefined;
  const lines = block.split(/\r?\n/);
  const pattern = new RegExp(`^${field}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fieldMatch = pattern.exec(line);
    if (!fieldMatch) continue;
    const raw = fieldMatch[1]!.trim();
    if (raw.startsWith("[") && raw.endsWith("]")) {
      const inner = raw.slice(1, -1).trim();
      if (!inner) return [];
      return inner
        .split(",")
        .map((item) => item.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    }
    if (raw) {
      return raw
        .split(",")
        .map((item) => item.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    }
    const items: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (/^[A-Za-z0-9_-]+:/.test(next)) break;
      const bullet = /^\s*-\s+(.+)$/.exec(next);
      if (bullet?.[1]) {
        items.push(bullet[1].trim().replace(/^["']|["']$/g, ""));
      }
    }
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function parseSkillKind(raw: string | undefined): SkillKind | undefined {
  if (raw === "role_core" || raw === "workflow" || raw === "style" || raw === "tool_guide") {
    return raw;
  }
  return undefined;
}

function parseSkillLoadPolicy(raw: string | undefined): SkillLoadPolicy | undefined {
  if (raw === "always_for_role" || raw === "auto_on_domain_task" || raw === "on_demand") {
    return raw;
  }
  return undefined;
}

function listSupportingDocs(skillDir: string): string[] {
  const found: string[] = [];
  for (const sub of ["references", "styles"]) {
    const dir = path.join(skillDir, sub);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const walk = (current: string) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && /\.(?:md|json|txt)$/i.test(entry.name)) {
          found.push(path.relative(skillDir, full).replaceAll("\\", "/"));
        }
      }
    };
    walk(dir);
  }
  return found.sort();
}

const SKIP_CONTAINER_SUBDIRS = new Set([
  "references",
  "styles",
  "scripts",
  "assets",
  "node_modules",
]);

function inferKindFromPath(skillDir: string): SkillKind | undefined {
  const norm = skillDir.replaceAll("\\", "/");
  if (/\/skills\/styles\//.test(norm)) return "style";
  if (/\/skills\/roles\//.test(norm)) return "role_core";
  if (/\/skills\/(?:domain|workflows)\//.test(norm)) return "workflow";
  return undefined;
}

function inferTierFromPathAndKind(
  skillDir: string,
  kind: SkillKind | undefined,
  domain: string | undefined,
): SkillTier {
  const norm = skillDir.replaceAll("\\", "/");
  if (/\/skills\/styles\//.test(norm) || kind === "style") return "style";
  if (/\/skills\/roles\//.test(norm) || kind === "role_core") return "role";
  if (/\/skills\/(?:domain|workflows|builtin)\//.test(norm)) {
    return "domain";
  }
  if (domain && domain.trim().toLowerCase() !== "host") {
    return "domain";
  }
  return "platform";
}

function walkSkillRoot(
  currentDir: string,
  depth: number,
  byId: Map<string, DomainSkillEntry>,
): void {
  if (depth > 3) return;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const childDir = path.join(currentDir, entry.name);
    const skillFile = path.join(childDir, "SKILL.md");
    if (fs.statSync(skillFile, { throwIfNoEntry: false })?.isFile()) {
      const id = entry.name;
      if (byId.has(id)) continue;
      const content = fs.readFileSync(skillFile, "utf8");
      const domain = parseFrontmatterField(content, "domain");
      const domains = parseFrontmatterList(content, "domains");
      const parsedKind = parseSkillKind(parseFrontmatterField(content, "kind"));
      const inferredKind = inferKindFromPath(childDir);
      const isStyleDir = /\/skills\/styles\//.test(childDir.replaceAll("\\", "/"));
      const kind = isStyleDir ? "style" : (parsedKind ?? inferredKind);
      const tier = inferTierFromPathAndKind(childDir, kind, domain);
      const targetRoles = parseFrontmatterList(content, "targetRoles");
      const taskModes = parseFrontmatterList(content, "taskModes");
      const styleKeywords = parseFrontmatterList(content, "styleKeywords");
      const tags = parseFrontmatterList(content, "tags");
      const rawLoadPolicy = parseSkillLoadPolicy(parseFrontmatterField(content, "loadPolicy"));
      // Hard invariant: style skills are ALWAYS strictly on_demand, never auto-injected by default.
      const loadPolicy = tier === "style" || kind === "style" ? "on_demand" : rawLoadPolicy;
      byId.set(id, {
        id,
        name: parseFrontmatterField(content, "name") ?? id,
        description: parseFrontmatterField(content, "description") ?? `Built-in skill '${id}'`,
        skillDir: childDir,
        skillFile,
        references: listSupportingDocs(childDir),
        tier,
        ...(domain ? { domain } : {}),
        ...(domains ? { domains } : {}),
        ...(kind ? { kind } : {}),
        ...(targetRoles ? { targetRoles } : {}),
        ...(taskModes ? { taskModes } : {}),
        ...(loadPolicy ? { loadPolicy } : {}),
        ...(styleKeywords?.length ? { styleKeywords } : {}),
        ...(tags?.length ? { tags } : {}),
      });
      continue;
    }
    // Recurse into grouping folders (e.g. roles/, roles/director/, domain/, styles/)
    if (depth === 0 || !SKIP_CONTAINER_SUBDIRS.has(entry.name)) {
      walkSkillRoot(childDir, depth + 1, byId);
    }
  }
}

export function groupSkillsByTier(skills: readonly DomainSkillEntry[]): GroupedSkillsByTier {
  const grouped: GroupedSkillsByTier = {
    role: [],
    domain: [],
    style: [],
    platform: [],
  };
  for (const skill of skills) {
    grouped[skill.tier].push(skill);
  }
  return grouped;
}

export function discoverDomainSkills(skillRoots: string[]): DomainSkillEntry[] {
  const byId = new Map<string, DomainSkillEntry>();
  for (const root of skillRoots) {
    const resolvedRoot = path.resolve(root);
    if (!fs.statSync(resolvedRoot, { throwIfNoEntry: false })?.isDirectory()) continue;
    walkSkillRoot(resolvedRoot, 0, byId);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function readDomainSkill(
  skillRoots: string[],
  skillId: string,
  subPath?: string,
): {
  skill: DomainSkillEntry;
  file: string;
  content: string;
} {
  const skills = discoverDomainSkills(skillRoots);
  const skill = skills.find((entry) => entry.id === skillId || entry.name === skillId);
  if (!skill) {
    throw new Error(
      `Unknown skill '${skillId}'. Available: ${skills.map((s) => s.id).join(", ") || "(none)"}`,
    );
  }
  const target = subPath ? resolveContainedPlatformPath(skill.skillDir, subPath) : skill.skillFile;
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Skill document '${subPath ?? "SKILL.md"}' not found in skill '${skill.id}'`);
  }
  return {
    skill,
    file: path.relative(skill.skillDir, target).replaceAll("\\", "/"),
    content: fs.readFileSync(target, "utf8"),
  };
}
