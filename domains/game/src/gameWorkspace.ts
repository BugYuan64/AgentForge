import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type CheckResult,
  type CreationProject,
  type DomainPatchConflict,
  type DomainPatchOperation,
  type DomainPatchResult,
  EntityIdSchema,
  type WorkspaceArtifactResolver,
  type WorkspaceRef,
} from "../../../platform/contracts/index.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
export interface GameEngineWorkspaceDriver {
  readonly engineId: string;
  readonly toolId: string;
  readonly patchKinds: readonly string[];
  ensureWorkspace(project: CreationProject, workspaceId: string, root: string): WorkspaceRef;
  readRevision(project: CreationProject, workspaceId: string, root: string): number;
  applyPatch(
    project: CreationProject,
    operation: DomainPatchOperation,
    options?: {
      workspaceRootOverride?: string;
      artifactResolver?: WorkspaceArtifactResolver;
    },
  ): DomainPatchResult;
}

const AssetSchema = z.object({
  artifactId: EntityIdSchema.optional(),
  relativePath: z.string().min(1),
  kind: z.string().min(1),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/i)
    .optional(),
  bundleId: z.string().min(1).optional(),
  importSettings: z.record(z.string(), z.unknown()).optional(),
  license: z.string().min(1).optional(),
  provenance: z.record(z.string(), z.unknown()).optional(),
});
const AutoloadsSchema = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().min(1));
const InputActionsSchema = z.record(z.string().regex(/^[\w./ -]+$/), z.array(z.string().min(1)));
const RenderingMethodSchema = z.enum(["forward_plus", "mobile", "gl_compatibility"]);
const PhysicsLayersSchema = z.record(
  z.string().regex(/^(?:[1-9]|[12]\d|3[0-2])$/),
  z.string().min(1),
);
const WorkspaceDimensionSchema = z.enum(["2d", "3d"]);
const CreationModeSchema = z.enum(["direct_generate", "guided_debug"]);
const ViewportSizeSchema = z.tuple([z.number().int().positive(), z.number().int().positive()]);
const defaultBusLayoutPath = "default_bus_layout.tres";

const WorkspaceSchema = z.object({
  schemaVersion: z.literal(1),
  workspaceId: EntityIdSchema,
  engine: z.literal("godot4"),
  revision: z.number().int().positive(),
  scenes: z.array(z.string()),
  scripts: z.array(z.string()),
  assets: z.array(AssetSchema),
  autoloads: AutoloadsSchema,
  inputActions: InputActionsSchema,
  configInputActions: z.array(z.string()).optional(),
  mainScene: z.string().optional(),
  dimension: WorkspaceDimensionSchema.optional(),
  viewportSize: ViewportSizeSchema.optional(),
  renderingMethod: RenderingMethodSchema.optional(),
  audioBuses: z.array(z.string().min(1)).optional(),
  physicsLayers: PhysicsLayersSchema.optional(),
  exportPresets: z.array(z.string().min(1)).optional(),
  promptSpecId: z.string().min(1).optional(),
  proposalBundleId: z.string().min(1).optional(),
  proposalOptionId: z.string().min(1).optional(),
  creationMode: CreationModeSchema.optional(),
  latestVerifiedSlicePath: z.string().min(1).optional(),
  latestExport: z.record(z.string(), z.unknown()).optional(),
  updatedAt: z.string(),
});
const PatchSchema = z.object({
  mainScene: z.string().min(1).optional(),
  autoloads: AutoloadsSchema.optional(),
  inputActions: InputActionsSchema.optional(),
  dimension: WorkspaceDimensionSchema.optional(),
  viewportSize: ViewportSizeSchema.optional(),
  renderingMethod: RenderingMethodSchema.optional(),
  audioBuses: z.array(z.string().min(1)).optional(),
  physicsLayers: PhysicsLayersSchema.optional(),
  exportPresets: z.array(z.string().min(1)).optional(),
  promptSpecId: z.string().min(1).optional(),
  proposalBundleId: z.string().min(1).optional(),
  proposalOptionId: z.string().min(1).optional(),
  creationMode: CreationModeSchema.optional(),
  latestVerifiedSlicePath: z.string().min(1).optional(),
  latestExport: z.record(z.string(), z.unknown()).optional(),
  registerAssets: z.array(AssetSchema).optional(),
  registerScenes: z.array(z.string().min(1)).optional(),
  registerScripts: z.array(z.string().min(1)).optional(),
  writeFiles: z
    .array(
      z.object({
        relativePath: z.string(),
        content: z.string(),
        encoding: z.enum(["utf8", "base64"]).default("utf8"),
      }),
    )
    .optional(),
  deleteFiles: z.array(z.string().min(1)).optional(),
});
export type GodotProjectPatch = z.input<typeof PatchSchema>;
export type GameWorkspace = z.infer<typeof WorkspaceSchema>;

export interface GodotExportPresetInput {
  name: string;
  platform: string;
  exportPath: string;
  runnable?: boolean;
  dedicatedServer?: boolean;
  customFeatures?: string;
  exportFilter?: "all_resources" | "selected_scenes" | "resources" | "exclude";
  options?: Record<string, string | number | boolean>;
}

