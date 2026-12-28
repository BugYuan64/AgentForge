import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { dispatchBlenderSceneWorkers } from "../../domains/modeling/src/blenderWorker.js";
import { dispatchHtmlShowcaseWorkerBatch } from "../../domains/modeling/src/htmlShowcaseWorker.js";
import {
  createModelingHandlers,
  createModelingMcpServer,
} from "../../domains/modeling/src/mcp/server.js";
import {
  buildModelingCatalogInventory,
  findModelingPreset,
  resolveActiveBlenderRigsDirOrNull,
} from "../../domains/modeling/src/modelingPresets.js";
import { inspectMaterialGlbCompatibility } from "../../domains/modeling/src/modelMaterial.js";
import {
  blenderModelingCommand,
  probeModelingTool,
} from "../../domains/modeling/src/providerRegistry.js";
import {
  evaluateModelingApprovalPolicy,
  modelingDirectorProfile,
} from "../../domains/modeling/src/roleProfiles.js";
import { inspectGlbFile } from "../../domains/modeling/src/shared/glbInspect.js";
import {
  buildHtmlShowcase,
  verifyHtmlShowcaseWebgl,
} from "../../domains/modeling/src/shared/htmlShowcase.js";
import { evaluateModelingAdvisories } from "../../domains/modeling/src/shared/modelingAdvisories.js";
import {
  generateParityStarterShowcaseTs,
  loadModelingParityManifest,
} from "../../domains/modeling/src/shared/modelingParity.js";
import {
  initModelingProject,
  renderSceneViaDriver,
  submitModelingReview,
} from "../../domains/modeling/src/shared/modelingService.js";
import { analyzeModelingFrame } from "../../domains/modeling/src/shared/previewInspect.js";
import {
  formatBlenderExecutionGuidance,
  loadCompiledModelingSpec,
} from "../../domains/modeling/src/shared/promptBridge.js";
import { runModelingQc } from "../../domains/modeling/src/shared/qc.js";
import { findBrowserExecutable } from "../../platform/config/envCheck.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import type { PlatformVisualReviewReport } from "../../platform/contracts/expertSlots.js";
import { defaultDirectorRolePort } from "../../platform/roles/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function connectInMemory(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "wave5-test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function makeMinimalPng(filePath: string): string {
  // Valid 1x1 sRGB PNG
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64",
  );
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, pngBytes);
  return filePath;
}

