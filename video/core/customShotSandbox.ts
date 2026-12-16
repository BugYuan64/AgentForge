import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  type CustomShot,
  type ProjectState,
  ShotIdSchema,
  StoryboardSchema,
} from "../contracts/index.js";
import { sha256String } from "./hash.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { assertSharedShotCodePath, assertShotCodePath, resolveContainedPath } from "./paths.js";

export interface CustomShotWriteResult {
  ok: boolean;
  shotId: string;
  relativePath?: string;
  sha256?: string;
  diagnostics: string[];
  project?: ProjectState;
}

export interface SharedModuleWriteResult {
  ok: boolean;
  moduleName: string;
  relativePath?: string;
  sha256?: string;
  diagnostics: string[];
  project?: ProjectState;
}

const MAX_SOURCE_BYTES = 64 * 1024;
const FORBIDDEN_MODULE =
  /^(?:[a-z][a-z0-9+.-]*:|[/\\]|(?:child_process|fs|net|http|https|os|path)(?:[/\\]|$))|(?:^|[/\\])\.\.(?:[/\\]|$)/i;
const SHARED_MODULE_IMPORT = /^\.\/_shared\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}(?:\.(?:js|ts|tsx))?$/;
const SIBLING_SHARED_IMPORT = /^\.\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}(?:\.(?:js|ts|tsx))?$/;
const DEFAULT_IMPORTS = [
  "react",
  "remotion",
  "videocreator/primitives",
  "@remotion/transitions",
  "@remotion/captions",
  "@remotion/shapes",
  "@remotion/paths",
  "@remotion/noise",
  "@remotion/media-utils",
  "lucide-react",
  "three",
  "@remotion/three",
  "@react-three/fiber",
];
const FORBIDDEN_APIS = new Set(["eval", "Function", "require", "fetch", "WebSocket", "process"]);

const GLOBAL_OBJECTS = new Set(["window", "globalThis", "self", "global"]);

function isGlobalObject(node: ts.Expression): boolean {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    node = node.expression;
  }
  return ts.isIdentifier(node) && GLOBAL_OBJECTS.has(node.text);
}

function forbiddenApiName(node: ts.Node): string | undefined {
  const parent = node.parent;
  if (
    ts.isStringLiteralLike(node) &&
    ts.isElementAccessExpression(parent) &&
    parent.argumentExpression === node
  ) {
    return FORBIDDEN_APIS.has(node.text) ? node.text : undefined;
  }
  if (!ts.isIdentifier(node) || !FORBIDDEN_APIS.has(node.text)) return undefined;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return isGlobalObject(parent.expression) ? node.text : undefined;
  }
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent)) &&
    parent.name === node
  )
    return undefined;
  if (ts.isBindingElement(parent) && parent.propertyName === node) {
    const pattern = parent.parent;
    const declaration = pattern.parent;
    if (
      !ts.isVariableDeclaration(declaration) ||
      !declaration.initializer ||
      !isGlobalObject(declaration.initializer)
    )
      return undefined;
  }
  return node.text;
}