export function resolveGamePath(root: string, relativePath: string): string {
  const segments = relativePath.replaceAll("\\", "/").split("/");
  if (
    segments.some(
      (segment) =>
        segment === ".." ||
        (segment !== "." && /[. ]$/.test(segment)) ||
        /[:<>"|?*\x00-\x1f]/.test(segment) ||
        /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(
          segment,
        ),
    )
  ) {
    throw new PlatformPathError(`Unsafe Godot workspace path '${relativePath}'`);
  }
  return resolveContainedPlatformPath(root, relativePath);
}

function resourcePath(root: string, value: string): string {
  const relativePath = value.replace(/^res:\/\//, "");
  resolveGamePath(root, relativePath);
  return normalizePlatformRelativePath(relativePath);
}

function workspaceRelativePath(projectId: string, workspaceId: string): string {
  return `creation-projects/${EntityIdSchema.parse(projectId)}/workspaces/game/${EntityIdSchema.parse(workspaceId)}`;
}

export function resolveGameWorkspace(
  dataRoot: string,
  projectId: string,
  workspaceId: string,
): string {
  return resolveGamePath(dataRoot, workspaceRelativePath(projectId, workspaceId));
}

export function resolveExplicitWorkspaceRoot(rootAbsolutePath: string): string {
  const root = path.resolve(rootAbsolutePath);
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new PlatformPathError(`Symlink traversal rejected: ${root}`);
  }
  return fs.existsSync(root) ? fs.realpathSync(root) : root;
}

export function readGameWorkspace(root: string): GameWorkspace | undefined {
  const filename = resolveGamePath(root, "workspace.json");
  if (!fs.existsSync(filename)) return undefined;
  return WorkspaceSchema.parse(JSON.parse(fs.readFileSync(filename, "utf8")));
}

function initialWorkspace(workspaceId: string): GameWorkspace {
  return {
    schemaVersion: 1,
    workspaceId,
    engine: "godot4",
    revision: 1,
    scenes: [],
    scripts: [],
    assets: [],
    autoloads: {},
    inputActions: {},
    updatedAt: new Date().toISOString(),
  };
}

const specialKeys = [
  "Escape",
  "Tab",
  "Backtab",
  "Backspace",
  "Enter",
  "KPEnter",
  "Insert",
  "Delete",
  "Pause",
  "Print",
  "SysReq",
  "Clear",
  "Home",
  "End",
  "Left",
  "Up",
  "Right",
  "Down",
  "PageUp",
  "PageDown",
  "Shift",
  "Ctrl",
  "Meta",
  "Alt",
  "CapsLock",
  "NumLock",
  "ScrollLock",
];

function inputKeycode(binding: string): number {
  const name = binding.trim().replace(/^(?:key_|key(?=[a-z]$)|digit(?=\d$))/i, "");
  if ([...name].length === 1) return name.toUpperCase().codePointAt(0)!;
  if (/^\d{2,8}$/.test(name) && Number(name) > 0 && Number(name) <= 0x7fffff) return Number(name);
  const normalized = name.replace(/[ _]/g, "").toLowerCase();
  if (normalized === "space") return 32;
  const aliases: Record<string, string> = { return: "enter", esc: "escape", control: "ctrl" };
  const specialName =
    aliases[normalized] ?? normalized.replace(/^arrow(?=left$|right$|up$|down$)/, "");
  const special = specialKeys.findIndex((key) => key.toLowerCase() === specialName);
  if (special >= 0) return (1 << 22) + special + 1;
  const functionKey = /^f([1-9]|[12][0-9]|3[0-5])$/.exec(normalized);
  if (functionKey) return (1 << 22) + 27 + Number(functionKey[1]);
  throw new Error(`Unknown Godot input key '${binding}'`);
}

const mouseButtonIndices: Record<string, number> = {
  mouse_left: 1,
  mouse_button_left: 1,
  mouse_right: 2,
  mouse_button_right: 2,
  mouse_middle: 3,
  mouse_button_middle: 3,
  mouse_wheel_up: 4,
  mouse_wheel_down: 5,
  mouse_wheel_left: 6,
  mouse_wheel_right: 7,
  mouse_xbutton1: 8,
  mouse_xbutton2: 9,
};

function buildGodotInputEvent(binding: string): string {
  const normalized = binding
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const mouseIndex = mouseButtonIndices[normalized];
  if (mouseIndex !== undefined) {
    return `Object(InputEventMouseButton,"button_index":${mouseIndex})`;
  }
  const joyMatch = /^joy(?:pad)?_button_(\d+)$/.exec(normalized);
  if (joyMatch) {
    const buttonIndex = Number(joyMatch[1]);
    if (!Number.isSafeInteger(buttonIndex) || buttonIndex < 0 || buttonIndex > 15) {
      throw new Error(`Godot joypad button index out of range (expected 0..15): '${binding}'`);
    }
    return `Object(InputEventJoypadButton,"button_index":${buttonIndex})`;
  }
  const axisMatch = /^joy(?:pad)?_axis_([0-9])_(pos|neg)$/.exec(normalized);
  if (axisMatch) {
    const axisValue = axisMatch[2] === "neg" ? "-1.0" : "1.0";
    return `Object(InputEventJoypadMotion,"axis":${axisMatch[1]},"axis_value":${axisValue})`;
  }
  const triggerMatch = /^joy(?:pad)?_([lr])t$/.exec(normalized);
  if (triggerMatch) {
    const axis = triggerMatch[1] === "l" ? 4 : 5;
    return `Object(InputEventJoypadMotion,"axis":${axis},"axis_value":1.0)`;
  }
  return `Object(InputEventKey,"physical_keycode":${inputKeycode(binding)})`;
}

export function buildDefaultBusLayoutTres(buses: readonly string[]): string {
  const names = new Set(buses.map((bus) => bus.trim()));
  names.delete("");
  names.delete("Master");
  const lines = ['[gd_resource type="AudioBusLayout" format=3]', "", "[resource]"];
  let index = 0;
  for (const name of names) {
    const bus = `bus/${++index}`;
    lines.push(
      `${bus}/name = &${JSON.stringify(name)}`,
      `${bus}/solo = false`,
      `${bus}/mute = false`,
      `${bus}/bypass_fx = false`,
      `${bus}/volume_db = 0.0`,
      `${bus}/send = &"Master"`,
    );
  }
  return `${lines.join("\n")}\n`;
}

type Settings = Map<string, Map<string, string>>;

function formatInputActionKey(action: string): string {
  return /^[\w./]+$/.test(action) ? action : JSON.stringify(action);
}

function godotConfigKey(section: string, key: string): string {
  return section === "input" ? formatInputActionKey(unquoteGodotString(key) ?? key) : key;
}

// A Godot value can span lines when it contains an array, dictionary, or Object variant.
function valueEnd(config: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < config.length; i++) {
    const char = config[i];
    if (quoted) {
      if (char === "\\") i++;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ";") {
      if (depth === 0) return i;
      i = config.indexOf("\n", i);
      if (i === -1) break;
    } else if (char === "[" || char === "{" || char === "(") depth++;
    else if (char === "]" || char === "}" || char === ")") depth--;
    else if (depth === 0 && (char === "\n" || char === "\r")) return i;
  }
  return config.length;
}

