import fs from "node:fs";
import path from "node:path";
import type { CameraDirection } from "../../../../platform/contracts/prompt.js";
import type { DiffusionShotStaging, Shot } from "../shared/contracts/project.js";
import type {
  CinematicMotionBlueprint,
  CinematicShotSegment,
  CinematicStyleSkinId,
  ImpactMacroId,
  PromptLintIssue,
  StyleBible,
  TargetModelMode,
} from "../shared/contracts/promptBlueprint.js";
import { resolveContainedPath } from "../shared/paths.js";
import { findBareIndexReferences } from "../shared/promptCompiler/linter.js";
import type { PromptCompilerContext, SubCompilerOutput } from "../shared/promptCompiler/types.js";

const PROMPT_LIMIT = 8000;
const NEGATIVE_LIMIT = 2500;
const PRESET_PACK_DIR = "domains/video/presets/methodology-packs/cinematic-motion";
const EXAMPLE_PACK_DIR = "examples/style-packs/cinematic-motion";
const SECTION_GLOBAL = "【第一板块·全局设定】";
const SECTION_SEGMENTS = "【第二板块·分镜脚本】";
const SECTION_NEGATIVES = "【第三板块·定向负面提示词】";
const SECTION_SEPARATOR = "\n\n";
const SEGMENT_SEPARATOR = "\n\n";
const NEGATIVE_SEPARATOR = "；";

type CinematicSegmentWithContinuity = CinematicShotSegment &
  Pick<Shot, "axisLock" | "damageState" | "motifRefId">;
type CinematicBlueprintWithContinuity = Omit<CinematicMotionBlueprint, "segments"> & {
  segments: CinematicSegmentWithContinuity[];
};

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
  impact?: ImpactMacroPack;
  camera?: CameraAndPhysicsPack;
  safety?: SafetyProtocolPack;
  tension?: TensionPatternPack;
}

interface SegmentParts {
  skeletonLength: number;
  header: string;
  damageState: string;
  cameraRule: string;
  actionAndImpact: string;
  environmentFeedback: string;
}

interface PromptTextSource {
  field: string;
  text: string;
}

const impactPackCache = new Map<string, ImpactMacroPack>();
const cameraPackCache = new Map<string, CameraAndPhysicsPack>();
const safetyPackCache = new Map<string, SafetyProtocolPack>();
const tensionPackCache = new Map<string, TensionPatternPack>();

