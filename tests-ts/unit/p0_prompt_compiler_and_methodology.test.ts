import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaMcpServer } from "../../domains/media/src/mcp/server.js";
import {
  PluginRegistryConfigSchema,
  StoryboardSchema,
  type StyleBible,
} from "../../domains/media/src/shared/contracts/index.js";
import {
  inferGenreGrammar,
  styleBibleToProjectBible,
} from "../../domains/media/src/shared/promptBridge.js";
import { importReference } from "../../domains/media/src/shared/reference.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import {
  EnrichmentAuditReportSchema,
  MetaPromptBriefSchema,
  ProjectBibleSchema,
  PromptSpecInputSchema,
  StylePackSpecSchema,
  UserStylePackSchema,
} from "../../platform/contracts/index.js";
import {
  applyUserStylePack,
  buildMetaPromptExpansionContract,
  compilePromptSpec,
  evaluateMetaPromptEnrichment,
  summarizeStylePackDirectives,
} from "../../platform/prompt/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-p0-prompt-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSolidPng(outPath: string, color = "0x335577"): void {
  execFileSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", `color=c=${color}:s=160x90:d=1`, "-frames:v", "1", outPath],
    { windowsHide: true, stdio: "ignore" },
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("P0 Prompt Compiler — Five-Dimension Shot Serialization", () => {
  it("serializes all 14+ five-dimension enrichment fields into positivePrompt without duplicating depth layers", () => {
    const compiled = compilePromptSpec({
      domain: "video",
      title: "Lantern Harbor",
      totalDurationSec: 4,
      shots: [
        {
          id: "shot-rich-1",
          title: "Quay Approach",
          startSec: 0,
          durationSec: 4,
          metaPrompt: "META_TOKEN_HARBOR_DAWN_ESTABLISH",
          beatIntent: "hook",
          energy: 4,
          subtitlePolicy: "inherit",
          shotScale: "medium",
          cameraAngle: "eye_level",
          cameraMove: "static",
          cameraDirection: {
            shotScale: "wide",
            cameraAngle: "low_angle",
            cameraMove: "slow_push",
            lensMm: 35,
            depthOfField: "shallow",
            focusTarget: "FOCUS_TOKEN_BRASS_LANTERN",
            compositionNote: "COMP_TOKEN_LOWER_RIGHT_THIRD",
          },
          layerPlan: {
            foreground: "FG_TOKEN_WET_ROPES",
            midground: "MG_TOKEN_WATCHMAN_CLOAK",
            background: "BG_TOKEN_LIGHTHOUSE_MIST",
          },
          sceneDetail: {
            foreground: "FG_TOKEN_WET_ROPES",
            midground: "MG_TOKEN_WATCHMAN_CLOAK",
            background: "BG_TOKEN_LIGHTHOUSE_MIST",
            materials: ["MAT_TOKEN_TARRED_OAK", "MAT_TOKEN_RIBBED_GLASS"],
            environmentLife: "LIFE_TOKEN_CIRCLING_GULLS",
            atmosphere: "ATMO_TOKEN_BRINY_SEA_FOG",
            keyLightDirection: "LIGHT_TOKEN_EAST_HORIZON_RAKE",
            lightContrast: "low_key",
          },
          colorDirection: {
            dominantColors: ["COL_TOKEN_SLATE_BLUE", "COL_TOKEN_WET_CHARCOAL"],
            accentColor: "ACCENT_TOKEN_AMBER_FLAME",
            colorTemperature: "mixed_contrast",
            moodShiftNote: "MOOD_TOKEN_COLD_TO_WARM_IGNITION",
          },
          continuityProps: ["PROP_TOKEN_CRACKED_LANTERN", "PROP_TOKEN_SALT_SCARF"],
          action: "Watchman raises the lantern along the pier",
          visualDriver: "diffusion_i2v",
          references: [{ role: "first_frame", label: "Pier Start Frame" }],
        },
      ],
      references: [],
      negatives: [],
    });

    const out = compiled.positivePrompt;
    // Meta-prompt + cameraDirection overrides & optics
    expect(out).toContain("META_TOKEN_HARBOR_DAWN_ESTABLISH");
    expect(out).toContain("scale=wide");
    expect(out).toContain("angle=low_angle");
    expect(out).toContain("move=slow_push");
    expect(out).toContain("lens=35mm");
    expect(out).toContain("dof=shallow");
    expect(out).toContain("focus=FOCUS_TOKEN_BRASS_LANTERN");
    expect(out).toContain("composition=COMP_TOKEN_LOWER_RIGHT_THIRD");

    // Scene detail (fg/mg/bg + tactile/atmosphere/lighting) without duplicate fg/mg/bg lines
    expect(out).toContain("fg=FG_TOKEN_WET_ROPES");
    expect(out).toContain("mg=MG_TOKEN_WATCHMAN_CLOAK");
    expect(out).toContain("bg=BG_TOKEN_LIGHTHOUSE_MIST");
    expect(out.match(/- Depth layers:/g)).toHaveLength(1);
    expect(out.match(/FG_TOKEN_WET_ROPES/g)).toHaveLength(1);
    expect(out).toContain("MAT_TOKEN_TARRED_OAK");
    expect(out).toContain("MAT_TOKEN_RIBBED_GLASS");
    expect(out).toContain("LIFE_TOKEN_CIRCLING_GULLS");
    expect(out).toContain("ATMO_TOKEN_BRINY_SEA_FOG");
    expect(out).toContain("LIGHT_TOKEN_EAST_HORIZON_RAKE");
    expect(out).toContain("contrast=low_key");

    // Color direction
    expect(out).toContain("COL_TOKEN_SLATE_BLUE");
    expect(out).toContain("COL_TOKEN_WET_CHARCOAL");
    expect(out).toContain("ACCENT_TOKEN_AMBER_FLAME");
    expect(out).toContain("temperature=mixed_contrast");
    expect(out).toContain("MOOD_TOKEN_COLD_TO_WARM_IGNITION");

    // Continuity props
    expect(out).toContain("PROP_TOKEN_CRACKED_LANTERN");
    expect(out).toContain("PROP_TOKEN_SALT_SCARF");
  });

  it("falls back cleanly from cameraDirection/sceneDetail to legacy shotScale/layerPlan", () => {
    const compiled = compilePromptSpec({
      domain: "video",
      shots: [
        {
          id: "shot-legacy-mix",
          shotScale: "closeup",
          cameraAngle: "over_shoulder",
          cameraMove: "dolly",
          layerPlan: {
            foreground: "blurred rail",
            background: "distant lighthouse",
          },
          sceneDetail: {
            midground: "brass latch",
            materials: [],
          },
          energy: 3,
          subtitlePolicy: "inherit",
          visualDriver: "auto",
          references: [],
        },
      ],
      references: [],
      negatives: [],
    });

    expect(compiled.positivePrompt).toContain("scale=closeup");
    expect(compiled.positivePrompt).toContain("angle=over_shoulder");
    expect(compiled.positivePrompt).toContain("move=dolly");
    expect(compiled.positivePrompt).toContain(
      "- Depth layers: fg=blurred rail; mg=brass latch; bg=distant lighthouse",
    );
  });
});

