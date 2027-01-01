import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import "../../platform/drivers/index.js";
import "../../domains/game/src/drivers/index.js";
import "../../domains/modeling/src/drivers/index.js";
import "../../domains/video/src/drivers/index.js";
import { defaultToolDriverRegistry } from "../../platform/plugins/toolDriver.js";
import { matchDomainStyleSkills } from "../../platform/skills/resolver.js";
import { stageDesignatedSkills } from "../../platform/skills/staging.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const domains = ["image", "video", "modeling", "game"] as const;
const domainSkillRoots = domains.map((domain) => path.join(repoRoot, "domains", domain, "skills"));
const skillRoots = [path.join(repoRoot, "host", "skills"), ...domainSkillRoots];

function walkFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return walkFiles(file);
    return entry.isFile() ? [file] : [];
  });
}

const files = skillRoots.flatMap(walkFiles);
const skillFiles = files.filter((file) => path.basename(file) === "SKILL.md");
const diskSkillIds = skillFiles.map((file) => path.basename(path.dirname(file)));

it("indexes exactly the 91 skills on disk, with unique directory IDs", () => {
  const registry = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "resources/registry/agentforge.resources.json"), "utf8"),
  ) as { skills: { entries: { id: string }[] } };
  const indexedIds = registry.skills.entries.map(({ id }) => id);

  expect(diskSkillIds).toHaveLength(91);
  expect(new Set(diskSkillIds).size).toBe(91);
  expect(indexedIds).toHaveLength(91);
  expect([...indexedIds].sort()).toEqual([...diskSkillIds].sort());
});

it.each(domainSkillRoots)("contains exactly domain and styles directories in %s", (root) => {
  const subdirectories = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  expect(subdirectories.sort()).toEqual(["domain", "styles"]);
});

it.each(["videocreator-platform", "brain-worker-orchestration"])(
  "mirrors %s byte for byte",
  (skillId) => {
    const mirror = fs.readFileSync(path.join(repoRoot, ".agents/skills", skillId, "SKILL.md"));
    const source = fs.readFileSync(path.join(repoRoot, "host/skills", skillId, "SKILL.md"));
    expect(mirror.equals(source)).toBe(true);
  },
);