function readPackJson<T>(repoRoot: string, filename: string, overrideDir?: string): T {
  const candidates = [
    ...(overrideDir ? [{ root: overrideDir, relativePath: filename }] : []),
    { root: repoRoot, relativePath: `${PRESET_PACK_DIR}/${filename}` },
    { root: repoRoot, relativePath: `${EXAMPLE_PACK_DIR}/${filename}` },
  ];
  const match = candidates.find(({ root, relativePath }) =>
    fs.statSync(path.join(root, relativePath), { throwIfNoEntry: false })?.isFile(),
  );
  if (!match) {
    const searchedPaths = candidates.map(({ root, relativePath }) => path.join(root, relativePath));
    throw new Error(
      `Cinematic motion prompt pack '${filename}' was not found. Searched: ${searchedPaths.join(", ")}`,
    );
  }

  const filePath = resolveContainedPath(match.root, match.relativePath);
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cinematic motion prompt pack '${filePath}' must contain a JSON object.`);
  }
  return parsed as T;
}

function packCacheKey(repoRoot: string, overrideDir?: string): string {
  return JSON.stringify([path.resolve(repoRoot), overrideDir ? path.resolve(overrideDir) : ""]);
}

function loadImpactPack(repoRoot: string, overrideDir?: string): ImpactMacroPack {
  const cacheKey = packCacheKey(repoRoot, overrideDir);
  const cached = impactPackCache.get(cacheKey);
  if (cached) return cached;
  const pack = readPackJson<ImpactMacroPack>(repoRoot, "impact-macros.json", overrideDir);
  if (!pack.macros || !pack.skins) {
    throw new Error("impact-macros.json must define both 'macros' and 'skins'.");
  }
  impactPackCache.set(cacheKey, pack);
  return pack;
}

function loadCameraPack(repoRoot: string, overrideDir?: string): CameraAndPhysicsPack {
  const cacheKey = packCacheKey(repoRoot, overrideDir);
  const cached = cameraPackCache.get(cacheKey);
  if (cached) return cached;
  const pack = readPackJson<CameraAndPhysicsPack>(repoRoot, "camera-and-physics.json", overrideDir);
  if (!Array.isArray(pack.baseVideoNegatives)) {
    throw new Error("camera-and-physics.json must define 'baseVideoNegatives' as an array.");
  }
  cameraPackCache.set(cacheKey, pack);
  return pack;
}

function loadSafetyPack(repoRoot: string, overrideDir?: string): SafetyProtocolPack {
  const cacheKey = packCacheKey(repoRoot, overrideDir);
  const cached = safetyPackCache.get(cacheKey);
  if (cached) return cached;
  const pack = readPackJson<SafetyProtocolPack>(repoRoot, "safety-protocols.json", overrideDir);
  safetyPackCache.set(cacheKey, pack);
  return pack;
}

function loadTensionPack(repoRoot: string, overrideDir?: string): TensionPatternPack {
  const cacheKey = packCacheKey(repoRoot, overrideDir);
  const cached = tensionPackCache.get(cacheKey);
  if (cached) return cached;
  const pack = readPackJson<TensionPatternPack>(repoRoot, "tension-i2v-patterns.json", overrideDir);
  tensionPackCache.set(cacheKey, pack);
  return pack;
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

function styleBibleLines(styleBible: StyleBible | undefined, ctx: PromptCompilerContext): string[] {
  if (!styleBible) return [];
  const lines: string[] = [];
  pushLabeled(lines, "风格圣经·世界媒介", styleBible.worldMedium);
  pushLabeled(lines, "风格圣经·主题视角", styleBible.thematicLens);
  if (styleBible.genreGrammar?.length) {
    pushLabeled(lines, "风格圣经·类型语法", styleBible.genreGrammar.join("、"));
  }
  const palette = (styleBible.palette ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (palette.length > 0) lines.push(`风格圣经·色板：${palette.join("、")}`);
  const colorPairs = Object.entries(styleBible.semanticColorPairs ?? {});
  if (colorPairs.length > 0) {
    lines.push(
      `风格圣经·语义色对：${colorPairs
        .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join("→") : value}`)
        .join("、")}`,
    );
  }
  pushLabeled(lines, "风格圣经·字体气质", styleBible.typographyVoice);
  const symbols = (styleBible.recurringSymbols ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (symbols.length > 0) lines.push(`风格圣经·复现符号：${symbols.join("、")}`);
  pushLabeled(lines, "风格圣经·点缀规则", styleBible.accentRule);
  pushLabeled(lines, "风格圣经·光照与镜头", styleBible.lightingAndLens);
  pushLabeled(lines, "风格圣经·微表面质感", styleBible.microSurface);
  pushLabeled(lines, "风格圣经·光影结构", styleBible.lightingArchitecture);
  pushLabeled(lines, "风格圣经·光学质感", styleBible.opticalLook);
  pushLabeled(lines, "风格圣经·运动质感", styleBible.motionTexture);
  if (styleBible.stepOnFrames !== undefined) {
    pushLabeled(lines, "风格圣经·抽帧步进", `${styleBible.stepOnFrames}帧一拍`);
  }
  if (ctx.supportsNativeAudio === true) {
    pushLabeled(lines, "风格圣经·声音质感", styleBible.soundPalette);
  }
  if (styleBible.colorScript?.length) {
    lines.push("风格圣经·分幕色彩脚本：");
    for (const act of styleBible.colorScript) {
      const details = [act.palette.join("/")];
      pushLabeled(details, "氛围", act.mood);
      pushLabeled(details, "光照", act.lighting);
      lines.push(`- ${act.label}(${act.actId}): ${details.join("；")}`);
    }
  }
  pushLabeled(lines, "风格圣经·补充说明", styleBible.notes);
  return lines;
}