function configEntries(config: string) {
  const token =
    /^[\t ]*(?:\[([^\]\r\n]+)\][\t ]*(?:;[^\r\n]*)?$|("(?:[^"\\]|\\.)*"|[\w./ -]+?)[\t ]*=)/gm;
  const entries: Array<{
    section: string;
    key?: string;
    start: number;
    valueStart: number;
    end: number;
  }> = [];
  let section = "";
  for (let match = token.exec(config); match; match = token.exec(config)) {
    const [, header, key] = match;
    const valueStart = token.lastIndex;
    if (header !== undefined) section = header;
    if (key !== undefined) token.lastIndex = valueEnd(config, valueStart);
    entries.push({ section, key, start: match.index, valueStart, end: token.lastIndex });
  }
  return entries;
}

function mergeGodotConfig(
  source: string,
  settings: Settings,
  deletions?: Map<string, Set<string>>,
): string {
  const config = source.replace(/^\uFEFF/, "");
  const newline = config.includes("\r\n") ? "\r\n" : "\n";
  const edits: Array<{ start: number; end: number; text: string }> = [];
  let section = "";
  const insertMissing = (end: number) => {
    const remaining = settings.get(section);
    settings.delete(section);
    if (!remaining?.size) return;
    const prefix = end && config[end - 1] !== "\n" ? newline : "";
    const text = Array.from(remaining, ([key, value]) => `${key}=${value}${newline}`).join("");
    edits.push({ start: end, end, text: `${prefix}${text}${section ? newline : ""}` });
  };
  for (const entry of configEntries(config)) {
    if (entry.key === undefined) {
      insertMissing(entry.start);
      section = entry.section;
      continue;
    }
    const values = settings.get(section);
    const key = godotConfigKey(section, entry.key);
    const value = values?.get(key);
    if (value === undefined) {
      if (deletions?.get(section)?.has(entry.key)) {
        const lineBreak = config.indexOf("\n", entry.end);
        edits.push({
          start: entry.start,
          end: lineBreak === -1 ? config.length : lineBreak + 1,
          text: "",
        });
      }
      continue;
    }
    const trailingSpace = config.slice(entry.valueStart, entry.end).match(/[\t ]*$/)?.[0] ?? "";
    edits.push({ start: entry.valueStart, end: entry.end, text: value + trailingSpace });
    values?.delete(key);
  }
  insertMissing(config.length);
  let merged = config;
  for (const { start, end, text } of edits.reverse()) {
    merged = merged.slice(0, start) + text + merged.slice(end);
  }
  for (const [name, values] of settings) {
    if (!merged.endsWith("\n")) merged += newline;
    merged += `${newline}[${name}]${newline}`;
    for (const [key, value] of values) merged += `${key}=${value}${newline}`;
  }
  return merged;
}

export function buildGodotProjectConfig(
  name: string,
  state: Pick<
    GameWorkspace,
    | "mainScene"
    | "autoloads"
    | "inputActions"
    | "configInputActions"
    | "dimension"
    | "viewportSize"
    | "renderingMethod"
    | "audioBuses"
    | "physicsLayers"
  >,
  existing?: string,
  incoming?: string,
  deletions?: Map<string, Set<string>>,
): string {
  const settings: Settings = new Map();
  const overlay = incoming?.replace(/^\uFEFF/, "") ?? "";
  for (const entry of configEntries(overlay)) {
    const values = settings.get(entry.section) ?? new Map<string, string>();
    settings.set(entry.section, values);
    if (entry.key && !deletions?.get(entry.section)?.has(entry.key)) {
      values.set(
        godotConfigKey(entry.section, entry.key),
        overlay.slice(entry.valueStart, entry.end).trim(),
      );
    }
  }
  for (const section of ["", "application", "autoload", "input"]) {
    if (!settings.has(section)) settings.set(section, new Map());
  }
  settings.get("")!.set("config_version", "5");
  const application = settings.get("application")!;
  if (existing === undefined && !application.has("config/name")) {
    application.set("config/name", JSON.stringify(name));
  }
  if (state.mainScene)
    application.set("run/main_scene", JSON.stringify(`res://${state.mainScene}`));
  if (state.viewportSize) {
    const display = settings.get("display") ?? new Map<string, string>();
    display.set("window/size/viewport_width", String(state.viewportSize[0]));
    display.set("window/size/viewport_height", String(state.viewportSize[1]));
    const existingDisplay = parseGodotIniSections(existing ?? "").get("display");
    for (const [key, value] of [
      ["window/stretch/mode", '"canvas_items"'],
      ["window/stretch/aspect", '"keep"'],
    ] as const) {
      if (!display.has(key) && !existingDisplay?.has(key)) display.set(key, value);
    }
    settings.set("display", display);
  }
  if (state.audioBuses?.length) {
    const audio = settings.get("audio") ?? new Map<string, string>();
    audio.set("buses/default_bus_layout", JSON.stringify(`res://${defaultBusLayoutPath}`));
    settings.set("audio", audio);
  }
  if (state.renderingMethod) {
    const rendering = settings.get("rendering") ?? new Map<string, string>();
    rendering.set("renderer/rendering_method", JSON.stringify(state.renderingMethod));
    settings.set("rendering", rendering);
  }
  if (state.physicsLayers && Object.keys(state.physicsLayers).length > 0) {
    const layerNames = settings.get("layer_names") ?? new Map<string, string>();
    const prefix = state.dimension === "2d" ? "2d_physics" : "3d_physics";
    for (const [layer, label] of Object.entries(state.physicsLayers)) {
      layerNames.set(`${prefix}/layer_${layer}`, JSON.stringify(label));
    }
    settings.set("layer_names", layerNames);
  }
  for (const [key, resource] of Object.entries(state.autoloads)) {
    settings.get("autoload")!.set(key, JSON.stringify(`*res://${resource}`));
  }
  const configInputActions = new Set(state.configInputActions);
  for (const [action, bindings] of Object.entries(state.inputActions)) {
    if (configInputActions.has(action)) continue;
    const events = bindings.map((binding) => buildGodotInputEvent(binding));
    settings
      .get("input")!
      .set(formatInputActionKey(action), `{"deadzone": 0.5, "events": [${events.join(", ")}]}`);
  }
  return mergeGodotConfig(existing ?? "; Engine configuration file.\n", settings, deletions);
}

