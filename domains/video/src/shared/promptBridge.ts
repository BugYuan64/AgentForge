import {
  type CompiledPromptPackage,
  type DiffusionExecutionMode,
  type GenreGrammar,
  type ProjectBible,
  ProjectBibleSchema,
  type PromptRefInput,
  type ShotPromptSpec,
  type TargetCapabilityDescriptor,
  type VideoCameraMove,
  type VideoPromptSpec,
  VideoPromptSpecSchema,
  type VideoVisualDriver,
} from "../../../../platform/contracts/index.js";
import { compilePromptSpec } from "../../../../platform/prompt/index.js";
import { formatDiffusionStagingDirectives } from "../video-diffusion/cinematicMotion.js";
import {
  type CinematicMotionBlueprint,
  CinematicMotionBlueprintSchema,
  type CinematicStyleSkinId,
  computeShotTimeline,
  type ReferenceArtifact,
  type ReferenceImageInput,
  ReferenceImageRoleSchema,
  type Shot,
  type ShotImpactCameraPreset,
  type Storyboard,
  type StyleBible,
  type TargetModelMode,
  totalStoryboardFrames,
  type VideoCategory,
} from "./contracts/index.js";

const genreByCategory: Record<VideoCategory, GenreGrammar[]> = {
  product_promo: ["product_showcase"],
  ui_demo: ["explainer", "product_showcase"],
  tech_explainer: ["explainer"],
  data_viz: ["explainer"],
  motion_poster: ["poster_series"],
  marketing_batch: ["product_showcase", "poster_series"],
  narrative_story: ["narrative_drama"],
  cultural_explainer: ["documentary", "explainer"],
  cinematic_short: ["narrative_drama"],
  music_video: [],
};

const cameraMoves: Record<ShotImpactCameraPreset, VideoCameraMove> = {
  still_breathe: "still_breathe",
  slow_push: "slow_push",
  dramatic_pull: "dramatic_pull",
  handheld_doc: "handheld",
  hit_shake: "handheld",
  none: "static",
};

export function inferGenreGrammar(category: VideoCategory): GenreGrammar[] {
  return [...genreByCategory[category]];
}

export function recommendDiffusionExecutionMode(
  shot: Pick<Shot, "durationInFrames" | "visualDriver" | "rhythmIntent">,
  fps: number,
  providerMaxSec = 6,
): DiffusionExecutionMode | undefined {
  if (!shot.visualDriver?.startsWith("diffusion_")) return undefined;
  const durationSec = shot.durationInFrames / Math.max(1, fps);
  if (durationSec < 2.5) return "subclip_burst";
  if (
    shot.rhythmIntent === "breath_hold" &&
    durationSec > 5.5 &&
    durationSec <= 8.0 &&
    providerMaxSec <= 5.5
  ) {
    return "speed_ramp_stretch";
  }
  if (durationSec > Math.max(6.2, providerMaxSec)) return "chained_extension";
  return "native_single";
}

type PromptStyleBible = StyleBible & Partial<ProjectBible>;

export function styleBibleToProjectBible(
  styleBible: PromptStyleBible | undefined,
  options: {
    category?: VideoCategory;
    genreGrammar?: GenreGrammar[];
    thematicLens?: string;
    soundPalette?: string;
  } = {},
): ProjectBible {
  const {
    entityTruths,
    worldMedium,
    lightingAndLens,
    forbiddenPatterns: rawStyleForbidden,
    notes,
    ...style
  } = styleBible ?? {};
  const seenForbidden = new Set<string>();
  const forbiddenPatterns: string[] = [];
  for (const raw of rawStyleForbidden ?? []) {
    const trimmed = truncate(raw.trim(), 160);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seenForbidden.has(key)) continue;
    seenForbidden.add(key);
    forbiddenPatterns.push(trimmed);
    if (forbiddenPatterns.length >= 32) break;
  }
  const mergedEntities: NonNullable<ProjectBible["entityLedger"]> = [];
  const seenEntityIds = new Set<string>();
  for (const entity of style.entityLedger ?? []) {
    const key = entity.id.toLowerCase();
    if (seenEntityIds.has(key)) continue;
    seenEntityIds.add(key);
    mergedEntities.push(entity);
  }
  for (const entity of entityTruths ?? []) {
    const key = entity.id.toLowerCase();
    if (seenEntityIds.has(key)) continue;
    seenEntityIds.add(key);
    mergedEntities.push({
      ...entity,
      kind: "character",
      allowedTriggerSources: [],
    });
  }
  const base = ProjectBibleSchema.parse({
    ...style,
    worldMedium: truncate(worldMedium, 600),
    lightingAndLens: truncate(lightingAndLens, 800),
    notes: truncate(notes, 1200),
    ...(rawStyleForbidden ? { forbiddenPatterns } : {}),
    genreGrammar:
      options.genreGrammar ??
      style.genreGrammar ??
      (options.category ? inferGenreGrammar(options.category) : []),
    thematicLens: truncate(options.thematicLens ?? style.thematicLens, 240),
    soundPalette: truncate(options.soundPalette ?? style.soundPalette, 300),
    ...(mergedEntities.length > 0 ? { entityLedger: mergedEntities.slice(0, 24) } : {}),
  });
  return base;
}

