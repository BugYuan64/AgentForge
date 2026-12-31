import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { discoverDomainSkills } from "../../platform/skills/loader.js";
import { matchDomainStyleSkills, resolveRoleTaskSkills } from "../../platform/skills/resolver.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TEMP_DIRS: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "af-ref-styles-"));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

const NEW_STYLE_CASES = [
  {
    domain: "video",
    id: "style-ink-wash-shanshui",
    zh: "用青绿山水风格做一段水墨长卷飞行短片",
    en: "Create an ink wash shanshui short film with misty mountain scrolls",
  },
  {
    domain: "video",
    id: "style-anime-sakuga-vfx",
    zh: "制作一段二次元燃系动效和作画特效打击镜头",
    en: "Direct an anime sakuga VFX burst with impact frame animation",
  },
  {
    domain: "video",
    id: "style-graphite-gouache-short",
    zh: "做一支石墨水粉铅笔水粉动画短片",
    en: "Animate a hand-drawn animated short in graphite gouache style",
  },
  {
    domain: "video",
    id: "style-scifi-archive-terminal",
    zh: "制作一段科幻档案终端磨砂玻璃解密 UI 视频",
    en: "Build a scifi archive terminal telemetry motion sequence",
  },
  {
    domain: "modeling",
    id: "style-exploded-engineering-cutaway",
    zh: "做一个精密机械的工程爆炸图和爆炸剖视展示",
    en: "Build an exploded engineering cutaway hardware showcase",
  },
  {
    domain: "modeling",
    id: "style-parchment-mechanical-codex",
    zh: "把齿轮机构做成羊皮纸机械图鉴和手稿线稿转实体风格",
    en: "Stage a parchment mechanical codex invention with ink to solid split",
  },
  {
    domain: "modeling",
    id: "style-translucent-jelly-diorama",
    zh: "制作一个半透果冻质感的果冻微缩景观",
    en: "Render a translucent jelly diorama with soft-body jelly 3d refraction",
  },
  {
    domain: "modeling",
    id: "style-dawn-interior-cinema",
    zh: "做一个清晨室内电影感的写实室内漫游场景",
    en: "Stage a dawn interior cinema sunlit architectural interior room",
  },
  {
    domain: "modeling",
    id: "style-bioluminescent-aquatic-diorama",
    zh: "做一个深海生物发光的水下切面微景展示",
    en: "Author a bioluminescent aquatic diorama cutaway basin",
  },
  {
    domain: "game",
    id: "style-colored-pencil-3d-world",
    zh: "开发一个彩铅排线3d风格的手绘三维游戏",
    en: "Build a colored pencil 3d exploration world with pencil hatching 3d game shaders",
  },
  {
    domain: "game",
    id: "style-voxel-miniature-action",
    zh: "做一个移轴微缩战场风格的体素无双动作游戏",
    en: "Create a voxel miniature action arena with tilt-shift voxel 3d lighting",
  },
  {
    domain: "game",
    id: "style-spectral-ocean-coastal",
    zh: "构建一个频谱海洋主题的海岛潜航游戏",
    en: "Build a spectral ocean coastal island underwater exploration 3d slice",
  },
  {
    domain: "image",
    id: "style-holographic-foil-card",
    zh: "设计一套全息镭射卡和镭射烫膜卡收藏卡图",
    en: "Design a holographic foil card collector trading card set",
  },
  {
    domain: "image",
    id: "style-kinetic-ink-poster",
    zh: "绘制一张剪影能量海报和逆光剪影海报",
    en: "Create a kinetic ink poster with a painterly beam silhouette",
  },
  {
    domain: "image",
    id: "style-sprite-stack-isometric",
    zh: "生成一套伪3d像素切片精灵堆栈资产图",
    en: "Generate sprite stacking layered pixel voxel stack assets",
  },
] as const;

