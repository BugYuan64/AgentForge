import type { z } from "zod";
import {
  DiffusionExecutionModeSchema,
  type MotionDesignBible,
  MotionDesignBibleSchema,
  PlatformAestheticScorecardSchema,
  type ProposalPacingBlueprint,
  ProposalPacingBlueprintSchema,
  type ProposalSegmentDurationItem,
  ProposalSegmentDurationItemSchema,
  SegmentRhythmIntentSchema,
  StoryBlueprintSchema,
  VideoProductionTrackSchema,
  WorldEngineSpecSchema,
} from "../../../platform/contracts/index.js";
import type {
  DomainDirectorProfile,
  DomainReviewProfile,
} from "../../../platform/contracts/roles.js";
import {
  defaultDirectorRolePort,
  defaultVisualReviewerRolePort,
  defaultWorkerPoolRolePort,
} from "../../../platform/roles/index.js";
import { StoryboardSchema } from "./shared/contracts/index.js";
import { evaluateLongFormShotVarietyGate } from "./shared/directorAdvisories.js";

const MEDIA_IDEATION_RULES = [
  "## Media Phase-1 Proposal Discipline (3–4 Options, Style-Neutral Default, Zero Truncation)",
  "- **Style-Neutral Default**: without a staged style skill, impose ZERO house aesthetic; derive direction verbatim from the user prompt (`themeOverrides` + `visualWorld` carry exact palette/surface/typography).",
  '- Produce **3 to 4** distinct options matching `CreativeProposalBundleSchema` (do NOT inspect TS source files). Keys: `{ schemaVersion: 1, domain: "video"|"image", briefSummary, userIntentAnchor: { corePremise, preservedConstraints[], mandatoryCopy?, explicitStyleCues?, explicitProhibitions? }, recommendedProposalId, comparisonSummary, openQuestions?: [{ id, question, whyItMatters, defaultChoice?, options? }] (max 3), proposals: [...] }`.',
  "- Each `proposals[]` item requires: `id`, `title`, `thematicLens`, `recommendedTheme`, `styleDirection`, `flowStructure` (2..16 beats), `differentiators` (2..8), `toolingAndAssets` (1..12), `tradeoffs` (<=500 chars), `preservedUserConstraints[]`, `creativeExpansions[]`, `visualWorld` (`{ medium, semanticColorPairs, typographyVoice, recurringSymbols }`), `lookAndCraft` (`{ microSurface, lightingArchitecture, colorArc, antiDriftNegatives }`), `cinematography` (`{ shotScaleMix, cameraLanguage, opticalLook, pacingAndMotion }`), `audioDirection` (`{ musicRole, foleyCues, climaxSoundDesign, narrationBalance }`), and `roleModelPlan` (from `context/role-roster.json`, no invented weights).",
  "### Video tracks, story & pacing",
  '- Set `productionTrack` to `"code_motion"` (default: pure procedural code + shared world modules, zero task reference PNGs, zero 2.5D slideshows) or `"diffusion_cinema"` (anchor-locked video via `VisualBibleLock`, `first_frame`/`last_frame`, `diffusionStaging`, text-free footage + Remotion overlays).',
  "- Include `storyBlueprint` (`premise`, `centralConflictOrQuestion`, `protagonistOrCarrier`, `emotionalArc[]`, `turningPoint`, `bookendCallback`, plus `scenePalette` [2–6 scenes for >15s] and `scriptBeats` with `dramaticAction` and optional `externalHookNote`).",
  "- For `code_motion`, include `worldEngineSpec` (`sharedModuleName`, `renderMedium`, `depthLayers` >=2, `reusableEntities`, `lightingMode`, >=2 `sceneModules`, >=3 `cameraPerspectiveRigs`) and `motionDesignBible` (`designLanguage`, `colorRoles`, `typographySystem`, `motionPhysics`, `signatureMotifs`, `transitionGrammar`). Consider `DiegeticStoryHud` and `scroll_wipe`/`pixel_blinds`/`occlusion_wipe` transitions where motivated.",
  "- For `diffusion_cinema`, plan `diffusionStaging` (`occlusionEntry`/`occlusionExit`, `foregroundAnchorProp`, `minimalMotionActing`, `lensGrammar`) and `0.2s` flash / `1.0s` staccato cuts where appropriate.",
  "- Include `pacingBlueprint: { totalTargetDurationSec, rhythmArchetype, minShotSec, maxShotSec, contrastRatio, segments: [{ segmentId, label, musicalSectionRole?, targetDurationSec, durationRangeSec?, shotCount?, perShotDurationsSec?, rhythmIntent, internalMotionBeats, cutRationale, diffusionExecutionMode? }] }`. Mix 0.8–2.2s bursts with 4.5–9.5s holds (`contrastRatio >= 2.2` for >15s; 6–12 grouped sections for >90s; >=2 `internalMotionBeats` for holds >=4.5s).",
].join("\n");