function parseGodotIniSections(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  const config = text.replace(/^\uFEFF/, "");
  let current = "";
  sections.set(current, new Map());
  for (const entry of configEntries(config)) {
    if (entry.key === undefined) {
      current = entry.section;
      if (!sections.has(current)) sections.set(current, new Map());
      continue;
    }
    const map = sections.get(current) ?? new Map<string, string>();
    sections.set(current, map);
    map.set(entry.key, config.slice(entry.valueStart, entry.end).trim());
  }
  return sections;
}

function unquoteGodotString(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function extractGodotProjectConfigOverrides(incoming: string, root: string) {
  const sections = parseGodotIniSections(incoming);
  const scene = unquoteGodotString(sections.get("application")?.get("run/main_scene"));
  const display = sections.get("display");
  const viewportDimension = (key: string) =>
    z
      .number()
      .int()
      .positive()
      .safeParse(Number(display?.get(`window/size/viewport_${key}`))).data;
  const renderingMethod = RenderingMethodSchema.safeParse(
    unquoteGodotString(sections.get("rendering")?.get("renderer/rendering_method")),
  ).data;
  const autoloads = new Map<string, string>();
  for (const [name, raw] of sections.get("autoload") ?? []) {
    const resource = unquoteGodotString(raw);
    if (resource?.startsWith("*res://") && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      autoloads.set(name, resourcePath(root, resource.slice(1)));
    }
  }
  const physicsLayers = { "2d": new Map<string, string>(), "3d": new Map<string, string>() };
  for (const [key, raw] of sections.get("layer_names") ?? []) {
    const match = /^(2d|3d)_physics\/layer_([1-9]|[12]\d|3[0-2])$/.exec(key);
    const label = unquoteGodotString(raw);
    if (match && label) physicsLayers[match[1] as "2d" | "3d"].set(match[2]!, label);
  }
  const inputActionNames = [...(sections.get("input")?.keys() ?? [])]
    .map((key) => unquoteGodotString(key))
    .filter((name): name is string => name !== undefined && /^[\w./ -]+$/.test(name));
  return {
    mainScene: scene?.startsWith("res://") ? resourcePath(root, scene) : undefined,
    viewportWidth: viewportDimension("width"),
    viewportHeight: viewportDimension("height"),
    renderingMethod,
    autoloads,
    physicsLayers,
    inputActionNames,
  };
}

function formatGodotValue(value: string | number | boolean): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "0";
  return JSON.stringify(value);
}

export function readExportPresetsConfig(root: string): Array<{
  index: number;
  name: string;
  platform: string;
  exportPath: string;
  runnable: boolean;
}> {
  const cfgPath = resolveGamePath(root, "export_presets.cfg");
  if (!isFile(cfgPath)) return [];
  const sections = parseGodotIniSections(fs.readFileSync(cfgPath, "utf8"));
  const presets: Array<{
    index: number;
    name: string;
    platform: string;
    exportPath: string;
    runnable: boolean;
  }> = [];
  for (const [section, entries] of sections) {
    const match = /^preset\.(\d+)$/.exec(section);
    if (!match) continue;
    const index = Number.parseInt(match[1]!, 10);
    const name = unquoteGodotString(entries.get("name"));
    const platform = unquoteGodotString(entries.get("platform")) ?? "";
    const exportPath = unquoteGodotString(entries.get("export_path")) ?? "";
    const runnable = entries.get("runnable") === "true";
    if (name) {
      presets.push({ index, name, platform, exportPath, runnable });
    }
  }
  return presets.sort((a, b) => a.index - b.index);
}

export function listExportPresetNames(root: string): string[] {
  return readExportPresetsConfig(root).map((preset) => preset.name);
}