function entityBoundaryLines(
  blueprint: CinematicMotionBlueprint,
  styleBible: StyleBible | undefined,
): string[] {
  const lines: string[] = [];
  const truthById = new Map(
    (styleBible?.entityTruths ?? []).map((truth) => [truth.id.trim().toLowerCase(), truth]),
  );
  const coveredIds = new Set<string>();

  for (const boundary of blueprint.entityBoundaries ?? []) {
    const idKey = boundary.id.trim().toLowerCase();
    coveredIds.add(idKey);
    const matchingTruth = truthById.get(idKey);
    const triggers = (boundary.allowedTriggerSources ?? [])
      .map((entry) => entry.trim())
      .filter(Boolean);
    const triggerText =
      triggers.length > 0 ? triggers.join("、") : "仅限接触点、碰撞与场景物理触发";
    const mix =
      nonEmpty(boundary.effectMix) ??
      (boundary.noBodyEffects
        ? "仅接触瞬间的碰撞粒子/尘雾反馈，实体表面保持克制无常驻特效"
        : "按分镜允许的附着特效，服务动作与受击反馈");
    const note = nonEmpty(boundary.notes);
    const truthText = matchingTruth ? `；实体真值：${matchingTruth.description}` : "";
    const forbidden = matchingTruth?.forbiddenEffects?.filter((entry) => entry.trim()) ?? [];
    const forbiddenText = forbidden.length > 0 ? `；禁止附着：${forbidden.join("、")}` : "";
    const bodyEffectClause = boundary.noBodyEffects ? "；表层规则：禁止无来源常驻附着特效" : "";
    lines.push(
      `- ${boundary.label}（${boundary.id}）${truthText}${bodyEffectClause}；允许触发源：${triggerText}；特效配比：${mix}${forbiddenText}${note ? `；备注：${note}` : ""}`,
    );
  }

  for (const truth of styleBible?.entityTruths ?? []) {
    if (coveredIds.has(truth.id.trim().toLowerCase())) continue;
    const forbidden = (truth.forbiddenEffects ?? []).map((entry) => entry.trim()).filter(Boolean);
    const forbiddenText = forbidden.length > 0 ? `；禁止附着：${forbidden.join("、")}` : "";
    lines.push(`- ${truth.id}：实体真值：${truth.description}${forbiddenText}`);
  }

  for (const entry of styleBible?.entityLedger ?? []) {
    const idKey = entry.id.trim().toLowerCase();
    if (coveredIds.has(idKey) || truthById.has(idKey)) continue;
    coveredIds.add(idKey);

    const label = nonEmpty(entry.label) ?? entry.id;
    const details = [`- ${label}（${entry.id}，${entry.kind}）：实体真值：${entry.description}`];
    pushLabeled(details, "状态", entry.state);
    pushLabeled(details, "禁止附着", dedupeStrings(entry.forbiddenEffects ?? []).join("、"));
    if (entry.noPersistentBodyVfx !== undefined) {
      pushLabeled(
        details,
        "表层规则",
        entry.noPersistentBodyVfx ? "禁止常驻附着特效" : "常驻附着特效按分镜约束处理",
      );
    }
    pushLabeled(details, "允许触发源", dedupeStrings(entry.allowedTriggerSources ?? []).join("、"));
    lines.push(details.join("；"));
  }
  return lines;
}

function modelAdaptationNote(mode: TargetModelMode): string | undefined {
  if (mode === "full_ref") {
    return "目标模型适配【full_ref】：所有参考图角色（identity_truth / style_reference / layout_skeleton / prop_sheet / texture_anchor / first_frame / last_frame / tension_keyframe）严格职责隔离，禁止互相污染。";
  }
  if (mode === "first_last_frame") {
    return "目标模型适配【first_last_frame】：参考图角色映射为 first_frame=起始构图锚点、last_frame=目标结束构图锚点、tension_keyframe=中段慢动作张力顶点构图参考；其余角色只补充身份、材质与风格，不得覆盖首尾帧。所有描述必须使用去编号的具体视觉属性（主体外观、服装、姿态、场景、光源、构图与空间关系），禁止仅以“图+数字”或纯序号指代参考图。";
  }
  if (mode === "single_i2v") {
    return "目标模型适配【single_i2v】：参考图角色映射为 first_frame=唯一起始画面锚点、tension_keyframe=可选的中段慢动作顶点构图参考、last_frame（若提供）=末段趋势终点而非硬切终点；其余角色只作身份与风格补充。所有动作必须写成去编号的具体视觉描述（主体的外观、服装、姿态、环境与光线如何变化），禁止仅以“图+数字”或纯序号指代参考图。";
  }
  if (mode === "text_to_video") {
    return "目标模型适配【text_to_video】：无图像锚点，必须用完整具体的视觉属性锁定主体外观、构图、光源、材质、唯一主动作、镜头运动与收尾姿态，避免抽象形容词与编号指代。";
  }
  if (mode === "image_t2i") {
    return "目标模型适配【image_t2i】：无多图序号索引，所有主体、材质、姿态、光线与构图须以具体视觉语言自洽表述，禁止裸图号指代。";
  }
  if (mode === "image_edit") {
    return "目标模型适配【image_edit】：以 edit_target 为唯一画面底稿，仅改动分镜明确要求变化的部分，锁定其余构图、光影与主体身份不变。";
  }
  if (mode === "remotion_code") {
    return "目标模型适配【remotion_code】：输出作为确定性代码动画/合成指导规格（镜头节奏、景深分层、物理惯性、光影与粒子反馈），按帧驱动实现并避免依赖扩散模型黑盒效应。";
  }
  return undefined;
}

interface GlobalSetupParts {
  priorityBody: string;
  catalogBody: string;
}

