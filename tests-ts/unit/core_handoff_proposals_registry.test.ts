import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DomainResourceEnableApprovalError,
  loadDomainPluginConfig,
  saveDomainPluginConfig,
} from "../../platform/config/registryCore.js";
import {
  CreativeProposalBundleSchema,
  StylePackSpecSchema,
  UserStylePackSchema,
} from "../../platform/contracts/index.js";
import { exportHandoffBundle, importHandoffBundle } from "../../platform/core/handoff.js";
import { PlatformStore } from "../../platform/core/store.js";
import { discoverDomainSkills, readDomainSkill } from "../../platform/skills/loader.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Milestone 1 core kernel primitives", () => {
  it("exports and verifies agentforge.handoff.v1 bundles and rejects tampered files", () => {
    const root = makeTmpDir("vc-handoff-");
    const srcGlb = path.join(root, "hero.glb");
    fs.writeFileSync(srcGlb, Buffer.from("glTF-fake-binary-payload-v1"));

    const exported = exportHandoffBundle({
      outputDir: path.join(root, "bundles"),
      title: "Hero GLB handoff",
      producer: { domain: "modeling", projectId: "mod-01" },
      assets: [
        {
          sourcePath: srcGlb,
          kind: "model_3d",
          metadata: { bodyMaterialName: "Body" },
        },
      ],
      checks: [
        {
          checkerId: "modeling.glb_verify",
          verdict: "passed",
          summary: "Valid GLB 2.0",
          metrics: {},
        },
      ],
    });

    expect(fs.existsSync(exported.manifestPath)).toBe(true);
    const imported = importHandoffBundle(exported.bundleDir, {
      expectedKinds: ["model_3d"],
      requirePassedChecks: true,
    });
    expect(imported.assets).toHaveLength(1);
    expect(imported.assets[0]?.entry.metadata.bodyMaterialName).toBe("Body");

    // Tamper payload and verify SHA-256 integrity check fails
    fs.appendFileSync(imported.assets[0]!.absolutePath, "tamper");
    expect(() => importHandoffBundle(exported.bundleDir)).toThrow(/SHA-256 mismatch/);
  });

  it("persists and selects CreativeProposalBundle records in PlatformStore SQLite", () => {
    const dataRoot = makeTmpDir("vc-prop-store-");
    const store = new PlatformStore(dataRoot);
    try {
      const bundle = CreativeProposalBundleSchema.parse({
        domain: "modeling",
        briefSummary: "Design a portable handheld synthesizer enclosure",
        recommendedProposalId: "prop-industrial",
        comparisonSummary: "Three distinct CAD + surface aesthetics and assembly flows.",
        proposals: [
          {
            id: "prop-industrial",
            title: "Brushed Aluminum Monoblock",
            styleDirection:
              "Precision milled anodized aluminum with chamfered tactile rotary dials",
            flowStructure: [
              "Parametric shell in Sculta",
              "PBR brushed-metal bake",
              "Cycles turntable",
            ],
            differentiators: ["CNC chamfer silhouette", "Single-body watertight shell"],
            toolingAndAssets: ["sculta-mcp", "blender-3d"],
            tradeoffs: "Higher chamfer tessellation budget",
          },
          {
            id: "prop-retro",
            title: "Translucent 90s Polycarbonate",
            styleDirection:
              "Frosted smoked translucent polymer revealing inner PCB brass standoffs",
            flowStructure: [
              "Multi-part Blender bpy assembly",
              "Transmission shader pass",
              "Studio lit still",
            ],
            differentiators: ["Visible internal PCB", "Refractive polymer shell"],
            toolingAndAssets: ["blender-3d"],
            tradeoffs: "Requires higher Cycles transmission samples",
          },
          {
            id: "prop-organic",
            title: "Sculpted Matte Ceramic Pebble",
            styleDirection: "Warm matte stoneware ceramic body with recessed brass acoustic grille",
            flowStructure: ["SubD organic hull", "Micro-grain ceramic PBR", "Softbox hero render"],
            differentiators: ["Soft ergonomic curvature", "High-contrast brass inlay"],
            toolingAndAssets: ["blender-3d"],
            tradeoffs: "UV seam placement requires careful unwrapping",
          },
        ],
      });

      const saved = store.saveProposalBundle({
        projectId: "proj-synth",
        title: "Synth Kickoff",
        bundle,
      });
      expect(saved.selectedProposalId).toBeUndefined();
      expect(
        store.listProposalBundles({ projectId: "proj-synth", domain: "modeling" }),
      ).toHaveLength(1);

      const selected = store.selectProposalOption(saved.id, "prop-retro", {
        notes: "Love the translucent PCB look",
      });
      expect(selected.selectedProposalId).toBe("prop-retro");
      expect(selected.selectionNotes).toBe("Love the translucent PCB look");

      expect(() => store.selectProposalOption(saved.id, "nonexistent")).toThrow(
        /Unknown proposal option/,
      );
    } finally {
      store.close();
    }
  });

  it("enforces Option B approval lock and audit JSONL in domain registryCore", () => {
    const root = makeTmpDir("vc-reg-core-");
    const cfgPath = path.join(root, "modeling.plugins.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          domain: "modeling",
          pools: {
            modelingTools: [
              { id: "blender-3d", name: "Blender", enabled: false, command: "blender" },
              {
                id: "sculta-mcp",
                name: "Sculta MCP",
                enabled: false,
                transport: "stdio",
                command: "npx",
              },
            ],
          },
          assetPacks: [],
          promptPacks: [],
        },
        null,
        2,
      ),
    );

    const loaded = loadDomainPluginConfig(cfgPath);
    expect(loaded.hasLocalOverride).toBe(false);

    const next = structuredClone(loaded.config);
    next.pools.modelingTools![0]!.enabled = true;

    // Must fail without approveEnable: true
    expect(() =>
      saveDomainPluginConfig({
        configPath: cfgPath,
        nextConfig: next,
        target: "local",
      }),
    ).toThrow(DomainResourceEnableApprovalError);

    // Succeeds with explicit approveEnable: true and writes local override + audit log
    const saved = saveDomainPluginConfig({
      configPath: cfgPath,
      nextConfig: next,
      target: "local",
      approveEnable: true,
      reason: "User approved local Blender 3D",
      auditDir: path.join(root, ".local"),
    });
    expect(saved.savedPath.endsWith("modeling.plugins.local.json")).toBe(true);
    expect(saved.enabledResources).toEqual([
      { pool: "modelingTools", id: "blender-3d", label: "Blender" },
    ]);
    expect(loadDomainPluginConfig(cfgPath).config.pools.modelingTools![0]!.enabled).toBe(true);
    const auditLog = fs.readFileSync(path.join(root, ".local", "registry-audit.jsonl"), "utf8");
    expect(auditLog).toContain("blender-3d");
  });

  it("accepts non-video subdomains on StylePackSpecSchema and discovers skills cleanly", () => {
    const modelingPack = UserStylePackSchema.parse({
      id: "user-brutalist-cad",
      name: "Brutalist Concrete CAD",
      subdomain: "modeling",
      oneLiner: "Raw cast concrete and blackened steel architectural product study",
      goodFor: ["architectural props", "hardware prototypes"],
      visualRules: {
        medium: "Photorealistic studio CAD render",
        paletteStrategy: "Warm concrete grey #9A968E + matte charcoal #1F2124",
        lightingStrategy: "Directional raking key light at 35deg with soft ambient fill",
      },
      domainExtensions: { targetPolycount: 45000, bevelMm: 1.5 },
    });
    expect(modelingPack.subdomain).toBe("modeling");
    expect(StylePackSpecSchema.parse({ ...modelingPack, subdomain: "game" }).subdomain).toBe(
      "game",
    );

    const skillsDir = makeTmpDir("vc-skills-");
    const sample = path.join(skillsDir, "my-skill");
    fs.mkdirSync(path.join(sample, "references"), { recursive: true });
    fs.writeFileSync(
      path.join(sample, "SKILL.md"),
      "---\nname: my-skill\ndescription: Custom domain skill\n---\n# Hello\n",
    );
    fs.writeFileSync(path.join(sample, "references", "guide.md"), "Guide body");
    const discovered = discoverDomainSkills([skillsDir]);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.references).toEqual(["references/guide.md"]);
    expect(readDomainSkill([skillsDir], "my-skill", "references/guide.md").content).toBe(
      "Guide body",
    );
  });
});