export function upsertExportPresetConfig(
  root: string,
  preset: GodotExportPresetInput,
): { configPath: string; presetIndex: number; presets: string[]; created: boolean } {
  if (/[\r\n\0]/.test(preset.name) || !preset.name.trim() || preset.name.length > 120) {
    throw new Error(`Invalid Godot export preset name '${preset.name}'`);
  }
  const cfgPath = resolveGamePath(root, "export_presets.cfg");
  const existing = isFile(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
  const sections = existing
    ? parseGodotIniSections(existing)
    : new Map<string, Map<string, string>>();
  let targetIndex = -1;
  let maxIndex = -1;
  for (const [section, entries] of sections) {
    const match = /^preset\.(\d+)$/.exec(section);
    if (!match) continue;
    const idx = Number.parseInt(match[1]!, 10);
    if (idx > maxIndex) maxIndex = idx;
    if (unquoteGodotString(entries.get("name")) === preset.name.trim()) {
      targetIndex = idx;
    }
  }
  const created = targetIndex === -1;
  if (created) targetIndex = maxIndex + 1;
  const presetSection = `preset.${targetIndex}`;
  const optionsSection = `preset.${targetIndex}.options`;
  const patchSettings: Settings = new Map();
  const presetEntries = new Map<string, string>([
    ["name", JSON.stringify(preset.name.trim())],
    ["platform", JSON.stringify(preset.platform.trim())],
    ["runnable", preset.runnable === false ? "false" : "true"],
    ["dedicated_server", preset.dedicatedServer === true ? "true" : "false"],
    ["custom_features", JSON.stringify(preset.customFeatures ?? "")],
    ["export_filter", JSON.stringify(preset.exportFilter ?? "all_resources")],
    ["export_path", JSON.stringify(preset.exportPath.trim())],
  ]);
  patchSettings.set(presetSection, presetEntries);
  if (preset.options && Object.keys(preset.options).length > 0) {
    const optionEntries = new Map<string, string>();
    for (const [k, v] of Object.entries(preset.options)) {
      optionEntries.set(k, formatGodotValue(v));
    }
    patchSettings.set(optionsSection, optionEntries);
  } else if (!sections.has(optionsSection)) {
    patchSettings.set(optionsSection, new Map());
  }
  const merged = mergeGodotConfig(existing, patchSettings);
  atomicWritePlatformFile(root, cfgPath, merged.endsWith("\n") ? merged : `${merged}\n`);
  return {
    configPath: cfgPath,
    presetIndex: targetIndex,
    presets: listExportPresetNames(root),
    created,
  };
}

export function patchConflict(
  patch: DomainPatchOperation,
  actualRevision: number,
  code: DomainPatchConflict["code"],
  message: string,
): DomainPatchResult {
  return {
    ok: false,
    conflict: {
      code,
      workspaceKind: "game",
      workspaceId: patch.workspaceId,
      expectedRevision: patch.baseRevision,
      actualRevision,
      message,
      details: {},
    },
  };
}

function writeWorkspaceFiles(
  root: string,
  files: Map<string, string | Buffer>,
  deletePaths: string[] = [],
): void {
  const prepared = [...files].map(([relativePath, content]) => {
    const target = resolveGamePath(root, relativePath);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new PlatformPathError(`Expected a file at '${relativePath}'`);
    return { target, content, previous: stat && fs.readFileSync(target) };
  });
  const preparedDeletes = deletePaths.map((relativePath) => {
    const target = resolveGamePath(root, relativePath);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new PlatformPathError(`Expected a file at '${relativePath}'`);
    return { target, previous: stat && fs.readFileSync(target) };
  });
  let written = 0;
  let deleted = 0;
  try {
    for (const { target, content } of prepared) {
      atomicWritePlatformFile(root, target, content);
      written++;
    }
    for (const { target, previous } of preparedDeletes) {
      if (previous !== undefined) {
        fs.rmSync(target, { force: true });
      }
      deleted++;
    }
  } catch (error) {
    const errors: unknown[] = [error];
    for (const { target, previous } of preparedDeletes.slice(0, deleted).reverse()) {
      if (previous === undefined) continue;
      try {
        atomicWritePlatformFile(root, target, previous);
      } catch (rollbackError) {
        errors.push(rollbackError);
      }
    }
    for (const { target, previous } of prepared.slice(0, written).reverse()) {
      try {
        if (previous) atomicWritePlatformFile(root, target, previous);
        else fs.rmSync(target, { force: true });
      } catch (rollbackError) {
        errors.push(rollbackError);
      }
    }
    if (errors.length > 1)
      throw new AggregateError(errors, "Godot workspace write and rollback failed");
    throw error;
  }
}

function serializeWorkspace(state: GameWorkspace): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

export function fileHeader(filename: string, size: number): Buffer {
  const handle = fs.openSync(filename, "r");
  try {
    const header = Buffer.alloc(size);
    return header.subarray(0, fs.readSync(handle, header));
  } finally {
    fs.closeSync(handle);
  }
}

export function isFile(filename: string): boolean {
  return fs.statSync(filename, { throwIfNoEntry: false })?.isFile() ?? false;
}

function hasGlbMagic(filename: string): boolean {
  return isFile(filename) && fileHeader(filename, 4).toString("ascii") === "glTF";
}

const ignoredGodotDirectories = new Set([
  ".git",
  ".godot",
  ".vc-game",
  "exports",
  "reports",
  "node_modules",
]);

export function* listGameSourceFiles(
  root: string,
  extensions: readonly string[] = [".gd", ".tscn", ".tres"],
): Generator<string> {
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  const directories = [""];
  while (directories.length > 0) {
    const directory = directories.pop()!;
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !ignoredGodotDirectories.has(entry.name.toLowerCase())) {
        directories.push(relative);
      } else if (entry.isFile() && extensions.includes(path.extname(entry.name).toLowerCase())) {
        yield relative;
      }
    }
  }
}

const godotQuotedString = /"(?:[^"\\]|\\[\s\S])*"/.source;
const godotResourceId = String.raw`(?:${godotQuotedString}|[\w.-]+)`;

function* godotResourceReferences(source: string) {
  // Consume quoted strings and comments so resource syntax inside them is skipped.
  const tokens = new RegExp(
    String.raw`^[\t ]*\[(?<tag>ext_resource|sub_resource)\s+(?<attributes>(?:${godotQuotedString}|[^"\]\r\n])*)\]|;[^\r\n]*|\b(?<call>ExtResource|SubResource)\s*\(\s*(?<id>${godotResourceId})\s*\)|${godotQuotedString}`,
    "gm",
  );
  const attribute = new RegExp(String.raw`(\w+)\s*=\s*(${godotResourceId})`, "g");
  for (const token of source.matchAll(tokens)) {
    const { tag, attributes, call, id } = token.groups!;
    if (tag && attributes) {
      const fields = new Map(
        Array.from(attributes.matchAll(attribute), ([, key, value]) => [
          key,
          unquoteGodotString(value),
        ]),
      );
      yield { tag, id: fields.get("id"), resource: fields.get("path") };
    } else if (call && id) {
      yield { call, id: unquoteGodotString(id) };
    }
  }
}

