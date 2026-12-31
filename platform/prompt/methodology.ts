import {
  type EnrichmentAuditReport,
  EnrichmentAuditReportSchema,
  type EnrichmentDimension,
  EnrichmentDimensionSchema,
  type EnrichmentDimensionScore,
  type EntryClarityDimension,
  EntryClarityDimensionSchema,
  type GamePromptSpec,
  type ImagePromptSpec,
  type MetaPromptBrief,
  MetaPromptBriefSchema,
  type ModelingPromptSpec,
  type ProjectBible,
  ProjectBibleSchema,
  type PromptEntryAssessment,
  PromptEntryAssessmentSchema,
  type PromptGateMode,
  type PromptGateVerdict,
  PromptGateVerdictSchema,
  type PromptSpecInput,
  PromptSpecInputSchema,
  type ShotPromptSpec,
  type VideoPromptSpec,
  type WorkflowTier,
} from "../contracts/prompt.js";
import { hasAntiLeakageClause, lintPromptSpec } from "./linter.js";

const DIMENSION_PASS_SCORE = 60;
const DIMENSION_HARD_FLOOR = 40;

const CONCRETE_STYLE_CUE_RE =
  /\b(?:film(?:ic)?|grain(?:y)?|agx|watercolou?r|ink|oil(?: paint(?:ing)?)?|ceramic|brushed|roughness|sss|pbr|metalness|backlight(?:ing)?|rim[- ]light(?:ing)?|chiaroscuro|matte|glossy|pixel[- ]art|low[- ]poly|cel[- ]shad(?:ed|ing)|bokeh|halation|claymation|stop[- ]motion|papercraft|origami|editorial|documentary|cyberpunk|ghibli|shinkai|pixar|minimalist|keynote|anime|manga|miniature|diorama|woodblock|ukiyo-?e|noir)\b|宋画|国风|宣纸|老绢|水墨|青绿|工笔|胶片|磨砂|颗粒|逆光|拉丝|粗糙度|次表面|厚涂|写实|赛博|[粘黏]土|定格|剪纸|折纸|微缩|手绘|水彩|油画|版画|扁平|插画|皮克斯|宫崎骏|新海诚|复古港片|港片|纪实|极简|波普|赛璐珞|像素|低多边形|3D渲染/gi;

const CONCRETE_STYLE_CUE_TEST_RE = new RegExp(CONCRETE_STYLE_CUE_RE.source, "i");

const COLOR_AND_LIGHT_CLARITY_RE =
  /#[0-9a-fA-F]{6}\b|\b(?:palette|warm|cool|amber|indigo|teal|ochre|slate|crimson|gold|vermilion|monochrome|pastel|contrast|shadow|highlight|key[- ]?light|rim[- ]?light|backlight|overcast|golden[- ]?hour|moonlight|chiaroscuro|volumetric|neon|\d{4}\s*k)\b|暖金|黛青|冷蓝|青绿|琥珀|朱红|墨绿|莫兰迪|黑白|高反差|低反差|暗部|低饱和|高饱和|撞色|冷暖|色温|色调|配色|金粉|逆光|侧光|轮廓光|体积光|丁达尔|霓虹|晨光|黄昏|夜景|柔光|硬光|三点布光/i;