const MEDIA_REFINE_RULES = [
  "## Media Phase-2 Craft Deepening (Style-Neutral Default · Prompt-Driven)",
  "Preserve the user's concrete prompt content and stated aesthetic verbatim without injecting any unrequested preset style.",
  "1. Specify macro and micro surfaces, imperfections, and optical response.",
  "2. Design key, fill, and rim lighting, color-temperature contrast, practical lights, gobos, and atmospheric depth.",
  "3. Define optical character and the post look with AgX/Filmic rolloff, grain, halation, and vignette.",
  "4. Define value grouping, framing, and typographic integration.",
  "5. Specify motion texture with `stepOnFrames`, spring physics and overshoot, secondary motion, and parallax ratios.",
  "6. Write style-locked `antiDriftNegatives`.",
  "7. Route concise `executionTokens` into `forDiffusion`, `forRemotion`, `forBlender`, `forGodot`, and `forVisualReviewer`.",
].join("\n");

const MEDIA_STORYBOARD_RULES = [
  "## Media Storyboard Direction (Style-Neutral Default)",
  "- As `director:video_storyboard_architect`, read `context/locked-proposal.json` when staged, `context/audio-analysis-compact.json` and `context/lyrics-compact.json` when available, and `context/storyboard-schema-hints.json`. Author a cinematic `output/storyboard.json` that conforms to `StoryboardSchema`.",
  "- Carry forward the locked `productionTrack`, `storyBlueprint` (including `scenePalette` and `scriptBeats`), `pacingBlueprint`, and, for `code_motion`, `worldEngineSpec` (including `sceneModules` and `cameraPerspectiveRigs`). Set `proposalBundleId` and `proposalOptionId` from the locked bundle and selected option IDs when staged.",
  "- Every shot MUST specify a concrete `sceneGroup`, `place`, `view`, `shotScale`, `cameraAngle`, `cameraMove`, `cameraDirection` (including `focusTarget` and `depthOfField`), `shotRole`, `matchCutAxis`, `rhythmIntent`, and `narrativeSpec` (including `narrativeFunction`, `storyDelta`, `causalBridgeFromPrev`, `entryVisualState`, and `exitVisualState`). Every hold of 4.5s or more MUST define at least two `internalPhases`.",
  "- Draw from the full `cameraAngle` palette (`eye_level`, `low_angle`, `high_angle`, `dutch`, `over_shoulder`, `birds_eye`, `first_person_pov`, `back_silhouette`, `worms_eye`, `top_down`) and `shotRole` palette (`establishing`, `hero_action`, `detail_insert`, `reaction_closeup`, `memory_flashback`, `spatial_bridge`, `diegetic_ui_beat`, `motif_callback`). Use optional `framingDevice` where motivated (`window_interior`, `moon_gate`, `archway_portal`, `foreground_foliage`, `split_reflection`, `polaroid_card`, `overworld_map`, `frame_within_frame`).",
  "### Mandatory shot variety and intercutting for videos over 15s",
  "- Unless the user explicitly requested `singleViewStyle: true`, vary scene, camera distance, and perspective. Intercut at least two distinct scenes (`sceneGroup` or `place`), or at least three for videos over 45s. Use at least two distinct `cameraAngle` values through 30s and at least three above 30s, including non-eye-level perspectives such as `low_angle`, `top_down`, `birds_eye`, `first_person_pov`, `back_silhouette`, or `worms_eye`.",
  "- Pair 4.0–9.0s emotional anchor holds with interleaved 0.6–2.5s scene, detail, close-up, or punctuation inserts. Use `detail_insert`, `reaction_closeup`, `memory_flashback`, or `spatial_bridge` for the insert's `shotRole`. Include at least one CU/ECU up to 30s and at least two above 30s, targeting 20–40% of shots above 30s.",
  "### Execution by production track",
  "- For `code_motion`, use distinct `sceneModules`, varied `cameraPerspectiveRigs`, `framingDevice`, and exponential pull-outs. At emotional peaks, stage simultaneous top and bottom lyrics when two vocal lines overlap. Proactively use `diegeticHudHint` (rendered via `DiegeticStoryHud`) and `shotRole: diegetic_ui_beat` with a style-neutral variant (`editorial_minimal`, `cinema_hud`, `handwritten_note`, or `pixel_rpg`) and consider `scroll_wipe` or `pixel_blinds` whenever a beat carries an emotional gauge, counter, choice, lyric pun, map cut, or seamless loop.",
  "- For `diffusion_cinema`, pair `native_single` or `chained_extension` anchor holds with `diffusionStaging` and cost-efficient `subclip_burst` close-up or detail clusters. Generate one dynamic 5–6s clip per cluster and trim two or three tight 1.0–2.4s inserts from it. Keep generated footage text-free and place subtitles, HUD elements, and annotations in Remotion overlays.",
].join("\n");