function* gdscriptResourcePaths(source: string): Generator<string> {
  const string = String.raw`(?:"""(?:\\[\s\S]|"(?!"")|[^"\\])*"""|'''(?:\\[\s\S]|'(?!'')|[^'\\])*'''|${godotQuotedString}|'(?:[^'\\]|\\[\s\S])*')`;
  const trivia = /(?:\s|#[^\r\n]*(?=[\r\n]|$))*/.source;
  // Match a complete literal argument before advancing over unrelated strings.
  const tokens = new RegExp(
    String.raw`#[^\r\n]*|(?<!\p{ID_Continue})(?:preload|load)${trivia}\(${trivia}(?<literal>${string})${trivia}\)|${string}`,
    "gu",
  );
  for (const match of source.matchAll(tokens)) {
    const literal = match.groups?.literal;
    if (!literal) continue;
    const quotes = literal.startsWith(literal[0]!.repeat(3)) ? 3 : 1;
    const resource = literal.slice(quotes, -quotes).replace(/\\(["'\\])/g, "$1");
    if (resource.startsWith("res://")) yield resource;
  }
}

export function validateGodotWorkspace(
  root: string,
): Pick<CheckResult, "verdict" | "summary" | "metrics"> {
  const errors: string[] = [];
  const state = readGameWorkspace(root);
  if (!state) errors.push("Missing workspace.json");
  const configPath = resolveGamePath(root, "project.godot");
  const config = isFile(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const preamble = config.split(/^\s*\[/m, 1)[0] ?? "";
  if (!/^\s*config_version\s*=\s*5\s*(?:;[^\r\n]*)?$/m.test(preamble)) {
    errors.push("project.godot must declare config_version=5");
  }
  function verifyFile(resource: string, source: string): string | undefined {
    try {
      const filename = resolveGamePath(root, resource.replace(/^res:\/\//, ""));
      if (isFile(filename)) {
        if (/\.glb$/i.test(filename) && !hasGlbMagic(filename))
          errors.push(`${source}: '${resource}' has invalid GLB magic`);
        return filename;
      }
      errors.push(`${source}: '${resource}' does not exist`);
    } catch (error) {
      errors.push(`${source}: ${String(error)}`);
    }
    return undefined;
  }
  const scenes = new Set(state?.scenes ?? []);
  if (state?.mainScene) scenes.add(state.mainScene);
  const scripts = new Set(state?.scripts ?? []);
  const resources = new Set<string>();
  for (const relative of listGameSourceFiles(root)) {
    if (/\.tscn$/i.test(relative)) scenes.add(relative);
    else if (/\.gd$/i.test(relative)) scripts.add(relative);
    else resources.add(relative);
  }
  const application = config
    .split(/^\s*\[application\]\s*(?:;[^\r\n]*)?$/m)[1]
    ?.split(/^\s*\[/m, 1)[0];
  const declaredMain = application?.match(/^\s*run\/main_scene\s*=\s*("(?:[^"\\]|\\.)*")/m)?.[1];
  if (declaredMain) {
    const resource = JSON.parse(declaredMain) as string;
    // UID-based configuration can be backed by the explicit scene recorded in workspace.json.
    if (!resource.startsWith("uid://") || !state?.mainScene)
      scenes.add(resource.replace(/^res:\/\//, ""));
  }
  for (const scene of scenes) {
    const filename = verifyFile(scene, "Scene");
    if (!filename || !/\.tscn$/i.test(filename)) continue;
    const declarations = new Set<string>();
    const references = new Map<string, { call: string; id: string }>();
    for (const { tag, call, id, resource } of godotResourceReferences(
      fs.readFileSync(filename, "utf8"),
    )) {
      if (id !== undefined) {
        if (tag)
          declarations.add(`${tag === "ext_resource" ? "ExtResource" : "SubResource"}:${id}`);
        if (call) references.set(`${call}:${id}`, { call, id });
      }
      if (
        tag === "ext_resource" &&
        resource &&
        /\.(?:glb|gltf|gd|tscn|tres|res|gdshader|png|jpg|jpeg|webp|svg|wav|ogg|mp3|ttf|otf|woff2|hdr|exr)$/i.test(
          resource,
        )
      ) {
        verifyFile(resource, scene);
      }
    }
    for (const [key, { call, id }] of references) {
      if (!declarations.has(key)) errors.push(`${scene}: undefined ${call}('${id}')`);
    }
  }
  for (const script of scripts) {
    const filename = verifyFile(script, "Script");
    if (!filename || !/\.gd$/i.test(filename)) continue;
    for (const resource of new Set(gdscriptResourcePaths(fs.readFileSync(filename, "utf8")))) {
      verifyFile(resource, script);
    }
  }
  const busLayout = unquoteGodotString(
    parseGodotIniSections(config).get("audio")?.get("buses/default_bus_layout"),
  );
  if (busLayout !== undefined) {
    const filename = verifyFile(busLayout, "project.godot buses/default_bus_layout");
    if (filename && /\.tres$/i.test(filename)) {
      const source = fs.readFileSync(filename, "utf8");
      if (!/^(?:\s|;[^\r\n]*)*\[gd_resource\b[^\r\n]*\btype\s*=\s*"AudioBusLayout"/.test(source)) {
        errors.push(`${busLayout}: expected an AudioBusLayout resource`);
      }
      resources.add(busLayout.replace(/^res:\/\//, ""));
    }
  }
  for (const resource of resources) {
    const filename = verifyFile(resource, "Resource");
    if (!filename) continue;
    for (const { tag, resource: dependency } of godotResourceReferences(
      fs.readFileSync(filename, "utf8"),
    )) {
      if (tag === "ext_resource" && dependency?.startsWith("res://")) {
        verifyFile(dependency, resource);
      }
    }
  }
  for (const [name, resource] of Object.entries(state?.autoloads ?? {})) {
    verifyFile(resource.replace(/^\*/, ""), `Autoload '${name}'`);
  }
  for (const asset of state?.assets ?? []) verifyFile(asset.relativePath, "Asset");
  const exportPresetsCfg = resolveGamePath(root, "export_presets.cfg");
  let exportPresetCount = 0;
  if (isFile(exportPresetsCfg)) {
    try {
      exportPresetCount = listExportPresetNames(root).length;
    } catch (error) {
      errors.push(`export_presets.cfg: ${String(error)}`);
    }
  }
  return {
    verdict: errors.length ? "failed" : "passed",
    summary: errors.length
      ? errors.join(". ")
      : "Godot 4 workspace configuration and declared resources are valid",
    metrics: {
      errors,
      sceneCount: scenes.size,
      scriptCount: scripts.size,
      autoloadCount: Object.keys(state?.autoloads ?? {}).length,
      assetCount: state?.assets.length ?? 0,
      exportPresetCount,
    },
  };
}

export function validateGodotScriptSource(content: string | undefined): asserts content is string {
  const body = content
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const header = body?.find(
    (line) => !/^@tool(?:\s*#.*)?$/.test(line) && !/^@icon\("[^"\r\n]+"\)(?:\s*#.*)?$/.test(line),
  );
  const type = '(?:[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*|"[^"\\r\\n]+")';
  const declaration = new RegExp(
    `^(?:extends\\s+${type}|class_name\\s+[A-Za-z_]\\w*(?:\\s+extends\\s+${type})?)\\s*(?:#.*)?$`,
  );
  if (!content || !header || !declaration.test(header)) {
    throw new Error("GDScript requires a valid 'extends' or 'class_name' header");
  }
}

export class GodotWorkspaceDriver implements GameEngineWorkspaceDriver {
  readonly engineId = "godot4";
  readonly toolId = "godot";
  readonly patchKinds = ["godot_project_patch"] as const;

  constructor(private readonly dataRoot: string) {}

  ensureWorkspace(
    project: CreationProject,
    workspaceId: string,
    rootAbsolutePath: string,
  ): WorkspaceRef {
    const rootRelativePath = workspaceRelativePath(project.id, workspaceId);
    const root = resolveExplicitWorkspaceRoot(rootAbsolutePath);
    const stored = readGameWorkspace(root);
    const state = stored ?? initialWorkspace(workspaceId);
    const files = new Map<string, string>();
    if (!fs.existsSync(resolveGamePath(root, "project.godot"))) {
      files.set("project.godot", buildGodotProjectConfig(project.name, state));
    }
    if (!stored) files.set("workspace.json", serializeWorkspace(state));
    this.ensureDirectories(root);
    writeWorkspaceFiles(root, files);
    return {
      kind: "game",
      workspaceId,
      rootRelativePath,
      revision: state.revision,
      metadata: { engine: this.engineId },
    };
  }

  readRevision(_project: CreationProject, _workspaceId: string, root: string): number {
    return readGameWorkspace(resolveExplicitWorkspaceRoot(root))?.revision ?? 1;
  }

  stageCandidate(
    project: CreationProject,
    patch: DomainPatchOperation,
    root: string,
    artifactResolver?: WorkspaceArtifactResolver,
  ): DomainPatchResult {
    return this.applyPatch(project, patch, { workspaceRootOverride: root, artifactResolver });
  }

  checkWorkspace(root: string) {
    return validateGodotWorkspace(resolveExplicitWorkspaceRoot(root));
  }

  applyPatch(
    project: CreationProject,
    patch: DomainPatchOperation,
    options?: { workspaceRootOverride?: string; artifactResolver?: WorkspaceArtifactResolver },
  ): DomainPatchResult {
    const rootAbsolutePath = options?.workspaceRootOverride;
    let revision = 1;
    try {
      const rootRelativePath = workspaceRelativePath(project.id, patch.workspaceId);
      const root =
        rootAbsolutePath === undefined
          ? resolveGamePath(this.dataRoot, rootRelativePath)
          : resolveExplicitWorkspaceRoot(rootAbsolutePath);
      const current = readGameWorkspace(root) ?? initialWorkspace(patch.workspaceId);
      revision = current.revision;
      if (patch.baseRevision !== revision) {
        return patchConflict(
          patch,
          revision,
          "revision_conflict",
          `Expected workspace revision ${patch.baseRevision}, found ${revision}`,
        );
      }
      if (
        patch.workspaceKind !== "game" ||
        (patch.payload.engine !== undefined &&
          patch.payload.engine !== this.engineId &&
          patch.payload.engine !== this.toolId)
      ) {
        return patchConflict(
          patch,
          revision,
          "scope_violation",
          "Patch must target a Godot 4 game workspace",
        );
      }
      if (patch.patchKind !== this.patchKinds[0]) {
        return patchConflict(
          patch,
          revision,
          "unsupported_patch",
          `Unsupported game patch '${patch.patchKind}'`,
        );
      }
      const payload = PatchSchema.parse(patch.payload);
      const files = new Map<string, string | Buffer>();
      const targetKeys = new Set<string>();
      for (const { relativePath, content, encoding } of payload.writeFiles ?? []) {
        const target = resolveGamePath(root, relativePath);
        const relative = path.relative(root, target).split(path.sep).join("/");
        const key = relative.toLowerCase();
        if (
          key === "workspace.json" ||
          (key === "project.godot" && relative !== key) ||
          targetKeys.has(key)
        ) {
          throw new PlatformPathError(
            `Reserved or duplicate Godot workspace file '${relativePath}'`,
          );
        }
        targetKeys.add(key);
        const decoded = encoding === "base64" ? Buffer.from(content, "base64") : content;
        if (typeof decoded !== "string" && decoded.toString("base64") !== content) {
          return patchConflict(
            patch,
            revision,
            "schema_invalid",
            `Invalid base64 file content for '${relativePath}'`,
          );
        }
        files.set(relative, decoded);
      }
      const deletePaths: string[] = [];
      const deletedKeys = new Set<string>();
      for (const rawDelete of payload.deleteFiles ?? []) {
        const stripped = rawDelete.replace(/^res:\/\//, "");
        const target = resolveGamePath(root, stripped);
        const relative = path.relative(root, target).split(path.sep).join("/");
        const key = relative.toLowerCase();
        if (!relative || relative === "." || key === "workspace.json" || key === "project.godot") {
          throw new PlatformPathError(
            `Cannot delete protected Godot workspace file '${rawDelete}'`,
          );
        }
        if (targetKeys.has(key)) {
          throw new PlatformPathError(
            `Conflicting write and delete for Godot workspace file '${rawDelete}'`,
          );
        }
        if (!deletedKeys.has(key)) {
          deletedKeys.add(key);
          deletePaths.push(relative);
        }
      }
      const assets = new Map(
        current.assets
          .filter((asset) => !deletedKeys.has(asset.relativePath.toLowerCase()))
          .map((asset) => [asset.relativePath, asset]),
      );
      for (const asset of payload.registerAssets ?? []) {
        const relativePath = resourcePath(root, asset.relativePath);
        assets.set(relativePath, { ...asset, relativePath });
      }
      const retainedAutoloads = Object.fromEntries(
        Object.entries(current.autoloads).filter(
          ([, resource]) =>
            !deletedKeys.has(resource.replace(/^\*?(?:res:\/\/)?/, "").toLowerCase()),
        ),
      );
      const incoming = files.get("project.godot")?.toString();
      const overrides =
        incoming === undefined ? undefined : extractGodotProjectConfigOverrides(incoming, root);
      const mainScene = payload.mainScene
        ? resourcePath(root, payload.mainScene)
        : (overrides?.mainScene ?? current.mainScene);
      const dimension =
        payload.dimension ??
        current.dimension ??
        (overrides?.physicsLayers["2d"].size && !overrides.physicsLayers["3d"].size
          ? "2d"
          : overrides?.physicsLayers["3d"].size
            ? "3d"
            : undefined);
      const incomingLayers = overrides?.physicsLayers[dimension ?? "3d"];
      const physicsLayers =
        payload.physicsLayers ??
        (incomingLayers?.size
          ? { ...current.physicsLayers, ...Object.fromEntries(incomingLayers) }
          : current.physicsLayers);
      const width = overrides?.viewportWidth ?? current.viewportSize?.[0];
      const height = overrides?.viewportHeight ?? current.viewportSize?.[1];
      const configInputActions = new Set([
        ...(current.configInputActions ?? []),
        ...(overrides?.inputActionNames ?? []),
      ]);
      for (const name of Object.keys(payload.inputActions ?? {})) configInputActions.delete(name);
      const next: GameWorkspace = {
        ...current,
        revision: revision + 1,
        updatedAt: new Date().toISOString(),
        mainScene: mainScene && !deletedKeys.has(mainScene.toLowerCase()) ? mainScene : undefined,
        scenes: [
          ...new Set([
            ...current.scenes.filter((scene) => !deletedKeys.has(scene.toLowerCase())),
            ...(payload.registerScenes ?? []).map((value) => resourcePath(root, value)),
          ]),
        ],
        scripts: [
          ...new Set([
            ...current.scripts.filter((script) => !deletedKeys.has(script.toLowerCase())),
            ...(payload.registerScripts ?? []).map((value) => resourcePath(root, value)),
          ]),
        ],
        assets: [...assets.values()],
        autoloads: {
          ...retainedAutoloads,
          ...Object.fromEntries(overrides?.autoloads ?? []),
          ...Object.fromEntries(
            Object.entries(payload.autoloads ?? {}).map(([key, value]) => [
              key,
              resourcePath(root, value.replace(/^\*/, "")),
            ]),
          ),
        },
        inputActions: {
          ...current.inputActions,
          ...Object.fromEntries((overrides?.inputActionNames ?? []).map((name) => [name, []])),
          ...payload.inputActions,
        },
        configInputActions: configInputActions.size ? [...configInputActions] : undefined,
        dimension,
        viewportSize:
          payload.viewportSize ??
          (width !== undefined && height !== undefined ? [width, height] : undefined),
        renderingMethod:
          payload.renderingMethod ?? overrides?.renderingMethod ?? current.renderingMethod,
        ...(payload.audioBuses !== undefined ? { audioBuses: payload.audioBuses } : {}),
        physicsLayers,
        ...(payload.exportPresets !== undefined ? { exportPresets: payload.exportPresets } : {}),
        ...(payload.promptSpecId !== undefined ? { promptSpecId: payload.promptSpecId } : {}),
        ...(payload.proposalBundleId !== undefined
          ? { proposalBundleId: payload.proposalBundleId }
          : {}),
        ...(payload.proposalOptionId !== undefined
          ? { proposalOptionId: payload.proposalOptionId }
          : {}),
        ...(payload.creationMode !== undefined ? { creationMode: payload.creationMode } : {}),
        ...(payload.latestVerifiedSlicePath !== undefined
          ? { latestVerifiedSlicePath: payload.latestVerifiedSlicePath }
          : {}),
        ...(payload.latestExport !== undefined ? { latestExport: payload.latestExport } : {}),
      };
      if (
        next.audioBuses?.length &&
        (payload.audioBuses !== undefined ||
          (!targetKeys.has(defaultBusLayoutPath) &&
            !fs.existsSync(resolveGamePath(root, defaultBusLayoutPath))))
      ) {
        if (
          deletedKeys.has(defaultBusLayoutPath) ||
          (targetKeys.has(defaultBusLayoutPath) && !files.has(defaultBusLayoutPath))
        ) {
          throw new PlatformPathError(`Conflicting write or delete for '${defaultBusLayoutPath}'`);
        }
        files.set(defaultBusLayoutPath, buildDefaultBusLayoutTres(next.audioBuses));
      }
      const removedAutoloads = Object.keys(current.autoloads).filter(
        (key) => !Object.hasOwn(next.autoloads, key),
      );
      const deletions = new Map([["autoload", new Set(removedAutoloads)]]);
      const configPath = resolveGamePath(root, "project.godot");
      const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : undefined;
      let config: string;
      try {
        config = buildGodotProjectConfig(project.name, next, existing, incoming, deletions);
      } catch (error) {
        return patchConflict(patch, revision, "schema_invalid", String(error));
      }
      files.set("project.godot", config);
      files.set("workspace.json", serializeWorkspace(next));
      this.ensureDirectories(root);
      writeWorkspaceFiles(root, files, deletePaths);
      return {
        ok: true,
        workspaceKind: "game",
        workspaceId: patch.workspaceId,
        newRevision: next.revision,
        changedPaths: [...new Set([...files.keys(), ...deletePaths])].map(
          (relative) => `${rootRelativePath}/${relative}`,
        ),
        summary: patch.summary || "Updated Godot workspace",
      };
    } catch (error) {
      if (error instanceof PlatformPathError)
        return patchConflict(patch, revision, "scope_violation", error.message);
      if (error instanceof z.ZodError)
        return patchConflict(patch, revision, "schema_invalid", error.message);
      throw error;
    }
  }

  private ensureDirectories(root: string): void {
    for (const directory of [
      "scenes",
      "scripts",
      "assets/models",
      "assets/textures",
      "assets/audio",
      "assets/fonts",
      "assets/shaders",
      "assets/resources",
    ]) {
      fs.mkdirSync(resolveGamePath(root, directory), { recursive: true });
    }
  }
}
