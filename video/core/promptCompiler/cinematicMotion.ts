import fs from "node:fs";
import path from "node:path";
import type {
  CinematicMotionBlueprint,
  CinematicShotSegment,
  CinematicStyleSkinId,
  ImpactMacroId,
  PromptLintIssue,
  StyleBible,
  TargetModelMode,
} from "../../contracts/promptBlueprint.js";
import { resolveContainedPath } from "../paths.js";
import type { PromptCompilerContext, SubCompilerOutput } from "./types.js";

const PROMPT_LIMIT = 8000;
const NEGATIVE_LIMIT = 2500;
const PACK_DIR = "presets/prompt-packs/cinematic-motion";
const SECTION_GLOBAL = "【第一板块·全局设定】";
const SECTION_SEGMENTS = "【第二板块·分镜脚本】";
const SECTION_NEGATIVES = "【第三板块·定向负面提示词】";
const SECTION_SEPARATOR = "\n\n";
const SEGMENT_SEPARATOR = "\n\n";
const NEGATIVE_SEPARATOR = "；";

interface ImpactMacroEntry {
  id: string;
  label: string;
  hitStopFrames: [number, number];
  whiteFlashFrames: number;
  timeFreezeSec: number;
  baseMechanics: string;
}

interface ImpactSkinEntry {
  id: string;
  label: string;
  globalRenderTone: string;
  paletteGuidance: string;
  macroRenderings: Record<string, string>;
  skinNegatives: string[];
}

interface ImpactMacroPack {
  macros: Partial<Record<ImpactMacroId, ImpactMacroEntry>>;
  skins: Partial<Record<CinematicStyleSkinId, ImpactSkinEntry>>;
}

interface CameraDefaults {
  lens: string;
  shutter: string;
  lag: string;
  microBreath: string;
  offFrameRecovery: string;
}

interface CameraAndPhysicsPack {
  cameraDefaults: CameraDefaults;
  biomechanics: Record<string, string>;
  environmentFeedbackCatalog: Record<string, string>;
  internalTransitions: Record<string, string>;
  baseVideoNegatives: string[];
}

interface SafetyProtocolEntry {
  id: string;
  name: string;
  directive: string;
  negatives: string[];
}

type SafetyProtocolPack = Record<string, SafetyProtocolEntry>;

interface TensionPatternPhase {
  range: string;
  pace: string;
  instruction: string;
}

interface TensionPatternEntry {
  id: string;
  name: string;
  durationSec: number;
  cameraLockRule: string;
  phases: TensionPatternPhase[];
  transitionExit: string;
}

type TensionPatternPack = Record<string, TensionPatternEntry>;

interface CinematicMotionPacks {
  impact: ImpactMacroPack;
  camera: CameraAndPhysicsPack;
  safety: SafetyProtocolPack;
  tension: TensionPatternPack;
}

interface SegmentParts {
  skeletonLength: number;
  header: string;
  cameraRule: string;
  actionAndImpact: string;
  environmentFeedback: string;
}

interface PromptTextSource {
  field: string;
  text: string;
}

const packCache = new Map<string, CinematicMotionPacks>();