type StoryboardReference = Pick<ReferenceArtifact, "id" | "scope" | "shotId" | "role" | "notes"> &
  Partial<Pick<ReferenceArtifact, "mediaKind">>;
type PromptStoryboard = Storyboard & {
  styleBible?: PromptStyleBible;
  antiDriftNegatives?: VideoPromptSpec["antiDriftNegatives"];
};

interface StoryboardPromptOptions {
  references?: ReadonlyArray<StoryboardReference>;
  genreGrammar?: GenreGrammar[];
  sceneLock?: string;
  defaultVisualDriver?: VideoVisualDriver;
}

function aspectRatio({ width, height }: Storyboard): string {
  if (width === height) return "1:1";
  if (width * 9 === height * 16) return "16:9";
  if (width * 16 === height * 9) return "9:16";
  return `${width}:${height}`;
}

// The schemas count UTF-16 code units. Keep the ellipsis inside the limit and pairs intact.
function truncate(text: string | undefined, limit: number): string | undefined {
  if (!text || text.length <= limit) return text;
  const prefix = text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "");
  return `${prefix.trimEnd()}…`;
}

function promptReferences(
  references: readonly StoryboardReference[],
  shot?: Shot,
): PromptRefInput[] {
  const inputs: PromptRefInput[] = [];
  for (const ref of references) {
    const matches = shot
      ? ref.shotId === shot.id ||
        ref.id === shot.referenceId ||
        ref.id === shot.endReferenceId ||
        ref.id === shot.tensionReferenceId
      : ref.scope === "project";
    if (!matches) continue;
    const mappedRole =
      shot && ref.id === shot.endReferenceId
        ? "last_frame"
        : shot && ref.id === shot.tensionReferenceId
          ? "tension_keyframe"
          : ref.role === "style_anchor"
            ? "style_reference"
            : ref.role === "motion_anchor"
              ? "pacing_video"
              : ref.role === "backdrop_candidate"
                ? "layout_skeleton"
                : ref.role;
    const roleNote =
      ref.role === "motion_anchor" || ref.role === "backdrop_candidate"
        ? `[${ref.role}] ${ref.notes ?? ""}`.trim()
        : ref.notes;
    inputs.push({
      refId: ref.id,
      role: mappedRole,
      notes: truncate(roleNote || undefined, 300),
    });
    if (inputs.length === 12) break;
  }
  return inputs;
}

function subtitleText(shot: Shot): string | undefined {
  const text =
    shot.subtitle ??
    shot.subtitleCues
      ?.map((cue) => cue.text ?? cue.spans?.map((span) => span.text).join("") ?? "")
      .filter(Boolean)
      .join(" ");
  return truncate(text, 360);
}

const cameraAngleCues = new Map([
  ["first_person_pov", "First-person POV perspective looking through the subject's eyes or hands"],
  ["back_silhouette", "Behind-the-shoulder / rear silhouette perspective facing into the scene"],
  ["worms_eye", "Dramatic worm's-eye extreme low angle looking steeply upward"],
  ["top_down", "Direct top-down 90-degree overhead flat-lay perspective"],
]);