describe("Reference-distilled orthogonal style skills (15 net-new)", () => {
  it("discovers all 15 new styles with on_demand policy, role targets, references, and clean-room hygiene", () => {
    const bannedIp = /\b(rhinelab|godzilla|arknights)\b/i;
    const forbiddenPath =
      /(?:[A-Za-z]:[/\\]Users[/\\][^/\\\s"']+|\/Users\/[^/\s"']+|\/home\/[^/\s"']+|file:\/\/\/[A-Za-z]:\/|\.local\/media-tools)/;

    for (const item of NEW_STYLE_CASES) {
      const root = path.join(REPO_ROOT, "domains", item.domain, "skills", "styles");
      const discovered = discoverDomainSkills([root]);
      const entry = discovered.find((s) => s.id === item.id);
      expect(entry, `Missing style skill ${item.id}`).toBeDefined();
      expect(entry?.tier).toBe("style");
      expect(entry?.kind).toBe("style");
      expect(entry?.loadPolicy).toBe("on_demand");
      expect(entry?.targetRoles).toEqual(
        expect.arrayContaining(["director", "worker", "visual_reviewer"]),
      );
      expect(entry?.styleKeywords?.length ?? 0).toBeGreaterThanOrEqual(4);
      expect(entry?.references.length ?? 0).toBeGreaterThanOrEqual(1);

      const skillBody = fs.readFileSync(entry!.skillFile, "utf8");
      expect(skillBody, `Banned IP leaked in ${item.id}`).not.toMatch(bannedIp);
      expect(skillBody, `Personal path leaked in ${item.id}`).not.toMatch(forbiddenPath);
      for (const relRef of entry!.references) {
        const refBody = fs.readFileSync(path.join(entry!.skillDir, relRef), "utf8");
        expect(refBody, `Banned IP leaked in ${item.id}/${relRef}`).not.toMatch(bannedIp);
        expect(refBody, `Personal path leaked in ${item.id}/${relRef}`).not.toMatch(forbiddenPath);
      }
    }
  });

  it("matches every new style as the top hit for both Chinese and English prompts", () => {
    for (const item of NEW_STYLE_CASES) {
      const roots = [
        `domains/${item.domain}/skills/domain`,
        `domains/${item.domain}/skills/styles`,
        "host/skills",
      ];
      const zhMatch = matchDomainStyleSkills({
        repoRoot: REPO_ROOT,
        domain: item.domain,
        taskText: item.zh,
        skillSearchRoots: roots,
      });
      expect(zhMatch.matchedStyleSkillIds[0], `${item.id} ZH`).toBe(item.id);

      const enMatch = matchDomainStyleSkills({
        repoRoot: REPO_ROOT,
        domain: item.domain,
        taskText: item.en,
        skillSearchRoots: roots,
      });
      expect(enMatch.matchedStyleSkillIds[0], `${item.id} EN`).toBe(item.id);
    }
  });

  it("keeps style-neutral briefs at zero matched styles across all 4 domains", () => {
    const neutralBriefs = [
      ["video", "Create a 30-second product architecture explainer video with clean captions"],
      ["video", "Make a calm 45-second motion video introducing a new note-taking app"],
      [
        "modeling",
        "Model a brushed aluminum wristwatch enclosure with 2mm bevels and sapphire crystal",
      ],
      ["modeling", "Create a modular wooden desk organizer with clean metric UVs and GLB export"],
      ["game", "Build a playable 2D platformer vertical slice with coyote time and jump buffering"],
      ["game", "Create a simple 3D physics crate-pushing puzzle level in Godot 4"],
      ["image", "Create a clean 9-page product overview deck for a cordless desk lamp"],
      [
        "image",
        "Design a crisp event announcement graphic with approved headline copy and safe margins",
      ],
    ] as const;

    for (const [domain, taskText] of neutralBriefs) {
      const res = matchDomainStyleSkills({
        repoRoot: REPO_ROOT,
        domain,
        taskText,
        skillSearchRoots: [
          `domains/${domain}/skills/domain`,
          `domains/${domain}/skills/styles`,
          "host/skills",
        ],
      });
      expect(res.matchedStyleSkillIds, `${domain}: ${taskText}`).toEqual([]);
    }
  });

  it("stages SKILL.md and references on match and suppresses them when styleSkills: []", () => {
    const tmp = makeTmpDir();
    const roots = [
      "domains/modeling/skills/domain",
      "domains/modeling/skills/styles",
      "host/skills",
    ];
    for (const role of ["director", "worker", "visual_reviewer"] as const) {
      const staged = resolveRoleTaskSkills({
        repoRoot: REPO_ROOT,
        targetDir: path.join(tmp, role),
        domain: "modeling",
        role,
        taskBrief: "制作一个半透果冻质感的果冻微缩景观",
        autoMatchStyles: true,
        skillSearchRoots: roots,
      });
      expect(staged.styleMode).toBe("auto_matched_style_skills");
      expect(staged.matchedStyleSkillIds).toEqual(["style-translucent-jelly-diorama"]);
      expect(
        fs.existsSync(
          path.join(tmp, role, "skills", "style-translucent-jelly-diorama", "SKILL.md"),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(
            tmp,
            role,
            "skills",
            "style-translucent-jelly-diorama",
            "references",
            "jelly-transmission-and-volume-squash.md",
          ),
        ),
      ).toBe(true);
    }

    const suppressed = resolveRoleTaskSkills({
      repoRoot: REPO_ROOT,
      targetDir: path.join(tmp, "suppressed"),
      domain: "modeling",
      role: "director",
      taskBrief: "制作一个半透果冻质感的果冻微缩景观",
      styleSkills: [],
      autoMatchStyles: true,
      skillSearchRoots: roots,
    });
    expect(suppressed.styleMode).toBe("neutral_prompt_driven");
    expect(suppressed.matchedStyleSkillIds).toEqual([]);
  });
});
