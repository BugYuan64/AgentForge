import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  buildDefaultPluginRegistry,
  loadOrCreatePluginRegistry,
  validatePluginRegistryConfig,
} from "../../domains/video/src/shared/pluginRegistry.js";
import {
  compilePromptBlueprint,
  extractImageTemplateSafeZones,
} from "../../domains/video/src/shared/promptCompiler/index.js";
import { executeReferenceGenerationNode } from "../../domains/video/src/shared/reference.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import {
  prepareIsolatedWorkerBundle,
  resolveSkillSourceFile,
} from "../../domains/video/src/workers/injector.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, "vc-prompt-skills-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Track A & Track B decoupled Prompt Compiler", () => {
  it("keeps staticVisual.ts and cinematicMotion.ts strictly decoupled with zero cross-imports", () => {
    const staticSrc = fs.readFileSync(
      path.join(repoRoot, "domains/video/src/image/staticVisual.ts"),
      "utf8",
    );
    const motionSrc = fs.readFileSync(
      path.join(repoRoot, "domains/video/src/video-diffusion/cinematicMotion.ts"),
      "utf8",
    );
    expect(staticSrc).not.toMatch(/cinematicMotion|cinematic-motion/);
    expect(motionSrc).not.toMatch(/staticVisual|static-visual/);
  });

  it("compiles Track A static_visual blueprint with HTML Safe-Zone extraction, anti-collapse, and role isolation", () => {
    const safeZones = extractImageTemplateSafeZones(repoRoot, "launch-orbit");
    expect(safeZones).toBeDefined();
    expect(safeZones?.boxes.length).toBeGreaterThanOrEqual(3);
    expect(safeZones?.safeZoneDirective.length).toBeGreaterThan(20);

    const compiled = compilePromptBlueprint(
      {
        track: "static_visual",
        subjectTruth: "matte ceramic tabletop acoustic speaker with knurled dial",
        styleAnchorId: "ceramic-orbit",
        imageTemplateId: "launch-orbit",
        layoutSkeletonId: "subject-anchor-right",
        antiCollapseStyleIds: ["3d-sculpted", "cinematic-poster-zh"],
        referenceImages: [
          {
            styleAnchorId: "ceramic-orbit",
            role: "style_reference",
            gridCell: "row1_col1",
            label: "Ceramic Studio Reference",
          },
        ],
        seriesQuota: {
          count: 9,
          closeups: 2,
          mediums: 4,
          wides: 3,
          subjectHeightPctRange: [50, 75],
          maxSimilarPoses: 2,
          canaryPages: [1, 4, 7, 9],
        },
        textPolicy: "no_text_in_image",
        targetModelMode: "image_t2i",
      },
      {
        repoRoot,
        styleBible: {
          palette: ["#D6D9DD", "#242323", "#A8662B"],
          accentRule: "Single warm amber indicator accent only",
        },
      },
    );

    expect(compiled.track).toBe("static_visual");
    expect(compiled.prompt).toContain("matte ceramic tabletop acoustic speaker");
    expect(compiled.prompt.toLowerCase()).toMatch(/safe|clear|negative space|leave|reserve/);
    expect(compiled.prompt.toLowerCase()).toMatch(/sample|leak|copy|brand/);
    expect(compiled.negativePrompt.toLowerCase()).toMatch(/text|watermark|logo/);
    expect(compiled.lintIssues.filter((i) => i.severity === "error")).toHaveLength(0);
  });

  it("compiles Track B cinematic_motion 3-block prompt, expands 6-level impact macros across skins, and warns on bare index refs", () => {
    const compiled = compilePromptBlueprint(
      {
        track: "cinematic_motion",
        title: "Iron Horizon",
        totalDurationSec: 12,
        styleSkin: "ink_wash",
        paletteRule: "Pure monochrome ink wash with single vermilion accent",
        safetyProtocolId: "ink-dissolve",
        tensionI2vPatternId: "fast-slow-fast-3s",
        entityBoundaries: [
          {
            id: "hero",
            label: "Ink Swordsman",
            noBodyEffects: true,
            allowedTriggerSources: ["blade edge", "foot contact"],
          },
        ],
        sceneLock: "Inverted ink mountains above a mirror-still monochrome sea",
        segments: [
          {
            timeRange: "0.0-3.0s",
            title: "Flash Entry & Clash",
            cameraRule: "Low tracking shot lagging 0.25 frames, 1.2Hz micro-breath",
            actionAndImpact: "Swordsman lunges toward 图3 and collides with heavy slash",
            impactMacro: "impact_lv2",
            environmentFeedback: "Water ink surface splits into radial ripples",
            irreversibleDamageNote: "Fractured ink pillar remains cracked in following shots",
          },
        ],
        targetModelMode: "first_last_frame",
      },
      { repoRoot },
    );

    expect(compiled.track).toBe("cinematic_motion");
    expect(compiled.prompt).toContain("【第一板块·全局设定】");
    expect(compiled.prompt).toContain("【第二板块·分镜脚本】");
    expect(compiled.prompt).toContain("【运镜规则】");
    expect(compiled.prompt).toContain("【环境反馈】");
    expect(compiled.negativePrompt).toContain("Ink Swordsman");
    // Must warn when bare image index "图3" is used on first_last_frame without referenceImages
    expect(compiled.lintIssues.some((i) => i.code === "DEINDEX_REQUIRED_FOR_TARGET_MODEL")).toBe(
      true,
    );
  });

  it("loads zero example action packs by default when compiling a neutral cinematic_motion blueprint and opts in per pack", () => {
    const emptyRoot = makeTempRoot();
    const neutral = compilePromptBlueprint(
      {
        track: "cinematic_motion",
        title: "Harbor Dusk",
        segments: [
          {
            timeRange: "0.0-4.0s",
            cameraRule: "Locked tripod wide frame",
            actionAndImpact: "Fog rolls gently past wooden pier lanterns",
          },
        ],
        targetModelMode: "single_i2v",
      },
      { repoRoot: emptyRoot },
    );

    expect(neutral.metadata.neutralBaseline).toBe(true);
    expect(neutral.metadata.loadedPacks).toEqual([]);
    expect(neutral.metadata.styleSkin).toBeNull();
    expect(neutral.prompt).not.toMatch(/风格皮肤|生物力学铁律|环境反馈词典|hit-stop|站桩对峙/u);
    expect(neutral.negativePrompt).toBe("");

    const withCatalogs = compilePromptBlueprint(
      {
        track: "cinematic_motion",
        includeActionPackCatalogs: true,
        targetModelMode: "full_ref",
        segments: [
          {
            timeRange: "0.0-3.0s",
            cameraRule: "Low tracking follow",
            actionAndImpact: "Runner vaults a cracked parapet",
          },
        ],
      },
      { repoRoot },
    );
    expect(withCatalogs.metadata.neutralBaseline).toBe(false);
    expect(withCatalogs.metadata.loadedPacks).toEqual(["camera-and-physics"]);
    expect(withCatalogs.prompt).toContain("生物力学铁律");
    expect(withCatalogs.negativePrompt.length).toBeGreaterThan(0);

    const tensionOnly = compilePromptBlueprint(
      {
        track: "cinematic_motion",
        tensionI2vPatternId: "fast-slow-fast-3s",
        targetModelMode: "full_ref",
        segments: [
          {
            timeRange: "0.0-3.0s",
            cameraRule: "Fixed horizon",
            actionAndImpact: "Door opens toward light",
          },
        ],
      },
      { repoRoot },
    );
    expect(tensionOnly.metadata.loadedPacks).toEqual(["tension-i2v-patterns"]);
    expect(tensionOnly.prompt).not.toContain("生物力学铁律");
  });
});