function buildRichSceneRefinement(): Record<string, unknown> {
  return {
    schemaVersion: "1.0.0",
    domain: "modeling",
    summary:
      "Rainy coastal highway supercar with warm-cool practical contrast, 3-plane coastal staging, and clean gallery WebGL2 showcase.",
    purposeMode: "3d_scene_env",
    targetDelivery: "interactive_html_showcase",
    assetRoute: "procedural_bpy",
    userIntentAnchor:
      "Low-slung supercar at a rainy coastal turnout with warm amber highway lamps, layered basalt cliffs, windswept coastal pines, puddle mirror reflection, and clean gallery WebGL2 viewer.",
    dimensionsMm: { length: 4560, width: 2020, height: 1170 },
    units: "m",
    upAxis: "Z",
    views: ["3/4", "front", "side", "rear", "top"],
    colorScript: {
      intent:
        "Break cool stormy slate sky with 2400K amber coastal streetlamps, warm headland beacon, and crimson taillight reflection.",
      tonalRelationship: "warm_cool_contrast",
      palette: [
        {
          id: "dom_wet_asphalt",
          role: "dominant",
          color: "#1B2026",
          temperature: "cool",
          targetShare: 0.55,
          targets: ["Env_AsphaltTurnout", "Env_CoastalCliffs"],
          intent: "Dark wet slate dielectric base anchoring bright specular reflections",
        },
        {
          id: "sec_hero_paint",
          role: "secondary",
          color: "#223447",
          temperature: "cool",
          targetShare: 0.3,
          targets: ["Hero_SupercarBody"],
          intent:
            "Deep midnight slate metallic clearcoat catching bright sky breaks and warm lamps",
        },
        {
          id: "acc_amber_lamp",
          role: "accent",
          color: "#FFAE42",
          temperature: "warm",
          targetShare: 0.15,
          targets: ["Env_StreetLampHeads", "Env_ChevronReflectors", "Brake_Calipers"],
          intent: "Motivated warm sodium/amber coastal road practicals reflected in puddle & paint",
        },
      ],
      practicals: [
        {
          id: "lamp_coastal_01",
          source: "Coastal highway amber sodium streetlamp",
          placement: "Midground road verge X=+4.2m, Y=+6.5m, Z=5.4m",
          role: "warm_rim_and_puddle_accent",
          color: "#FFB347",
          temperatureK: 2400,
          intensityIntent: "Soft warm pool illuminating wet guardrail and reflecting across puddle",
          affectedIds: ["HeroPuddleMirror", "Hero_SupercarBody", "Env_Guardrail"],
          expectedCue: "Warm amber streak in wet asphalt and upper fender clearcoat",
        },
      ],
    },
    spatialLayers: {
      foreground: {
        intent:
          "Tactile wet asphalt turnout, mirror puddle, drainage grate, and scattered wet leaves",
        elements: [
          {
            id: "fg_puddle",
            description: "Organic feathered mirror puddle at Z=0.002m reflecting hero supercar",
            placement: "Left-front of car X in [-4.6, -0.7], Y in [-2.4, 4.2]",
            moduleId: "mod_midground",
          },
        ],
        evidenceViews: ["wide_establishing", "puddle_low"],
      },
      midground: {
        intent:
          "Hero supercar framed by weathered W-beam guardrail, amber streetlamps, and coastal pines",
        elements: [
          {
            id: "mg_guardrail_lamps",
            description:
              "Galvanized W-beam coastal guardrail with amber reflectors and 2 streetlamps",
            placement: "Along seaward curb edge X=+3.5m",
            moduleId: "mod_midground",
          },
        ],
        evidenceViews: ["wide_establishing", "rear_34"],
      },
      background: {
        intent: "Multi-tier fractured basalt headlands and coastal sea stacks",
        elements: [
          {
            id: "bg_headlands",
            description: "Layered basalt sea cliffs with coastal conifer treeline silhouette",
            placement: "Distance 45m to 280m offshore",
            moduleId: "mod_horizon",
          },
        ],
        evidenceViews: ["wide_establishing"],
      },
      horizonTransition: {
        intent: "3-tier multi-harmonic ridgelines stepping down contrast into coastal rain mist",
        silhouette: "Irregular 6-harmonic fractured coastal ridges (never smooth Gaussian domes)",
        terrainOrSkyTransition:
          "Progressive atmospheric blue-slate shift into FogExp2 and real HDRI sky",
        aerialPerspective: "3 tiers at 45m, 110m, 240m with increasing mist wash",
        reflectionContribution:
          "Dark grounded horizon band giving automotive paint authentic Horizon Line",
        evidenceViews: ["wide_establishing"],
      },
    },
    sceneBudget: [
      {
        profile: "beauty",
        totalTriangles: 320000,
        heroTriangles: 140000,
        environmentTriangles: 160000,
        reserveTriangles: 20000,
        countBasis: "evaluated",
        rationale:
          "Invest meaningful geometry into midground props, foliage cards, and basalt ridges",
      },
      {
        profile: "realtime",
        totalTriangles: 180000,
        heroTriangles: 95000,
        environmentTriangles: 75000,
        reserveTriangles: 10000,
        countBasis: "exported",
        rationale: "Smooth 60fps WebGL2 with rich 3-plane coastal staging",
      },
    ],
    catalogBindings: [
      {
        id: "bind_hdri_sunset",
        kind: "hdri",
        source: "catalog",
        assetId: "venice-sunset",
        usage: "Photographic coastal HDRI blended with rain sky grade",
        application: { rotationDeg: -29, exposureEv: 0.1, strength: 1.05 },
      },
      {
        id: "bind_pbr_carbon",
        kind: "pbr_set",
        source: "catalog",
        assetId: "carbon-fiber",
        usage: "Hero splitter, side skirts, and diffuser carbon weave",
        application: { uvScaleMeters: 0.35 },
      },
      {
        id: "bind_pbr_concrete",
        kind: "pbr_set",
        source: "catalog",
        assetId: "patterned-concrete",
        usage: "Coastal turnout retaining curb and sea wall",
        application: { uvScaleMeters: 1.8 },
      },
    ],
    materials: [
      {
        id: "mat_hero_paint",
        name: "Midnight Slate Metallic Clearcoat",
        targetMeshes: ["Hero_SupercarBody"],
        baseColor: "#223447",
        metallic: 0.82,
        roughness: 0.16,
        clearcoat: 1.0,
        clearcoatRoughness: 0.025,
        finishIntent: "Class-A smooth base reflections with fine coat-only rain droplets",
      },
      {
        id: "mat_carbon_aero",
        name: "Catalog Carbon Fiber Weave",
        targetMeshes: ["Aero_Splitter", "Aero_Diffuser"],
        uvScaleMeters: 0.35,
        channelBindings: [{ channel: "baseColor", bindingId: "bind_pbr_carbon" }],
        finishIntent: "Gloss clearcoat over real scanned 2x2 twill carbon weave",
      },
    ],
    assemblyContract: {
      forwardAxis: "+Y",
      upAxis: "Z",
      groundDatumZ: 0,
      worldOwnerModuleId: "mod_lookdev",
      cameraOwnerModuleId: "mod_lookdev",
      integrationModuleId: "mod_lookdev",
      modules: [
        {
          moduleId: "mod_hero",
          role: "Hero supercar bodywork, cockpit, optics, and watertight wheel assemblies",
          specialty: "hero",
          polycountBudget: 95000,
          ownedParts: ["Hero_SupercarBody", "Wheel_Assemblies"],
          forbiddenParts: ["Env_Guardrail", "BG_Headlands"],
          layerIds: ["midground"],
          bindingIds: ["bind_pbr_carbon"],
        },
        {
          moduleId: "mod_midground",
          role: "Wet turnout asphalt, mirror puddle, W-beam guardrail, amber streetlamps",
          specialty: "environment",
          polycountBudget: 45000,
          ownedParts: ["Env_AsphaltTurnout", "HeroPuddleMirror", "Env_Guardrail"],
          forbiddenParts: ["Hero_SupercarBody"],
          layerIds: ["foreground", "midground"],
          bindingIds: ["bind_pbr_concrete"],
        },
        {
          moduleId: "mod_horizon",
          role: "3-tier multi-harmonic coastal headlands, ocean plane, and alpha-cutout pines",
          specialty: "environment",
          polycountBudget: 30000,
          ownedParts: ["BG_Headlands", "BG_CoastalPines"],
          forbiddenParts: ["Hero_SupercarBody"],
          layerIds: ["background", "horizonTransition"],
        },
        {
          moduleId: "mod_lookdev",
          role: "World HDRI, amber practical lights, cameras, UV bake, and GLB/parity export",
          specialty: "integration",
          dependsOn: ["mod_hero", "mod_midground", "mod_horizon"],
          bindingIds: ["bind_hdri_sunset"],
        },
      ],
    },
    animationPlan: {
      durationSec: 10,
      fps: 30,
      frameStart: 1,
      frameEnd: 300,
      cameraMotion:
        "Smooth 3-segment cinematic arc: 0-3s low puddle dolly tracking warm amber lamp & headlight reflection -> 3-6.5s rising fender/hood/canopy sweep showing Class-A sky breaks & micro droplets -> 6.5-10s rear 3/4 orbit showcasing diffuser, red taillight glow, coastal guardrail, and 3-tier misty basalt headlands.",
      subjectActions: [
        "Hero supercar grounded cleanly at Z=0.000m across all 300 frames",
        "Slanted 3D falling rain streaks and concentric puddle ripples animate continuously",
        "Warm 2400K coastal highway streetlamps cast steady amber reflections across wet asphalt",
      ],
      windOrPhysics:
        "12 deg coastal wind slant, 9.5 m/s rain fall speed, deterministic seed 20261227",
      beats: [
        {
          id: "beat_01_puddle",
          startFrame: 1,
          endFrame: 90,
          camera: "Low dolly hugging mirror puddle on front-left flank",
          environmentActions: ["Concentric raindrop ripples expand across puddle"],
        },
        {
          id: "beat_02_hood_sky",
          startFrame: 91,
          endFrame: 195,
          camera: "Rising sweep over hood creases and teardrop windshield",
        },
        {
          id: "beat_03_rear_coast",
          startFrame: 196,
          endFrame: 300,
          camera:
            "Rear 3/4 orbit framing taillight glow, guardrail, amber streetlamp, and layered headlands",
        },
      ],
    },
    htmlShowcaseSpec: {
      hudMode: "clean_gallery",
      cameraPresetIds: ["HeroCam", "PuddleLow", "CoastalWide"],
      interactions: ["OrbitControls above ground", "10s cinematic camera loop", "Info popover (?)"],
      parityChecks: [
        "Cycles vs WebGL2 multi-preset sheet",
        "Zero telemetry banner in clean_gallery",
      ],
    },
    bakePolicy: {
      required: true,
      resolution: 2048,
      maps: ["baseColor", "normal", "roughness", "metallic", "ao", "emissive"],
    },
    antiDriftNegatives: [
      "No smooth untextured Gaussian hill mounds on the horizon",
      "No monochrome cold-gray-only lighting without motivated warm coastal practicals",
      "No developer telemetry banner plastered over the default clean_gallery HTML viewport",
    ],
  };
}

