import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type CreationProject,
  type DomainPatchConflict,
  type DomainPatchOperation,
  type DomainPatchResult,
  type DomainWorkspaceHandler,
  EntityIdSchema,
} from "../../platform/contracts/index.js";
import {
  atomicWritePlatformFile,
  normalizePlatformRelativePath,
  PlatformPathError,
  resolveContainedPlatformPath,
} from "../../platform/core/paths.js";

const AssetSchema = z.object({
  artifactId: EntityIdSchema.optional(),
  relativePath: z.string().min(1),
  kind: z.string().min(1),
});
const AutoloadsSchema = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().min(1));
const InputActionsSchema = z.record(z.string().regex(/^[\w./ -]+$/), z.array(z.string().min(1)));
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
  mainScene: z.string().optional(),
  updatedAt: z.string(),
});
const PatchSchema = z.object({
  mainScene: z.string().min(1).optional(),
  autoloads: AutoloadsSchema.optional(),
  inputActions: InputActionsSchema.optional(),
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
});
export type GodotProjectPatch = z.input<typeof PatchSchema>;
type GameWorkspace = z.infer<typeof WorkspaceSchema>;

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

function resolveExplicitWorkspaceRoot(rootAbsolutePath: string): string {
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
  const name = binding.trim().replace(/^key_/i, "");
  if ([...name].length === 1) return name.toUpperCase().codePointAt(0)!;
  if (/^\d{2,8}$/.test(name) && Number(name) > 0 && Number(name) <= 0x7fffff) return Number(name);
  const normalized = name.replace(/[ _]/g, "").toLowerCase();
  if (normalized === "space") return 32;
  const special = specialKeys.findIndex((key) => key.toLowerCase() === normalized);
  if (special >= 0) return (1 << 22) + special + 1;
  const functionKey = /^f([1-9]|[12][0-9]|3[0-5])$/.exec(normalized);
  if (functionKey) return (1 << 22) + 27 + Number(functionKey[1]);
  throw new Error(`Unknown Godot input key '${binding}'`);
}

type Settings = Map<string, Map<string, string>>;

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

