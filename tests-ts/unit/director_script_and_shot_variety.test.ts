import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  mediaDirectorProfile,
  mediaReviewProfile,
  registerVideoRoleProfiles,
} from "../../domains/video/src/roleProfiles.js";
import {
  CameraAngleSchema,
  FramingDeviceSchema,
  MatchCutAxisSchema,
  ShotRoleSchema,
  ShotSchema,
  StoryBlueprintSchema,
  StoryboardSchema,
  TransitionTypeSchema,
  WorldEngineSpecSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import {
  analyzeStoryboardDirection,
  evaluateLongFormShotVarietyGate,
} from "../../domains/video/src/shared/directorAdvisories.js";
import {
  formatShotCinematographyCues,
  storyboardToVideoPromptSpec,
} from "../../domains/video/src/shared/promptBridge.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  ANIMATION_PRIMITIVES_CATALOG,
  CinematicFramingMask,
  DiegeticStoryHud,
  ProceduralCamera2D,
} from "../../domains/video/src/video-code/remotion/primitives/index.js";
import { dispatchVideoWorkerBatch } from "../../domains/video/src/videoWorkers.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { ShotHandoffSchema } from "../../platform/contracts/prompt.js";
import { compilePromptSpec } from "../../platform/prompt/compiler.js";
import { evaluateMetaPromptEnrichment } from "../../platform/prompt/methodology.js";
import { dispatchPlatformDirector } from "../../platform/roles/director/dispatcher.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-dir-variety-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const text = content.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

function writeMinimalDirectorConfig(dir: string): string {
  const cfgPath = path.join(dir, "resources/registry/agentforge.resources.json");
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, "resources/registry/agentforge.resources.json"), cfgPath);
  return cfgPath;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows handle release latency on temp dirs.
      }
    }
  }
});

describe("Layer 1 — Shared Director script, world-engine, and camera grammar contracts", () => {
  it("parses extended StoryBlueprint, WorldEngineSpec, CameraAngle aliases, ShotRole, FramingDevice, MatchCutAxis, and new transitions", () => {
    const story = StoryBlueprintSchema.parse({
      premise: "Two strangers pass through shifting rainy memories tied by a scarlet scarf.",
      centralConflictOrQuestion: "Can a fleeting memory outlast distance?",
      protagonistOrCarrier: "Girl in scarlet coat carrying a folding umbrella",
      emotionalArc: ["dusk longing", "rainy search", "brief warmth", "bookend echo"],
      turningPoint: "A warm dining window pulls back exponentially into a starry void.",
      bookendCallback: "The freestanding door stands open with the scarlet scarf tied on its nail.",
      scenePalette: [
        {
          sceneId: "dusk_plaza",
          name: "Twilight Plaza",
          role: "primary_world",
          lightingAndPalette: "Warm amber dusk against indigo zenith",
          signatureProps: ["wooden door", "red scarf"],
          revisitIntent: "Revisit empty with scarf fluttering",
        },
        {
          sceneId: "tabletop_macro",
          name: "Tea & Polaroid Table",
          role: "macro_tabletop",
          lightingAndPalette: "Warm tungsten lamp pool on weathered wood",
        },
      ],
      scriptBeats: [
        {
          beatId: "b01",
          timeRangeHintSec: [0, 4],
          musicalSectionRole: "cold_open",
          lyricOrLineAnchor: "我的思念",
          dramaticAction: "Heroine strums pipa on dusk roof while longing meter rises",
          visualMetaphorOrGag: "Thought cloud silhouette over roof tiles",
          preferredShotRoles: ["establishing", "diegetic_ui_beat"],
          sceneId: "dusk_plaza",
          diegeticCue: "Longing gauge rises to 75%",
        },
      ],
      externalHookNote: "External platform caption hook kept separate from diegetic subtitles.",
    });
    expect(story.scenePalette).toHaveLength(2);
    expect(story.scriptBeats?.[0]?.preferredShotRoles).toEqual([
      "establishing",
      "diegetic_ui_beat",
    ]);
    expect(story.externalHookNote).toContain("separate");

    const world = WorldEngineSpecSchema.parse({
      sharedModuleName: "memory_world",
      renderMedium: "canvas2d_theater",
      depthLayers: ["starry twilight sky", "midground plaza & arches", "foreground foliage frame"],
      reusableEntities: ["scarlet_coat_girl", "wooden_door", "floating_petals"],
      lightingMode: "Warm amber rim against deep slate shadows",
      sceneModules: [
        {
          id: "dusk_plaza",
          label: "Twilight Plaza",
          drawRole: "Wide twilight plaza with giant ringed horizon",
          defaultPalette: ["#191D3A", "#F4A95B"],
        },
        {
          id: "tabletop_macro",
          label: "Tea Tabletop ECU",
          drawRole: "Top-down macro wooden table with pouring steam",
        },
      ],
      cameraPerspectiveRigs: [
        "side_parallax",
        "low_angle_up",
        "top_down_flat",
        "first_person_pov",
        "macro_ecu_insert",
        "frame_within_frame",
        "exponential_pullout",
      ],
    });
    expect(world.sceneModules).toHaveLength(2);
    expect(world.cameraPerspectiveRigs).toContain("exponential_pullout");

    expect(CameraAngleSchema.parse("pov")).toBe("first_person_pov");
    expect(CameraAngleSchema.parse("back_view")).toBe("back_silhouette");
    expect(CameraAngleSchema.parse("flat_lay")).toBe("top_down");
    expect(CameraAngleSchema.parse("worm_eye")).toBe("worms_eye");
    expect(CameraAngleSchema.parse("ots")).toBe("over_shoulder");

    expect(ShotRoleSchema.parse("insert")).toBe("detail_insert");
    expect(ShotRoleSchema.parse("hud_beat")).toBe("diegetic_ui_beat");
    expect(FramingDeviceSchema.parse("train_window")).toBe("window_interior");
    expect(FramingDeviceSchema.parse("moon_gate")).toBe("moon_gate");
    expect(MatchCutAxisSchema.parse("walk")).toBe("walk_direction");
    expect(TransitionTypeSchema.parse("scroll")).toBe("scroll_wipe");
    expect(TransitionTypeSchema.parse("blinds_wipe")).toBe("pixel_blinds");
    expect(
      ShotHandoffSchema.parse({ outgoingTransition: "scroll_unroll" }).outgoingTransition,
    ).toBe("scroll_wipe");
    expect(ShotHandoffSchema.parse({ outgoingTransition: "pixel_wipe" }).outgoingTransition).toBe(
      "pixel_blinds",
    );

    const parsedShot = ShotSchema.parse({
      id: "s01",
      title: "Moon-gate Tea Finale",
      durationInFrames: 90,
      kind: "custom",
      customFile: "shots/s01.tsx",
      transition: "pixel_blinds",
      cameraAngle: "first_person_pov",
      shotRole: "diegetic_ui_beat",
      framingDevice: "moon_gate",
      matchCutAxis: "ripple_portal",
      diegeticHudHint: "Atmosphere meter drains to 0 while ellipsis speech box fades in",
      props: {},
    });
    expect(parsedShot.transition).toBe("pixel_blinds");
    expect(parsedShot.cameraAngle).toBe("first_person_pov");
    expect(parsedShot.framingDevice).toBe("moon_gate");
  });
});

