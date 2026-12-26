import {
  computeShotTimeline,
  type Shot,
  type Storyboard,
  type SubtitleCue,
  type VisualBibleLock,
} from "./contracts/project.js";
import { stripSubtitleMarkup } from "./contracts/subtitleMarkup.js";

export interface DirectorAdvisory {
  code:
    | "monotonous_shot_scale"
    | "long_static_hold"
    | "long_cinema_subtitle"
    | "missing_opening_hook"
    | "weak_opening_plan"
    | "robotic_uniform_durations"
    | "code_video_plate_overuse"
    | "missing_story_blueprint"
    | "missing_world_engine_spec"
    | "missing_causal_handoff"
    | "beat_cut_misaligned"
    | "transition_overlap_shifts_beat_cuts"
    | "missing_visual_world_bible"
    | "visual_bible_unlocked"
    | "missing_visual_breathing_beat"
    | "missing_scene_reference"
    | "zoom_cut_same_place_view"
    | "continuity_prop_drift"
    | "repeated_transition_in_narrative"
    | "narration_rate_exceeds_budget"
    | "thin_scene_detail"
    | "flat_color_script"
    | "monotonous_camera_angle"
    | "flat_energy_curve"
    | "diffusion_duration_out_of_provider_range"
    | "diffusion_missing_required_anchor"
    | "diffusion_provider_unavailable_fallback"
    | "diffusion_native_audio_unmixed"
    | "diffusion_text_in_frame_conflict";
  severity: "warning" | "suggestion";
  shotIds: string[];
  message: string;
  suggestedFix: string;
}