const framingDeviceCues = new Map([
  ["frame_within_frame", "Framed within an architectural foreground aperture for layered depth"],
  [
    "window_interior",
    "Viewed from inside looking out through a window frame with glass/weather texture",
  ],
  ["archway_portal", "Framed through a foreground archway portal opening onto the vista"],
  ["foreground_foliage", "Framed by out-of-focus foreground foliage/branches at frame edges"],
  ["split_reflection", "Composed around a water/puddle reflection mirroring sky and environment"],
  ["polaroid_card", "Framed as a physical photographic print/memory card resting in scene space"],
  [
    "moon_gate",
    "Framed through a circular courtyard moon-gate archway separating foreground and interior",
  ],
  ["overworld_map", "Top-down illustrated travel map overview tracing route progression"],
]);

const matchCutAxisCues = new Map([
  [
    "walk_direction",
    "Match-action continuity along consistent horizontal walking direction across cut",
  ],
  ["eye_line", "Match cut anchored on consistent character eyeline"],
  ["prop_shape", "Graphic match cut echoing recurring prop silhouette across transition"],
  ["color_flash", "Chromatic flash match cut bridging tonal shift"],
  ["scale_zoom", "Scale-zoom match cut transitioning seamlessly between macro and wide"],
  ["ripple_portal", "Concentric water-ripple portal bridge linking scene reflection"],
]);

export function formatShotCinematographyCues(shot: {
  cameraAngle?: string;
  cameraDirection?: { cameraAngle?: string };
  framingDevice?: string;
  matchCutAxis?: string;
  shotRole?: string;
}): string[] {
  return [
    cameraAngleCues.get(shot.cameraDirection?.cameraAngle ?? shot.cameraAngle ?? ""),
    framingDeviceCues.get(shot.framingDevice ?? ""),
    matchCutAxisCues.get(shot.matchCutAxis ?? ""),
  ].filter((cue): cue is string => cue !== undefined);
}

