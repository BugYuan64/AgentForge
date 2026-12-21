import fs from "node:fs";
import path from "node:path";
import { resolveContainedPlatformPath } from "../core/paths.js";

export interface DomainSkillEntry {
  id: string;
  name: string;
  description: string;
  skillDir: string;
  skillFile: string;
  references: string[];
}

function parseFrontmatterField(text: string, field: string): string | undefined {
  const cleaned = text.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(cleaned);
  if (!match?.[1]) return undefined;
  const lines = match[1].split(/\r?\n/);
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

export function discoverDomainSkills(skillRoots: string[]): DomainSkillEntry[] {
  const byId = new Map<string, DomainSkillEntry>();
  for (const root of skillRoots) {
    const resolvedRoot = path.resolve(root);
    if (!fs.statSync(resolvedRoot, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of fs.readdirSync(resolvedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillDir = path.join(resolvedRoot, entry.name);
      const skillFile = path.join(skillDir, "SKILL.md");
      if (!fs.statSync(skillFile, { throwIfNoEntry: false })?.isFile()) continue;
      const content = fs.readFileSync(skillFile, "utf8");
      const id = entry.name;
      if (byId.has(id)) continue;
      byId.set(id, {
        id,
        name: parseFrontmatterField(content, "name") ?? id,
        description: parseFrontmatterField(content, "description") ?? `Built-in skill '${id}'`,
        skillDir,
        skillFile,
        references: listSupportingDocs(skillDir),
      });
    }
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
