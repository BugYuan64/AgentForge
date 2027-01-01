import {
  type CompiledPromptPackage,
  CompiledPromptPackageSchema,
  type EntityLedgerEntry,
  type ExecutionTokens,
  ExecutionTokensSchema,
  type GamePromptSpec,
  type GenreGrammar,
  type ImagePromptSpec,
  type ModelingPromptSpec,
  type ProjectBible,
  ProjectBibleSchema,
  type PromptRefInput,
  type PromptSpecInput,
  PromptSpecInputSchema,
  type ReferenceBindingRecord,
  type ShotPromptSpec,
  type TargetCapabilityDescriptor,
  TargetCapabilityDescriptorSchema,
  VISUAL_REVIEW_CHECK_MAX_CHARS,
  VISUAL_REVIEW_CHECK_MAX_COUNT,
  type VideoPromptSpec,
} from "../contracts/index.js";
import {
  findBareIndexReferences,
  hasAntiLeakageClause,
  isRealtimeModelingDelivery,
  lintPromptSpec,
} from "./linter.js";

const DEFAULT_PROMPT_LIMIT = 8000;
const DEFAULT_NEGATIVE_LIMIT = 2500;
const ANTI_LEAKAGE_CLAUSE =
  "Anti-leakage: Do not copy sample text, logos, watermarks, or unrelated sample subjects from reference sheets; borrow only traits permitted by each reference role.";

export interface CompilePromptSpecOptions {
  bible?: ProjectBible;
  target?: TargetCapabilityDescriptor;
  specId?: string;
  revision?: number;
  now?: string;
}

interface PromptBlock {
  text: string;
  priority: "immutable" | "critical" | "normal" | "low";
}

type ContinuityLocks = Partial<
  Record<"axisLock" | "screenDirection" | "damageState" | "motifRefId", string>
>;
type ContinuityShot = ShotPromptSpec &
  ContinuityLocks & { handoff?: NonNullable<ShotPromptSpec["handoff"]> & ContinuityLocks };
type CompilePromptInput =
  | Exclude<PromptSpecInput, VideoPromptSpec>
  | (Omit<VideoPromptSpec, "shots"> & { shots: ContinuityShot[] });

function clean(value: unknown): string | undefined {
  const trimmed = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : undefined;
  return trimmed ? trimmed : undefined;
}

function dedupeStrings(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const val = clean(raw);
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
  }
  return out;
}

function safeTruncate(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit === 1) return "…";
  let end = limit - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, Math.max(0, end)).trimEnd()}…`;
}

function formatSemanticColors(pairs: ProjectBible["semanticColorPairs"]): string | undefined {
  const entries = Object.entries(pairs ?? {});
  if (!entries.length) return undefined;
  return entries
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join("->") : value}`)
    .join(", ");
}

function dedupeEntityLedger(
  entries: readonly EntityLedgerEntry[] | undefined,
): EntityLedgerEntry[] {
  if (!entries?.length) return [];
  const map = new Map<string, EntityLedgerEntry>();
  for (const entry of entries) {
    const key = entry.id.trim().toLowerCase();
    map.set(key, entry);
  }
  return [...map.values()];
}

function formatBibleBlocks(
  bible: ProjectBible | undefined,
  effectiveGrammar: readonly GenreGrammar[],
): PromptBlock[] {
  if (!bible) return [];
  const critical: string[] = [];
  const extras: string[] = [];

  if (clean(bible.worldMedium)) critical.push(`- World medium: ${clean(bible.worldMedium)}`);
  if (clean(bible.thematicLens)) critical.push(`- Thematic lens: ${clean(bible.thematicLens)}`);
  if (effectiveGrammar.length) critical.push(`- Genre grammar: ${effectiveGrammar.join(", ")}`);
  if (bible.palette?.length) critical.push(`- Palette: ${bible.palette.join(", ")}`);
  const semantic = formatSemanticColors(bible.semanticColorPairs);
  if (semantic) critical.push(`- Semantic colour pairs: ${semantic}`);
  if (clean(bible.typographyVoice)) {
    critical.push(`- Typography voice: ${clean(bible.typographyVoice)}`);
  }
  if (bible.recurringSymbols?.length) {
    critical.push(`- Recurring symbols: ${bible.recurringSymbols.join(", ")}`);
  }
  if (clean(bible.accentRule)) critical.push(`- Accent rule: ${clean(bible.accentRule)}`);
  if (clean(bible.lightingAndLens)) {
    critical.push(`- Lighting and lens: ${clean(bible.lightingAndLens)}`);
  }

  const ledger = dedupeEntityLedger(bible.entityLedger);
  if (ledger.length) {
    critical.push("- Entity ledger:");
    for (const entity of ledger) {
      const parts = [
        `${entity.label ?? entity.id} (${entity.id}, ${entity.kind}): ${entity.description}`,
      ];
      if (clean(entity.state)) parts.push(`state=${clean(entity.state)}`);
      if (entity.noPersistentBodyVfx === true) {
        parts.push("no persistent body effects (contact/trigger only)");
      }
      if (entity.allowedTriggerSources.length) {
        parts.push(`triggers=${entity.allowedTriggerSources.join("/")}`);
      }
      if (entity.forbiddenEffects.length) {
        parts.push(`forbid=${entity.forbiddenEffects.join("/")}`);
      }
      critical.push(`  - ${parts.join("; ")}`);
    }
  }

  const craftNormal: string[] = [];
  if (clean(bible.microSurface)) craftNormal.push(`- Micro-surface: ${clean(bible.microSurface)}`);
  if (clean(bible.lightingArchitecture)) {
    craftNormal.push(`- Lighting architecture: ${clean(bible.lightingArchitecture)}`);
  }
  if (clean(bible.opticalLook)) craftNormal.push(`- Optical look: ${clean(bible.opticalLook)}`);
  if (clean(bible.motionTexture)) {
    craftNormal.push(`- Motion texture: ${clean(bible.motionTexture)}`);
  }
  if (bible.stepOnFrames !== undefined) {
    craftNormal.push(`- Frame cadence: step-on-${bible.stepOnFrames}`);
  }
  if (bible.colorScript?.length) {
    craftNormal.push("- Color script:");
    for (const act of bible.colorScript) {
      const details = [
        `palette=[${act.palette.join(", ")}]`,
        clean(act.mood) ? `mood=${clean(act.mood)}` : undefined,
        clean(act.lighting) ? `lighting=${clean(act.lighting)}` : undefined,
      ].filter(Boolean);
      craftNormal.push(`  - ${act.label} (${act.actId}): ${details.join("; ")}`);
    }
  }
  if (bible.antiDriftNegatives?.length) {
    craftNormal.push(
      `- Anti-drift guardrails: ${dedupeStrings(bible.antiDriftNegatives).join(", ")}`,
    );
  }
  if (clean(bible.soundPalette)) extras.push(`- Sound palette: ${clean(bible.soundPalette)}`);
  if (clean(bible.notes)) extras.push(`- Bible notes: ${clean(bible.notes)}`);

  const blocks: PromptBlock[] = [];
  if (critical.length) {
    blocks.push({ text: `## Project Bible\n${critical.join("\n")}`, priority: "critical" });
  }
  if (craftNormal.length) {
    blocks.push({
      text: `## Color Script & Style Craft\n${craftNormal.join("\n")}`,
      priority: "normal",
    });
  }
  if (extras.length) {
    blocks.push({ text: `## World Context & Sound\n${extras.join("\n")}`, priority: "low" });
  }
  return blocks;
}

function collectBindings(
  refs: readonly PromptRefInput[],
  target: TargetCapabilityDescriptor | undefined,
  adaptations: string[],
): ReferenceBindingRecord[] {
  const supported = target?.supportedRefRoles ?? [];
  const bindings: ReferenceBindingRecord[] = [];
  for (const ref of refs) {
    const allowed = !supported.length || supported.includes(ref.role);
    if (!allowed) adaptations.push(`dropped_unsupported_ref:${ref.role}`);
    bindings.push({
      role: ref.role,
      ...(ref.label ? { label: ref.label } : {}),
      ...(ref.gridCell ? { gridCell: ref.gridCell } : {}),
      ...(ref.refId ? { refId: ref.refId } : {}),
      ...(ref.sourcePath ? { sourcePath: ref.sourcePath } : {}),
      included: allowed,
      ...(allowed
        ? {}
        : { droppedReason: `Target '${target?.providerId}' does not support role '${ref.role}'.` }),
    });
  }
  return bindings;
}

export function findResidualReferenceIndices(text: string): string[] {
  return findBareIndexReferences(text, { includeReferenceTokens: true });
}

function requiresReferenceDeindexing(target: TargetCapabilityDescriptor | undefined): boolean {
  return (
    target?.deindexRequired === true ||
    target?.domain === "image" ||
    (target?.videoModes !== undefined && !target.videoModes.includes("full_ref"))
  );
}

// Keep raw filesystem paths and internal refIds out of positivePrompt text.
function formatReferenceBlock(
  bindings: readonly ReferenceBindingRecord[],
  refs: readonly PromptRefInput[],
  deindex: boolean,
): PromptBlock | undefined {
  const active = bindings
    .map((binding, idx) => ({ binding, note: clean(refs[idx]?.notes) }))
    .filter((entry) => entry.binding.included);
  if (!active.length) return undefined;
  const lines = [
    "Each reference has one isolated role. Do not blend cues across different roles.",
    ...active.map(({ binding, note }, index) => {
      const label = clean(binding.label);
      const indexedLabel =
        deindex && label !== undefined && findResidualReferenceIndices(label).includes(label);
      const details = [
        binding.label && !indexedLabel ? `label="${binding.label}"` : undefined,
        binding.gridCell ? `gridCell="${binding.gridCell}"` : undefined,
        note ? `note="${note}"` : undefined,
      ].filter(Boolean);
      const roleLabel = deindex
        ? binding.role.replaceAll("_", " ")
        : `Reference ${index + 1} [${binding.role}]`;
      return `- ${roleLabel}${details.length ? `: ${details.join(", ")}` : ""}`;
    }),
    ANTI_LEAKAGE_CLAUSE,
  ];
  return { text: `## Reference Role Isolation\n${lines.join("\n")}`, priority: "critical" };
}