export function storyboardToVideoPromptSpec(
  storyboard: PromptStoryboard,
  options: StoryboardPromptOptions = {},
): { bible: ProjectBible; spec: VideoPromptSpec } {
  const bible = styleBibleToProjectBible(
    storyboard.motionDesignBible
      ? {
          ...storyboard.styleBible,
          motionDesignBible: storyboard.motionDesignBible,
        }
      : storyboard.styleBible,
    {
      category: storyboard.category,
      genreGrammar: options.genreGrammar,
    },
  );
  const references = options.references ?? [];
  const musicSync =
    storyboard.category === "music_video" || storyboard.timingMode === "music_beats";
  const musicTempo = storyboard.beatBpm === undefined ? "" : ` @ ${storyboard.beatBpm} BPM`;
  const seconds = (frames: number) => Math.round((frames * 100) / storyboard.fps) / 100;
  const timeline = computeShotTimeline(storyboard);
  const shots = timeline.map(({ shot, startFrame }, idx): ShotPromptSpec => {
    // Remotion stores each transition on the shot it enters.
    const nextShot = timeline[idx + 1]?.shot;
    const preset = shot.impactProfile?.cameraPreset;
    const subtitlePolicy = shot.subtitlePolicy ?? "inherit";
    const hidden = subtitlePolicy === "hidden";
    const narration = hidden ? undefined : shot.narrationText;
    const layerBits = [
      shot.layerPlan?.foreground ? `FG:${shot.layerPlan.foreground}` : undefined,
      shot.layerPlan?.midground ? `MG:${shot.layerPlan.midground}` : undefined,
      shot.layerPlan?.background ? `BG:${shot.layerPlan.background}` : undefined,
    ].filter(Boolean);
    const stagingDirectives =
      storyboard.productionTrack !== "code_motion" && shot.diffusionStaging
        ? formatDiffusionStagingDirectives(shot.diffusionStaging)
        : [];
    const actionParts = [
      shot.notes || narration || shot.title,
      shot.visualMetaphor ? `Metaphor: ${shot.visualMetaphor}` : undefined,
      layerBits.length ? `Layers: ${layerBits.join(", ")}` : undefined,
      stagingDirectives.length ? `Diffusion staging: ${stagingDirectives.join("; ")}` : undefined,
    ].filter((part): part is string => Boolean(part));
    const sceneGroup = shot.sceneGroup?.trim().toLowerCase();
    const scenePaletteEntry = storyboard.storyBlueprint?.scenePalette?.find(
      (entry) => entry.sceneId.toLowerCase() === sceneGroup,
    );
    if (scenePaletteEntry) {
      const { name, lightingAndPalette, signatureProps } = scenePaletteEntry;
      const props = signatureProps?.length ? `; props: ${signatureProps.join(", ")}` : "";
      actionParts.push(`Scene look (${name}): ${lightingAndPalette}${props}`);
    }
    actionParts.push(...formatShotCinematographyCues(shot));
    const bibleLock = storyboard.visualBibleLock;
    const lockCues: string[] = [];
    if (
      storyboard.productionTrack !== "code_motion" &&
      bibleLock?.locked === true &&
      (shot.visualDriver === "diffusion_t2v" ||
        (!shot.referenceId &&
          !references.some((ref) => ref.shotId === shot.id && ref.mediaKind !== "video")))
    ) {
      const locks = [
        [
          "Identity lock",
          shot.entityIds && shot.entityIds.length > 0 ? undefined : bibleLock.characterDescription,
          450,
        ],
        ["Style lock", bibleLock.worldStyleNotes, 360],
      ] as const;
      for (const [label, description, limit] of locks) {
        const value = description?.trim();
        if (!value) continue;
        const cue = `${label}: ${truncate(value, limit)}`;
        const fullCue = `${label}: ${value}`.toLowerCase();
        const shortCue = cue.toLowerCase();
        const alreadyPresent = actionParts.some((part) => {
          const normalized = part.toLowerCase();
          return normalized.includes(fullCue) || normalized.includes(shortCue);
        });
        if (!alreadyPresent) lockCues.push(cue);
      }
    }
    const lockSuffix = lockCues.length ? ` | ${lockCues.join(" | ")}` : "";
    const actionLimit = lockSuffix ? 1200 : 1000;
    const placeView = [
      shot.place ? `place=${shot.place}` : undefined,
      shot.view ? `view=${shot.view}` : undefined,
    ]
      .filter(Boolean)
      .join(", ");
    const exitNote = [
      placeView || undefined,
      shot.continuityProps?.length ? `continuity: ${shot.continuityProps.join(", ")}` : undefined,
    ]
      .filter(Boolean)
      .join("; ");
    return {
      id: shot.id,
      title: shot.title,
      sceneGroup: shot.sceneGroup,
      ...(shot.metaPrompt ? { metaPrompt: shot.metaPrompt } : {}),
      startFrame,
      durationInFrames: shot.durationInFrames,
      startSec: seconds(startFrame),
      durationSec: seconds(shot.durationInFrames),
      sectionId: shot.sectionId,
      sectionRole: shot.sectionRole,
      beatEvents: shot.beatEvents,
      shotScale: shot.cameraDirection?.shotScale ?? shot.shotScale,
      ...((shot.cameraDirection?.cameraAngle ?? shot.cameraAngle)
        ? { cameraAngle: shot.cameraDirection?.cameraAngle ?? shot.cameraAngle }
        : {}),
      ...(shot.cameraDirection ? { cameraDirection: shot.cameraDirection } : {}),
      ...(shot.shotRole !== undefined ? { shotRole: shot.shotRole } : {}),
      ...(shot.framingDevice !== undefined ? { framingDevice: shot.framingDevice } : {}),
      ...(shot.matchCutAxis !== undefined ? { matchCutAxis: shot.matchCutAxis } : {}),
      ...(shot.diegeticHudHint !== undefined ? { diegeticHudHint: shot.diegeticHudHint } : {}),
      layerPlan: shot.layerPlan,
      ...(shot.sceneDetail ? { sceneDetail: shot.sceneDetail } : {}),
      ...(shot.colorDirection ? { colorDirection: shot.colorDirection } : {}),
      ...(shot.continuityProps?.length ? { continuityProps: shot.continuityProps } : {}),
      ...(shot.axisLock !== undefined ? { axisLock: shot.axisLock } : {}),
      ...(shot.damageState !== undefined ? { damageState: shot.damageState } : {}),
      ...(shot.motifRefId !== undefined ? { motifRefId: shot.motifRefId } : {}),
      lightingMood: shot.lightingMood,
      visualMetaphor: shot.visualMetaphor,
      beatIntent: shot.beatIntent,
      ...(shot.rhythmIntent ? { rhythmIntent: shot.rhythmIntent } : {}),
      ...(shot.narrativeSpec ? { narrativeSpec: shot.narrativeSpec } : {}),
      ...(shot.internalPhases?.length ? { internalPhases: shot.internalPhases } : {}),
      ...(() => {
        const execMode =
          shot.diffusionExecutionMode ?? recommendDiffusionExecutionMode(shot, storyboard.fps);
        return execMode ? { diffusionExecutionMode: execMode } : {};
      })(),
      cameraMove:
        shot.cameraDirection?.cameraMove ??
        shot.cameraMove ??
        (preset ? cameraMoves[preset] : undefined),
      ...(placeView ? { cameraRule: truncate(placeView, 240) } : {}),
      energy: shot.impactProfile?.energy ?? 3,
      subtitlePolicy,
      ...(hidden ? {} : { subtitleText: subtitleText(shot) }),
      action:
        (truncate(actionParts.join(" | "), actionLimit - lockSuffix.length) ?? shot.title) +
        lockSuffix,
      audioIntent: hidden
        ? "silent visual breathing beat (no voiceover; BGM/SFX only)"
        : narration
          ? "voiceover narration"
          : musicSync
            ? `music_beats sync (${shot.sectionRole ?? shot.beatIntent ?? "beat"}${musicTempo})`
            : undefined,
      visualDriver:
        shot.visualDriver ??
        options.defaultVisualDriver ??
        (storyboard.productionTrack === "code_motion" ? "code_motion" : "auto"),
      handoff: {
        ...(nextShot ? { outgoingTransition: nextShot.transition } : {}),
        exitStateNote: exitNote ? truncate(exitNote, 240) : undefined,
      },
      references: promptReferences(references, shot),
    };
  });
  const spec = VideoPromptSpecSchema.parse({
    domain: "video",
    category: storyboard.category,
    ...(storyboard.productionTrack ? { productionTrack: storyboard.productionTrack } : {}),
    ...(storyboard.storyBlueprint ? { storyBlueprint: storyboard.storyBlueprint } : {}),
    ...(storyboard.worldEngineSpec ? { worldEngineSpec: storyboard.worldEngineSpec } : {}),
    title: storyboard.title,
    totalDurationSec: seconds(totalStoryboardFrames(storyboard)),
    aspectRatio: aspectRatio(storyboard),
    fps: storyboard.fps,
    openingPlan: storyboard.openingPlan,
    singleViewStyle: storyboard.singleViewStyle,
    beatBpm: storyboard.beatBpm,
    beatPhaseSec: storyboard.beatPhaseSec,
    beatGridFrames: storyboard.beatFrames,
    musicSections: storyboard.musicSections,
    sceneLock: options.sceneLock,
    genreGrammar: bible.genreGrammar,
    shots,
    references: promptReferences(references),
    antiDriftNegatives: storyboard.antiDriftNegatives ?? bible.antiDriftNegatives,
  });
  return { bible, spec };
}