function buildGlobalSetupParts(
  blueprint: CinematicMotionBlueprint,
  ctx: PromptCompilerContext,
  packs: CinematicMotionPacks,
  style: ImpactSkinEntry | undefined,
  protocol: SafetyProtocolEntry | undefined,
  tensionPattern: TensionPatternEntry | undefined,
): GlobalSetupParts {
  const priorityLines: string[] = [];
  if (style) {
    priorityLines.push(`风格皮肤：${style.label}（${style.id}）`);
  }
  if (blueprint.totalDurationSec !== undefined) {
    priorityLines.push(`目标总时长：${blueprint.totalDurationSec} 秒`);
  }
  if (style) {
    pushLabeled(priorityLines, "渲染基调", style.globalRenderTone);
    pushLabeled(priorityLines, "色彩指导", style.paletteGuidance);
  }

  const camera = packs.camera?.cameraDefaults;
  const cameraSpec = nonEmpty(blueprint.cameraSpec);
  if (cameraSpec) {
    priorityLines.push(`镜头规格（任务定制）：${cameraSpec}`);
  } else if (camera) {
    priorityLines.push(`镜头规格（默认）：${camera.lens}`);
  }
  pushLabeled(priorityLines, "调色规则", blueprint.paletteRule);
  priorityLines.push(...styleBibleLines(ctx.styleBible, ctx));

  // Task-critical constraints stay in priorityLines so truncation never drops them before catalogs.
  const boundaries = entityBoundaryLines(blueprint, ctx.styleBible);
  if (boundaries.length > 0) {
    priorityLines.push("实体物理边界：");
    priorityLines.push(...boundaries);
  }
  pushLabeled(priorityLines, "场景锁定", blueprint.sceneLock);
  if (protocol) {
    priorityLines.push(`安全协议【${protocol.name}｜${protocol.id}】：${protocol.directive}`);
  }
  if (tensionPattern) {
    priorityLines.push(
      `张力 I2V 节奏模板【${tensionPattern.name}｜${tensionPattern.id}】（${tensionPattern.durationSec} 秒）`,
    );
    priorityLines.push(`镜头锁定规则：${tensionPattern.cameraLockRule}`);
    priorityLines.push("节奏结构：快 → 慢（锁定张力关键帧）→ 快");
    for (const phase of tensionPattern.phases ?? []) {
      priorityLines.push(`- ${phase.range}（${phase.pace}）：${phase.instruction}`);
    }
    priorityLines.push(`出口过渡：${tensionPattern.transitionExit}`);
  }
  const adaptation = modelAdaptationNote(blueprint.targetModelMode);
  if (adaptation) priorityLines.push(adaptation);

  if ((blueprint.referenceImages ?? []).length > 0) {
    const roleEntries = (blueprint.referenceImages ?? []).map((image) => {
      const detail = nonEmpty(image.label) ?? nonEmpty(image.notes) ?? nonEmpty(image.gridCell);
      return detail ? `${image.role}=${detail}` : image.role;
    });
    priorityLines.push(`参考图角色：${roleEntries.join("；")}`);
  }

  // Static boilerplate catalogs are opt-in only and shed first when hitting PROMPT_LIMIT.
  const catalogLines: string[] = [];
  if (packs.camera && camera) {
    catalogLines.push(
      `镜头物理基准：快门=${camera.shutter}；跟随延迟=${camera.lag}；微呼吸=${camera.microBreath}；出画追镜=${camera.offFrameRecovery}`,
    );
    const biomechanics = Object.values(packs.camera.biomechanics ?? {})
      .map(nonEmpty)
      .filter(Boolean);
    if (biomechanics.length > 0) catalogLines.push(`生物力学铁律：${biomechanics.join("；")}`);
    const environmentCatalog = Object.values(packs.camera.environmentFeedbackCatalog ?? {})
      .map(nonEmpty)
      .filter(Boolean);
    if (environmentCatalog.length > 0) {
      catalogLines.push(`环境反馈词典（按镜头选用）：${environmentCatalog.join("；")}`);
    }
    const transitions = Object.values(packs.camera.internalTransitions ?? {})
      .map(nonEmpty)
      .filter(Boolean);
    if (transitions.length > 0) catalogLines.push(`内部转场原则：${transitions.join("；")}`);
  }

  return {
    priorityBody: priorityLines.join("\n"),
    catalogBody: catalogLines.join("\n"),
  };
}

function expandImpactMacro(
  segment: CinematicShotSegment,
  segmentIndex: number,
  style: ImpactSkinEntry | undefined,
  packs: CinematicMotionPacks,
  expandedMacros: Set<ImpactMacroId>,
  lintIssues: PromptLintIssue[],
): string | undefined {
  if (!segment.impactMacro) return undefined;
  const macro = packs.impact?.macros[segment.impactMacro];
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
  const skinRendering = nonEmpty(style?.macroRenderings?.[segment.impactMacro]);
  return [
    `碰撞分级【${macro.label}｜${macro.id}】：hit-stop ${minFrames}-${maxFrames} 帧；白闪 ${macro.whiteFlashFrames} 帧；时间凝滞 ${macro.timeFreezeSec} 秒。`,
    nonEmpty(macro.baseMechanics),
    skinRendering,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" ");
}