function buildImageBlocks(spec: ImagePromptSpec): PromptBlock[] {
  const blocks: PromptBlock[] = [];
  const coreLines = [
    spec.title ? `Title: ${spec.title}` : undefined,
    spec.aspectRatio ? `Aspect ratio: ${spec.aspectRatio}` : undefined,
    spec.language ? `Language context: ${spec.language}` : undefined,
    `Subject truth: ${spec.subjectTruth}`,
    spec.styleDirection ? `Style direction: ${spec.styleDirection}` : undefined,
  ].filter(Boolean);
  blocks.push({ text: `## Image Spec\n${coreLines.join("\n")}`, priority: "immutable" });

  const craftLines = [
    clean(spec.microSurface) ? `Micro-surface: ${clean(spec.microSurface)}` : undefined,
    clean(spec.lightingArchitecture)
      ? `Lighting architecture: ${clean(spec.lightingArchitecture)}`
      : undefined,
    clean(spec.opticalLook) ? `Optical look: ${clean(spec.opticalLook)}` : undefined,
    clean(spec.valueGrouping) ? `Value grouping: ${clean(spec.valueGrouping)}` : undefined,
  ].filter(Boolean);
  if (craftLines.length) {
    blocks.push({ text: `## Image Craft\n${craftLines.join("\n")}`, priority: "critical" });
  }

  if (spec.layoutIntent || spec.safeZoneIntents?.length) {
    const layoutLines: string[] = [];
    if (spec.layoutIntent) layoutLines.push(`- Layout intent: ${spec.layoutIntent}`);
    for (const zone of spec.safeZoneIntents ?? []) {
      layoutLines.push(
        `- Safe zone '${zone.zoneName}': placement=${zone.placement}, calm=${zone.calmLevel}${zone.purpose ? `, purpose=${zone.purpose}` : ""}`,
      );
    }
    blocks.push({
      text: `## Composition & Safe Zones\n${layoutLines.join("\n")}`,
      priority: "normal",
    });
  }

  if (spec.textPolicy === "allow_exact_copy" && spec.exactCopy?.length) {
    blocks.push({
      text: `## Text Policy\nRender only these exact verbatim strings: ${spec.exactCopy.map((item) => JSON.stringify(item)).join(", ")}.`,
      priority: "critical",
    });
  } else {
    blocks.push({
      text: "## Text Policy\nNo text, letters, logos, labels, or watermarks inside the generated image.",
      priority: "critical",
    });
  }

  if (spec.seriesQuota) {
    const q = spec.seriesQuota;
    const parts = [
      `count=${q.count}`,
      q.closeups !== undefined ? `closeups=${q.closeups}` : undefined,
      q.mediums !== undefined ? `mediums=${q.mediums}` : undefined,
      q.wides !== undefined ? `wides=${q.wides}` : undefined,
      `maxSimilarPoses=${q.maxSimilarPoses}`,
      q.canaryPages?.length ? `canaryPages=[${q.canaryPages.join(", ")}]` : undefined,
    ].filter(Boolean);
    blocks.push({
      text: `## Series Quota\n${parts.join(", ")}. Vary pose, framing, and scale deliberately.`,
      priority: "normal",
    });
  }
  return blocks;
}