describe("Layer 2 & 3 — Director storyboard blocking gate with auto self-repair, context staging, and >15s advisories", () => {
  it("blocks monotonous >15s storyboard in dispatchPlatformDirector and triggers automatic 1-attempt self-repair, while exempting singleViewStyle", async () => {
    registerVideoRoleProfiles();
    const dir = makeTempDir("af-dir-repair-");
    const cfgPath = writeMinimalDirectorConfig(dir);

    const monotonousStoryboard = {
      title: "Flat Storyboard",
      category: "music_video",
      productionTrack: "code_motion",
      fps: 30,
      shots: [
        {
          id: "s01",
          title: "Alley 1",
          durationInFrames: 180,
          kind: "custom",
          customFile: "shots/s01.tsx",
          transition: "cut",
          sceneGroup: "alley",
          shotScale: "medium",
          cameraAngle: "eye_level",
          cameraMove: "slow_push",
          props: {},
        },
        {
          id: "s02",
          title: "Alley 2",
          durationInFrames: 180,
          kind: "custom",
          customFile: "shots/s02.tsx",
          transition: "cut",
          sceneGroup: "alley",
          shotScale: "wide",
          cameraAngle: "eye_level",
          cameraMove: "slow_push",
          props: {},
        },
        {
          id: "s03",
          title: "Alley 3",
          durationInFrames: 180,
          kind: "custom",
          customFile: "shots/s03.tsx",
          transition: "cut",
          sceneGroup: "alley",
          shotScale: "medium",
          cameraAngle: "eye_level",
          cameraMove: "slow_push",
          props: {},
        },
        {
          id: "s04",
          title: "Alley 4",
          durationInFrames: 180,
          kind: "custom",
          customFile: "shots/s04.tsx",
          transition: "cut",
          sceneGroup: "alley",
          shotScale: "wide",
          cameraAngle: "eye_level",
          cameraMove: "slow_push",
          props: {},
        },
      ],
    };

    const richStoryboard = {
      title: "Rich Cinematic Storyboard",
      category: "music_video",
      productionTrack: "code_motion",
      fps: 30,
      shots: [
        {
          id: "s01",
          title: "Twilight Rooftop Hold",
          durationInFrames: 150,
          kind: "custom",
          customFile: "shots/s01.tsx",
          transition: "cut",
          sceneGroup: "rooftop_dusk",
          shotScale: "extreme_wide",
          cameraAngle: "back_silhouette",
          cameraMove: "slow_push",
          shotRole: "establishing",
          beatIntent: "hook",
          props: {},
        },
        {
          id: "s02",
          title: "Hand on Wooden Door ECU",
          durationInFrames: 45,
          kind: "custom",
          customFile: "shots/s02.tsx",
          transition: "cut",
          sceneGroup: "door_macro",
          shotScale: "extreme_closeup",
          cameraAngle: "first_person_pov",
          cameraMove: "static",
          shotRole: "detail_insert",
          props: {},
        },
        {
          id: "s03",
          title: "Rain Puddle Reflection Top-Down",
          durationInFrames: 60,
          kind: "custom",
          customFile: "shots/s03.tsx",
          transition: "scroll_wipe",
          sceneGroup: "canal_rain",
          shotScale: "closeup",
          cameraAngle: "top_down",
          cameraMove: "dolly",
          shotRole: "spatial_bridge",
          framingDevice: "split_reflection",
          props: {},
        },
        {
          id: "s04",
          title: "Moon-Gate Emotional Hold",
          durationInFrames: 165,
          kind: "custom",
          customFile: "shots/s04.tsx",
          transition: "pixel_blinds",
          sceneGroup: "courtyard_interior",
          shotScale: "wide",
          cameraAngle: "low_angle",
          cameraMove: "dramatic_pull",
          shotRole: "diegetic_ui_beat",
          framingDevice: "moon_gate",
          diegeticHudHint: "Atmosphere meter drains to zero",
          props: {},
        },
      ],
    };

    const seenPrompts: string[] = [];
    let callCount = 0;
    const repaired = await dispatchPlatformDirector({
      repoRoot,
      dataRoot: path.join(dir, "data"),
      projectId: "proj-repair",
      domain: "video",
      mode: "storyboard",
      brief: "Create a 24s pixel-art rain memory MV storyboard.",
      configPath: cfgPath,
      executorOverride: {
        id: "mock-director",
        kind: "api",
        async execute(req) {
          callCount++;
          seenPrompts.push(req.prompt);
          const payload = callCount === 1 ? monotonousStoryboard : richStoryboard;
          fs.writeFileSync(req.outputFilePath, JSON.stringify(payload, null, 2), "utf8");
          return { ok: true, output: payload };
        },
      },
    });

    expect(callCount).toBe(2);
    expect(repaired.attempts).toBe(2);
    expect(seenPrompts[0]).toContain("DiegeticStoryHud");
    expect(seenPrompts[0]).toContain("scroll_wipe");
    expect(seenPrompts[1]).toMatch(/closeup|extreme_closeup|detail_insert/i);
    expect(seenPrompts[1]).toMatch(/cameraAngle|perspective/i);
    expect(seenPrompts[1]).toMatch(/sceneGroup|scene/i);

    // singleViewStyle: true MUST exempt from blocking variety gate in 1 attempt
    let exemptCalls = 0;
    const exemptRes = await dispatchPlatformDirector({
      repoRoot,
      dataRoot: path.join(dir, "data"),
      projectId: "proj-single-view",
      domain: "video",
      mode: "storyboard",
      brief: "Single static tripod study.",
      configPath: cfgPath,
      executorOverride: {
        id: "mock-director",
        kind: "api",
        async execute(req) {
          exemptCalls++;
          const payload = { ...monotonousStoryboard, singleViewStyle: true };
          fs.writeFileSync(req.outputFilePath, JSON.stringify(payload, null, 2), "utf8");
          return { ok: true, output: payload };
        },
      },
    });
    expect(exemptCalls).toBe(1);
    expect(exemptRes.attempts).toBe(1);
  });

  it("stages locked-proposal.json, full 60-line lyrics, and storyboard-schema-hints.json in MCP dispatch_director(storyboard)", async () => {
    const dir = makeTempDir("af-dir-stage-");
    const dataRoot = path.join(dir, "data");
    const projectDir = path.join(dir, "proj");
    const cfgPath = writeMinimalDirectorConfig(dir);

    const media = createMediaMcpServer({
      dataRoot,
      repoRoot,
      legacyPluginsConfigPath: cfgPath,
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([media.server.connect(st), client.connect(ct)]);

    try {
      const ws = new VideoWorkspace(dataRoot);
      ws.createProject({
        id: "long-mv-proj",
        name: "Long MV Context Test",
        category: "music_video",
        fps: 30,
        projectDir,
      });

      // Write 60 lyric cues so we verify storyboard mode does NOT truncate at 30!
      const lrcLines = Array.from({ length: 60 }, (_, idx) => {
        const totalSec = idx * 2;
        const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
        const ss = String(totalSec % 60).padStart(2, "0");
        return `[${mm}:${ss}.00]Lyric line ${idx + 1}`;
      }).join("\n");
      const lrcPath = path.join(dir, "long_60.lrc");
      fs.writeFileSync(lrcPath, lrcLines, "utf8");

      await client.callTool({
        name: "audio_manage",
        arguments: {
          action: "import_lyrics",
          projectId: "long-mv-proj",
          sourcePath: lrcPath,
          bindToStoryboard: true,
        },
      });

      const makeOpt = (id: string, title: string, style: string, flow: string[]) => ({
        id,
        title,
        productionTrack: "code_motion",
        recommendedTheme: "amber-studio",
        styleDirection: style,
        flowStructure: flow,
        differentiators: ["Multi-scene world engine", "High-contrast ECU inserts"],
        toolingAndAssets: ["remotion-core"],
        tradeoffs: "Moderate author effort",
        visualWorld: {
          medium: "Pixel theater with atmospheric parallax",
          semanticColorPairs: { dusk: ["#191D3A", "#F4A95B"] },
          typographyVoice: "Bilingual serif + sans",
          recurringSymbols: ["red scarf", "wooden door"],
        },
        lookAndCraft: {
          microSurface: "Crisp pixel sprites over soft haze",
          lightingArchitecture: "Warm rim against indigo dusk",
          colorArc: "Cool dusk to warm interior to cosmic blue",
        },
        cinematography: {
          shotScaleMix: "EWS, WS, MS, CU, ECU",
          cameraLanguage: "Low-angle, top-down, POV, moon-gate frame",
          opticalLook: "Soft halation bloom",
          pacingAndMotion: "5s holds + 1.5s inserts",
        },
        audioDirection: {
          musicRole: "Primary emotional driver",
          climaxSoundDesign: "Drop accent with dual-voice split",
        },
        storyBlueprint: {
          premise: "A wanderer revisits rainy memories through a freestanding door.",
          centralConflictOrQuestion: "Will the memory fade before dawn?",
          protagonistOrCarrier: "Girl in scarlet scarf",
          emotionalArc: ["dusk", "rain", "warmth", "echo"],
          turningPoint: "Room pulls out into 1-pixel void",
          bookendCallback: "Scarf tied on open door",
          scenePalette: [
            {
              sceneId: "dusk_plaza",
              name: "Twilight Plaza",
              role: "primary_world",
              lightingAndPalette: "Amber & indigo",
            },
          ],
        },
        pacingBlueprint: {
          totalTargetDurationSec: 30,
          rhythmArchetype: "Hold-Insert-Bridge",
          minShotSec: 1.5,
          maxShotSec: 6,
          contrastRatio: 4,
          segments: [
            {
              segmentId: "seg-1",
              label: "Opening",
              targetDurationSec: 15,
              shotCount: 3,
              perShotDurationsSec: [6, 1.5, 7.5],
              rhythmIntent: "narrative_flow",
              internalMotionBeats: ["Establish horizon", "Zoom to hand"],
              cutRationale: "Cut on beat 16",
            },
            {
              segmentId: "seg-2",
              label: "Climax & Echo",
              targetDurationSec: 15,
              shotCount: 3,
              perShotDurationsSec: [2, 6, 7],
              rhythmIntent: "resolution",
              internalMotionBeats: ["Insert detail", "Pull back through moon-gate"],
              cutRationale: "Resolve on final chord",
            },
          ],
        },
        roleModelPlan: [{ role: "director", executorId: "codex-cli", currentModel: "gpt-5" }],
      });

      const saved = parseToolJson(
        await client.callTool({
          name: "media_ideation",
          arguments: {
            action: "save",
            projectId: "long-mv-proj",
            bypassRoleReason: "unit test fixture",
            bundle: {
              schemaVersion: 1,
              domain: "video",
              briefSummary: "Long MV proposal bundle",
              recommendedProposalId: "opt-a",
              comparisonSummary: "Three distinct options",
              proposals: [
                makeOpt("opt-a", "Pixel Memory", "Warm pixel theater world", ["Act 1", "Act 2"]),
                makeOpt("opt-b", "Ink Scroll", "Sumi watercolor editorial", ["Intro", "Scroll"]),
                makeOpt("opt-c", "Neon Rain", "Cyber rain neon diorama", ["Hook", "Drop"]),
              ],
            },
          },
        }),
      );
      expect(saved.error).toBeUndefined();
      const bundleId = String(saved.id);
      expect(bundleId).not.toBe("undefined");
      const selectedRes = parseToolJson(
        await client.callTool({
          name: "media_ideation",
          arguments: {
            action: "select",
            bundleId,
            selectedProposalId: "opt-a",
            notes: "Keep the pixel scarf motif and moon-gate finale",
          },
        }),
      );
      expect(selectedRes.error).toBeUndefined();

      const dryRun = parseToolJson(
        await client.callTool({
          name: "media_ideation",
          arguments: {
            action: "dispatch_director",
            projectId: "long-mv-proj",
            directorMode: "storyboard",
            brief: "Generate complete shot-by-shot storyboard",
            dryRun: true,
          },
        }),
      );
      expect(dryRun.error).toBeUndefined();
      expect(dryRun.isolatedWorkDir).toBeTruthy();
      const contextDir = path.join(String(dryRun.isolatedWorkDir), "context");
      const lockedPath = path.join(contextDir, "locked-proposal.json");
      const lyricsPath = path.join(contextDir, "lyrics-compact.json");
      const hintsPath = path.join(contextDir, "storyboard-schema-hints.json");

      expect(fs.existsSync(lockedPath)).toBe(true);
      expect(fs.existsSync(lyricsPath)).toBe(true);
      expect(fs.existsSync(hintsPath)).toBe(true);

      const lockedJson = JSON.parse(fs.readFileSync(lockedPath, "utf8")) as Record<string, unknown>;
      expect(lockedJson.title).toBe("Pixel Memory");
      expect(lockedJson.selectionNotes).toContain("moon-gate");

      const lyricsJson = JSON.parse(fs.readFileSync(lyricsPath, "utf8")) as {
        totalCues: number;
        previewLines: unknown[];
      };
      expect(lyricsJson.totalCues).toBe(60);
      expect(lyricsJson.previewLines).toHaveLength(60);

      const hintsJson = JSON.parse(fs.readFileSync(hintsPath, "utf8")) as {
        cameraAngle: string[];
        framingDevice: string[];
        transition: string[];
      };
      expect(hintsJson.cameraAngle).toContain("first_person_pov");
      expect(hintsJson.framingDevice).toContain("moon_gate");
      expect(hintsJson.transition).toContain("scroll_wipe");
      expect(hintsJson.transition).toContain("pixel_blinds");
    } finally {
      await client.close();
      await media.server.close();
    }
  });

  it("emits all 4 new >15s advisories and methodology deductions on monotonous 6-shot storyboards and passes cleanly on rich storyboards", () => {
    const monotonous6 = StoryboardSchema.parse({
      title: "Monotonous 30s MV",
      category: "music_video",
      productionTrack: "code_motion",
      fps: 30,
      shots: Array.from({ length: 6 }, (_, i) => ({
        id: `s0${i + 1}`,
        title: `Beat ${i + 1}`,
        durationInFrames: 150,
        kind: "custom" as const,
        customFile: `shots/s0${i + 1}.tsx`,
        transition: "cut" as const,
        sceneGroup: "only_street",
        shotScale: i % 2 === 0 ? ("wide" as const) : ("medium" as const),
        cameraAngle: "eye_level" as const,
        cameraMove: "slow_push" as const,
        props: {},
      })),
    });

    const advisories = analyzeStoryboardDirection(monotonous6);
    const codes = new Set(advisories.map((a) => a.code));
    expect(codes.has("missing_closeup_inserts")).toBe(true);
    expect(codes.has("missing_short_insert_cadence")).toBe(true);
    expect(codes.has("single_scene_monotony")).toBe(true);
    expect(codes.has("monotonous_camera_move")).toBe(true);

    const gate = evaluateLongFormShotVarietyGate(monotonous6);
    expect(gate.ok).toBe(false);
    expect(gate.blockingIssues.length).toBeGreaterThanOrEqual(4);
    expect(gate.repairPromptHint).toBeTruthy();

    const { bible, spec } = storyboardToVideoPromptSpec(monotonous6);
    const audit = evaluateMetaPromptEnrichment(spec, bible);
    const arrangement = audit.dimensions.find((d) => d.dimension === "shot_arrangement");
    const pacing = audit.dimensions.find((d) => d.dimension === "pacing_rhythm");
    expect(arrangement?.findings.join(" ")).toMatch(/close-up/i);
    expect(arrangement?.findings.join(" ")).toMatch(/scene group/i);
    expect(pacing?.findings.join(" ")).toMatch(/short inserts/i);

    const rich6 = StoryboardSchema.parse({
      title: "Rich 32s MV",
      category: "music_video",
      productionTrack: "code_motion",
      fps: 30,
      shots: [
        {
          id: "s01",
          title: "Dusk Roof",
          durationInFrames: 150,
          kind: "custom",
          customFile: "shots/s01.tsx",
          transition: "cut",
          sceneGroup: "rooftop",
          shotScale: "extreme_wide",
          cameraAngle: "back_silhouette",
          cameraMove: "slow_push",
          shotRole: "establishing",
          beatIntent: "hook",
          props: {},
        },
        {
          id: "s02",
          title: "Doorknob ECU",
          durationInFrames: 45,
          kind: "custom",
          customFile: "shots/s02.tsx",
          transition: "cut",
          sceneGroup: "door_macro",
          shotScale: "extreme_closeup",
          cameraAngle: "first_person_pov",
          cameraMove: "static",
          shotRole: "detail_insert",
          props: {},
        },
        {
          id: "s03",
          title: "Canal Walk",
          durationInFrames: 150,
          kind: "custom",
          customFile: "shots/s03.tsx",
          transition: "scroll_wipe",
          sceneGroup: "canal_market",
          shotScale: "wide",
          cameraAngle: "low_angle",
          cameraMove: "truck",
          shotRole: "hero_action",
          props: {},
        },
        {
          id: "s04",
          title: "Top-Down Map",
          durationInFrames: 54,
          kind: "custom",
          customFile: "shots/s04.tsx",
          transition: "cut",
          sceneGroup: "world_map",
          shotScale: "top_down",
          cameraAngle: "top_down",
          cameraMove: "pan",
          shotRole: "spatial_bridge",
          framingDevice: "overworld_map",
          props: {},
        },
        {
          id: "s05",
          title: "Tea Pouring CU",
          durationInFrames: 60,
          kind: "custom",
          customFile: "shots/s05.tsx",
          transition: "cut",
          sceneGroup: "tea_table",
          shotScale: "closeup",
          cameraAngle: "birds_eye",
          cameraMove: "static",
          shotRole: "detail_insert",
          props: {},
        },
        {
          id: "s06",
          title: "Moon-Gate Pullout",
          durationInFrames: 180,
          kind: "custom",
          customFile: "shots/s06.tsx",
          transition: "pixel_blinds",
          sceneGroup: "courtyard",
          shotScale: "wide",
          cameraAngle: "eye_level",
          cameraMove: "dramatic_pull",
          shotRole: "diegetic_ui_beat",
          framingDevice: "moon_gate",
          props: {},
        },
      ],
    });
    expect(evaluateLongFormShotVarietyGate(rich6).ok).toBe(true);
  });
});

describe("Layer 4, 5 & 6 — videoWorkers snapshot forwarding, primitives, diffusion promptBridge, and skills", () => {
  it("forwards all cinematography, framing, HUD, and scene fields into videoWorkers storyboard.snapshot.json and exports new primitives", async () => {
    const dir = makeTempDir("af-vw-snap-");
    const dataRoot = path.join(dir, "data");
    const cfgPath = writeMinimalDirectorConfig(dir);
    const ws = new VideoWorkspace(dataRoot);
    const proj = ws.createProject({
      id: "vw-snap-proj",
      name: "Snapshot Forward Test",
      category: "music_video",
      fps: 30,
      projectDir: path.join(dir, "proj"),
    });
    ws.updateStoryboard(proj.id, {
      ...proj.storyboard,
      productionTrack: "code_motion",
      worldEngineSpec: {
        sharedModuleName: "memory_world",
        renderMedium: "canvas2d_theater",
        depthLayers: ["sky", "plaza", "foreground foliage"],
        reusableEntities: ["hero_girl", "wooden_door"],
        lightingMode: "Warm amber rim",
        sceneModules: [
          { id: "courtyard", label: "Courtyard", drawRole: "Moon-gate rainy courtyard" },
          { id: "macro_tea", label: "Tea Table", drawRole: "Top-down pouring tea ECU" },
        ],
        cameraPerspectiveRigs: ["side_parallax", "top_down_flat", "frame_within_frame"],
      },
      shots: [
        {
          id: "s01",
          title: "Moon-Gate Tea Finale",
          durationInFrames: 90,
          kind: "custom",
          customFile: "shots/s01.tsx",
          transition: "pixel_blinds",
          sceneGroup: "courtyard",
          place: "Su Courtyard",
          view: "Outside looking in through circular moon-gate",
          shotScale: "extreme_closeup",
          cameraAngle: "top_down",
          cameraMove: "dramatic_pull",
          cameraDirection: {
            shotScale: "extreme_closeup",
            cameraAngle: "top_down",
            focusTarget: "Porcelain teacup rim",
            depthOfField: "shallow",
          },
          shotRole: "diegetic_ui_beat",
          framingDevice: "moon_gate",
          matchCutAxis: "ripple_portal",
          diegeticHudHint: "Atmosphere bar drains from 100% to 0%",
          continuityProps: ["red umbrella", "porcelain cup"],
          colorDirection: { dominantColors: ["#191D3A", "#F4A95B"], colorTemperature: "cool" },
          props: {},
        },
      ],
    });

    await dispatchVideoWorkerBatch({
      repoRoot,
      dataRoot,
      workspace: ws,
      projectId: proj.id,
      roleInstance: "video_shot_coder",
      configPath: cfgPath,
      dryRun: true,
      stageOnDryRun: true,
      tasks: [{ id: "t-s01", shotId: "s01", objective: "Author s01 custom shot" }],
    });

    const runsDir = path.join(dataRoot, "worker-runs");
    const findFile = (root: string, targetName: string): string | undefined => {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const full = path.join(root, entry.name);
        if (entry.isFile() && entry.name === targetName) return full;
        if (entry.isDirectory()) {
          const hit = findFile(full, targetName);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    const snapshotPath = findFile(runsDir, "storyboard.snapshot.json");
    expect(snapshotPath).toBeTruthy();
    const workerDir = path.dirname(path.dirname(snapshotPath!));
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath!, "utf8")) as {
      targetShot: Record<string, unknown>;
    };

    expect(snapshot.targetShot.sceneGroup).toBe("courtyard");
    expect(snapshot.targetShot.place).toBe("Su Courtyard");
    expect(snapshot.targetShot.shotScale).toBe("extreme_closeup");
    expect(snapshot.targetShot.cameraAngle).toBe("top_down");
    expect(snapshot.targetShot.cameraMove).toBe("dramatic_pull");
    expect(snapshot.targetShot.shotRole).toBe("diegetic_ui_beat");
    expect(snapshot.targetShot.framingDevice).toBe("moon_gate");
    expect(snapshot.targetShot.matchCutAxis).toBe("ripple_portal");
    expect(snapshot.targetShot.diegeticHudHint).toContain("Atmosphere bar");
    expect(snapshot.targetShot.continuityProps).toEqual(["red umbrella", "porcelain cup"]);

    const brief = fs.readFileSync(path.join(workerDir, "TASK_BRIEF.md"), "utf8");
    expect(brief).toContain("CinematicFramingMask");
    expect(brief).toContain("DiegeticStoryHud");
    expect(brief).toContain('zoomCurve="exponential"');

    // Primitives exported & cataloged
    expect(typeof ProceduralCamera2D).toBe("function");
    expect(typeof CinematicFramingMask).toBe("function");
    expect(typeof DiegeticStoryHud).toBe("function");
    const catalogNames = new Set(ANIMATION_PRIMITIVES_CATALOG.map((p) => p.name));
    expect(catalogNames.has("CinematicFramingMask")).toBe(true);
    expect(catalogNames.has("DiegeticStoryHud")).toBe(true);
  });

  it("compiles framingDevice, extended angles, scenePalette look, and VisualBibleLock anti-drift into diffusion prompts while keeping code_motion isolated", () => {
    expect(formatShotCinematographyCues({})).toEqual([]);
    const cues = formatShotCinematographyCues({
      cameraAngle: "first_person_pov",
      framingDevice: "moon_gate",
      matchCutAxis: "walk_direction",
    });
    expect(cues).toHaveLength(3);
    expect(cues.join(" ")).toContain("First-person POV");
    expect(cues.join(" ")).toContain("moon-gate");
    expect(cues.join(" ")).toContain("Match-action continuity");

    const baseBoard = {
      title: "Dual Subdomain Bridge Test",
      category: "cinematic_short" as const,
      fps: 30,
      storyBlueprint: {
        premise: "Wanderer crossing rainy town memories",
        centralConflictOrQuestion: "Will they reunite?",
        protagonistOrCarrier: "Scholar in white robe",
        emotionalArc: ["rain", "reunion"],
        turningPoint: "Umbrella left at gate",
        bookendCallback: "Rooftop return",
        scenePalette: [
          {
            sceneId: "su_courtyard",
            name: "Su Courtyard",
            role: "intimate_interior" as const,
            lightingAndPalette: "Warm candle amber inside, cool misty slate rain outside",
            signatureProps: ["oil-paper umbrella", "lotus leaf"],
          },
        ],
      },
      visualBibleLock: {
        locked: true,
        allowUnanchoredT2v: true,
        characterDescription: "Young scholar in white linen robe carrying pipa on back",
        worldStyleNotes: "Translucent watercolor anime cinema with delicate ink linework",
      },
      shots: [
        {
          id: "s01",
          title: "Moon-Gate Encounter",
          durationInFrames: 90,
          kind: "custom" as const,
          customFile: "shots/s01.tsx",
          transition: "scroll_wipe" as const,
          sceneGroup: "su_courtyard",
          shotScale: "wide" as const,
          cameraAngle: "back_silhouette" as const,
          shotRole: "motif_callback" as const,
          framingDevice: "moon_gate" as const,
          matchCutAxis: "prop_shape" as const,
          visualDriver: "diffusion_t2v" as const,
          diffusionStaging: {
            foregroundAnchorProp: "static lotus leaf rim in lower corner",
            minimalMotionActing: true,
          },
          props: {},
        },
      ],
    };

    const diffSpec = storyboardToVideoPromptSpec(
      StoryboardSchema.parse({ ...baseBoard, productionTrack: "diffusion_cinema" }),
    ).spec;
    expect(diffSpec.shots[0]?.action).toContain("Scene look (Su Courtyard):");
    expect(diffSpec.shots[0]?.action).toContain("oil-paper umbrella");
    expect(diffSpec.shots[0]?.action).toContain("Identity lock:");
    expect(diffSpec.shots[0]?.action).toContain("Style lock:");
    expect(diffSpec.shots[0]?.action).toContain("Diffusion staging:");
    expect(diffSpec.shots[0]?.action).toContain("moon-gate");

    const compiledDiff = compilePromptSpec(diffSpec);
    expect(compiledDiff.positivePrompt).toContain("role=motif_callback");
    expect(compiledDiff.positivePrompt).toContain("framing=moon_gate");
    expect(compiledDiff.positivePrompt).toContain("matchCut=prop_shape");

    // code_motion MUST NOT receive diffusionStaging or diffusion T2V identity lock
    const codeSpec = storyboardToVideoPromptSpec(
      StoryboardSchema.parse({
        ...baseBoard,
        productionTrack: "code_motion",
        shots: [{ ...baseBoard.shots[0]!, visualDriver: "code_motion" }],
      }),
    ).spec;
    expect(codeSpec.shots[0]?.action).not.toContain("Diffusion staging:");
    expect(codeSpec.shots[0]?.action).not.toContain("Identity lock:");
    expect(codeSpec.shots[0]?.action).toContain("Scene look (Su Courtyard):");
  });

  it("populates all 4 Director mode rules, updates Visual Reviewer rubric, and preserves all 5 domain skill frontmatters", () => {
    for (const mode of ["ideation", "refine", "storyboard", "plan"] as const) {
      const rules =
        mediaDirectorProfile.buildModeRules?.({ mode, domain: "video", brief: "test" }) ?? "";
      expect(rules.length).toBeGreaterThan(100);
    }
    const storyboardRules =
      mediaDirectorProfile.buildModeRules?.({
        mode: "storyboard",
        domain: "video",
        brief: "test",
      }) ?? "";
    expect(storyboardRules).toContain("DiegeticStoryHud");
    expect(storyboardRules).toContain("scroll_wipe");
    expect(storyboardRules).toContain("pixel_blinds");
    expect(storyboardRules).toContain("subclip_burst");

    const reviewHints = (mediaReviewProfile.evidencePromptHints ?? []).join("\n");
    expect(reviewHints).toContain("15s");
    expect(reviewHints).toContain("CU/ECU");

    const skillFiles = [
      "domains/video/skills/domain/video-director-workflow/SKILL.md",
      "domains/video/skills/domain/video-story-architecture/SKILL.md",
      "domains/video/skills/domain/music-beat-mv/SKILL.md",
      "domains/video/skills/domain/procedural-world-craft/SKILL.md",
      "domains/video/skills/domain/diffusion-video-pipeline/SKILL.md",
    ];
    for (const rel of skillFiles) {
      const text = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      expect(text.startsWith("---\n")).toBe(true);
    }
    expect(
      fs.readFileSync(
        path.join(repoRoot, "domains/video/skills/domain/video-director-workflow/SKILL.md"),
        "utf8",
      ),
    ).toContain("DiegeticStoryHud");
    expect(
      fs.readFileSync(
        path.join(repoRoot, "domains/video/skills/domain/procedural-world-craft/SKILL.md"),
        "utf8",
      ),
    ).toContain("CinematicFramingMask");
    expect(
      fs.readFileSync(
        path.join(repoRoot, "domains/video/skills/domain/diffusion-video-pipeline/SKILL.md"),
        "utf8",
      ),
    ).toContain("subclip_burst");
  });
});