export function formatCameraDirectionRules(direction?: CameraDirection): string[] {
  if (!direction) return [];
  const trackingTarget = nonEmpty(direction.trackingTarget);
  const endRevealAnchor = nonEmpty(direction.endRevealAnchor);
  return [
    trackingTarget && `tracking target=${trackingTarget}`,
    direction.cameraPathKind && `camera path=${direction.cameraPathKind}`,
    direction.parallaxLayers !== undefined
      ? `parallax layers=${direction.parallaxLayers}`
      : undefined,
    direction.motionBlurPolicy && `motion blur=${direction.motionBlurPolicy}`,
    direction.dofTransition && `dof transition=${direction.dofTransition}`,
    endRevealAnchor && `end reveal=${endRevealAnchor}`,
  ].filter((rule): rule is string => rule !== undefined);
}

function buildSegmentParts(
  segment: CinematicSegmentWithContinuity,
  segmentIndex: number,
  style: ImpactSkinEntry | undefined,
  packs: CinematicMotionPacks,
  expandedMacros: Set<ImpactMacroId>,
  lintIssues: PromptLintIssue[],
): SegmentParts {
  const title = nonEmpty(segment.title);
  const id = nonEmpty(segment.id);
  const axisLock = nonEmpty(segment.axisLock);
  const motifRefId = nonEmpty(segment.motifRefId);
  const damageState = nonEmpty(segment.damageState) ?? "";
  const continuityTokens = [
    axisLock && `axisLock=${axisLock}`,
    motifRefId && `motifRefId=${motifRefId}`,
    damageState && "damageState=",
  ].filter(Boolean);
  const continuityLine = continuityTokens.length
    ? `\n【连续性锁定】${continuityTokens.join("; ")}`
    : "";
  const header = `### 镜头 ${segmentIndex + 1}${id ? `（${id}）` : ""} · ${segment.timeRange}${
    title ? ` · ${title}` : ""
  }${continuityLine}`;
  const baseCameraRule = segment.cameraRule.replace(/\s+/g, " ").trim();
  const normalizedCameraRule = baseCameraRule.toLowerCase();
  const additionalCameraRules = formatCameraDirectionRules(segment.cameraDirection).filter(
    (rule) => !normalizedCameraRule.includes(rule.toLowerCase()),
  );
  const cameraRule = [baseCameraRule, ...additionalCameraRules].filter(Boolean).join(", ");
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
    (packs.camera || segment.impactMacro
      ? "未单独指定时，按碰撞分级自然产生接地物理环境反馈（地面受力、气流、尘雾或材质碎屑），并与相邻镜头保持连续。"
      : "未单独指定时，保持环境状态、光影与相邻镜头连续。");
  const environmentFeedback = damage
    ? `${environmentBase}\n不可逆损伤延续：${damage}`
    : environmentBase;

  const skeleton = [header, "【运镜规则】", "【极速动势、动辅与碰撞分级】", "【环境反馈】"].join(
    "\n",
  ).length;

  return {
    skeletonLength: skeleton,
    header,
    damageState,
    cameraRule,
    actionAndImpact,
    environmentFeedback,
  };
}