export function compileStoryboardShotPrompts(
  storyboard: PromptStoryboard,
  options: StoryboardPromptOptions & {
    target?: TargetCapabilityDescriptor;
  } = {},
): {
  bible: ProjectBible;
  spec: VideoPromptSpec;
  storyboardPackage: CompiledPromptPackage;
  shotPackages: Array<{
    shotId: string;
    visualDriver: VideoVisualDriver;
    compiled: CompiledPromptPackage;
  }>;
} {
  const { bible, spec } = storyboardToVideoPromptSpec(storyboard, options);
  const compileOptions = { bible, target: options.target };
  const storyboardPackage = compilePromptSpec(spec, compileOptions);
  const shotPackages = spec.shots.map((shot) => ({
    shotId: shot.id,
    visualDriver: shot.visualDriver,
    compiled: compilePromptSpec(
      {
        ...spec,
        title: shot.title,
        totalDurationSec: shot.durationSec,
        shots: [{ ...shot, startFrame: 0, startSec: 0 }],
      },
      compileOptions,
    ),
  }));
  return { bible, spec, storyboardPackage, shotPackages };
}

function cinematicReferences(spec: VideoPromptSpec): ReferenceImageInput[] {
  const images: ReferenceImageInput[] = [];
  const seen = new Set<string>();
  for (const ref of [...spec.references, ...spec.shots.flatMap((shot) => shot.references)]) {
    const role = ReferenceImageRoleSchema.safeParse(ref.role);
    if (!role.success || !(ref.refId || ref.sourcePath)) continue;
    const key = JSON.stringify([ref.role, ref.refId, ref.sourcePath, ref.gridCell]);
    if (seen.has(key)) continue;
    seen.add(key);
    images.push({
      role: role.data,
      referenceId: ref.refId,
      sourcePath: ref.sourcePath,
      gridCell: ref.gridCell,
      label: truncate(ref.label, 80),
      notes: ref.notes,
    });
    if (images.length === 8) break;
  }
  return images;
}