function readPackJson<T>(repoRoot: string, filename: string): T {
  const relativePath = `${PACK_DIR}/${filename}`;
  const filePath = resolveContainedPath(repoRoot, relativePath);
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cinematic motion prompt pack '${relativePath}' must contain a JSON object.`);
  }
  return parsed as T;
}

function loadPacks(repoRoot: string): CinematicMotionPacks {
  const cacheKey = path.resolve(repoRoot);
  const cached = packCache.get(cacheKey);
  if (cached) return cached;

  const packs: CinematicMotionPacks = {
    impact: readPackJson<ImpactMacroPack>(repoRoot, "impact-macros.json"),
    camera: readPackJson<CameraAndPhysicsPack>(repoRoot, "camera-and-physics.json"),
    safety: readPackJson<SafetyProtocolPack>(repoRoot, "safety-protocols.json"),
    tension: readPackJson<TensionPatternPack>(repoRoot, "tension-i2v-patterns.json"),
  };
  if (!packs.impact.macros || !packs.impact.skins) {
    throw new Error("impact-macros.json must define both 'macros' and 'skins'.");
  }
  if (!Array.isArray(packs.camera.baseVideoNegatives)) {
    throw new Error("camera-and-physics.json must define 'baseVideoNegatives' as an array.");
  }
  packCache.set(cacheKey, packs);
  return packs;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed : undefined;
}

function pushLabeled(lines: string[], label: string, value: string | undefined): void {
  const trimmed = nonEmpty(value);
  if (trimmed) lines.push(`${label}：${trimmed}`);
}

function dedupeStrings(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const cleaned = value?.replace(/\s+/g, " ").trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase().replace(/[。.;；]+$/u, "");
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

function safeSlice(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  let end = maxLength;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return text.slice(0, Math.max(0, end));
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 0) return "";
  if (maxLength === 1) return "…";
  return `${safeSlice(text, maxLength - 1).trimEnd()}…`;
}

function joinWithinLimit(items: readonly string[], separator: string, maxLength: number): string {
  let result = "";
  for (const item of items) {
    if (!item) continue;
    const candidate = result ? `${result}${separator}${item}` : item;
    if (candidate.length <= maxLength) {
      result = candidate;
      continue;
    }
    if (!result) result = safeSlice(item, maxLength);
  }
  return result;
}

/** Distributes a character budget across text slots, filling shorter slots first. */
function allocateCaps(lengths: readonly number[], budget: number): number[] {
  const caps = lengths.map(() => 0);
  let remaining = Math.max(0, Math.floor(budget));

  while (remaining > 0) {
    const active: number[] = [];
    for (let index = 0; index < lengths.length; index += 1) {
      if ((caps[index] ?? 0) < (lengths[index] ?? 0)) active.push(index);
    }
    if (active.length === 0) break;

    const share = Math.max(1, Math.floor(remaining / active.length));
    let progressed = false;
    for (const index of active) {
      if (remaining <= 0) break;
      const need = (lengths[index] ?? 0) - (caps[index] ?? 0);
      if (need <= 0) continue;
      const give = Math.min(need, share, remaining);
      caps[index] = (caps[index] ?? 0) + give;
      remaining -= give;
      progressed = true;
    }
    if (!progressed) break;
  }
  return caps;
}

function styleBibleLines(styleBible: StyleBible | undefined): string[] {
  if (!styleBible) return [];
  const lines: string[] = [];
  const palette = (styleBible.palette ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (palette.length > 0) lines.push(`风格圣经·色板：${palette.join("、")}`);
  pushLabeled(lines, "风格圣经·点缀规则", styleBible.accentRule);
  pushLabeled(lines, "风格圣经·光照与镜头", styleBible.lightingAndLens);
  pushLabeled(lines, "风格圣经·补充说明", styleBible.notes);
  return lines;
}

function entityBoundaryLines(
  blueprint: CinematicMotionBlueprint,
  styleBible: StyleBible | undefined,
): string[] {
  const lines: string[] = [];
  for (const boundary of blueprint.entityBoundaries ?? []) {
    const triggers = (boundary.allowedTriggerSources ?? [])
      .map((entry) => entry.trim())
      .filter(Boolean);
    const triggerText =
      triggers.length > 0 ? triggers.join("、") : "仅限接触点、碰撞与场景物理触发，禁止无来源常驻";
    const mix =
      nonEmpty(boundary.effectMix) ??
      (boundary.noBodyEffects
        ? "仅接触瞬间的碰撞粒子/尘雾反馈，身体表面零常驻特效"
        : "按分镜允许的附着特效，但仍须服务动作与受击反馈");
    const note = nonEmpty(boundary.notes);
    lines.push(
      `- ${boundary.label}（${boundary.id}）：全身无常驻特效：${
        boundary.noBodyEffects ? "是" : "否"
      }；允许触发源：${triggerText}；特效配比：${mix}${note ? `；备注：${note}` : ""}`,
    );
  }

  for (const truth of styleBible?.entityTruths ?? []) {
    const forbidden = (truth.forbiddenEffects ?? []).map((entry) => entry.trim()).filter(Boolean);
    lines.push(
      `- ${truth.id}：全身无常驻特效：是；实体真值：${truth.description}；允许触发源：仅分镜中的接触、碰撞或环境物理触发；特效配比：仅接触点瞬时环境碰撞反馈；禁止附着：${
        forbidden.length > 0 ? forbidden.join("、") : "无（仍禁止常驻发光与悬浮特效）"
      }`,
    );
  }
  return lines;
}

function modelAdaptationNote(mode: TargetModelMode): string | undefined {
  if (mode === "first_last_frame") {
    return "目标模型适配【first_last_frame】：参考图角色映射为 first_frame=起始构图锚点、last_frame=目标结束构图锚点、tension_keyframe=中段慢动作张力顶点构图参考；其余角色只补充身份、材质与风格，不得覆盖首尾帧。所有描述必须使用去编号的具体视觉属性（主体外观、服装、姿态、场景、光源、构图与空间关系），禁止仅以“图+数字”或纯序号指代参考图。";
  }
  if (mode === "single_i2v") {
    return "目标模型适配【single_i2v】：参考图角色映射为 first_frame=唯一起始画面锚点、tension_keyframe=可选的中段慢动作顶点构图参考、last_frame（若提供）=末段趋势终点而非硬切终点；其余角色只作身份与风格补充。所有动作必须写成去编号的具体视觉描述（主体的外观、服装、姿态、环境与光线如何变化），禁止仅以“图+数字”或纯序号指代参考图。";
  }
  return undefined;
}

function buildGlobalSetup(
  blueprint: CinematicMotionBlueprint,
  ctx: PromptCompilerContext,
  packs: CinematicMotionPacks,
  style: ImpactSkinEntry,
  protocol: SafetyProtocolEntry | undefined,
  tensionPattern: TensionPatternEntry | undefined,
): string {
  const lines: string[] = [];
  lines.push(`风格皮肤：${style.label}（${style.id}）`);
  pushLabeled(lines, "渲染基调", style.globalRenderTone);
  pushLabeled(lines, "色彩指导", style.paletteGuidance);

  const camera = packs.camera.cameraDefaults;
  const cameraSpec = nonEmpty(blueprint.cameraSpec);
  if (cameraSpec) {
    lines.push(`镜头规格（任务定制）：${cameraSpec}`);
    lines.push(
      `镜头物理基准（默认补充）：快门=${camera.shutter}；跟随延迟=${camera.lag}；微呼吸=${camera.microBreath}；出画追镜=${camera.offFrameRecovery}`,
    );
  } else {
    lines.push(`镜头规格（默认）：${camera.lens}`);
    lines.push(
      `镜头物理基准：快门=${camera.shutter}；跟随延迟=${camera.lag}；微呼吸=${camera.microBreath}；出画追镜=${camera.offFrameRecovery}`,
    );
  }
  pushLabeled(lines, "调色规则", blueprint.paletteRule);
  lines.push(...styleBibleLines(ctx.styleBible));

  const biomechanics = Object.values(packs.camera.biomechanics ?? {})
    .map(nonEmpty)
    .filter(Boolean);
  if (biomechanics.length > 0) lines.push(`生物力学铁律：${biomechanics.join("；")}`);
  const environmentCatalog = Object.values(packs.camera.environmentFeedbackCatalog ?? {})
    .map(nonEmpty)
    .filter(Boolean);
  if (environmentCatalog.length > 0) {
    lines.push(`环境反馈词典（按镜头选用）：${environmentCatalog.join("；")}`);
  }
  const transitions = Object.values(packs.camera.internalTransitions ?? {})
    .map(nonEmpty)
    .filter(Boolean);
  if (transitions.length > 0) lines.push(`内部转场原则：${transitions.join("；")}`);

  const boundaries = entityBoundaryLines(blueprint, ctx.styleBible);
  if (boundaries.length > 0) {
    lines.push("实体物理边界：");
    lines.push(...boundaries);
  }

  pushLabeled(lines, "场景锁定", blueprint.sceneLock);
  if (protocol) {
    lines.push(`安全协议【${protocol.name}｜${protocol.id}】：${protocol.directive}`);
  }

  if (tensionPattern) {
    lines.push(
      `张力 I2V 节奏模板【${tensionPattern.name}｜${tensionPattern.id}】（${tensionPattern.durationSec} 秒）`,
    );
    lines.push(`镜头锁定规则：${tensionPattern.cameraLockRule}`);
    lines.push("节奏结构：快 → 慢（锁定张力关键帧）→ 快");
    for (const phase of tensionPattern.phases ?? []) {
      lines.push(`- ${phase.range}（${phase.pace}）：${phase.instruction}`);
    }
    lines.push(`出口过渡：${tensionPattern.transitionExit}`);
  }

  const adaptation = modelAdaptationNote(blueprint.targetModelMode);
  if (adaptation) lines.push(adaptation);

  if ((blueprint.referenceImages ?? []).length > 0) {
    const roleEntries = (blueprint.referenceImages ?? []).map((image) => {
      const detail = nonEmpty(image.label) ?? nonEmpty(image.notes) ?? nonEmpty(image.gridCell);
      return detail ? `${image.role}=${detail}` : image.role;
    });
    lines.push(`参考图角色：${roleEntries.join("；")}`);
  }
  return lines.join("\n");
}

function expandImpactMacro(
  segment: CinematicShotSegment,
  segmentIndex: number,
  style: ImpactSkinEntry,
  packs: CinematicMotionPacks,
  expandedMacros: Set<ImpactMacroId>,
  lintIssues: PromptLintIssue[],
): string | undefined {
  if (!segment.impactMacro) return undefined;
  const macro = packs.impact.macros[segment.impactMacro];
  if (!macro) {
    lintIssues.push({
      code: "UNKNOWN_IMPACT_MACRO",
      severity: "warning",
      field: `segments[${segmentIndex}].impactMacro`,
      message: `未在 impact-macros.json 中找到碰撞分级“${segment.impactMacro}”，该镜头未展开分级细节。`,
      suggestedFix: "改用 light / heavy / impact_lv1 / impact_lv2 / impact_lv3 / ultimate 之一。",
    });
    return undefined;
  }

  expandedMacros.add(segment.impactMacro);
  const [minFrames, maxFrames] = macro.hitStopFrames;
  const skinRendering = nonEmpty(style.macroRenderings?.[segment.impactMacro]);
  return [
    `碰撞分级【${macro.label}｜${macro.id}】：hit-stop ${minFrames}-${maxFrames} 帧；白闪 ${macro.whiteFlashFrames} 帧；时间凝滞 ${macro.timeFreezeSec} 秒。`,
    nonEmpty(macro.baseMechanics),
    skinRendering,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" ");
}

function buildSegmentParts(
  segment: CinematicShotSegment,
  segmentIndex: number,
  style: ImpactSkinEntry,
  packs: CinematicMotionPacks,
  expandedMacros: Set<ImpactMacroId>,
  lintIssues: PromptLintIssue[],
): SegmentParts {
  const title = nonEmpty(segment.title);
  const id = nonEmpty(segment.id);
  const header = `### 镜头 ${segmentIndex + 1}${id ? `（${id}）` : ""} · ${segment.timeRange}${
    title ? ` · ${title}` : ""
  }`;
  const cameraRule = segment.cameraRule.replace(/\s+/g, " ").trim();
  const macroExpansion = expandImpactMacro(
    segment,
    segmentIndex,
    style,
    packs,
    expandedMacros,
    lintIssues,
  );
  const actionBase = segment.actionAndImpact.replace(/\s+/g, " ").trim();
  const actionAndImpact = macroExpansion ? `${actionBase}\n${macroExpansion}` : actionBase;

  const environment = nonEmpty(segment.environmentFeedback);
  const damage = nonEmpty(segment.irreversibleDamageNote);
  const environmentBase =
    environment ??
    "未单独指定时，按碰撞分级自然产生接地物理环境反馈（地面受力、气流、尘雾或材质碎屑），并与相邻镜头保持连续。";
  const environmentFeedback = damage
    ? `${environmentBase}\n不可逆损伤延续：${damage}`
    : environmentBase;

  const skeleton = [header, "【运镜规则】", "【极速动势、动辅与碰撞分级】", "【环境反馈】"].join(
    "\n",
  ).length;

  return {
    skeletonLength: skeleton,
    header,
    cameraRule,
    actionAndImpact,
    environmentFeedback,
  };
}

function renderSegmentBlock(parts: SegmentParts, budget?: number): string {
  const fullLength =
    parts.skeletonLength +
    parts.cameraRule.length +
    parts.actionAndImpact.length +
    parts.environmentFeedback.length;
  if (budget === undefined || budget >= fullLength) {
    return `${parts.header}\n【运镜规则】${parts.cameraRule}\n【极速动势、动辅与碰撞分级】${parts.actionAndImpact}\n【环境反馈】${parts.environmentFeedback}`;
  }

  const contentBudget = Math.max(0, budget - parts.skeletonLength);
  const caps = allocateCaps(
    [parts.cameraRule.length, parts.actionAndImpact.length, parts.environmentFeedback.length],
    contentBudget,
  );
  const cameraRule = truncateText(parts.cameraRule, caps[0] ?? 0);
  const actionAndImpact = truncateText(parts.actionAndImpact, caps[1] ?? 0);
  const environmentFeedback = truncateText(parts.environmentFeedback, caps[2] ?? 0);
  return `${parts.header}\n【运镜规则】${cameraRule}\n【极速动势、动辅与碰撞分级】${actionAndImpact}\n【环境反馈】${environmentFeedback}`;
}

function assemblePrompt(
  globalBody: string,
  segmentParts: readonly SegmentParts[],
  negativeBody: string,
  segmentBlocks: readonly string[],
): string {
  const globalSection = `${SECTION_GLOBAL}\n${globalBody}`;
  const segmentSection = `${SECTION_SEGMENTS}\n${segmentBlocks.join(SEGMENT_SEPARATOR)}`;
  const negativeSection = `${SECTION_NEGATIVES}\n${negativeBody}`;
  void segmentParts;
  return [globalSection, segmentSection, negativeSection].join(SECTION_SEPARATOR);
}

function fitPromptWithinLimit(
  globalBody: string,
  segmentParts: readonly SegmentParts[],
  negativeBody: string,
): string {
  const fullBlocks = segmentParts.map((parts) => renderSegmentBlock(parts));
  const fullPrompt = assemblePrompt(globalBody, segmentParts, negativeBody, fullBlocks);
  if (fullPrompt.length <= PROMPT_LIMIT) return fullPrompt;

  const globalHeaderLength = `${SECTION_GLOBAL}\n`.length;
  const segmentHeaderLength = `${SECTION_SEGMENTS}\n`.length;
  const negativeHeaderLength = `${SECTION_NEGATIVES}\n`.length;
  const segmentCount = segmentParts.length;
  const skeletonTotal = segmentParts.reduce((sum, parts) => sum + parts.skeletonLength, 0);
  const fixedLength =
    globalHeaderLength +
    segmentHeaderLength +
    negativeHeaderLength +
    SECTION_SEPARATOR.length * 2 +
    SEGMENT_SEPARATOR.length * Math.max(0, segmentCount - 1) +
    skeletonTotal;
  const availableForBodies = Math.max(0, PROMPT_LIMIT - fixedLength);

  const segmentContentLengths = segmentParts.map(
    (parts) =>
      parts.cameraRule.length + parts.actionAndImpact.length + parts.environmentFeedback.length,
  );
  const segmentContentTotal = segmentContentLengths.reduce((sum, length) => sum + length, 0);
  const reservedForSegments = Math.min(segmentContentTotal, Math.floor(availableForBodies * 0.4));
  const flexibleBudget = availableForBodies - reservedForSegments;
  const globalBudget = Math.min(globalBody.length, 2400, Math.floor(flexibleBudget * 0.6));
  const negativeBudget = Math.min(
    negativeBody.length,
    1600,
    Math.max(0, flexibleBudget - globalBudget),
  );
  const segmentContentBudget = Math.max(0, availableForBodies - globalBudget - negativeBudget);
  const contentCaps = allocateCaps(segmentContentLengths, segmentContentBudget);
  const fittedBlocks = segmentParts.map((parts, index) =>
    renderSegmentBlock(parts, parts.skeletonLength + (contentCaps[index] ?? 0)),
  );
  const fittedPrompt = assemblePrompt(
    truncateText(globalBody, globalBudget),
    segmentParts,
    truncateText(negativeBody, negativeBudget),
    fittedBlocks,
  );
  return safeSlice(fittedPrompt, PROMPT_LIMIT);
}

function buildNegativeItems(
  blueprint: CinematicMotionBlueprint,
  ctx: PromptCompilerContext,
  packs: CinematicMotionPacks,
  style: ImpactSkinEntry,
  protocol: SafetyProtocolEntry | undefined,
): string[] {
  const items: (string | undefined)[] = [
    ...(packs.camera.baseVideoNegatives ?? []),
    ...(style.skinNegatives ?? []),
    ...(protocol?.negatives ?? []),
  ];

  for (const boundary of blueprint.entityBoundaries ?? []) {
    if (boundary.noBodyEffects) {
      items.push(`${boundary.label}全身附着特效/发光`);
    }
  }
  for (const truth of ctx.styleBible?.entityTruths ?? []) {
    items.push(...(truth.forbiddenEffects ?? []));
  }
  items.push(...(ctx.styleBible?.forbiddenPatterns ?? []));
  items.push(...(blueprint.customNegatives ?? []));
  return dedupeStrings(items);
}

function collectPromptTextSources(
  blueprint: CinematicMotionBlueprint,
  ctx: PromptCompilerContext,
): PromptTextSource[] {
  const sources: PromptTextSource[] = [];
  const push = (field: string, text: string | undefined): void => {
    if (text?.trim()) sources.push({ field, text });
  };

  push("title", blueprint.title);
  push("cameraSpec", blueprint.cameraSpec);
  push("paletteRule", blueprint.paletteRule);
  push("sceneLock", blueprint.sceneLock);

  (blueprint.referenceImages ?? []).forEach((image, index) => {
    push(`referenceImages[${index}].label`, image.label);
    push(`referenceImages[${index}].notes`, image.notes);
  });
  (blueprint.entityBoundaries ?? []).forEach((boundary, index) => {
    push(`entityBoundaries[${index}].label`, boundary.label);
    push(`entityBoundaries[${index}].effectMix`, boundary.effectMix);
    push(`entityBoundaries[${index}].notes`, boundary.notes);
    (boundary.allowedTriggerSources ?? []).forEach((source, sourceIndex) => {
      push(`entityBoundaries[${index}].allowedTriggerSources[${sourceIndex}]`, source);
    });
  });
  blueprint.segments.forEach((segment, index) => {
    push(`segments[${index}].title`, segment.title);
    push(`segments[${index}].cameraRule`, segment.cameraRule);
    push(`segments[${index}].actionAndImpact`, segment.actionAndImpact);
    push(`segments[${index}].environmentFeedback`, segment.environmentFeedback);
    push(`segments[${index}].irreversibleDamageNote`, segment.irreversibleDamageNote);
  });

  const styleBible = ctx.styleBible;
  if (styleBible) {
    (styleBible.palette ?? []).forEach((entry, index) => {
      push(`styleBible.palette[${index}]`, entry);
    });
    push("styleBible.accentRule", styleBible.accentRule);
    push("styleBible.lightingAndLens", styleBible.lightingAndLens);
    push("styleBible.notes", styleBible.notes);
    (styleBible.entityTruths ?? []).forEach((truth, index) => {
      push(`styleBible.entityTruths[${index}].description`, truth.description);
    });
  }
  return sources;
}

const VISUAL_DESCRIPTOR_PATTERN =
  /(?:少女|少年|男子|女子|人物|角色|服装|服饰|衣着|衣服|长袍|盔甲|裙|头发|发色|发型|银发|黑发|金发|长发|短发|白衣|黑衣|红衣|蓝衣|长刀|长剑|武器|道具|面部|眼睛|眼神|表情|姿态|姿势|动作|站姿|手持|身穿|披风|背景|场景|光线|光源|光影|色调|颜色|构图|镜位|镜头|材质|纹理|废墟|森林|城市|街道|雨|雪|雾|火|光|\b(?:silver|black|blond|hair|woman|man|girl|boy|character|wearing|coat|robe|armor|dress|pose|stance|light|shadow|scene|background|forest|street|city|composition|camera|weapon|sword|face|expression)\b)/iu;

function hasConcreteDescriptionAfter(text: string, endIndex: number): boolean {
  const tail = text
    .slice(endIndex, Math.min(text.length, endIndex + 120))
    .replace(/^[\s"'“”‘’「」『』（）()[\]]+/u, "");
  if (!tail) return false;

  const leadingPunctuation = tail[0] ?? "";
  if (/[，,。；;、/→]/u.test(leadingPunctuation)) return false;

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
  const significantCount = [...clause].filter((character) =>
    /[\p{L}\p{N}]/u.test(character),
  ).length;
  if (significantCount < 4) return false;
  if (hadColon) return true;
  return VISUAL_DESCRIPTOR_PATTERN.test(clause.slice(0, 64));
}

function findBareImageShorthands(text: string): string[] {
  const pattern = /(?:参考图|图片|图(?!像)|\bimage\b|\breference\b|\bref\b)\s*#?\s*\d+/giu;
  const tokens: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const token = match[0].trim();
    const endIndex = (match.index ?? 0) + match[0].length;
    if (!hasConcreteDescriptionAfter(text, endIndex)) tokens.push(token);
  }
  return dedupeStrings(tokens);
}

function lintBareImageShorthands(
  blueprint: CinematicMotionBlueprint,
  ctx: PromptCompilerContext,
  lintIssues: PromptLintIssue[],
): void {
  if (
    blueprint.targetModelMode !== "first_last_frame" &&
    blueprint.targetModelMode !== "single_i2v" &&
    blueprint.targetModelMode !== "image_t2i"
  ) {
    return;
  }

  for (const source of collectPromptTextSources(blueprint, ctx)) {
    const bareTokens = findBareImageShorthands(source.text);
    if (bareTokens.length === 0) continue;
    const samples = bareTokens.slice(0, 4).join("、");
    lintIssues.push({
      code: "BARE_IMAGE_INDEX_SHORTHAND",
      severity: "warning",
      field: source.field || "blueprint",
      message: `发现未附带具体视觉属性的裸图片编号指代（${samples}）；编号本身无法稳定控制生成画面。`,
      suggestedFix:
        "将编号改写成去编号的具体描述，如主体外观、服装材质、姿态、场景陈设、光源方向与构图位置。",
    });
  }
}

function lintMissingEnvironmentFeedback(
  blueprint: CinematicMotionBlueprint,
  lintIssues: PromptLintIssue[],
): void {
  if (blueprint.styleSkin !== "cinematic_realism" && blueprint.styleSkin !== "epic_documentary") {
    return;
  }
  blueprint.segments.forEach((segment, index) => {
    if (nonEmpty(segment.environmentFeedback)) return;
    lintIssues.push({
      code: "MISSING_ENVIRONMENT_FEEDBACK",
      severity: "warning",
      field: `segments[${index}].environmentFeedback`,
      message: `镜头 ${index + 1} 未填写 environmentFeedback；该写实风格缺少可延续的物理环境反馈。`,
      suggestedFix: "补充地面沟痕、径向尘环、空气腔位移、玻璃碎裂或不可逆地形损伤等物理环境反馈。",
    });
  });
}

export function compileCinematicMotionBlueprint(
  blueprint: CinematicMotionBlueprint,
  ctx: PromptCompilerContext,
): SubCompilerOutput {
  const packs = loadPacks(ctx.repoRoot);
  const style = packs.impact.skins[blueprint.styleSkin];
  if (!style) {
    throw new Error(`impact-macros.json is missing style skin '${blueprint.styleSkin}'.`);
  }

  const lintIssues: PromptLintIssue[] = [];
  let protocol: SafetyProtocolEntry | undefined;
  if (blueprint.safetyProtocolId) {
    protocol = packs.safety[blueprint.safetyProtocolId];
    if (!protocol) {
      lintIssues.push({
        code: "UNKNOWN_SAFETY_PROTOCOL",
        severity: "warning",
        field: "safetyProtocolId",
        message: `未在 safety-protocols.json 中找到安全协议“${blueprint.safetyProtocolId}”，未展开该协议。`,
        suggestedFix:
          "改用 zero-blood-particle / zero-blood-carbonize / ink-dissolve / pop-shatter 之一。",
      });
    }
  }

  let tensionPattern: TensionPatternEntry | undefined;
  if (blueprint.tensionI2vPatternId) {
    tensionPattern = packs.tension[blueprint.tensionI2vPatternId];
    if (!tensionPattern) {
      lintIssues.push({
        code: "UNKNOWN_TENSION_PATTERN",
        severity: "warning",
        field: "tensionI2vPatternId",
        message: `未在 tension-i2v-patterns.json 中找到节奏模板“${blueprint.tensionI2vPatternId}”，未注入快-慢-快节奏规则。`,
        suggestedFix: "改用 fast-slow-fast-2s / fast-slow-fast-3s / first-last-bridge-3s 之一。",
      });
    }
  }

  lintMissingEnvironmentFeedback(blueprint, lintIssues);
  lintBareImageShorthands(blueprint, ctx, lintIssues);

  const globalBody = buildGlobalSetup(blueprint, ctx, packs, style, protocol, tensionPattern);
  const expandedMacros = new Set<ImpactMacroId>();
  const segmentParts = blueprint.segments.map((segment, index) =>
    buildSegmentParts(segment, index, style, packs, expandedMacros, lintIssues),
  );

  const negativeItems = buildNegativeItems(blueprint, ctx, packs, style, protocol);
  const negativePrompt = joinWithinLimit(negativeItems, NEGATIVE_SEPARATOR, NEGATIVE_LIMIT);
  const negativeBody = negativePrompt || "无";
  const prompt = fitPromptWithinLimit(globalBody, segmentParts, negativeBody);

  return {
    prompt,
    negativePrompt,
    lintIssues,
    metadata: {
      styleSkin: blueprint.styleSkin,
      expandedMacros: [...expandedMacros],
      safetyProtocolId: blueprint.safetyProtocolId ?? null,
      tensionI2vPatternId: blueprint.tensionI2vPatternId ?? null,
      segmentCount: blueprint.segments.length,
      targetModelMode: blueprint.targetModelMode,
    },
  };
}