function renderSegmentBlock(parts: SegmentParts, budget?: number): string {
  const content = [
    parts.damageState,
    parts.cameraRule,
    parts.actionAndImpact,
    parts.environmentFeedback,
  ];
  const lengths = content.map((text) => text.length);
  const caps =
    budget === undefined
      ? lengths
      : allocateCaps(lengths, Math.max(0, budget - parts.skeletonLength));
  const [damageState, cameraRule, actionAndImpact, environmentFeedback] = content.map(
    (text, index) => truncateText(text, caps[index] ?? 0),
  );
  return `${parts.header}${damageState}\n【运镜规则】${cameraRule}\n【极速动势、动辅与碰撞分级】${actionAndImpact}\n【环境反馈】${environmentFeedback}`;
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
  globalParts: GlobalSetupParts,
  segmentParts: readonly SegmentParts[],
  negativeBody: string,
): string {
  const fullGlobal = globalParts.catalogBody
    ? `${globalParts.priorityBody}\n${globalParts.catalogBody}`
    : globalParts.priorityBody;
  const fullBlocks = segmentParts.map((parts) => renderSegmentBlock(parts));
  const fullPrompt = assemblePrompt(fullGlobal, segmentParts, negativeBody, fullBlocks);
  if (fullPrompt.length <= PROMPT_LIMIT) return fullPrompt;

  // Step 1: Drop static boilerplate catalogs before sacrificing any task-critical constraints.
  const priorityOnlyPrompt = assemblePrompt(
    globalParts.priorityBody,
    segmentParts,
    negativeBody,
    fullBlocks,
  );
  if (priorityOnlyPrompt.length <= PROMPT_LIMIT) {
    const remainingForCatalog = Math.max(0, PROMPT_LIMIT - priorityOnlyPrompt.length - 1);
    const trimmedCatalog =
      remainingForCatalog > 24 ? truncateText(globalParts.catalogBody, remainingForCatalog) : "";
    const bestGlobal = trimmedCatalog
      ? `${globalParts.priorityBody}\n${trimmedCatalog}`
      : globalParts.priorityBody;
    return safeSlice(
      assemblePrompt(bestGlobal, segmentParts, negativeBody, fullBlocks),
      PROMPT_LIMIT,
    );
  }

  const globalBody = globalParts.priorityBody;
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
      parts.damageState.length +
      parts.cameraRule.length +
      parts.actionAndImpact.length +
      parts.environmentFeedback.length,
  );
  const segmentContentTotal = segmentContentLengths.reduce((sum, length) => sum + length, 0);
  const reservedForSegments = Math.min(segmentContentTotal, Math.floor(availableForBodies * 0.4));
  const flexibleBudget = availableForBodies - reservedForSegments;
  const globalBudget = Math.min(globalBody.length, Math.floor(flexibleBudget * 0.65));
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
  style: ImpactSkinEntry | undefined,
  protocol: SafetyProtocolEntry | undefined,
): string[] {
  const items: (string | undefined)[] = [
    ...(packs.camera?.baseVideoNegatives ?? []),
    ...(style?.skinNegatives ?? []),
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
  items.push(...(ctx.styleBible?.antiDriftNegatives ?? []));
  for (const entry of ctx.styleBible?.entityLedger ?? []) {
    items.push(...(entry.forbiddenEffects ?? []));
  }
  return dedupeStrings(items);
}

function collectPromptTextSources(
  blueprint: CinematicBlueprintWithContinuity,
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
    push(`segments[${index}].damageState`, segment.damageState);
  });

  const styleBible = ctx.styleBible;
  if (styleBible) {
    push("styleBible.thematicLens", styleBible.thematicLens);
    (styleBible.palette ?? []).forEach((entry, index) => {
      push(`styleBible.palette[${index}]`, entry);
    });
    push("styleBible.accentRule", styleBible.accentRule);
    push("styleBible.lightingAndLens", styleBible.lightingAndLens);
    push("styleBible.microSurface", styleBible.microSurface);
    push("styleBible.lightingArchitecture", styleBible.lightingArchitecture);
    push("styleBible.opticalLook", styleBible.opticalLook);
    push("styleBible.motionTexture", styleBible.motionTexture);
    push("styleBible.notes", styleBible.notes);
    (styleBible.entityTruths ?? []).forEach((truth, index) => {
      push(`styleBible.entityTruths[${index}].description`, truth.description);
    });
    (styleBible.entityLedger ?? []).forEach((entry, index) => {
      push(`styleBible.entityLedger[${index}].description`, entry.description);
    });
  }
  return sources;
}