describe("Built-in-Only Skill Pool, Progressive Loading, Reference Node & Plan Templates", () => {
  it("rejects external absolute skill paths and reconciles newly added built-in skills over local replace overrides", () => {
    expect(() =>
      validatePluginRegistryConfig({
        skills: [
          {
            id: "bad-external",
            name: "bad-external",
            enabled: true,
            source: "builtin_preset",
            path: "C:/Users/Test/.gemini/config/skills/foo/SKILL.md",
          },
        ],
      }),
    ).toThrow(/External or absolute skill path/i);

    const snapshot = loadOrCreatePluginRegistry(repoRoot, "agentforge.plugins.json", {
      skipProbes: true,
    });
    const ids = snapshot.config.skills.map((s) => s.id);
    expect(ids).toContain("visual-series-designer");
    expect(ids).toContain("cinematic-action-prompt");
    expect(snapshot.config.skills.every((s) => s.source === "builtin_preset")).toBe(true);
    expect(snapshot.config.skills.every((s) => !path.isAbsolute(s.path))).toBe(true);
  });

  it("stages built-in references/ and styles/ subtrees without host absolute path leaks or external host fallback", () => {
    const dataRoot = makeTempRoot();
    // Non-existent skill should NOT fall back to host ~/.gemini/config/skills
    expect(resolveSkillSourceFile(repoRoot, "nonexistent-host-skill")).toBeUndefined();

    const bundle = prepareIsolatedWorkerBundle({
      repoRoot,
      dataRoot,
      runId: "run-progressive-test",
      role: "visual_reviewer",
      projectId: "proj-test",
      skills: ["visual-qc-review", "visual-series-designer"],
      taskBrief: "Inspect rendered contact sheets.",
    });

    expect(
      fs.existsSync(
        path.join(bundle.workerDir, "skills/visual-qc-review/references/four-gates-rubric.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          bundle.workerDir,
          "skills/visual-series-designer/styles/editorial-minimal/STYLE.md",
        ),
      ),
    ).toBe(true);

    const briefText = fs.readFileSync(path.join(bundle.workerDir, "TASK_BRIEF.md"), "utf8");
    expect(briefText).not.toContain(repoRoot);
    expect(briefText).toContain("skills/visual-qc-review/SKILL.md");
  });

  it("exposes progressive read_skill, compile_prompt_blueprint, multi-ref generate_reference, and seeded DAG templates over MCP", async () => {
    const dataRoot = makeTempRoot();
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "ref-proj", name: "Ref Proj", templateId: "tpl-motion-poster" });
    const registry = buildDefaultPluginRegistry(repoRoot);

    const delegation = await executeReferenceGenerationNode(ws, registry, "ref-proj", {
      shotId: ws.loadProject("ref-proj").storyboard.shots[0]!.id,
      providerId: "external-brain-image-gen",
      blueprint: {
        track: "static_visual",
        subjectTruth: "sculpted anodized aluminum headphones on warm travertine plinth",
        imageTemplateId: "launch-orbit",
        referenceImages: [
          {
            styleAnchorId: "ceramic-orbit",
            role: "style_reference",
            label: "Ceramic Anchor",
          },
        ],
        textPolicy: "no_text_in_image",
        targetModelMode: "image_t2i",
      },
    });
    expect(delegation.status).toBe("delegate_to_brain");
    if (delegation.status === "delegate_to_brain") {
      expect(delegation.appliedReferences?.length).toBe(1);
      expect(delegation.appliedReferences?.[0]?.role).toBe("style_reference");
    }

    const renderer = new VideoRenderer(ws, { repoRoot });
    const qc = new QcVerifier(ws);
    const runtime = createDefaultPlatformRuntime({
      repoRoot,
      dataRoot,
      videoWorkspace: ws,
      renderer,
      qcVerifier: qc,
    });
    const templateIds = runtime.store.listPlanTemplates().map((t) => t.id);
    expect(templateIds).toContain("dag-series-contact-sheet");
    expect(templateIds).toContain("dag-tension-keyframe-hybrid");
    runtime.store.close();

    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const rootSkill = await client.callTool({
        name: "media_catalog",
        arguments: { action: "read_skill", skillId: "visual-qc-review" },
      });
      const rootJson = JSON.parse((rootSkill.content as Array<{ text: string }>)[0]!.text);
      expect(rootJson.relativePath).toBe("SKILL.md");
      expect(rootJson.availableFiles).toContain("references/four-gates-rubric.md");

      const subDoc = await client.callTool({
        name: "media_catalog",
        arguments: {
          action: "read_skill",
          skillId: "visual-qc-review",
          relativePath: "references/four-gates-rubric.md",
        },
      });
      const subJson = JSON.parse((subDoc.content as Array<{ text: string }>)[0]!.text);
      expect(subJson.relativePath).toBe("references/four-gates-rubric.md");
      expect(subJson.content.length).toBeGreaterThan(100);

      await expect(
        client.callTool({
          name: "media_catalog",
          arguments: {
            action: "read_skill",
            skillId: "visual-qc-review",
            relativePath: "../../package.json",
          },
        }),
      ).resolves.toMatchObject({ isError: true });

      const compiledCall = await client.callTool({
        name: "prompt_manage",
        arguments: {
          action: "compile_blueprint",
          blueprint: {
            track: "cinematic_motion",
            styleSkin: "cinematic_realism",
            segments: [
              {
                timeRange: "0.0-2.0s",
                cameraRule: "Low tracking shot, 1.2Hz micro-breath",
                actionAndImpact: "Hero strikes anvil",
                impactMacro: "heavy",
                environmentFeedback: "Sparks shower across wet stone",
              },
            ],
          },
        },
      });
      const compiledJson = JSON.parse((compiledCall.content as Array<{ text: string }>)[0]!.text);
      expect(compiledJson.track).toBe("cinematic_motion");
      expect(compiledJson.prompt).toContain("【第一板块·全局设定】");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("Automated Built-in Skill Anti-Bloat & Contract Audit", () => {
  const skillRoots = [
    "host/skills",
    "host/skills/roles/brain",
    "host/skills/roles/director",
    "host/skills/roles/visual-reviewer",
    "host/skills/roles/worker",
    "domains/image/skills/domain",
    "domains/image/skills/styles",
    "domains/video/skills/domain",
    "domains/video/skills/styles",
    "domains/modeling/skills/domain",
    "domains/modeling/skills/styles",
    "domains/game/skills/domain",
    "domains/game/skills/styles",
  ]
    .flatMap((dir) => fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((root) => fs.existsSync(path.join(root, "SKILL.md")))
    .sort();

  const FORBIDDEN_PATTERNS: Array<{ label: string; regex: RegExp }> = [
    { label: "@remotion/media", regex: /@remotion\/media(?![-\w])/ },
    { label: "@remotion/effects", regex: /@remotion\/effects\b/ },
    { label: "@remotion/motion-blur", regex: /@remotion\/motion-blur\b/ },
    { label: "mediabunny", regex: /\bmediabunny\b/i },
    { label: "staticFile(", regex: /\bstaticFile\s*\(/ },
    { label: "npx remotion studio", regex: /npx\s+remotion\s+studio/i },
    { label: "npx remotion render", regex: /npx\s+remotion\s+render/i },
    { label: "-0.6 dBFS loudness conflict", regex: /-0\.6\s*dBFS/i },
  ];

  it("enforces L1 line budgets, zero dead relative links, zero forbidden packages/CLIs, and .agents mirror sync", () => {
    expect(skillRoots.length).toBeGreaterThanOrEqual(18);

    const failures: string[] = [];

    for (const skillRoot of skillRoots) {
      const id = path.basename(skillRoot);
      const l1Path = path.join(skillRoot, "SKILL.md");
      const l1Bytes = fs.readFileSync(l1Path);
      const l1Text = l1Bytes.toString("utf8");
      const l1Lines = l1Text.split(/\r?\n/).length;
      if (l1Lines > 95) {
        failures.push(`${id}/SKILL.md exceeds 95-line L1 budget (${l1Lines} lines)`);
      }

      // Compare each .agents mirror with the built-in root that owns the skill.
      if (id === "videocreator-platform" || id === "brain-worker-orchestration") {
        const mirror = path.join(repoRoot, ".agents/skills", id, "SKILL.md");
        if (!l1Bytes.equals(fs.readFileSync(mirror))) {
          failures.push(
            `.agents/skills/${id}/SKILL.md is out of sync with ${path.relative(repoRoot, l1Path)}`,
          );
        }
      }

      const mdFiles: string[] = [l1Path];
      const walkMd = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) walkMd(abs);
          else if (entry.isFile() && entry.name.endsWith(".md") && abs !== l1Path) {
            mdFiles.push(abs);
          }
        }
      };
      walkMd(skillRoot);

      for (const file of mdFiles) {
        const text = file === l1Path ? l1Text : fs.readFileSync(file, "utf8");
        const relFile = path.relative(repoRoot, file).replaceAll("\\", "/");
        for (const { label, regex } of FORBIDDEN_PATTERNS) {
          if (regex.test(text)) {
            failures.push(`${relFile} contains forbidden token '${label}'`);
          }
        }
        // Check local relative markdown links
        const linkRegex = /\[[^\]]+\]\(([^)#\s]+)\)/g;
        for (const match of text.matchAll(linkRegex)) {
          const target = match[1]!;
          if (/^(?:https?:|mailto:|videocreator:)/i.test(target)) continue;
          const resolved = path.resolve(path.dirname(file), target);
          if (!fs.existsSync(resolved)) {
            failures.push(`${relFile} has dead relative link '${target}'`);
          }
        }
      }
    }

    expect(failures).toEqual([]);
  });
});