const MEDIA_PLAN_RULES = [
  "## Media Execution Planning by Production Track",
  "- For `code_motion`, schedule `video_world_architect` first to build the shared `sceneModules`, `cameraPerspectiveRigs`, and reusable entities. Make each `video_shot_coder` task depend on that shared world and assign two to four shots per shard.",
  "- For `diffusion_cinema`, establish `VisualBibleLock` first, then generate anchor holds and `subclip_burst` detail clips. Prepare clips with `trim_video` or `speed_ramp_video` as needed, run `verify_clip` on the prepared shots, and composite the verified clips with Remotion overlays.",
].join("\n");

function clipStr(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxLen) return trimmed;
  const lastCodeUnit = trimmed.charCodeAt(maxLen - 1);
  const end = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? maxLen - 1 : maxLen;
  return trimmed.slice(0, end).trim() || undefined;
}

function clipStrMin(value: unknown, minLen: number, maxLen: number): string | undefined {
  const s = clipStr(value, maxLen);
  return s && s.length >= minLen ? s : undefined;
}

function clipStrList(value: unknown, maxItems: number, maxItemLen: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .map((entry) => {
      if (typeof entry === "string") return clipStr(entry, maxItemLen);
      if (entry && typeof entry === "object") {
        const obj = entry as Record<string, unknown>;
        const joined = [obj.phase, obj.time, obj.title, obj.summary, obj.description, obj.text]
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .join(": ");
        return clipStr(joined || JSON.stringify(entry), maxItemLen);
      }
      return undefined;
    })
    .filter((item): item is string => Boolean(item))
    .slice(0, maxItems);
  return out.length > 0 ? out : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseOptional<Output, Input>(
  schema: z.ZodType<Output, z.ZodTypeDef, Input>,
  value: unknown,
): Output | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function enumKey(
  value: unknown,
  aliases: Readonly<Record<string, string>> = {},
): string | undefined {
  if (typeof value !== "string") return undefined;
  const key = value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return Object.hasOwn(aliases, key) ? aliases[key] : key;
}

function numericValue(raw: unknown): number | undefined {
  const value = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clipTextList(value: unknown, maxItems: number, maxItemLen: number): string[] | undefined {
  const items: unknown[] = Array.isArray(value) ? value : [value];
  return clipStrList(
    items.filter((item) => typeof item === "string"),
    maxItems,
    maxItemLen,
  );
}

function populatedFields<T extends object>(fields: T): T | undefined {
  return Object.values(fields).some((value) => value !== undefined) ? fields : undefined;
}

function normalizeCinematography(raw: unknown): Record<string, unknown> | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const out = {
    ...(clipStrMin(obj.shotScaleMix, 2, 320)
      ? { shotScaleMix: clipStrMin(obj.shotScaleMix, 2, 320) }
      : {}),
    ...(clipStrMin(obj.cameraLanguage, 2, 360)
      ? { cameraLanguage: clipStrMin(obj.cameraLanguage, 2, 360) }
      : {}),
    ...(clipStrMin(obj.opticalLook, 2, 320)
      ? { opticalLook: clipStrMin(obj.opticalLook, 2, 320) }
      : {}),
    ...(clipStrMin(obj.pacingAndMotion, 2, 360)
      ? { pacingAndMotion: clipStrMin(obj.pacingAndMotion, 2, 360) }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeAudioDirection(raw: unknown): Record<string, unknown> | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const out = {
    ...(clipStrMin(obj.musicRole, 2, 240) ? { musicRole: clipStrMin(obj.musicRole, 2, 240) } : {}),
    ...(clipStrList(obj.foleyCues, 12, 120)
      ? { foleyCues: clipStrList(obj.foleyCues, 12, 120) }
      : {}),
    ...(clipStrMin(obj.climaxSoundDesign, 2, 240)
      ? { climaxSoundDesign: clipStrMin(obj.climaxSoundDesign, 2, 240) }
      : {}),
    ...(clipStrMin(obj.narrationBalance, 2, 180)
      ? { narrationBalance: clipStrMin(obj.narrationBalance, 2, 180) }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeMotionDesignBible(raw: unknown): MotionDesignBible | undefined {
  const bible = asRecord(raw);
  if (!bible) return undefined;

  const { designLanguage, typographySystem, motionPhysics } = MotionDesignBibleSchema.shape;
  const colorRoles = Object.entries(asRecord(bible.colorRoles) ?? {}).flatMap(([role, value]) => {
    const key = clipStr(role, 40);
    const color = clipStr(value, 48);
    return key && color ? [[key, color] as const] : [];
  });
  const typography = asRecord(bible.typographySystem);
  const typographyFields = typographySystem.unwrap().shape;
  const physics = asRecord(bible.motionPhysics);
  const physicsFields = motionPhysics.unwrap().shape;

  return populatedFields({
    designLanguage: parseOptional(designLanguage, enumKey(bible.designLanguage)),
    colorRoles: colorRoles.length > 0 ? Object.fromEntries(colorRoles) : undefined,
    typographySystem:
      typography &&
      populatedFields({
        displayFont: clipStr(typography.displayFont, 160),
        bodyFont: clipStr(typography.bodyFont, 160),
        monoFont: clipStr(typography.monoFont, 160),
        scaleRatio: parseOptional(typographyFields.scaleRatio, numericValue(typography.scaleRatio)),
        motionBehavior: parseOptional(
          typographyFields.motionBehavior,
          enumKey(typography.motionBehavior),
        ),
      }),
    motionPhysics:
      physics &&
      populatedFields({
        personality: parseOptional(physicsFields.personality, enumKey(physics.personality)),
        defaultDamping: parseOptional(
          physicsFields.defaultDamping,
          numericValue(physics.defaultDamping),
        ),
        defaultStiffness: parseOptional(
          physicsFields.defaultStiffness,
          numericValue(physics.defaultStiffness),
        ),
        stepOnFrames: parseOptional(physicsFields.stepOnFrames, numericValue(physics.stepOnFrames)),
      }),
    signatureMotifs: clipTextList(bible.signatureMotifs, 10, 120),
    transitionGrammar: clipTextList(bible.transitionGrammar, 8, 120),
  });
}

function sumDurationsSec(durations: number[]): number {
  const sum = durations.reduce((total, duration) => total + duration, 0);
  return Number(sum.toPrecision(15));
}

function normalizePacingSegment(
  raw: unknown,
  index: number,
): ProposalSegmentDurationItem | undefined {
  const segment = asRecord(raw);
  if (!segment) return undefined;

  const fields = ProposalSegmentDurationItemSchema.shape;
  const shotDurations = parseOptional(
    fields.perShotDurationsSec,
    Array.isArray(segment.perShotDurationsSec)
      ? segment.perShotDurationsSec.map(numericValue)
      : undefined,
  );
  const perShotDurationsSec = shotDurations?.length ? shotDurations : undefined;
  const targetDurationSec =
    parseOptional(fields.targetDurationSec, numericValue(segment.targetDurationSec)) ??
    parseOptional(
      fields.targetDurationSec,
      perShotDurationsSec && sumDurationsSec(perShotDurationsSec),
    );
  if (targetDurationSec === undefined) return undefined;

  const segmentId = clipStr(segment.segmentId, 40) ?? `segment-${index + 1}`;
  const durationRangeSec = parseOptional(
    fields.durationRangeSec,
    Array.isArray(segment.durationRangeSec)
      ? segment.durationRangeSec.map(numericValue)
      : undefined,
  );
  return {
    segmentId,
    label: clipStr(segment.label, 120) ?? segmentId,
    musicalSectionRole: clipStr(segment.musicalSectionRole, 32),
    targetDurationSec,
    durationRangeSec:
      durationRangeSec && durationRangeSec[0] <= durationRangeSec[1] ? durationRangeSec : undefined,
    shotCount:
      perShotDurationsSec?.length ??
      parseOptional(fields.shotCount, numericValue(segment.shotCount)) ??
      1,
    perShotDurationsSec,
    rhythmIntent:
      parseOptional(
        SegmentRhythmIntentSchema,
        enumKey(segment.rhythmIntent, {
          sting: "stinger",
          impact: "impact_burst",
          burst: "impact_burst",
          build: "escalation",
          narrative: "narrative_flow",
          breathe: "breath_hold",
          breathing_hold: "breath_hold",
          release: "resolution",
        }),
      ) ?? "narrative_flow",
    internalMotionBeats: clipTextList(segment.internalMotionBeats, 6, 160) ?? [
      "Develop the focal action before the cut.",
    ],
    cutRationale:
      clipStrMin(segment.cutRationale, 4, 240) ?? "Cut as the segment's visual beat resolves.",
    diffusionExecutionMode: parseOptional(
      DiffusionExecutionModeSchema,
      enumKey(segment.diffusionExecutionMode, {
        single: "native_single",
        native: "native_single",
        burst: "subclip_burst",
        extend: "chained_extension",
        extension: "chained_extension",
        speed_ramp: "speed_ramp_stretch",
      }),
    ),
  };
}

function normalizePacingBlueprint(raw: unknown): ProposalPacingBlueprint | undefined {
  const blueprint = asRecord(raw);
  if (!blueprint || !Array.isArray(blueprint.segments)) return undefined;

  const segments = blueprint.segments
    .map(normalizePacingSegment)
    .filter((segment): segment is ProposalSegmentDurationItem => segment !== undefined)
    .slice(0, 32);
  if (segments.length < 2) return undefined;

  const shotDurations = segments.flatMap(
    (segment) => segment.perShotDurationsSec ?? [segment.targetDurationSec / segment.shotCount],
  );
  const minShotSec = Math.min(...shotDurations);
  const maxShotSec = Math.max(...shotDurations);
  return parseOptional(ProposalPacingBlueprintSchema, {
    totalTargetDurationSec: sumDurationsSec(segments.map((segment) => segment.targetDurationSec)),
    rhythmArchetype: clipStrMin(blueprint.rhythmArchetype, 2, 160) ?? "Segment-led pacing",
    minShotSec,
    maxShotSec,
    contrastRatio: Math.min(maxShotSec / minShotSec, 40),
    segments,
  });
}

function normalizeStoryBlueprint(raw: unknown): z.infer<typeof StoryBlueprintSchema> | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const emotionalArc = clipStrList(obj.emotionalArc, 16, 200);
  const candidate = {
    ...obj,
    ...(emotionalArc ? { emotionalArc } : {}),
  };
  return parseOptional(StoryBlueprintSchema, candidate);
}

function normalizeWorldEngineSpec(raw: unknown): z.infer<typeof WorldEngineSpecSchema> | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const renderMedium = enumKey(obj.renderMedium, {
    canvas2d: "canvas2d_theater",
    canvas: "canvas2d_theater",
    canvas_2d: "canvas2d_theater",
    webgl: "webgl_shader_world",
    shader: "webgl_shader_world",
    glsl: "webgl_shader_world",
    threejs: "threejs_procedural_diorama",
    three: "threejs_procedural_diorama",
    "3d": "threejs_procedural_diorama",
    svg: "svg_morph_editorial",
    vector: "svg_morph_editorial",
    mixed: "mixed_procedural",
  });
  const candidate = {
    ...obj,
    ...(renderMedium ? { renderMedium } : {}),
  };
  return parseOptional(WorldEngineSpecSchema, candidate);
}

export const mediaDirectorProfile: DomainDirectorProfile = {
  domain: "video",
  supportedModes: ["ideation", "refine", "plan", "storyboard"],
  defaultMaxRepairAttempts: (mode) => (mode === "storyboard" ? 2 : 1),
  resolveRoleInstance({ mode }) {
    return mode === "ideation" ? "video_story_ideator" : "video_storyboard_architect";
  },
  buildModeRules({ mode }) {
    if (mode === "ideation") return MEDIA_IDEATION_RULES;
    if (mode === "refine") return MEDIA_REFINE_RULES;
    if (mode === "storyboard") return MEDIA_STORYBOARD_RULES;
    return MEDIA_PLAN_RULES;
  },
  normalizeOutput(mode, rawObj) {
    if (mode !== "storyboard") return rawObj;
    const storyboard = asRecord(rawObj.storyboard) ?? rawObj;
    return storyboard.schemaVersion === 1 ? storyboard : { ...storyboard, schemaVersion: 1 };
  },
  normalizeProposalOption(rawOpt, baseOpt) {
    const productionTrack = parseOptional(
      VideoProductionTrackSchema,
      enumKey(rawOpt.productionTrack, {
        code: "code_motion",
        code_only: "code_motion",
        procedural: "code_motion",
        procedural_motion: "code_motion",
        remotion: "code_motion",
        diffusion: "diffusion_cinema",
        cinematic_diffusion: "diffusion_cinema",
      }),
    );
    const motionDesignBible = normalizeMotionDesignBible(rawOpt.motionDesignBible);
    const pacingBlueprint = normalizePacingBlueprint(rawOpt.pacingBlueprint);
    const cinematography = normalizeCinematography(rawOpt.cinematography);
    const audioDirection = normalizeAudioDirection(rawOpt.audioDirection);
    return {
      ...baseOpt,
      productionTrack,
      motionDesignBible,
      pacingBlueprint,
      storyBlueprint: normalizeStoryBlueprint(rawOpt.storyBlueprint),
      worldEngineSpec: normalizeWorldEngineSpec(rawOpt.worldEngineSpec),
      ...(cinematography ? { cinematography } : { cinematography: undefined }),
      ...(audioDirection ? { audioDirection } : { audioDirection: undefined }),
    };
  },
  validateOutput({ mode, domain, rawObj, parsedArtifact }) {
    if (domain !== "video") {
      return { ok: true, blockingIssues: [] };
    }

    if (mode === "storyboard") {
      const storyboard = asRecord(rawObj?.storyboard) ?? rawObj ?? {};
      const styleBible = asRecord(storyboard.styleBible) ?? {};
      const droppedKeys = ["sourceClips", "masterIds", "diffusionPlan"].filter(
        (key) => Object.hasOwn(storyboard, key) || Object.hasOwn(rawObj ?? {}, key),
      );
      if (Object.hasOwn(styleBible, "medium")) droppedKeys.push("styleBible.medium");
      const warnings = droppedKeys.map(
        (key) => `StoryboardSchema drops unrecognized key '${key}'.`,
      );
      const parsed = StoryboardSchema.safeParse(parsedArtifact);
      if (!parsed.success) {
        const groups = new Map<string, { path: string; message: string; count: number }>();
        let invalidShotKind = false;
        for (const issue of parsed.error.issues) {
          const path =
            issue.path
              .map((segment) => (typeof segment === "number" ? "[*]" : segment))
              .join(".")
              .replaceAll(".[*]", "[*]") || "(root)";
          const key = JSON.stringify([path, issue.message]);
          const group = groups.get(key) ?? { path, message: issue.message, count: 0 };
          group.count++;
          groups.set(key, group);
          invalidShotKind ||=
            path === "shots[*].kind" && issue.code === "invalid_union_discriminator";
        }
        return {
          ok: false,
          blockingIssues: [...groups.values()]
            .slice(0, 25)
            .map(
              ({ path, message, count }) => `${path}${count > 1 ? ` (${count}x)` : ""}: ${message}`,
            ),
          ...(warnings.length ? { warnings } : {}),
          repairPromptHint: [
            "Fix the StoryboardSchema validation issues in output/storyboard.json.",
            ...(invalidShotKind
              ? [
                  'For diffusion clips, use TemplateShotSchema: kind: "template", componentId: "video_clip", props, and internalPhases: [{ label, startFraction, endFraction, visualAction }].',
                ]
              : []),
          ].join(" "),
        };
      }

      const varietyGate = evaluateLongFormShotVarietyGate(parsed.data);
      warnings.push(...varietyGate.warnings);
      if (!varietyGate.ok) {
        return {
          ok: false,
          blockingIssues: varietyGate.blockingIssues,
          warnings,
          repairPromptHint: varietyGate.repairPromptHint,
        };
      }
      return {
        ok: true,
        blockingIssues: [],
        ...(warnings.length ? { warnings } : {}),
      };
    }

    if (mode !== "ideation") {
      return { ok: true, blockingIssues: [] };
    }

    const proposals = asRecord(parsedArtifact)?.proposals;
    if (!Array.isArray(proposals)) return { ok: true, blockingIssues: [] };

    const blockingIssues: string[] = [];
    const warnings: string[] = [];
    for (const [index, proposal] of proposals.entries()) {
      const option = asRecord(proposal);
      const pacing = asRecord(option?.pacingBlueprint);
      const contrastRatio = numericValue(pacing?.contrastRatio);
      const optionId = clipStr(option?.id, 40) ?? String(index + 1);
      const totalTargetDurationSec = numericValue(pacing?.totalTargetDurationSec);
      if (contrastRatio !== undefined && contrastRatio < 2.2) {
        if (totalTargetDurationSec !== undefined && totalTargetDurationSec <= 15) {
          warnings.push(
            `Short video option ${optionId} (${totalTargetDurationSec}s) has pacingBlueprint.contrastRatio ${contrastRatio} (< 2.2); allowed in fast/short scope.`,
          );
        } else {
          blockingIssues.push(
            `Video option ${optionId} has pacingBlueprint.contrastRatio ${contrastRatio}, below 2.2.`,
          );
        }
      }

      if ((numericValue(pacing?.totalTargetDurationSec) ?? 0) > 15) {
        const story = asRecord(option?.storyBlueprint);
        if (!story) {
          warnings.push(
            `Video option ${optionId} is longer than 15s and is missing storyBlueprint.`,
          );
        } else if (!Array.isArray(story.scenePalette) || story.scenePalette.length === 0) {
          warnings.push(
            `Video option ${optionId} is longer than 15s and is missing storyBlueprint.scenePalette.`,
          );
        }
      }
    }

    return {
      ok: blockingIssues.length === 0,
      blockingIssues,
      ...(warnings.length ? { warnings } : {}),
      ...(blockingIssues.length
        ? {
            repairPromptHint:
              "Ensure every video option's pacingBlueprint mixes short bursts and longer holds with contrastRatio >= 2.2.",
          }
        : {}),
    };
  },
  defaultToolingFallback: () => ["remotion-core"],
  defaultSkillSearchRoots: () => [
    "domains/video/skills/domain",
    "domains/video/skills/styles",
    "host/skills",
  ],
};

export function findFailingAestheticAxes(
  scorecard?: Readonly<Record<string, unknown>>,
): Array<[string, number]> {
  if (!scorecard) return [];
  return Object.entries(scorecard).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] < 6,
  );
}

export const VIDEO_REVIEW_ROLE_INSTANCES = [
  "video_story_critic",
  "video_diffusion_critic",
  "video_clip_critic",
  "video_keyframe_critic",
] as const;

function isMicroCriticInstance(value?: string): boolean {
  return value === "video_clip_critic" || value === "video_keyframe_critic";
}

function requestedVisualApproval(verdict: unknown): boolean {
  return typeof verdict === "string" && /^approve(?:d)?$/i.test(verdict.trim());
}

export const VIDEO_APPROVAL_SCORECARD_REQUIREMENT =
  "verdict 'approve' requires aestheticScorecard with all 7 numeric axes (0..10), including narrativeArc.";
const VIDEO_SCORECARD_REPAIR_HINT =
  "Provide all 7 numeric axes (0..10) in aestheticScorecard including narrativeArc.";

export const mediaReviewProfile: DomainReviewProfile = {
  domain: "video",
  resolveRoleInstance(evidence, ctx) {
    if (ctx?.roleInstance) return ctx.roleInstance;
    if (ctx?.taskMode === "clip_critic" || evidence.reviewScope === "clip")
      return "video_clip_critic";
    if (ctx?.taskMode === "keyframe_critic" || evidence.reviewScope === "keyframe") {
      return "video_keyframe_critic";
    }
    if (evidence.referenceImagePaths?.length || ctx?.brief?.toLowerCase().includes("diffusion")) {
      return "video_diffusion_critic";
    }
    return "video_story_critic";
  },
  evidencePromptHints: [
    "Use `read_file` to inspect attachments directly, including opening-strip-0-3s.png, continuity-sheet.png, drop-climax-strip.png, and contact-sheet.png when present. Do not run shell or Python commands to inspect evidence.",
    "Check the tail hold frame, framing, typography and subtitle legibility, exposure and color-temperature continuity across cuts, and each `styleFidelityChecks` requirement. Flag clipped text and unintended black or frozen frames. Flag storyless visual wallpaper for revision on either track.",
    'For videos over 15s without an explicit `singleViewStyle` request, audit `continuity-sheet.png` and `drop-climax-strip.png` for genuine shot-scale variety with CU/ECU detail inserts, shifts in perspective including non-eye-level angles, and intercutting among distinct scenes. Score both `compositionDepth` and `motionBeatEnergy` below 6 and return `verdict: "revise"` if the video stays at one camera angle and distance.',
    "For `code_motion`, require active, multi-phase procedural motion, typography/geometry/shader/3D choreography, and pacing contrast. Return `revise` for any static-image or 2.5D parallax slideshow.",
    "For `diffusion_cinema`, reward intentional `minimalMotionActing` when lighting and micro-expressions carry the performance through a hold. Treat AI morphing, cropped heads, floating props, abrupt style breaks, and spatial teleportation as blocking issues and return `revise`.",
    'For full-project reviews, give each of the 7 `aestheticScorecard` axes a score from 0 to 10. Include `openingHook`, `compositionDepth`, `identityCohesion`, `motionBeatEnergy`, `typographyIntegration`, `lightingFinish`, and `narrativeArc` (story coherence, emotional escalation, motif evolution, and bookend callback). NEVER return `verdict: "approve"` if any axis is below 6/10.',
    "For the `video_clip_critic` instance, apply only this rubric. Inspect the single-clip verify strip for floating or disconnected objects, headgear and armor drift against `entityTruths`, unintended jump cuts, and blur or wipes that obscure continuity. Cite affected frames or time ranges.",
    "For the `video_keyframe_critic` instance, apply only this rubric. Inspect pre-video anchor frames for the required motif prop, opening extreme close-up (ECU) framing, helmet and costume consistency with the identity lock, and zero visible text or borders. Identify the affected anchor for each defect.",
  ],
  normalizeRawOutput(body, evidence) {
    if (
      evidence.reviewScope !== "clip" &&
      evidence.reviewScope !== "keyframe" &&
      requestedVisualApproval(body.verdict)
    ) {
      return body;
    }
    const scorecard = asRecord(body.aestheticScorecard);
    if (!scorecard) return body;

    const normalizedScorecard = Object.fromEntries(
      Object.keys(PlatformAestheticScorecardSchema.shape).flatMap((axis) => {
        if (!Object.hasOwn(scorecard, axis)) return [];
        const score = scorecard[axis];
        const normalized =
          typeof score === "number" && Number.isFinite(score)
            ? Math.max(0, Math.min(10, score))
            : score;
        return [[axis, normalized]];
      }),
    );
    return { ...body, aestheticScorecard: normalizedScorecard };
  },
  validateReport({ report, rawBody, roleInstance }) {
    // The dispatcher can downgrade the parsed verdict before validating the raw output.
    const requiresScorecard =
      !isMicroCriticInstance(roleInstance) &&
      (report.verdict === "approve" || requestedVisualApproval(rawBody.verdict));
    const parsed = Object.hasOwn(rawBody, "aestheticScorecard")
      ? PlatformAestheticScorecardSchema.safeParse(rawBody.aestheticScorecard)
      : undefined;

    if (requiresScorecard && (!parsed?.success || typeof parsed.data.narrativeArc !== "number")) {
      return {
        ok: false,
        blockingIssues: [VIDEO_APPROVAL_SCORECARD_REQUIREMENT],
        repairPromptHint: VIDEO_SCORECARD_REPAIR_HINT,
      };
    }
    if (!parsed) {
      return { ok: true, artifact: report, blockingIssues: [] };
    }

    if (
      parsed.success &&
      (!Object.hasOwn(parsed.data, "narrativeArc") || typeof parsed.data.narrativeArc === "number")
    ) {
      return { ok: true, artifact: report, blockingIssues: [] };
    }
    return {
      ok: false,
      blockingIssues: [
        "aestheticScorecard must contain all six visual axes with numeric scores from 0 to 10, and a numeric narrativeArc score when provided.",
      ],
      repairPromptHint: VIDEO_SCORECARD_REPAIR_HINT,
    };
  },
  evaluateDomainVerdict(report, evidence) {
    if (report.verdict !== "approve") return report;

    const isMicroCritic = evidence.reviewScope === "clip" || evidence.reviewScope === "keyframe";
    const missingApprovalAxes =
      !isMicroCritic && typeof report.aestheticScorecard?.narrativeArc !== "number";
    const failingAxes = findFailingAestheticAxes(report.aestheticScorecard);
    if (!missingApprovalAxes && failingAxes.length === 0) return report;

    const scores = failingAxes.map(([axis, score]) => `${axis} (${score})`).join(", ");
    return {
      ...report,
      verdict: "revise",
      affectedTargetIds: [...new Set([...report.affectedTargetIds, evidence.projectId])],
      issues: [
        ...report.issues,
        {
          targetId: evidence.projectId,
          severity: "blocking",
          category: "style_fidelity",
          message: missingApprovalAxes
            ? VIDEO_APPROVAL_SCORECARD_REQUIREMENT
            : `Aesthetic scores below 6/10 include ${scores}.`,
          suggestedFix: missingApprovalAxes
            ? VIDEO_SCORECARD_REPAIR_HINT
            : "Revise the visuals on each listed axis and submit updated review sheets.",
        },
      ],
    };
  },
  defaultRubricSkills: ["visual-qc-review"],
  defaultSkillSearchRoots: [
    "domains/video/skills/domain",
    "domains/video/skills/styles",
    "host/skills",
  ],
};

export function registerVideoRoleProfiles(): void {
  defaultDirectorRolePort.registerProfile(mediaDirectorProfile, { replace: true });
  defaultVisualReviewerRolePort.registerProfile(mediaReviewProfile, { replace: true });
  for (const slot of [
    {
      roles: ["video_shot_coder", "shot_coder"],
      description: "Parallel Remotion TSX shot coding worker slot.",
      defaultSkills: ["ui-demo", "data-viz"],
      defaultMaxConcurrency: 4,
      defaultTimeoutSec: 1800,
    },
    {
      roles: ["video_template_filler", "template_filler"],
      description: "Parallel template props filling worker slot.",
      defaultSkills: ["marketing-batch", "motion-poster"],
      defaultMaxConcurrency: 4,
      defaultTimeoutSec: 1800,
    },
    {
      roles: ["video_world_architect"],
      description: "Shared procedural world design and implementation worker slot.",
      defaultSkills: ["procedural-world-craft", "custom-shot-authoring"],
      defaultMaxConcurrency: 1,
      defaultTimeoutSec: 1800,
    },
  ]) {
    const { roles, ...slotConfig } = slot;
    for (const role of roles) {
      defaultWorkerPoolRolePort.registerSlot(
        { ...slotConfig, role, domain: "video" },
        { replace: true },
      );
    }
  }
}

export const registerMediaRoleProfiles = registerVideoRoleProfiles;

registerVideoRoleProfiles();
