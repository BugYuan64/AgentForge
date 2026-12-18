import { computeShotTimeline, type Storyboard, type SubtitleCue } from "../contracts/project.js";
import { stripSubtitleMarkup } from "../contracts/subtitleMarkup.js";

export interface DirectorAdvisory {
  code:
    | "monotonous_shot_scale"
    | "long_static_hold"
    | "long_cinema_subtitle"
    | "missing_opening_hook"
    | "robotic_uniform_durations"
    | "missing_visual_world_bible"
    | "missing_scene_reference";
  severity: "warning" | "suggestion";
  shotIds: string[];
  message: string;
  suggestedFix: string;
}

const narrativeCategories = new Set(["narrative_story", "cultural_explainer", "cinematic_short"]);
const sceneReferenceCategories = new Set([
  ...narrativeCategories,
  "product_promo",
  "motion_poster",
  "marketing_batch",
]);
const cjkCharacter = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const latinCharacter = /\p{Script=Latin}/u;

function cueText(cue: SubtitleCue): string {
  const text = cue.spans?.map((span) => span.text).join("") ?? cue.text ?? "";
  return stripSubtitleMarkup(text).trim();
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

function isLongCinemaSubtitle(text: string): boolean {
  const cjkLength = text.match(cjkCharacter)?.length ?? 0;
  return cjkLength > 22 || (latinCharacter.test(text) && [...text].length - cjkLength > 55);
}

export function analyzeStoryboardDirection(
  storyboard: Storyboard,
  options?: {
    projectReferences?: ReadonlyArray<{
      id: string;
      scope?: string;
      shotId?: string;
      mediaKind?: string;
    }>;
  },
): DirectorAdvisory[] {
  const { shots, fps } = storyboard;
  const advisories: DirectorAdvisory[] = [];
  const narrative = narrativeCategories.has(storyboard.category);
  const openingFrames = fps * 6;
  const shotIds = shots.map(({ id }) => id);
  const scaleFix = "Alternate wide establishing shots with closeups for stronger scale contrast.";

  for (let start = 0; start < shots.length; ) {
    const scale = shots[start]?.shotScale;
    let end = start + 1;
    while (end < shots.length && shots[end]?.shotScale === scale) end++;
    if (scale && end - start >= 4) {
      advisories.push({
        code: "monotonous_shot_scale",
        severity: "suggestion",
        shotIds: shotIds.slice(start, end),
        message: `${end - start} consecutive shots use the ${scale} shot scale.`,
        suggestedFix: scaleFix,
      });
    }
    start = end;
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

  for (const shot of shots) {
    if (
      shot.durationInFrames > openingFrames &&
      shot.beatIntent !== "freeze" &&
      !hasSubtitleProgression(shot.subtitleCues, shot.durationInFrames)
    ) {
      advisories.push({
        code: "long_static_hold",
        severity: "suggestion",
        shotIds: [shot.id],
        message: "This shot holds for over six seconds without changing subtitle copy.",
        suggestedFix:
          "Add an internal visual beat, ramp the camera motion, or split the shot into two cuts.",
      });
    }
    if (storyboard.subtitleStyle?.mode === "cinema_clean") {
      const captions = shot.subtitleCues?.map(cueText) ?? [
        stripSubtitleMarkup(shot.subtitle ?? "").trim(),
      ];
      if (captions.some(isLongCinemaSubtitle)) {
        advisories.push({
          code: "long_cinema_subtitle",
          severity: "warning",
          shotIds: [shot.id],
          message: "A cinema-clean caption exceeds the recommended reading length.",
          suggestedFix:
            "Split long copy into short, single-line phrases. Aim for 2–14 characters in CJK captions.",
        });
      }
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

  const references = options?.projectReferences;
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

  return advisories;
}
