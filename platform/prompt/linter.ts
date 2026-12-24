import type {
  ProjectBible,
  PromptLintIssuePlatform,
  PromptRefRole,
  PromptSpecInput,
  TargetCapabilityDescriptor,
  VideoPromptSpec,
} from "../contracts/index.js";

type LintOptions = {
  bible?: ProjectBible;
  target?: TargetCapabilityDescriptor;
  compiledPrompt?: string;
};

type Report = (
  code: string,
  severity: PromptLintIssuePlatform["severity"],
  field: string,
  message: string,
  suggestedFix: string,
) => void;

export function hasAntiLeakageClause(prompt: string): boolean {
  return /anti[- ]?leakage|(?:do\s+not|don['’]t|never|avoid|without)\s+(?:copy|replicat|reus|reproduc|sampl|trac|import)|no\s+(?:copying|replication|sampling|tracing)|(?:不要|不得|禁止|避免|严禁)(?:照搬|复制|抄|复用|描摹|泄漏|泄露|串用)|防(?:泄漏|泄露|照搬)/iu.test(
    prompt,
  );
}

const VISUAL_DESCRIPTOR_PATTERN =
  /(?:少女|少年|男子|女子|人物|角色|服装|服饰|衣着|衣服|长袍|盔甲|裙|头发|发色|发型|银发|黑发|金发|长发|短发|白衣|黑衣|红衣|蓝衣|长刀|长剑|武器|道具|面部|眼睛|眼神|表情|姿态|姿势|动作|站姿|手持|身穿|披风|背景|场景|光线|光源|光影|色调|颜色|构图|镜位|镜头|材质|纹理|废墟|森林|城市|街道|雨|雪|雾|火|光|\b(?:silver|black|blond|hair|woman|man|girl|boy|character|wearing|coat|robe|armor|dress|pose|stance|light|shadow|scene|background|forest|street|city|composition|camera|weapon|sword|face|expression)\b)/iu;

function hasConcreteDescriptionAfter(text: string, endIndex: number): boolean {
  const tail = text
    .slice(endIndex, Math.min(text.length, endIndex + 120))
    .replace(/^[\s"'“”‘’「」『』（）()[\]]+/u, "");
  if (!tail) return false;
  if (/[，,。；;、/→]/u.test(tail[0] ?? "")) return false;
  const trimmed = tail.trimStart();
  const hadColon = /^[:：]/u.test(trimmed);
  const withoutColon = trimmed.replace(/^[:：\-—–]+\s*/u, "");
  if (!withoutColon) return false;
  if (
    /^(?:和|与|及|中|内|所示|作为|转为|变成|到|通过|使用|保持|延续|继承|继续|沿用|维持|参考|融合|替换|转|变|衔接|->|→|to\b)/iu.test(
      withoutColon,
    )
  ) {
    return false;
  }
  const clause = (withoutColon.split(/[，,。；;\n、/→]/u)[0] ?? "").trim();
  const significantCount = [...clause].filter((ch) => /[\p{L}\p{N}]/u.test(ch)).length;
  if (significantCount < 4) return false;
  if (hadColon) return true;
  return VISUAL_DESCRIPTOR_PATTERN.test(clause.slice(0, 64));
}

export function hasNoTextExclusion(negativePrompt: string): boolean {
  return /(?:\b(?:text|letters?|lettering|typography|watermark|logo|inscription|caption)\b|文字|字母|水印|标志|题字|字样|字体)/iu.test(
    negativePrompt,
  );
}

export function findBareIndexReferences(
  text: string,
  options?: { skipConcreteDescriptions?: boolean; includeReferenceTokens?: boolean },
): string[] {
  // Match the whole site-plan token before excluding 地图. Reference N is a structured label by default.
  const pattern = options?.includeReferenceTokens
    ? /(?:场地图|参考图片?|图片|(?<![构地插截草版视试意])图(?!像))\s*#?\s*(?:\d+|[零〇一二三四五六七八九十百两]+)|\b(?:image|reference|ref)\s*#?\s*\d+\b/giu
    : /(?:场地图|参考图片?|图片|(?<![构地插截草版视试意])图(?!像))\s*#?\s*(?:\d+|[零〇一二三四五六七八九十百两]+)|\bimage\s*#?\s*\d+\b/giu;
  const found: string[] = [];
  for (const match of text.matchAll(pattern)) {
    if (options?.skipConcreteDescriptions) {
      const endIndex = (match.index ?? 0) + match[0].length;
      if (hasConcreteDescriptionAfter(text, endIndex)) continue;
    }
    found.push(match[0].trim());
  }
  return [...new Set(found)];
}

// Inspect authored text, including nested layer and handoff notes, without scanning identifiers.
function promptText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  return Object.entries(value)
    .filter(
      ([key]) => !["id", "refId", "sourcePath", "inheritEntityIds", "targetEngineId"].includes(key),
    )
    .map(([, item]) => promptText(item))
    .join("\n");
}

function lintReferences(spec: PromptSpecInput, options: LintOptions, report: Report): void {
  const references = [...(spec.references ?? [])];
  if (spec.domain === "video") {
    for (const shot of spec.shots) references.push(...(shot.references ?? []));
  }

  const supported = options.target?.supportedRefRoles ?? [];
  const groups = new Map<string, Set<PromptRefRole>>();
  let editTargets = 0;
  for (const ref of references) {
    if (ref.role === "edit_target") editTargets++;
    const identity = ref.refId?.trim() || ref.sourcePath?.trim() || ref.label?.trim();
    if (identity) {
      const key = identity.replaceAll("\\", "/").toLowerCase();
      const roles = groups.get(key) ?? new Set<PromptRefRole>();
      roles.add(ref.role);
      groups.set(key, roles);
    }
    if (supported.length && !supported.includes(ref.role)) {
      report(
        "UNSUPPORTED_REFERENCE_ROLE",
        "warning",
        "references",
        `The target does not accept the ${ref.role} role.`,
        "Choose a supported role or describe the relevant traits in words.",
      );
    }
  }

  for (const roles of groups.values()) {
    if (roles.size < 2) continue;
    if (roles.size === 2 && roles.has("edit_target") && roles.has("style_reference")) continue;
    report(
      "CONFLICTING_REFERENCE_ROLES",
      "error",
      "references",
      `One reference has conflicting roles (${[...roles].join(", ")}).`,
      "Use a single role per reference. Only edit_target and style_reference may share a source.",
    );
  }
  if (editTargets > 1) {
    report(
      "CONFLICTING_REFERENCE_ROLES",
      "error",
      "references",
      "More than one edit_target was supplied.",
      "Keep a single edit target.",
    );
  }

  if (!references.length || options.target?.deindexRequired) {
    const text = options.compiledPrompt ?? promptText([spec, options.bible]);
    const matches = findBareIndexReferences(text);
    if (matches.length) {
      report(
        "BARE_IMAGE_INDEX_SHORTHAND",
        "warning",
        "positivePrompt",
        `Unresolved image indices include ${matches.slice(0, 4).join(", ").slice(0, 200)}.`,
        "Replace each index with concrete details about the subject, lighting and composition.",
      );
    }
  }
}

function lintVideo(spec: VideoPromptSpec, { bible, target }: LintOptions, report: Report): void {
  const actionGrammar = (spec.genreGrammar ?? bible?.genreGrammar ?? []).includes("action");
  const entities = bible?.entityLedger && new Set(bible.entityLedger.map((entry) => entry.id));
  const ids = new Set<string>();
  let previousEnd: number | undefined = 0;
  let maxEnd = 0;
  let completeTiming = true;

  for (const [index, shot] of spec.shots.entries()) {
    const field = `shots[${index}]`;
    if (ids.has(shot.id)) {
      report(
        "DUPLICATE_SHOT_ID",
        "error",
        `${field}.id`,
        `The shot ID ${shot.id} is already in use.`,
        "Give each shot a unique ID.",
      );
    }
    ids.add(shot.id);

    if (shot.startSec !== undefined && previousEnd !== undefined) {
      const delta = shot.startSec - previousEnd;
      if (Math.abs(delta) > 1e-6) {
        report(
          delta < 0 ? "SHOT_TIME_OVERLAP" : "SHOT_TIME_GAP",
          "warning",
          `${field}.startSec`,
          `The shot starts ${delta < 0 ? "before" : "after"} the expected time of ${previousEnd}s.`,
          "Align the start time with the end of the preceding shot.",
        );
      }
    }
    // An implicit start follows the preceding shot. An unknown duration breaks that inference.
    const start: number | undefined = shot.startSec ?? previousEnd;
    if (start !== undefined && shot.durationSec !== undefined) {
      previousEnd = start + shot.durationSec;
      maxEnd = Math.max(maxEnd, previousEnd);
    } else {
      previousEnd = undefined;
      completeTiming = false;
    }

    if (
      !actionGrammar &&
      (shot.impactMacro || /hit[- ]?stop|白闪|站桩对峙|脚底打滑/iu.test(promptText(shot)))
    ) {
      report(
        "ACTION_VOCAB_IN_NON_ACTION_GRAMMAR",
        "warning",
        field,
        "The shot uses impact mechanics or fight vocabulary outside the action grammar.",
        "Describe the beat using the current genre or explicitly select the action grammar.",
      );
    }
    if (shot.subtitlePolicy === "hidden" && shot.subtitleText?.trim()) {
      report(
        "HIDDEN_SUBTITLE_HAS_TEXT",
        "warning",
        `${field}.subtitleText`,
        "A hidden subtitle contains text.",
        "Clear the text or choose a visible subtitle policy.",
      );
    }
    if (entities) {
      for (const id of shot.handoff?.inheritEntityIds ?? []) {
        if (entities.has(id)) continue;
        report(
          "UNKNOWN_HANDOFF_ENTITY",
          "warning",
          `${field}.handoff.inheritEntityIds`,
          `The entity ledger has no entry for ${id}.`,
          "Use a known entity ID or add the missing entity to the ledger.",
        );
      }
    }

    const driver = shot.visualDriver ?? "auto";
    const diffusion =
      driver.startsWith("diffusion_") || (driver === "auto" && target?.videoModes?.length);
    if (diffusion && target?.durationRangeSec && shot.durationSec !== undefined) {
      const [min, max] = target.durationRangeSec;
      if (shot.durationSec < min || shot.durationSec > max) {
        report(
          "TARGET_DURATION_OUT_OF_RANGE",
          "warning",
          `${field}.durationSec`,
          `Shot duration is outside the target range of ${min}–${max}s.`,
          "Adjust the duration or divide the shot into supported lengths.",
        );
      }
    }
  }

  if (spec.totalDurationSec !== undefined) {
    const delta = maxEnd - spec.totalDurationSec;
    if (delta > 0.5 || (completeTiming && delta < -0.5)) {
      report(
        "DURATION_MISMATCH",
        "warning",
        "totalDurationSec",
        `The shot timeline reaches ${maxEnd}s while the declared duration is ${spec.totalDurationSec}s.`,
        "Reconcile the total duration with the shot timings.",
      );
    }
  }
}

export function lintPromptSpec(
  spec: PromptSpecInput,
  options: LintOptions = {},
): PromptLintIssuePlatform[] {
  const issues = new Map<string, PromptLintIssuePlatform>();
  const report: Report = (code, severity, field, message, suggestedFix) => {
    issues.set(JSON.stringify([code, field, message]), {
      code,
      severity,
      field,
      message,
      suggestedFix,
    });
  };
  lintReferences(spec, options, report);
  switch (spec.domain) {
    case "image": {
      if (spec.textPolicy === "allow_exact_copy" && !spec.exactCopy?.some((line) => line.trim())) {
        report(
          "EMPTY_EXACT_COPY",
          "warning",
          "exactCopy",
          "Exact text is allowed but no copy was provided.",
          "Provide the exact wording or select no_text_in_image.",
        );
      }
      const quota = spec.seriesQuota;
      if (
        quota &&
        (quota.closeups ?? 0) + (quota.mediums ?? 0) + (quota.wides ?? 0) > quota.count
      ) {
        report(
          "SERIES_QUOTA_SUM_EXCEEDED",
          "warning",
          "seriesQuota",
          "The requested shot scales exceed the series count.",
          "Reduce the scale quotas or raise the series count.",
        );
      }
      break;
    }
    case "video":
      lintVideo(spec, options, report);
      break;
    case "modeling": {
      if (spec.watertight && !spec.dimensionsMm && !spec.proportions?.trim()) {
        report(
          "MISSING_MODEL_SCALE_CONSTRAINT",
          "suggestion",
          "dimensionsMm",
          "The watertight model has no scale constraint.",
          "Specify dimensions in millimeters or relative proportions.",
        );
      }
      if (!spec.targetDelivery) {
        report(
          "MISSING_MODEL_TARGET_DELIVERY",
          "suggestion",
          "targetDelivery",
          "No targetDelivery is specified for the 3D asset.",
          "Specify targetDelivery (web_threejs, godot_game, blender_still, blender_turntable, or cad_print).",
        );
      }
      if (
        (spec.targetDelivery === "godot_game" || spec.targetDelivery === "web_threejs") &&
        spec.polycountBudget === undefined
      ) {
        report(
          "MISSING_MODEL_POLYCOUNT_BUDGET",
          "warning",
          "polycountBudget",
          `Real-time target '${spec.targetDelivery}' lacks a polycountBudget.`,
          "Set a triangle budget appropriate for real-time rendering.",
        );
      }
      if (spec.targetDelivery === "godot_game" && !spec.collisionShape && !spec.lodLevels?.length) {
        report(
          "MISSING_GAME_COLLISION_OR_LOD",
          "suggestion",
          "collisionShape",
          "Game asset specifies neither collisionShape nor lodLevels.",
          "Add collisionShape (e.g. box/convex/trimesh) and/or lodLevels for Godot integration.",
        );
      }
      if (
        (spec.targetDelivery === "cad_print" || spec.purposeMode === "cad_precision") &&
        spec.views.length === 0
      ) {
        report(
          "MISSING_WATERTIGHT_BLUEPRINT_VIEWS",
          "warning",
          "views",
          "Precision CAD modeling spec lists no orthographic/blueprint views.",
          "Include front, top, and side views for blueprint verification.",
        );
      }
      if (spec.materials.length > 0 && !spec.pbrMaterialSpecs?.length && !spec.uvPolicy?.trim()) {
        report(
          "MISSING_MODEL_UV_OR_MATERIAL_SPEC",
          "suggestion",
          "pbrMaterialSpecs",
          "Materials are named without PBR surface response or UV policy details.",
          "Add pbrMaterialSpecs (roughness/metalness/bevel wear) or uvPolicy.",
        );
      }
      if (spec.dimensionsMm && !spec.upAxis && !spec.units) {
        report(
          "MISSING_MODEL_UP_AXIS_OR_UNITS",
          "suggestion",
          "upAxis",
          "Dimensions are provided without explicit upAxis/units convention.",
          "Declare units ('m' or 'mm') and upAxis ('Y' for glTF/Godot or 'Z' for Blender).",
        );
      }
      break;
    }
    case "game": {
      if (!spec.playerControls.some((control) => control.trim())) {
        report(
          "MISSING_GAME_CONTROLS",
          "warning",
          "playerControls",
          "The game spec defines no player controls or input actions.",
          "Specify concrete movement, action, pause, and restart inputs.",
        );
      }
      if (!spec.winConditions.some((cond) => cond.trim())) {
        report(
          "MISSING_GAME_WIN_CONDITION",
          "warning",
          "winConditions",
          "The game spec defines no win, failure, or reset conditions.",
          "Define observable win/loss states and a fast restart path.",
        );
      }
      if (!spec.cameraViewportSpec?.trim()) {
        report(
          "MISSING_GAME_CAMERA_SPEC",
          "suggestion",
          "cameraViewportSpec",
          "The game spec omits camera perspective and viewport framing.",
          "Declare 2D/3D camera perspective, zoom/FOV, deadzone or follow behavior, and world bounds.",
        );
      }
      if (!spec.figureGroundReadability?.trim()) {
        report(
          "MISSING_GAME_FIGURE_GROUND",
          "suggestion",
          "figureGroundReadability",
          "The game spec omits figure-ground readability guidance.",
          "Separate backdrop contrast from interactive entities, hazards, and HUD safe zones.",
        );
      }
      if (!spec.targetEngineId?.trim()) {
        report(
          "MISSING_GAME_ENGINE",
          "suggestion",
          "targetEngineId",
          "The game spec does not declare a target engine ID.",
          "Lock a single registered engine ID (e.g. 'godot4') for the workspace.",
        );
      }
      const criteria = spec.verificationCriteria.filter((criterion) => criterion.trim());
      if (!criteria.length) {
        report(
          "MISSING_GAME_VERIFICATION",
          "suggestion",
          "verificationCriteria",
          "The game has no verification criteria.",
          "Describe an observable outcome for the core loop and win conditions.",
        );
      } else {
        const hasHeadless = criteria.some((c) => /headless|logic|script|boot|test|reset/i.test(c));
        const hasVisual = criteria.some((c) =>
          /visual|screenshot|capture|render|hud|frame|contrast/i.test(c),
        );
        if (!hasHeadless || !hasVisual) {
          report(
            "MISSING_DUAL_TRACK_VERIFICATION",
            "suggestion",
            "verificationCriteria",
            "Verification criteria should cover both headless logic checks and graphical visual inspection.",
            "Include at least one headless logic/input/win-loss criterion and one graphical capture/HUD readability criterion.",
          );
        }
      }
      break;
    }
  }
  return [...issues.values()];
}
