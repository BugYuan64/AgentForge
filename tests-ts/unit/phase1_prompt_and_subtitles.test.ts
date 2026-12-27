import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateDeterministicWav,
  syncAudioTimeline,
  type TtsProvider,
} from "../../domains/video/src/shared/audio.js";
import { StoryboardSchema } from "../../domains/video/src/shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../domains/video/src/shared/directorAdvisories.js";
import { buildDefaultPluginRegistry } from "../../domains/video/src/shared/pluginRegistry.js";
import { compilePromptBlueprint } from "../../domains/video/src/shared/promptCompiler/index.js";
import {
  executeReferenceGenerationNode,
  importReference,
} from "../../domains/video/src/shared/reference.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { collectAudioClips } from "../../domains/video/src/video-code/renderer.js";
import { prepareIsolatedWorkerBundle } from "../../domains/video/src/workers/injector.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, "vc-phase1-"));
  tempDirs.push(dir);
  return dir;
}

function makeSolidPng(outPath: string, color = "0x334455"): void {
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

describe("Phase 1 — Prompt Compiler & Reference Fixes", () => {
  it("renders all StyleBible fields and new reference roles in both tracks without cross-leak", () => {
    const styleBible = {
      worldMedium: "Painted cel gouache on heavy cotton paper",
      palette: ["#1F242B", "#E4C58D", "#9B3D2E"],
      semanticColorPairs: {
        truth: ["#F0D28A", "#C48A3B"] as [string, string],
        danger: "#A8322D",
      },
      typographyVoice: "Carved serif inscriptions",
      recurringSymbols: ["cracked seal", "brass lantern"],
      entityTruths: [
        {
          id: "hero",
          description: "Traveller in weathered blue cloak",
          forbiddenEffects: ["neon wings"],
        },
        { id: "lantern", description: "Hexagonal tarnished brass lantern", forbiddenEffects: [] },
      ],
    };

    const staticOut = compilePromptBlueprint(
      {
        track: "static_visual",
        subjectTruth: "Traveller standing on a misty bridge holding a lantern",
        textPolicy: "no_text_in_image",
        referenceImages: [
          { styleAnchorId: "ceramic-orbit", role: "prop_sheet", label: "Brass lantern sheet" },
          { styleAnchorId: "ink-ridge", role: "texture_anchor", label: "Cotton paper grain" },
          { styleAnchorId: "amber-scope", role: "pacing_video", label: "Slow dolly cadence" },
        ],
        targetModelMode: "image_t2i",
      },
      { repoRoot, styleBible },
    );
    expect(staticOut.prompt).toContain("Painted cel gouache on heavy cotton paper");
    expect(staticOut.prompt).toContain("truth=#F0D28A->#C48A3B");
    expect(staticOut.prompt).toContain("danger=#A8322D");
    expect(staticOut.prompt).toContain("Carved serif inscriptions");
    expect(staticOut.prompt).toContain("cracked seal, brass lantern");
    expect(staticOut.prompt).toContain("PROP SHEET");
    expect(staticOut.prompt).toContain("TEXTURE ANCHOR");
    expect(staticOut.prompt).toContain("PACING VIDEO REFERENCE");
    expect(staticOut.metadata.hasAntiLeakageClause).toBe(true);

    const motionOut = compilePromptBlueprint(
      {
        track: "cinematic_motion",
        title: "Bridge Watch",
        totalDurationSec: 3,
        styleSkin: "cinematic_realism",
        entityBoundaries: [
          {
            id: "hero",
            label: "Traveller",
            noBodyEffects: false,
            allowedTriggerSources: ["lantern flame"],
          },
        ],
        segments: [
          {
            timeRange: "0.0-3.0s",
            cameraRule: "Slow dolly-in on locked horizon",
            actionAndImpact:
              "Traveller lifts the brass lantern into fog; 构图2 保持左重右轻，地图3 仅作背景参考",
          },
        ],
        targetModelMode: "remotion_code",
      },
      { repoRoot, styleBible },
    );
    expect(motionOut.prompt).toContain("目标总时长：3 秒");
    expect(motionOut.prompt).toContain(
      "风格圣经·世界媒介：Painted cel gouache on heavy cotton paper",
    );
    expect(motionOut.prompt).toContain("风格圣经·语义色对：truth=#F0D28A→#C48A3B、danger=#A8322D");
    expect(motionOut.prompt).toContain("风格圣经·字体气质：Carved serif inscriptions");
    expect(motionOut.prompt).toContain("风格圣经·复现符号：cracked seal、brass lantern");
    expect(motionOut.prompt).toContain("目标模型适配【remotion_code】");
    // Merged hero entityTruth + entityBoundary once; no negative phrasing "全身无常驻特效：否"
    expect(motionOut.prompt.match(/Traveller（hero）/g)).toHaveLength(1);
    expect(motionOut.prompt).not.toContain("全身无常驻特效：否");
    // Lantern without entityBoundary does NOT force "全身无常驻特效：是"
    expect(motionOut.prompt).toContain("- lantern：实体真值：Hexagonal tarnished brass lantern");
    expect(motionOut.prompt).not.toContain("全身无常驻特效：是");
    // Calm shot without impactMacro does NOT trigger MISSING_ENVIRONMENT_FEEDBACK
    expect(motionOut.lintIssues.some((i) => i.code === "MISSING_ENVIRONMENT_FEEDBACK")).toBe(false);
    // Compound Chinese nouns (构图2 / 地图3) do NOT trigger bare image shorthand warnings
    expect(motionOut.lintIssues.some((i) => i.code === "BARE_IMAGE_INDEX_SHORTHAND")).toBe(false);
  });

  it("validates segment timing, catches Chinese numeral / English bare refs, and preserves critical constraints under truncation", () => {
    const out = compilePromptBlueprint(
      {
        track: "cinematic_motion",
        title: "Timing & Truncation",
        totalDurationSec: 8,
        styleSkin: "cinematic_realism",
        sceneLock: "CRITICAL_SCENE_LOCK_MARKER rain-soaked alley with sodium lamp",
        tensionI2vPatternId: "fast-slow-fast-3s",
        referenceImages: [
          { styleAnchorId: "ink-ridge", role: "first_frame", label: "REF_FIRST_MARKER" },
        ],
        segments: [
          {
            timeRange: "0.0-2.0s",
            cameraRule: "Hold on 图三 and image 2",
            actionAndImpact: "Hero steps forward",
            impactMacro: "light",
          },
          {
            timeRange: "1.5-4.0s",
            cameraRule: "Pan right",
            actionAndImpact: "Overlapping beat",
          },
          {
            timeRange: "5.0-6.0s",
            cameraRule: "Whip left",
            actionAndImpact: "Gap beat",
          },
        ],
        targetModelMode: "first_last_frame",
      },
      { repoRoot },
    );

    const codes = new Set(out.lintIssues.map((i) => i.code));
    expect(codes.has("SEGMENT_TIME_OVERLAP")).toBe(true);
    expect(codes.has("SEGMENT_TIME_GAP")).toBe(true);
    expect(codes.has("DURATION_MISMATCH")).toBe(true);
    expect(codes.has("TENSION_PATTERN_DURATION_MISMATCH")).toBe(true);
    expect(codes.has("MISSING_ENVIRONMENT_FEEDBACK")).toBe(true);
    expect(codes.has("BARE_IMAGE_INDEX_SHORTHAND")).toBe(true);

    // Oversized segments should drop static boilerplate catalogs BEFORE sceneLock & referenceImages
    const longSegments = Array.from({ length: 12 }, (_, idx) => ({
      timeRange: `${idx}.0-${idx + 1}.0s`,
      cameraRule: `Camera rule ${idx} ${"A".repeat(260)}`,
      actionAndImpact: `Action detail ${idx} ${"B".repeat(320)}`,
      environmentFeedback: `Feedback ${idx} ${"C".repeat(220)}`,
    }));
    const truncated = compilePromptBlueprint(
      {
        track: "cinematic_motion",
        totalDurationSec: 12,
        styleSkin: "cinematic_realism",
        includeActionPackCatalogs: true,
        sceneLock: "CRITICAL_SCENE_LOCK_SURVIVES",
        referenceImages: [
          { styleAnchorId: "ink-ridge", role: "first_frame", label: "CRITICAL_REF_SURVIVES" },
        ],
        segments: longSegments,
        targetModelMode: "first_last_frame",
      },
      { repoRoot },
    );
    expect(truncated.prompt.length).toBeLessThanOrEqual(8000);
    expect(truncated.prompt).toContain("CRITICAL_SCENE_LOCK_SURVIVES");
    expect(truncated.prompt).toContain("CRITICAL_REF_SURVIVES");
    expect(truncated.prompt).not.toContain("环境反馈词典（按镜头选用）");
  });

  it("merges inheritProjectReferences before compiling and blocks severity=error lint issues unless overridden", async () => {
    const dataRoot = makeTempRoot();
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "ref-merge", name: "Ref Merge", templateId: "tpl-motion-poster" });
    const imgA = path.join(dataRoot, "a.png");
    const imgB = path.join(dataRoot, "b.png");
    makeSolidPng(imgA, "0x112233");
    makeSolidPng(imgB, "0x445566");

    importReference(ws, "ref-merge", {
      scope: "project",
      sourcePath: imgA,
      role: "style_reference",
      notes: "Global style anchor",
    });

    const registry = buildDefaultPluginRegistry(repoRoot);
    const shotId = ws.loadProject("ref-merge").storyboard.shots[0]!.id;

    // Inherited project ref should be included inside compiled prompt AND warned if request-level referenceImages ignored
    const delegation = await executeReferenceGenerationNode(ws, registry, "ref-merge", {
      shotId,
      providerId: "external-brain-image-gen",
      inheritProjectReferences: true,
      referenceImages: [{ sourcePath: imgB, role: "identity_truth" }],
      blueprint: {
        track: "static_visual",
        subjectTruth: "Ancient stone sundial in courtyard",
        textPolicy: "no_text_in_image",
        targetModelMode: "image_t2i",
      },
    });
    expect(delegation.status).toBe("delegate_to_brain");
    if (delegation.status === "delegate_to_brain") {
      expect(String(delegation.request.prompt)).toContain("STYLE REFERENCE");
      expect(String(delegation.request.prompt)).toContain("Anti-leakage:");
      expect(
        delegation.lintIssues?.some((i) => i.code === "REQUEST_REFERENCE_IMAGES_IGNORED"),
      ).toBe(true);
    }

    // Conflicting edit_target roles must fail by default and succeed only with allowLintErrors=true
    await expect(
      executeReferenceGenerationNode(ws, registry, "ref-merge", {
        shotId,
        providerId: "external-brain-image-gen",
        blueprint: {
          track: "static_visual",
          subjectTruth: "Test conflict",
          textPolicy: "no_text_in_image",
          referenceImages: [
            { sourcePath: imgA, role: "edit_target", label: "Target A" },
            { sourcePath: imgB, role: "edit_target", label: "Target B" },
          ],
          targetModelMode: "image_edit",
        },
      }),
    ).rejects.toThrow(/CONFLICTING_REFERENCE_ROLES/);

    const overridden = await executeReferenceGenerationNode(ws, registry, "ref-merge", {
      shotId,
      providerId: "external-brain-image-gen",
      allowLintErrors: true,
      blueprint: {
        track: "static_visual",
        subjectTruth: "Test conflict override",
        textPolicy: "no_text_in_image",
        referenceImages: [
          { sourcePath: imgA, role: "edit_target", label: "Target A" },
          { sourcePath: imgB, role: "edit_target", label: "Target B" },
        ],
        targetModelMode: "image_edit",
      },
    });
    expect(overridden.status).toBe("delegate_to_brain");
  });
});