it("has no retired top-level tool names in skill Markdown", () => {
  const retiredNames = [
    "render_final",
    "render_still",
    "render_shot",
    "render_preview_sheet",
    "render_preview",
    "update_storyboard",
    "set_storyboard",
    "generate_reference",
    "import_reference",
    "render_image_template",
    "render_shader",
    "configure_plugins",
    "import_asset",
    "generate_image",
    "3d-reference-replication",
  ];
  const retiredTool = new RegExp(`(?<![\\w-])(?:${retiredNames.join("|")})(?![\\w-])`, "g");
  const hits: string[] = [];

  for (const file of files.filter((file) => /\.md$/i.test(file))) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    for (const [lineIndex, line] of lines.entries()) {
      for (const match of line.matchAll(retiredTool)) {
        const actionQuote = /\baction\s*=\s*(["'])$/.exec(line.slice(0, match.index))?.[1];
        if (actionQuote && line[match.index + match[0].length] === actionQuote) continue;
        hits.push([path.relative(repoRoot, file), lineIndex + 1, match[0]].join(":"));
      }
    }
  }

  expect(hits).toEqual([]);
});

it("resolves every registered Layer-2A worker skill reference to a directory on disk", () => {
  const drivers = defaultToolDriverRegistry.list();
  expect(drivers).toHaveLength(19);
  const existing = new Set(diskSkillIds);
  const references = drivers.flatMap(({ id, workerSkillRefs = [] }) =>
    workerSkillRefs.map(({ skillId }) => ({ driverId: id, skillId })),
  );

  expect(references.length).toBeGreaterThan(0);
  expect(references.filter(({ skillId }) => !existing.has(skillId))).toEqual([]);
});

it("declares on-demand style metadata and provides references for all 36 style skills", () => {
  const styles = domainSkillRoots.flatMap((root) =>
    walkFiles(path.join(root, "styles")).filter((file) => path.basename(file) === "SKILL.md"),
  );
  expect(styles).toHaveLength(36);

  for (const file of styles) {
    const skillPath = path.relative(repoRoot, file);
    // The loader infers these fields from the directory, so check the declarations on disk.
    const frontmatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(
      fs.readFileSync(file, "utf8"),
    )?.[1];
    expect(frontmatter, skillPath).toMatch(/^kind:[ \t]*style[ \t]*\r?$/m);
    expect(frontmatter, skillPath).toMatch(/^loadPolicy:[ \t]*on_demand[ \t]*\r?$/m);
    const referencesDir = path.join(path.dirname(file), "references");
    expect(fs.existsSync(referencesDir), skillPath).toBe(true);
    expect(walkFiles(referencesDir).length, skillPath).toBeGreaterThan(0);
  }
});

it.each([
  [
    "video",
    "create a clean product launch demo for an AI spreadsheet tool with 1080p pixel clarity",
  ],
  ["video", "做一个科技产品发布会的清爽演示动画，高清像素画质"],
  ["image", "design a clean modern banner for a developer conference"],
  ["modeling", "build a clean 3d product showcase with neutral studio lighting"],
  ["game", "create a simple 2d platformer prototype with smooth movement"],
])("matches no %s style skills on the neutral brief %s", (domain, taskText) => {
  const result = matchDomainStyleSkills({
    repoRoot,
    domain,
    taskText,
    skillSearchRoots: [path.join(repoRoot, "domains", domain, "skills")],
  });

  expect(result.availableStyleSkillIds.length).toBeGreaterThan(0);
  expect(result.matchedStyleSkillIds).toEqual([]);
  expect(result.matches).toEqual([]);
});

it("stages a .txt reference and skips entry files over 64 KiB", ({ onTestFinished }) => {
  const tempDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentforge-skills-"));
  onTestFinished(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const sourceRoot = path.join(tempDir, "source");
  const targetDir = path.join(tempDir, "worker");
  const skillDir = path.join(sourceRoot, "within-cap");
  const largeDir = path.join(sourceRoot, "over-cap");
  const reference = "UTF-8 reference: 示例\n";
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  fs.mkdirSync(largeDir);
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Skill\n".padEnd(64 * 1024, "a"));
  fs.writeFileSync(path.join(skillDir, "references", "notes.txt"), reference);
  fs.writeFileSync(path.join(largeDir, "SKILL.md"), "# Skill\n".padEnd(64 * 1024 + 1, "a"));

  const staged = stageDesignatedSkills({
    repoRoot: tempDir,
    targetDir,
    skills: ["within-cap", "over-cap"],
    skillSearchRoots: [sourceRoot],
  });

  const stagedReference = "skills/within-cap/references/notes.txt";
  expect(staged).toMatchObject([{ name: "within-cap", stagedSupportFiles: [stagedReference] }]);
  expect(fs.readFileSync(path.join(targetDir, stagedReference), "utf8")).toBe(reference);
  expect(fs.statSync(path.join(targetDir, "skills/within-cap/SKILL.md")).size).toBe(64 * 1024);
  expect(fs.existsSync(path.join(targetDir, "skills/over-cap"))).toBe(false);
});

it.each([
  "README.md",
  "AGENTS.md",
  "docs/platform-architecture.md",
  "docs/ARCHITECTURE_AND_IMPLEMENTATION.md",
  ".env.example",
  "gateway/package.json",
])("contains no stale platform claims in %s", (file) => {
  const contents = fs.readFileSync(path.join(repoRoot, file), "utf8");
  expect(contents).not.toMatch(/\b65\s+(?:skills\b|built-in\b)|~\s*560\b|\b18\s+resources\b/i);
  if (file === ".env.example") expect(contents).not.toMatch(/agentforge\.plugins\.json/i);
});