function formatShotLine(
  shot: ShotPromptSpec,
  index: number,
  actionEnabled: boolean,
  sourceShot: ContinuityShot | undefined,
): string {
  const timing = [
    shot.startSec !== undefined ? `${shot.startSec.toFixed(2)}s` : undefined,
    shot.durationSec !== undefined ? `(${shot.durationSec.toFixed(2)}s)` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  const header = `### Shot ${index + 1} · ${shot.id}${shot.title ? ` · ${shot.title}` : ""}${timing ? ` · ${timing}` : ""}`;
  const lines = [header];

  const shotScale = shot.cameraDirection?.shotScale ?? shot.shotScale;
  const cameraAngle = shot.cameraDirection?.cameraAngle ?? shot.cameraAngle;
  const cameraMove = shot.cameraDirection?.cameraMove ?? shot.cameraMove;

  const framing = [
    shot.sceneGroup ? `scene=${shot.sceneGroup}` : undefined,
    shot.beatIntent ? `beat=${shot.beatIntent}` : undefined,
    shot.shotRole ? `role=${shot.shotRole}` : undefined,
    `energy=${shot.energy}/5`,
    shotScale ? `scale=${shotScale}` : undefined,
    cameraAngle ? `angle=${cameraAngle}` : undefined,
    cameraMove ? `move=${cameraMove}` : undefined,
    shot.framingDevice && shot.framingDevice !== "none"
      ? `framing=${shot.framingDevice}`
      : undefined,
    shot.matchCutAxis && shot.matchCutAxis !== "none" ? `matchCut=${shot.matchCutAxis}` : undefined,
    shot.visualDriver !== "auto" ? `driver=${shot.visualDriver}` : undefined,
  ].filter(Boolean);
  lines.push(`- Direction: ${framing.join(", ")}`);
  if (clean(shot.metaPrompt)) lines.push(`- Meta-prompt: ${clean(shot.metaPrompt)}`);
  if (clean(shot.cameraRule)) lines.push(`- Camera: ${clean(shot.cameraRule)}`);
  if (shot.cameraDirection) {
    const optics = [
      shot.cameraDirection.lensMm !== undefined
        ? `lens=${shot.cameraDirection.lensMm}mm`
        : undefined,
      shot.cameraDirection.depthOfField ? `dof=${shot.cameraDirection.depthOfField}` : undefined,
      clean(shot.cameraDirection.focusTarget)
        ? `focus=${clean(shot.cameraDirection.focusTarget)}`
        : undefined,
      clean(shot.cameraDirection.compositionNote)
        ? `composition=${clean(shot.cameraDirection.compositionNote)}`
        : undefined,
      clean(shot.cameraDirection.trackingTarget)
        ? `track=${clean(shot.cameraDirection.trackingTarget)}`
        : undefined,
      shot.cameraDirection.cameraPathKind
        ? `path=${shot.cameraDirection.cameraPathKind}`
        : undefined,
      shot.cameraDirection.parallaxLayers !== undefined
        ? `parallax=${shot.cameraDirection.parallaxLayers}`
        : undefined,
      shot.cameraDirection.motionBlurPolicy
        ? `motionBlur=${shot.cameraDirection.motionBlurPolicy}`
        : undefined,
      shot.cameraDirection.dofTransition
        ? `dofTransition=${shot.cameraDirection.dofTransition}`
        : undefined,
      clean(shot.cameraDirection.endRevealAnchor)
        ? `endReveal=${clean(shot.cameraDirection.endRevealAnchor)}`
        : undefined,
    ].filter(Boolean);
    if (optics.length) lines.push(`- Camera optics: ${optics.join("; ")}`);
  }
  if (clean(shot.blocking)) lines.push(`- Blocking: ${clean(shot.blocking)}`);
  if (clean(shot.eyeline)) lines.push(`- Eyeline: ${clean(shot.eyeline)}`);

  const fg = clean(shot.sceneDetail?.foreground) ?? clean(shot.layerPlan?.foreground);
  const mg = clean(shot.sceneDetail?.midground) ?? clean(shot.layerPlan?.midground);
  const bg = clean(shot.sceneDetail?.background) ?? clean(shot.layerPlan?.background);
  const layers = [
    fg ? `fg=${fg}` : undefined,
    mg ? `mg=${mg}` : undefined,
    bg ? `bg=${bg}` : undefined,
  ].filter(Boolean);
  if (layers.length) lines.push(`- Depth layers: ${layers.join("; ")}`);

  if (shot.sceneDetail) {
    const materials = dedupeStrings(shot.sceneDetail.materials ?? []);
    const sceneDetails = [
      materials.length ? `materials=[${materials.join(", ")}]` : undefined,
      clean(shot.sceneDetail.microSurface)
        ? `microSurface=${clean(shot.sceneDetail.microSurface)}`
        : undefined,
      clean(shot.sceneDetail.environmentLife)
        ? `environmentLife=${clean(shot.sceneDetail.environmentLife)}`
        : undefined,
      clean(shot.sceneDetail.atmosphere)
        ? `atmosphere=${clean(shot.sceneDetail.atmosphere)}`
        : undefined,
      clean(shot.sceneDetail.keyLightDirection)
        ? `keyLight=${clean(shot.sceneDetail.keyLightDirection)}`
        : undefined,
      clean(shot.sceneDetail.lightingArchitecture)
        ? `lightingArch=${clean(shot.sceneDetail.lightingArchitecture)}`
        : undefined,
      shot.sceneDetail.lightContrast ? `contrast=${shot.sceneDetail.lightContrast}` : undefined,
      clean(shot.sceneDetail.opticalLook)
        ? `opticalLook=${clean(shot.sceneDetail.opticalLook)}`
        : undefined,
      clean(shot.sceneDetail.valueGrouping)
        ? `valueGrouping=${clean(shot.sceneDetail.valueGrouping)}`
        : undefined,
      clean(shot.sceneDetail.motionTexture)
        ? `motionTexture=${clean(shot.sceneDetail.motionTexture)}`
        : undefined,
      shot.sceneDetail.stepOnFrames !== undefined
        ? `stepOnFrames=${shot.sceneDetail.stepOnFrames}`
        : undefined,
    ].filter(Boolean);
    if (sceneDetails.length) lines.push(`- Scene detail: ${sceneDetails.join("; ")}`);
  }

  if (shot.colorDirection) {
    const dominantColors = dedupeStrings(shot.colorDirection.dominantColors ?? []);
    const colorDetails = [
      dominantColors.length ? `dominant=[${dominantColors.join(", ")}]` : undefined,
      clean(shot.colorDirection.accentColor)
        ? `accent=${clean(shot.colorDirection.accentColor)}`
        : undefined,
      shot.colorDirection.colorTemperature
        ? `temperature=${shot.colorDirection.colorTemperature}`
        : undefined,
      clean(shot.colorDirection.moodShiftNote)
        ? `moodShift=${clean(shot.colorDirection.moodShiftNote)}`
        : undefined,
    ].filter(Boolean);
    if (colorDetails.length) lines.push(`- Color direction: ${colorDetails.join("; ")}`);
  }

  if (clean(shot.lightingMood)) lines.push(`- Lighting & mood: ${clean(shot.lightingMood)}`);
  if (clean(shot.visualMetaphor)) lines.push(`- Visual metaphor: ${clean(shot.visualMetaphor)}`);
  if (clean(shot.action)) lines.push(`- Action: ${clean(shot.action)}`);
  const continuityProps = dedupeStrings(shot.continuityProps ?? []);
  if (continuityProps.length) lines.push(`- Continuity props: ${continuityProps.join(", ")}`);

  if (actionEnabled) {
    if (shot.impactMacro) lines.push(`- Impact tier: ${shot.impactMacro}`);
    if (clean(shot.environmentFeedback)) {
      lines.push(`- Environment feedback: ${clean(shot.environmentFeedback)}`);
    }
    if (clean(shot.irreversibleDamageNote)) {
      lines.push(`- Persistent damage: ${clean(shot.irreversibleDamageNote)}`);
    }
  } else if (clean(shot.environmentFeedback)) {
    lines.push(`- Environmental response: ${clean(shot.environmentFeedback)}`);
  }

  if (shot.subtitlePolicy === "hidden") {
    lines.push("- Subtitle policy: hidden (wordless visual breathing beat)");
  } else if (shot.subtitlePolicy !== "inherit") {
    lines.push(`- Subtitle policy: ${shot.subtitlePolicy}`);
  }
  if (shot.subtitlePolicy !== "hidden" && clean(shot.subtitleText)) {
    lines.push(`- Caption cue: ${clean(shot.subtitleText)}`);
  }
  if (clean(shot.audioIntent)) lines.push(`- Audio intent: ${clean(shot.audioIntent)}`);
  const h = shot.handoff;
  // Read extension fields from the input because the schema strips unknown keys.
  const axisLock = clean(sourceShot?.handoff?.axisLock) ?? clean(sourceShot?.axisLock);
  const screenDirection = h?.screenDirection ?? clean(sourceShot?.screenDirection);
  const damageState = clean(sourceShot?.handoff?.damageState) ?? clean(sourceShot?.damageState);
  const motif = clean(sourceShot?.handoff?.motifRefId) ?? clean(sourceShot?.motifRefId);
  const hParts = [
    h?.inheritEntityIds?.length ? `inherit=[${h.inheritEntityIds.join(", ")}]` : undefined,
    screenDirection ? `direction=${screenDirection}` : undefined,
    axisLock ? `axisLock=${axisLock}` : undefined,
    damageState ? `damageState=${damageState}` : undefined,
    motif ? `motif=${motif}` : undefined,
    h?.outgoingTransition ? `transition=${h.outgoingTransition}` : undefined,
    h?.silenceBeforeDropSec !== undefined
      ? `silenceBeforeDrop=${h.silenceBeforeDropSec}s`
      : undefined,
    clean(h?.exitStateNote) ? `exit=${clean(h?.exitStateNote)}` : undefined,
  ].filter(Boolean);
  if (hParts.length) lines.push(`- Handoff: ${hParts.join("; ")}`);
  return lines.join("\n");
}

function buildVideoBlocks(
  spec: VideoPromptSpec,
  effectiveGrammar: readonly GenreGrammar[],
  sourceShots: readonly ContinuityShot[],
): PromptBlock[] {
  const actionEnabled = effectiveGrammar.includes("action");
  const blocks: PromptBlock[] = [];
  const overview = [
    spec.title ? `Title: ${spec.title}` : undefined,
    spec.totalDurationSec !== undefined ? `Total duration: ${spec.totalDurationSec}s` : undefined,
    spec.aspectRatio ? `Aspect ratio: ${spec.aspectRatio}` : undefined,
    spec.fps !== undefined ? `Frame rate: ${spec.fps} fps` : undefined,
    clean(spec.sceneLock) ? `Scene lock: ${clean(spec.sceneLock)}` : undefined,
  ].filter(Boolean);
  if (overview.length) {
    blocks.push({ text: `## Video Direction\n${overview.join("\n")}`, priority: "immutable" });
  }
  const { openingPlan, beatBpm, beatPhaseSec, musicSections } = spec;
  if (openingPlan || beatBpm !== undefined || musicSections?.length) {
    const contract = [
      openingPlan ? `Focal subject: ${openingPlan.focalSubject}` : undefined,
      openingPlan
        ? `First readable frame: ${openingPlan.firstReadableFrame}; title policy: ${openingPlan.titlePolicy}`
        : undefined,
      openingPlan?.openingBeatHitFrame !== undefined
        ? `Opening beat hit frame: ${openingPlan.openingBeatHitFrame}`
        : undefined,
      beatBpm !== undefined ? `Tempo: ${beatBpm} BPM` : undefined,
      beatPhaseSec !== undefined ? `Beat phase: ${beatPhaseSec}s` : undefined,
      musicSections?.length
        ? `Sections: ${musicSections
            .map(
              ({ role, startFrame, endFrame, targetEnergy }) =>
                `${role}@${startFrame}-${endFrame}(E${targetEnergy})`,
            )
            .join(", ")}`
        : undefined,
    ].filter(Boolean);
    blocks.push({
      text: `## Opening & Beat Contract\n${contract.join("\n")}`,
      priority: "immutable",
    });
  }
  for (const [index, shot] of spec.shots.entries()) {
    blocks.push({
      text: `## Shot ${index + 1}/${spec.shots.length}: ${shot.id}\n${formatShotLine(shot, index, actionEnabled, sourceShots[index])}`,
      priority: "critical",
    });
  }
  return blocks;
}

function formatModelingAnimationPlan(
  plan: NonNullable<ModelingPromptSpec["animationPlan"]>,
  limit?: number,
): string {
  const { durationSec, fps, frameStart, frameEnd } = plan;
  const timing = [
    durationSec !== undefined ? `${durationSec}s` : undefined,
    fps !== undefined ? `${fps} fps` : undefined,
  ].filter(Boolean);
  if (frameStart !== undefined && frameEnd !== undefined) {
    timing.push(`Frames ${frameStart}..${frameEnd}`);
  } else if (frameStart !== undefined) {
    timing.push(`Start frame ${frameStart}`);
  } else if (frameEnd !== undefined) {
    timing.push(`End frame ${frameEnd}`);
  }

  const details = [
    ["Camera", clean(plan.cameraMotion)],
    ["Subject actions", clean(plan.subjectActions?.join(", "))],
    ["Wind/physics", clean(plan.windOrPhysics)],
    [
      "Beats",
      plan.beats?.length
        ? plan.beats
            .map((beat) =>
              [
                `${beat.id}[f${beat.startFrame}..${beat.endFrame}]`,
                beat.camera ? `cam=${beat.camera}` : undefined,
                beat.subjectActions?.length ? `subj=${beat.subjectActions.join("/")}` : undefined,
                beat.environmentActions?.length
                  ? `env=${beat.environmentActions.join("/")}`
                  : undefined,
              ]
                .filter(Boolean)
                .join(" "),
            )
            .join(" | ")
        : undefined,
    ],
  ] as const;
  const format = (detailLimit?: number) =>
    [
      ...timing,
      ...details.flatMap(([label, value]) =>
        value
          ? [`${label}: ${detailLimit === undefined ? value : safeTruncate(value, detailLimit)}`]
          : [],
      ),
    ].join("; ");
  const full = format();
  if (limit === undefined || full.length <= limit) return full;

  // Keep timing and every populated field, sharing the remaining space across longer details.
  const detailLengths = details.flatMap(([, value]) => (value ? [value.length] : []));
  detailLengths.sort((left, right) => left - right);
  let remaining = limit - format(0).length;
  let detailLimit = remaining;
  for (const [index, length] of detailLengths.entries()) {
    detailLimit = Math.floor(remaining / (detailLengths.length - index));
    if (length >= detailLimit) break;
    remaining -= length;
  }
  return format(detailLimit);
}

function formatModelingClayVsRender(
  spec: NonNullable<ModelingPromptSpec["clayVsRenderSpec"]>,
): string {
  return [
    spec.mode,
    spec.clayDurationSec !== undefined ? `Clay ${spec.clayDurationSec}s` : undefined,
    spec.beautyDurationSec !== undefined ? `Beauty ${spec.beautyDurationSec}s` : undefined,
    spec.flatClayWater !== undefined
      ? `Flat clay water: ${spec.flatClayWater ? "yes" : "no"}`
      : undefined,
  ]
    .filter(Boolean)
    .join("; ");
}

function formatModelingBakePolicy(policy: NonNullable<ModelingPromptSpec["bakePolicy"]>): string {
  return [
    policy.required ? "Required" : "Optional",
    policy.resolution !== undefined ? `${policy.resolution}px` : undefined,
    policy.maps?.length ? `Maps: ${policy.maps.join(", ")}` : undefined,
  ]
    .filter(Boolean)
    .join("; ");
}

function getShowcasePresetIds(spec: NonNullable<ModelingPromptSpec["htmlShowcaseSpec"]>): string[] {
  if (spec.cameraPresetIds?.length) return spec.cameraPresetIds;
  return (spec.presets ?? [])
    .map((preset) => (typeof preset === "string" ? preset : preset.id))
    .filter(Boolean);
}

function buildModelingBlocks(
  spec: ModelingPromptSpec,
  target?: TargetCapabilityDescriptor,
): PromptBlock[] {
  const animationPlan = spec.animationPlan && formatModelingAnimationPlan(spec.animationPlan);
  const immutableLines = [
    spec.title ? `Title: ${spec.title}` : undefined,
    spec.purposeMode ? `Purpose mode: ${spec.purposeMode}` : undefined,
    spec.targetDelivery ? `Target delivery: ${spec.targetDelivery}` : undefined,
    spec.assetRoute ? `Asset route: ${spec.assetRoute}` : undefined,
    `Subject truth: ${spec.subjectTruth}`,
    `Structure kind: ${spec.structureKind}`,
    spec.dimensionsMm ? `Dimensions (mm): ${spec.dimensionsMm.join(" x ")}` : undefined,
    spec.units ? `Units: ${spec.units}` : undefined,
    spec.upAxis ? `Up axis: ${spec.upAxis}-up` : undefined,
    clean(spec.pivotOrigin) ? `Pivot origin: ${clean(spec.pivotOrigin)}` : undefined,
    `Watertight: ${spec.watertight ? "required" : "optional"}`,
    spec.toleranceMm !== undefined ? `Tolerance: ${spec.toleranceMm} mm` : undefined,
    spec.polycountBudget !== undefined ? `Polycount budget: ${spec.polycountBudget}` : undefined,
  ].filter(Boolean);

  const criticalLines = [
    clean(spec.silhouetteAndCraft)
      ? `Silhouette & craft: ${clean(spec.silhouetteAndCraft)}`
      : undefined,
    clean(spec.proportions) ? `Proportions: ${clean(spec.proportions)}` : undefined,
    spec.materials.length ? `Materials: ${spec.materials.join(", ")}` : undefined,
    spec.pbrMaterialSpecs?.length
      ? `PBR material specs: ${spec.pbrMaterialSpecs.join("; ")}`
      : undefined,
    clean(spec.uvPolicy) ? `UV policy: ${clean(spec.uvPolicy)}` : undefined,
    spec.textureResolutionBudget !== undefined
      ? `Texture resolution budget: ${spec.textureResolutionBudget}px`
      : undefined,
    spec.lodLevels?.length ? `LOD levels: ${spec.lodLevels.join(", ")}` : undefined,
    clean(spec.rigAndAnimation) ? `Rig & animation: ${clean(spec.rigAndAnimation)}` : undefined,
    animationPlan ? `Animation plan: ${animationPlan}` : undefined,
    spec.clayVsRenderSpec
      ? `Clay vs render: ${formatModelingClayVsRender(spec.clayVsRenderSpec)}`
      : undefined,
    spec.bakePolicy ? `Bake policy: ${formatModelingBakePolicy(spec.bakePolicy)}` : undefined,
    spec.collisionShape ? `Collision shape: ${spec.collisionShape}` : undefined,
    spec.outputFormats?.length ? `Output formats: ${spec.outputFormats.join(", ")}` : undefined,
  ].filter(Boolean);

  const structuredSceneLines = [
    spec.colorScript
      ? `Color script (${spec.colorScript.tonalRelationship}): ${spec.colorScript.intent}; Palette: ${spec.colorScript.palette
          .map(
            (p) =>
              `${p.id}(${p.role} ${p.color}${p.temperature ? `/${p.temperature}` : ""}${p.targetShare !== undefined ? ` ~${Math.round(p.targetShare * 100)}%` : ""}: ${p.intent})`,
          )
          .join(", ")}${
          spec.colorScript.practicals?.length
            ? `; Practicals: ${spec.colorScript.practicals
                .map(
                  (pr) =>
                    `${pr.id}[${pr.source}@${pr.placement}${pr.temperatureK ? ` ${pr.temperatureK}K` : ""}: ${pr.expectedCue}]`,
                )
                .join(", ")}`
            : ""
        }`
      : undefined,
    spec.spatialLayers
      ? `Spatial layers: FG(${spec.spatialLayers.foreground.intent}) | MG(${spec.spatialLayers.midground.intent}) | BG(${spec.spatialLayers.background.intent}) | Horizon(${spec.spatialLayers.horizonTransition.silhouette}; ${spec.spatialLayers.horizonTransition.terrainOrSkyTransition})`
      : undefined,
    spec.sceneBudget?.length
      ? `Scene budgets: ${spec.sceneBudget
          .map(
            (b) =>
              `${b.profile}(total=${b.totalTriangles}, hero=${b.heroTriangles}, env=${b.environmentTriangles})`,
          )
          .join("; ")}`
      : undefined,
    spec.catalogBindings?.length
      ? `Catalog bindings: ${spec.catalogBindings
          .map((b) => `${b.id}[${b.kind}:${b.assetId} for ${b.usage}]`)
          .join(", ")}`
      : undefined,
    spec.materialSpecs?.length
      ? `Structured materials: ${spec.materialSpecs
          .map(
            (m) =>
              `${m.id}(${m.targets.join("/") || "scene"}${m.uvScaleMeters ? ` uv=${m.uvScaleMeters}m` : ""}${m.finishIntent ? `: ${m.finishIntent}` : ""})`,
          )
          .join("; ")}`
      : undefined,
    spec.htmlShowcaseSpec
      ? `HTML showcase (hudMode=${spec.htmlShowcaseSpec.hudMode}): presets=[${getShowcasePresetIds(spec.htmlShowcaseSpec).join(", ")}]`
      : undefined,
  ].filter(Boolean);

  const normalLines = [
    spec.views.length ? `Views: ${spec.views.join(", ")}` : undefined,
    clean(spec.lightingMood) ? `Studio lighting mood: ${clean(spec.lightingMood)}` : undefined,
    clean(spec.lookdevLighting) ? `Lookdev lighting: ${clean(spec.lookdevLighting)}` : undefined,
    target?.providerId ? `Target provider adapter: ${target.providerId}` : undefined,
  ].filter(Boolean);

  const blocks: PromptBlock[] = [
    { text: `## 3D Modeling Spec\n${immutableLines.join("\n")}`, priority: "immutable" },
  ];
  if (criticalLines.length || structuredSceneLines.length) {
    blocks.push({
      text: `## 3D Craft & Delivery Constraints\n${[...criticalLines, ...structuredSceneLines].join("\n")}`,
      priority: "critical",
    });
  }
  if (normalLines.length) {
    blocks.push({
      text: `## 3D Views & Lookdev\n${normalLines.join("\n")}`,
      priority: "normal",
    });
  }
  return blocks;
}

function formatGameArchitecture(
  contract: NonNullable<GamePromptSpec["architectureContract"]>,
): string[] {
  const autoloads = Object.entries(contract.autoloads ?? {});
  const inputActions = Object.entries(contract.inputActions ?? {});
  const physicsLayers = Object.entries(contract.physicsLayers ?? {});
  const lines = [
    autoloads.length
      ? `Autoloads: ${autoloads.map(([name, path]) => `${name} = ${path}`).join("; ")}`
      : undefined,
    contract.eventBusSignals?.length
      ? `Event bus signals: ${contract.eventBusSignals.join(", ")}`
      : undefined,
    inputActions.length
      ? `Input actions: ${inputActions.map(([action, bindings]) => `${action} = ${bindings.join(", ")}`).join("; ")}`
      : undefined,
    physicsLayers.length
      ? `Physics layers: ${physicsLayers.map(([layer, name]) => `${layer} = ${name}`).join("; ")}`
      : undefined,
    contract.audioBuses?.length ? `Audio buses: ${contract.audioBuses.join(", ")}` : undefined,
    ...(contract.modules ?? []).map((module) =>
      [
        `Module ${module.moduleId}: ${module.role}`,
        module.ownedPaths.length ? `owns ${module.ownedPaths.join(", ")}` : undefined,
        module.dependsOn.length ? `depends on ${module.dependsOn.join(", ")}` : undefined,
        module.acceptanceChecks.length
          ? `acceptance checks: ${module.acceptanceChecks.join(", ")}`
          : undefined,
      ]
        .filter(Boolean)
        .join("; "),
    ),
  ].filter((line): line is string => line !== undefined);
  return lines.length ? ["Architecture contract:", ...lines.map((line) => `- ${line}`)] : [];
}

function buildGameBlocks(spec: GamePromptSpec): PromptBlock[] {
  const immutableLines = [
    spec.title ? `Title: ${spec.title}` : undefined,
    `Core loop: ${spec.coreLoop}`,
    spec.dimension ? `Dimension: ${spec.dimension}` : undefined,
    clean(spec.targetEngineId) ? `Target engine: ${clean(spec.targetEngineId)}` : undefined,
    spec.playerControls.length ? `Controls: ${spec.playerControls.join("; ")}` : undefined,
    spec.winConditions.length ? `Win conditions: ${spec.winConditions.join("; ")}` : undefined,
  ].filter(Boolean);

  const criticalLines = [
    clean(spec.artDirection) ? `Art direction: ${clean(spec.artDirection)}` : undefined,
    clean(spec.figureGroundReadability)
      ? `Figure-ground readability: ${clean(spec.figureGroundReadability)}`
      : undefined,
    clean(spec.cameraViewportSpec)
      ? `Camera & viewport: ${clean(spec.cameraViewportSpec)}`
      : undefined,
    spec.viewportSize ? `Viewport size: ${spec.viewportSize.join(" x ")}` : undefined,
    spec.renderingMethod ? `Rendering method: ${spec.renderingMethod}` : undefined,
    spec.targetPlatforms?.length
      ? `Target platforms: ${spec.targetPlatforms.join(", ")}`
      : undefined,
    spec.bundleBudgetKb !== undefined ? `Bundle budget: <= ${spec.bundleBudgetKb} KB` : undefined,
    spec.symbolicMotifs?.length ? `Symbolic motifs: ${spec.symbolicMotifs.join(", ")}` : undefined,
    spec.forbiddenLiteralCopy?.length
      ? `Forbidden literal copy: ${spec.forbiddenLiteralCopy.join(", ")}`
      : undefined,
    spec.gameplayFeelContract?.inputSemantics?.socdPolicy
      ? `Input SOCD policy: ${spec.gameplayFeelContract.inputSemantics.socdPolicy}`
      : undefined,
    spec.gameplayFeelContract?.inputSemantics?.autoAssistPolicy
      ? `Auto-assist policy: ${spec.gameplayFeelContract.inputSemantics.autoAssistPolicy}`
      : undefined,
    spec.gameplayFeelContract?.kinematicsAndLevelMath?.length
      ? `Kinematics & level math: ${spec.gameplayFeelContract.kinematicsAndLevelMath.join("; ")}`
      : undefined,
    spec.assetRequirements?.length
      ? `Asset requirements: ${spec.assetRequirements.map((a) => `${a.id}[${a.sourceDomain}:${a.kind}x${a.count}] ${a.description}`).join("; ")}`
      : undefined,
    ...(spec.architectureContract ? formatGameArchitecture(spec.architectureContract) : []),
    ...(spec.captureStates?.length ? ["Capture states:"] : []),
    ...(spec.captureStates ?? []).map((state) => {
      const actions = state.actions?.map((step) =>
        [
          step.action,
          step.holdFrames !== undefined ? `hold ${step.holdFrames} frames` : undefined,
          step.waitAfterFrames !== undefined
            ? `wait ${step.waitAfterFrames} frames afterward`
            : undefined,
        ]
          .filter(Boolean)
          .join(", "),
      );
      return [
        `- ${state.label}`,
        state.scene ? `scene: ${state.scene}` : undefined,
        actions?.length ? `actions: ${actions.join(" → ")}` : undefined,
        state.debugCollisions !== undefined
          ? `debug collisions: ${state.debugCollisions}`
          : undefined,
        state.callMethod ? `call: ${state.callMethod}` : undefined,
        state.expectedVisualCue ? `expected visual cue: ${state.expectedVisualCue}` : undefined,
      ]
        .filter(Boolean)
        .join("; ");
    }),
  ].filter(Boolean);

  const normalLines = [
    clean(spec.genre) ? `Genre: ${clean(spec.genre)}` : undefined,
    spec.numericEconomy?.length ? `Numeric economy: ${spec.numericEconomy.join("; ")}` : undefined,
    spec.gameFeel.length ? `Game feel / juice: ${spec.gameFeel.join("; ")}` : undefined,
    spec.levels.length ? `Levels / pacing: ${spec.levels.join("; ")}` : undefined,
    spec.entities.length ? `Entities: ${spec.entities.join(", ")}` : undefined,
    spec.audioCues.length ? `Audio cues: ${spec.audioCues.join("; ")}` : undefined,
    spec.verificationCriteria.length
      ? `Verification criteria: ${spec.verificationCriteria.join("; ")}`
      : undefined,
    ...(spec.catalogBindings?.length ? ["Catalog bindings:"] : []),
    ...(spec.catalogBindings ?? []).map((binding) =>
      [
        `- ${binding.id}: ${binding.category} from ${binding.source} (${binding.assetId})`,
        binding.usage ? `usage: ${binding.usage}` : undefined,
        binding.targetPath ? `target: ${binding.targetPath}` : undefined,
      ]
        .filter(Boolean)
        .join("; "),
    ),
  ].filter(Boolean);

  const blocks: PromptBlock[] = [
    { text: `## Interactive Game Spec\n${immutableLines.join("\n")}`, priority: "immutable" },
  ];
  if (criticalLines.length) {
    blocks.push({
      text: `## Game Presentation & Architecture\n${criticalLines.join("\n")}`,
      priority: "critical",
    });
  }
  if (normalLines.length) {
    blocks.push({
      text: `## Game Content & Verification\n${normalLines.join("\n")}`,
      priority: "normal",
    });
  }
  return blocks;
}

function fitBlocksToLimit(
  blocks: readonly PromptBlock[],
  limit: number,
  adaptations: string[],
): string {
  const working = blocks.map((b) => ({ ...b }));
  const join = () =>
    working
      .map((b) => b.text)
      .filter(Boolean)
      .join("\n\n");
  if (join().length <= limit) return join();

  const hasImmutable = working.some((b) => b.priority === "immutable" && b.text.length > 0);
  // Shed the opening shot and reference isolation only after other critical blocks.
  for (const pass of ["low", "normal", "critical", "opening", "reference"] as const) {
    if (join().length <= limit) break;
    for (let i = working.length - 1; i >= 0 && join().length > limit; i--) {
      const block = working[i]!;
      if (!block.text || block.priority === "immutable") continue;
      const isShot = block.text.startsWith("## Shot ");
      const isOpening = block.text.startsWith("## Shot 1/");
      const isReference = block.text.startsWith("## Reference Role Isolation");
      const blockPass = isOpening ? "opening" : isReference ? "reference" : block.priority;
      if (blockPass !== pass) continue;
      // A later shot can be shed even when the opening shot is the only core intent available.
      if (block.priority === "critical" && !hasImmutable && (!isShot || isOpening)) continue;
      block.text = "";
      adaptations.push(`shed_${block.priority}_priority_section`);
      if (isShot && !adaptations.includes("shot_sequence_budget_trimmed")) {
        adaptations.push("shot_sequence_budget_trimmed");
      }
    }
  }
  const combined = join();
  if (combined.length <= limit) return combined;
  adaptations.push("truncated_to_prompt_limit");
  if (working.some((b) => b.priority === "immutable" && b.text.length > 0)) {
    adaptations.push("user_intent_truncated");
  }
  return safeTruncate(combined, limit);
}

function buildNegativePrompt(
  spec: PromptSpecInput,
  bible: ProjectBible | undefined,
  target: TargetCapabilityDescriptor | undefined,
  adaptations: string[],
): string {
  if (target && !target.acceptedInputs.includes("negative_text")) {
    adaptations.push("stripped_negatives_unsupported");
    return "";
  }
  const items: (string | undefined)[] = [
    ...spec.negatives,
    ...(spec.antiDriftNegatives ?? []),
    ...(bible?.antiDriftNegatives ?? []),
    ...(bible?.forbiddenPatterns ?? []),
  ];
  if (spec.domain === "image" && spec.textPolicy === "no_text_in_image") {
    items.unshift("text", "letters", "typography", "watermark", "logo");
  }
  for (const entity of dedupeEntityLedger(bible?.entityLedger)) {
    items.push(...entity.forbiddenEffects);
  }
  const merged = dedupeStrings(items).join(", ");
  const limit = target?.negativeCharLimit ?? DEFAULT_NEGATIVE_LIMIT;
  if (merged.length > limit) {
    adaptations.push("truncated_negative_prompt");
    return safeTruncate(merged, limit);
  }
  return merged;
}

export function adaptPromptForTarget(
  pkg: CompiledPromptPackage,
  target: TargetCapabilityDescriptor,
): CompiledPromptPackage {
  const validTarget = TargetCapabilityDescriptorSchema.parse(target);
  const adaptations = [...pkg.adaptationsApplied];
  const supported = validTarget.supportedRefRoles;
  const referenceBindings = pkg.referenceBindings.map((binding) => {
    if (!supported.length || supported.includes(binding.role)) return binding;
    adaptations.push(`dropped_unsupported_ref:${binding.role}`);
    return {
      ...binding,
      included: false,
      droppedReason: `Target '${validTarget.providerId}' does not support role '${binding.role}'.`,
    };
  });

  let positivePrompt = pkg.positivePrompt;
  const deindex = requiresReferenceDeindexing(validTarget);
  if (deindex) {
    positivePrompt = positivePrompt.replace(
      /^- Reference \d+ \[([a-z_]+)\]/gm,
      (_, role: string) => `- ${role.replaceAll("_", " ")}`,
    );
  }
  const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
    positivePrompt,
  );
  const alreadyDeindexed =
    positivePrompt.includes("no bare image numbers") ||
    /禁止仅以[“"']?图\+数字|禁止裸图号|去编号的具体视觉/.test(positivePrompt);
  if (deindex && !alreadyDeindexed) {
    const note = hasCjk
      ? "\n\n注意：请用具体视觉属性描述主体、场景、光源与构图，禁止使用裸图号或纯序号指代。"
      : "\n\nNote: Describe all visual elements concretely with no bare image numbers or index shorthands.";
    if (positivePrompt.length + note.length <= validTarget.promptCharLimit) {
      positivePrompt += note;
      adaptations.push("deindex_guidance_added");
    }
  }
  if (positivePrompt.length > validTarget.promptCharLimit) {
    positivePrompt = safeTruncate(positivePrompt, validTarget.promptCharLimit);
    adaptations.push("truncated_to_prompt_limit");
  }

  let negativePrompt = pkg.negativePrompt;
  if (!validTarget.acceptedInputs.includes("negative_text")) {
    if (negativePrompt) adaptations.push("stripped_negatives_unsupported");
    negativePrompt = "";
  } else if (negativePrompt.length > validTarget.negativeCharLimit) {
    negativePrompt = safeTruncate(negativePrompt, validTarget.negativeCharLimit);
    adaptations.push("truncated_negative_prompt");
  }

  return CompiledPromptPackageSchema.parse({
    ...pkg,
    targetProviderId: validTarget.providerId,
    positivePrompt,
    negativePrompt,
    referenceBindings,
    adaptationsApplied: dedupeStrings(adaptations),
  });
}

export function buildExecutionTokens(
  spec: PromptSpecInput,
  bible: ProjectBible | undefined,
  effectiveGrammar: readonly GenreGrammar[] = [],
): ExecutionTokens {
  const allAntiDriftNegatives = dedupeStrings([
    ...(spec.antiDriftNegatives ?? []),
    ...(bible?.antiDriftNegatives ?? []),
    ...(bible?.forbiddenPatterns ?? []),
    ...spec.negatives,
  ]);
  const antiDriftNegatives = allAntiDriftNegatives
    .slice(0, 32)
    .map((entry) => safeTruncate(entry, 160));

  const shotMicroSurfaces =
    spec.domain === "video" ? spec.shots.map((shot) => clean(shot.sceneDetail?.microSurface)) : [];
  const shotLightingArches =
    spec.domain === "video"
      ? spec.shots.map((shot) => clean(shot.sceneDetail?.lightingArchitecture ?? shot.lightingMood))
      : [];
  const shotOpticalLooks =
    spec.domain === "video" ? spec.shots.map((shot) => clean(shot.sceneDetail?.opticalLook)) : [];
  const shotMotionTextures =
    spec.domain === "video" ? spec.shots.map((shot) => clean(shot.sceneDetail?.motionTexture)) : [];
  const shotStepOnFrames =
    spec.domain === "video"
      ? spec.shots.find((shot) => shot.sceneDetail?.stepOnFrames !== undefined)?.sceneDetail
          ?.stepOnFrames
      : undefined;
  const shotMaterials =
    spec.domain === "video" ? spec.shots.flatMap((shot) => shot.sceneDetail?.materials ?? []) : [];
  const shotColors =
    spec.domain === "video"
      ? spec.shots.flatMap((shot) => [
          ...(shot.colorDirection?.dominantColors ?? []),
          shot.colorDirection?.accentColor,
        ])
      : [];

  const conciseStyleDirectives = dedupeStrings([
    clean(bible?.worldMedium),
    spec.domain === "image" ? clean(spec.styleDirection) : undefined,
    clean(bible?.microSurface),
    spec.domain === "image" ? clean(spec.microSurface) : undefined,
    ...dedupeStrings(shotMicroSurfaces).slice(0, 2),
    clean(bible?.lightingArchitecture ?? bible?.lightingAndLens),
    spec.domain === "image" ? clean(spec.lightingArchitecture) : undefined,
    spec.domain === "modeling" ? clean(spec.lookdevLighting ?? spec.lightingMood) : undefined,
    ...dedupeStrings(shotLightingArches).slice(0, 2),
    clean(bible?.opticalLook),
    spec.domain === "image" ? clean(spec.opticalLook) : undefined,
    ...dedupeStrings(shotOpticalLooks).slice(0, 2),
    spec.domain === "game" ? clean(spec.artDirection) : undefined,
  ])
    .slice(0, 8)
    .map((entry) => safeTruncate(entry, 240));

  const semanticColors = Object.values(bible?.semanticColorPairs ?? {}).flatMap((v) =>
    Array.isArray(v) ? v : [v],
  );
  const paletteTokens = dedupeStrings([...(bible?.palette ?? []), ...semanticColors, ...shotColors])
    .slice(0, 16)
    .map((entry) => safeTruncate(entry, 60));

  const surfaceHintSource = dedupeStrings([
    clean(bible?.worldMedium),
    clean(bible?.microSurface),
    clean(bible?.opticalLook),
    spec.domain === "image" ? clean(spec.microSurface ?? spec.opticalLook) : undefined,
    shotOpticalLooks[0],
  ])[0];
  const blendMode =
    surfaceHintSource &&
    /\b(?:paper|ink|scroll|watercolor|silk|canvas)\b|宣纸|绢本|水墨/i.test(surfaceHintSource)
      ? "multiply"
      : surfaceHintSource &&
          /\b(?:halation|bloom|glow|film|grain|neon)\b|辉光|颗粒/i.test(surfaceHintSource)
        ? "screen"
        : undefined;

  const stepOnFrames = bible?.stepOnFrames ?? shotStepOnFrames;
  const motionPhysics = clean(
    dedupeStrings([clean(bible?.motionTexture), shotMotionTextures[0]]).join("; ") || undefined,
  );

  const bsdfGuidance = dedupeStrings([
    ...(spec.domain === "modeling" ? (spec.pbrMaterialSpecs ?? []) : []),
    ...(spec.domain === "modeling"
      ? (spec.materialSpecs ?? []).map((m) =>
          [
            m.id,
            m.targets.length ? `[${m.targets.join(",")}]` : undefined,
            typeof m.baseColor === "string" ? m.baseColor : undefined,
            m.metallic !== undefined ? `metallic=${m.metallic}` : undefined,
            m.roughness !== undefined
              ? `roughness=${Array.isArray(m.roughness) ? m.roughness.join("-") : m.roughness}`
              : undefined,
            m.clearcoat !== undefined ? `clearcoat=${m.clearcoat}` : undefined,
            m.uvScaleMeters !== undefined ? `uv=${m.uvScaleMeters}m` : undefined,
            m.finishIntent,
          ]
            .filter(Boolean)
            .join(" "),
        )
      : []),
    ...(spec.domain === "modeling" ? spec.materials : []),
    clean(bible?.microSurface),
    ...shotMaterials,
  ])
    .slice(0, 16)
    .map((entry) => safeTruncate(entry, 240));

  const blenderPaletteTokens =
    spec.domain === "modeling"
      ? dedupeStrings([
          ...(spec.colorScript?.palette.map(
            (p) =>
              `${p.id}(${p.role} ${p.color}${p.temperature ? `/${p.temperature}` : ""}${p.targetShare !== undefined ? ` ${Math.round(p.targetShare * 100)}%` : ""}): ${p.intent}`,
          ) ?? []),
          ...(spec.colorScript?.practicals?.map(
            (pr) =>
              `practical:${pr.id}(${pr.source}@${pr.placement}${pr.temperatureK ? ` ${pr.temperatureK}K` : ""}): ${pr.expectedCue}`,
          ) ?? []),
          ...paletteTokens,
        ])
          .slice(0, 24)
          .map((entry) => safeTruncate(entry, 160))
      : paletteTokens.slice(0, 24);

  const blenderGuidanceSections: Array<{
    id: string;
    sourcePointers: string[];
    instructions: string[];
  }> = [];
  if (spec.domain === "modeling") {
    if (spec.colorScript) {
      blenderGuidanceSections.push({
        id: "color_script",
        sourcePointers: ["spec.colorScript"],
        instructions: [
          `Tonal relationship (${spec.colorScript.tonalRelationship}): ${spec.colorScript.intent}`,
          ...spec.colorScript.palette.map(
            (p) =>
              `Palette ${p.id} [${p.role}, ${p.color}${p.temperature ? `, ${p.temperature}` : ""}${p.targetShare !== undefined ? `, share=${Math.round(p.targetShare * 100)}%` : ""}]: targets=[${p.targets.join(", ")}] — ${p.intent}`,
          ),
          ...(spec.colorScript.practicals ?? []).map(
            (pr) =>
              `Practical ${pr.id} (${pr.source} at ${pr.placement}, role=${pr.role}${pr.temperatureK ? `, ${pr.temperatureK}K` : ""}): ${pr.intensityIntent} | cue: ${pr.expectedCue}`,
          ),
        ]
          .slice(0, 32)
          .map((line) => safeTruncate(line, 600)),
      });
    }
    if (spec.spatialLayers) {
      blenderGuidanceSections.push({
        id: "spatial_layers",
        sourcePointers: ["spec.spatialLayers"],
        instructions: [
          `Foreground: ${spec.spatialLayers.foreground.intent} | elements: ${spec.spatialLayers.foreground.elements.map((e) => `${e.id}(${e.placement}: ${e.description})`).join("; ")}`,
          `Midground: ${spec.spatialLayers.midground.intent} | elements: ${spec.spatialLayers.midground.elements.map((e) => `${e.id}(${e.placement}: ${e.description})`).join("; ")}`,
          `Background: ${spec.spatialLayers.background.intent} | elements: ${spec.spatialLayers.background.elements.map((e) => `${e.id}(${e.placement}: ${e.description})`).join("; ")}`,
          `Horizon transition: ${spec.spatialLayers.horizonTransition.intent} | silhouette=${spec.spatialLayers.horizonTransition.silhouette} | transition=${spec.spatialLayers.horizonTransition.terrainOrSkyTransition}${spec.spatialLayers.horizonTransition.aerialPerspective ? ` | aerial=${spec.spatialLayers.horizonTransition.aerialPerspective}` : ""}`,
        ]
          .slice(0, 32)
          .map((line) => safeTruncate(line, 600)),
      });
    }
    if (spec.sceneBudget?.length) {
      blenderGuidanceSections.push({
        id: "scene_budget",
        sourcePointers: ["spec.sceneBudget"],
        instructions: spec.sceneBudget.map((b) =>
          safeTruncate(
            `${b.profile} (${b.countBasis}): total=${b.totalTriangles}, hero=${b.heroTriangles}, env=${b.environmentTriangles}${b.reserveTriangles !== undefined ? `, reserve=${b.reserveTriangles}` : ""} — ${b.rationale}`,
            600,
          ),
        ),
      });
    }
    if (spec.catalogBindings?.length) {
      blenderGuidanceSections.push({
        id: "catalog_bindings",
        sourcePointers: ["spec.catalogBindings"],
        instructions: spec.catalogBindings
          .slice(0, 32)
          .map((b) =>
            safeTruncate(
              `${b.id} (${b.kind}, ${b.source}:${b.assetId}): ${b.usage}${b.application?.uvScaleMeters ? ` | uvScale=${b.application.uvScaleMeters}m` : ""}${b.application?.rotationDeg !== undefined ? ` | rot=${b.application.rotationDeg}deg` : ""}`,
              600,
            ),
          ),
      });
    }
    if (spec.opticalAndPhysicsPillars?.length) {
      blenderGuidanceSections.push({
        id: "optical_pillars",
        sourcePointers: ["spec.opticalAndPhysicsPillars"],
        instructions: spec.opticalAndPhysicsPillars
          .slice(0, 16)
          .map((p) => safeTruncate(`${p.id}: ${p.requirement}`, 600)),
      });
    }
    if (spec.htmlShowcaseSpec) {
      const presetIds = getShowcasePresetIds(spec.htmlShowcaseSpec);
      blenderGuidanceSections.push({
        id: "html_showcase",
        sourcePointers: ["spec.htmlShowcaseSpec"],
        instructions: [
          `HUD mode: ${spec.htmlShowcaseSpec.hudMode}`,
          ...(presetIds.length ? [`Camera presets: ${presetIds.join(", ")}`] : []),
          ...(spec.htmlShowcaseSpec.parityChecks ?? []),
        ]
          .slice(0, 32)
          .map((line) => safeTruncate(line, 600)),
      });
    }
  }

  const blenderLighting = clean(
    dedupeStrings([
      spec.domain === "modeling" ? clean(spec.lookdevLighting ?? spec.lightingMood) : undefined,
      clean(bible?.lightingArchitecture),
      clean(bible?.lightingAndLens),
      shotLightingArches[0],
    ]).join("; ") || undefined,
  );
  const colorManagementPattern =
    /\b(?:AgX|Filmic)\b(?:\s*(?:[-–]\s*)?(?:(?:(?:very|medium)\s+)?(?:high|low)\s+contrast|medium contrast|base contrast|punchy|greyscale)\b)?/i;
  const blenderColorManagement =
    clean(
      (spec.domain === "modeling"
        ? spec.lookdevLighting?.match(colorManagementPattern)?.[0]
        : undefined) ?? bible?.opticalLook?.match(colorManagementPattern)?.[0],
    ) ??
    (spec.domain === "modeling" || bsdfGuidance.length > 0
      ? "AgX - Medium High Contrast"
      : undefined);
  const modelingBlenderTokens =
    spec.domain === "modeling"
      ? {
          assetRoute: spec.assetRoute,
          animationPlan:
            (spec.animationPlan && formatModelingAnimationPlan(spec.animationPlan, 2400)) ||
            clean(spec.rigAndAnimation),
          clayVsRender: spec.clayVsRenderSpec && formatModelingClayVsRender(spec.clayVsRenderSpec),
          bakePolicy: spec.bakePolicy
            ? formatModelingBakePolicy(spec.bakePolicy)
            : clean(spec.uvPolicy),
          ...(blenderPaletteTokens.length > 0 ? { paletteTokens: blenderPaletteTokens } : {}),
          ...(blenderGuidanceSections.length > 0
            ? { guidanceSections: blenderGuidanceSections }
            : {}),
        }
      : undefined;
  const compositorLook = clean(
    dedupeStrings([
      clean(bible?.opticalLook),
      spec.domain === "image" ? clean(spec.opticalLook) : undefined,
      shotOpticalLooks[0],
    ])[0],
  );

  const gameFeelTokens =
    spec.domain === "game"
      ? dedupeStrings([...spec.gameFeel, ...(spec.numericEconomy ?? [])])
          .slice(0, 16)
          .map((entry) => safeTruncate(entry, 180))
      : [];

  const reviewerChecks: string[] = [];
  const structuredReviewerChecks: Array<{
    id: string;
    requirement: string;
    sourcePointer?: string;
    evidenceViews?: string[];
  }> = [];
  if (clean(bible?.worldMedium)) {
    reviewerChecks.push(
      `Preserve declared visual medium (${safeTruncate(clean(bible!.worldMedium)!, 90)}) without drifting into generic SaaS or glossy plastic templates.`,
    );
  }
  if (spec.domain === "modeling") {
    reviewerChecks.push(
      "Verify bevel highlights, PBR roughness/metalness separation, grounded contact shadows, and zero inverted normals or uniform plastic sheen.",
    );
    if (spec.purposeMode) {
      reviewerChecks.push(
        `Confirm geometry matches purposeMode='${spec.purposeMode}' scale and tolerances.`,
      );
    }
    if (spec.colorScript) {
      const checkText = safeTruncate(
        `Verify colorScript (${spec.colorScript.tonalRelationship}): ${spec.colorScript.intent}${spec.colorScript.practicals?.length ? ` including practical lights (${spec.colorScript.practicals.map((p) => p.id).join(", ")})` : ""}.`,
        300,
      );
      reviewerChecks.push(checkText);
      structuredReviewerChecks.push({
        id: "color_script",
        requirement: checkText,
        sourcePointer: "spec.colorScript",
        evidenceViews: spec.colorScript.views?.map((v) => v.viewId),
      });
    }
    if (spec.spatialLayers) {
      const checkText = safeTruncate(
        `Verify 3-plane environment staging (FG/MG/BG) and horizon transition: ${spec.spatialLayers.horizonTransition.silhouette} — reject barren midground or bald proxy hills.`,
        300,
      );
      reviewerChecks.push(checkText);
      structuredReviewerChecks.push({
        id: "spatial_layers_horizon",
        requirement: checkText,
        sourcePointer: "spec.spatialLayers",
        evidenceViews: dedupeStrings([
          ...spec.spatialLayers.foreground.evidenceViews,
          ...spec.spatialLayers.midground.evidenceViews,
          ...spec.spatialLayers.background.evidenceViews,
          ...spec.spatialLayers.horizonTransition.evidenceViews,
        ]).slice(0, 12),
      });
    }
    if (spec.catalogBindings?.length) {
      const checkText = safeTruncate(
        `Verify declared catalog PBR/HDRI bindings survive into final renders (${spec.catalogBindings
          .slice(0, 6)
          .map((b) => `${b.kind}:${b.assetId}`)
          .join(", ")}).`,
        300,
      );
      structuredReviewerChecks.push({
        id: "catalog_bindings",
        requirement: checkText,
        sourcePointer: "spec.catalogBindings",
      });
    }
    if (spec.htmlShowcaseSpec) {
      const presetIds = getShowcasePresetIds(spec.htmlShowcaseSpec);
      const hudCheck =
        spec.htmlShowcaseSpec.hudMode === "clean_gallery"
          ? "Verify clean_gallery HTML HUD: minimal title/controls only, zero dominant technical telemetry banners or hero occlusion."
          : `Verify HTML showcase HUD matches declared hudMode='${spec.htmlShowcaseSpec.hudMode}'.`;
      reviewerChecks.push(hudCheck);
      structuredReviewerChecks.push({
        id: "html_hud_mode",
        requirement: hudCheck,
        sourcePointer: "spec.htmlShowcaseSpec",
        evidenceViews: presetIds.length ? presetIds.slice(0, 12) : undefined,
      });
    }
    if (spec.references.length > 0) {
      reviewerChecks.push(
        "Compare rendered candidates directly against staged reference anchor(s) for silhouette, composition, and fidelity.",
      );
    }
    if (spec.bakePolicy?.required || isRealtimeModelingDelivery(spec.targetDelivery)) {
      reviewerChecks.push(
        "Verify real-time GLB parity: valid TEXCOORD_0 UVs and baked PBR textures matching Blender lookdev.",
      );
    }
    if (spec.clayVsRenderSpec) {
      reviewerChecks.push(
        "Verify clay-vs-render pass alignment (identical framing, flat gray clay water if requested, clean contrast).",
      );
    }
  } else if (spec.domain === "game") {
    reviewerChecks.push(
      "Verify figure-ground contrast: calm backdrop, legible interactive/hazard silhouettes, unobstructed HUD safe zones, and honest graphical capture status.",
    );
    const figureGround = clean(spec.figureGroundReadability);
    structuredReviewerChecks.push(
      {
        id: "figure_ground_readability",
        requirement: figureGround
          ? safeTruncate(
              `Verify figure-ground readability against the declared guidance: ${figureGround}`,
              480,
            )
          : "Verify that characters, hazards, and interactable elements remain distinct from the backdrop.",
        sourcePointer: "spec.figureGroundReadability",
      },
      {
        id: "hud_safe_zones",
        requirement:
          "Confirm the HUD stays legible within viewport safe zones and leaves gameplay cues unobstructed.",
        sourcePointer: "spec.cameraViewportSpec",
      },
      {
        id: "hitbox_alignment",
        requirement:
          "Compare collision debug overlays with visible interaction boundaries and contact cues to verify hitbox alignment.",
      },
    );
    for (const [index, state] of (spec.captureStates ?? []).entries()) {
      const cue = clean(state.expectedVisualCue);
      structuredReviewerChecks.push({
        id: `capture_state_${index + 1}`,
        requirement: cue
          ? safeTruncate(`Verify the capture shows the expected visual cue: ${cue}`, 480)
          : "Verify the capture visibly depicts the specified game state.",
        sourcePointer: `spec.captureStates[${index}]`,
        evidenceViews: [state.label],
      });
    }
  } else if (spec.domain === "image") {
    reviewerChecks.push(
      "Verify focal value grouping, calm safe zones, exact typography policy, and micro-surface fidelity without AI smoothing artifacts.",
    );
  } else {
    reviewerChecks.push(
      "Verify shot-to-shot exposure/color-temperature continuity on seam strips, readable text/subtitles, intact tail hold frame, and motivated motion cadence.",
    );
    if (effectiveGrammar.includes("action")) {
      reviewerChecks.push(
        "Verify contact-triggered VFX boundaries and frame-to-frame motion continuity without mid-air flicker or sliding.",
      );
    }
  }

  const antiDriftPrefix = "Reject anti-drift violations: ";
  const remainingChecks = Math.max(0, VISUAL_REVIEW_CHECK_MAX_COUNT - reviewerChecks.length);
  const antiDriftChunks: string[] = [];
  for (const item of allAntiDriftNegatives) {
    const lastIndex = antiDriftChunks.length - 1;
    const previous = antiDriftChunks[lastIndex];
    if (
      allAntiDriftNegatives.length > remainingChecks &&
      previous &&
      antiDriftPrefix.length + previous.length + 2 + item.length < 300
    ) {
      antiDriftChunks[lastIndex] = `${previous}; ${item}`;
    } else {
      antiDriftChunks.push(item);
    }
  }
  reviewerChecks.push(
    ...antiDriftChunks
      .slice(0, remainingChecks)
      .map((item) => safeTruncate(antiDriftPrefix + item, VISUAL_REVIEW_CHECK_MAX_CHARS)),
  );

  return ExecutionTokensSchema.parse({
    forDiffusion: {
      conciseStyleDirectives,
      antiDriftNegatives,
    },
    forRemotion: {
      ...(surfaceHintSource ? { surfaceOverlay: safeTruncate(surfaceHintSource, 240) } : {}),
      ...(blendMode ? { blendMode } : {}),
      paletteTokens,
      ...(clean(bible?.typographyVoice)
        ? { typographyVoice: safeTruncate(clean(bible!.typographyVoice)!, 200) }
        : {}),
      ...(motionPhysics ? { motionPhysics: safeTruncate(motionPhysics, 320) } : {}),
      ...(stepOnFrames !== undefined ? { stepOnFrames } : {}),
    },
    forBlender: {
      ...(blenderColorManagement ? { colorManagement: blenderColorManagement } : {}),
      bsdfGuidance,
      ...(blenderLighting ? { lightingSetup: safeTruncate(blenderLighting, 1600) } : {}),
      ...(compositorLook ? { compositorLook: safeTruncate(compositorLook, 260) } : {}),
      ...modelingBlenderTokens,
    },
    forGodot: {
      ...(spec.domain === "game" && (clean(spec.artDirection) || clean(bible?.opticalLook))
        ? {
            worldEnvironment: safeTruncate(clean(spec.artDirection ?? bible?.opticalLook)!, 280),
          }
        : {}),
      ...(spec.domain === "game" && clean(spec.figureGroundReadability)
        ? { figureGroundRules: safeTruncate(clean(spec.figureGroundReadability)!, 360) }
        : {}),
      ...(spec.domain === "game" && clean(bible?.worldMedium ?? spec.artDirection)
        ? {
            shaderAndOutline: safeTruncate(clean(bible?.worldMedium ?? spec.artDirection)!, 260),
          }
        : {}),
      ...(spec.domain === "game" && clean(spec.cameraViewportSpec)
        ? { cameraViewport: safeTruncate(clean(spec.cameraViewportSpec)!, 320) }
        : {}),
      gameFeelTokens,
      ...(spec.domain === "game"
        ? {
            ...(spec.dimension ? { dimension: spec.dimension } : {}),
            ...(spec.viewportSize ? { viewportSize: spec.viewportSize } : {}),
            ...(spec.renderingMethod ? { renderingMethod: spec.renderingMethod } : {}),
            ...(spec.architectureContract?.autoloads
              ? { autoloads: spec.architectureContract.autoloads }
              : {}),
            ...(spec.architectureContract?.inputActions
              ? { inputActions: spec.architectureContract.inputActions }
              : {}),
            ...(spec.architectureContract?.physicsLayers
              ? { physicsLayers: spec.architectureContract.physicsLayers }
              : {}),
            ...(spec.captureStates
              ? { captureStates: spec.captureStates.map((state) => state.label) }
              : {}),
            ...(antiDriftNegatives.length ? { antiDriftNegatives } : {}),
            playerControls: spec.playerControls
              .map((entry) => clean(entry))
              .filter((entry): entry is string => Boolean(entry))
              .slice(0, 16)
              .map((entry) => safeTruncate(entry, 160)),
            winConditions: spec.winConditions
              .map((entry) => clean(entry))
              .filter((entry): entry is string => Boolean(entry))
              .slice(0, 8)
              .map((entry) => safeTruncate(entry, 200)),
            audioCues: spec.audioCues
              .map((entry) => clean(entry))
              .filter((entry): entry is string => Boolean(entry))
              .slice(0, 16)
              .map((entry) => safeTruncate(entry, 160)),
            levels: spec.levels
              .map((entry) => clean(entry))
              .filter((entry): entry is string => Boolean(entry))
              .slice(0, 16)
              .map((entry) => safeTruncate(entry, 240)),
            entities: spec.entities
              .map((entry) => clean(entry))
              .filter((entry): entry is string => Boolean(entry))
              .slice(0, 24)
              .map((entry) => safeTruncate(entry, 160)),
            numericEconomy: (spec.numericEconomy ?? [])
              .map((entry) => clean(entry))
              .filter((entry): entry is string => Boolean(entry))
              .slice(0, 16)
              .map((entry) => safeTruncate(entry, 180)),
          }
        : {}),
      ...(bible?.semanticColorPairs
        ? {
            semanticColorPairs: Object.entries(bible.semanticColorPairs)
              .slice(0, 16)
              .map(([k, v]) => safeTruncate(`${k}: ${Array.isArray(v) ? v.join("/") : v}`, 120)),
          }
        : {}),
    },
    ...(spec.domain === "game" &&
    (spec.targetEngineId === "web_h5" ||
      spec.targetPlatforms?.length ||
      spec.bundleBudgetKb !== undefined ||
      spec.gameplayFeelContract !== undefined ||
      spec.assetRequirements?.length)
      ? {
          forWebGame: {
            renderer: spec.dimension === "2d" ? ("canvas2d" as const) : ("threejs" as const),
            ...(spec.targetPlatforms?.length ? { targetPlatforms: spec.targetPlatforms } : {}),
            ...(spec.bundleBudgetKb !== undefined ? { bundleBudgetKb: spec.bundleBudgetKb } : {}),
            ...(spec.viewportSize ? { viewportSize: spec.viewportSize } : {}),
            ...(spec.gameplayFeelContract?.inputSemantics
              ? { inputSemantics: spec.gameplayFeelContract.inputSemantics }
              : {}),
            ...(spec.gameplayFeelContract?.kinematicsAndLevelMath?.length
              ? { kinematicsAndLevelMath: spec.gameplayFeelContract.kinematicsAndLevelMath }
              : {}),
            ...(spec.forbiddenLiteralCopy?.length
              ? { forbiddenLiteralCopy: spec.forbiddenLiteralCopy }
              : {}),
            ...(spec.symbolicMotifs?.length ? { symbolicMotifs: spec.symbolicMotifs } : {}),
            ...(spec.assetRequirements?.length
              ? { assetRequirements: spec.assetRequirements }
              : {}),
            gameFeelTokens,
            playerControls: spec.playerControls
              .map((entry) => clean(entry))
              .filter((entry): entry is string => Boolean(entry))
              .slice(0, 16)
              .map((entry) => safeTruncate(entry, 160)),
            winConditions: spec.winConditions
              .map((entry) => clean(entry))
              .filter((entry): entry is string => Boolean(entry))
              .slice(0, 8)
              .map((entry) => safeTruncate(entry, 200)),
            ...(antiDriftNegatives.length ? { antiDriftNegatives } : {}),
          },
        }
      : {}),
    forVisualReviewer: reviewerChecks,
    ...(structuredReviewerChecks.length > 0
      ? { forVisualReviewerChecks: structuredReviewerChecks.slice(0, 32) }
      : {}),
  });
}

export function compilePromptSpec(
  input: CompilePromptInput,
  options: CompilePromptSpecOptions = {},
): CompiledPromptPackage {
  const spec = PromptSpecInputSchema.parse(input);
  const bible = options.bible ? ProjectBibleSchema.parse(options.bible) : undefined;
  const target = options.target
    ? TargetCapabilityDescriptorSchema.parse(options.target)
    : undefined;
  const effectiveGrammar: GenreGrammar[] =
    spec.domain === "video" && spec.genreGrammar?.length
      ? spec.genreGrammar
      : (bible?.genreGrammar ?? []);
  const adaptations: string[] = [];

  const allRefs: PromptRefInput[] = [...spec.references];
  if (spec.domain === "video") {
    for (const shot of spec.shots) allRefs.push(...shot.references);
  }
  const referenceBindings = collectBindings(allRefs, target, adaptations);
  const deindex = spec.domain === "image" || requiresReferenceDeindexing(target);

  const blocks: PromptBlock[] = [
    ...(spec.domain === "image"
      ? buildImageBlocks(spec)
      : spec.domain === "video"
        ? buildVideoBlocks(spec, effectiveGrammar, input.domain === "video" ? input.shots : [])
        : spec.domain === "modeling"
          ? buildModelingBlocks(spec, target)
          : buildGameBlocks(spec)),
    ...formatBibleBlocks(bible, effectiveGrammar),
  ];

  const refBlock = formatReferenceBlock(referenceBindings, allRefs, deindex);
  if (refBlock) blocks.push(refBlock);

  if (deindex) {
    blocks.push({
      text: "De-indexing: Describe all visual elements concretely with no bare image numbers or index shorthands.",
      priority: "normal",
    });
    adaptations.push("deindex_guidance_added");
  }

  const promptLimit = target?.promptCharLimit ?? DEFAULT_PROMPT_LIMIT;
  const positivePrompt = fitBlocksToLimit(blocks, promptLimit, adaptations);
  const negativePrompt = buildNegativePrompt(spec, bible, target, adaptations);
  const lintIssues = lintPromptSpec(spec, {
    bible,
    target,
    compiledPrompt: positivePrompt,
  });
  if (adaptations.includes("shot_sequence_budget_trimmed")) {
    lintIssues.push({
      code: "SHOT_SEQUENCE_TRIMMED",
      severity: "warning",
      field: "positivePrompt",
      message: "The prompt character limit omitted one or more shots.",
      suggestedFix: "Shorten shot descriptions or use a target with a larger prompt limit.",
    });
  }

  if (
    referenceBindings.some(
      (b) => b.included && (b.role === "style_reference" || b.role === "layout_skeleton"),
    ) &&
    !hasAntiLeakageClause(positivePrompt)
  ) {
    lintIssues.push({
      code: "MISSING_ANTI_LEAKAGE",
      severity: "warning",
      field: "positivePrompt",
      message: "Style or layout references survived compilation without an anti-leakage clause.",
      suggestedFix: "Increase promptCharLimit or shorten lower-priority text.",
    });
  }

  const executionTokens = buildExecutionTokens(spec, bible, effectiveGrammar);

  return CompiledPromptPackageSchema.parse({
    ...(options.specId ? { specId: options.specId } : {}),
    ...(options.revision !== undefined ? { revision: options.revision } : {}),
    domain: spec.domain,
    ...(target ? { targetProviderId: target.providerId } : {}),
    positivePrompt: positivePrompt || spec.domain,
    negativePrompt,
    structuredPayload: {
      domain: spec.domain,
      effectiveGrammar,
      hasBible: Boolean(bible),
      spec,
    },
    executionTokens,
    referenceBindings,
    lintIssues,
    adaptationsApplied: dedupeStrings(adaptations),
    createdAt: options.now ?? new Date().toISOString(),
  });
}