describe("Phase 1 — Silent Breathing Shots, Enlarged Subtitles, Impact Profile & Snapshot", () => {
  it("supports subtitlePolicy=hidden as completely silent breathing beats in syncAudioTimeline, collectAudioClips, and advisories", async () => {
    const dataRoot = makeTempRoot();
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "silent-p1", name: "Silent P1", templateId: "tpl-motion-poster" });

    const bgmPath = path.join(dataRoot, "bgm.wav");
    const voicePath = path.join(dataRoot, "voice.wav");
    fs.writeFileSync(bgmPath, generateDeterministicWav({ durationSec: 12 }));
    fs.writeFileSync(voicePath, generateDeterministicWav({ durationSec: 2 }));
    ws.registerAssetFromFile("silent-p1", bgmPath, { id: "bgm-1", kind: "audio", durationSec: 12 });
    ws.registerAssetFromFile("silent-p1", voicePath, {
      id: "old-vo",
      kind: "audio",
      durationSec: 2,
    });

    const sb = StoryboardSchema.parse({
      title: "Breathing Film",
      category: "cinematic_short",
      fps: 30,
      width: 1080,
      height: 1920,
      timingMode: "music_beats",
      themeOverrides: { accent: "#E9BA68" },
      backgroundAudioAssetId: "bgm-1",
      subtitleStyle: { mode: "cinema_clean", fontSize: 46 },
      styleBible: { worldMedium: "Oil wash" },
      shots: [
        {
          id: "shot-hook",
          kind: "custom",
          customFile: "shots/shot-hook.tsx",
          title: "Cold Open",
          durationInFrames: 90,
          beatIntent: "hook",
          shotScale: "extreme_wide",
          narrationText: "一切从寂静开始。",
          subtitle: "一切从寂静开始",
          transition: "cut",
          impactProfile: {
            energy: 4,
            cameraPreset: "slow_push",
            atmospherePreset: "dust_motes",
            letterbox: true,
          },
        },
        {
          id: "shot-silence",
          kind: "custom",
          customFile: "shots/shot-silence.tsx",
          title: "Silent Vista",
          durationInFrames: 240,
          beatIntent: "breathe",
          shotScale: "wide",
          subtitlePolicy: "hidden",
          audioAssetId: "old-vo",
          narrationText: "这里不应合成人声或字幕。",
          subtitle: "这里不应显示",
          transition: "cut",
          impactProfile: {
            energy: 2,
            cameraPreset: "still_breathe",
            atmospherePreset: "film_grain",
          },
        },
      ],
    });
    expect(() =>
      StoryboardSchema.parse({ ...sb, subtitleStyle: { mode: "cinema_clean", fontSize: 109 } }),
    ).toThrow();
    ws.updateStoryboard("silent-p1", sb, ws.loadProject("silent-p1").revision);

    const ttsCalls: string[] = [];
    const spyTts: TtsProvider = {
      name: "spy",
      async synthesize(text) {
        ttsCalls.push(text);
        return { wavBuffer: generateDeterministicWav({ durationSec: 1.5 }), durationSec: 1.5 };
      },
    };
    const synced = await syncAudioTimeline(ws, "silent-p1", {
      ttsProvider: spyTts,
      generateCaptions: true,
      generateSubtitleCues: true,
    });
    // Only shot-hook should be synthesized; shot-silence MUST skip TTS, captions, cues, and keep 240 frames
    expect(ttsCalls).toEqual(["一切从寂静开始。"]);
    const silentShot = synced.project.storyboard.shots.find((s) => s.id === "shot-silence")!;
    expect(silentShot.durationInFrames).toBe(240);
    expect(silentShot.captionAssetId).toBeUndefined();
    expect(silentShot.subtitleCues).toBeUndefined();

    // collectAudioClips MUST suppress pre-existing narration audioAssetId on hidden shots while keeping BGM
    const clips = collectAudioClips(synced.project);
    expect(clips.some((c) => c.kind === "narration" && c.assetId === "old-vo")).toBe(false);
    expect(clips.some((c) => c.kind === "bgm" && c.assetId === "bgm-1")).toBe(true);
    const singleSilentClips = collectAudioClips(synced.project, silentShot);
    expect(singleSilentClips).toEqual([]);

    // Advisories: silent breathing shot >6s must NOT trigger long_static_hold; portrait caption >16 CJK chars triggers warning
    const advisories = analyzeStoryboardDirection({
      ...synced.project.storyboard,
      shots: [
        {
          ...synced.project.storyboard.shots[0]!,
          subtitleCues: undefined,
          subtitle: "竖屏环境下超过十六个汉字的电影字幕测试",
        },
        { ...silentShot, subtitle: "隐藏字幕即使很长也不应该触发警告提示超出长度限制哦哦哦" },
      ],
    });
    expect(
      advisories.some((a) => a.code === "long_static_hold" && a.shotIds.includes("shot-silence")),
    ).toBe(false);
    expect(
      advisories.some((a) => a.code === "long_cinema_subtitle" && a.shotIds.includes("shot-hook")),
    ).toBe(true);
    expect(
      advisories.some(
        (a) => a.code === "long_cinema_subtitle" && a.shotIds.includes("shot-silence"),
      ),
    ).toBe(false);

    // Dense 8-shot narrative with zero breathing beats triggers missing_visual_breathing_beat
    const denseBoard = StoryboardSchema.parse({
      title: "Dense",
      category: "narrative_story",
      fps: 30,
      styleBible: { worldMedium: "Ink" },
      shots: Array.from({ length: 8 }, (_, idx) => ({
        id: `d-${idx + 1}`,
        kind: "custom",
        customFile: `shots/d-${idx + 1}.tsx`,
        title: `D${idx + 1}`,
        durationInFrames: idx % 2 === 0 ? 75 : 95,
        shotScale: idx % 2 === 0 ? "wide" : "closeup",
        beatIntent: idx === 0 ? "hook" : "escalation",
        subtitle: "短字幕",
        transition: "cut",
      })),
    });
    expect(
      analyzeStoryboardDirection(denseBoard).some(
        (a) => a.code === "missing_visual_breathing_beat",
      ),
    ).toBe(true);

    // Worker snapshot includes themeOverrides, timingMode, and backgroundAudio metadata
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot,
      dataRoot,
      runId: "run-p1-snap",
      role: "director",
      projectId: "silent-p1",
      project: synced.project,
      skills: [],
      taskBrief: "Review storyboard snapshot.",
    });
    const snap = JSON.parse(fs.readFileSync(bundle.snapshotPath!, "utf8"));
    expect(snap.themeOverrides).toEqual({ accent: "#E9BA68" });
    expect(snap.timingMode).toBe("music_beats");
    expect(snap.backgroundAudioAssetId).toBe("bgm-1");
  });
});
