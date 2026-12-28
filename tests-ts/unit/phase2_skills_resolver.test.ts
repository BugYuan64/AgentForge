import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import "../../domains/image/src/roleProfiles.js";
import "../../domains/game/src/roleProfiles.js";
import "../../domains/video/src/roleProfiles.js";
import "../../domains/modeling/src/roleProfiles.js";
import { dispatchGameWorkerBatch } from "../../domains/game/src/shared/gameWorkers.js";
import { createGatewayMcpServer } from "../../gateway/src/server.js";
import {
  defaultPlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import { PlatformVisualEvidenceBundleSchema } from "../../platform/contracts/expertSlots.js";
import { MetaPromptBriefSchema } from "../../platform/contracts/prompt.js";
import { type RoleExecutorPlugin, RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import {
  assessPromptEntryClarity,
  buildMetaPromptExpansionContract,
} from "../../platform/prompt/methodology.js";
import {
  dispatchPlatformDirector,
  dispatchPlatformVisualReview,
} from "../../platform/roles/index.js";
import {
  discoverDomainSkills,
  groupSkillsByTier,
  matchDomainStyleSkills,
  resolveRoleTaskSkills,
} from "../../platform/skills/index.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 2: Domain-Split Skills, Frontmatter Metadata & Unified SkillResolver", () => {
  it("discovers nested role-core, domain workflow, and domain style skills with structured frontmatter", () => {
    const all = discoverDomainSkills([
      path.join(REPO_ROOT, "host/skills"),
      path.join(REPO_ROOT, "domains/image/skills"),
      path.join(REPO_ROOT, "domains/video/skills"),
      path.join(REPO_ROOT, "domains/modeling/skills"),
      path.join(REPO_ROOT, "domains/game/skills"),
    ]);
    const byId = new Map(all.map((s) => [s.id, s]));

    expect(byId.get("role-brain-core")).toMatchObject({
      tier: "role",
      domain: "host",
      kind: "role_core",
      loadPolicy: "always_for_role",
    });
    expect(byId.get("role-director-core")).toMatchObject({
      tier: "role",
      domain: "host",
      kind: "role_core",
      loadPolicy: "always_for_role",
    });
    expect(byId.get("role-visual-reviewer-core")).toMatchObject({
      tier: "role",
      domain: "host",
      kind: "role_core",
      loadPolicy: "always_for_role",
    });
    expect(byId.get("role-worker-core")).toMatchObject({
      tier: "role",
      domain: "host",
      kind: "role_core",
      loadPolicy: "always_for_role",
    });
    for (const domain of ["image", "video", "modeling", "game"] as const) {
      expect(byId.get(`${domain}-domain-orchestration`)).toMatchObject({
        tier: "domain",
        domain,
        kind: "workflow",
        loadPolicy: "auto_on_domain_task",
      });
    }
    expect(byId.get("video-director-workflow")).toMatchObject({
      tier: "domain",
      domain: "video",
      kind: "workflow",
      loadPolicy: "auto_on_domain_task",
    });
    expect(byId.get("modeling-director-workflow")).toMatchObject({
      tier: "domain",
      domain: "modeling",
      kind: "workflow",
      loadPolicy: "auto_on_domain_task",
    });
    expect(byId.get("game-visual-review-rubric")).toMatchObject({
      tier: "domain",
      domain: "game",
      kind: "workflow",
      loadPolicy: "auto_on_domain_task",
    });
    expect(byId.get("style-studio-clay-lookdev")).toMatchObject({
      tier: "style",
      domain: "modeling",
      kind: "style",
      loadPolicy: "on_demand",
    });
    expect(byId.get("style-crisp-2d-arcade")).toMatchObject({
      tier: "style",
      domain: "game",
      kind: "style",
      loadPolicy: "on_demand",
    });
    expect(byId.get("style-bold-headline")).toMatchObject({
      tier: "style",
      domain: "image",
      kind: "style",
      loadPolicy: "on_demand",
    });
  });

  it("enforces strict 2-subdir (domain/ + styles/) layout, style-neutral domain skills, and on-demand expandable style skills across all 4 domains", () => {
    const domains = ["image", "video", "modeling", "game"] as const;
    for (const domain of domains) {
      const topEntries = fs
        .readdirSync(path.join(REPO_ROOT, "domains", domain, "skills"), { withFileTypes: true })
        .map((e) => e.name)
        .sort();
      expect(topEntries, `domains/${domain}/skills must have strictly [domain, styles]`).toEqual([
        "domain",
        "styles",
      ]);

      const domainTier = discoverDomainSkills([
        path.join(REPO_ROOT, "domains", domain, "skills", "domain"),
      ]);
      const styleTier = discoverDomainSkills([
        path.join(REPO_ROOT, "domains", domain, "skills", "styles"),
      ]);
      expect(domainTier.length, `${domain} domain/ skills`).toBeGreaterThanOrEqual(4);
      expect(styleTier.length, `${domain} styles/ skills`).toBeGreaterThanOrEqual(2);

      const styleIds = styleTier.map((s) => s.id);
      for (const entry of domainTier) {
        expect(entry.tier, entry.id).toBe("domain");
        expect(entry.kind, entry.id).not.toBe("style");
        const content = fs.readFileSync(entry.skillFile, "utf8");
        expect(
          content,
          `Domain-level skill '${entry.id}' should use canonical domains/video/ paths instead of stale domains/media/`,
        ).not.toMatch(/domains\/media\//);
        for (const styleId of styleIds) {
          expect(
            content,
            `Domain-level skill '${entry.id}' must stay style-neutral and not hardcode '${styleId}'`,
          ).not.toContain(styleId);
        }
      }
      for (const styleEntry of styleTier) {
        expect(styleEntry.tier, styleEntry.id).toBe("style");
        expect(styleEntry.kind, styleEntry.id).toBe("style");
        expect(styleEntry.loadPolicy, styleEntry.id).toBe("on_demand");
        expect(styleEntry.domain, styleEntry.id).toBe(domain);
        expect(styleEntry.styleKeywords?.length ?? 0, styleEntry.id).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("matches domain styles strictly on demand from job content, returns zero styles on neutral briefs, and supports zero-code style extensibility", async () => {
    const tmp = makeTmpDir("af-p2-style-match-");

    // 1. Style-neutral briefs across all 4 domains match ZERO style skills
    for (const [domain, brief] of [
      ["image", "Create a clean 9-page product overview set for a desk lamp"],
      ["video", "Create a 30-second technical architecture explainer video"],
      ["modeling", "Model a brushed aluminum wristwatch enclosure with 2mm bevels"],
      ["game", "Build a playable 2D platformer vertical slice with coyote time"],
    ] as const) {
      const neutral = matchDomainStyleSkills({
        repoRoot: REPO_ROOT,
        domain,
        taskText: brief,
      });
      expect(neutral.matchedStyleSkillIds, `${domain} neutral brief`).toEqual([]);
      expect(
        neutral.availableStyleSkillIds.length,
        `${domain} available styles`,
      ).toBeGreaterThanOrEqual(2);
    }

    // 2. Style-specific briefs auto-match ONLY the matching domain style skill
    expect(
      matchDomainStyleSkills({
        repoRoot: REPO_ROOT,
        domain: "image",
        taskText: "为蓝牙音箱制作一组商业棚拍主光产品图",
      }).matchedStyleSkillIds,
    ).toEqual(["style-product-studio-keylight"]);

    expect(
      matchDomainStyleSkills({
        repoRoot: REPO_ROOT,
        domain: "video",
        taskText: "用立体纸艺风格做一支新品发布短片",
      }).matchedStyleSkillIds,
    ).toEqual(["style-papercraft-3d"]);

    expect(
      matchDomainStyleSkills({
        repoRoot: REPO_ROOT,
        domain: "modeling",
        taskText: "Render a matte studio clay lookdev turntable inspection",
      }).matchedStyleSkillIds,
    ).toEqual(["style-studio-clay-lookdev"]);

    expect(
      matchDomainStyleSkills({
        repoRoot: REPO_ROOT,
        domain: "game",
        taskText: "做一个低多边形触感 3D 跳跃关卡",
      }).matchedStyleSkillIds,
    ).toEqual(["style-lowpoly-tactile-3d"]);

    // 3. Director auto-stages matched style skill on styled brief, suppresses when styleSkills: []
    const styledDirector = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectId: "vid-styled-auto",
      domain: "video",
      mode: "ideation",
      brief: "制作一支立体纸艺风格的新品开箱短片",
      dryRun: true,
    });
    const styledNames = styledDirector.stagedSkillPaths.map((p) => path.basename(path.dirname(p)));
    expect(styledNames).toContain("role-director-core");
    expect(styledNames).toContain("video-domain-orchestration");
    expect(styledNames).toContain("video-director-workflow");
    expect(styledNames).toContain("style-papercraft-3d");
    expect(styledDirector.matchedStyleSkillIds).toEqual(["style-papercraft-3d"]);

    const suppressedDirector = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectId: "vid-styled-suppressed",
      domain: "video",
      mode: "ideation",
      brief: "制作一支立体纸艺风格的新品开箱短片",
      styleSkills: [],
      dryRun: true,
    });
    expect(
      suppressedDirector.stagedSkillPaths.map((p) => path.basename(path.dirname(p))),
    ).not.toContain("style-papercraft-3d");
    expect(suppressedDirector.matchedStyleSkillIds).toEqual([]);

    // 4. Zero-code extensibility: drop a new style SKILL.md into domains/modeling/skills/styles/
    const extRepo = makeTmpDir("af-ext-style-repo-");
    const customStyleDir = path.join(
      extRepo,
      "domains",
      "modeling",
      "skills",
      "styles",
      "style-celadon-porcelain",
    );
    fs.mkdirSync(customStyleDir, { recursive: true });
    fs.writeFileSync(
      path.join(customStyleDir, "SKILL.md"),
      [
        "---",
        "name: style-celadon-porcelain",
        "description: Render translucent celadon glaze ceramic shaders.",
        "domain: modeling",
        "kind: style",
        "targetRoles: [director, worker, visual_reviewer]",
        "loadPolicy: on_demand",
        'styleKeywords: ["celadon glaze", "青瓷釉面"]',
        "---",
        "",
        "# Celadon Porcelain",
        "Use layered subsurface glaze shading.",
      ].join("\n"),
      "utf8",
    );

    const extResolved = resolveRoleTaskSkills({
      repoRoot: extRepo,
      targetDir: path.join(tmp, "ext-stage"),
      domain: "modeling",
      role: "director",
      taskBrief: "做一个青瓷釉面茶盏 3D 模型",
      autoMatchStyles: true,
      skillSearchRoots: ["domains/modeling/skills/domain", "domains/modeling/skills/styles"],
    });
    expect(extResolved.matchedStyleSkillIds).toEqual(["style-celadon-porcelain"]);
    expect(extResolved.availableStyleSkillIds).toEqual(["style-celadon-porcelain"]);
    expect(extResolved.resolvedByTier.style).toEqual(["style-celadon-porcelain"]);
    expect(
      fs.existsSync(path.join(tmp, "ext-stage", "skills", "style-celadon-porcelain", "SKILL.md")),
    ).toBe(true);

    // 5. Concrete custom-style user prompts across ALL 4 domains execute style-neutrally from user prompt verbatim
    const concreteDomainPrompts = [
      {
        domain: "image" as const,
        directorDomain: "image" as const,
        brief:
          "生成一组清晨暖阳照在青瓷咖啡杯上的写实胶片感产品宣传图，米白亚麻桌布，35mm 浅景深特写，3:4竖屏，严禁出现水印",
      },
      {
        domain: "video" as const,
        directorDomain: "video" as const,
        brief:
          "做一段30秒温暖复古胶片感咖啡店探店短片，手冲咖啡特写慢推镜头，暖琥珀逆光，前静后快节奏，保留文案「慢煮清晨」",
      },
      {
        domain: "modeling" as const,
        directorDomain: "modeling" as const,
        brief:
          "做一个 60mm 直径阳极氧化拉丝深灰铝制智能手表外壳 3D 模型，倒角细节，暖侧逆光三点布光正交三视图，水密流形导出 GLB",
      },
      {
        domain: "game" as const,
        directorDomain: "game" as const,
        brief:
          "做一个水墨手绘风 2D 街机平台跳跃小游戏切片，暖米宣纸背景配深墨剪影，固定横版镜头，包含土狼时间与输入缓冲，避免多余UI遮挡",
      },
    ];

    for (const item of concreteDomainPrompts) {
      const parsedBrief = MetaPromptBriefSchema.parse({
        targetDomain: item.domain,
        userMetaPrompt: item.brief,
      });
      const clarity = assessPromptEntryClarity(parsedBrief);
      expect(clarity.recommendedMode, `${item.domain} concrete prompt clarity`).toBe(
        "direct_refine",
      );
      const contract = buildMetaPromptExpansionContract(parsedBrief);
      expect(contract.neutralBaseline, `${item.domain} neutralBaseline`).toBe(true);
      expect(contract.appliedStyleOrigin, `${item.domain} appliedStyleOrigin`).toBe("user_prompt");

      const dirRun = await dispatchPlatformDirector({
        repoRoot: REPO_ROOT,
        dataRoot: tmp,
        projectId: `neutral-concrete-${item.domain}`,
        domain: item.directorDomain,
        mode: "refine",
        entryMode: "direct_refine",
        brief: item.brief,
        dryRun: true,
      });
      expect(dirRun.styleMode, `${item.domain} director styleMode`).toBe("neutral_prompt_driven");
      expect(dirRun.matchedStyleSkillIds, `${item.domain} director matched styles`).toEqual([]);
      const stagedNames = dirRun.stagedSkillPaths.map((p) => path.basename(path.dirname(p)));
      expect(stagedNames).toContain("role-director-core");
      expect(stagedNames).toContain(`${item.domain}-domain-orchestration`);
      expect(stagedNames.some((n) => n.startsWith("style-"))).toBe(false);

      const briefMd = fs.readFileSync(path.join(dirRun.isolatedWorkDir, "TASK_BRIEF.md"), "utf8");
      expect(briefMd).toContain("Default Style Policy (Style-Neutral · Prompt-Driven)");
      expect(briefMd).toContain(item.brief);

      const entryCtx = JSON.parse(
        fs.readFileSync(path.join(dirRun.isolatedWorkDir, "context", "entry-context.json"), "utf8"),
      ) as { styleMode: string; defaultStyleNeutral: boolean };
      expect(entryCtx.styleMode).toBe("neutral_prompt_driven");
      expect(entryCtx.defaultStyleNeutral).toBe(true);

      const revRun = await dispatchPlatformVisualReview({
        repoRoot: REPO_ROOT,
        dataRoot: tmp,
        evidence: PlatformVisualEvidenceBundleSchema.parse({
          domain: item.directorDomain,
          projectId: `neutral-rev-${item.domain}`,
          evidenceImages: [],
        }),
        brief: item.brief,
        dryRun: true,
      });
      expect(revRun.styleMode, `${item.domain} reviewer styleMode`).toBe("neutral_prompt_driven");
      expect(revRun.matchedStyleSkillIds, `${item.domain} reviewer matched styles`).toEqual([]);
      expect(
        revRun.stagedSkillPaths.some((p) => path.basename(path.dirname(p)).startsWith("style-")),
      ).toBe(false);
    }

    // Styled director run explicitly emits User Prompt Precedence policy
    expect(styledDirector.styleMode).toBe("auto_matched_style_skills");
    const styledBriefMd = fs.readFileSync(
      path.join(styledDirector.isolatedWorkDir, "TASK_BRIEF.md"),
      "utf8",
    );
    expect(styledBriefMd).toContain("Active On-Demand Style Policy (User Prompt Precedence)");

    // Grouping helper cleanly partitions discovered skills by tier
    const grouped = groupSkillsByTier(
      discoverDomainSkills([
        path.join(REPO_ROOT, "host/skills"),
        path.join(REPO_ROOT, "domains/image/skills"),
      ]),
    );
    expect(grouped.role.map((s) => s.id)).toContain("role-brain-core");
    expect(grouped.domain.map((s) => s.id)).toContain("image-domain-orchestration");
    expect(grouped.style.map((s) => s.id)).toContain("style-product-studio-keylight");
  });

  it("dynamically injects role-core + domain workflow skills onto Director and VisualReviewer while enforcing disabled-skill governance", async () => {
    const tmp = makeTmpDir("af-p2-roles-");
    const dirDry = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectId: "mod-p2",
      domain: "modeling",
      mode: "ideation",
      brief: "Design a parametric aluminum watch case",
      dryRun: true,
    });
    const dirSkillNames = dirDry.stagedSkillPaths.map((p) => path.basename(path.dirname(p)));
    expect(dirSkillNames).toContain("role-director-core");
    expect(dirSkillNames).toContain("modeling-director-workflow");
    expect(dirSkillNames).not.toContain("video-director-workflow");
    expect(dirSkillNames).not.toContain("style-studio-clay-lookdev");

    // On-demand style skill is injected ONLY when requested
    const styledDry = await dispatchPlatformDirector({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectId: "mod-p2-styled",
      domain: "modeling",
      mode: "ideation",
      brief: "Clay lookdev turntable study",
      styleSkills: ["style-studio-clay-lookdev"],
      dryRun: true,
    });
    expect(styledDry.stagedSkillPaths.map((p) => path.basename(path.dirname(p)))).toContain(
      "style-studio-clay-lookdev",
    );

    // Disabled explicit skill MUST throw ResourceDisabledError on BOTH Director and VisualReviewer
    defaultPlatformConfigContext.setDisabledSkills([
      "modeling-director-workflow",
      "visual-qc-review",
    ]);
    await expect(
      dispatchPlatformDirector({
        repoRoot: REPO_ROOT,
        dataRoot: tmp,
        projectId: "mod-p2-blocked",
        domain: "modeling",
        mode: "ideation",
        brief: "Blocked explicit skill",
        skills: ["modeling-director-workflow"],
        dryRun: true,
      }),
    ).rejects.toThrow(ResourceDisabledError);

    await expect(
      dispatchPlatformVisualReview({
        repoRoot: REPO_ROOT,
        dataRoot: tmp,
        evidence: PlatformVisualEvidenceBundleSchema.parse({
          domain: "modeling",
          projectId: "mod-p2-rev-blocked",
          evidenceImages: [],
        }),
        skills: ["visual-qc-review"],
        dryRun: true,
      }),
    ).rejects.toThrow(ResourceDisabledError);

    // Auto-matched disabled skill is skipped cleanly instead of leaking into staged dir
    const resolved = resolveRoleTaskSkills({
      repoRoot: REPO_ROOT,
      targetDir: path.join(tmp, "auto-skip"),
      domain: "modeling",
      role: "director",
      skillSearchRoots: ["domains/modeling/skills", "host/skills"],
    });
    expect(resolved.skippedDisabledSkills).toContain("modeling-director-workflow");
    expect(resolved.resolvedSkillIds).not.toContain("modeling-director-workflow");
  });

  it("stages game-godot-4 + role-worker-core inside GameWorkers and enforces disabled-skill gate", async () => {
    const tmp = makeTmpDir("af-p2-game-");
    const cfgPath = path.join(tmp, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const cfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"), "utf8"),
    );
    cfg.roles.workers.enabled = true;
    cfg.executors["mock-game"] = { kind: "mock_game_exec", enabled: true, maxConcurrency: 2 };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

    let sawStagedGodotSkill = false;
    let sawRoleCoreSkill = false;
    const mockPlugin: RoleExecutorPlugin = {
      kind: "mock_game_exec",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: true,
      async executeDirect(req) {
        sawStagedGodotSkill = fs.existsSync(path.join(req.workDir, "skills/game-godot-4/SKILL.md"));
        sawRoleCoreSkill = fs.existsSync(
          path.join(req.workDir, "skills/role-worker-core/SKILL.md"),
        );
        const outFile = path.join(req.workDir, "output", "player.gd");
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, "extends CharacterBody2D\n", "utf8");
        return {
          ok: true,
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          parsed: { text: "extends CharacterBody2D\n", rawStdout: "" },
        };
      },
      parseOutput: (raw) => ({ text: raw.stdout, rawStdout: raw.stdout }),
      classifyError: () => null,
    };
    const registry = new RoleExecutorRegistry();
    registry.register(mockPlugin);

    const projectRoot = path.join(tmp, "godot-proj");
    fs.mkdirSync(projectRoot, { recursive: true });

    const res = await dispatchGameWorkerBatch({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectRoot,
      configPath: cfgPath,
      role: "game_script_coder",
      allocationOverride: [{ slotIndex: 0, adapterId: "mock-game" }],
      registry,
      tasks: [
        {
          id: "t1",
          role: "game_script_coder",
          targetPath: "scripts/player.gd",
          objective: "Create player movement script",
          contextFiles: {},
        },
      ],
    });
    expect(res.ok).toBe(true);
    expect(sawStagedGodotSkill).toBe(true);
    expect(sawRoleCoreSkill).toBe(true);

    // When game-godot-4 is disabled, dispatch fails cleanly with disabled error
    defaultPlatformConfigContext.setDisabledSkills(["game-godot-4"]);
    const blocked = await dispatchGameWorkerBatch({
      repoRoot: REPO_ROOT,
      dataRoot: tmp,
      projectRoot,
      configPath: cfgPath,
      role: "game_script_coder",
      allocationOverride: [{ slotIndex: 0, adapterId: "mock-game" }],
      registry,
      tasks: [
        {
          id: "t2",
          role: "game_script_coder",
          targetPath: "scripts/enemy.gd",
          objective: "Create enemy script",
          contextFiles: {},
        },
      ],
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.results[0]?.error).toMatch(/disabled/i);
  });

  it("exposes host + modeling workflow/style skills consistently through Gateway domain_skill", async () => {
    const gateway = createGatewayMcpServer({ repoRoot: REPO_ROOT });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p2-test", version: "1.0.0" });
    await Promise.all([gateway.server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.callTool({
        name: "domain_skill",
        arguments: {
          domain: "modeling",
          matchBrief: "Render a matte studio clay lookdev turntable",
        },
      });
      const text = (listed.content as Array<{ text?: string }>)[0]?.text ?? "{}";
      const parsed = JSON.parse(text) as {
        skills: Array<{ id: string; tier: string }>;
        skillGroups: { role: string[]; domain: string[]; style: string[] };
        styleMatch?: { matchedStyleSkillIds: string[] };
      };
      const ids = parsed.skills.map((s) => s.id);
      expect(ids).toContain("3d-blender-modeling");
      expect(ids).toContain("modeling-domain-orchestration");
      expect(ids).toContain("modeling-director-workflow");
      expect(ids).toContain("style-studio-clay-lookdev");
      expect(ids).toContain("style-hard-surface-industrial-pbr");
      expect(ids).toContain("visual-qc-review");
      expect(ids).toContain("role-brain-core");
      expect(ids).toContain("role-director-core");
      expect(parsed.skillGroups.domain).toContain("modeling-domain-orchestration");
      expect(parsed.skillGroups.style).toContain("style-studio-clay-lookdev");
      expect(parsed.styleMatch?.matchedStyleSkillIds).toEqual(["style-studio-clay-lookdev"]);
    } finally {
      await client.close();
      await gateway.server.close();
    }
  });
});