const hasBlender = probeModelingTool("blender-3d", blenderModelingCommand()).available;
const hasChromium = Boolean(findBrowserExecutable());

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Modeling Wave 5: Lossless Director Pipeline, Presets, Anti-Inflation Review & PineCourt-Grade Parity", () => {
  it("preserves rich Director refined-spec losslessly through compile -> worker guidance -> MCP token budget (<3500)", async () => {
    const tmp = makeTmpDir("af-w5-lossless-");
    const projectDir = path.join(tmp, "coastal-proj");
    const dataRoot = path.join(tmp, "data");
    initModelingProject(projectDir, "coastal-proj");

    const richRefinement = buildRichSceneRefinement();
    let capturedContextFiles: Record<string, unknown> | undefined;
    const origDispatch = defaultDirectorRolePort.dispatch.bind(defaultDirectorRolePort);
    const spyDispatch = async (opts: Parameters<typeof origDispatch>[0]) => {
      capturedContextFiles = opts.contextFiles as Record<string, unknown> | undefined;
      return {
        mode: "executed" as const,
        role: "director" as const,
        roleInstance: "modeling_lead",
        directorMode: opts.mode,
        domain: opts.domain,
        projectId: opts.projectId,
        selectedExecutorId: "codex-cli",
        executorKind: "codex_cli" as const,
        slotEnabled: true,
        availableExecutorIds: ["codex-cli"],
        maxConcurrency: 1 as const,
        zeroMcp: true as const,
        isolatedWorkDir: path.join(tmp, "director-run-01"),
        stagedSkillPaths: [],
        mcpConfigPath: path.join(tmp, "mcp.json"),
        outputTargetPath: path.join(tmp, "director-run-01", "output", "refined-spec.json"),
        summary: String(richRefinement.summary),
        refinedSpec: { summary: String(richRefinement.summary) },
        rawRefinedPayload: richRefinement,
      };
    };
    defaultDirectorRolePort.dispatch = spyDispatch as typeof defaultDirectorRolePort.dispatch;

    const ctx = createModelingHandlers({ repoRoot, dataRoot });
    try {
      // 1. Dispatch Director (refine) -> stages catalog-inventory.json & persists immutable refined-spec.json
      const dirRes = await ctx.handlers.modeling_ideation!({
        action: "dispatch_director",
        directorMode: "refine",
        projectId: "coastal-proj",
        projectDir,
        brief: "Rainy coastal sports car scene",
      });
      const dirData = dirRes.data as Record<string, unknown>;
      expect(capturedContextFiles).toBeDefined();
      expect(capturedContextFiles?.["catalog-inventory.json"]).toBeDefined();
      expect(typeof dirData.refinedSpecPath).toBe("string");
      expect(typeof dirData.refinedSpecRevisionPath).toBe("string");
      expect(typeof dirData.refinedSpecHash).toBe("string");
      expect(fs.existsSync(String(dirData.refinedSpecPath))).toBe(true);
      expect(fs.existsSync(String(dirData.refinedSpecRevisionPath))).toBe(true);

      // 2. Reject ambiguous simultaneous refinedSpecPath + spec
      await expect(
        ctx.handlers.modeling_prompt!({
          action: "compile",
          projectId: "coastal-proj",
          projectDir,
          refinedSpecPath: String(dirData.refinedSpecPath),
          spec: { domain: "modeling", subjectTruth: "ambiguous" },
        }),
      ).rejects.toThrow(/either.*refinedSpecPath.*spec/i);

      // 3. Compile losslessly from refinedSpecPath
      const compRes = await ctx.handlers.modeling_prompt!({
        action: "compile",
        projectId: "coastal-proj",
        projectDir,
        refinedSpecPath: String(dirData.refinedSpecPath),
      });
      const compData = compRes.data as Record<string, unknown>;
      expect(typeof compData.persistedSpecPath).toBe("string");
      expect(typeof compData.compiledSpecRevisionPath).toBe("string");
      expect(typeof compData.compiledSpecHash).toBe("string");
      expect(compData.refinedSpecHash).toBe(dirData.refinedSpecHash);

      // 4. Verify zero 480-char ellipsis truncation and full structured reload
      const loaded = loadCompiledModelingSpec(String(compData.persistedSpecPath), { strict: true });
      expect(loaded?.spec?.colorScript?.tonalRelationship).toBe("warm_cool_contrast");
      expect(loaded?.spec?.colorScript?.practicals?.[0]?.id).toBe("lamp_coastal_01");
      expect(loaded?.spec?.spatialLayers?.horizonTransition.silhouette).toContain("6-harmonic");
      expect(loaded?.spec?.sceneBudget?.length).toBe(2);
      expect(loaded?.spec?.catalogBindings?.length).toBe(3);
      expect(loaded?.spec?.materialSpecs?.length).toBe(2);
      expect(loaded?.spec?.htmlShowcaseSpec?.hudMode).toBe("clean_gallery");
      expect(loaded?.spec?.animationPlan?.beats?.length).toBe(3);
      expect(loaded?.executionTokens?.forBlender.animationPlan).not.toContain("…");
      expect(loaded?.executionTokens?.forBlender.paletteTokens?.length).toBeGreaterThan(0);
      expect(loaded?.executionTokens?.forBlender.guidanceSections?.length).toBeGreaterThanOrEqual(
        4,
      );
      expect(
        loaded?.executionTokens?.forVisualReviewerChecks?.some(
          (c) => c.id === "spatial_layers_horizon",
        ),
      ).toBe(true);

      // 5. Module-scoped Blender guidance includes assigned module scope verbatim
      const modGuidance = formatBlenderExecutionGuidance(loaded, { moduleId: "mod_horizon" });
      expect(modGuidance).toContain("## Assigned Module Scope");
      expect(modGuidance).toContain("BG_Headlands");
      expect(modGuidance).toContain("lamp_coastal_01");
      expect(modGuidance).toContain("6-harmonic");

      // 6. Strict Modeling MCP 11-tool & <3500 token budget invariant
      const { server } = createModelingMcpServer({ repoRoot, dataRoot });
      const client = await connectInMemory(server);
      const { tools } = await client.listTools();
      expect(tools.length).toBe(11);
      const estTokens = JSON.stringify(tools).length / 4;
      expect(estTokens).toBeLessThan(3500);
      await client.close();
      await server.close();
    } finally {
      defaultDirectorRolePort.dispatch = origDispatch;
      ctx.close();
    }
  });

  it("enforces Director refine validation (without false positives on CAD/props), preset readiness, resource indexing, and batch staging", async () => {
    const tmp = makeTmpDir("af-w5-director-presets-");
    const projectDir = path.join(tmp, "proj");
    const dataRoot = path.join(tmp, "data");
    initModelingProject(projectDir, "proj");

    // 1. Director validateOutput blocks incomplete 3d_scene_env and cyclic assemblyContract
    const badScene = await modelingDirectorProfile.validateOutput!({
      mode: "refine",
      domain: "modeling",
      rawObj: {
        summary: "Incomplete scene",
        purposeMode: "3d_scene_env",
        subjectTruth: "Barren scene",
        assemblyContract: {
          modules: [
            { moduleId: "a", role: "A", dependsOn: ["b"], ownedParts: ["PartX"] },
            { moduleId: "b", role: "B", dependsOn: ["a"], ownedParts: ["PartX"] },
          ],
        },
      },
      parsedArtifact: { summary: "Incomplete scene" },
      workerDir: tmp,
      outputDir: tmp,
    });
    expect(badScene.ok).toBe(false);
    expect(badScene.blockingIssues.some((i) => i.includes("colorScript"))).toBe(true);
    expect(badScene.blockingIssues.some((i) => i.includes("spatialLayers"))).toBe(true);
    expect(badScene.blockingIssues.some((i) => i.includes("cycle"))).toBe(true);
    expect(badScene.blockingIssues.some((i) => i.includes("duplicates"))).toBe(true);
    expect(badScene.blockingIssues.some((i) => i.includes("worldOwnerModuleId"))).toBe(true);

    // Rich valid 3d_scene_env passes cleanly
    const rich = buildRichSceneRefinement();
    const goodScene = await modelingDirectorProfile.validateOutput!({
      mode: "refine",
      domain: "modeling",
      rawObj: rich,
      parsedArtifact: { summary: String(rich.summary) },
      workerDir: tmp,
      outputDir: tmp,
    });
    expect(goodScene.ok).toBe(true);

    // Anti-false-positive: CAD & isolated hero_prop_asset pass without colorScript/spatialLayers
    const cadPass = await modelingDirectorProfile.validateOutput!({
      mode: "refine",
      domain: "modeling",
      rawObj: {
        summary: "CNC aluminum bracket",
        purposeMode: "cad_precision",
        subjectTruth: "CNC machined flange 120x80x14mm",
      },
      parsedArtifact: { summary: "CNC aluminum bracket" },
      workerDir: tmp,
      outputDir: tmp,
    });
    expect(cadPass.ok).toBe(true);

    // 2. Preset inventory readiness, rig disablement, GLB compatibility & v5 registry index
    const inventory = buildModelingCatalogInventory(repoRoot, { maxPerCategory: 40 });
    expect(inventory.summary.photographicHdriCount).toBeGreaterThanOrEqual(8);
    expect(inventory.summary.scannedMaterialCount).toBeGreaterThanOrEqual(25);
    expect(inventory.hdri.some((h) => h.id === "venice-sunset" && h.ready)).toBe(true);
    expect(inventory.materials.some((m) => m.id === "travertine" && m.ready)).toBe(true);

    const disabledRigs = resolveActiveBlenderRigsDirOrNull(repoRoot, [
      {
        id: "builtin-modeling-presets",
        name: "Built-in Modeling Presets",
        source: "builtin_presets",
        enabled: false,
        rootPath: "domains/modeling/presets",
        categories: ["blender-rigs"],
        priority: 100,
        notes: "",
      },
    ]);
    expect(disabledRigs).toBeUndefined();

    const travertine = findModelingPreset(repoRoot, "materials", "travertine");
    expect(inspectMaterialGlbCompatibility(repoRoot, travertine).compatible).toBe(true);
    const separateOnly = {
      ...travertine,
      id: "separate-test-mat",
      maps: {
        baseColor: travertine.maps?.baseColor,
        normal: travertine.maps?.normal,
        roughness: travertine.maps?.roughness,
      },
    };
    const sepCompat = inspectMaterialGlbCompatibility(repoRoot, separateOnly);
    expect(sepCompat.compatible).toBe(false);
    expect(sepCompat.missingForGlbEmbed).toContain("orm");
    expect(sepCompat.separateChannelsPresent).toContain("roughness");

    const registryJson = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, "resources", "registry", "agentforge.resources.json"),
        "utf8",
      ),
    ) as { skills?: { entries?: Array<{ id?: string; enabled?: boolean }> } };
    expect(
      registryJson.skills?.entries?.some(
        (e) => e.id === "3d-webgl-html-showcase" && e.enabled === true,
      ),
    ).toBe(true);

    // 3. Batch worker stages asset-manifest.json, binds moduleId, inherits attachments, rejects dup moduleId
    const ctx = createModelingHandlers({ repoRoot, dataRoot });
    try {
      const refPath = makeMinimalPng(path.join(projectDir, "ref-anchor.png"));
      const refinedPath = path.join(projectDir, "prompts", "refined-spec.json");
      fs.writeFileSync(refinedPath, JSON.stringify(rich, null, 2), "utf8");
      const compiled = (
        await ctx.handlers.modeling_prompt!({
          action: "compile",
          projectId: "proj",
          projectDir,
          refinedSpecPath: refinedPath,
        })
      ).data as { persistedSpecPath: string };

      await expect(
        ctx.handlers.render_studio_still!({
          action: "author_batch",
          projectId: "proj",
          projectDir,
          compiledSpecPath: compiled.persistedSpecPath,
          dryRun: true,
          tasks: [
            { sceneId: "s1", moduleId: "mod_hero", brief: "a" },
            { sceneId: "s2", moduleId: "mod_hero", brief: "b" },
          ],
        }),
      ).rejects.toThrow(/duplicate moduleId/i);

      const batchDry = await dispatchBlenderSceneWorkers({
        repoRoot,
        dataRoot,
        compiledSpecPath: compiled.persistedSpecPath,
        attachments: [refPath],
        dryRun: true,
        tasks: [
          {
            sceneId: "horizon_task",
            moduleId: "mod_horizon",
            brief: "Build layered coastal headlands",
          },
        ],
      });
      const workerDir = batchDry.results[0]!.isolatedWorkDir;
      expect(fs.existsSync(path.join(workerDir, "context", "asset-manifest.json"))).toBe(true);
      expect(fs.existsSync(path.join(workerDir, "context", "compiled-spec.json"))).toBe(true);
      expect(fs.existsSync(path.join(workerDir, "context", "refined-spec.json"))).toBe(true);
      expect(fs.existsSync(path.join(workerDir, "context", "workspace-index.json"))).toBe(true);
      const briefText = fs.readFileSync(path.join(workerDir, "TASK_BRIEF.md"), "utf8");
      expect(briefText).toContain("## Assigned Module Scope");
      expect(briefText).toContain("BG_Headlands");
      expect(
        fs.readdirSync(path.join(workerDir, "attachments")).some((f) => f.includes("ref-anchor")),
      ).toBe(true);

      // HTML showcase worker stages showcase-assets.json with hdriPath & hudMode
      const hdriPath = path.join(
        repoRoot,
        "domains",
        "modeling",
        "presets",
        "hdri",
        "venice-sunset.hdr",
      );
      const htmlDry = await dispatchHtmlShowcaseWorkerBatch({
        repoRoot,
        dataRoot,
        dryRun: true,
        stageOnDryRun: true,
        requireWorkersEnabled: false,
        tasks: [
          {
            id: "showcase_clean",
            objective: "Build clean gallery viewer",
            hdriPath,
            compiledSpecPath: compiled.persistedSpecPath,
          },
        ],
      });
      const htmlWorkerDir = htmlDry.results[0]!.workerDir;
      const assetsJson = JSON.parse(
        fs.readFileSync(path.join(htmlWorkerDir, "context", "showcase-assets.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(assetsJson.hdriAvailable).toBe(true);
      expect(assetsJson.hudMode).toBe("clean_gallery");
    } finally {
      ctx.close();
    }
  });

  it("blocks Rainy-Supercar-style Round 1->2 dropped PARTIAL defects, caps prompt-only referenceFidelity at 7, and gates environmentStaging & clean_gallery HUD without false positives", () => {
    const tmp = makeTmpDir("af-w5-review-");
    const projectDir = path.join(tmp, "proj");
    initModelingProject(projectDir, "supercar-regression");
    const renderImg = makeMinimalPng(path.join(projectDir, "renders", "wide.png"));
    const refImg = makeMinimalPng(path.join(projectDir, "renders", "ref-01.png"));

    // Stage compiled 3d_scene_env spec with clean_gallery HUD
    const compiledPath = path.join(projectDir, "prompts", "compiled-spec.json");
    fs.writeFileSync(
      compiledPath,
      JSON.stringify(
        {
          compiledAt: new Date().toISOString(),
          domain: "modeling",
          projectId: "supercar-regression",
          spec: {
            domain: "modeling",
            purposeMode: "3d_scene_env",
            targetDelivery: "interactive_html_showcase",
            subjectTruth: "Rainy coastal sports car scene",
            htmlShowcaseSpec: { hudMode: "clean_gallery" },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // Round 1: flags wheel well (blocking) + bald hills as PARTIAL in styleFidelityFindings
    const r1 = submitModelingReview({
      projectDir,
      projectId: "supercar-regression",
      verdict: "revise",
      summary: "Round 1 defects found",
      modelingScorecard: {
        geometryCraft: 4,
        referenceFidelity: 6,
        opticalSharpness: 7,
        materialLighting: 5,
        groundingCleanEdges: 5,
        deliveryParity: 4,
      },
      evidenceImagePaths: [renderImg],
      issues: [
        {
          targetId: "wheel_well",
          severity: "blocking",
          category: "geometry_topology",
          message: "Hollow wheel well exposes opposite tire.",
          suggestedFix: "Seal inner fender liner.",
        },
      ],
      styleFidelityFindings: [
        "PARTIAL (Coastal sky & environment): coastal background hills read as smooth untextured mounds",
      ],
    });
    expect(r1.verdict).toBe("revise");

    // Round 2: tries to approve with 8-9/10, NO reference images, and OMITS findingResolutions for the PARTIAL hills finding!
    const r2 = submitModelingReview({
      projectDir,
      projectId: "supercar-regression",
      verdict: "approve",
      summary: "Wheel fixed, approving",
      modelingScorecard: {
        geometryCraft: 8,
        referenceFidelity: 9,
        opticalSharpness: 9,
        materialLighting: 8,
        groundingCleanEdges: 9,
        deliveryParity: 8,
      },
      evidenceImagePaths: [renderImg],
    });
    expect(r2.verdict).toBe("revise");
    expect(r2.report.modelingScorecard?.referenceFidelity).toBe(7);
    expect(r2.report.domainAssessment?.referenceBasis).toBe("prompt_only");
    expect(r2.report.domainAssessment?.referenceFidelityCappedFrom).toBe(9);
    expect(
      r2.report.issues.some((i) => i.message.includes("Unresolved prior-round open findings")),
    ).toBe(true);

    // Inspect carried open finding IDs from Round 2 history and explicitly resolve ALL in Round 3 with REF_01
    const latestHistory = JSON.parse(
      fs.readFileSync(path.join(projectDir, "qc", "reviews", "latest.json"), "utf8"),
    ) as { openFindings?: Array<{ findingId: string }> };
    const r2OpenIds = (latestHistory.openFindings ?? []).map((f) => f.findingId);
    expect(r2OpenIds.length).toBeGreaterThanOrEqual(2);

    // Also test that failed environmentStaging caps geometryCraft & materialLighting at 5 even with 9s!
    const envFail = evaluateModelingApprovalPolicy(
      {
        reviewId: "rev_env_fail",
        domain: "modeling",
        projectId: "supercar-regression",
        round: 3,
        reviewerExecutor: "agy-cli",
        multimodalVerified: true,
        verdict: "approve",
        modelingScorecard: {
          geometryCraft: 9,
          referenceFidelity: 8,
          opticalSharpness: 9,
          materialLighting: 8,
          groundingCleanEdges: 9,
          deliveryParity: 8,
        },
        summary: "Hero sharp but horizon failed",
        styleFidelityFindings: [],
        issues: [],
        affectedTargetIds: [],
        evidenceImagePaths: [renderImg],
        domainAssessment: {
          environmentStaging: { passed: false, reason: "smooth proxy hills on horizon" },
        },
        createdAt: new Date().toISOString(),
      } as PlatformVisualReviewReport,
      {
        purposeMode: "3d_scene_env",
        hudMode: "clean_gallery",
        hasVerifiedReferenceImages: true,
      },
    );
    expect(envFail.verdict).toBe("revise");
    expect(envFail.modelingScorecard?.geometryCraft).toBe(5);
    expect(envFail.modelingScorecard?.materialLighting).toBe(5);

    // Clean gallery HUD violation blocks approve when clean_gallery, passes when debug_telemetry
    const hudBlocked = evaluateModelingApprovalPolicy(
      {
        ...envFail,
        verdict: "approve",
        modelingScorecard: {
          geometryCraft: 8,
          referenceFidelity: 8,
          opticalSharpness: 8,
          materialLighting: 8,
          groundingCleanEdges: 8,
          deliveryParity: 8,
        },
        issues: [],
        domainAssessment: { environmentStaging: { passed: true } },
      },
      {
        purposeMode: "3d_scene_env",
        hudMode: "clean_gallery",
        hudCleanGalleryPassed: false,
        hasVerifiedReferenceImages: true,
      },
    );
    expect(hudBlocked.verdict).toBe("revise");
    expect(hudBlocked.issues.some((i) => i.category === "readability_hud")).toBe(true);

    const debugHudControl = evaluateModelingApprovalPolicy(
      {
        ...envFail,
        verdict: "approve",
        modelingScorecard: {
          geometryCraft: 8,
          referenceFidelity: 8,
          opticalSharpness: 8,
          materialLighting: 8,
          groundingCleanEdges: 8,
          deliveryParity: 8,
        },
        issues: [],
        domainAssessment: {},
      },
      {
        purposeMode: "cad_precision",
        hudMode: "debug_telemetry",
        hudCleanGalleryPassed: false,
        hasVerifiedReferenceImages: true,
      },
    );
    expect(debugHudControl.verdict).toBe("approve");

    // Round 3: Resolve all open findings with evidenceRef + verified REF_01 -> approves with referenceFidelity=9!
    const r3 = submitModelingReview({
      projectDir,
      projectId: "supercar-regression",
      verdict: "approve",
      summary: "All Round 1/2 defects resolved with layered basalt cliffs and warm coastal lamps",
      modelingScorecard: {
        geometryCraft: 8,
        referenceFidelity: 9,
        opticalSharpness: 9,
        materialLighting: 8,
        groundingCleanEdges: 9,
        deliveryParity: 8,
      },
      evidenceImagePaths: [renderImg],
      referenceImagePaths: [refImg],
      findingResolutions: r2OpenIds.map((findingId) => ({
        findingId,
        status: "resolved" as const,
        evidenceRef: "CAND_01-wide.png",
        note: "Verified fixed in Round 3 wide & detail renders",
      })),
      domainAssessment: { environmentStaging: { passed: true } },
      hudCleanGalleryPassed: true,
    });
    expect(r3.verdict).toBe("approve");
    expect(r3.report.modelingScorecard?.referenceFidelity).toBe(9);
    expect(r3.report.domainAssessment?.referenceBasis).toBe("staged_ref_images");

    // Advisories: 3d_scene_env recommends concept anchor & spatial layers; cad_precision has zero scene advisories
    const envAdvisories = evaluateModelingAdvisories({
      domain: "modeling",
      purposeMode: "3d_scene_env",
      targetDelivery: "interactive_html_showcase",
      subjectTruth: "Outdoor scene",
      structureKind: "architectural",
      watertight: true,
      materials: [],
      views: [],
      references: [],
      negatives: [],
    });
    const envCodes = envAdvisories.map((a) => a.code);
    expect(envCodes).toContain("MODELING_ENV_RECOMMEND_CONCEPT_ANCHOR");
    expect(envCodes).toContain("MODELING_ENV_MISSING_SPATIAL_LAYERS");
    expect(envCodes).toContain("MODELING_ENV_MISSING_COLOR_SCRIPT");
    expect(envCodes).toContain("MODELING_HTML_UNSPECIFIED_HUD_MODE");

    const cadAdvisories = evaluateModelingAdvisories({
      domain: "modeling",
      purposeMode: "cad_precision",
      targetDelivery: "cad_print",
      subjectTruth: "Machined flange",
      structureKind: "hard_surface",
      watertight: true,
      materials: [],
      views: [],
      references: [],
      negatives: [],
    });
    expect(cadAdvisories.some((a) => a.code.startsWith("MODELING_ENV_"))).toBe(false);

    // Preview frame analysis returns explicit decoded=true + visualSignals
    const frameReport = analyzeModelingFrame(renderImg);
    expect(frameReport.metrics.decoded).toBe(true);
    expect(typeof frameReport.metrics.fileSha256).toBe("string");
    expect(frameReport.metrics.visualSignals).toBeDefined();
  });

  it.skipIf(!hasBlender || !hasChromium)(
    "live Blender 5.3 + Chromium E2E: loads catalog PBR (travertine) & photographic HDRI (venice-sunset), exports extended parity (keyLight + fog + clean_gallery), verifies WebGL2 HUD pass & catches telemetry HUD violation",
    async () => {
      const tmp = makeTmpDir("af-w5-live-e2e-");
      const projectDir = path.join(tmp, "pinecourt-mini");
      initModelingProject(projectDir, "pinecourt-mini");

      const hdriPath = path.join(
        repoRoot,
        "domains",
        "modeling",
        "presets",
        "hdri",
        "venice-sunset.hdr",
      );
      const scriptPath = path.join(projectDir, "outputs", "scene.py");
      const glbPath = path.join(projectDir, "outputs", "mini_villa.glb");
      const parityPath = path.join(projectDir, "outputs", "parity-manifest.json");
      const renderDir = path.join(projectDir, "renders", "cycles");

      // Author a minimal PineCourt-inspired scene using real catalog travertine PBR + real venice-sunset HDRI + alpha-masked leaf card + multi-harmonic distant hill + SUN key + FogExp2 metadata
      fs.writeFileSync(
        scriptPath,
        `import math
import os
import sys
from pathlib import Path
import bpy
from mathutils import Vector

rigs_dir = Path(os.environ.get("AGENTFORGE_BLENDER_RIGS_DIR", ""))
assert rigs_dir.is_dir(), f"Missing AGENTFORGE_BLENDER_RIGS_DIR: {rigs_dir}"
if str(rigs_dir) not in sys.path:
    sys.path.insert(0, str(rigs_dir))
from pbr import load_material

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.unit_settings.system = "METRIC"
scene["agentforge_fog_color"] = "#c8d8e2"
scene["agentforge_fog_density"] = 0.012
scene["agentforge_hud_mode"] = "clean_gallery"

# World photographic HDRI
scene.world = bpy.data.worlds.new("PineMiniWorld")
scene.world.use_nodes = True
wt = scene.world.node_tree
bg = wt.nodes.get("Background")
env = wt.nodes.new("ShaderNodeTexEnvironment")
env.image = bpy.data.images.load(r"${hdriPath.replace(/\\/g, "\\\\")}", check_existing=True)
coord = wt.nodes.new("ShaderNodeTexCoord")
mapping = wt.nodes.new("ShaderNodeMapping")
mapping.inputs["Rotation"].default_value[2] = math.radians(-29.0)
wt.links.new(coord.outputs["Generated"], mapping.inputs["Vector"])
wt.links.new(mapping.outputs["Vector"], env.inputs["Vector"])
wt.links.new(env.outputs["Color"], bg.inputs["Color"])
bg.inputs["Strength"].default_value = 1.05

# Sun key light
sun_data = bpy.data.lights.new("LowSun", "SUN")
sun_data.energy = 3.2
sun_data.color = (1.0, 0.84, 0.65)
sun_obj = bpy.data.objects.new("LowSun", sun_data)
sun_obj.rotation_euler = Vector((-0.6, 0.8, -0.9)).to_track_quat("-Z", "Y").to_euler()
scene.collection.objects.link(sun_obj)

# Grounded travertine plinth using catalog PBR (Z=0 bottom)
travertine = load_material("travertine", repeats=(2, 2), normal_strength=0.6)
bpy.ops.mesh.primitive_cube_add(size=2.0, location=(0.0, 0.0, 1.0))
plinth = bpy.context.active_object
plinth.name = "Hero_TravertinePlinth"
plinth.data.materials.append(travertine)

# Alpha-masked foliage card (PineCourt alphaMode MASK pattern)
leaf_img = bpy.data.images.new("LeafCard", width=64, height=64, alpha=True)
pixels = [0.0] * (64 * 64 * 4)
for y in range(64):
    for x in range(64):
        dx = (x - 31.5) / 26.0
        dy = (y - 31.5) / 26.0
        inside = (dx * dx + dy * dy) < 1.0
        idx = (y * 64 + x) * 4
        pixels[idx : idx + 4] = [0.18, 0.42, 0.22, 1.0] if inside else [0.18, 0.42, 0.22, 0.0]
leaf_img.pixels[:] = pixels
leaf_img.pack()
leaf_mat = bpy.data.materials.new("Garden.BlackPine")
leaf_mat.use_nodes = True
leaf_mat.use_backface_culling = False
lt = leaf_mat.node_tree
lbsdf = lt.nodes.get("Principled BSDF")
ltex = lt.nodes.new("ShaderNodeTexImage")
ltex.image = leaf_img
lcmp = lt.nodes.new("ShaderNodeMath")
lcmp.operation = "GREATER_THAN"
lcmp.inputs[1].default_value = 0.36
lt.links.new(ltex.outputs["Color"], lbsdf.inputs["Base Color"])
lt.links.new(ltex.outputs["Alpha"], lcmp.inputs[0])
lt.links.new(lcmp.outputs[0], lbsdf.inputs["Alpha"])

bpy.ops.mesh.primitive_plane_add(size=1.2, location=(1.8, 0.4, 0.9), rotation=(math.radians(90), 0, math.radians(-20)))
leaf_obj = bpy.context.active_object
leaf_obj.name = "Midground_PineSpray"
leaf_obj.data.materials.append(leaf_mat)

# Multi-harmonic distant hill arc (non-shadow caster in Three.js)
hill_verts = []
hill_faces = []
cols = 24
for j in range(2):
    t = float(j)
    for i in range(cols):
        a = -0.8 + 1.6 * i / (cols - 1)
        r = 28.0 - 4.0 * (1.0 - t)
        z = t * (4.5 + 1.2 * math.sin(4 * a) + 0.6 * math.cos(9 * a) + 0.3 * math.sin(17 * a))
        hill_verts.append((r * math.sin(a), r * math.cos(a), z))
for i in range(cols - 1):
    hill_faces.append((i, i + 1, cols + i + 1, cols + i))
hill_mesh = bpy.data.meshes.new("Distant_MistHill")
hill_mesh.from_pydata(hill_verts, [], hill_faces)
hill_mesh.update()
hill_mat = bpy.data.materials.new("Garden.MistHill")
hill_mat.use_nodes = True
hill_mat.node_tree.nodes.get("Principled BSDF").inputs["Base Color"].default_value = (0.45, 0.56, 0.60, 1.0)
hill_mesh.materials.append(hill_mat)
hill_obj = bpy.data.objects.new("Distant_MistHill", hill_mesh)
scene.collection.objects.link(hill_obj)

# Camera
cam_data = bpy.data.cameras.new("HeroCam")
cam_data.lens = 35.0
cam_obj = bpy.data.objects.new("HeroCam", cam_data)
cam_obj.location = (4.8, -5.4, 2.4)
cam_obj.rotation_euler = (Vector((0.3, 0.0, 0.9)) - cam_obj.location).to_track_quat("-Z", "Y").to_euler()
scene.collection.objects.link(cam_obj)
scene.camera = cam_obj
`,
        "utf8",
      );

      const rendered = await renderSceneViaDriver({
        repoRoot,
        projectDir,
        projectId: "pinecourt-mini",
        scriptPath,
        outDir: renderDir,
        frames: [1],
        width: 480,
        height: 270,
        samples: 4,
        engine: "CYCLES",
        device: "cpu",
        exportGlbPath: glbPath,
        exportParityPath: parityPath,
        glbImageFormat: "JPEG",
        glbImageQuality: 90,
      });
      expect(rendered.ok).toBe(true);
      expect(rendered.renderedFrames.length).toBe(1);
      expect(fs.existsSync(glbPath)).toBe(true);
      expect(fs.existsSync(parityPath)).toBe(true);

      // Verify extended parity manifest (keyLight + atmosphere + backgroundRotationY + hudMode)
      const parity = loadModelingParityManifest(parityPath, { strict: true });
      expect(parity?.keyLight?.castShadow).toBe(true);
      expect(parity?.atmosphere?.fogType).toBe("exp2");
      expect(parity?.atmosphere?.density).toBeCloseTo(0.012, 4);
      expect(parity?.world?.hdriPath).toContain("venice-sunset.hdr");
      expect(parity?.world?.backgroundRotationY).toBeDefined();
      expect(parity?.hudMode).toBe("clean_gallery");

      // Verify GLB active-scene diagnostics (real catalog travertine + alpha MASK foliage + zero missing UVs)
      const glbInfo = inspectGlbFile(glbPath);
      expect(glbInfo.sceneDiagnostics?.distinctUsedMaterialCount).toBeGreaterThanOrEqual(3);
      expect(glbInfo.sceneDiagnostics?.distinctUsedImageCount).toBeGreaterThanOrEqual(3);
      expect(glbInfo.sceneDiagnostics?.missingUvBindingsCount).toBe(0);
      expect(
        glbInfo.sceneDiagnostics?.materialCoverage.some(
          (m) => m.alphaMode === "MASK" && m.doubleSided,
        ),
      ).toBe(true);

      // Build clean gallery offline HTML WITHOUT explicit hdriPath (auto-resolved from parity.world.hdriPath!)
      const starterPath = path.join(projectDir, "outputs", "showcase.ts");
      fs.writeFileSync(starterPath, generateParityStarterShowcaseTs(parity), "utf8");
      const cleanHtmlPath = path.join(projectDir, "outputs", "clean_gallery.html");
      const built = await buildHtmlShowcase({
        repoRoot,
        projectDir,
        projectId: "pinecourt-mini",
        entryScriptPath: starterPath,
        outputHtmlPath: cleanHtmlPath,
        glbPath,
        parityManifestPath: parityPath,
        title: "PineCourt Mini",
      });
      expect(built.ok).toBe(true);
      expect(built.offlineClean).toBe(true);
      expect(built.embeddedHdriBytes).toBeGreaterThan(1000);
      expect(built.embeddedAssets?.some((a) => a.kind === "hdri" && a.sha256.length === 64)).toBe(
        true,
      );

      // Verify live Chromium WebGL2 with strict parity + clean_gallery HUD + Cycles comparison sheet
      const verified = await verifyHtmlShowcaseWebgl({
        repoRoot,
        projectDir,
        htmlPath: cleanHtmlPath,
        outputDir: path.join(projectDir, "renders", "webgl-clean"),
        width: 960,
        height: 540,
        sampleDelaysMs: [500],
        expectedPresets: ["HeroCam"],
        requireParityStrict: true,
        expectedHudMode: "clean_gallery",
        cyclesComparisonPairs: [
          { presetId: "HeroCam", cyclesImagePath: rendered.renderedFrames[0]! },
        ],
      });
      expect(verified.ok).toBe(true);
      expect(verified.webglAvailable).toBe(true);
      expect(verified.hudAudit?.cleanGalleryPassed).toBe(true);
      expect(verified.hudAudit?.telemetryTextMatches).toEqual([]);
      expect(verified.paritySheetPath && fs.existsSync(verified.paritySheetPath)).toBe(true);

      // Verify machine QC passes with clean_gallery HUD + photographic HDRI provenance + world grounding
      const qcPass = runModelingQc({
        projectDir,
        projectId: "pinecourt-mini",
        glbPath,
        framePaths: [rendered.renderedFrames[0]!],
        purposeMode: "3d_scene_env",
        requireUv: true,
        requireTextures: true,
        expectedGroundZ: 0,
        groundTolerance: 0.05,
        lightingProvenance: { sourceType: "photographic_hdri", assetId: "venice-sunset" },
        htmlHudAudit: verified.hudAudit,
      });
      expect(qcPass.state).toBe("passed");
      expect(qcPass.checks.find((c) => c.id === "html_clean_gallery_hud")?.verdict).toBe("passed");
      expect(qcPass.checks.find((c) => c.id === "glb_uv_channel_bindings")?.verdict).toBe("passed");

      // Negative control: inject a permanent developer telemetry banner and confirm clean_gallery BLOCKS it!
      const pollutedHtmlPath = path.join(projectDir, "outputs", "polluted_hud.html");
      const pollutedHtml = fs
        .readFileSync(cleanHtmlPath, "utf8")
        .replace(
          "</body>",
          `<div style="position:fixed;top:16px;left:50%;transform:translateX(-50%);background:#111;color:#fff;padding:10px 18px;z-index:99;">Blender 5.3.1 · 252 Meshes · 137,284 Tris · 2K PBR</div></body>`,
        );
      fs.writeFileSync(pollutedHtmlPath, pollutedHtml, "utf8");
      const pollutedVerify = await verifyHtmlShowcaseWebgl({
        repoRoot,
        projectDir,
        htmlPath: pollutedHtmlPath,
        outputDir: path.join(projectDir, "renders", "webgl-polluted"),
        width: 960,
        height: 540,
        sampleDelaysMs: [400],
        expectedHudMode: "clean_gallery",
      });
      expect(pollutedVerify.ok).toBe(false);
      expect(pollutedVerify.hudAudit?.cleanGalleryPassed).toBe(false);
      expect(pollutedVerify.hudAudit?.telemetryTextMatches.length).toBeGreaterThan(0);
      expect(
        pollutedVerify.blockingIssues.some((i) => i.includes("CLEAN_GALLERY_HUD_VIOLATION")),
      ).toBe(true);

      const qcPolluted = runModelingQc({
        projectDir,
        projectId: "pinecourt-mini",
        glbPath,
        framePaths: [rendered.renderedFrames[0]!],
        purposeMode: "3d_scene_env",
        htmlHudAudit: pollutedVerify.hudAudit,
      });
      expect(qcPolluted.state).toBe("failed");
      expect(qcPolluted.checks.find((c) => c.id === "html_clean_gallery_hud")?.verdict).toBe(
        "failed",
      );
    },
    120_000,
  );
});