const CAMERA_AND_COMP_CLARITY_RE =
  /\b(?:\d{2,3}\s*mm|wide|medium|close[- ]?up|macro|telephoto|eye[- ]?level|low[- ]?angle|high[- ]?angle|top[- ]?down|overhead|bird['’]?s[- ]?eye|dolly|orbit|crane|pan|tilt|handheld|tracking|bokeh|shallow|depth[- ]?of[- ]?field|foreground|midground|background|fg|mg|bg|framing|composition|negative[- ]?space)\b|特写|近景|中景|全景|远景|航拍|俯拍|仰拍|俯瞰|平视|过肩|跟拍|慢推|推镜|拉远|拉镜|环绕|摇镜|一镜到底|景深|虚化|构图|前景|中景|背景|留白|长卷|焦段|微距/i;

const STRUCTURE_AND_PACING_CLARITY_RE =
  /\b(?:\d+\s*(?:s|sec|secs|seconds|min|mins|shots?|scenes?|acts?)|storyboard|three[- ]?act|hook|climax|payoff|montage|fast[- ]?cut|slow[- ]?mo|freeze|pacing|rhythm|cadence|transition|outro|intro)\b|\d+\s*(?:秒|分钟|镜|幕|个场景)|分镜|三幕|开场|引子|转折|高潮|结尾|片尾|前静后爆|快切|慢镜|定格|卡点|节拍|节奏|呼吸感|转场|蒙太奇|片头/i;

const DELIVERY_AND_CONSTRAINTS_CLARITY_RE =
  /\b(?:\d+:\d+|\d+\s*fps|vertical|portrait|landscape|subtitle|caption|voiceover|narration|bgm|foley|sfx|must\s+not|never|avoid|without|no\s+text)\b|竖屏|横屏|方屏|字幕|文案|标题|旁白|口播|配音|配乐|拟音|鼓点|古琴|无台词|纯音乐|禁止|不要|严禁|避免|切忌|必须包含|保留|「[^」]+」|“[^”]+”|"[^"]+"/i;

const PROHIBITION_CLAUSE_RE =
  /(?:禁止|严禁|不要|避免|切忌|绝不|must\s+not|never|avoid|do\s+not|without|no\s+(?:text|watermark|neon|ui|cards?))/i;

const GENERIC_FILLER_STRIP_RE =
  /做一个|制作一个|生成一段|写一个|帮我做|请做|宣传片|短视频|视频|海报|画面|作品|风格(?:的)?|质感(?:的)?|电影感|高级感|高级一点|节奏明快|适合抖音传播|赛博|写实|make\s+a|create\s+a|generate\s+a|design\s+a|promo|video|poster|cinematic|high[- ]?end|style/gi;

const DEEP_SURFACE_OR_OPTICAL_CRAFT_RE =
  /\b(?:brushed|weathered|matte|satin|grain\w*|rough\w*|worn|patina|bevel\w*|translucen\w*|sss|bokeh|halation|agx|filmic|vignett\w*|fib(?:er|re|rous)\w*|brushstroke\w*|oxidation|scratch\w*|dust\w*|moisture|mist\w*|spray|briny|rim|practical|gobo|volumetric|\d{4}\s*k)\b|做旧|颗粒|磨砂|氧化|划痕|纤维|肌理|晕染|漫反射|粗糙度|次表面|辉光|暗角|体积光|逆光|轮廓光/i;

const PBR_MATERIAL_CUE_RE =
  /\b(?:pbr|roughness|metalness|metallic|ior|sss|subsurface|brushed|anodi[sz]\w*|matte|satin|wear|worn|patina|specular|transmission|clear[- ]?coat|anisotrop\w*)\b|粗糙度|金属度|折射率|次表面|拉丝|阳极氧化|磨砂|磨损/i;

const LOOKDEV_LIGHTING_CUE_RE =
  /\b(?:agx|filmic|hdri|(?:three|3)[- ]point|contact[- ]shadows?|rim[- ]light|key[- ]to[- ]fill)\b|三点布光|接触阴影|轮廓光/i;

const MODELING_STRUCTURE_AND_VIEW_RE =
  /\b(?:assembly|exploded|turntable|orthographic|ortho|blueprint|cross[- ]section|cutaway|front|side|top|three[- ]quarter|silhouette|chamfer|bevel|fillet|manifold|watertight|pivot|rig|animation|lod\d*)\b|装配|爆炸图|转台|正交|三视图|蓝图|剖面|切面|轮廓|倒角|圆角|水密|流形|枢轴|绑定|骨骼|多细节层次/i;

const MODELING_DELIVERY_AND_CONSTRAINTS_RE =
  /\b(?:\d+(?:\.\d+)?\s*(?:mm|cm|m)\b|tolerance|watertight|manifold|polycount|tris?|triangles?|quads?|uv|texel|glb|gltf|fbx|obj|stl|ply|usd|usdz|svg|blend|godot|three\.?js|draco|collision|meshopt)\b|毫米|公差|水密|流形|面数|三角面|四边面|贴图分辨率|法线|导出|碰撞体|减面|三视图|CAD/i;

const IMAGE_OPTICS_OR_ANGLE_RE =
  /\b(?:\d{2,3}\s*mm|wide|medium|close[- ]?up|macro|telephoto|eye[- ]?level|low[- ]?angle|high[- ]?angle|top[- ]?down|overhead|bird['’]?s[- ]?eye|three[- ]?quarter|isometric|orthographic|perspective|depth[- ]?of[- ]?field|shallow|bokeh|rule[- ]?of[- ]?thirds|foreground|midground|background|framing|angle)\b/i;

const IMAGE_COLOR_OR_LIGHT_RE =
  /\b(?:palette|color|colour|hue|tone|tint|warm|cool|amber|indigo|teal|ochre|slate|crimson|gold|vermilion|monochrome|pastel|muted|vibrant|saturated|contrast|shadow|highlight|key\s*light|rim\s*light|backlight|overcast|golden\s*hour|daylight|moonlight|lighting|chiaroscuro)\b/i;

const GAME_CAMERA_OR_VIEW_RE =
  /\b(?:2d|3d|top[- ]?down|side[- ]?scroll\w*|isometric|orthographic|first[- ]?person|third[- ]?person|overhead|platformer|roguelike|arena|camera|viewport|hud|follow[- ]?cam|fixed[- ]?cam|grid|board|tactical)\b/i;

const GAME_STRUCTURE_AND_LOOP_RE =
  /\b(?:core[-\s]+loop|waves?|levels?|win(?:s|ning)?|fail(?:s|ed|ing|ures?)?|retr(?:y|ies)|restarts?|state[-\s]+machines?|boss(?:es)?|scores?)\b|核心循环|关卡|波次|胜利|失败|重开|重置|状态机|得分/i;

const GAME_DELIVERY_AND_CONSTRAINTS_RE =
  /\b(?:godot|gdscript|(?:60|30)\s*fps|wasd|gamepads?|controllers?|joysticks?|hitboxes?|pck|wasm|html5|windows|linux)\b|手柄|键鼠|碰撞箱|打包|导出/i;

export interface EnrichmentEvaluationOptions {
  now?: string;
  requirePerSceneReference?: boolean;
  allowCodeOnlyExemption?: boolean;
}

export interface WorkflowTierDecision {
  tier: "fast" | "full";
  reason:
    | "explicit_user_override"
    | "lightweight_direct_refine"
    | "needs_ideation_or_refinement"
    | "complex_scope";
  skipPhase1ProposalGate: boolean;
  relaxHeavySchemaFields: boolean;
}

export function evaluateWorkflowTier(input: {
  domain: "image" | "video" | "modeling" | "game";
  requestedTier?: WorkflowTier;
  entryAssessment: PromptEntryAssessment;
  targetDurationSec?: number;
  shotCount?: number;
  seriesPageCount?: number;
  purposeMode?: string;
  targetFileCount?: number;
}): WorkflowTierDecision {
  if (input.requestedTier === "fast") {
    return {
      tier: "fast",
      reason: "explicit_user_override",
      skipPhase1ProposalGate: true,
      relaxHeavySchemaFields: true,
    };
  }
  if (input.requestedTier === "full") {
    return {
      tier: "full",
      reason: "explicit_user_override",
      skipPhase1ProposalGate: false,
      relaxHeavySchemaFields: false,
    };
  }
  if (input.entryAssessment.recommendedMode !== "direct_refine") {
    return {
      tier: "full",
      reason: "needs_ideation_or_refinement",
      skipPhase1ProposalGate: false,
      relaxHeavySchemaFields: false,
    };
  }
  let isLight = false;
  if (input.domain === "image") {
    isLight = (input.seriesPageCount ?? 1) <= 1;
  } else if (input.domain === "video") {
    isLight =
      input.targetDurationSec !== undefined &&
      input.targetDurationSec <= 15 &&
      (input.shotCount ?? 1) <= 3;
  } else if (input.domain === "modeling") {
    isLight = input.purposeMode === "cad_precision" || input.purposeMode === "hero_prop_asset";
  } else if (input.domain === "game") {
    isLight = input.targetFileCount !== undefined && input.targetFileCount <= 2;
  }
  return {
    tier: isLight ? "fast" : "full",
    reason: isLight ? "lightweight_direct_refine" : "complex_scope",
    skipPhase1ProposalGate: isLight,
    relaxHeavySchemaFields: isLight,
  };
}

export interface MetaPromptExpansionContract {
  neutralBaseline: boolean;
  entryMode: "ideation_then_refine" | "direct_refine";
  entryAssessment: PromptEntryAssessment;
  workflowTier?: WorkflowTierDecision;
  recommendedIdeationMode: PromptEntryAssessment["recommendedMode"];
  proposalCountRange: [3, 4] | [3, 6];
  preservedUserConstraints: string[];
  appliedStyleOrigin: string;
  userStyleNotes?: string;
  requiredDimensions: EnrichmentDimension[];
  systemChecklist: string[];
  targetSchemaHints: Record<string, unknown>;
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function safeTruncate(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  let end = limit;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, Math.max(0, end));
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function hasDeepSurfaceOrOpticalCraft(text: string): boolean {
  return DEEP_SURFACE_OR_OPTICAL_CRAFT_RE.test(text);
}

function hasAntiDriftGuardrails(spec: PromptSpecInput, bible: ProjectBible | undefined): boolean {
  return [spec.antiDriftNegatives, bible?.antiDriftNegatives, bible?.forbiddenPatterns].some(
    (entries) => entries?.some((entry) => Boolean(nonEmpty(entry))),
  );
}

function makeDimension(
  dimension: EnrichmentDimension,
  score: number,
  findings: string[],
  suggestions: string[],
): EnrichmentDimensionScore {
  const rounded = clampScore(score);
  return {
    dimension,
    score: rounded,
    passed: rounded >= DIMENSION_PASS_SCORE,
    findings: findings.slice(0, 12).map((item) => safeTruncate(item, 320)),
    suggestions: suggestions.slice(0, 12).map((item) => safeTruncate(item, 320)),
  };
}

function maxConsecutiveRun(values: ReadonlyArray<string | undefined>): {
  value?: string;
  length: number;
} {
  let bestLength = 0;
  let bestValue: string | undefined;
  let currentLength = 0;
  let currentValue: string | undefined;

  for (const value of values) {
    if (!value) {
      currentValue = undefined;
      currentLength = 0;
      continue;
    }
    if (value === currentValue) {
      currentLength += 1;
    } else {
      currentValue = value;
      currentLength = 1;
    }
    if (currentLength > bestLength) {
      bestLength = currentLength;
      bestValue = value;
    }
  }
  return { value: bestValue, length: bestLength };
}

function effectiveShotScale(shot: ShotPromptSpec): string | undefined {
  return shot.cameraDirection?.shotScale ?? shot.shotScale;
}

function effectiveCameraAngle(shot: ShotPromptSpec): string | undefined {
  return shot.cameraDirection?.cameraAngle ?? shot.cameraAngle;
}

function effectiveCameraMove(shot: ShotPromptSpec): string | undefined {
  return shot.cameraDirection?.cameraMove ?? shot.cameraMove;
}

function hasDepthLayers(shot: ShotPromptSpec): boolean {
  const fg = nonEmpty(shot.sceneDetail?.foreground) ?? nonEmpty(shot.layerPlan?.foreground);
  const mg = nonEmpty(shot.sceneDetail?.midground) ?? nonEmpty(shot.layerPlan?.midground);
  const bg = nonEmpty(shot.sceneDetail?.background) ?? nonEmpty(shot.layerPlan?.background);
  return Boolean(fg && mg && bg);
}

function hasPartialDepthLayers(shot: ShotPromptSpec): boolean {
  const fg = nonEmpty(shot.sceneDetail?.foreground) ?? nonEmpty(shot.layerPlan?.foreground);
  const mg = nonEmpty(shot.sceneDetail?.midground) ?? nonEmpty(shot.layerPlan?.midground);
  const bg = nonEmpty(shot.sceneDetail?.background) ?? nonEmpty(shot.layerPlan?.background);
  return Boolean(fg || mg || bg);
}

function evaluateVideoDimensions(
  spec: VideoPromptSpec,
  bible: ProjectBible | undefined,
  options: {
    requirePerSceneReference: boolean;
    allowCodeOnlyExemption: boolean;
  },
): EnrichmentDimensionScore[] {
  const shots = spec.shots;
  const total = Math.max(1, shots.length);
  const durations = shots
    .map((shot) => shot.durationSec)
    .filter((d): d is number => d !== undefined);
  const totalDurationSec = spec.totalDurationSec ?? durations.reduce((sum, d) => sum + d, 0);
  const isCodeMotion = spec.productionTrack === "code_motion";
  const motionDesignBible = bible?.motionDesignBible;
  const hasDesignLanguage = motionDesignBible?.designLanguage !== undefined;
  const hasSignatureMotifs = motionDesignBible?.signatureMotifs?.some(nonEmpty) ?? false;
  const hasMotionPhysics = Object.values(motionDesignBible?.motionPhysics ?? {}).some(
    (value) => value !== undefined,
  );
  const hasColorRoles = Object.values(motionDesignBible?.colorRoles ?? {}).some(nonEmpty);
  const hasTypography = Object.values(motionDesignBible?.typographySystem ?? {}).some((value) =>
    typeof value === "string" ? Boolean(nonEmpty(value)) : value !== undefined,
  );
  const hasTransitionGrammar = motionDesignBible?.transitionGrammar?.some(nonEmpty) ?? false;
  const hasMotionDesignBible =
    hasDesignLanguage ||
    hasSignatureMotifs ||
    hasMotionPhysics ||
    hasColorRoles ||
    hasTypography ||
    hasTransitionGrammar;
  const hasProceduralComposition =
    isCodeMotion && (hasDesignLanguage || hasSignatureMotifs || hasTypography);
  const hasProceduralMotion =
    isCodeMotion && (hasMotionPhysics || hasSignatureMotifs || hasTransitionGrammar);
  const hasProceduralColor = isCodeMotion && hasColorRoles;

  // 1. Scene richness
  const sceneFindings: string[] = [];
  const sceneSuggestions: string[] = [];
  let richScoreSum = 0;
  let missingLayersCount = 0;
  let missingMaterialCount = 0;
  let shallowSurfaceCount = 0;
  let missingLightCount = 0;
  let hasStyleCues = Boolean(
    nonEmpty(bible?.worldMedium) ||
      nonEmpty(bible?.microSurface) ||
      nonEmpty(bible?.lightingArchitecture) ||
      nonEmpty(bible?.lightingAndLens) ||
      nonEmpty(bible?.opticalLook) ||
      nonEmpty(bible?.motionTexture) ||
      bible?.stepOnFrames !== undefined ||
      bible?.palette?.length ||
      bible?.colorScript?.length ||
      (isCodeMotion && hasMotionDesignBible) ||
      spec.sceneLock?.match(CONCRETE_STYLE_CUE_RE) ||
      spec.references.some((ref) => ref.role === "style_reference"),
  );
  for (const shot of shots) {
    let shotPoints = 0;
    const hasFullDepth = hasDepthLayers(shot);
    if (hasFullDepth || hasProceduralComposition) {
      shotPoints += 40;
    } else if (hasPartialDepthLayers(shot)) {
      shotPoints += 20;
      missingLayersCount += 1;
    } else {
      missingLayersCount += 1;
    }
    const detail = shot.sceneDetail;
    const materials = (detail?.materials ?? []).map((material) => material.trim()).filter(Boolean);
    const hasDeepMaterial = materials.some(hasDeepSurfaceOrOpticalCraft);
    const hasSceneCraft = Boolean(
      nonEmpty(detail?.microSurface) ||
        nonEmpty(detail?.environmentLife) ||
        nonEmpty(detail?.atmosphere) ||
        nonEmpty(detail?.opticalLook) ||
        nonEmpty(detail?.lightingArchitecture),
    );
    const hasSurfaceOrLife = Boolean(
      materials.length || hasSceneCraft || nonEmpty(shot.environmentFeedback),
    );
    if (hasProceduralMotion) {
      shotPoints += 30;
    } else if (
      materials.length === 1 &&
      !/\s/.test(materials[0]!) &&
      !hasDeepMaterial &&
      !hasSceneCraft
    ) {
      shotPoints += 10;
      shallowSurfaceCount += 1;
    } else if (hasSurfaceOrLife) {
      shotPoints += 30;
    } else {
      missingMaterialCount += 1;
    }
    const hasLight = Boolean(
      nonEmpty(shot.lightingMood) ||
        nonEmpty(detail?.keyLightDirection) ||
        nonEmpty(detail?.lightingArchitecture) ||
        nonEmpty(bible?.lightingArchitecture) ||
        detail?.lightContrast,
    );
    if (hasLight || hasProceduralColor) {
      shotPoints += 20;
    } else {
      missingLightCount += 1;
    }
    const descriptiveLen =
      (nonEmpty(shot.action)?.length ?? 0) + (nonEmpty(shot.metaPrompt)?.length ?? 0);
    if (descriptiveLen >= 24 || (hasFullDepth && hasSurfaceOrLife)) {
      shotPoints += 10;
    }
    richScoreSum += shotPoints;
    hasStyleCues ||= Boolean(
      hasSceneCraft ||
        hasDeepMaterial ||
        nonEmpty(detail?.motionTexture) ||
        detail?.stepOnFrames !== undefined ||
        shot.colorDirection?.dominantColors.length ||
        [shot.metaPrompt, shot.action, shot.lightingMood].join(" ").match(CONCRETE_STYLE_CUE_RE) ||
        shot.references.some((ref) => ref.role === "style_reference"),
    );
  }
  if (missingLayersCount > 0 && isCodeMotion) {
    sceneFindings.push(`${missingLayersCount}/${total} shots lack full composition guidance.`);
    sceneSuggestions.push(
      "Describe the procedural composition with designLanguage, signatureMotifs, or layerPlan.",
    );
  } else if (missingLayersCount > 0) {
    sceneFindings.push(`${missingLayersCount}/${total} shots lack full fg/mg/bg depth layers.`);
    sceneSuggestions.push(
      "Populate sceneDetail.foreground, midground, and background (or layerPlan) for each scene.",
    );
  }
  if (missingMaterialCount > 0 && isCodeMotion) {
    sceneFindings.push(`${missingMaterialCount}/${total} shots lack motion or surface detail.`);
    sceneSuggestions.push(
      "Describe how procedural elements move or evolve using motionPhysics or sceneDetail.motionTexture.",
    );
  } else if (missingMaterialCount > 0) {
    sceneFindings.push(
      `${missingMaterialCount}/${total} shots lack materials, environmentLife, or atmosphere cues.`,
    );
    sceneSuggestions.push(
      "Add tactile materials, ambient movement, and atmospheric depth tailored to the user's subject.",
    );
  }
  if (shallowSurfaceCount > 0) {
    sceneFindings.push(
      `${shallowSurfaceCount}/${total} shots name only a generic one-word material and omit surface, lighting, and optical craft.`,
    );
    sceneSuggestions.push(
      "Describe a material-specific imperfection in sceneDetail.microSurface, such as worn edges, pores, or directional grain.",
      "Define key, fill, and rim behavior in lightingArchitecture and specify focus falloff or highlight response in opticalLook.",
      "Specify motionTexture for held poses with stepOnFrames or for spring physics with defined damping.",
    );
  }
  if (missingLightCount > 0 && isCodeMotion) {
    sceneFindings.push(`${missingLightCount}/${total} shots lack lighting or color role guidance.`);
    sceneSuggestions.push("Define colorRoles or shot lighting cues to guide focal contrast.");
  } else if (missingLightCount > 0) {
    sceneFindings.push(
      `${missingLightCount}/${total} shots lack keyLightDirection, lightContrast, or lightingMood.`,
    );
    sceneSuggestions.push(
      "Specify light direction, contrast ratio, and mood for each scene without imposing a preset style.",
    );
  }
  if (hasStyleCues && !hasAntiDriftGuardrails(spec, bible)) {
    sceneSuggestions.push(
      "Add antiDriftNegatives that name incompatible finishes, lighting artifacts, or motion treatments specific to the chosen style.",
    );
  }
  const sceneRichness = makeDimension(
    "scene_richness",
    richScoreSum / total,
    sceneFindings,
    sceneSuggestions,
  );

  // 2. Color richness
  const colorFindings: string[] = [];
  const colorSuggestions: string[] = [];
  let colorScore = 0;
  const hasPalette = (bible?.palette?.length ?? 0) > 0;
  const hasSemanticColors = Object.keys(bible?.semanticColorPairs ?? {}).length > 0;
  const hasColorScript = (bible?.colorScript?.length ?? 0) >= (total >= 3 ? 2 : 1);
  if (hasPalette || hasSemanticColors) colorScore += 25;
  else {
    colorFindings.push("ProjectBible is missing palette or semanticColorPairs anchors.");
    colorSuggestions.push(
      "Define dominant palette or semanticColorPairs matching the user's chosen aesthetic.",
    );
  }
  if (hasColorScript) {
    colorScore += 25;
  } else {
    colorFindings.push("No multi-act colorScript progression is defined across scenes.");
    colorSuggestions.push(
      "Add bible.colorScript acts to express color temperature, saturation, or mood shifts.",
    );
  }
  let shotColorComplete = 0;
  const temperatures = new Set<string>();
  const dominantSet = new Set<string>();
  for (const shot of shots) {
    const cd = shot.colorDirection;
    if (cd?.colorTemperature) temperatures.add(cd.colorTemperature);
    for (const c of cd?.dominantColors ?? []) dominantSet.add(c.toLowerCase());
    const fields =
      Number((cd?.dominantColors?.length ?? 0) > 0) +
      Number(Boolean(nonEmpty(cd?.accentColor))) +
      Number(Boolean(cd?.colorTemperature)) +
      Number(Boolean(nonEmpty(cd?.moodShiftNote))) +
      Number(Boolean(nonEmpty(shot.sceneDetail?.valueGrouping)));
    if (fields >= 3) shotColorComplete += 1;
    else if (fields >= 1) shotColorComplete += 0.5;
  }
  colorScore += (shotColorComplete / total) * 35;
  if (shotColorComplete < total) {
    colorFindings.push(
      `${total - Math.floor(shotColorComplete)}/${total} shots have incomplete colorDirection fields.`,
    );
    colorSuggestions.push(
      "Fill dominantColors, accentColor, colorTemperature, and moodShiftNote per shot.",
    );
  }
  if (total >= 3 && (temperatures.size >= 2 || dominantSet.size >= 3)) {
    colorScore += 15;
  } else if (total < 3 && (dominantSet.size >= 1 || hasPalette)) {
    colorScore += 15;
  } else {
    colorFindings.push("Color palette shows minimal variation across shots.");
    colorSuggestions.push(
      "Introduce deliberate accent contrast or temperature progression across narrative beats.",
    );
  }
  const colorRichness = makeDimension(
    "color_richness",
    colorScore,
    colorFindings,
    colorSuggestions,
  );

  // 3. Shot arrangement
  const arrangementFindings: string[] = [];
  const arrangementSuggestions: string[] = [];
  let arrangementScore = 100;
  const scales = shots.map(effectiveShotScale);
  const specifiedScales = scales.filter(Boolean);
  if (total >= 4 && specifiedScales.length === 0) {
    arrangementScore -= 45;
    arrangementFindings.push("All shots omit shotScale.");
    arrangementSuggestions.push(
      "Assign varied shotScale values (wide, medium, closeup, extreme_closeup) across beats.",
    );
  } else {
    const scaleRun = maxConsecutiveRun(scales);
    if (scaleRun.length >= 4) {
      arrangementScore -= 30;
      arrangementFindings.push(
        `${scaleRun.length} consecutive shots repeat shotScale '${scaleRun.value}'.`,
      );
      arrangementSuggestions.push(
        "Alternate establishing wides, mediums, and intimate closeups to create visual rhythm.",
      );
    }
    if (total >= 3 && new Set(specifiedScales).size < 2) {
      arrangementScore -= 25;
      arrangementFindings.push("Shot sequence uses fewer than two distinct shot scales.");
      arrangementSuggestions.push(
        "Combine at least two contrasting scales for stronger spatial storytelling.",
      );
    }
  }
  if (totalDurationSec > 15 && total >= 6 && !spec.singleViewStyle) {
    const hasCloseup = shots.some(({ shotRole }, index) => {
      const scale = scales[index];
      return (
        scale === "closeup" ||
        scale === "extreme_closeup" ||
        shotRole === "detail_insert" ||
        shotRole === "reaction_closeup"
      );
    });
    if (!hasCloseup) {
      arrangementScore -= 18;
      arrangementFindings.push("The sequence has no close-up shots or detail inserts.");
      arrangementSuggestions.push(
        "Interleave closeup or extreme_closeup detail inserts with wider shots.",
      );
    }
    const distinctSceneGroups = new Set(
      shots.map((shot) => nonEmpty(shot.sceneGroup)).filter(Boolean),
    ).size;
    if ((spec.storyBlueprint !== undefined || distinctSceneGroups > 0) && distinctSceneGroups < 2) {
      arrangementScore -= 12;
      arrangementFindings.push("The sequence uses fewer than two distinct scene groups.");
      arrangementSuggestions.push("Intercut at least two distinct scenes using sceneGroup.");
    }
  }
  const openingPlan = spec.openingPlan;
  if (spec.category === "music_video" || openingPlan !== undefined) {
    let nextStartSec = 0;
    const hasOpeningHook = shots.some((shot) => {
      const startSec = shot.startSec ?? nextStartSec;
      nextStartSec = startSec + (shot.durationSec ?? 0);
      return startSec < 3 && shot.beatIntent === "hook";
    });
    if (!hasOpeningHook) {
      arrangementScore -= 20;
      arrangementFindings.push("No shot starting before 3.0s declares a 'hook' beatIntent.");
      arrangementSuggestions.push("Tag a shot starting before 3.0s with beatIntent='hook'.");
    }
  } else if (total >= 3 && !shots.slice(0, 2).some((shot) => shot.beatIntent === "hook")) {
    arrangementScore -= 15;
    arrangementFindings.push("Opening shots do not declare a 'hook' beatIntent.");
    arrangementSuggestions.push(
      "Tag an opening visual hook in the first 1-2 shots to capture viewer attention.",
    );
  }
  if (openingPlan) {
    const fps = spec.fps ?? 24;
    const readableDeadline = Math.round(fps * 0.5);
    const beatDeadline = Math.round(fps * 1.5);
    const { firstReadableFrame, openingBeatHitFrame } = openingPlan;
    if (
      firstReadableFrame > readableDeadline ||
      (openingBeatHitFrame !== undefined && openingBeatHitFrame > beatDeadline)
    ) {
      arrangementScore -= 20;
      arrangementFindings.push("The opening focal subject or beat hit misses its frame deadline.");
      arrangementSuggestions.push(
        `Set firstReadableFrame to ${readableDeadline} or earlier and, if provided, openingBeatHitFrame to ${beatDeadline} or earlier.`,
      );
    }
  }
  const engineeringTitle = /\b\d{2,3}\s*bpm\b|扩散版|代码版|diffusion\s*v\d|render\s*test/i;
  if (
    openingPlan?.titlePolicy !== "none" &&
    [spec.title, shots[0]?.title, shots[0]?.subtitleText].some((value) =>
      engineeringTitle.test(value ?? ""),
    )
  ) {
    arrangementScore -= 15;
    arrangementFindings.push("A title or opening subtitle contains engineering metadata.");
    arrangementSuggestions.push("Remove tempo, version, and render labels from opening copy.");
  }
  const transitionRun = maxConsecutiveRun(shots.map((shot) => shot.handoff?.outgoingTransition));
  if (transitionRun.value && transitionRun.value !== "cut" && transitionRun.length >= 3) {
    arrangementScore -= 15;
    arrangementFindings.push(
      `${transitionRun.length} consecutive shots repeat transition '${transitionRun.value}'.`,
    );
    arrangementSuggestions.push(
      "Vary outgoing transitions and reserve stylized wipes/dissolves for deliberate scene shifts.",
    );
  }
  for (let i = 1; i < shots.length; i++) {
    const prev = shots[i - 1]!;
    const curr = shots[i]!;
    const prevScale = effectiveShotScale(prev);
    const currScale = effectiveShotScale(curr);
    const sameScene = prev.sceneGroup && curr.sceneGroup && prev.sceneGroup === curr.sceneGroup;
    const sameAngle =
      effectiveCameraAngle(prev) && effectiveCameraAngle(prev) === effectiveCameraAngle(curr);
    if (sameScene && sameAngle && prevScale && currScale && prevScale !== currScale) {
      arrangementScore -= 10;
      arrangementFindings.push(
        `Adjacent shots '${prev.id}' -> '${curr.id}' change scale at the same scene and angle (zoom-cut risk).`,
      );
      arrangementSuggestions.push(
        "Shift camera angle or move to a true extreme closeup/wide when cutting inside the same scene.",
      );
      break;
    }
  }
  if (
    total >= 2 &&
    shots
      .slice(0, -1)
      .every((shot) => !shot.handoff?.outgoingTransition && !nonEmpty(shot.handoff?.exitStateNote))
  ) {
    arrangementScore -= 10;
    arrangementFindings.push("All non-final shots lack handoff information for shot continuity.");
    arrangementSuggestions.push(
      "Set handoff.outgoingTransition or handoff.exitStateNote to show how shots connect.",
    );
  }
  const shotArrangement = makeDimension(
    "shot_arrangement",
    arrangementScore,
    arrangementFindings,
    arrangementSuggestions,
  );

  // 4. Pacing & rhythm
  const pacingFindings: string[] = [];
  const pacingSuggestions: string[] = [];
  let pacingScore = 100;
  if (totalDurationSec > 15 && total >= 6 && durations.length === total) {
    const longHolds = durations.filter((d) => d >= 4.0).length;
    const shortInserts = durations.filter((d) => d <= 2.5).length;
    if (longHolds > 0 && shortInserts === 0) {
      pacingScore -= 15;
      pacingFindings.push("The sequence uses long holds without short inserts.");
      pacingSuggestions.push(
        "Interleave 0.8–2.4s scene, detail, or close-up inserts between long holds.",
      );
    }
  }
  const distinctDurations = new Set(durations).size;
  if (total >= 5 && durations.length === total && distinctDurations === 1) {
    pacingScore -= 30;
    pacingFindings.push(`All ${total} shots share the identical duration (${durations[0]}s).`);
    pacingSuggestions.push(
      "Vary shot durations (shorter cuts for momentum, longer holds for focal revelations).",
    );
  } else if (durations.length === 0) {
    pacingScore -= 20;
    pacingFindings.push("Shots do not specify durations.");
    pacingSuggestions.push("Set durationSec on every shot to establish a deliberate edit cadence.");
  } else if (total >= 5 && durations.length === total && distinctDurations > 1) {
    const mean = durations.reduce((sum, duration) => sum + duration, 0) / total;
    const variance = durations.reduce((sum, duration) => sum + (duration - mean) ** 2, 0) / total;
    const cv = Math.sqrt(variance) / mean;
    if (mean > 0 && cv < 0.08 && !shots.some((shot) => (shot.beatEvents?.length ?? 0) > 0)) {
      pacingScore -= 20;
      pacingFindings.push(`Shot durations are near-uniform (CV ${(cv * 100).toFixed(1)}%).`);
      pacingSuggestions.push("Vary shot durations or specify beatEvents for deliberate beat sync.");
    }
  }
  const energies = shots.map((shot) => shot.energy);
  if (total >= 4 && new Set(energies).size === 1) {
    pacingScore -= 25;
    pacingFindings.push(`Energy stays completely flat at ${energies[0]}/5 across all shots.`);
    pacingSuggestions.push(
      "Shape an intentional energy curve (build, breathe/silence, peak/drop, and release).",
    );
  }
  const breathingIntents = new Set(["breathe", "silence", "freeze"]);
  if (
    total >= 6 &&
    !shots.some(
      (shot) =>
        shot.subtitlePolicy === "hidden" ||
        (shot.beatIntent !== undefined && breathingIntents.has(shot.beatIntent)),
    )
  ) {
    pacingScore -= 20;
    pacingFindings.push("Long sequence has no visual breathing or silence beat.");
    pacingSuggestions.push(
      "Insert at least one quiet visual hold (beatIntent='breathe'/'silence' or subtitlePolicy='hidden').",
    );
  }
  const longUnpaced = shots.filter(
    (shot) =>
      (shot.durationSec ?? 0) > 6 &&
      !effectiveCameraMove(shot) &&
      !(shot.beatIntent && breathingIntents.has(shot.beatIntent)),
  );
  if (longUnpaced.length > 0) {
    pacingScore -= 15;
    pacingFindings.push(
      `${longUnpaced.length} shot(s) exceed 6s without a cameraMove or deliberate breathing beat.`,
    );
    pacingSuggestions.push(
      "Split long holds into distinct beats or add an internal cameraMove ramp.",
    );
  }
  const pacingRhythm = makeDimension(
    "pacing_rhythm",
    pacingScore,
    pacingFindings,
    pacingSuggestions,
  );

  // 5. Camera angles
  const angleFindings: string[] = [];
  const angleSuggestions: string[] = [];
  let angleScore = 100;
  const anglePalette =
    "eye_level, low_angle, high_angle, over_shoulder, birds_eye, top_down, first_person_pov, back_silhouette, worms_eye, dutch";
  const angles = shots.map(effectiveCameraAngle);
  const specifiedAngles = angles.filter(Boolean);
  if (total >= 3 && specifiedAngles.length === 0) {
    angleScore -= 45;
    angleFindings.push("No shots specify cameraAngle.");
    angleSuggestions.push(`Vary cameraAngle (${anglePalette}).`);
  } else {
    const angleRun = maxConsecutiveRun(angles);
    if (angleRun.length >= 3) {
      angleScore -= 35;
      angleFindings.push(
        `${angleRun.length} consecutive shots repeat cameraAngle '${angleRun.value}'.`,
      );
      angleSuggestions.push(
        `Change perspective between consecutive cuts using cameraAngle (${anglePalette}).`,
      );
    }
    if (total >= 3 && new Set(specifiedAngles).size < 2 && !spec.singleViewStyle) {
      angleScore -= 30;
      angleFindings.push("Sequence uses fewer than two distinct camera angles.");
      angleSuggestions.push(
        `Add contrasting perspectives across key scenes using cameraAngle (${anglePalette}).`,
      );
    }
  }
  const moves = shots.map(effectiveCameraMove);
  const specifiedMoves = moves.filter(Boolean);
  const moveRun = maxConsecutiveRun(moves);
  if (specifiedMoves.length === 0) {
    angleScore -= 25;
    angleFindings.push("No shots specify cameraMove.");
    angleSuggestions.push("Assign intentional cameraMove directives per shot.");
  } else if (moveRun.length >= 4) {
    angleScore -= 20;
    angleFindings.push(`${moveRun.length} consecutive shots repeat cameraMove '${moveRun.value}'.`);
    angleSuggestions.push(
      "Alternate static holds with motivated push, dolly, pan, orbit, or crane moves.",
    );
  }
  const withOptics = shots.filter(
    (shot) =>
      shot.cameraDirection?.lensMm !== undefined ||
      shot.cameraDirection?.depthOfField !== undefined ||
      Boolean(
        nonEmpty(shot.cameraDirection?.focusTarget) || nonEmpty(shot.sceneDetail?.opticalLook),
      ),
  ).length;
  if (withOptics < total) {
    angleScore -= 15 * ((total - withOptics) / total);
    angleFindings.push(
      `${total - withOptics}/${total} shots lack optical cues (lensMm, depthOfField, or focusTarget).`,
    );
    angleSuggestions.push(
      "Specify lensMm, depthOfField, and focusTarget in cameraDirection to sharpen visual perspective.",
    );
  }
  const cameraAngles = makeDimension("camera_angles", angleScore, angleFindings, angleSuggestions);

  // 6. Reference isolation
  const refFindings: string[] = [];
  const refSuggestions: string[] = [];
  let refScore = 100;
  const issues = lintPromptSpec(spec, { bible });
  for (const issue of issues) {
    if (issue.code === "CONFLICTING_REFERENCE_ROLES") {
      refScore -= 40;
      refFindings.push(issue.message);
      refSuggestions.push(issue.suggestedFix);
    } else if (issue.code === "BARE_IMAGE_INDEX_SHORTHAND") {
      refScore -= 15;
      refFindings.push(issue.message);
      refSuggestions.push(issue.suggestedFix);
    }
  }
  const allRefs = [...spec.references, ...shots.flatMap((shot) => shot.references)];
  const hasStyleOrLayoutRef = allRefs.some(
    (ref) => ref.role === "style_reference" || ref.role === "layout_skeleton",
  );
  if (
    hasStyleOrLayoutRef &&
    !hasAntiLeakageClause([spec.sceneLock, ...shots.map((s) => s.action)].filter(Boolean).join(" "))
  ) {
    // Only suggest softly unless explicit conflict exists; compiler adds anti-leakage automatically.
    refSuggestions.push(
      "Include explicit anti-leakage instructions when borrowing from style_reference or layout_skeleton.",
    );
  }
  let hasExemptCodeMotion = false;
  for (const shot of shots) {
    const isCodeMotionShot =
      shot.visualDriver === "code_only" ||
      shot.visualDriver === "code_motion" ||
      (spec.productionTrack === "code_motion" &&
        !shot.visualDriver.startsWith("diffusion_") &&
        shot.visualDriver !== "reference_guided_code");
    if (
      isCodeMotionShot &&
      (options.allowCodeOnlyExemption || spec.productionTrack === "code_motion")
    ) {
      hasExemptCodeMotion = true;
      continue;
    }
    const roles = new Set(shot.references.map((ref) => ref.role));
    if (shot.visualDriver === "diffusion_i2v" && !roles.has("first_frame")) {
      refScore -= 70 / total;
      refFindings.push(
        `Diffusion shot '${shot.id}' (diffusion_i2v) is missing a first_frame reference.`,
      );
      refSuggestions.push(`Bind a locked 'first_frame' reference image to shot '${shot.id}'.`);
    } else if (
      shot.visualDriver === "diffusion_first_last" &&
      (!roles.has("first_frame") || !roles.has("last_frame"))
    ) {
      refScore -= 70 / total;
      refFindings.push(
        `Diffusion shot '${shot.id}' (diffusion_first_last) must bind both first_frame and last_frame.`,
      );
      refSuggestions.push(
        `Provide both 'first_frame' and 'last_frame' reference roles for shot '${shot.id}'.`,
      );
    } else if (
      options.requirePerSceneReference &&
      shot.visualDriver !== "diffusion_t2v" &&
      shot.references.length === 0
    ) {
      refScore -= 40 / total;
      refFindings.push(`Shot '${shot.id}' has no scene reference image bound.`);
      refSuggestions.push(
        `Attach a scene reference image to shot '${shot.id}', or set productionTrack='code_motion' / visualDriver='code_motion' for pure procedural motion.`,
      );
    }
  }
  if (hasExemptCodeMotion && !bible?.motionDesignBible) {
    refSuggestions.push(
      "Define bible.motionDesignBible (designLanguage, colorRoles, typographySystem, motionPhysics, signatureMotifs) to lock cohesive pure-code motion design without raster task references.",
    );
  }
  const referenceIsolation = makeDimension(
    "reference_isolation",
    refScore,
    refFindings,
    refSuggestions,
  );

  return [
    sceneRichness,
    colorRichness,
    shotArrangement,
    pacingRhythm,
    cameraAngles,
    referenceIsolation,
  ];
}

function evaluateNonVideoReferenceIsolation(
  spec: Exclude<PromptSpecInput, VideoPromptSpec>,
  bible: ProjectBible | undefined,
  textCorpus: string,
  issues = lintPromptSpec(spec, { bible }),
): EnrichmentDimensionScore {
  const refFindings: string[] = [];
  const refSuggestions: string[] = [];
  let refScore = spec.references.length > 0 ? 100 : 85;
  for (const issue of issues) {
    if (issue.code === "CONFLICTING_REFERENCE_ROLES") {
      refScore -= 40;
      refFindings.push(issue.message);
      refSuggestions.push(issue.suggestedFix);
    } else if (issue.code === "MODELING_MISSING_REFERENCE_ANCHORS") {
      refScore -= 25;
      refFindings.push(issue.message);
      refSuggestions.push(issue.suggestedFix);
    } else if (issue.code === "BARE_IMAGE_INDEX_SHORTHAND") {
      refScore -= 15;
      refFindings.push(issue.message);
      refSuggestions.push(issue.suggestedFix);
    } else if (issue.code === "UNSUPPORTED_REFERENCE_ROLE") {
      refScore -= 15;
      refFindings.push(issue.message);
      refSuggestions.push(issue.suggestedFix);
    }
  }
  if (spec.references.length === 0) {
    if (!issues.some((issue) => issue.code === "MODELING_MISSING_REFERENCE_ANCHORS")) {
      refSuggestions.push(
        "Optionally bind role-isolated references (style_reference, layout_skeleton, prop_sheet, or texture_anchor) when targeting a specific look.",
      );
    }
  } else {
    const hasStyleOrLayoutRef = spec.references.some(
      (ref) => ref.role === "style_reference" || ref.role === "layout_skeleton",
    );
    if (hasStyleOrLayoutRef && !hasAntiLeakageClause(textCorpus)) {
      refSuggestions.push(
        "Include explicit anti-leakage instructions when borrowing traits from style_reference or layout_skeleton.",
      );
    }
  }
  return makeDimension("reference_isolation", refScore, refFindings, refSuggestions);
}

function evaluateImageDimensions(
  spec: ImagePromptSpec,
  bible: ProjectBible | undefined,
): EnrichmentDimensionScore[] {
  const subjectLen = nonEmpty(spec.subjectTruth)?.length ?? 0;
  const styleDir = nonEmpty(spec.styleDirection);
  const layoutIntent = nonEmpty(spec.layoutIntent);
  const safeZones = spec.safeZoneIntents ?? [];
  const hasAspect = Boolean(nonEmpty(spec.aspectRatio));
  const hasBibleMedium = Boolean(nonEmpty(bible?.worldMedium) || nonEmpty(bible?.lightingAndLens));
  const hasBiblePalette =
    (bible?.palette?.length ?? 0) > 0 || Object.keys(bible?.semanticColorPairs ?? {}).length > 0;
  const microSurface = nonEmpty(spec.microSurface) ?? nonEmpty(bible?.microSurface);
  const lightingArchitecture =
    nonEmpty(spec.lightingArchitecture) ?? nonEmpty(bible?.lightingArchitecture);
  const opticalLook = nonEmpty(spec.opticalLook) ?? nonEmpty(bible?.opticalLook);
  const valueGrouping = nonEmpty(spec.valueGrouping);
  const hasAntiDrift = hasAntiDriftGuardrails(spec, bible);
  const hasNegatives = spec.negatives.some((entry) => Boolean(nonEmpty(entry))) || hasAntiDrift;

  // 1. Scene richness (subject truth, materials/medium, guardrails)
  const sceneFindings: string[] = [];
  const sceneSuggestions: string[] = [];
  const hasCraftInProse = hasDeepSurfaceOrOpticalCraft([spec.subjectTruth, styleDir].join(" "));
  let sceneScore = 0;
  if (subjectLen >= 80) sceneScore += 30;
  else if (subjectLen >= 40) sceneScore += 20;
  else if (subjectLen >= 20) sceneScore += 15;
  if (subjectLen < 40) {
    sceneFindings.push(
      "subjectTruth is too brief to anchor concrete form, materials, lighting, and setting.",
    );
    sceneSuggestions.push(
      "Expand subjectTruth with concrete subject geometry, tactile materials, lighting direction, and environmental details.",
    );
  }
  if (styleDir && styleDir.length >= 24) {
    sceneScore += 25;
  } else if (styleDir || hasBibleMedium) {
    sceneScore += 15;
  } else {
    sceneFindings.push(
      "Image spec lacks visual medium or surface treatment (styleDirection or bible.worldMedium).",
    );
    sceneSuggestions.push(
      "Populate styleDirection or ProjectBible worldMedium and lightingAndLens cues.",
    );
  }
  if (hasAntiDrift) sceneScore += 10;
  else if (hasNegatives) sceneScore += 5;
  if (microSurface) sceneScore += 15;
  else if (hasCraftInProse) sceneScore += 10;
  if (lightingArchitecture) sceneScore += 5;
  if (opticalLook) sceneScore += 5;
  if (valueGrouping) sceneScore += 5;
  if (!hasCraftInProse && !microSurface && !lightingArchitecture && !opticalLook) {
    sceneFindings.push(
      "Image direction lacks tactile surface, lighting architecture, and optical craft.",
    );
    sceneSuggestions.push(
      "Describe a material-specific finish or imperfection in microSurface, the key and fill setup in lightingArchitecture, and focus falloff or highlight response in opticalLook.",
    );
    if (!valueGrouping) {
      sceneSuggestions.push(
        "Use valueGrouping to separate the subject, background, and reserved copy space by value.",
      );
    }
  }
  if (!hasAntiDrift) {
    sceneFindings.push("No style-specific anti-drift guardrails are declared.");
    sceneSuggestions.push(
      "Add antiDriftNegatives for unwanted finishes, lighting artifacts, or reference leakage.",
    );
  }
  if (
    nonEmpty(spec.title) ||
    (bible?.entityLedger?.length ?? 0) > 0 ||
    (bible?.recurringSymbols?.length ?? 0) > 0
  ) {
    sceneScore += 10;
  }

  // 2. Color richness (palette, lighting mood, color direction)
  const colorFindings: string[] = [];
  const colorSuggestions: string[] = [];
  let colorScore = 0;
  if (hasBiblePalette) {
    colorScore += 35;
  } else if (lightingArchitecture || (styleDir && IMAGE_COLOR_OR_LIGHT_RE.test(styleDir))) {
    colorScore += 25;
  } else {
    colorFindings.push("No color palette, semanticColorPairs, or tonal lighting cues specified.");
    colorSuggestions.push(
      "Define bible.palette / semanticColorPairs or specify concrete palette and lighting mood in styleDirection.",
    );
  }
  if (lightingArchitecture || valueGrouping) {
    colorScore += lightingArchitecture && valueGrouping ? 40 : 30;
  } else if (nonEmpty(bible?.accentRule) || nonEmpty(bible?.lightingAndLens)) {
    colorScore += 25;
  } else if (styleDir) {
    colorScore += styleDir.length >= 24 ? 25 : 15;
  } else {
    colorFindings.push("Missing styleDirection or accent/lighting strategy.");
    colorSuggestions.push(
      "Set lightingArchitecture and valueGrouping to control the key, accent contrast, and silhouette separation.",
    );
  }
  if (
    opticalLook ||
    nonEmpty(bible?.accentRule) ||
    nonEmpty(bible?.lightingAndLens) ||
    spec.references.some((r) => r.role === "style_reference" || r.role === "texture_anchor")
  ) {
    colorScore += 20;
  }
  if ((bible?.colorScript?.length ?? 0) > 0 || hasNegatives) {
    colorScore += 15;
  }

  // 3. Shot arrangement (composition, safe zones, aspect ratio, text policy)
  const arrangementFindings: string[] = [];
  const arrangementSuggestions: string[] = [];
  let arrangementScore = 0;
  if (layoutIntent && layoutIntent.length >= 20) arrangementScore += 40;
  else if (layoutIntent) arrangementScore += 25;
  else {
    arrangementFindings.push("Missing layoutIntent for subject placement and focal balance.");
    arrangementSuggestions.push(
      "Specify layoutIntent describing focal anchor, foreground/background balance, and visual flow.",
    );
  }
  const isNoTextFullBleed = spec.textPolicy === "no_text_in_image" && !spec.seriesQuota;
  if (safeZones.length >= 1) {
    arrangementScore += 30;
  } else if (isNoTextFullBleed && layoutIntent && (valueGrouping || opticalLook)) {
    // Full-bleed text-free illustrations anchor focal hierarchy via layoutIntent + valueGrouping/opticalLook.
    arrangementScore += 30;
  } else {
    arrangementFindings.push("No safeZoneIntents defined for negative space or clean margins.");
    arrangementSuggestions.push(
      "Add at least one safeZoneIntent reserving calm negative space for breathing room or copy.",
    );
  }
  if (hasAspect) {
    arrangementScore += 15;
  } else {
    arrangementFindings.push("Missing aspectRatio for frame geometry.");
    arrangementSuggestions.push("Set aspectRatio (e.g. 16:9, 4:5, 1:1) to lock frame composition.");
  }
  if (spec.textPolicy === "allow_exact_copy") {
    if (spec.exactCopy?.some((line) => line.trim())) {
      arrangementScore += 15;
    } else {
      arrangementFindings.push("textPolicy is allow_exact_copy but exactCopy is empty.");
      arrangementSuggestions.push(
        "Supply exactCopy strings or switch textPolicy to no_text_in_image.",
      );
    }
  } else if (layoutIntent || safeZones.length > 0 || hasNegatives) {
    arrangementScore += 15;
  }

  // 4. Pacing & rhythm (series quota variation OR single-still visual hierarchy)
  const pacingFindings: string[] = [];
  const pacingSuggestions: string[] = [];
  let pacingScore = 0;
  if (spec.seriesQuota) {
    const q = spec.seriesQuota;
    pacingScore += 40;
    const scaleSum = (q.closeups ?? 0) + (q.mediums ?? 0) + (q.wides ?? 0);
    if (scaleSum > 0 && scaleSum <= q.count) {
      pacingScore += 30;
    } else if (scaleSum > q.count) {
      pacingFindings.push("seriesQuota scale counts exceed total series count.");
      pacingSuggestions.push(
        "Ensure closeups + mediums + wides does not exceed seriesQuota.count.",
      );
    } else {
      pacingFindings.push("seriesQuota omits closeups/mediums/wides framing distribution.");
      pacingSuggestions.push(
        "Distribute closeups, mediums, and wides across seriesQuota for visual variety.",
      );
    }
    if ((q.canaryPages?.length ?? 0) > 0 || q.maxSimilarPoses <= 2) pacingScore += 20;
    if (spec.references.length > 0 || safeZones.length > 0) pacingScore += 10;
  } else {
    if (layoutIntent && layoutIntent.length >= 16) pacingScore += 30;
    if (safeZones.length >= 1) {
      pacingScore += 25;
    } else if (isNoTextFullBleed && (valueGrouping || opticalLook)) {
      pacingScore += 25;
    }
    if (subjectLen >= 40) pacingScore += 20;
    if (styleDir || (bible?.colorScript?.length ?? 0) > 0) pacingScore += 15;
    if (hasAntiDrift || hasNegatives) pacingScore += 10;
    if (pacingScore < DIMENSION_PASS_SCORE) {
      pacingFindings.push(
        "Image spec lacks visual hierarchy, negative-space balance, or seriesQuota cadence.",
      );
      pacingSuggestions.push(
        "Pair layoutIntent with safeZoneIntents for single-frame focal rhythm, or add seriesQuota for multi-image sets.",
      );
    }
  }

  // 5. Camera angles (aspect geometry, framing intent, optical/perspective cues)
  const angleFindings: string[] = [];
  const angleSuggestions: string[] = [];
  let angleScore = 0;
  if (hasAspect) angleScore += 30;
  else {
    angleFindings.push("No aspectRatio specified to establish frame geometry.");
    angleSuggestions.push("Provide aspectRatio so framing proportions are deterministic.");
  }
  if (layoutIntent) angleScore += 30;
  else {
    angleFindings.push("No framing or composition intent specified.");
    angleSuggestions.push("Describe camera placement and subject framing in layoutIntent.");
  }
  const framingCorpus = [spec.subjectTruth, styleDir, layoutIntent, bible?.lightingAndLens]
    .filter(Boolean)
    .join(" ");
  if (
    opticalLook ||
    IMAGE_OPTICS_OR_ANGLE_RE.test(framingCorpus) ||
    nonEmpty(bible?.lightingAndLens) ||
    (spec.seriesQuota &&
      ((spec.seriesQuota.closeups ?? 0) > 0 ||
        (spec.seriesQuota.mediums ?? 0) > 0 ||
        (spec.seriesQuota.wides ?? 0) > 0))
  ) {
    angleScore += 25;
  } else {
    angleFindings.push(
      "No explicit camera perspective, framing scale, or lens/depth-of-field cues.",
    );
    angleSuggestions.push(
      "Add perspective, lens focal length, or depth-of-field cues in styleDirection, layoutIntent, or bible.lightingAndLens.",
    );
  }
  if (
    safeZones.length > 0 ||
    spec.references.some((r) => r.role === "layout_skeleton" || r.role === "edit_target")
  ) {
    angleScore += 15;
  }

  const refCorpus = [spec.subjectTruth, styleDir, layoutIntent].filter(Boolean).join(" ");
  return [
    makeDimension("scene_richness", sceneScore, sceneFindings, sceneSuggestions),
    makeDimension("color_richness", colorScore, colorFindings, colorSuggestions),
    makeDimension(
      "shot_arrangement",
      arrangementScore,
      arrangementFindings,
      arrangementSuggestions,
    ),
    makeDimension("pacing_rhythm", pacingScore, pacingFindings, pacingSuggestions),
    makeDimension("camera_angles", angleScore, angleFindings, angleSuggestions),
    evaluateNonVideoReferenceIsolation(spec, bible, refCorpus),
  ];
}

function evaluateModelingDimensions(
  spec: ModelingPromptSpec,
  bible: ProjectBible | undefined,
): EnrichmentDimensionScore[] {
  const subjectLen = nonEmpty(spec.subjectTruth)?.length ?? 0;
  const proportions = nonEmpty(spec.proportions);
  const lightingMood = nonEmpty(spec.lightingMood);
  const lookdevLighting = nonEmpty(spec.lookdevLighting);
  const silhouetteAndCraft = nonEmpty(spec.silhouetteAndCraft);
  const pbrMaterialSpecs = spec.pbrMaterialSpecs ?? [];
  const antiDriftNegatives = [
    ...(spec.antiDriftNegatives ?? []),
    ...(bible?.antiDriftNegatives ?? []),
  ];
  const hasScale = Boolean(spec.dimensionsMm || proportions);
  const hasEngineeringBudget = spec.toleranceMm !== undefined || spec.polycountBudget !== undefined;
  const materialCorpus = [...spec.materials, ...pbrMaterialSpecs, spec.subjectTruth].join(" ");
  const hasDeepPbr = pbrMaterialSpecs.length > 0 || PBR_MATERIAL_CUE_RE.test(materialCorpus);
  const lightingCorpus = [lightingMood, lookdevLighting, bible?.lightingAndLens]
    .filter(Boolean)
    .join(" ");
  const hasDeepLookdev = Boolean(lookdevLighting) || LOOKDEV_LIGHTING_CUE_RE.test(lightingCorpus);

  // 1. Scene richness (purpose mode, silhouette/bevel/seam craft, concrete PBR materials, physical scale)
  const sceneFindings: string[] = [];
  const sceneSuggestions: string[] = [];
  let sceneScore = 0;
  if (subjectLen >= 60) sceneScore += 25;
  else if (subjectLen >= 24) sceneScore += 15;
  else {
    sceneFindings.push(
      "Modeling subjectTruth is too brief to define silhouette, joints, and geometric features.",
    );
    sceneSuggestions.push(
      "Describe primary/secondary/tertiary silhouette, seams, bevels, and functional components in subjectTruth or silhouetteAndCraft.",
    );
  }
  if (silhouetteAndCraft || spec.purposeMode) {
    sceneScore += 15;
  } else {
    sceneFindings.push("Modeling spec omits purposeMode and silhouetteAndCraft detailing.");
    sceneSuggestions.push(
      "Set purposeMode (cad_precision, hero_prop_asset, or 3d_scene_env) and specify bevel radii, seams, and silhouette hierarchy in silhouetteAndCraft.",
    );
  }
  if (hasDeepPbr && (pbrMaterialSpecs.length >= 1 || spec.materials.length >= 2)) {
    sceneScore += 35;
  } else if (spec.materials.length >= 2) {
    sceneScore += 20;
    sceneFindings.push(
      "Modeling materials list only generic surface names without PBR roughness, metalness, IOR, SSS, or wear parameters.",
    );
    sceneSuggestions.push(
      "Populate pbrMaterialSpecs with concrete roughness ranges, metalness/IOR/SSS, noise bump scale, and edge wear to prevent uniform plastic sheen.",
    );
  } else if (spec.materials.length === 1) {
    sceneScore += 12;
    sceneSuggestions.push(
      "Specify secondary/accent PBR materials with roughness, metalness, and micro-wear parameters.",
    );
  } else {
    sceneFindings.push("Modeling spec has no surface material definitions.");
    sceneSuggestions.push(
      "Specify concrete PBR materials and finishes (e.g. brushed brass roughness 0.25-0.38, matte ceramic, ribbed glass IOR 1.52).",
    );
  }
  if (hasScale) sceneScore += 15;
  else {
    sceneFindings.push("Modeling spec has no physical scale anchor (dimensionsMm or proportions).");
    sceneSuggestions.push("Add dimensionsMm ([width, depth, height]) or relative proportions.");
  }
  if (hasEngineeringBudget || antiDriftNegatives.length > 0 || spec.negatives.length > 0) {
    sceneScore += 10;
  }
  if (!hasDeepPbr && !silhouetteAndCraft) {
    sceneScore = Math.min(sceneScore, 75);
  }

  // 2. Color richness (lookdev lighting, AgX/HDRI/three-point setup, PBR contrast, anti-drift guardrails)
  const colorFindings: string[] = [];
  const colorSuggestions: string[] = [];
  let colorScore = 0;
  if (hasDeepLookdev) {
    colorScore += 45;
  } else if (lightingMood && lightingMood.length >= 16) {
    colorScore += 30;
    colorFindings.push(
      "Lookdev lighting lacks explicit AgX/Filmic color management, HDRI/three-point ratio, or ground contact shadow guidance.",
    );
    colorSuggestions.push(
      "Populate lookdevLighting with Blender AgX contrast look, HDRI/three-point key-fill-rim ratio, and grounded contact shadows.",
    );
  } else if (lightingMood) {
    colorScore += 20;
    colorFindings.push(
      "Studio lightingMood is too generic to guide lookdev shading and material readability.",
    );
    colorSuggestions.push(
      "Expand lookdevLighting (e.g. AgX Medium High Contrast, three-point key/rim ratio, soft ground contact shadow).",
    );
  } else {
    colorFindings.push("Missing lightingMood and lookdevLighting for showcase shading.");
    colorSuggestions.push(
      "Define lookdevLighting (AgX color management, soft three-point key/rim, grounded contact shadow).",
    );
  }
  if (hasDeepPbr) colorScore += 30;
  else if (spec.materials.length >= 2) colorScore += 18;
  else if (spec.materials.length === 1) colorScore += 10;
  else {
    colorFindings.push("No material finish contrast defined across parts.");
    colorSuggestions.push("Contrast roughness, metalness, and color finish across distinct parts.");
  }
  if (
    antiDriftNegatives.length > 0 ||
    (bible?.palette?.length ?? 0) > 0 ||
    nonEmpty(bible?.lightingAndLens) ||
    spec.references.some((r) => r.role === "texture_anchor" || r.role === "style_reference")
  ) {
    colorScore += 25;
  } else {
    if (lightingMood && spec.materials.length >= 2) colorScore += 10;
    colorSuggestions.push(
      "Add antiDriftNegatives (e.g. uniform plastic specular, inverted normals, floating shadowless base) to guard lookdev fidelity.",
    );
  }
  if (!hasDeepLookdev && !hasDeepPbr) {
    colorScore = Math.min(colorScore, 75);
  }

  // 3. Shot arrangement (physical dimensions, proportions, tolerances & topology budget)
  const arrangementFindings: string[] = [];
  const arrangementSuggestions: string[] = [];
  let arrangementScore = 0;
  if (spec.dimensionsMm && proportions) {
    arrangementScore += 60;
  } else if (spec.dimensionsMm) {
    arrangementScore += 40;
    arrangementSuggestions.push(
      "Add proportions notes alongside dimensionsMm to clarify part-to-part ratios.",
    );
  } else if (proportions) {
    arrangementScore += 30;
    arrangementSuggestions.push("Provide exact bounding dimensionsMm ([width, depth, height]).");
  } else {
    arrangementFindings.push("Neither dimensionsMm nor proportions are specified.");
    arrangementSuggestions.push(
      "Specify physical dimensionsMm and proportional ratios for deterministic modeling.",
    );
  }
  if (spec.toleranceMm !== undefined && spec.polycountBudget !== undefined) {
    arrangementScore += 30;
  } else if (hasEngineeringBudget) {
    arrangementScore += 20;
  } else {
    arrangementFindings.push("No toleranceMm or polycountBudget engineering constraint specified.");
    arrangementSuggestions.push(
      "Set toleranceMm (for CAD/print) and/or polycountBudget (for real-time/showcase meshes).",
    );
  }
  if (
    hasScale &&
    (spec.watertight || spec.structureKind !== "assembly" || spec.views.includes("exploded"))
  ) {
    arrangementScore += 10;
  }

  // 4. Pacing & rhythm (turnaround view sequence & inspection coverage)
  const pacingFindings: string[] = [];
  const pacingSuggestions: string[] = [];
  let pacingScore = 0;
  const distinctViews = new Set(spec.views);
  if (distinctViews.size >= 4) pacingScore += 55;
  else if (distinctViews.size === 3) pacingScore += 45;
  else if (distinctViews.size === 2) pacingScore += 30;
  else if (distinctViews.size === 1) pacingScore += 15;
  else {
    pacingFindings.push("Modeling spec defines zero inspection views.");
    pacingSuggestions.push(
      "Add multi-angle views (front, side, top, three_quarter, or exploded for assemblies).",
    );
  }
  const hasOrtho = ["front", "side", "back", "top"].some((v) =>
    distinctViews.has(v as ModelingPromptSpec["views"][number]),
  );
  const hasHero = distinctViews.has("three_quarter") || distinctViews.has("exploded");
  if (hasOrtho && hasHero) {
    pacingScore += 25;
  } else if (distinctViews.size > 0) {
    pacingFindings.push(
      "View set lacks both orthographic blueprint views and a hero three_quarter/exploded view.",
    );
    pacingSuggestions.push(
      "Combine orthographic views (front/side/top) with a three_quarter showcase angle.",
    );
  }
  if (hasEngineeringBudget || spec.negatives.length > 0) pacingScore += 20;

  // 5. Camera angles (multi-view orthographic + showcase camera coverage)
  const angleFindings: string[] = [];
  const angleSuggestions: string[] = [];
  let angleScore = 0;
  if (distinctViews.size >= 3) angleScore += 60;
  else if (distinctViews.size === 2) angleScore += 45;
  else if (distinctViews.size === 1) {
    angleScore += 20;
    angleFindings.push(
      "Only one modeling view is specified; silhouette and backfaces cannot be inspected.",
    );
    angleSuggestions.push("Add at least two additional views (e.g. side, top, and three_quarter).");
  } else {
    angleFindings.push("No camera views are specified for 3D inspection or showcase.");
    angleSuggestions.push("Declare orthographic and three_quarter views in spec.views.");
  }
  if (hasHero) angleScore += 20;
  if (lightingMood || nonEmpty(bible?.lightingAndLens)) angleScore += 20;
  else {
    angleFindings.push("Missing lookdev lighting or camera framing cues.");
    angleSuggestions.push(
      "Specify lightingMood or bible.lightingAndLens for showcase presentation.",
    );
  }

  const issues = lintPromptSpec(spec, { bible });
  for (const issue of issues) {
    switch (issue.code) {
      case "MODELING_ORGANIC_PROCEDURAL_RISK":
        sceneScore -= 8;
        sceneFindings.push(issue.message);
        sceneSuggestions.push(issue.suggestedFix);
        break;
      case "MODELING_DELIVERY_MODALITY_MISMATCH":
        pacingScore -= 20;
        pacingFindings.push(issue.message);
        pacingSuggestions.push(issue.suggestedFix);
        break;
      case "MODELING_EXCESSIVE_DOF_BLUR_RISK":
        angleScore -= 15;
        angleFindings.push(issue.message);
        angleSuggestions.push(issue.suggestedFix);
        break;
      case "MODELING_REALTIME_BAKE_REQUIRED":
        colorScore -= 8;
        colorFindings.push(issue.message);
        colorSuggestions.push(issue.suggestedFix);
        break;
    }
  }

  const refCorpus = [spec.subjectTruth, proportions, lightingMood].filter(Boolean).join(" ");
  return [
    makeDimension("scene_richness", sceneScore, sceneFindings, sceneSuggestions),
    makeDimension("color_richness", colorScore, colorFindings, colorSuggestions),
    makeDimension(
      "shot_arrangement",
      arrangementScore,
      arrangementFindings,
      arrangementSuggestions,
    ),
    makeDimension("pacing_rhythm", pacingScore, pacingFindings, pacingSuggestions),
    makeDimension("camera_angles", angleScore, angleFindings, angleSuggestions),
    evaluateNonVideoReferenceIsolation(spec, bible, refCorpus, issues),
  ];
}

function evaluateGameDimensions(
  spec: GamePromptSpec,
  bible: ProjectBible | undefined,
): EnrichmentDimensionScore[] {
  const coreLoopLen = nonEmpty(spec.coreLoop)?.length ?? 0;
  const genre = nonEmpty(spec.genre);
  const artDirection = nonEmpty(spec.artDirection);
  const targetEngineId = nonEmpty(spec.targetEngineId);
  const figureGround = nonEmpty(spec.figureGroundReadability);
  const numericEconomy = spec.numericEconomy ?? [];
  const cameraViewport = nonEmpty(spec.cameraViewportSpec);
  const antiDriftNegatives = [
    ...(spec.antiDriftNegatives ?? []),
    ...(bible?.antiDriftNegatives ?? []),
  ];
  const hasDualTrackVerification =
    spec.verificationCriteria.some((c) => /headless|logic|script|boot/i.test(c)) &&
    spec.verificationCriteria.some((c) => /visual|screenshot|capture|render|hud|frame/i.test(c));

  // 1. Scene richness (core loop depth, numeric economy, entities, genre & engine grounding)
  const sceneFindings: string[] = [];
  const sceneSuggestions: string[] = [];
  let sceneScore = 0;
  if (coreLoopLen >= 40) sceneScore += 25;
  else if (coreLoopLen >= 20) sceneScore += 15;
  else {
    sceneFindings.push("coreLoop is too brief to define moment-to-moment gameplay mechanics.");
    sceneSuggestions.push(
      "Expand coreLoop with player action, immediate feedback, challenge escalation, and reward cycle.",
    );
  }
  if (numericEconomy.length >= 2) {
    sceneScore += 15;
  } else if (numericEconomy.length === 1) {
    sceneScore += 8;
    sceneSuggestions.push(
      "Add more numericEconomy tuning anchors (movement speed, cooldowns, i-frames, difficulty curve).",
    );
  } else {
    sceneFindings.push("Game spec omits numericEconomy tuning ranges.");
    sceneSuggestions.push(
      "Populate numericEconomy with concrete speed, cooldown, invulnerability frame, and escalation ranges.",
    );
  }
  if (spec.entities.length >= 3) sceneScore += 30;
  else if (spec.entities.length >= 1) {
    sceneScore += 18;
    sceneSuggestions.push(
      "List additional actors, hazards, collectibles, or interactive props in entities.",
    );
  } else {
    sceneFindings.push("Game spec lists no entities.");
    sceneSuggestions.push(
      "List key actors, hazards, collectibles, and interactive world entities.",
    );
  }
  if (genre) sceneScore += 15;
  else {
    sceneFindings.push("Game spec omits genre.");
    sceneSuggestions.push(
      "Specify genre (e.g. 2D top-down action, puzzle platformer, isometric tactics).",
    );
  }
  if (targetEngineId || artDirection || nonEmpty(bible?.worldMedium)) sceneScore += 15;
  else {
    sceneSuggestions.push("Specify targetEngineId and artDirection to ground implementation.");
  }

  // 2. Color richness (art direction, figure-ground readability, audio cues, anti-drift guardrails)
  const colorFindings: string[] = [];
  const colorSuggestions: string[] = [];
  let colorScore = 0;
  if (figureGround) {
    colorScore += 35;
  } else if (artDirection && artDirection.length >= 24) {
    colorScore += 25;
    colorFindings.push(
      "Missing dedicated figureGroundReadability contract separating low-saturation backdrop from hazards, interactables, and HUD.",
    );
    colorSuggestions.push(
      "Populate figureGroundReadability specifying background luminance suppression, hazard silhouette contrast, and HUD safe zones.",
    );
  } else if (artDirection) {
    colorScore += 15;
    colorSuggestions.push(
      "Expand artDirection and figureGroundReadability with silhouette contrast and HUD hierarchy.",
    );
  } else {
    colorFindings.push("Missing artDirection and figureGroundReadability for visual clarity.");
    colorSuggestions.push(
      "Define artDirection and figureGroundReadability specifying backdrop contrast, interactive silhouettes, and HUD legibility.",
    );
  }
  if (artDirection && artDirection.length >= 20) colorScore += 20;
  if (spec.audioCues.length >= 2) colorScore += 20;
  else if (spec.audioCues.length === 1) colorScore += 12;
  else {
    colorFindings.push("No audioCues defined for gameplay feedback or ambience.");
    colorSuggestions.push(
      "Add audioCues for player actions, impacts, pickups, and state transitions.",
    );
  }
  if (
    antiDriftNegatives.length > 0 ||
    (bible?.palette?.length ?? 0) > 0 ||
    Object.keys(bible?.semanticColorPairs ?? {}).length > 0 ||
    spec.references.length > 0 ||
    spec.gameFeel.length >= 2
  ) {
    colorScore += 15;
  }
  if (antiDriftNegatives.length > 0 || spec.negatives.length > 0 || nonEmpty(bible?.soundPalette)) {
    colorScore += 10;
  } else {
    colorSuggestions.push(
      "Add antiDriftNegatives (e.g. noisy competing backdrop, hitbox-visual mismatch, HUD blocking center playfield).",
    );
  }

  // 3. Shot arrangement (controls, win conditions, dual-track verification criteria)
  const arrangementFindings: string[] = [];
  const arrangementSuggestions: string[] = [];
  let arrangementScore = 0;
  if (spec.playerControls.length >= 2) arrangementScore += 35;
  else if (spec.playerControls.length === 1) arrangementScore += 20;
  else {
    arrangementFindings.push("No playerControls defined.");
    arrangementSuggestions.push("Define concrete input bindings and movement/action controls.");
  }
  if (spec.winConditions.length >= 1) arrangementScore += 30;
  else {
    arrangementFindings.push("No winConditions or failure states defined.");
    arrangementSuggestions.push("Specify explicit winConditions and round completion/loss rules.");
  }
  if (hasDualTrackVerification) {
    arrangementScore += 35;
  } else if (spec.verificationCriteria.length >= 1) {
    arrangementScore += 22;
    arrangementSuggestions.push(
      "Cover both headless logic checks (boot/input/win-loss) and graphical screenshot capture states in verificationCriteria.",
    );
  } else {
    arrangementFindings.push(
      "No verificationCriteria defined for headless logic and graphical visual verification.",
    );
    arrangementSuggestions.push(
      "Add observable verificationCriteria covering headless boot/loop/win-loss and graphical HUD/readability captures.",
    );
  }

  // 4. Pacing & rhythm (level progression, game feel / juice, audio feedback)
  const pacingFindings: string[] = [];
  const pacingSuggestions: string[] = [];
  let pacingScore = 0;
  if (spec.levels.length >= 2) pacingScore += 35;
  else if (spec.levels.length === 1) pacingScore += 22;
  else {
    pacingFindings.push("No levels or progression stages defined.");
    pacingSuggestions.push("Outline level stages, waves, or difficulty ramp in spec.levels.");
  }
  if (spec.gameFeel.length >= 2) pacingScore += 40;
  else if (spec.gameFeel.length === 1) pacingScore += 22;
  else {
    pacingFindings.push("No gameFeel / juice feedback cues specified.");
    pacingSuggestions.push(
      "Specify tactile gameFeel cues such as input buffer, coyote time, hitstop, screen shake, hit flashes, and particles.",
    );
  }
  if (numericEconomy.length >= 1) pacingScore += 10;
  if (spec.audioCues.length >= 1) pacingScore += 15;
  else {
    pacingSuggestions.push("Pair level beats and gameFeel moments with reactive audioCues.");
  }

  // 5. Camera angles (cameraViewportSpec, playable perspective, spatial entities, arenas)
  const angleFindings: string[] = [];
  const angleSuggestions: string[] = [];
  let angleScore = 0;
  const cameraCorpus = [
    cameraViewport,
    genre,
    artDirection,
    spec.coreLoop,
    ...spec.levels,
    bible?.lightingAndLens,
  ]
    .filter(Boolean)
    .join(" ");
  if (cameraViewport) {
    angleScore += 40;
  } else if (GAME_CAMERA_OR_VIEW_RE.test(cameraCorpus) || nonEmpty(bible?.lightingAndLens)) {
    angleScore += 25;
    angleSuggestions.push(
      "Populate cameraViewportSpec with viewport zoom, follow smoothing/deadzone, look-ahead offset, and arena bounds.",
    );
  } else {
    angleFindings.push("No playable camera perspective or viewport framing specified.");
    angleSuggestions.push(
      "Declare cameraViewportSpec (perspective, zoom, deadzone/smoothing, look-ahead, and world bounds).",
    );
  }
  if (spec.entities.length >= 2) angleScore += 25;
  else if (spec.entities.length === 1) angleScore += 15;
  else {
    angleFindings.push("No spatial entities specified to anchor playfield framing.");
    angleSuggestions.push("List player, hazards, and environmental landmarks in spec.entities.");
  }
  if (spec.levels.length >= 1) angleScore += 20;
  else {
    angleFindings.push("No level arenas or spatial stages specified.");
    angleSuggestions.push("Describe at least one playable stage layout in spec.levels.");
  }
  if (spec.playerControls.length >= 1 && (artDirection || targetEngineId)) angleScore += 15;

  const refCorpus = [spec.coreLoop, artDirection, figureGround, genre].filter(Boolean).join(" ");
  return [
    makeDimension("scene_richness", sceneScore, sceneFindings, sceneSuggestions),
    makeDimension("color_richness", colorScore, colorFindings, colorSuggestions),
    makeDimension(
      "shot_arrangement",
      arrangementScore,
      arrangementFindings,
      arrangementSuggestions,
    ),
    makeDimension("pacing_rhythm", pacingScore, pacingFindings, pacingSuggestions),
    makeDimension("camera_angles", angleScore, angleFindings, angleSuggestions),
    evaluateNonVideoReferenceIsolation(spec, bible, refCorpus),
  ];
}

function evaluateNonVideoDimensions(
  spec: Exclude<PromptSpecInput, VideoPromptSpec>,
  bible: ProjectBible | undefined,
): EnrichmentDimensionScore[] {
  if (spec.domain === "image") return evaluateImageDimensions(spec, bible);
  if (spec.domain === "modeling") return evaluateModelingDimensions(spec, bible);
  return evaluateGameDimensions(spec, bible);
}

export function createNeutralStyleBaseline(): ProjectBible {
  return ProjectBibleSchema.parse({ genreGrammar: [] });
}

export function evaluateMetaPromptEnrichment(
  spec: PromptSpecInput,
  bible?: ProjectBible,
  options: EnrichmentEvaluationOptions = {},
): EnrichmentAuditReport {
  const parsedSpec = PromptSpecInputSchema.parse(spec);
  const parsedBible = bible ? ProjectBibleSchema.parse(bible) : undefined;
  const requirePerSceneReference = options.requirePerSceneReference ?? true;
  const allowCodeOnlyExemption = options.allowCodeOnlyExemption ?? true;

  const dimensions =
    parsedSpec.domain === "video"
      ? evaluateVideoDimensions(parsedSpec, parsedBible, {
          requirePerSceneReference,
          allowCodeOnlyExemption,
        })
      : evaluateNonVideoDimensions(parsedSpec, parsedBible);

  const scores = dimensions.map((row) => row.score);
  const overallScore = clampScore(scores.reduce((sum, score) => sum + score, 0) / scores.length);
  const passed =
    overallScore >= DIMENSION_PASS_SCORE && Math.min(...scores) >= DIMENSION_HARD_FLOOR;

  return EnrichmentAuditReportSchema.parse({
    domain: parsedSpec.domain,
    overallScore,
    passed,
    neutralStyleApplied: true,
    dimensions,
    createdAt: options.now ?? new Date().toISOString(),
  });
}

export function evaluatePromptGate(
  audit: EnrichmentAuditReport,
  options: { mode?: PromptGateMode; minOverallScore?: number; minDimensionScore?: number } = {},
): PromptGateVerdict {
  const {
    mode = "strict",
    minOverallScore = DIMENSION_PASS_SCORE,
    minDimensionScore = DIMENSION_HARD_FLOOR,
  } = options;
  const { overallScore, dimensions } = audit;
  const blockingDimensions: EnrichmentDimension[] = [];
  const blockers: string[] = [];
  if (overallScore < minOverallScore) {
    blockers.push(`Overall score ${overallScore} is below the minimum of ${minOverallScore}.`);
  }
  for (const { dimension, score, findings } of dimensions) {
    if (score >= minDimensionScore) continue;
    blockingDimensions.push(dimension);
    const reason = `${dimension} scored ${score}, below the minimum of ${minDimensionScore}.`;
    blockers.push(findings[0] ? `${reason} ${findings[0]}` : reason);
  }
  return PromptGateVerdictSchema.parse({
    mode,
    passed: overallScore >= minOverallScore && blockingDimensions.length === 0,
    overallScore,
    minOverallScore,
    minDimensionScore,
    blockingDimensions,
    blockers,
  });
}

function extractPreservedUserConstraints(brief: MetaPromptBrief): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const cleaned = safeTruncate(raw.replace(/\s+/g, " ").trim(), 300);
    if (!cleaned || cleaned.length < 2) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key) || out.length >= 24) return;
    seen.add(key);
    out.push(cleaned);
  };

  for (const item of brief.preservedConstraints ?? []) {
    push(item);
  }
  if (brief.totalDurationSec !== undefined) {
    push(`Target duration: ${brief.totalDurationSec}s`);
  }
  if (brief.aspectRatio) {
    push(`Aspect ratio: ${brief.aspectRatio}`);
  }
  if (brief.fps !== undefined) {
    push(`Frame rate: ${brief.fps}fps`);
  }
  if (brief.sceneCountHint !== undefined) {
    push(`Scene count hint: ${brief.sceneCountHint}`);
  }

  const combined = [brief.userMetaPrompt, brief.userStyleNotes].filter(Boolean).join("\n");
  // Extract quoted verbatim copy (Chinese & English quotes)
  for (const match of combined.matchAll(/「([^」]{1,160})」|“([^”]{1,160})”|"([^"]{2,160})"/g)) {
    const quoted = (match[1] ?? match[2] ?? match[3])?.trim();
    if (quoted) push(`Mandatory verbatim copy: "${quoted}"`);
  }

  // Split into natural clauses to preserve explicit prohibitions, must-haves, and user style directives
  const clauses = combined
    .split(/[。！？；;\r\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 4);
  for (const clause of clauses) {
    if (PROHIBITION_CLAUSE_RE.test(clause)) {
      push(`Prohibition: ${clause}`);
    } else if (/必须|严格保留|保留|主角|固定|锁定|竖屏|横屏|\d+:\d+|\d+秒|\d+fps/i.test(clause)) {
      push(clause);
    }
  }
  return out;
}