function lintBareImageShorthands(
  blueprint: CinematicBlueprintWithContinuity,
  ctx: PromptCompilerContext,
  lintIssues: PromptLintIssue[],
): void {
  if (
    blueprint.targetModelMode !== "first_last_frame" &&
    blueprint.targetModelMode !== "single_i2v" &&
    blueprint.targetModelMode !== "image_t2i" &&
    blueprint.targetModelMode !== "image_edit" &&
    blueprint.targetModelMode !== "text_to_video"
  ) {
    return;
  }

  for (const source of collectPromptTextSources(blueprint, ctx)) {
    const bareTokens = findBareIndexReferences(source.text, {
      skipConcreteDescriptions: true,
      includeReferenceTokens: true,
    });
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

function parseTimestampSec(token: string): number | undefined {
  const cleaned = token.trim().replace(/s$/i, "");
  if (/^\d+(?:\.\d+)?$/.test(cleaned)) return Number(cleaned);
  const colon = cleaned.match(/^(\d+):(\d+(?:\.\d+)?)$/);
  if (colon?.[1] && colon[2]) return Number(colon[1]) * 60 + Number(colon[2]);
  return undefined;
}

function parseTimeRangeSec(raw: string): [number, number] | undefined {
  const parts = raw.trim().split(/\s*[-–—~到至]\s*/);
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  const start = parseTimestampSec(parts[0]);
  const end = parseTimestampSec(parts[1]);
  if (
    start === undefined ||
    end === undefined ||
    !Number.isFinite(start) ||
    !Number.isFinite(end)
  ) {
    return undefined;
  }
  return [start, end];
}

function lintSegmentTiming(
  blueprint: CinematicMotionBlueprint,
  tensionPattern: TensionPatternEntry | undefined,
  lintIssues: PromptLintIssue[],
): void {
  const parsed: Array<{ index: number; start: number; end: number }> = [];
  blueprint.segments.forEach((segment, index) => {
    const range = parseTimeRangeSec(segment.timeRange);
    if (!range || range[1] <= range[0]) {
      lintIssues.push({
        code: "INVALID_TIME_RANGE",
        severity: "warning",
        field: `segments[${index}].timeRange`,
        message: `镜头 ${index + 1} 的 timeRange "${segment.timeRange}" 无法解析或结束时间不大于开始时间。`,
        suggestedFix: "使用如 '0.0-3.0s' 或 '00:00-00:03' 的递增时间区间格式。",
      });
      return;
    }
    parsed.push({ index, start: range[0], end: range[1] });
  });

  if (parsed.length === 0) return;

  for (let i = 1; i < parsed.length; i++) {
    const prev = parsed[i - 1]!;
    const curr = parsed[i]!;
    if (curr.start < prev.end - 0.05) {
      lintIssues.push({
        code: "SEGMENT_TIME_OVERLAP",
        severity: "warning",
        field: `segments[${curr.index}].timeRange`,
        message: `镜头 ${curr.index + 1}（${curr.start}s）与上一镜头结束时间（${prev.end}s）存在重叠。`,
        suggestedFix: "调整相邻镜头 timeRange，使后一镜头的起点与前一镜头终点衔接。",
      });
    } else if (curr.start > prev.end + 0.25) {
      lintIssues.push({
        code: "SEGMENT_TIME_GAP",
        severity: "warning",
        field: `segments[${curr.index}].timeRange`,
        message: `镜头 ${curr.index + 1}（${curr.start}s）与上一镜头结束时间（${prev.end}s）之间存在 ${Number((curr.start - prev.end).toFixed(2))} 秒空档。`,
        suggestedFix: "补齐缺失时间段的镜头或对齐相邻 timeRange 边界。",
      });
    }
  }

  const maxEnd = Math.max(...parsed.map((item) => item.end));
  if (
    blueprint.totalDurationSec !== undefined &&
    Math.abs(maxEnd - blueprint.totalDurationSec) > 0.25
  ) {
    lintIssues.push({
      code: "DURATION_MISMATCH",
      severity: "warning",
      field: "totalDurationSec",
      message: `totalDurationSec（${blueprint.totalDurationSec}s）与分镜最大结束时间（${Number(maxEnd.toFixed(2))}s）不一致。`,
      suggestedFix: "同步更新 totalDurationSec 或补齐/修剪分镜 timeRange，确保整片时长一致。",
    });
  }

  if (tensionPattern) {
    const targetDuration =
      parsed.length === 1
        ? parsed[0]!.end - parsed[0]!.start
        : (blueprint.totalDurationSec ?? maxEnd);
    if (Math.abs(targetDuration - tensionPattern.durationSec) > 0.5) {
      lintIssues.push({
        code: "TENSION_PATTERN_DURATION_MISMATCH",
        severity: "warning",
        field: "tensionI2vPatternId",
        message: `节奏模板 '${tensionPattern.id}' 设计时长为 ${tensionPattern.durationSec}s，与当前目标时长 ${Number(targetDuration.toFixed(2))}s 不匹配。`,
        suggestedFix: "选用时长匹配的 tensionI2vPatternId，或将该段拆分为对应 2s/3s 的单镜提示词。",
      });
    }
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
    if (!segment.impactMacro) return;
    if (nonEmpty(segment.environmentFeedback)) return;
    lintIssues.push({
      code: "MISSING_ENVIRONMENT_FEEDBACK",
      severity: "warning",
      field: `segments[${index}].environmentFeedback`,
      message: `镜头 ${index + 1} 指定了碰撞分级（${segment.impactMacro}）但未填写 environmentFeedback；写实风格缺少可延续的物理环境反馈。`,
      suggestedFix: "补充地面沟痕、径向尘环、空气腔位移、玻璃碎裂或不可逆地形损伤等物理环境反馈。",
    });
  });
}

export function formatDiffusionStagingDirectives(staging?: DiffusionShotStaging): string[] {
  if (!staging) return [];

  const directives: string[] = [];
  const occlusionEntry = nonEmpty(staging.occlusionEntry);
  const occlusionExit = nonEmpty(staging.occlusionExit);
  const foregroundAnchorProp = nonEmpty(staging.foregroundAnchorProp);
  if (occlusionEntry) {
    directives.push(
      `Opening frame enters occluded behind ${occlusionEntry} before clearing into the subject`,
    );
  }
  if (occlusionExit) {
    directives.push(
      `End of shot passes cleanly into full occlusion behind ${occlusionExit} for an occlusion-wipe cut`,
    );
  }
  if (foregroundAnchorProp) {
    directives.push(
      `Anchor lower foreground with static ${foregroundAnchorProp} to stabilize wide/orbit perspective and prevent hand/body drift`,
    );
  }
  if (staging.minimalMotionActing === true) {
    directives.push(
      "Restrained minimal-motion acting: keep character posture and hands calm while shifting environmental light and subtle micro-expressions carry the emotion",
    );
  }
  switch (staging.lensGrammar) {
    case "ultra_wide_fisheye":
      directives.push(
        "Ultra-wide fisheye lens perspective with pronounced edge curvature and strong foreground depth",
      );
      break;
    case "macro_detail":
      directives.push("Shallow-DOF macro close-up focusing on tactile micro-motion");
      break;
    case "telephoto_compressed":
      directives.push("Telephoto compressed depth with soft background bokeh separation");
      break;
  }
  return directives;
}

export function compileCinematicMotionBlueprint(
  blueprint: CinematicBlueprintWithContinuity,
  ctx: PromptCompilerContext,
): SubCompilerOutput {
  const needsImpactPack =
    blueprint.styleSkin !== undefined ||
    blueprint.segments.some((segment) => segment.impactMacro !== undefined);
  const needsCameraPack = blueprint.includeActionPackCatalogs === true;
  const needsSafetyPack = blueprint.safetyProtocolId !== undefined;
  const needsTensionPack = blueprint.tensionI2vPatternId !== undefined;

  const packs: CinematicMotionPacks = {};
  const loadedPacks: string[] = [];
  if (needsImpactPack) {
    packs.impact = loadImpactPack(ctx.repoRoot, ctx.methodologyPackDir);
    loadedPacks.push("impact-macros");
  }
  if (needsCameraPack) {
    packs.camera = loadCameraPack(ctx.repoRoot, ctx.methodologyPackDir);
    loadedPacks.push("camera-and-physics");
  }
  if (needsSafetyPack) {
    packs.safety = loadSafetyPack(ctx.repoRoot, ctx.methodologyPackDir);
    loadedPacks.push("safety-protocols");
  }
  if (needsTensionPack) {
    packs.tension = loadTensionPack(ctx.repoRoot, ctx.methodologyPackDir);
    loadedPacks.push("tension-i2v-patterns");
  }

  const style = blueprint.styleSkin ? packs.impact?.skins[blueprint.styleSkin] : undefined;
  if (blueprint.styleSkin && !style) {
    throw new Error(`impact-macros.json is missing style skin '${blueprint.styleSkin}'.`);
  }

  const lintIssues: PromptLintIssue[] = [];
  let protocol: SafetyProtocolEntry | undefined;
  if (blueprint.safetyProtocolId) {
    protocol = packs.safety?.[blueprint.safetyProtocolId];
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
    tensionPattern = packs.tension?.[blueprint.tensionI2vPatternId];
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

  lintSegmentTiming(blueprint, tensionPattern, lintIssues);
  lintMissingEnvironmentFeedback(blueprint, lintIssues);
  lintBareImageShorthands(blueprint, ctx, lintIssues);

  const globalParts = buildGlobalSetupParts(blueprint, ctx, packs, style, protocol, tensionPattern);
  const expandedMacros = new Set<ImpactMacroId>();
  const segmentParts = blueprint.segments.map((segment, index) =>
    buildSegmentParts(segment, index, style, packs, expandedMacros, lintIssues),
  );

  const negativeItems = buildNegativeItems(blueprint, ctx, packs, style, protocol);
  const negativePrompt = joinWithinLimit(negativeItems, NEGATIVE_SEPARATOR, NEGATIVE_LIMIT);
  const negativeBody = negativePrompt || "无";
  const prompt = fitPromptWithinLimit(globalParts, segmentParts, negativeBody);

  return {
    prompt,
    negativePrompt,
    lintIssues,
    metadata: {
      styleSkin: blueprint.styleSkin ?? null,
      neutralBaseline: !style && loadedPacks.length === 0,
      loadedPacks,
      expandedMacros: [...expandedMacros],
      safetyProtocolId: blueprint.safetyProtocolId ?? null,
      tensionI2vPatternId: blueprint.tensionI2vPatternId ?? null,
      segmentCount: blueprint.segments.length,
      targetModelMode: blueprint.targetModelMode,
    },
  };
}
