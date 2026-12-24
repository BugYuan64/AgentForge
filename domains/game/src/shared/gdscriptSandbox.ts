import { validateGodotScriptSource } from "../gameWorkspace.js";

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
    code: "GDSCRIPT_NETWORK_API",
    regex: /\b(?:HTTPRequest|HTTPClient|TCPServer|StreamPeerTCP|UDPServer|PacketPeerUDP)\b/g,
    message: "Direct network sockets/HTTP APIs are blocked by default.",
  },
  {
    code: "GDSCRIPT_SANDBOX_ESCAPE",
    regex: /\b(?:DirAccess\s*\.\s*remove_absolute|ProjectSettings\s*\.\s*save_custom)\s*\(/g,
    message: "Filesystem or global settings mutation outside the project sandbox is blocked.",
  },
];

function stripGdscriptCommentsAndStrings(source: string): string {
  let out = "";
  let i = 0;
  let quote: string | undefined;
  let triple = false;
  while (i < source.length) {
    const ch = source[i]!;
    const next3 = source.slice(i, i + 3);
    if (quote) {
      if (ch === "\\") {
        out += "  ";
        i += 2;
        continue;
      }
      if (triple && next3 === quote.repeat(3)) {
        out += "   ";
        quote = undefined;
        triple = false;
        i += 3;
        continue;
      }
      if (!triple && ch === quote) {
        out += " ";
        quote = undefined;
        i += 1;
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
    if (next3 === '"""' || next3 === "'''") {
      quote = ch;
      triple = true;
      out += "   ";
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      triple = false;
      out += " ";
      i += 1;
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