/**
 * Evaluates user prompt clarity across 6 orthogonal bilingual dimensions so neither
 * detailed natural-language prompts are wrongly rejected nor thin 2-word prompts bypass
 * Phase 1 ideation, while extracting verbatim user constraints to prevent truncation.
 */
export function assessPromptEntryClarity(brief: MetaPromptBrief): PromptEntryAssessment {
  const parsedBrief = MetaPromptBriefSchema.parse(brief);
  const styleNotes = nonEmpty(parsedBrief.userStyleNotes) ?? "";
  const fullText = [parsedBrief.userMetaPrompt, styleNotes].filter(Boolean).join("\n");

  const strippedForSubject = parsedBrief.userMetaPrompt
    .replace(GENERIC_FILLER_STRIP_RE, " ")
    .replace(/[\s，,。！!？?、：:；;（）()【】[\]「」“”"'-]+/g, " ")
    .trim();
  const hasSubject = strippedForSubject.length >= 6;

  const styleMatches = fullText.match(CONCRETE_STYLE_CUE_RE) ?? [];
  const distinctStyleCues = new Set(styleMatches.map((m) => m.toLowerCase())).size;
  const hasVisualAesthetic = distinctStyleCues >= 1;

  const hasColorOrLight =
    COLOR_AND_LIGHT_CLARITY_RE.test(fullText) || DEEP_SURFACE_OR_OPTICAL_CRAFT_RE.test(fullText);

  const hasCameraOrComp =
    CAMERA_AND_COMP_CLARITY_RE.test(fullText) ||
    (parsedBrief.targetDomain === "game" && GAME_CAMERA_OR_VIEW_RE.test(fullText));

  const hasStructureOrPacing =
    STRUCTURE_AND_PACING_CLARITY_RE.test(fullText) ||
    (parsedBrief.targetDomain === "modeling" && MODELING_STRUCTURE_AND_VIEW_RE.test(fullText)) ||
    (parsedBrief.targetDomain === "game" && GAME_STRUCTURE_AND_LOOP_RE.test(fullText)) ||
    parsedBrief.totalDurationSec !== undefined ||
    parsedBrief.sceneCountHint !== undefined;

  const hasConstraintsOrDelivery =
    DELIVERY_AND_CONSTRAINTS_CLARITY_RE.test(fullText) ||
    (parsedBrief.targetDomain === "modeling" &&
      MODELING_DELIVERY_AND_CONSTRAINTS_RE.test(fullText)) ||
    (parsedBrief.targetDomain === "game" && GAME_DELIVERY_AND_CONSTRAINTS_RE.test(fullText)) ||
    Boolean(parsedBrief.aspectRatio) ||
    parsedBrief.fps !== undefined ||
    (parsedBrief.preservedConstraints?.length ?? 0) > 0;

  const checks: Array<[EntryClarityDimension, boolean]> = [
    ["subject_and_core", hasSubject],
    ["visual_aesthetic", hasVisualAesthetic],
    ["color_and_lighting", hasColorOrLight],
    ["camera_and_composition", hasCameraOrComp],
    ["structure_and_pacing", hasStructureOrPacing],
    ["constraints_and_delivery", hasConstraintsOrDelivery],
  ];
  const specifiedDimensions = checks.filter(([, ok]) => ok).map(([dim]) => dim);
  const missingDimensions = checks.filter(([, ok]) => !ok).map(([dim]) => dim);
  const preservedUserConstraints = extractPreservedUserConstraints(parsedBrief);
  const clarityScore = clampScore(
    (specifiedDimensions.length / EntryClarityDimensionSchema.options.length) * 100,
  );

  const styleNotesHaveSubstance =
    styleNotes.length >= 24 &&
    (CONCRETE_STYLE_CUE_TEST_RE.test(styleNotes) ||
      COLOR_AND_LIGHT_CLARITY_RE.test(styleNotes) ||
      CAMERA_AND_COMP_CLARITY_RE.test(styleNotes) ||
      DEEP_SURFACE_OR_OPTICAL_CRAFT_RE.test(styleNotes) ||
      PROHIBITION_CLAUSE_RE.test(styleNotes) ||
      /Locked direction/i.test(styleNotes));

  let recommendedMode: PromptEntryAssessment["recommendedMode"];
  let rationale: string;

  if (parsedBrief.entryMode === "direct_refine") {
    recommendedMode = "direct_refine";
    rationale =
      "Caller explicitly selected direct_refine; preserving user specifications verbatim.";
  } else if (parsedBrief.entryMode === "open_ideation") {
    recommendedMode = "open_ideation";
    rationale = "Caller explicitly selected open_ideation for 3–4 broad creative directions.";
  } else if (parsedBrief.entryMode === "guided_ideation") {
    recommendedMode = "guided_ideation";
    rationale = `Caller selected guided_ideation; locking ${preservedUserConstraints.length} user constraint(s) while enriching missing dimensions [${missingDimensions.join(", ")}].`;
  } else if (parsedBrief.entryMode === "ideation_then_refine") {
    recommendedMode =
      preservedUserConstraints.length > 0 || specifiedDimensions.length >= 2
        ? "guided_ideation"
        : "open_ideation";
    rationale = `Caller selected ideation_then_refine (${recommendedMode}); ${specifiedDimensions.length}/6 dimensions specified.`;
  } else if (styleNotesHaveSubstance) {
    recommendedMode = "direct_refine";
    rationale =
      "User supplied substantive style/craft notes; routing directly to direct_refine without altering user aesthetic.";
  } else if (
    hasVisualAesthetic &&
    hasSubject &&
    (specifiedDimensions.length >= 4 ||
      (specifiedDimensions.length >= 3 &&
        (hasColorOrLight || hasCameraOrComp || hasStructureOrPacing)))
  ) {
    recommendedMode = "direct_refine";
    rationale = `Prompt specifies ${specifiedDimensions.length}/6 clarity dimensions [${specifiedDimensions.join(", ")}] including concrete subject and aesthetic cues; routing to direct_refine.`;
  } else if (preservedUserConstraints.length > 0 || specifiedDimensions.length >= 2) {
    recommendedMode = "guided_ideation";
    rationale = `Prompt defines ${specifiedDimensions.length}/6 dimensions [${specifiedDimensions.join(", ")}] with ${preservedUserConstraints.length} locked constraint(s) but leaves [${missingDimensions.join(", ")}] open; routing to guided_ideation (3–4 anchored proposals).`;
  } else {
    recommendedMode = "open_ideation";
    rationale = `Prompt is broadly open (${specifiedDimensions.length}/6 dimensions specified); routing to open_ideation (3–4 distinct proposals).`;
  }

  return PromptEntryAssessmentSchema.parse({
    recommendedMode,
    effectiveEntryMode:
      recommendedMode === "direct_refine" ? "direct_refine" : "ideation_then_refine",
    clarityScore,
    specifiedDimensions,
    missingDimensions,
    preservedUserConstraints,
    rationale,
  });
}

function buildDomainExpansionChecklist(
  parsedBrief: MetaPromptBrief,
  assessment: PromptEntryAssessment,
): {
  systemChecklist: string[];
  requiredShotFields: string[];
} {
  const isMedia = parsedBrief.targetDomain === "video" || parsedBrief.targetDomain === "image";
  const optionCountLabel = isMedia ? "3-4" : "3-6";
  const entryRule =
    assessment.recommendedMode === "direct_refine"
      ? "Direct refinement mode (style-neutral default · prompt-driven): no preset style is injected; lock the user's concrete prompt content and aesthetic cues verbatim and execute through this domain's full workflow, deepening physical micro-surface, lighting architecture, optical/motion or engineering craft, antiDriftNegatives, and engine-routed executionTokens without overriding the user's chosen look."
      : assessment.recommendedMode === "guided_ideation"
        ? `Guided ideation mode (${optionCountLabel} anchored options · style-neutral default): preserve ALL locked user prompt constraints verbatim in userIntentAnchor & preservedUserConstraints (${assessment.preservedUserConstraints.slice(0, 4).join(" | ") || "keep every concrete user requirement"}), inject zero unrequested house style, and enrich ONLY missing dimensions [${assessment.missingDimensions.join(", ")}] across ${optionCountLabel} distinct options${isMedia ? " (each with visualWorld, lookAndCraft, cinematography, audioDirection, and roleModelPlan)" : ""}.`
        : `Two-phase entry (open ideation -> refine · style-neutral default): keep domain defaults strictly style-neutral during ideation (${optionCountLabel} distinct options${isMedia ? ", each enriched with userIntentAnchor, visualWorld, lookAndCraft, cinematography, audioDirection, and roleModelPlan" : ""}) until the user selects a direction, then execute that locked direction end-to-end through this domain's workflow.`;

  if (parsedBrief.targetDomain === "image") {
    return {
      systemChecklist: [
        entryRule,
        "Scene & micro-surface richness: expand subjectTruth with concrete form, macro/micro surface texture and aging imperfections (microSurface), lighting architecture (key/fill/rim, color temp contrast, gobo/atmosphere), opticalLook (rolloff, grain, halation, vignette), and targeted antiDriftNegatives.",
        "Color & tone richness: define dominant palette, accent hierarchy, and lighting mood via ProjectBible or styleDirection.",
        "Composition, value grouping & safe zones: declare aspectRatio, layoutIntent, valueGrouping (3-value focal anchor), safeZoneIntents for negative space or copy, and explicit textPolicy.",
        "Series cadence & visual hierarchy: for multi-image series populate seriesQuota (count, closeups, mediums, wides, maxSimilarPoses, canaryPages); for single stills balance focal mass against calm negative space.",
        "Camera perspective & optics: specify concrete viewpoint, framing scale, and lens or depth-of-field cues without bare image-index shorthands.",
        "Reference isolation: isolate supplied reference roles with explicit anti-leakage wording and split engine tokens without bloating diffusion prompts.",
      ],
      requiredShotFields: [
        "subjectTruth",
        "styleDirection",
        "microSurface",
        "lightingArchitecture",
        "opticalLook",
        "valueGrouping",
        "aspectRatio",
        "layoutIntent",
        "safeZoneIntents",
        "textPolicy",
        "antiDriftNegatives",
        "negatives",
        "references",
      ],
    };
  }

  if (parsedBrief.targetDomain === "modeling") {
    return {
      systemChecklist: [
        entryRule,
        "Purpose & silhouette craft: set purposeMode (cad_precision, hero_prop_asset, or 3d_scene_env), structureKind, and primary/secondary/tertiary silhouette, bevel radii, and seam craftsmanship in silhouetteAndCraft.",
        "PBR material & micro-wear depth: populate pbrMaterialSpecs with explicit roughness ranges, metalness, IOR/SSS, noise bump scale, and edge wear instead of bare generic material nouns.",
        "Lookdev lighting & color management: specify lookdevLighting with Blender AgX contrast look, HDRI/three-point key-rim ratio, and grounded contact shadows.",
        "Dimensions, watertight & polycount budgets: specify physical dimensionsMm ([width, depth, height]), proportions, watertight/toleranceMm, and polycountBudget.",
        "Delivery & asset route: set targetDelivery to the requested medium and choose an assetRoute that supports the required geometry and reference fidelity.",
        "Motion & export: define animationPlan for animated delivery, clayVsRenderSpec for comparison passes, and bakePolicy for real-time GLB materials that need baked PBR textures.",
        "Turnaround & inspection angles: combine orthographic blueprint views (front/side/top) with a hero three_quarter/exploded angle and antiDriftNegatives (no uniform plastic sheen, inverted normals, or floating shadowless bases).",
        "Reference isolation: isolate blueprint, prop_sheet, texture_anchor, and style_reference roles cleanly with explicit anti-leakage wording.",
      ],
      requiredShotFields: [
        "purposeMode",
        "targetDelivery",
        "assetRoute",
        "subjectTruth",
        "structureKind",
        "silhouetteAndCraft",
        "dimensionsMm",
        "proportions",
        "materials",
        "pbrMaterialSpecs",
        "views",
        "watertight",
        "lightingMood",
        "lookdevLighting",
        "polycountBudget",
        "antiDriftNegatives",
        "references",
      ],
    };
  }

  if (parsedBrief.targetDomain === "game") {
    return {
      systemChecklist: [
        entryRule,
        "Core loop & numeric economy: expand coreLoop with player action/feedback/risk-reward loop, enumerate entities, and specify numericEconomy tuning ranges (speed, cooldowns, i-frames, difficulty curve).",
        "Figure-ground readability & audio: define artDirection and figureGroundReadability (low-saturation backdrop, high-contrast interactive/hazard silhouettes, HUD safe zones) plus reactive audioCues and antiDriftNegatives.",
        "Controls, win structure & dual-track verification: define playerControls, winConditions, and verificationCriteria covering BOTH headless logic assertions and graphical capture checks.",
        "Progression & Game Feel / Juice: specify levels alongside tactile gameFeel cues (input buffer, coyote time, hitstop, screen shake, hit flash, particles).",
        "Playable camera & viewport contract: declare cameraViewportSpec (perspective, zoom, deadzone/smoothing, look-ahead offset, and world bounds).",
        "Reference isolation: isolate art, palette, prop_sheet, and layout references cleanly with explicit anti-leakage wording.",
      ],
      requiredShotFields: [
        "coreLoop",
        "genre",
        "artDirection",
        "figureGroundReadability",
        "numericEconomy",
        "cameraViewportSpec",
        "playerControls",
        "gameFeel",
        "levels",
        "entities",
        "audioCues",
        "winConditions",
        "verificationCriteria",
        "targetEngineId",
        "antiDriftNegatives",
        "references",
      ],
    };
  }

  return {
    systemChecklist: [
      entryRule,
      "Scene, micro-surface & optical richness: expand each scene with fg/mg/bg depth layers, tactile materials + microSurface imperfections, lightingArchitecture (key/fill/rim, color temp clash, practical lights, gobo, atmosphere), opticalLook (AgX/Filmic rolloff, grain, halation), and valueGrouping.",
      "Color richness: establish a cohesive palette and semanticColorPairs, multi-act colorScript shifts, per-shot colorDirection, and style-locked antiDriftNegatives.",
      "Shot arrangement: alternate shot scales, open with an intentional hook beat, vary transitions, avoid zoom-cuts, and fill handoff continuity notes.",
      "Pacing, rhythm & motion texture: vary durations and 1-5 energy curves, insert breathing beats, and define temporal craft (stepOnFrames cadence, spring weight/overshoot, secondary motion, parallax ratios).",
      "Camera angles: vary cameraAngle and cameraMove across adjacent shots, adding lensMm, depthOfField, and focusTarget cues.",
      parsedBrief.requirePerSceneReference
        ? parsedBrief.allowCodeOnlyExemption
          ? "Reference isolation: attach role-isolated scene references (first_frame / last_frame / tension_keyframe for diffusion shots); exempt pure UI/data/procedural shots explicitly marked visualDriver='code_only'."
          : "Reference isolation: attach role-isolated scene references to every shot with explicit anti-leakage wording."
        : "Reference isolation: keep any supplied reference roles strictly isolated with explicit anti-leakage wording.",
    ],
    requiredShotFields: [
      "sceneDetail",
      "colorDirection",
      "cameraDirection",
      "shotScale",
      "cameraAngle",
      "cameraMove",
      "durationSec",
      "beatIntent",
      "energy",
      "references",
    ],
  };
}

export function buildMetaPromptExpansionContract(
  brief: MetaPromptBrief,
): MetaPromptExpansionContract {
  const parsedBrief = MetaPromptBriefSchema.parse(brief);
  const userStyleNotes = nonEmpty(parsedBrief.userStyleNotes);
  const entryAssessment = assessPromptEntryClarity(parsedBrief);
  const entryMode = entryAssessment.effectiveEntryMode;
  const workflowTier = evaluateWorkflowTier({
    domain: parsedBrief.targetDomain,
    entryAssessment,
    targetDurationSec: parsedBrief.totalDurationSec,
    shotCount: parsedBrief.sceneCountHint,
    ...(parsedBrief.targetDomain === "game" && parsedBrief.sceneCountHint !== undefined
      ? { targetFileCount: parsedBrief.sceneCountHint }
      : {}),
  });
  const isMedia = parsedBrief.targetDomain === "video" || parsedBrief.targetDomain === "image";
  const proposalCountRange: [3, 4] | [3, 6] = isMedia ? [3, 4] : [3, 6];
  const { systemChecklist, requiredShotFields } = buildDomainExpansionChecklist(
    parsedBrief,
    entryAssessment,
  );

  const targetSchemaHints: Record<string, unknown> =
    parsedBrief.targetDomain === "video"
      ? {
          domain: parsedBrief.targetDomain,
          entryMode,
          recommendedIdeationMode: entryAssessment.recommendedMode,
          proposalCountRange,
          metaPrompt: parsedBrief.userMetaPrompt,
          ...(userStyleNotes ? { userStyleNotes } : {}),
          ...(entryAssessment.preservedUserConstraints.length > 0
            ? { preservedUserConstraints: entryAssessment.preservedUserConstraints }
            : {}),
          sceneCountHint: parsedBrief.sceneCountHint,
          totalDurationSec: parsedBrief.totalDurationSec,
          aspectRatio: parsedBrief.aspectRatio,
          fps: parsedBrief.fps,
          requirePerSceneReference: parsedBrief.requirePerSceneReference,
          allowCodeOnlyExemption: parsedBrief.allowCodeOnlyExemption,
          requiredShotFields,
        }
      : {
          domain: parsedBrief.targetDomain,
          entryMode,
          recommendedIdeationMode: entryAssessment.recommendedMode,
          proposalCountRange,
          metaPrompt: parsedBrief.userMetaPrompt,
          ...(userStyleNotes ? { userStyleNotes } : {}),
          ...(entryAssessment.preservedUserConstraints.length > 0
            ? { preservedUserConstraints: entryAssessment.preservedUserConstraints }
            : {}),
          ...(parsedBrief.aspectRatio ? { aspectRatio: parsedBrief.aspectRatio } : {}),
          ...(parsedBrief.audience ? { audience: parsedBrief.audience } : {}),
          requiredShotFields,
        };

  return {
    neutralBaseline: true,
    entryMode,
    entryAssessment,
    workflowTier,
    recommendedIdeationMode: entryAssessment.recommendedMode,
    proposalCountRange,
    preservedUserConstraints: entryAssessment.preservedUserConstraints,
    appliedStyleOrigin: userStyleNotes
      ? "user_style_notes"
      : entryAssessment.recommendedMode === "direct_refine"
        ? "user_prompt"
        : "neutral_baseline",
    ...(userStyleNotes ? { userStyleNotes } : {}),
    requiredDimensions: [...EnrichmentDimensionSchema.options],
    systemChecklist,
    targetSchemaHints,
  };
}
