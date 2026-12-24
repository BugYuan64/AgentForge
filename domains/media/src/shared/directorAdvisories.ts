import {
  computeShotTimeline,
  type Shot,
  type Storyboard,
  type SubtitleCue,
} from "./contracts/project.js";
import { stripSubtitleMarkup } from "./contracts/subtitleMarkup.js";

export interface DirectorAdvisory {
  code:
    | "monotonous_shot_scale"
    | "long_static_hold"
    | "long_cinema_subtitle"
    | "missing_opening_hook"
    | "robotic_uniform_durations"
    | "missing_visual_world_bible"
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

const narrativeCategories = new Set(["narrative_story", "cultural_explainer", "cinematic_short"]);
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

function* consecutiveRuns(shots: Shot[], field: "shotScale" | "transition") {
  for (let start = 0; start < shots.length; ) {
    const value = shots[start]?.[field];
    let end = start + 1;
    while (end < shots.length && shots[end]?.[field] === value) end++;
    if (value) yield { start, end, value };
    start = end;
  }
}

function normalizeLabel(value?: string): string {
  return value?.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase() ?? "";
}

function isZoomCut(previous: Shot, shot: Shot): boolean {
  const from = previous.shotScale;
  const to = shot.shotScale;
  if (!from || !to || from === to) return false;
  if (closeScales.has(from) && wideScales.has(to)) return false;
  if (wideScales.has(from) && closeScales.has(to)) return false;
  const place = normalizeLabel(shot.place);
  const view = normalizeLabel(shot.view);
  if (!place || !view) return false;
  return place === normalizeLabel(previous.place) && view === normalizeLabel(previous.view);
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
  },
): DirectorAdvisory[] {
  const { shots, fps, width, height } = storyboard;
  const { projectReferences: references, videoProviders } = options ?? {};
  const imageReferences = references?.filter(
    ({ mediaKind }) => mediaKind === undefined || mediaKind === "image",
  );
  const compositionAudioEnabled =
    options?.enableCompositionAudio ?? storyboard.enableCompositionAudio;
  const isPortrait = height > width;
  const advisories: DirectorAdvisory[] = [];
  const narrative = narrativeCategories.has(storyboard.category);
  const openingFrames = fps * 6;
  const shotIds = shots.map(({ id }) => id);
  const scaleFix = "Alternate wide establishing shots with closeups for stronger scale contrast.";

  for (const { start, end, value: scale } of consecutiveRuns(shots, "shotScale")) {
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

  if (narrative && shots.length >= 5 && shots.every((shot) => shot.shotScale === undefined)) {
    advisories.push({
      code: "monotonous_shot_scale",
      severity: "warning",
      shotIds,
      message: "The storyboard leaves shot scale unspecified throughout.",
      suggestedFix: `Specify shotScale for each beat. ${scaleFix}`,
    });
  }

  if (narrative) {
    for (const { start, end, value: transition } of consecutiveRuns(shots, "transition")) {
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
    const hasDiffusionMotion =
      diffusionShot && shot.cameraMove !== undefined && shot.cameraMove !== "static";
    if (
      shot.durationInFrames > openingFrames &&
      !isSilentBreathing &&
      !hasSubtitleProgression(shot.subtitleCues, shot.durationInFrames) &&
      (!hasDiffusionMotion ||
        (effectiveMode !== "hidden" && hasSubtitleContent(shot)) ||
        stripSubtitleMarkup(shot.narrationText ?? "").trim().length > 0)
    ) {
      advisories.push({
        code: "long_static_hold",
        severity: "suggestion",
        shotIds: [shot.id],
        message: "This shot holds for over six seconds without changing subtitle copy.",
        suggestedFix:
          "Add an internal visual beat, ramp the camera motion, split the shot into two cuts, or mark it as subtitlePolicy='hidden' / beatIntent='breathe' for an intentional silent hold.",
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
        message: `No enabled video provider supports ${mode}. Routing falls back to plate_animated.`,
        suggestedFix: `Enable a video provider that supports ${mode} or choose a deterministic visual driver.`,
      });
    } else if (
      compatibleProviders.every(({ durationRangeSec }) => {
        if (!durationRangeSec) return false;
        const [min, max] = durationRangeSec;
        return durationSec < min || durationSec > max;
      })
    ) {
      advisories.push({
        code: "diffusion_duration_out_of_provider_range",
        severity: "warning",
        shotIds: [shot.id],
        message: `The ${durationSec.toFixed(2)}s shot falls outside the duration ranges of all enabled ${mode} providers.`,
        suggestedFix: "Adjust the shot duration or enable a compatible provider that accepts it.",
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

  if (narrative && shots.length >= 3) {
    const opening = computeShotTimeline(storyboard).filter(
      ({ startFrame }) => startFrame < openingFrames,
    );
    if (!opening.some(({ shot }) => shot.beatIntent === "hook")) {
      advisories.push({
        code: "missing_opening_hook",
        severity: "warning",
        shotIds: opening.map(({ shot }) => shot.id),
        message: "No shot starts with a hook beat in the first six seconds.",
        suggestedFix:
          "Stage a 3–6 second cold-open visual hook and tag it with the hook beat intent.",
      });
    }
  }

  if (
    shots.length >= 5 &&
    shots.every((shot) => shot.durationInFrames === shots[0]?.durationInFrames)
  ) {
    advisories.push({
      code: "robotic_uniform_durations",
      severity: "suggestion",
      shotIds,
      message: "Every shot has exactly the same duration.",
      suggestedFix:
        "Use fast cuts for movement or escalation and hold on beats that need emphasis.",
    });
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
          shot.visualDriver !== "code_only" &&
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
        message: "Some shots need scene reference images before animation.",
        suggestedFix:
          "Generate or import per-scene reference images using enabled imageProviders, review them together via render_reference_sheet, then animate via plate_animated or reference_guided_code (or set visualDriver='code_only' for pure procedural shots).",
      });
    }
  }

  // Style-neutral five-dimension enrichment advisories (do not impose any preset aesthetic).
  const thinSceneIds = shots
    .filter((shot) => {
      if (shot.visualDriver === "code_only") return false;
      const fg = shot.sceneDetail?.foreground ?? shot.layerPlan?.foreground;
      const mg = shot.sceneDetail?.midground ?? shot.layerPlan?.midground;
      const bg = shot.sceneDetail?.background ?? shot.layerPlan?.background;
      const hasLight = Boolean(
        shot.lightingMood || shot.sceneDetail?.keyLightDirection || shot.sceneDetail?.lightContrast,
      );
      return !(fg && mg && bg) && !hasLight;
    })
    .map(({ id }) => id);
  if (shots.length >= 3 && thinSceneIds.length >= Math.ceil(shots.length * 0.5)) {
    advisories.push({
      code: "thin_scene_detail",
      severity: "suggestion",
      shotIds: thinSceneIds,
      message: "Most shots lack fg/mg/bg depth layers and lighting direction cues.",
      suggestedFix:
        "Enrich sceneDetail (foreground/midground/background, materials, atmosphere, keyLightDirection) or layerPlan/lightingMood based on the user's meta-prompt.",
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

  const angles = shots.map((shot) => shot.cameraDirection?.cameraAngle ?? shot.cameraAngle);
  let angleRunStart = 0;
  while (angleRunStart < angles.length) {
    const val = angles[angleRunStart];
    let angleRunEnd = angleRunStart + 1;
    while (angleRunEnd < angles.length && angles[angleRunEnd] === val) angleRunEnd++;
    if (val && angleRunEnd - angleRunStart >= 3) {
      advisories.push({
        code: "monotonous_camera_angle",
        severity: "suggestion",
        shotIds: shotIds.slice(angleRunStart, angleRunEnd),
        message: `${angleRunEnd - angleRunStart} consecutive shots repeat cameraAngle '${val}'.`,
        suggestedFix:
          "Vary camera perspectives (eye_level, low_angle, high_angle, over_shoulder, birds_eye, dutch) across consecutive cuts.",
      });
    }
    angleRunStart = angleRunEnd;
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
