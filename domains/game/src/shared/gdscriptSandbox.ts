import fs from "node:fs";
import path from "node:path";
import { listGameSourceFiles, validateGodotScriptSource } from "../gameWorkspace.js";

export interface GameSourceIssue {
  code: string;
  severity: "error" | "warning";
  relativePath: string;
  line?: number;
  message: string;
}

export interface GameSourceValidationResult {
  ok: boolean;
  issues: GameSourceIssue[];
  blockingIssues: GameSourceIssue[];
  warnings: GameSourceIssue[];
}

const DEFAULT_MAX_SOURCE_BYTES = 256 * 1024;
const VALID_SHADER_TYPES = new Set(["canvas_item", "spatial", "particles", "sky", "fog"]);
const FENCE_LANGUAGES_BY_EXTENSION: Readonly<Record<string, readonly string[]>> = {
  ".gd": ["gdscript", "gd"],
  ".tscn": ["tscn"],
  ".tres": ["tres"],
  ".gdshader": ["gdshader", "glsl", "shader"],
  ".glsl": ["glsl", "gdshader", "shader"],
  ".shader": ["shader", "gdshader", "glsl"],
  ".txt": ["text"],
};
const GAME_FENCE_LANGUAGES = new Set(["", ...Object.values(FENCE_LANGUAGES_BY_EXTENSION).flat()]);
const GODOT_STRING_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

