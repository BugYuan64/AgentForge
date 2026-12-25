import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  type CustomShot,
  type ProjectState,
  ShotIdSchema,
  StoryboardSchema,
} from "../shared/contracts/index.js";
import { sha256String } from "../shared/hash.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import {
  assertSharedShotCodePath,
  assertShotCodePath,
  resolveContainedPath,
} from "../shared/paths.js";

export interface CustomShotWriteResult {
  ok: boolean;
  shotId: string;
  relativePath?: string;
  sha256?: string;
  diagnostics: string[];
  project?: ProjectState;
}

export interface CustomShotBatchEntry {
  shotId: string;
  tsxCode: string;
  presetShot?: CustomShot;
}

export interface CustomShotBatchWriteResult {
  ok: boolean;
  results: CustomShotWriteResult[];
  diagnostics: string[];
  project?: ProjectState;
}

interface CustomShotBatchOptions {
  repoRoot?: string;
  skipTypecheck?: boolean;
  allowedImports?: string[];
  expectedRevision?: number;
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
const FORBIDDEN_CSS_ANIMATION_PROPS = new Set([
  "transition",
  "transitionProperty",
  "transitionDuration",
  "transitionTimingFunction",
  "transitionDelay",
  "animation",
  "animationName",
  "animationDuration",
  "animationTimingFunction",
  "animationDelay",
  "animationIterationCount",
  "animationDirection",
  "animationFillMode",
  "animationPlayState",
]);

const GLOBAL_OBJECTS = new Set(["window", "globalThis", "self", "global"]);

function unwrapExpression(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

function isGlobalObject(node: ts.Expression): boolean {
  const unwrapped = unwrapExpression(node);
  return ts.isIdentifier(unwrapped) && GLOBAL_OBJECTS.has(unwrapped.text);
}

function isStaticOrGlobalNamed(node: ts.Expression, expected: string): boolean {
  const unwrapped = unwrapExpression(node);
  if (ts.isIdentifier(unwrapped)) return unwrapped.text === expected;
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return isGlobalObject(unwrapped.expression) && unwrapped.name.text === expected;
  }
  return false;
}

function nonDeterministicApiDiagnostic(node: ts.Node): string | undefined {
  if (ts.isNewExpression(node) && isStaticOrGlobalNamed(node.expression, "Date")) {
    return "Non-deterministic API in custom shot source: new Date";
  }
  if (ts.isPropertyAccessExpression(node)) {
    const member = node.name.text;
    if (member === "random" && isStaticOrGlobalNamed(node.expression, "Math")) {
      return "Non-deterministic API in custom shot source: Math.random";
    }
    if (member === "now" && isStaticOrGlobalNamed(node.expression, "Date")) {
      return "Non-deterministic API in custom shot source: Date.now";
    }
    if (member === "now" && isStaticOrGlobalNamed(node.expression, "performance")) {
      return "Non-deterministic API in custom shot source: performance.now";
    }
  }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    const member = node.argumentExpression.text;
    if (member === "random" && isStaticOrGlobalNamed(node.expression, "Math")) {
      return "Non-deterministic API in custom shot source: Math.random";
    }
    if (member === "now" && isStaticOrGlobalNamed(node.expression, "Date")) {
      return "Non-deterministic API in custom shot source: Date.now";
    }
    if (member === "now" && isStaticOrGlobalNamed(node.expression, "performance")) {
      return "Non-deterministic API in custom shot source: performance.now";
    }
  }
  return undefined;
}

function collectForbiddenStyleProps(node: ts.Node, out: Set<string>): void {
  if (ts.isExpression(node)) {
    const unwrapped = unwrapExpression(node);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      for (const prop of unwrapped.properties) {
        if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
          const propName =
            ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)
              ? prop.name.text
              : undefined;
          if (propName && FORBIDDEN_CSS_ANIMATION_PROPS.has(propName)) {
            out.add(
              `Forbidden CSS transition/animation in custom shot style: ${propName} (use useCurrentFrame/interpolate/spring instead)`,
            );
          }
        }
      }
    }
  }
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