export function validateCustomShotSource(
  tsxCode: string,
  options?: {
    allowedImports?: string[];
    requireComponentExport?: boolean;
    allowSiblingSharedImports?: boolean;
  },
): string[] {
  if (Buffer.byteLength(tsxCode, "utf8") > MAX_SOURCE_BYTES) {
    return ["Custom shot source exceeds the 64 KiB limit"];
  }
  const source = ts.createSourceFile(
    "CustomShot.tsx",
    tsxCode,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const diagnostics = new Set<string>();
  const allowed = new Set(
    options?.allowedImports?.length ? options.allowedImports : DEFAULT_IMPORTS,
  );
  const requireComponentExport = options?.requireComponentExport ?? true;
  const allowSiblingSharedImports = options?.allowSiblingSharedImports ?? false;

  function isAllowedRelativeImport(name: string): boolean {
    if (SHARED_MODULE_IMPORT.test(name)) {
      return true;
    }
    if (allowSiblingSharedImports && SIBLING_SHARED_IMPORT.test(name)) {
      return true;
    }
    return false;
  }

  function checkImport(name: string, kind: "module" | "reference"): void {
    const parts = name.split("/");
    const base = name.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
    // A package grants its subpaths. An alias such as videocreator/primitives grants only itself.
    const isRelative = name.startsWith(".");
    const isPermitted = isRelative
      ? isAllowedRelativeImport(name)
      : allowed.has(name) || allowed.has(base);
    if (FORBIDDEN_MODULE.test(name) || /[!?#\\\s]/.test(name) || !isPermitted) {
      diagnostics.add(`Forbidden ${kind} in custom shot source: ${name}`);
    }
  }

  function checkModule(specifier: ts.Node | undefined): void {
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      diagnostics.add("Custom shot imports must use a static module specifier");
    } else {
      checkImport(specifier.text, "module");
    }
  }

  function visit(node: ts.Node, typeOnly = false): void {
    typeOnly ||=
      (ts.isTypeNode(node) &&
        (!ts.isExpressionWithTypeArguments(node) ||
          !ts.isHeritageClause(node.parent) ||
          node.parent.token === ts.SyntaxKind.ImplementsKeyword)) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ((ts.isImportClause(node) ||
        ts.isImportSpecifier(node) ||
        ts.isExportSpecifier(node) ||
        ts.isExportDeclaration(node) ||
        ts.isImportEqualsDeclaration(node)) &&
        node.isTypeOnly);
    const name = typeOnly ? undefined : forbiddenApiName(node);
    if (name) {
      const label =
        name === "Function" ? "new Function" : name === "process" ? "process.env" : name;
      diagnostics.add(`Forbidden API in custom shot source: ${label}`);
    }
    if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
      checkModule(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      checkModule(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      checkModule(node.argument.literal);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      checkModule(node.arguments[0]);
    }
    ts.forEachChild(node, (child) => visit(child, typeOnly));
  }
  visit(source);
  for (const reference of [...source.referencedFiles, ...source.typeReferenceDirectives]) {
    checkImport(reference.fileName, "reference");
  }

  if (requireComponentExport) {
    const hasComponentExport = source.statements.some((statement) => {
      if (ts.isExportAssignment(statement)) {
        return !statement.isExportEquals;
      }
      const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
      if (!modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
        return false;
      }
      return (
        modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) ||
        (ts.isVariableStatement(statement) &&
          Boolean(statement.declarationList.flags & ts.NodeFlags.Const) &&
          statement.declarationList.declarations.some(
            (declaration) =>
              ts.isIdentifier(declaration.name) && declaration.name.text === "CustomShot",
          ))
      );
    });
    if (!hasComponentExport) {
      diagnostics.add(
        "Export the React component as 'export const CustomShot' or 'export default'",
      );
    }
  }
  return [...diagnostics];
}

function atomicWriteFile(projectDir: string, target: string, data: string | Buffer): void {
  const tempDir = resolveContainedPath(projectDir, ".tmp");
  fs.mkdirSync(tempDir, { recursive: true });
  const temporary = path.join(tempDir, `${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, data, { flag: "wx" });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function listSharedShotFiles(projectDir: string): string[] {
  const sharedDir = resolveContainedPath(projectDir, "shots/_shared");
  const stat = fs.lstatSync(sharedDir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    return [];
  }
  return fs
    .readdirSync(sharedDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name))
    .map((entry) => resolveContainedPath(projectDir, `shots/_shared/${entry.name}`))
    .sort((a, b) => a.localeCompare(b));
}

function typecheckShot(
  projectDir: string,
  shotPath: string,
  configKey: string,
  repoRoot: string,
): string[] {
  const safeKey = configKey.replace(/[^a-zA-Z0-9_-]/g, "_");
  const configPath = resolveContainedPath(
    projectDir,
    `.tmp/typecheck-${safeKey}-${randomUUID()}.json`,
  );
  const nodeModules = path.join(repoRoot, "node_modules");
  const tscPath = path.join(nodeModules, "typescript", "bin", "tsc");
  const files = Array.from(new Set([shotPath, ...listSharedShotFiles(projectDir)]));
  const config = {
    compilerOptions: {
      target: "ES2023",
      module: "ESNext",
      moduleResolution: "Bundler",
      allowImportingTsExtensions: true,
      jsx: "react-jsx",
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      baseUrl: nodeModules,
      typeRoots: [path.join(nodeModules, "@types")],
      types: ["react"],
      paths: {
        "videocreator/primitives": [
          path.join(repoRoot, "video", "remotion", "primitives", "index.tsx"),
        ],
        react: ["@types/react/index.d.ts"],
        "react/*": ["@types/react/*", "react/*"],
        "react-dom": ["@types/react-dom/index.d.ts"],
        "react-dom/*": ["@types/react-dom/*", "react-dom/*"],
        three: ["@types/three/index.d.ts"],
        "three/*": ["@types/three/*", "three/*"],
        "*": ["*"],
      },
    },
    files,
  };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config), { flag: "wx" });
  try {
    const result = spawnSync(
      process.execPath,
      [tscPath, "--noEmit", "--pretty", "false", "--project", configPath],
      {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true,
      },
    );
    if (result.status === 0) {
      return [];
    }
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    return output
      ? output.split(/\r?\n/)
      : [result.error?.message ?? `TypeScript exited with ${result.status ?? result.signal}`];
  } finally {
    fs.rmSync(configPath, { force: true });
  }
}

export async function writeCustomShot(
  workspace: IVideoWorkspace,
  projectId: string,
  shotId: string,
  tsxCode: string,
  options?: {
    repoRoot?: string;
    skipTypecheck?: boolean;
    allowedImports?: string[];
    presetShot?: CustomShot;
    expectedRevision?: number;
  },
): Promise<CustomShotWriteResult> {
  const failure = (diagnostics: string[]): CustomShotWriteResult => ({
    ok: false,
    shotId,
    diagnostics,
  });
  try {
    ShotIdSchema.parse(shotId);
    const relativePath = assertShotCodePath(shotId, `shots/${shotId}.tsx`);
    const project = workspace.loadProject(projectId);
    if (options?.expectedRevision !== undefined && project.revision !== options.expectedRevision) {
      return failure([
        `Revision conflict: expected ${options.expectedRevision}, found ${project.revision}`,
      ]);
    }
    const shots = project.storyboard.shots;
    const index = shots.findIndex((entry) => entry.id === shotId);
    const shot = shots[index];
    // Parse the candidate storyboard in memory. Persist it only after the TSX typecheck succeeds.
    if (options?.presetShot && (!shot || shot.kind === "custom")) {
      if (options.presetShot.id !== shotId) return failure(["Preset shot id mismatch"]);
      shots[index < 0 ? shots.length : index] = options.presetShot;
      project.storyboard = StoryboardSchema.parse(project.storyboard);
    } else if (shot?.kind !== "custom") {
      return failure([shot ? `Shot '${shotId}' is not a custom shot` : `Unknown shot '${shotId}'`]);
    }
    const diagnostics = validateCustomShotSource(tsxCode, options);
    if (diagnostics.length > 0) {
      return failure(diagnostics);
    }

    const { projectDir } = workspace.getProjectPaths(projectId);
    const target = resolveContainedPath(projectDir, relativePath);
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) {
      return failure([`Custom shot path '${relativePath}' must be a regular file`]);
    }
    const previous = existing ? fs.readFileSync(target) : undefined;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let committed = false;
    try {
      atomicWriteFile(projectDir, target, tsxCode);
      if (!options?.skipTypecheck) {
        const repoRoot = path.resolve(options?.repoRoot ?? process.cwd());
        const typeErrors = typecheckShot(projectDir, target, shotId, repoRoot);
        if (typeErrors.length > 0) {
          return failure(typeErrors);
        }
      }

      const sha256 = sha256String(tsxCode);
      project.customShots = {
        ...project.customShots,
        [shotId]: { relativePath, sha256, updatedAt: new Date().toISOString() },
      };
      const saved = workspace.saveProject(project, true);
      committed = true;
      return { ok: true, shotId, relativePath, sha256, diagnostics: [], project: saved };
    } finally {
      if (!committed) {
        if (previous !== undefined) {
          atomicWriteFile(projectDir, target, previous);
        } else {
          fs.rmSync(target, { force: true });
        }
      }
    }
  } catch (error) {
    return failure([error instanceof Error ? error.message : String(error)]);
  }
}

export async function writeSharedShotModule(
  workspace: IVideoWorkspace,
  projectId: string,
  moduleName: string,
  tsxCode: string,
  options?: { repoRoot?: string; skipTypecheck?: boolean; allowedImports?: string[] },
): Promise<SharedModuleWriteResult> {
  const failure = (diagnostics: string[]): SharedModuleWriteResult => ({
    ok: false,
    moduleName,
    diagnostics,
  });
  try {
    const relativePath = assertSharedShotCodePath(moduleName);
    const project = workspace.loadProject(projectId);
    const diagnostics = validateCustomShotSource(tsxCode, {
      ...options,
      requireComponentExport: false,
      allowSiblingSharedImports: true,
    });
    if (diagnostics.length > 0) {
      return failure(diagnostics);
    }

    const { projectDir } = workspace.getProjectPaths(projectId);
    const target = resolveContainedPath(projectDir, relativePath);
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) {
      return failure([`Shared module path '${relativePath}' must be a regular file`]);
    }
    const previous = existing ? fs.readFileSync(target) : undefined;
    const sharedDir = path.dirname(target);
    const sharedDirExisted = fs.existsSync(sharedDir);
    fs.mkdirSync(sharedDir, { recursive: true });
    let committed = false;
    try {
      atomicWriteFile(projectDir, target, tsxCode);
      if (!options?.skipTypecheck) {
        const repoRoot = path.resolve(options?.repoRoot ?? process.cwd());
        const typeErrors = typecheckShot(
          projectDir,
          target,
          `shared-${path.posix.basename(relativePath)}`,
          repoRoot,
        );
        if (typeErrors.length > 0) {
          return failure(typeErrors);
        }
      }

      const sha256 = sha256String(tsxCode);
      const saved = workspace.saveProject(project, true);
      committed = true;
      return { ok: true, moduleName, relativePath, sha256, diagnostics: [], project: saved };
    } finally {
      if (!committed) {
        if (previous !== undefined) {
          atomicWriteFile(projectDir, target, previous);
        } else {
          fs.rmSync(target, { force: true });
          if (!sharedDirExisted) {
            try {
              fs.rmdirSync(sharedDir);
            } catch {
              // Ignore if non-empty or already removed.
            }
          }
        }
      }
    }
  } catch (error) {
    return failure([error instanceof Error ? error.message : String(error)]);
  }
}