const BLOCKED_GDSCRIPT_PATTERNS: ReadonlyArray<{
  code: string;
  regex: RegExp;
  message: string;
}> = [
  {
    code: "GDSCRIPT_OS_EXECUTE",
    regex: /\bOS\s*\.\s*(?:execute|create_process|create_instance|shell_open|kill)\s*\(/g,
    message: "Direct OS process execution or shell invocation is blocked by default.",
  },
  {
    code: "GDSCRIPT_JS_EVAL",
    regex: /\bJavaScriptBridge\s*\.\s*eval\s*\(/g,
    message: "JavaScriptBridge.eval() is blocked by default.",
  },
  {
    code: "GDSCRIPT_OS_ENV",
    regex: /\bOS\s*\.\s*(?:get_environment|set_environment|unset_environment)\s*\(/g,
    message: "Direct access to process environment variables is blocked by default.",
  },
  {
    code: "GDSCRIPT_DYNAMIC_CODE",
    regex: /\b(?:GDScript\s*\.\s*new|ClassDB\s*\.\s*instantiate)\s*\(/g,
    message: "Dynamic script or class instantiation is blocked by default.",
  },
  {
    code: "GDSCRIPT_NETWORK_API",
    regex:
      /\b(?:HTTPRequest|HTTPClient|TCPServer|StreamPeerTCP|UDPServer|PacketPeerUDP|WebSocketPeer|ENetMultiplayerPeer|WebRTCPeerConnection|PacketPeerDTLS|StreamPeerTLS)\b/g,
    message: "Direct network sockets/HTTP APIs are blocked by default.",
  },
  {
    code: "GDSCRIPT_SANDBOX_ESCAPE",
    regex:
      /\b(?:DirAccess\s*\.\s*remove_absolute|ProjectSettings\s*\.\s*(?:save_custom|globalize_path))\s*\(/g,
    message:
      "Filesystem escape or global settings mutation outside the project sandbox is blocked.",
  },
  {
    code: "GDSCRIPT_THREAD_API",
    regex: /\bThread\s*\.\s*new\s*\(/g,
    message: "Raw Thread.new() spawning is blocked by default.",
  },
];

interface GdscriptLiteral {
  value: string;
  end: number;
}

function decodeGodotString(raw: string): string {
  return raw.replace(
    /\\(?:u([\da-fA-F]{4})|U([\da-fA-F]{6})|(\r?\n|[^\r\n]))/g,
    (match: string, shortHex?: string, longHex?: string, escapedCharacter?: string) => {
      const hex = shortHex ?? longHex;
      if (hex !== undefined) {
        const codePoint = Number.parseInt(hex, 16);
        return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
      }
      if (escapedCharacter === undefined) return match;
      if (escapedCharacter.endsWith("\n")) return "";
      return GODOT_STRING_ESCAPES[escapedCharacter] ?? escapedCharacter;
    },
  );
}

function stripGdscriptCommentsAndStrings(
  source: string,
  literals?: Map<number, GdscriptLiteral>,
): string {
  let out = "";
  let i = 0;
  let quote: string | undefined;
  let quoteStart = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next3 = source.slice(i, i + 3);
    if (quote) {
      if (ch === "\\") {
        out += source.slice(i, i + 2).replace(/[^\r\n]/g, " ");
        i += 2;
        continue;
      }
      if (source.startsWith(quote, i)) {
        const end = i + quote.length;
        literals?.set(quoteStart, {
          value:
            source[quoteStart - 1] === "r"
              ? source.slice(quoteStart + quote.length, i)
              : decodeGodotString(source.slice(quoteStart + quote.length, i)),
          end,
        });
        out += " ".repeat(quote.length);
        quote = undefined;
        i = end;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = next3 === ch.repeat(3) ? next3 : ch;
      quoteStart = i;
      // Keep one placeholder per literal so its position survives whitespace matching.
      out += (literals ? '"' : " ") + " ".repeat(quote.length - 1);
      i += quote.length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineOfIndex(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) {
    if (source[i] === "\n") line += 1;
  }
  return line;
}

export function extractFencedGameCode(raw: string, targetPath: string): string {
  const extension = path.extname(targetPath).toLowerCase();
  const preferred = FENCE_LANGUAGES_BY_EXTENSION[extension] ?? [];
  const fences = /^[\t ]*(\x60{3,})([^\r\n\x60]*)\r?\n([\s\S]*?)^[\t ]*\1\x60*[\t ]*(?=\r?$)/gm;
  let matched: string | undefined;
  let fallback: string | undefined;
  for (const [, , label, content] of raw.matchAll(fences)) {
    const language = label!.trim().toLowerCase();
    if (!GAME_FENCE_LANGUAGES.has(language)) continue;
    if (language && language === extension.slice(1)) return content!.trim();
    if (preferred.includes(language)) matched ??= content!.trim();
    fallback ??= content!.trim();
  }
  return matched ?? fallback ?? raw.trim();
}

function readOptionalGameFile(root: string, name: string): string {
  const filename = path.join(root, name);
  if (!fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return "";
  return fs.readFileSync(filename, "utf8");
}

function readInputActions(projectRoot: string): Set<string> {
  const actions = new Set<string>();
  let inInput = false;
  for (const line of readOptionalGameFile(projectRoot, "project.godot").split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]\s*(?:;.*)?$/.exec(line);
    if (section) {
      inInput = section[1] === "input";
    } else if (inInput) {
      const key = /^\s*(?:"((?:[^"\\]|\\.)*)"|([^"=;#[\]]+?))\s*=/.exec(line);
      if (key) actions.add(key[1] === undefined ? key[2]! : decodeGodotString(key[1]));
    }
  }
  return actions;
}

function readAudioBuses(projectRoot: string): Set<string> {
  const buses = new Set(["Master"]);
  const workspaceSource = readOptionalGameFile(projectRoot, "workspace.json");
  if (workspaceSource.trim()) {
    try {
      const workspace = JSON.parse(workspaceSource.replace(/^\uFEFF/, "")) as {
        audioBuses?: unknown;
      } | null;
      if (Array.isArray(workspace?.audioBuses)) {
        for (const name of workspace.audioBuses) {
          if (typeof name === "string" && name.trim()) buses.add(name.trim());
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // A malformed workspace file can still have a valid bus layout.
    }
  }
  const layout = readOptionalGameFile(projectRoot, "default_bus_layout.tres");
  for (const match of layout.matchAll(/^[\t ]*bus\/\d+\/name\s*=\s*&?"((?:[^"\\]|\\.)*)"/gm)) {
    buses.add(decodeGodotString(match[1]!));
  }
  return buses;
}

function* literalCallArguments(
  code: string,
  literals: ReadonlyMap<number, GdscriptLiteral>,
  start: number,
  limit: number,
): Generator<GdscriptLiteral> {
  const literalStart = /\s*[&r]?"/y;
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    const char = code[i]!;
    if (depth === 0 && (char === "," || char === ")")) {
      literalStart.lastIndex = start;
      const literal = literalStart.test(code)
        ? literals.get(literalStart.lastIndex - 1)
        : undefined;
      if (literal && literal.end <= i && !code.slice(literal.end, i).trim()) yield literal;
      if (char === ")" || --limit === 0) return;
      start = i + 1;
    } else if ("([{".includes(char)) {
      depth++;
    } else if (")]}".includes(char)) {
      depth--;
    }
  }
}

function isStubGameScript(code: string): boolean {
  const declaration = /\s*(?:extends|class_name)[\t ]+[^;\r\n]+(?=\r?$)/my;
  const functionStart = /\s*(?:static[\t ]+)?func[\t ]+\w+[\t ]*\(/y;
  const passBody =
    /[\t ]*(?:->[\t ]*[^;\r\n:]+)?[\t ]*:[\t ]*(?:\r?\n\s+)?pass[\t ]*;?[\t ]*(?=\r?$)/my;
  let start = 0;
  while (start < code.length) {
    declaration.lastIndex = start;
    if (declaration.test(code)) {
      start = declaration.lastIndex;
      continue;
    }
    functionStart.lastIndex = start;
    if (!functionStart.test(code)) return !code.slice(start).trim();

    let depth = 1;
    let end = functionStart.lastIndex;
    for (; end < code.length && depth > 0; end++) {
      if (code[end] === "(") depth++;
      if (code[end] === ")") depth--;
    }
    passBody.lastIndex = end;
    if (depth > 0 || !passBody.test(code)) return false;
    start = passBody.lastIndex;
  }
  return true;
}

export function validateCrossFileGameReferences(
  projectRoot: string,
  options?: { strictInputMap?: boolean },
): GameSourceIssue[] {
  const issues: GameSourceIssue[] = [];
  if (!fs.lstatSync(projectRoot, { throwIfNoEntry: false })?.isDirectory()) return issues;

  const actions = readInputActions(projectRoot);
  const buses = readAudioBuses(projectRoot);
  for (const relativePath of listGameSourceFiles(projectRoot, [".gd"])) {
    const source = fs.readFileSync(path.join(projectRoot, relativePath), "utf8");
    const literals = new Map<number, GdscriptLiteral>();
    const code = stripGdscriptCommentsAndStrings(source, literals);
    const undeclaredBus = (bus: string, index: number) => {
      if (!buses.has(bus)) {
        issues.push({
          code: "GDSCRIPT_UNDECLARED_AUDIO_BUS",
          severity: "warning",
          relativePath,
          line: lineOfIndex(source, index),
          message: `Audio bus '${bus}' is not declared in the workspace or bus layout.`,
        });
      }
    };

    const calls =
      /(?<!\.)\b(?:Input\s*\.\s*(is_action_pressed|is_action_just_pressed|is_action_just_released|get_action_strength|get_axis|get_vector)|AudioServer\s*\.\s*get_bus_index)\s*\(/g;
    for (const match of code.matchAll(calls)) {
      const method = match[1];
      const limit = method === "get_vector" ? 4 : method === "get_axis" ? 2 : 1;
      for (const { value } of literalCallArguments(
        code,
        literals,
        match.index + match[0].length,
        limit,
      )) {
        if (method === undefined) {
          undeclaredBus(value, match.index);
        } else if (!value.startsWith("ui_") && !actions.has(value)) {
          issues.push({
            code: "GDSCRIPT_UNDECLARED_INPUT_ACTION",
            severity: options?.strictInputMap ? "error" : "warning",
            relativePath,
            line: lineOfIndex(source, match.index),
            message: `Input action '${value}' is not declared in project.godot.`,
          });
        }
      }
    }
    for (const match of code.matchAll(/\.\s*bus\s*=\s*&?"/g)) {
      const literal = literals.get(match.index + match[0].length - 1);
      if (literal && /^[\t ]*(?:[;\r\n]|$)/.test(code.slice(literal.end))) {
        undeclaredBus(literal.value, match.index);
      }
    }

    const lowerPath = relativePath.toLowerCase();
    if (
      lowerPath !== "scripts/main.gd" &&
      !/(?:^|\/)(?:test|tests)\//.test(lowerPath) &&
      isStubGameScript(code)
    ) {
      issues.push({
        code: "GDSCRIPT_STUB_ONLY",
        severity: "warning",
        relativePath,
        line: 1,
        message: "Gameplay script contains only stub declarations or pass statements.",
      });
    }
  }
  return issues;
}

function makeResult(issues: GameSourceIssue[]): GameSourceValidationResult {
  const blockingIssues = issues.filter((issue) => issue.severity === "error");
  const warnings = issues.filter((issue) => issue.severity === "warning");
  return { ok: blockingIssues.length === 0, issues, blockingIssues, warnings };
}

export function validateGameWriteFile(
  relativePath: string,
  content: string | Buffer,
  options: { allowSystemCalls?: boolean; maxSourceBytes?: number } = {},
): GameSourceValidationResult {
  const issues: GameSourceIssue[] = [];
  const normalized = relativePath.replaceAll("\\", "/");
  const lower = normalized.toLowerCase();
  const maxBytes = options.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES;
  const byteLength = Buffer.isBuffer(content) ? content.length : Buffer.byteLength(content, "utf8");

  if (lower.endsWith(".gd")) {
    if (byteLength > maxBytes) {
      issues.push({
        code: "GDSCRIPT_TOO_LARGE",
        severity: "error",
        relativePath: normalized,
        message: `GDScript exceeds max size of ${maxBytes} bytes (${byteLength} bytes).`,
      });
      return makeResult(issues);
    }
    const text = Buffer.isBuffer(content) ? content.toString("utf8") : content;
    try {
      validateGodotScriptSource(text);
    } catch (error) {
      issues.push({
        code: "GDSCRIPT_INVALID_HEADER",
        severity: "error",
        relativePath: normalized,
        line: 1,
        message: error instanceof Error ? error.message : String(error),
      });
    }

    const stripped = stripGdscriptCommentsAndStrings(text);
    if (!options.allowSystemCalls) {
      const literals = new Map<number, GdscriptLiteral>();
      const code = stripGdscriptCommentsAndStrings(text, literals);
      const fileCalls = /\bFileAccess\s*\.\s*(?:open|open_encrypted|file_exists)\s*\(/g;
      for (const match of code.matchAll(fileCalls)) {
        const start = match.index + match[0].length;
        for (const { value } of literalCallArguments(code, literals, start, 1)) {
          if (/^(?:[A-Za-z]:[\\/]|[\\/]|\.\.(?:[\\/]|$))/.test(value)) {
            issues.push({
              code: "GDSCRIPT_ABSOLUTE_FILE_ACCESS",
              severity: "error",
              relativePath: normalized,
              line: lineOfIndex(text, match.index),
              message:
                "Literal absolute and parent-relative FileAccess paths are blocked by default.",
            });
          }
        }
      }
      for (const pattern of BLOCKED_GDSCRIPT_PATTERNS) {
        pattern.regex.lastIndex = 0;
        const match = pattern.regex.exec(stripped);
        if (match) {
          issues.push({
            code: pattern.code,
            severity: "error",
            relativePath: normalized,
            line: lineOfIndex(stripped, match.index),
            message: pattern.message,
          });
        }
      }
    }

    const lines = stripped.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (/\bwhile\s+true\s*:/.test(lines[i]!)) {
        const window = lines.slice(i, i + 25).join("\n");
        if (!/\b(?:break|return|await|quit)\b/.test(window)) {
          issues.push({
            code: "GDSCRIPT_LOOP_RISK",
            severity: "warning",
            relativePath: normalized,
            line: i + 1,
            message: "Unbounded 'while true:' loop without nearby break/return/await/quit.",
          });
        }
      }
    }

    for (const match of text.matchAll(/\b(?:preload|load)\s*\(\s*["']([^"']+)["']\s*\)/g)) {
      const target = match[1]!;
      if (
        target.includes("..") ||
        /^[A-Za-z]:[\\/]/.test(target) ||
        /^\/(?:etc|usr|var|bin|tmp|home|root)\//.test(target)
      ) {
        issues.push({
          code: "GDSCRIPT_UNSAFE_RESOURCE_PATH",
          severity: "warning",
          relativePath: normalized,
          line: lineOfIndex(text, match.index ?? 0),
          message: `Resource load target '${target}' escapes res:// sandbox conventions.`,
        });
      }
    }
    return makeResult(issues);
  }

  if (lower.endsWith(".gdshader")) {
    if (byteLength > maxBytes) {
      issues.push({
        code: "SHADER_TOO_LARGE",
        severity: "error",
        relativePath: normalized,
        message: `Shader exceeds max size of ${maxBytes} bytes (${byteLength} bytes).`,
      });
      return makeResult(issues);
    }
    const text = Buffer.isBuffer(content) ? content.toString("utf8") : content;
    const match = /^\s*shader_type\s+([a-z_]+)\s*;/m.exec(text);
    if (!match || !VALID_SHADER_TYPES.has(match[1]!)) {
      issues.push({
        code: "SHADER_INVALID_TYPE",
        severity: "error",
        relativePath: normalized,
        line: 1,
        message:
          "Godot shader must declare a valid shader_type (canvas_item, spatial, particles, sky, or fog).",
      });
    }
    return makeResult(issues);
  }

  if (lower.endsWith(".tscn")) {
    const text = Buffer.isBuffer(content) ? content.toString("utf8") : content;
    const trimmed = text.replace(/^\uFEFF/, "").trimStart();
    if (!trimmed.startsWith("[gd_scene")) {
      issues.push({
        code: "SCENE_INVALID_HEADER",
        severity: "error",
        relativePath: normalized,
        line: 1,
        message: "Godot scene (.tscn) must start with a '[gd_scene' header.",
      });
    }
    for (const match of text.matchAll(
      /^\s*\[ext_resource\b[^\r\n]*?\bpath\s*=\s*"((?:[^"\\]|\\.)*)"/gm,
    )) {
      const resource = match[1]!;
      if (
        resource.includes("..") ||
        (!resource.startsWith("res://") && !resource.startsWith("uid://"))
      ) {
        issues.push({
          code: "SCENE_UNSAFE_EXT_RESOURCE",
          severity: "error",
          relativePath: normalized,
          line: lineOfIndex(text, match.index ?? 0),
          message: `Scene ext_resource path '${resource}' must use contained res:// or uid://.`,
        });
      }
    }
    return makeResult(issues);
  }

  if (lower.endsWith(".tres")) {
    const text = Buffer.isBuffer(content) ? content.toString("utf8") : content;
    const trimmed = text.replace(/^\uFEFF/, "").trimStart();
    if (!trimmed.startsWith("[gd_resource")) {
      issues.push({
        code: "RESOURCE_INVALID_HEADER",
        severity: "error",
        relativePath: normalized,
        line: 1,
        message: "Godot resource (.tres) must start with a '[gd_resource' header.",
      });
    }
    return makeResult(issues);
  }

  return makeResult(issues);
}

export function validateGamePatchFiles(
  writeFiles: ReadonlyArray<{
    relativePath: string;
    content: string;
    encoding?: "utf8" | "base64";
  }>,
  options: { allowSystemCalls?: boolean; maxSourceBytes?: number } = {},
): GameSourceValidationResult {
  const issues: GameSourceIssue[] = [];
  for (const file of writeFiles) {
    const content = file.encoding === "base64" ? Buffer.from(file.content, "base64") : file.content;
    const result = validateGameWriteFile(file.relativePath, content, options);
    issues.push(...result.issues);
  }
  return makeResult(issues);
}