export function containsJsxSyntax(sourceCode: string): boolean {
  const source = ts.createSourceFile(
    "SharedModule.tsx",
    sourceCode,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  function visit(node: ts.Node): boolean {
    return (
      ts.isJsxElement(node) ||
      ts.isJsxSelfClosingElement(node) ||
      ts.isJsxFragment(node) ||
      ts.forEachChild(node, visit) === true
    );
  }
  return visit(source);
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
    if (!typeOnly) {
      const nonDet = nonDeterministicApiDiagnostic(node);
      if (nonDet) {
        diagnostics.add(nonDet);
      }
      if (
        ts.isJsxAttribute(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "style" &&
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression
      ) {
        collectForbiddenStyleProps(node.initializer.expression, diagnostics);
      }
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

// Reuse installed dependency syntax trees across programs. Each program reads authored files afresh.
const dependencySources = new Map<string, Map<string, ts.SourceFile>>();

function isWithin(directory: string, filename: string): boolean {
  const relative = path.relative(directory, filename);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function typecheckFilesInProcess(
  projectDir: string,
  targetFiles: string[],
  repoRoot: string,
): Map<string, string[]> {
  projectDir = path.resolve(projectDir);
  repoRoot = path.resolve(repoRoot);
  const nodeModules = path.join(repoRoot, "node_modules");
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    baseUrl: nodeModules,
    typeRoots: [path.join(nodeModules, "@types")],
    types: ["react"],
    paths: {
      "videocreator/primitives": [
        path.join(
          repoRoot,
          "domains",
          "video",
          "src",
          "video-code",
          "remotion",
          "primitives",
          "index.tsx",
        ),
      ],
      react: ["@types/react/index.d.ts"],
      "react/*": ["@types/react/*", "react/*"],
      "react-dom": ["@types/react-dom/index.d.ts"],
      "react-dom/*": ["@types/react-dom/*", "react-dom/*"],
      three: ["@types/three/index.d.ts"],
      "three/*": ["@types/three/*", "three/*"],
      "*": ["*"],
    },
  };
  const host = ts.createCompilerHost(compilerOptions, true);
  host.getCurrentDirectory = () => repoRoot;
  const canonicalPath = (filename: string) => host.getCanonicalFileName(path.resolve(filename));
  const normalizeTarget = (filename: string) => path.resolve(projectDir, filename);
  const targetPaths = new Map(
    targetFiles.map((filename) => [
      canonicalPath(normalizeTarget(filename)),
      normalizeTarget(filename),
    ]),
  );
  const sharedFiles = listSharedShotFiles(projectDir);
  const sharedPaths = new Set(sharedFiles.map(canonicalPath));
  const files = [...new Set([...targetPaths.values(), ...sharedFiles])];
  const cacheKey = canonicalPath(repoRoot);
  let sources = dependencySources.get(cacheKey);
  if (!sources) {
    sources = new Map();
    dependencySources.set(cacheKey, sources);
  }
  const sourceCache = sources;
  const compilerLibDir = path.dirname(host.getDefaultLibFileName(compilerOptions));
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (filename, languageVersion, onError, shouldCreateNewSourceFile) => {
    if (
      isWithin(projectDir, filename) ||
      (!isWithin(nodeModules, filename) && !isWithin(compilerLibDir, filename))
    ) {
      return getSourceFile(filename, languageVersion, onError, shouldCreateNewSourceFile);
    }
    const key = canonicalPath(filename);
    const cached = sourceCache.get(key);
    if (cached && !shouldCreateNewSourceFile) return cached;
    const source = getSourceFile(filename, languageVersion, onError, shouldCreateNewSourceFile);
    if (source) sourceCache.set(key, source);
    return source;
  };

  const program = ts.createProgram(files, compilerOptions, host);
  const result = new Map<string, string[]>();
  for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
    const filename = diagnostic.file && canonicalPath(diagnostic.file.fileName);
    const bucket =
      filename && !sharedPaths.has(filename)
        ? (targetPaths.get(filename) ?? "__shared__")
        : "__shared__";
    const formatted = ts.formatDiagnostic(diagnostic, host).trimEnd();
    const messages = result.get(bucket);
    if (messages) messages.push(formatted);
    else result.set(bucket, [formatted]);
  }
  return result;
}

export async function writeCustomShotsBatch(
  workspace: IVideoWorkspace,
  projectId: string,
  entries: CustomShotBatchEntry[],
  options?: CustomShotBatchOptions,
): Promise<CustomShotBatchWriteResult> {
  const results: CustomShotWriteResult[] = entries.map(({ shotId }) => ({
    ok: false,
    shotId,
    diagnostics: [],
  }));
  const failure = (
    diagnostics = results.flatMap((result) => result.diagnostics),
  ): CustomShotBatchWriteResult => ({ ok: false, results, diagnostics });
  try {
    if (entries.length === 0) return failure(["At least one custom shot is required"]);
    const current = workspace.loadProject(projectId);
    if (options?.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
      return failure([
        `Revision conflict: expected ${options.expectedRevision}, found ${current.revision}`,
      ]);
    }
    const project = {
      ...current,
      storyboard: { ...current.storyboard, shots: [...current.storyboard.shots] },
    };
    const { projectDir } = workspace.getProjectPaths(projectId);
    const seen = new Set<string>();
    const staged = entries.flatMap(({ shotId, tsxCode, presetShot }, index) => {
      const result = results[index]!;
      try {
        ShotIdSchema.parse(shotId);
        if (seen.has(shotId)) throw new Error(`Duplicate shot id: ${shotId}`);
        seen.add(shotId);
        const relativePath = assertShotCodePath(shotId, `shots/${shotId}.tsx`);
        const shots = project.storyboard.shots;
        const shotIndex = shots.findIndex((shot) => shot.id === shotId);
        const shot = shots[shotIndex];
        if (presetShot && (!shot || shot.kind === "custom")) {
          if (presetShot.id !== shotId) throw new Error("Preset shot id mismatch");
          shots[shotIndex < 0 ? shots.length : shotIndex] = presetShot;
        } else if (shot?.kind !== "custom") {
          throw new Error(
            shot ? `Shot '${shotId}' is not a custom shot` : `Unknown shot '${shotId}'`,
          );
        }
        if (typeof tsxCode !== "string" || !tsxCode.trim()) {
          throw new Error(`Custom shot '${shotId}' source code cannot be empty.`);
        }
        result.diagnostics = validateCustomShotSource(tsxCode, {
          allowedImports: options?.allowedImports,
        });
        if (result.diagnostics.length) return [];
        const target = resolveContainedPath(projectDir, relativePath);
        const existing = fs.lstatSync(target, { throwIfNoEntry: false });
        if (existing && !existing.isFile())
          throw new Error(`Custom shot path '${relativePath}' must be a regular file`);
        const previous = existing ? fs.readFileSync(target) : undefined;
        return [{ shotId, tsxCode, relativePath, target, previous, result }];
      } catch (error) {
        result.diagnostics.push(error instanceof Error ? error.message : String(error));
        return [];
      }
    });
    if (staged.length !== entries.length) return failure();
    project.storyboard = StoryboardSchema.parse(project.storyboard);

    const written: typeof staged = [];
    let batchDiagnostics: string[] = [];
    try {
      for (const entry of staged) {
        fs.mkdirSync(path.dirname(entry.target), { recursive: true });
        atomicWriteFile(projectDir, entry.target, entry.tsxCode);
        written.push(entry);
      }
      if (!options?.skipTypecheck) {
        const diagnostics = typecheckFilesInProcess(
          projectDir,
          staged.map(({ target }) => target),
          options?.repoRoot ?? process.cwd(),
        );
        for (const { target, result } of staged) result.diagnostics = diagnostics.get(target) ?? [];
        batchDiagnostics = [...diagnostics.values()].flat();
      }

      if (batchDiagnostics.length === 0) {
        project.customShots = { ...project.customShots };
        const updatedAt = new Date().toISOString();
        for (const { shotId, relativePath, tsxCode } of staged) {
          project.customShots[shotId] = { relativePath, sha256: sha256String(tsxCode), updatedAt };
        }
        const saved = workspace.saveProject(project, true);
        for (const { shotId, result } of staged) {
          const { relativePath, sha256 } = project.customShots[shotId]!;
          Object.assign(result, { ok: true, relativePath, sha256 });
        }
        return { ok: true, results, diagnostics: [], project: saved };
      }
    } catch (error) {
      batchDiagnostics.push(error instanceof Error ? error.message : String(error));
    }

    for (const { target, previous, relativePath } of written.reverse()) {
      try {
        if (previous !== undefined) atomicWriteFile(projectDir, target, previous);
        else fs.rmSync(target, { force: true });
      } catch (error) {
        batchDiagnostics.push(`Could not restore ${relativePath}: ${String(error)}`);
      }
    }
    return failure(batchDiagnostics);
  } catch (error) {
    return failure([error instanceof Error ? error.message : String(error)]);
  }
}

export async function writeCustomShot(
  workspace: IVideoWorkspace,
  projectId: string,
  shotId: string,
  tsxCode: string,
  options?: CustomShotBatchOptions & { presetShot?: CustomShot },
): Promise<CustomShotWriteResult> {
  const batch = await writeCustomShotsBatch(
    workspace,
    projectId,
    [{ shotId, tsxCode, presetShot: options?.presetShot }],
    options,
  );
  const result = batch.results[0]!;
  return {
    ...result,
    diagnostics: batch.diagnostics,
    ...(batch.project && { project: batch.project }),
  };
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
    if (typeof tsxCode !== "string" || !tsxCode.trim()) {
      return failure([`Shared module '${moduleName}' source code cannot be empty.`]);
    }
    const diagnostics = validateCustomShotSource(tsxCode, {
      ...options,
      requireComponentExport: false,
      allowSiblingSharedImports: true,
    });
    if (diagnostics.length > 0) {
      return failure(diagnostics);
    }

    const relativePath = assertSharedShotCodePath(moduleName, {
      preferTsx: containsJsxSyntax(tsxCode),
    });
    const project = workspace.loadProject(projectId);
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
        const diagnostics = typecheckFilesInProcess(projectDir, [target], repoRoot);
        if (diagnostics.size > 0) {
          return failure([...diagnostics.values()].flat());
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