describe("P0 Methodology — Multi-Domain Evaluators & Expansion Contracts", () => {
  it("fails bare 1-word image, modeling, and game specs with concrete domain-authentic findings", () => {
    const bareSpecs = [
      PromptSpecInputSchema.parse({ domain: "image", subjectTruth: "a", references: [] }),
      PromptSpecInputSchema.parse({
        domain: "modeling",
        subjectTruth: "a",
        materials: [],
        views: [],
        references: [],
      }),
      PromptSpecInputSchema.parse({
        domain: "game",
        coreLoop: "a",
        entities: [],
        levels: [],
        gameFeel: [],
        references: [],
      }),
    ];

    for (const spec of bareSpecs) {
      const report = evaluateMetaPromptEnrichment(spec);
      expect(EnrichmentAuditReportSchema.parse(report)).toEqual(report);
      expect(report.domain).toBe(spec.domain);
      expect(report.passed).toBe(false);
      expect(report.overallScore).toBeLessThan(60);

      const contentDims = report.dimensions.filter((d) => d.dimension !== "reference_isolation");
      for (const dim of contentDims) {
        expect(dim.passed, `${spec.domain}:${dim.dimension}`).toBe(false);
        expect(dim.findings.length, `${spec.domain}:${dim.dimension}`).toBeGreaterThan(0);
        expect(dim.suggestions.length, `${spec.domain}:${dim.dimension}`).toBeGreaterThan(0);
      }
    }
  });

  it("passes well-enriched image, modeling, and game specs with high scores (>= 80)", () => {
    const richImage = PromptSpecInputSchema.parse({
      domain: "image",
      title: "Harbor Lantern Editorial",
      subjectTruth:
        "Weathered hexagonal brass harbor lantern resting on a rain-slicked granite quay bollard with salt-crusted ribbed glass and warm amber candle core.",
      styleDirection:
        "Editorial still life in muted slate blue shadows and warm amber practical key light, 85mm telephoto perspective with shallow depth of field.",
      aspectRatio: "4:5",
      layoutIntent:
        "Anchor the lantern on the lower-right third intersection while keeping the misty upper-left harbor horizon calm and uncluttered.",
      safeZoneIntents: [
        {
          zoneName: "headline",
          placement: "upper_left",
          calmLevel: "clear_negative_space",
          purpose: "editorial masthead",
        },
      ],
      textPolicy: "no_text_in_image",
      references: [{ role: "style_reference", label: "Harbor Matte Lighting Board" }],
      negatives: ["plastic shine", "harsh neon glare", "cluttered background"],
    });

    const richModeling = PromptSpecInputSchema.parse({
      domain: "modeling",
      title: "Hexagonal Harbor Lantern Assembly",
      subjectTruth:
        "Precision-machined hexagonal harbor lantern with chamfered brass cage ribs, hinged top vent chimney, knurled thumb latch, and recessed ribbed glass panels.",
      structureKind: "assembly",
      proportions: "Total height is 2.1x base width; hinged vent cap spans the top 18% of height.",
      dimensionsMm: [140, 140, 294],
      watertight: true,
      toleranceMm: 0.2,
      materials: [
        "brushed aged brass (roughness 0.35)",
        "ribbed borosilicate glass",
        "matte blackened steel fasteners",
      ],
      views: ["front", "side", "top", "three_quarter", "exploded"],
      polycountBudget: 45_000,
      lightingMood:
        "Neutral three-point studio softbox with crisp metallic rim highlight over a matte cyclorama.",
      references: [{ role: "prop_sheet", label: "Lantern Orthographic Blueprint" }],
      negatives: ["non-manifold holes", "floating fasteners"],
    });

    const richGame = PromptSpecInputSchema.parse({
      domain: "game",
      title: "Tidewatch Beacon",
      coreLoop:
        "Sprint across a flooding stone causeway to ignite coastal beacons before surging tidal waves extinguish your lantern and submerge the pier.",
      genre: "2D top-down survival action",
      artDirection:
        "High-contrast 2D top-down painterly pixel art pairing deep slate storm water with warm brass beacon halos and crisp hazard silhouettes.",
      playerControls: [
        "WASD / Arrow keys to move",
        "Space to dash or ignite beacon",
        "Shift to shield flame from spray",
      ],
      gameFeel: [
        "40ms hitstop spark on beacon ignition",
        "directional screen shake on tidal surge",
        "expanding warm light bloom ring",
      ],
      levels: [
        "Stage 1: Calm harbor causeway tutorial",
        "Stage 2: Crosswind squalls and broken piers",
        "Stage 3: King tide storm finale",
      ],
      entities: ["watchman_player", "coastal_beacon", "tidal_wave_hazard", "oil_refill_crate"],
      audioCues: [
        "flint crackle on beacon ignite",
        "rising surf rumble warning before surge",
        "foghorn chord on stage clear",
      ],
      winConditions: [
        "Ignite every coastal beacon before the storm clock expires",
        "Reach the lighthouse shelter with the lantern still lit",
      ],
      verificationCriteria: [
        "Headless Godot boot loads main scene with zero script errors",
        "Igniting final beacon transitions state machine to stage_clear",
        "Tidal collision depletes flame integrity and triggers retry state",
      ],
      targetEngineId: "godot-4",
      references: [{ role: "style_reference", label: "Coastal Top-Down Palette Sheet" }],
      negatives: ["low-contrast unreadable hazards", "unresponsive input lag"],
    });

    for (const spec of [richImage, richModeling, richGame]) {
      const report = evaluateMetaPromptEnrichment(spec);
      expect(EnrichmentAuditReportSchema.parse(report)).toEqual(report);
      expect(report.passed, spec.domain).toBe(true);
      expect(report.overallScore, spec.domain).toBeGreaterThanOrEqual(80);
      expect(
        report.dimensions.every((d) => d.passed),
        spec.domain,
      ).toBe(true);
    }
  });

  it("emits domain-authentic expansion checklists and required fields for image, modeling, game, and video", () => {
    const imageContract = buildMetaPromptExpansionContract(
      MetaPromptBriefSchema.parse({
        targetDomain: "image",
        userMetaPrompt: "An editorial poster of a brass lantern",
        aspectRatio: "4:5",
      }),
    );
    const imageText = imageContract.systemChecklist.join("\n");
    expect(imageText).toContain("safeZoneIntents");
    expect(imageText).toContain("textPolicy");
    expect(imageText).toContain("seriesQuota");
    expect(imageText).not.toMatch(/shotScale|durationSec|code_only|visualDriver/);
    expect(imageContract.targetSchemaHints.requiredShotFields).toEqual(
      expect.arrayContaining(["subjectTruth", "layoutIntent", "safeZoneIntents", "textPolicy"]),
    );

    const modelingContract = buildMetaPromptExpansionContract(
      MetaPromptBriefSchema.parse({
        targetDomain: "modeling",
        userMetaPrompt: "A watertight machined brass harbor lantern",
      }),
    );
    const modelingText = modelingContract.systemChecklist.join("\n");
    expect(modelingText).toContain("structureKind");
    expect(modelingText).toContain("dimensionsMm");
    expect(modelingText).toContain("watertight");
    expect(modelingText).toContain("three_quarter");
    expect(modelingText).not.toMatch(/shotScale|durationSec|cameraMove|code_only|visualDriver/);
    expect(modelingContract.targetSchemaHints.requiredShotFields).toEqual(
      expect.arrayContaining([
        "subjectTruth",
        "structureKind",
        "dimensionsMm",
        "materials",
        "views",
      ]),
    );

    const gameContract = buildMetaPromptExpansionContract(
      MetaPromptBriefSchema.parse({
        targetDomain: "game",
        userMetaPrompt: "A 2D top-down coastal beacon survival game",
      }),
    );
    const gameText = gameContract.systemChecklist.join("\n");
    expect(gameText).toContain("coreLoop");
    expect(gameText).toContain("playerControls");
    expect(gameText).toContain("winConditions");
    expect(gameText).toContain("verificationCriteria");
    expect(gameText).not.toMatch(/shotScale|durationSec|cameraMove|code_only|visualDriver/);
    expect(gameContract.targetSchemaHints.requiredShotFields).toEqual(
      expect.arrayContaining([
        "coreLoop",
        "playerControls",
        "gameFeel",
        "winConditions",
        "verificationCriteria",
      ]),
    );

    const videoContract = buildMetaPromptExpansionContract(
      MetaPromptBriefSchema.parse({
        targetDomain: "video",
        userMetaPrompt: "A dawn harbor journey in 6 shots",
        totalDurationSec: 20,
      }),
    );
    const videoText = videoContract.systemChecklist.join("\n");
    expect(videoText).toContain("cameraAngle");
    expect(videoText).toContain("cameraMove");
    expect(videoText).toContain("code_only");
    expect(videoContract.targetSchemaHints.requiredShotFields).toEqual(
      expect.arrayContaining(["sceneDetail", "colorDirection", "cameraDirection", "durationSec"]),
    );
  });
});