function mergeGodotConfig(source: string, settings: Settings): string {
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
    const value = values?.get(entry.key);
    if (value === undefined) continue;
    const trailingSpace = config.slice(entry.valueStart, entry.end).match(/[\t ]*$/)?.[0] ?? "";
    edits.push({ start: entry.valueStart, end: entry.end, text: value + trailingSpace });
    values?.delete(entry.key);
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
  state: Pick<GameWorkspace, "mainScene" | "autoloads" | "inputActions">,
  existing?: string,
  incoming?: string,
): string {
  const settings: Settings = new Map();
  const overlay = incoming?.replace(/^\uFEFF/, "") ?? "";
  for (const entry of configEntries(overlay)) {
    const values = settings.get(entry.section) ?? new Map<string, string>();
    settings.set(entry.section, values);
    if (entry.key) values.set(entry.key, overlay.slice(entry.valueStart, entry.end).trim());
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
  for (const [key, resource] of Object.entries(state.autoloads)) {
    settings.get("autoload")!.set(key, JSON.stringify(`*res://${resource}`));
  }
  for (const [action, bindings] of Object.entries(state.inputActions)) {
    const events = bindings.map(
      (binding) => `Object(InputEventKey,"physical_keycode":${inputKeycode(binding)})`,
    );
    const key = /^[\w./]+$/.test(action) ? action : JSON.stringify(action);
    settings.get("input")!.set(key, `{"deadzone": 0.5, "events": [${events.join(", ")}]}`);
  }
  return mergeGodotConfig(existing ?? "; Engine configuration file.\n", settings);
}

function patchConflict(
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

function writeWorkspaceFiles(root: string, files: Map<string, string | Buffer>): void {
  const prepared = [...files].map(([relativePath, content]) => {
    const target = resolveGamePath(root, relativePath);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new PlatformPathError(`Expected a file at '${relativePath}'`);
    return { target, content, previous: stat && fs.readFileSync(target) };
  });
  let written = 0;
  try {
    for (const { target, content } of prepared) {
      atomicWritePlatformFile(root, target, content);
      written++;
    }
  } catch (error) {
    const errors = [error];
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

export class GameDomainWorkspaceHandler implements DomainWorkspaceHandler {
  readonly kind = "game" as const;

  constructor(private readonly dataRoot: string) {}

  ensureWorkspace(
    project: CreationProject,
    workspaceId: string,
    metadata: Record<string, unknown> = {},
  ) {
    return this.ensureWorkspaceAtRoot(
      project,
      workspaceId,
      resolveGameWorkspace(this.dataRoot, project.id, workspaceId),
      metadata,
    );
  }

  ensureWorkspaceAtRoot(
    project: CreationProject,
    workspaceId: string,
    rootAbsolutePath: string,
    metadata: Record<string, unknown> = {},
  ) {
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
    return { rootRelativePath, revision: state.revision, metadata };
  }

  getRevision(project: CreationProject, workspaceId: string): number {
    return this.getRevisionAtRoot(
      project,
      workspaceId,
      resolveGameWorkspace(this.dataRoot, project.id, workspaceId),
    );
  }

  getRevisionAtRoot(
    _project: CreationProject,
    _workspaceId: string,
    rootAbsolutePath: string,
  ): number {
    return readGameWorkspace(resolveExplicitWorkspaceRoot(rootAbsolutePath))?.revision ?? 1;
  }

  applyPatch(project: CreationProject, patch: DomainPatchOperation): DomainPatchResult {
    return this.applyWorkspacePatch(project, patch);
  }

  applyPatchAtRoot(
    project: CreationProject,
    patch: DomainPatchOperation,
    rootAbsolutePath: string,
  ): DomainPatchResult {
    return this.applyWorkspacePatch(project, patch, rootAbsolutePath);
  }

  private applyWorkspacePatch(
    project: CreationProject,
    patch: DomainPatchOperation,
    rootAbsolutePath?: string,
  ): DomainPatchResult {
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
      if (patch.workspaceKind !== this.kind) {
        return patchConflict(
          patch,
          revision,
          "scope_violation",
          "Patch must target a game workspace",
        );
      }
      if (patch.patchKind !== "godot_project_patch") {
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
      const assets = new Map(current.assets.map((asset) => [asset.relativePath, asset]));
      for (const asset of payload.registerAssets ?? []) {
        const relativePath = resourcePath(root, asset.relativePath);
        assets.set(relativePath, { ...asset, relativePath });
      }
      const next: GameWorkspace = {
        ...current,
        revision: revision + 1,
        updatedAt: new Date().toISOString(),
        mainScene: payload.mainScene ? resourcePath(root, payload.mainScene) : current.mainScene,
        scenes: [
          ...new Set([
            ...current.scenes,
            ...(payload.registerScenes ?? []).map((value) => resourcePath(root, value)),
          ]),
        ],
        scripts: [
          ...new Set([
            ...current.scripts,
            ...(payload.registerScripts ?? []).map((value) => resourcePath(root, value)),
          ]),
        ],
        assets: [...assets.values()],
        autoloads: {
          ...current.autoloads,
          ...Object.fromEntries(
            Object.entries(payload.autoloads ?? {}).map(([key, value]) => [
              key,
              resourcePath(root, value.replace(/^\*/, "")),
            ]),
          ),
        },
        inputActions: { ...current.inputActions, ...payload.inputActions },
      };
      const configPath = resolveGamePath(root, "project.godot");
      const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : undefined;
      let config: string;
      try {
        config = buildGodotProjectConfig(
          project.name,
          next,
          existing,
          files.get("project.godot")?.toString(),
        );
      } catch (error) {
        return patchConflict(patch, revision, "schema_invalid", String(error));
      }
      files.set("project.godot", config);
      files.set("workspace.json", serializeWorkspace(next));
      this.ensureDirectories(root);
      writeWorkspaceFiles(root, files);
      return {
        ok: true,
        workspaceKind: this.kind,
        workspaceId: patch.workspaceId,
        newRevision: next.revision,
        changedPaths: [...files.keys()].map((relative) => `${rootRelativePath}/${relative}`),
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
    for (const directory of ["scenes", "scripts", "assets/models"]) {
      fs.mkdirSync(resolveGamePath(root, directory), { recursive: true });
    }
  }
}