/** Adapt the platform video IR to the existing Track B cinematic motion compiler. */
export function videoPromptSpecToCinematicBlueprint(
  spec: VideoPromptSpec,
  bible: ProjectBible | undefined,
  options: {
    styleSkin?: CinematicStyleSkinId;
    targetModelMode?: TargetModelMode;
    safetyProtocolId?: string;
    tensionI2vPatternId?: string;
  } = {},
): CinematicMotionBlueprint {
  const defaultDuration = spec.totalDurationSec ? spec.totalDurationSec / spec.shots.length : 1;
  let cursor = 0;
  const segments = spec.shots.map((shot) => {
    const start = shot.startSec ?? cursor;
    cursor = start + (shot.durationSec ?? defaultDuration);
    const cameraParts = [
      shot.shotScale ?? shot.cameraDirection?.shotScale,
      shot.cameraAngle ?? shot.cameraDirection?.cameraAngle,
      shot.cameraMove ?? shot.cameraDirection?.cameraMove,
      shot.cameraDirection?.lensMm ? `${shot.cameraDirection.lensMm}mm` : undefined,
      shot.cameraDirection?.depthOfField ? `dof=${shot.cameraDirection.depthOfField}` : undefined,
      shot.cameraDirection?.focusTarget ? `focus=${shot.cameraDirection.focusTarget}` : undefined,
      shot.cameraDirection?.compositionNote,
      shot.cameraRule,
    ].filter((part): part is string => Boolean(part?.trim()));
    const cameraRule = [...new Set(cameraParts)].join(", ") || "static";

    const baseAction = shot.action || shot.visualMetaphor || shot.title || shot.id;
    const extraActionParts: string[] = [];
    const appendIfMissing = (label: string, value: string | undefined) => {
      const cleaned = value?.trim();
      if (!cleaned) return;
      if (baseAction.toLowerCase().includes(cleaned.toLowerCase())) return;
      extraActionParts.push(`${label}: ${cleaned}`);
    };
    appendIfMissing("Blocking", shot.blocking);
    appendIfMissing("Eyeline", shot.eyeline);
    appendIfMissing("Lighting", shot.lightingMood);
    if (shot.sceneDetail) {
      const d = shot.sceneDetail;
      appendIfMissing("FG", d.foreground);
      appendIfMissing("MG", d.midground);
      appendIfMissing("BG", d.background);
      if (d.materials?.length) appendIfMissing("Materials", d.materials.join(", "));
      appendIfMissing("Surface", d.microSurface);
      appendIfMissing("EnvLife", d.environmentLife);
      appendIfMissing("Atmosphere", d.atmosphere);
      appendIfMissing("KeyLight", d.keyLightDirection);
      appendIfMissing("LightArch", d.lightingArchitecture);
      appendIfMissing("Contrast", d.lightContrast);
      appendIfMissing("Optics", d.opticalLook);
      appendIfMissing("Values", d.valueGrouping);
      appendIfMissing("MotionTex", d.motionTexture);
      if (d.stepOnFrames !== undefined) appendIfMissing("StepOn", `${d.stepOnFrames}f`);
    }
    if (shot.colorDirection) {
      const c = shot.colorDirection;
      if (c.dominantColors?.length) appendIfMissing("Colors", c.dominantColors.join(", "));
      appendIfMissing("Accent", c.accentColor);
      appendIfMissing("Temp", c.colorTemperature);
      appendIfMissing("MoodShift", c.moodShiftNote);
    }
    if (shot.handoff) {
      const h = shot.handoff;
      appendIfMissing("ScreenDir", h.screenDirection);
      appendIfMissing("ExitTrans", h.outgoingTransition);
      appendIfMissing("ExitState", h.exitStateNote);
      if (h.inheritEntityIds?.length) appendIfMissing("Carry", h.inheritEntityIds.join(", "));
      if (h.silenceBeforeDropSec !== undefined) {
        appendIfMissing("PreDropSilence", `${h.silenceBeforeDropSec}s`);
      }
    }
    const actionAndImpact = [baseAction, ...extraActionParts].join(". ");

    return {
      id: shot.id.slice(0, 48),
      title: truncate(shot.title, 80),
      timeRange: `${start.toFixed(2)}-${cursor.toFixed(2)}s`,
      cameraRule: truncate(cameraRule, 500) ?? "static",
      ...(shot.cameraDirection ? { cameraDirection: shot.cameraDirection } : {}),
      actionAndImpact: truncate(actionAndImpact, 1000) ?? shot.id,
      impactMacro: shot.impactMacro,
      environmentFeedback: shot.environmentFeedback,
      irreversibleDamageNote: truncate(shot.irreversibleDamageNote, 240),
      ...(shot.axisLock !== undefined ? { axisLock: shot.axisLock } : {}),
      ...(shot.damageState !== undefined ? { damageState: truncate(shot.damageState, 240) } : {}),
      ...(shot.motifRefId !== undefined ? { motifRefId: shot.motifRefId } : {}),
    };
  });
  const colorScriptText = bible?.colorScript
    ?.slice(0, 4)
    .map((act) => `${act.label}: ${act.palette.join("/")}${act.mood ? ` (${act.mood})` : ""}`)
    .join(" -> ");
  const paletteRule = [bible?.palette?.join(", "), bible?.accentRule, colorScriptText]
    .filter(Boolean)
    .join(". ");
  const cameraSpec = [
    bible?.thematicLens,
    bible?.lightingAndLens,
    bible?.lightingArchitecture,
    bible?.opticalLook,
    bible?.microSurface,
    bible?.motionTexture,
  ]
    .filter(Boolean)
    .join("; ");
  const entityForbidden = bible?.entityLedger?.flatMap((e) => e.forbiddenEffects ?? []) ?? [];
  return CinematicMotionBlueprintSchema.parse({
    ...options,
    track: "cinematic_motion",
    title: spec.title,
    totalDurationSec: spec.totalDurationSec,
    cameraSpec: truncate(cameraSpec || undefined, 400),
    paletteRule: truncate(paletteRule || undefined, 300),
    sceneLock: spec.sceneLock,
    entityBoundaries: bible?.entityLedger?.slice(0, 12).map((entity) => ({
      id: entity.id,
      label: entity.label ?? entity.id,
      noBodyEffects: entity.noPersistentBodyVfx,
      allowedTriggerSources: entity.allowedTriggerSources,
      notes: truncate(
        [
          entity.description,
          entity.state,
          entity.forbiddenEffects?.length
            ? `Avoid: ${entity.forbiddenEffects.join(", ")}`
            : undefined,
        ]
          .filter(Boolean)
          .join(". "),
        300,
      ),
    })),
    segments,
    referenceImages: cinematicReferences(spec),
    customNegatives: [
      ...new Set([
        ...spec.negatives,
        ...(spec.antiDriftNegatives ?? []),
        ...(bible?.forbiddenPatterns ?? []),
        ...(bible?.antiDriftNegatives ?? []),
        ...entityForbidden,
      ]),
    ].slice(0, 32),
  });
}