const storyBlueprintCategories = new Set(["narrative_story", "cinematic_short", "music_video"]);
const narrativeCategories = new Set([...storyBlueprintCategories, "cultural_explainer"]);
const templateCardCategories = new Set(["ui_demo", "data_viz", "motion_poster", "marketing_batch"]);
const breathingBeatIntents = new Set(["freeze", "breathe", "silence", "montage"]);
const sceneReferenceCategories = new Set([
  ...narrativeCategories,
  "product_promo",
  "motion_poster",
  "marketing_batch",
]);
const cjkCharacter = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const latinCharacter = /\p{Script=Latin}/u;
const latinWord = /\p{Script=Latin}+(?:['’-]\p{Script=Latin}+)*/gu;
const closeScales = new Set(["closeup", "extreme_closeup"]);
const wideScales = new Set(["wide", "extreme_wide"]);
const isDiffusionShot = (shot: Shot) => Boolean(shot.visualDriver?.startsWith("diffusion_"));
const isCodeMotionShot = (shot: Shot, storyboard: Storyboard) =>
  shot.visualDriver === "code_only" ||
  shot.visualDriver === "code_motion" ||
  (storyboard.productionTrack === "code_motion" &&
    !isDiffusionShot(shot) &&
    shot.visualDriver !== "reference_guided_code");
const openingTitleMetadata = /\b\d{2,3}\s*bpm\b|扩散版|代码版|diffusion\s*v\d|render\s*test/i;
const diffusionTextInFrame =
  /(?:画面内文字|画面里写|生成文字|render text|exact text|baked[- ]in (?:text|caption|title)|in[- ]frame text)/i;

function cueText(cue: SubtitleCue): string {
  const text = cue.spans?.map((span) => span.text).join("") ?? cue.text ?? "";
  return stripSubtitleMarkup(text).trim();
}

function hasSubtitleContent(shot: Shot): boolean {
  if (shot.captionAssetId) return true;
  return (
    shot.subtitleCues?.some(
      (cue) =>
        cue.startFrame < shot.durationInFrames &&
        cue.endFrame > cue.startFrame &&
        cueText(cue).length > 0,
    ) ?? Boolean(stripSubtitleMarkup(shot.subtitle ?? "").trim())
  );
}

function hasSubtitleProgression(cues: SubtitleCue[] | undefined, duration: number): boolean {
  let first: { startFrame: number; text: string } | undefined;
  for (const cue of cues ?? []) {
    if (cue.startFrame >= duration || cue.endFrame <= cue.startFrame) continue;
    const text = cueText(cue);
    if (!text) continue;
    if (!first) first = { startFrame: cue.startFrame, text };
    else if (cue.startFrame !== first.startFrame && text !== first.text) return true;
  }
  return false;
}

function isLongCinemaSubtitle(text: string, isPortrait: boolean): boolean {
  const cjkLength = text.match(cjkCharacter)?.length ?? 0;
  const maxCjk = isPortrait ? 12 : 14;
  const maxLatin = isPortrait ? 38 : 55;
  return (
    cjkLength > maxCjk || (latinCharacter.test(text) && [...text].length - cjkLength > maxLatin)
  );
}

function effectiveShotScale(shot: Shot) {
  return shot.cameraDirection?.shotScale ?? shot.shotScale;
}

function effectiveCameraAngle(shot: Shot) {
  return shot.cameraDirection?.cameraAngle ?? shot.cameraAngle;
}

function* consecutiveRuns(shots: Shot[], getValue: (shot: Shot) => string | undefined) {
  for (let start = 0; start < shots.length; ) {
    const value = getValue(shots[start]!);
    let end = start + 1;
    while (end < shots.length && getValue(shots[end]!) === value) end++;
    if (value) yield { start, end, value };
    start = end;
  }
}

function normalizeLabel(value?: string): string {
  return value?.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase() ?? "";
}

function isZoomCut(previous: Shot, shot: Shot): boolean {
  const from = effectiveShotScale(previous);
  const to = effectiveShotScale(shot);
  if (!from || !to || from === to) return false;
  if (closeScales.has(from) && wideScales.has(to)) return false;
  if (wideScales.has(from) && closeScales.has(to)) return false;
  const place = normalizeLabel(shot.place);
  const view = normalizeLabel(shot.view);
  if (!place || !view) return false;
  return place === normalizeLabel(previous.place) && view === normalizeLabel(previous.view);
}

function averageShotDuration(shots: Shot[]): number {
  return shots.reduce((sum, shot) => sum + shot.durationInFrames, 0) / shots.length;
}

function exceedsNarrationBudget(shot: Shot, fps: number): boolean {
  if (!shot.narrationText) return false;
  const text = stripSubtitleMarkup(shot.narrationText).normalize();
  const characters = text.match(cjkCharacter)?.length ?? 0;
  const words = text.match(latinWord)?.length ?? 0;
  return (
    (characters * fps) / shot.durationInFrames > 5.2 || (words * fps) / shot.durationInFrames > 3
  );
}

export function analyzeStoryboardDirection(
  storyboard: Storyboard,
  options?: {
    projectReferences?: ReadonlyArray<{
      id: string;
      scope?: string;
      shotId?: string;
      mediaKind?: string;
      role?: string;
    }>;
    videoProviders?: ReadonlyArray<{
      id: string;
      enabled: boolean;
      modes: readonly string[];
      durationRangeSec?: readonly [number, number];
      supportsNativeAudio?: boolean;
    }>;
    enableCompositionAudio?: boolean;
    visualBibleLock?: VisualBibleLock;
  },
): DirectorAdvisory[] {
  const { shots, fps, width, height, openingPlan, beatFrames, musicSections } = storyboard;
  const { projectReferences: references, videoProviders } = options ?? {};
  const imageReferences = references?.filter(
    ({ mediaKind }) => mediaKind === undefined || mediaKind === "image",
  );
  const compositionAudioEnabled =
    options?.enableCompositionAudio ?? storyboard.enableCompositionAudio;
  const isPortrait = height > width;
  const advisories: DirectorAdvisory[] = [];
  const narrative = narrativeCategories.has(storyboard.category);
  const musicVideo = storyboard.category === "music_video";
  const beatSynced = storyboard.timingMode === "music_beats" || musicVideo;
  const timedOpening = musicVideo || openingPlan !== undefined;
  const openingFrames = fps * (timedOpening ? 3 : 6);
  const timeline = computeShotTimeline(storyboard);
  const shotIds = shots.map(({ id }) => id);
  const scaleFix = "Alternate wide establishing shots with closeups for stronger scale contrast.";

  for (const { start, end, value: scale } of consecutiveRuns(shots, effectiveShotScale)) {
    if (end - start >= 4) {
      advisories.push({
        code: "monotonous_shot_scale",
        severity: "suggestion",
        shotIds: shotIds.slice(start, end),
        message: `${end - start} consecutive shots use the ${scale} shot scale.`,
        suggestedFix: scaleFix,
      });
    }
  }

  if (narrative && shots.length >= 5 && shots.every((shot) => !effectiveShotScale(shot))) {
    advisories.push({
      code: "monotonous_shot_scale",
      severity: "warning",
      shotIds,
      message: "The storyboard leaves shot scale unspecified throughout.",
      suggestedFix: `Specify shotScale for each beat. ${scaleFix}`,
    });
  }

  if (narrative) {
    for (const { start, end, value: transition } of consecutiveRuns(
      shots,
      (shot) => shot.transition,
    )) {
      if (transition === "cut" || end - start < 3) continue;
      advisories.push({
        code: "repeated_transition_in_narrative",
        severity: "suggestion",
        shotIds: shotIds.slice(start, end),
        message: `${end - start} consecutive shots use the ${transition} transition.`,
        suggestedFix: "Use cuts between beats and reserve this transition for a narrative change.",
      });
    }
  }

  const propsByScene = new Map<string, Set<string>>();
  for (const [index, shot] of shots.entries()) {
    const previous = shots[index - 1];
    if (previous && isZoomCut(previous, shot)) {
      advisories.push({
        code: "zoom_cut_same_place_view",
        severity: "warning",
        shotIds: [previous.id, shot.id],
        message: "Adjacent shots change scale while keeping the same place and view.",
        suggestedFix: "Change the camera angle or cut between a wide shot and a closeup.",
      });
    }

    const scene = shot.sceneGroup?.trim();
    if (scene) {
      const current = new Set(shot.continuityProps?.map(normalizeLabel).filter(Boolean));
      const last = propsByScene.get(scene);
      const dropped = last ? [...last].filter((prop) => !current.has(prop)) : [];
      propsByScene.set(scene, current);
      if (dropped.length) {
        advisories.push({
          code: "continuity_prop_drift",
          severity: "suggestion",
          shotIds: [shot.id],
          message: `Missing continuity props in ${scene}: ${dropped.join(", ")}.`,
          suggestedFix: "Carry the props into this shot or show how they leave the scene.",
        });
      }
    }

    if (exceedsNarrationBudget(shot, fps)) {
      advisories.push({
        code: "narration_rate_exceeds_budget",
        severity: "warning",
        shotIds: [shot.id],
        message: "Narration exceeds 5.2 CJK characters or 3 Latin words per second.",
        suggestedFix: "Shorten the narration or give this shot more time.",
      });
    }

    const isSilentBreathing =
      shot.subtitlePolicy === "hidden" ||
      (shot.beatIntent !== undefined && breathingBeatIntents.has(shot.beatIntent));
    const effectiveMode =
      shot.subtitlePolicy === "hidden"
        ? "hidden"
        : (shot.subtitleStyleOverride?.mode ?? storyboard.subtitleStyle?.mode);
    const diffusionShot = isDiffusionShot(shot);
    const codeMotionShot = isCodeMotionShot(shot, storyboard);
    const hasInternalPhases = (shot.internalPhases?.length ?? 0) >= 2;
    const deliberateLongRhythm =
      shot.rhythmIntent === "breath_hold" ||
      shot.rhythmIntent === "narrative_flow" ||
      shot.rhythmIntent === "resolution";
    const hasMotivatedMove =
      (shot.cameraMove !== undefined && shot.cameraMove !== "static") ||
      (shot.cameraDirection?.cameraMove !== undefined &&
        shot.cameraDirection.cameraMove !== "static");
    const hasDiffusionMotion = diffusionShot && hasMotivatedMove;
    if (
      shot.durationInFrames > fps * 6 &&
      !isSilentBreathing &&
      !hasInternalPhases &&
      !(deliberateLongRhythm && (codeMotionShot || hasMotivatedMove)) &&
      !hasSubtitleProgression(shot.subtitleCues, shot.durationInFrames) &&
      (!hasDiffusionMotion ||
        (effectiveMode !== "hidden" && hasSubtitleContent(shot)) ||
        stripSubtitleMarkup(shot.narrationText ?? "").trim().length > 0)
    ) {
      advisories.push({
        code: "long_static_hold",
        severity: "suggestion",
        shotIds: [shot.id],
        message:
          "This shot holds for over six seconds without declared internalPhases, motivated camera motion, or subtitle progression.",
        suggestedFix:
          "Add >=2 internalPhases (enter -> develop -> climax -> exit), declare rhythmIntent='breath_hold'|'narrative_flow' with active motion, or mark subtitlePolicy='hidden' for an intentional silent hold.",
      });
    }
    if (effectiveMode === "cinema_clean") {
      const captions = shot.subtitleCues?.map(cueText) ?? [
        stripSubtitleMarkup(shot.subtitle ?? "").trim(),
      ];
      if (captions.some((text) => isLongCinemaSubtitle(text, isPortrait))) {
        advisories.push({
          code: "long_cinema_subtitle",
          severity: "warning",
          shotIds: [shot.id],
          message: "A cinema-clean caption exceeds the recommended reading length.",
          suggestedFix: isPortrait
            ? "Split long copy into short, single-line phrases. Aim for 2–12 characters in portrait CJK captions."
            : "Split long copy into short, single-line phrases. Aim for 2–14 characters in CJK captions.",
        });
      }
    }

    if (!diffusionShot) continue;

    if (shot.visualDriver === "diffusion_i2v" || shot.visualDriver === "diffusion_first_last") {
      const requiresClosingAnchor = shot.visualDriver === "diffusion_first_last";
      const shotImages = imageReferences?.filter(
        (ref) => ref.shotId === shot.id && (ref.scope === "shot" || ref.scope === undefined),
      );
      const hasOpeningAnchor =
        (shot.referenceId &&
          (!imageReferences || imageReferences.some(({ id }) => id === shot.referenceId))) ||
        shotImages?.some(
          (ref) =>
            !requiresClosingAnchor || (ref.role !== "last_frame" && ref.id !== shot.endReferenceId),
        );
      const hasClosingAnchor =
        !requiresClosingAnchor ||
        Boolean(shot.endReferenceId) ||
        shotImages?.some((ref) => ref.role === "last_frame");
      if (!hasOpeningAnchor || !hasClosingAnchor) {
        advisories.push({
          code: "diffusion_missing_required_anchor",
          severity: "warning",
          shotIds: [shot.id],
          message: requiresClosingAnchor
            ? "First/last-frame diffusion requires opening and closing image anchors."
            : "Image-to-video diffusion requires an opening image anchor.",
          suggestedFix: requiresClosingAnchor
            ? "Set referenceId and endReferenceId or attach opening and last_frame images to the shot."
            : "Set referenceId or attach an opening image to the shot.",
        });
      }
    }

    if (
      [shot.subtitle, shot.metaPrompt, shot.notes].some((text) =>
        diffusionTextInFrame.test(text ?? ""),
      )
    ) {
      advisories.push({
        code: "diffusion_text_in_frame_conflict",
        severity: "suggestion",
        shotIds: [shot.id],
        message: "This diffusion shot requests exact lettering inside the generated clip.",
        suggestedFix: "Keep titles and captions in a Remotion overlay.",
      });
    }

    const mode = shot.visualDriver?.slice("diffusion_".length);
    if (!videoProviders || !mode) continue;

    const compatibleProviders = videoProviders.filter(
      ({ enabled, modes }) => enabled && modes.includes(mode),
    );
    const durationSec = shot.durationInFrames / fps;
    if (compatibleProviders.length === 0) {
      advisories.push({
        code: "diffusion_provider_unavailable_fallback",
        severity: "warning",
        shotIds: [shot.id],
        message: `No enabled video provider supports ${mode}. Request user approval (Option B) to enable a diffusion provider or switch productionTrack to 'code_motion'.`,
        suggestedFix: `Check which video providers support ${mode} before requesting approval.`,
      });
    } else if (
      compatibleProviders.every(({ durationRangeSec }) => {
        if (!durationRangeSec) return false;
        const [min, max] = durationRangeSec;
        return durationSec < min || durationSec > max;
      })
    ) {
      const allTooShort = compatibleProviders.every(
        ({ durationRangeSec }) =>
          durationRangeSec !== undefined && durationSec < durationRangeSec[0],
      );
      advisories.push({
        code: "diffusion_duration_out_of_provider_range",
        severity: "warning",
        shotIds: [shot.id],
        message: `The ${durationSec.toFixed(2)}s shot falls outside the single-clip duration range of enabled ${mode} providers.`,
        suggestedFix: allTooShort
          ? "Set diffusionExecutionMode='subclip_burst': generate one 5-6s dynamic clip and carve multiple 1-2s bursts via asset_manage(trim_video) + speed_ramp_video."
          : "Set diffusionExecutionMode='chained_extension' via media_produce(action='extend_clip') to stitch a seamless 8-12s long hold, or use asset_manage(speed_ramp_video, speedPreset='ambient_slowmo').",
      });
    }

    if (
      compositionAudioEnabled !== true &&
      compatibleProviders.some(({ supportsNativeAudio }) => supportsNativeAudio === true)
    ) {
      advisories.push({
        code: "diffusion_native_audio_unmixed",
        severity: "suggestion",
        shotIds: [shot.id],
        message: `An enabled ${mode} provider can generate native audio, and composition audio is off.`,
        suggestedFix:
          "Enable composition audio to mix the clip or explicitly mute its native audio.",
      });
    }
  }

  if ((narrative || timedOpening) && shots.length >= 3) {
    const opening = timeline.filter(({ startFrame }) => startFrame < openingFrames);
    if (!opening.some(({ shot }) => shot.beatIntent === "hook")) {
      advisories.push({
        code: "missing_opening_hook",
        severity: "warning",
        shotIds: opening.map(({ shot }) => shot.id),
        message: timedOpening
          ? "No shot starts with a hook beat in the first three seconds."
          : "No shot starts with a hook beat in the first six seconds.",
        suggestedFix: timedOpening
          ? "Start a cold-open visual hook before 3s and tag it with the hook beat intent."
          : "Stage a 3–6 second cold-open visual hook and tag it with the hook beat intent.",
      });
    }
  }

  const firstShot = shots[0];
  const openingFindings: string[] = [];
  if (openingPlan) {
    if (openingPlan.firstReadableFrame > Math.round(fps * 0.5)) {
      openingFindings.push("The opening focal subject becomes readable after 0.5s.");
    }
    if (
      openingPlan.openingBeatHitFrame !== undefined &&
      openingPlan.openingBeatHitFrame > Math.round(fps * 1.5)
    ) {
      openingFindings.push("The opening beat hit lands after 1.5s.");
    }
  }
  if (
    openingPlan?.titlePolicy !== "none" &&
    [storyboard.title, firstShot?.title, firstShot?.subtitle].some((text) =>
      openingTitleMetadata.test(text ?? ""),
    )
  ) {
    openingFindings.push("The opening title or subtitle contains production metadata.");
  }
  if (openingFindings.length > 0) {
    advisories.push({
      code: "weak_opening_plan",
      severity: "warning",
      shotIds: firstShot ? [firstShot.id] : [],
      message: openingFindings.join(" "),
      suggestedFix:
        "Show the focal subject by 0.5s, place any opening beat hit by 1.5s, and keep production metadata out of viewer-facing copy.",
    });
  }

  if (shots.length >= 5) {
    const durations = shots.map((shot) => shot.durationInFrames);
    const isUniform = new Set(durations).size === 1;
    const mean = averageShotDuration(shots);
    const variance = durations.reduce((sum, duration) => sum + (duration - mean) ** 2, 0);
    const cv = mean > 0 ? Math.sqrt(variance / shots.length) / mean : 0;
    const minDur = Math.min(...durations);
    const maxDur = Math.max(...durations);
    const contrastRatio = minDur > 0 ? maxDur / minDur : 1;
    let longestNarrowRun = 0;
    let curRun = 0;
    for (const dur of durations) {
      if (mean > 0 && Math.abs(dur - mean) / mean <= 0.15) {
        curRun += 1;
        if (curRun > longestNarrowRun) longestNarrowRun = curRun;
      } else {
        curRun = 0;
      }
    }
    if (isUniform || cv < 0.22 || contrastRatio < 1.8 || longestNarrowRun >= 5) {
      const severe = isUniform || cv < 0.16 || longestNarrowRun >= 6;
      advisories.push({
        code: "robotic_uniform_durations",
        severity: severe ? "warning" : "suggestion",
        shotIds,
        message: isUniform
          ? `Every shot has the identical duration (${(mean / fps).toFixed(2)}s).`
          : `Shot durations lack rhythmic contrast (CV ${(cv * 100).toFixed(1)}%, max/min ${contrastRatio.toFixed(2)}x, longest ±15% narrow run=${longestNarrowRun} shots).`,
        suggestedFix:
          "Design intentional duration contrast in Phase-1 pacingBlueprint: pair 0.8-2.2s impact bursts with 4.5-9.5s multi-phase narrative/breathing holds (target contrastRatio >= 2.2x).",
      });
    }
  }

  if (storyboard.productionTrack === "code_motion") {
    const plateShots = shots.filter(
      (shot) =>
        shot.referenceId &&
        !references?.some((ref) => ref.id === shot.referenceId && ref.mediaKind === "video") &&
        (shot.visualDriver === "reference_guided_code" ||
          (narrative &&
            shot.kind === "template" &&
            shot.componentId !== "video_clip" &&
            !isDiffusionShot(shot))),
    );
    if (plateShots.length) {
      advisories.push({
        code: "code_video_plate_overuse",
        severity: "warning",
        shotIds: plateShots.map(({ id }) => id),
        message: `${plateShots.length} code_motion shot(s) bind static reference images as plates.`,
        suggestedFix:
          "Remove the referenceId bindings and author procedural scenes with visualDriver='code_motion'.",
      });
    }

    const customShots = shots.filter((shot) => shot.kind === "custom");
    if (customShots.length >= 3 && !storyboard.worldEngineSpec) {
      advisories.push({
        code: "missing_world_engine_spec",
        severity: "warning",
        shotIds: customShots.map(({ id }) => id),
        message: "The custom code_motion shots have no shared procedural world specification.",
        suggestedFix:
          "Define worldEngineSpec with a shared module name, render medium, depth layers, reusable entities, and lighting mode.",
      });
    }
  }

  if (
    storyBlueprintCategories.has(storyboard.category) &&
    shots.length >= 3 &&
    !storyboard.storyBlueprint
  ) {
    advisories.push({
      code: "missing_story_blueprint",
      severity: "warning",
      shotIds,
      message: "The storyboard has no storyBlueprint to connect its shots.",
      suggestedFix:
        "Define a premise, central conflict or question, protagonist or carrier, emotional arc, turning point, and bookend callback.",
    });
  }

  if (storyboard.storyBlueprint && shots.length > 1) {
    const missingHandoffs = shots
      .slice(1)
      .filter(
        ({ narrativeSpec }) =>
          !narrativeSpec?.causalBridgeFromPrev?.trim() || !narrativeSpec.storyDelta?.trim(),
      );
    if (missingHandoffs.length * 2 >= shots.length - 1) {
      advisories.push({
        code: "missing_causal_handoff",
        severity: "warning",
        shotIds: missingHandoffs.map(({ id }) => id),
        message: `${missingHandoffs.length}/${shots.length - 1} shots after the opening lack a causal bridge or story change.`,
        suggestedFix:
          "Fill in narrativeSpec.causalBridgeFromPrev and narrativeSpec.storyDelta to show how each shot follows from the previous one and advances the story.",
      });
    }
  }

  if (beatSynced) {
    const totalOverlapFrames = timeline.reduce(
      (sum, { overlapWithPrev }) => sum + overlapWithPrev,
      0,
    );
    if (totalOverlapFrames > 0) {
      const toleranceFrames = Math.max(1, Math.round(fps * 0.055));
      const firstOverlapIdx = timeline.findIndex(({ overlapWithPrev }) => overlapWithPrev > 0);
      const downstreamShifted =
        !beatFrames?.length ||
        timeline.slice(Math.max(1, firstOverlapIdx)).some(({ startFrame }) => {
          const err = beatFrames.reduce(
            (nearest, bf) => Math.min(nearest, Math.abs(startFrame - bf)),
            Infinity,
          );
          return err > toleranceFrames;
        });
      if (downstreamShifted) {
        advisories.push({
          code: "transition_overlap_shifts_beat_cuts",
          severity: "warning",
          shotIds: timeline
            .filter(({ overlapWithPrev }) => overlapWithPrev > 0)
            .map(({ shot }) => shot.id),
          message: `Non-zero transition overlaps remove ${totalOverlapFrames} frame(s) (${(totalOverlapFrames / fps).toFixed(2)}s) from the beat-synced timeline and shift downstream cuts off beatFrames.`,
          suggestedFix:
            'Use transition="cut" (0 overlap) for beat-locked MV cuts, or pass compensateTransitionOverlaps=true in storyboard_manage(replace).',
        });
      }
    }
  }

  if (beatSynced && beatFrames && beatFrames.length >= 4 && shots.length >= 2) {
    const cuts = timeline.slice(1);
    const errors = cuts.map(({ startFrame }) =>
      beatFrames.reduce(
        (nearest, beatFrame) => Math.min(nearest, Math.abs(startFrame - beatFrame)),
        Infinity,
      ),
    );
    const sortedErrors = [...errors].sort((a, b) => a - b);
    const middle = Math.floor(sortedErrors.length / 2);
    const medianErrorFrames =
      (sortedErrors[middle]! + sortedErrors[Math.floor((sortedErrors.length - 1) / 2)]!) / 2;
    const toleranceFrames = Math.max(1, Math.round(fps * 0.055));
    if (medianErrorFrames > toleranceFrames) {
      const medianErrorMs = Number(((medianErrorFrames * 1000) / fps).toFixed(2));
      advisories.push({
        code: "beat_cut_misaligned",
        severity: "warning",
        shotIds: cuts.filter((_, i) => errors[i]! > toleranceFrames).map(({ shot }) => shot.id),
        message: `Median cut-to-beat error is ${medianErrorFrames} frames (${medianErrorMs} ms).`,
        suggestedFix: "Move cut starts closer to the nearest beat frame.",
      });
    }
  }

  if (musicSections?.length) {
    const groups = musicSections.map((section) => ({ section, shots: [] as Shot[] }));
    for (const { shot, startFrame } of timeline) {
      const byId = groups.find(({ section }) => section.id === shot.sectionId);
      const candidates = shot.sectionRole
        ? groups.filter(({ section }) => section.role === shot.sectionRole)
        : groups;
      const group =
        byId ??
        candidates.find(
          ({ section }) => startFrame >= section.startFrame && startFrame < section.endFrame,
        ) ??
        (shot.sectionRole && candidates.length === 1 ? candidates[0] : undefined);
      group?.shots.push(shot);
    }
    const verseShots = groups
      .filter(({ section }) => section.role === "verse")
      .flatMap((group) => group.shots);
    if (verseShots.length > 0) {
      const verseMean = averageShotDuration(verseShots);
      const slowSections = groups.filter(
        ({ section, shots: sectionShots }) =>
          (section.role === "drop" || section.role === "chorus") &&
          sectionShots.length > 0 &&
          !sectionShots.some((shot) => shot.beatEvents?.length) &&
          averageShotDuration(sectionShots) >= verseMean,
      );
      if (slowSections.length > 0) {
        advisories.push({
          code: "beat_cut_misaligned",
          severity: "suggestion",
          shotIds: slowSections.flatMap((group) => group.shots.map(({ id }) => id)),
          message:
            "Drop or chorus shots average at least as long as verse shots and have no beat events.",
          suggestedFix: "Cut faster or add beatEvents hits during the drop or chorus.",
        });
      }
    }
  }

  if (narrative && shots.length >= 4 && storyboard.styleBible === undefined) {
    advisories.push({
      code: "missing_visual_world_bible",
      severity: "suggestion",
      shotIds,
      message: "The storyboard has no styleBible to carry the visual world across cuts.",
      suggestedFix: "Lock worldMedium, semanticColorPairs, and recurringSymbols in styleBible.",
    });
  }

  const effectiveLock = options?.visualBibleLock ?? storyboard.visualBibleLock;
  if (shots.length >= 3 && !effectiveLock?.locked) {
    const diffusionShots = shots.filter(isDiffusionShot);
    if (diffusionShots.length >= 2) {
      advisories.push({
        code: "visual_bible_unlocked",
        severity: "warning",
        shotIds: diffusionShots.map(({ id }) => id),
        message: "Multiple diffusion shots share an unlocked visual bible.",
        suggestedFix:
          'Call reference_manage(action="lock_bible") with identity_truth and style_reference before multi-shot diffusion.',
      });
    }
  }

  if (
    narrative &&
    shots.length >= 8 &&
    !shots.some(
      (shot) =>
        shot.subtitlePolicy === "hidden" ||
        shot.beatIntent === "breathe" ||
        shot.beatIntent === "silence" ||
        shot.beatIntent === "freeze",
    )
  ) {
    advisories.push({
      code: "missing_visual_breathing_beat",
      severity: "suggestion",
      shotIds,
      message:
        "Every shot in this sequence carries subtitles or active pacing with no silent breathing beat.",
      suggestedFix:
        "Consider adding 1–2 wordless high-impact shots (subtitlePolicy='hidden', beatIntent='breathe' or 'silence') paired with impactProfile and BGM/SFX to sharpen emotional contrast.",
    });
  }

  if (references && sceneReferenceCategories.has(storyboard.category)) {
    const knownIds = new Set(references.map(({ id }) => id));
    const shotsWithImages = new Set(
      references
        .filter(
          (ref) => (ref.scope === "shot" || ref.scope === undefined) && ref.mediaKind !== "video",
        )
        .map(({ shotId }) => shotId),
    );
    const missingIds = shots
      .filter(
        (shot) =>
          !isCodeMotionShot(shot, storyboard) &&
          shot.visualDriver !== "diffusion_t2v" &&
          (!shot.referenceId || !knownIds.has(shot.referenceId)) &&
          !shotsWithImages.has(shot.id),
      )
      .map(({ id }) => id);
    if (missingIds.length > 0) {
      advisories.push({
        code: "missing_scene_reference",
        severity: "suggestion",
        shotIds: missingIds,
        message: "Some reference-driven shots need scene reference images before animation.",
        suggestedFix:
          "For diffusion shots that require anchors, generate or import per-scene reference images using enabled imageProviders. For programmatic animation, set productionTrack='code_motion' or visualDriver='code_motion'.",
      });
    }
  }

  // Style-neutral five-dimension enrichment advisories (do not impose any preset aesthetic).
  const templateCardCategory = templateCardCategories.has(storyboard.category);
  const thinSceneIds = shots
    .filter((shot) => {
      if (
        templateCardCategory &&
        shot.kind === "template" &&
        shot.componentId !== "video_clip" &&
        !isDiffusionShot(shot) &&
        !shot.referenceId
      ) {
        return false;
      }
      const fg = shot.sceneDetail?.foreground ?? shot.layerPlan?.foreground;
      const mg = shot.sceneDetail?.midground ?? shot.layerPlan?.midground;
      const bg = shot.sceneDetail?.background ?? shot.layerPlan?.background;
      const hasLight = Boolean(
        shot.lightingMood ||
          shot.sceneDetail?.keyLightDirection ||
          shot.sceneDetail?.lightingArchitecture ||
          shot.sceneDetail?.lightContrast,
      );
      return !(fg && mg && bg) || !hasLight;
    })
    .map(({ id }) => id);
  if (shots.length >= 3 && thinSceneIds.length >= Math.ceil(shots.length * 0.5)) {
    advisories.push({
      code: "thin_scene_detail",
      severity: "suggestion",
      shotIds: thinSceneIds,
      message: "Many shots lack full fg/mg/bg depth layers or lighting cues.",
      suggestedFix:
        "Fill in foreground, midground, and background in sceneDetail or layerPlan. Specify lighting in sceneDetail or lightingMood.",
    });
  }

  if (
    shots.length >= 4 &&
    (storyboard.styleBible?.colorScript?.length ?? 0) < 2 &&
    !shots.some((shot) => shot.colorDirection?.dominantColors?.length)
  ) {
    advisories.push({
      code: "flat_color_script",
      severity: "suggestion",
      shotIds,
      message: "No multi-act colorScript or per-shot colorDirection progression is specified.",
      suggestedFix:
        "Add styleBible.colorScript acts or per-shot colorDirection (dominantColors, accentColor, colorTemperature, moodShiftNote) to elevate color richness.",
    });
  }

  const angleFix =
    "Vary camera perspectives (eye_level, low_angle, high_angle, over_shoulder, birds_eye, dutch) across cuts.";
  for (const { start, end, value: angle } of consecutiveRuns(shots, effectiveCameraAngle)) {
    if (end - start >= 3) {
      advisories.push({
        code: "monotonous_camera_angle",
        severity: "suggestion",
        shotIds: shotIds.slice(start, end),
        message: `${end - start} consecutive shots repeat cameraAngle '${angle}'.`,
        suggestedFix: angleFix,
      });
    }
  }
  if (shots.length >= 4 && !storyboard.singleViewStyle) {
    const shotsByAngle = new Map<string, string[]>();
    let definedAngles = 0;
    for (const shot of shots) {
      const angle = effectiveCameraAngle(shot);
      if (!angle) continue;
      const ids = shotsByAngle.get(angle) ?? [];
      ids.push(shot.id);
      shotsByAngle.set(angle, ids);
      definedAngles++;
    }
    const dominant = [...shotsByAngle].find(([, ids]) => ids.length / definedAngles >= 0.75);
    if (definedAngles >= 4 && dominant) {
      const [angle, ids] = dominant;
      const alreadyFlagged = advisories.some(
        (advisory) =>
          advisory.code === "monotonous_camera_angle" &&
          advisory.shotIds.length === ids.length &&
          ids.every((id, index) => advisory.shotIds[index] === id),
      );
      if (!alreadyFlagged) {
        advisories.push({
          code: "monotonous_camera_angle",
          severity: "suggestion",
          shotIds: ids,
          message: `${ids.length}/${definedAngles} shots with a camera angle use '${angle}'.`,
          suggestedFix: angleFix,
        });
      }
    }
  }

  if (shots.length >= 4) {
    const energies = new Set(shots.map((shot) => shot.impactProfile?.energy ?? 3));
    if (energies.size === 1) {
      const only = [...energies][0];
      advisories.push({
        code: "flat_energy_curve",
        severity: "suggestion",
        shotIds,
        message: `Energy remains flat at ${only}/5 across all ${shots.length} shots.`,
        suggestedFix:
          "Shape a deliberate pacing curve across beats (build tension, pause/breathe, peak, and release).",
      });
    }
  }

  return advisories;
}