describe("P0 StylePack Preservation, Summarization & PromptBridge Hardening", () => {
  const richStylePack = UserStylePackSchema.parse({
    id: "craft-diorama",
    name: "Craft Diorama",
    origin: "custom_inline",
    license: "Private",
    subdomain: "hybrid",
    oneLiner: "Tactile layered diorama miniature with soft raking light",
    goodFor: ["miniature explainers", "craft showcases"],
    visualRules: {
      medium: "Layered cotton cardstock miniature",
      surfaceFinish: "matte deckle fiber roughness 0.9",
      paletteStrategy: "Warm parchment base with cobalt shadows and single vermilion tab accent",
      lightingStrategy: "Broad soft upper-left key rake with tight contact shadows",
      safeMargins: "8% perimeter clearance at full fold",
      negativeSpaceRatio: "25% quiet sky band for approved copy",
    },
    cameraRules: {
      defaultLens: "50-70mm miniature macro tilt-shift",
      angleRange: "25-40 deg elevated tripod",
      allowedMoves: ["static", "dolly", "orbit", "rack_focus"],
      noZoomCuts: true,
      heroMinFrameShare: "55% frame width",
      transitionGrammar: "Occlude cuts behind hinged leaf wipes",
    },
    pacingRules: {
      defaultFps: 24,
      stepOnFrames: 1,
      typicalDurationSec: [2, 5],
      maxStaticHoldSec: 1.5,
      minActiveMotionLayers: 2,
      beatRules: [
        "Start parent fold first before child tabs rise",
        "Settle final hinge shadow before moving camera",
      ],
    },
    audioProfile: {
      foleyFocus: ["cardstock crease", "slot latch click"],
      musicRole: "Sparse felt piano leaving gaps around mechanical folds",
    },
    transitions: [
      {
        id: "leaf-wipe",
        label: "Hinged leaf wipe",
        trigger: "Panel rotates across camera plane",
        steps: ["Collapse rear tabs", "Sweep leaf past lens", "Reveal next spread"],
      },
    ],
    bannedPatterns: ["glossy plastic shine", "floating unsupported panels"],
    promptDirectives: [
      "Extrude rigid planar sheets with visible cut core edges",
      "Keep every hinge anchored to the base board",
    ],
    verificationChecks: [
      "Inspect closed, mid-fold, and settled frames for clipping",
      "Verify contact shadow remains planted under every tab",
    ],
  });

  it("preserves surfaceFinish, paletteStrategy, lightingStrategy, cameraRules, pacingRules, audio, and checks in applyUserStylePack() and untruncated summarizeStylePackDirectives()", () => {
    const merged = applyUserStylePack(undefined, richStylePack);
    expect(ProjectBibleSchema.parse(merged)).toEqual(merged);

    expect(merged.worldMedium).toContain("Layered cotton cardstock miniature");
    expect(merged.worldMedium).toContain("matte deckle fiber roughness 0.9");
    expect(merged.accentRule).toContain("Warm parchment base");
    expect(merged.lightingAndLens).toContain("Broad soft upper-left key rake");
    expect(merged.lightingAndLens).toContain("50-70mm miniature macro");
    expect(merged.lightingAndLens).toContain("25-40 deg elevated tripod");
    expect(merged.lightingAndLens).toContain("static, dolly, orbit, rack_focus");
    expect(merged.soundPalette).toContain("Sparse felt piano");
    expect(merged.soundPalette).toContain("cardstock crease");
    expect(merged.notes).toContain("24fps");
    expect(merged.notes).toContain("maxHold=1.5s");
    expect(merged.notes).toContain("Start parent fold first");
    expect(merged.notes).toContain("8% perimeter clearance");
    expect(merged.notes).toContain("25% quiet sky band");
    expect(merged.notes).toContain("Inspect closed");
    expect(merged.notes!.length).toBeLessThanOrEqual(1200);
    expect(merged.forbiddenPatterns).toEqual([
      "glossy plastic shine",
      "floating unsupported panels",
    ]);

    // Full untruncated summary preserves everything without 400-char clipping
    const summary = summarizeStylePackDirectives(richStylePack);
    expect(summary.length).toBeGreaterThan(600);
    expect(summary).toContain("surfaceFinish: matte deckle fiber roughness 0.9");
    expect(summary).toContain("paletteStrategy: Warm parchment base");
    expect(summary).toContain("lightingStrategy: Broad soft upper-left key rake");
    expect(summary).toContain("defaultLens: 50-70mm miniature macro tilt-shift");
    expect(summary).toContain("allowedMoves: [static, dolly, orbit, rack_focus]");
    expect(summary).toContain("maxStaticHoldSec: 1.5s");
    expect(summary).toContain("Hinged leaf wipe (leaf-wipe)");
    expect(summary).toContain("Verify contact shadow remains planted under every tab");
  });

  it("handles 1,000-char notes, 10 promptDirectives, oversized fields without ZodError, and removes action auto-injection from cinematic_short", () => {
    const oversizedPack = StylePackSpecSchema.parse({
      ...richStylePack,
      promptDirectives: Array.from(
        { length: 10 },
        (_, i) => `Directive ${i + 1}: ${"D".repeat(120)}`,
      ),
      bannedPatterns: Array.from({ length: 24 }, (_, i) => `PackBan-${i}: ${"B".repeat(165)}`),
    });
    const oversizedStyleBible = {
      worldMedium: `Medium ${"M".repeat(250)}`,
      notes: `BaseNotes ${"N".repeat(1000)}`,
      forbiddenPatterns: Array.from({ length: 20 }, (_, i) => `StyleBan-${i}: ${"S".repeat(170)}`),
    } as unknown as StyleBible;

    const bible = styleBibleToProjectBible(oversizedStyleBible, {
      category: "cinematic_short",
      soundPalette: `Sound ${"A".repeat(360)}`,
      thematicLens: `Lens ${"T".repeat(300)}`,
      stylePack: oversizedPack,
    });

    expect(ProjectBibleSchema.parse(bible)).toEqual(bible);
    expect(bible.notes!.length).toBeLessThanOrEqual(1200);
    expect(bible.worldMedium!.length).toBeLessThanOrEqual(600);
    expect(bible.soundPalette!.length).toBeLessThanOrEqual(300);
    expect(bible.thematicLens!.length).toBeLessThanOrEqual(240);
    expect(bible.forbiddenPatterns!.length).toBeLessThanOrEqual(32);
    expect(bible.forbiddenPatterns!.every((entry) => entry.length <= 160)).toBe(true);

    // cinematic_short no longer auto-injects "action" grammar
    expect(inferGenreGrammar("cinematic_short")).toEqual(["narrative_drama"]);
    expect(bible.genreGrammar).toEqual(["narrative_drama"]);
  });

  it("applies stylePack in MCP compile_prompt_spec and forwards promptSpec references + project stylePackId in generate_reference", async () => {
    const dataRoot = makeTempDir("vc-p0-mcp-data-");
    const tmpCfgDir = makeTempDir("vc-p0-mcp-cfg-");
    const ws = new VideoWorkspace(dataRoot);
    const created = ws.createProject({
      id: "mcp-fwd",
      name: "MCP Forward Test",
      templateId: "tpl-motion-poster",
    });

    const sourcePng = path.join(dataRoot, "style-source.png");
    const projectPng = path.join(dataRoot, "project-identity.png");
    makeSolidPng(sourcePng, "0x224466");
    makeSolidPng(projectPng, "0x884422");

    const imported = importReference(ws, "mcp-fwd", {
      scope: "project",
      sourcePath: projectPng,
      role: "identity_truth",
      notes: "Locked lantern silhouette",
    });

    // Attach papercraft stylePackId to storyboard & enable it in registry config
    ws.updateStoryboard(
      "mcp-fwd",
      StoryboardSchema.parse({
        ...created.storyboard,
        stylePackId: "style-papercraft-3d",
      }),
      created.revision,
    );
    const pluginsFile = path.join(tmpCfgDir, "agentforge.plugins.json");
    const baseRegistry = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "agentforge.plugins.json"), "utf8"),
    );
    const mergedRegistry = PluginRegistryConfigSchema.parse({
      ...baseRegistry,
      promptPacks: [
        {
          id: "style-papercraft-3d",
          name: "Papercraft 3D Pop-Up",
          enabled: true,
          source: "builtin_prompt_pack",
          category: "style_pack",
          rootPath: "examples/style-packs/style-packs/papercraft-3d.json",
        },
      ],
    });
    fs.writeFileSync(pluginsFile, JSON.stringify(mergedRegistry, null, 2));

    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
      legacyPluginsConfigPath: pluginsFile,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p0-prompt-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. prompt_manage(compile_spec) accepts stylePack and merges rules into positive & negative prompts
      const compiledRes = await client.callTool({
        name: "prompt_manage",
        arguments: {
          action: "compile_spec",
          spec: {
            domain: "image",
            subjectTruth: "A folded cardstock lighthouse on a studio turntable",
          },
          stylePack: richStylePack,
        },
      });
      expect(compiledRes.isError).not.toBe(true);
      const compiledJson = JSON.parse((compiledRes.content as Array<{ text: string }>)[0]!.text);
      expect(compiledJson.positivePrompt).toContain("matte deckle fiber roughness 0.9");
      expect(compiledJson.positivePrompt).toContain("Warm parchment base");
      expect(compiledJson.positivePrompt).toContain("50-70mm miniature macro");
      expect(compiledJson.negativePrompt).toContain("glossy plastic shine");

      // 2. reference_manage(generate) with promptSpec forwards compiled.referenceBindings + auto-loads storyboard.stylePackId
      const genRes = await client.callTool({
        name: "reference_manage",
        arguments: {
          action: "generate",
          projectId: "mcp-fwd",
          scope: "project",
          promptSpec: {
            domain: "image",
            subjectTruth: "Pop-up cardstock harbor pier with folded paper waves",
            references: [
              {
                role: "style_reference",
                sourcePath: sourcePng,
                label: "Direct Source Style",
                notes: "Match cool slate cardstock grain",
              },
              {
                role: "identity_truth",
                refId: imported.id,
                label: "Project Identity Ref",
                notes: "Keep exact hexagonal silhouette",
              },
            ],
          },
        },
      });
      expect(genRes.isError).not.toBe(true);
      const genJson = JSON.parse((genRes.content as Array<{ text: string }>)[0]!.text);
      expect(genJson.status).toBe("delegate_to_brain");
      expect(genJson.appliedReferences).toHaveLength(2);
      expect(genJson.appliedReferences.map((r: { role: string }) => r.role)).toEqual([
        "style_reference",
        "identity_truth",
      ]);
      expect(genJson.request.referenceImages).toHaveLength(2);
      expect(genJson.request.referenceImages[0]?.notes).toBe("Match cool slate cardstock grain");
      expect(genJson.request.referenceImages[1]?.referenceId).toBe(imported.id);
      expect(genJson.request.referenceImages[1]?.notes).toBe("Keep exact hexagonal silhouette");
      // Auto-loaded storyboard.stylePackId ("style-papercraft-3d") rules are compiled into prompt & negativePrompt
      expect(genJson.request.prompt).toContain("cardstock solids");
      expect(genJson.request.negativePrompt).toContain("Glossy plastic faces");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
