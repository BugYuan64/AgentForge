import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCommandOnPath } from "../../../platform/config/envCheck.js";
import { isToolDisabled } from "../../../platform/config/runtimeContext.js";
import { runFfmpegSync } from "../../../platform/drivers/ffmpegDriver.js";

export interface BlenderDeprecatedApiIssue {
  file?: string;
  code: string;
  severity: "error" | "warning" | "info";
  line: number;
  message: string;
  suggestedFix: string;
}

export interface BlenderFramePixelCheck {
  path: string;
  validPng: boolean;
  width: number;
  height: number;
  meanLuma?: number;
  lumaStdDev?: number;
  transparentRatio?: number;
  centerSharpness?: number;
  isNearBlack: boolean;
  isAllTransparent: boolean;
  warnings: string[];
}

export interface BlenderLogAlert {
  code: string;
  severity: "error" | "warning";
  message: string;
}

export interface BlenderScriptVerifyReport {
  ok: boolean;
  verifierEngine: "python_ast" | "ts_fallback";
  scriptPath?: string;
  checkedFiles?: string[];
  syntaxOk: boolean;
  syntaxErrors: string[];
  deprecatedApiIssues: BlenderDeprecatedApiIssue[];
  frameChecks: BlenderFramePixelCheck[];
  logAlerts: BlenderLogAlert[];
  blockingIssues: string[];
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function findGuardContext(lines: string[], lineIndex: number): boolean {
  const isGuard = (line: string) =>
    /^(?:if|elif)\b.*(?:bpy\.app\.version|hasattr\s*\()/.test(line.trimStart());
  if (isGuard(lines[lineIndex] ?? "")) return true;

  let indent = lines[lineIndex]?.search(/\S/) ?? 0;
  for (let i = lineIndex - 1; i >= 0 && indent > 0; i--) {
    const line = lines[i] ?? "";
    const previousIndent = line.search(/\S/);
    if (previousIndent < 0 || previousIndent >= indent || line[previousIndent] === "#") continue;
    if (isGuard(line)) return true;
    // An else or elif can inherit the guard from an earlier branch at the same indentation.
    if (/^(?:elif\b|else\s*:)/.test(line.trimStart())) {
      indent = previousIndent + 1;
    } else {
      indent = previousIndent;
    }
  }
  return false;
}

function scanBlenderExportAndPerformanceWarnings(
  sourceCode: string,
  lines: string[],
): BlenderDeprecatedApiIssue[] {
  if (!sourceCode.includes("ShaderNodeVolumeScatter") && !sourceCode.includes("color_attributes")) {
    return [];
  }
  // Keep strings opaque so delimiters and keyword-like text inside them cannot alter call detection.
  const tokens = [
    ...sourceCode.matchAll(
      /#[^\r\n]*|(?:[rRuUbBfF]{0,2})(?:"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''(?:\\[\s\S]|(?!''')[^\\])*'''|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*')|\\\r?\n|[A-Za-z_]\w*|==|[^\s]/g,
    ),
  ].filter(([token]) => !token.startsWith("#") && !token.startsWith("\\"));
  const usesColorAttributes = tokens.some(
    ([token], idx) => token === "color_attributes" && tokens[idx - 1]?.[0] === ".",
  );
  const gltfCall = ["bpy", ".", "ops", ".", "export_scene", ".", "gltf", "("];
  const issues: BlenderDeprecatedApiIssue[] = [];
  const addIssue = (offset: number, code: string, message: string, suggestedFix: string) => {
    const line = sourceCode.slice(0, offset).split("\n").length;
    issues.push({
      code,
      severity: findGuardContext(lines, line - 1) ? "info" : "warning",
      line,
      message,
      suggestedFix,
    });
  };

  for (const [idx, match] of tokens.entries()) {
    if (/^[rRuU]?("""|'''|"|')ShaderNodeVolumeScatter\1$/.test(match[0])) {
      addIssue(
        match.index,
        "CYCLES_VOLUME_SCATTER_PERF_RISK",
        "Large volumetric scatter boxes can slow Cycles GPU renders by 2-3x.",
        "Use a mist pass or an atmospheric sky instead.",
      );
    }
    if (
      !usesColorAttributes ||
      tokens[idx - 1]?.[0] === "." ||
      !gltfCall.every((part, offset) => tokens[idx + offset]?.[0] === part)
    ) {
      continue;
    }

    // Only an explicit keyword argument on this call satisfies the rule.
    let depth = 1;
    for (let argIdx = idx + gltfCall.length; argIdx < tokens.length; argIdx++) {
      const part = tokens[argIdx]?.[0];
      const previous = tokens[argIdx - 1]?.[0];
      if (
        depth === 1 &&
        (previous === "(" || previous === ",") &&
        part === "export_vertex_color" &&
        tokens[argIdx + 1]?.[0] === "="
      ) {
        break;
      }
      if (part === "(" || part === "[" || part === "{") depth++;
      if (part === ")" || part === "]" || part === "}") depth--;
      if (depth === 0) {
        addIssue(
          match.index,
          "GLTF_MISSING_VERTEX_COLOR_EXPORT",
          "COLOR_0 vertex-color masks may be dropped on GLB export.",
          'Set export_vertex_color="ACTIVE" and export_all_vertex_colors=True.',
        );
        break;
      }
    }
  }
  return issues;
}

export function scanBlenderDeprecatedApis(sourceCode: string): BlenderDeprecatedApiIssue[] {
  const lines = sourceCode.split(/\r?\n/);
  const issues: BlenderDeprecatedApiIssue[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const codePart = trimmed.replace(/#.*$/, "");
    const lineNum = idx + 1;
    const guarded = findGuardContext(lines, idx);

    if (/["']CompositorNodeComposite["']/.test(codePart)) {
      issues.push({
        code: "BLENDER_53_REMOVED_COMPOSITE_NODE",
        severity: guarded ? "info" : "error",
        line: lineNum,
        message: "CompositorNodeComposite was removed in Blender 5.3+.",
        suggestedFix:
          "Use scene.compositing_node_group + NodeGroupOutput, or call blender_helper.setup_compositor_glare(scene).",
      });
    }
    if (/\.glare_type\s*=\s*["']FOG_GLOW["']/.test(codePart)) {
      issues.push({
        code: "BLENDER_53_GLARE_ENUM_LITERAL",
        severity: guarded ? "info" : "warning",
        line: lineNum,
        message: "Direct glare_type = 'FOG_GLOW' can fail under Blender 5.3 enum changes.",
        suggestedFix:
          "Resolve glare_type dynamically via bl_rna.properties['glare_type'].enum_items or blender_helper.setup_compositor_glare().",
      });
    }
    if (/\bscene\.use_nodes\s*=\s*True\b/.test(codePart)) {
      issues.push({
        code: "BLENDER_53_LEGACY_SCENE_COMPOSITOR",
        severity: guarded ? "info" : "warning",
        line: lineNum,
        message:
          "scene.use_nodes = True / scene.node_tree compositor API is deprecated/replaced in Blender 5.3+.",
        suggestedFix:
          "Check hasattr(scene, 'compositing_node_group') or call blender_helper.setup_compositor_glare(scene).",
      });
    }
    if (/\b\w*action\w*\.fcurves\b/i.test(codePart)) {
      issues.push({
        code: "BLENDER_5_LAYERED_ACTION_FCURVES",
        severity: guarded ? "info" : "warning",
        line: lineNum,
        message: "Direct action.fcurves access breaks under Blender 5.x layered actions.",
        suggestedFix:
          "Iterate action.layers -> strips -> channelbags -> fcurves with a hasattr(action, 'layers') branch.",
      });
    }
    if (/\bbpy\.ops\.(?:import_scene\.obj|import_mesh\.stl)\b/.test(codePart)) {
      issues.push({
        code: "BLENDER_4_REMOVED_LEGACY_IMPORTER",
        severity: guarded ? "info" : "error",
        line: lineNum,
        message: "Legacy bpy.ops.import_scene.obj / import_mesh.stl was removed in Blender 4+.",
        suggestedFix: "Use bpy.ops.wm.obj_import() or bpy.ops.wm.stl_import() instead.",
      });
    }
    if (/\.parametrization\s*=\s*(["'])DIRECT_COLORING\1/.test(codePart)) {
      issues.push({
        code: "BLENDER_53_HAIR_BSDF_DIRECT_COLORING",
        severity: guarded ? "info" : "error",
        line: lineNum,
        message: "DIRECT_COLORING is no longer a Hair BSDF parametrization in Blender 5.3+.",
        suggestedFix:
          "Use COLOR for direct coloring. The supported values are ABSORPTION, MELANIN, and COLOR.",
      });
    }
    if (/\.child_nbr\b/.test(codePart)) {
      issues.push({
        code: "BLENDER_5_HAIR_PARTICLE_CHILD_NBR",
        severity: guarded ? "info" : "error",
        line: lineNum,
        message: "The hair particle child_nbr attribute was renamed in Blender 5.x.",
        suggestedFix: "Use child_percent or guard the legacy attribute for older Blender versions.",
      });
    }
    const aperture = codePart.match(
      /\.aperture_fstop\s*=\s*([+-]?\s*(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?=\s*(?:$|;))/,
    );
    if (aperture?.[1] && Number(aperture[1].replace(/\s/g, "")) < 2.8) {
      issues.push({
        code: "OPTICS_EXCESSIVE_SHALLOW_DOF",
        severity: guarded ? "info" : "warning",
        line: lineNum,
        message:
          "An aperture below f/2.8 can obscure hero geometry and details with shallow depth of field.",
        suggestedFix: "Use f/2.8 or higher and check focus across the hero geometry.",
      });
    }
  }
  return [...issues, ...scanBlenderExportAndPerformanceWarnings(sourceCode, lines)];
}

function stripPythonCommentsAndStrings(code: string): string {
  // Replace comments and string literal bodies with spaces while preserving quotes for detection.
  return code
    .replace(/#.*$/gm, "")
    .replace(/(?:[rRbBuUfF]{0,2})(?:"""[\s\S]*?"""|'''[\s\S]*?''')/g, (m) =>
      m.replace(/[^\r\n]/g, " "),
    )
    .replace(/(?:[rRbBuUfF]{0,2})(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g, (m) =>
      m.replace(/[^\r\n]/g, " "),
    );
}

export function scanBlenderSecurityIssues(sourceCode: string): BlenderDeprecatedApiIssue[] {
  const issues: BlenderDeprecatedApiIssue[] = [];
  const rawLines = sourceCode.split(/\r?\n/);
  const cleanedLines = stripPythonCommentsAndStrings(sourceCode).split(/\r?\n/);
  const importedModules = new Set<string>();
  const moduleAliases = new Map<string, string>();
  const seedAliases = new Set<string>();
  let socketIsVariable = false;

  for (const cleaned of cleanedLines) {
    const trimmed = cleaned.trim();
    if (!trimmed) continue;
    const importMatch = /^import\s+(.+)$/.exec(trimmed);
    if (importMatch) {
      for (const part of importMatch[1]!.split(",")) {
        const seg = part.trim().split(/\s+as\s+/);
        const mod = seg[0]?.trim() ?? "";
        const alias = seg[1]?.trim() || mod.split(".")[0] || "";
        if (mod) importedModules.add(mod);
        if (alias && mod) moduleAliases.set(alias, mod);
      }
    }
    const fromMatch = /^from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)$/.exec(trimmed);
    if (fromMatch) {
      const mod = fromMatch[1]!;
      const names = fromMatch[2]!;
      if (mod === "random") {
        for (const part of names.split(",")) {
          const seg = part.trim().split(/\s+as\s+/);
          if (seg[0]?.trim() === "seed") seedAliases.add(seg[1]?.trim() || "seed");
        }
      }
    }
    if (/\bsocket\s*=[^=]|def\s+\w+\([^)]*\bsocket\b/.test(trimmed)) {
      socketIsVariable = true;
    }
  }

  const seeded =
    /\brandom\.seed\s*\(/.test(cleanedLines.join("\n")) ||
    [...seedAliases].some((alias) =>
      new RegExp(`\\b${alias}\\s*\\(`).test(cleanedLines.join("\n")),
    );

  const forbiddenPrefixes = ["subprocess", "socket", "urllib", "requests", "http.client"];
  const resolveAlias = (ident: string) => moduleAliases.get(ident) ?? ident;

  for (let idx = 0; idx < cleanedLines.length; idx++) {
    const lineNum = idx + 1;
    const cleaned = cleanedLines[idx] ?? "";
    const trimmed = cleaned.trim();
    if (!trimmed) continue;

    // Imports
    const importMatch = /^import\s+(.+)$/.exec(trimmed);
    if (importMatch) {
      for (const part of importMatch[1]!.split(",")) {
        const mod =
          part
            .trim()
            .split(/\s+as\s+/)[0]
            ?.trim() ?? "";
        if (forbiddenPrefixes.some((p) => mod === p || mod.startsWith(`${p}.`))) {
          issues.push({
            code: "SECURITY_FORBIDDEN_IMPORT",
            severity: "error",
            line: lineNum,
            message: `Importing ${mod} is forbidden in Blender scene scripts.`,
            suggestedFix: "Remove the import and use Blender APIs or local project data.",
          });
        }
      }
      continue;
    }
    const fromMatch = /^from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)$/.exec(trimmed);
    if (fromMatch) {
      const mod = fromMatch[1]!;
      const names = fromMatch[2]!.split(",").map((s) =>
        s
          .trim()
          .split(/\s+as\s+/)[0]
          ?.trim(),
      );
      const effectiveMod = mod === "http" && names.includes("client") ? "http.client" : mod;
      if (forbiddenPrefixes.some((p) => effectiveMod === p || effectiveMod.startsWith(`${p}.`))) {
        issues.push({
          code: "SECURITY_FORBIDDEN_IMPORT",
          severity: "error",
          line: lineNum,
          message: `Importing ${effectiveMod} is forbidden in Blender scene scripts.`,
          suggestedFix: "Remove the import and use Blender APIs or local project data.",
        });
      }
      continue;
    }

    // Dynamic execution builtins (exclude attribute calls like obj.eval(...))
    const dynRegex = /(?:^|[^.\w])(eval|exec|__import__)\s*\(/g;
    for (const match of trimmed.matchAll(dynRegex)) {
      issues.push({
        code: "SECURITY_DYNAMIC_EXEC",
        severity: "error",
        line: lineNum,
        message: `Calling ${match[1]} executes dynamic Python code.`,
        suggestedFix: "Use explicit function calls and static imports.",
      });
    }

    // Forbidden qualified calls
    const callRegex = /\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*\(/g;
    for (const match of trimmed.matchAll(callRegex)) {
      const rootIdent = match[1]!;
      const root = resolveAlias(rootIdent);
      const member = match[2]!;
      const isForbiddenMod =
        (root === "subprocess" ||
          root === "urllib" ||
          root === "requests" ||
          (root === "socket" && (!socketIsVariable || importedModules.has("socket")))) &&
        Boolean(member);
      const isForbiddenOs =
        root === "os" && (member === "system" || member === "popen" || member.startsWith("exec"));
      const isForbiddenShutil = root === "shutil" && member === "rmtree";
      if (isForbiddenMod || isForbiddenOs || isForbiddenShutil) {
        issues.push({
          code: "SECURITY_FORBIDDEN_CALL",
          severity: "error",
          line: lineNum,
          message: `Calling ${root}.${member} is forbidden in Blender scene scripts.`,
          suggestedFix: "Use Blender APIs and local project data for scene generation.",
        });
      }
      if (
        !seeded &&
        root === "random" &&
        ["random", "uniform", "randint", "randrange", "choice", "gauss", "shuffle"].includes(member)
      ) {
        issues.push({
          code: "DETERMINISM_UNSEEDED_RANDOM",
          severity: "warning",
          line: lineNum,
          message: "The script uses Python's random module without seeding it.",
          suggestedFix: "Call random.seed(...) with a fixed seed before generating random values.",
        });
      }
    }

    // Unsafe literal filepath in save_as_mainfile / save_mainfile
    const rawLine = rawLines[idx] ?? "";
    if (/bpy\.ops\.wm\.(?:save_as_mainfile|save_mainfile)\s*\(/.test(trimmed)) {
      const fpMatch = /filepath\s*=\s*(?:[rRbBuU]?)["']([^"']+)["']/.exec(rawLine);
      if (fpMatch) {
        const filepath = fpMatch[1]!;
        if (
          filepath.startsWith("/") ||
          filepath.startsWith("\\") ||
          /^[A-Za-z]:[/\\]/.test(filepath) ||
          filepath.split(/[/\\]/).includes("..")
        ) {
          issues.push({
            code: "SECURITY_UNSAFE_SAVE_PATH",
            severity: "error",
            line: lineNum,
            message:
              "The Blender save filepath is absolute or contains a parent directory segment.",
            suggestedFix: "Use a project-relative filepath or a path supplied by the runner.",
          });
        }
      }
    }
  }

  return issues;
}

export function scanBlenderRenderLogs(logText: string): BlenderLogAlert[] {
  if (!logText.trim()) return [];
  const alerts: BlenderLogAlert[] = [];
  const seen = new Set<string>();
  const rules: Array<{ code: string; severity: "error" | "warning"; pattern: RegExp }> = [
    { code: "EEVEE_SHADOW_BUFFER_FULL", severity: "error", pattern: /shadow buffer full/i },
    {
      code: "PYTHON_TRACEBACK",
      severity: "error",
      pattern: /traceback \(most recent call last\)/i,
    },
    { code: "BLENDER_ATTRIBUTE_ERROR", severity: "error", pattern: /attributeerror:/i },
    { code: "BLENDER_ENUM_TYPE_ERROR", severity: "error", pattern: /typeerror:.*enum.*not found/i },
    {
      code: "GPU_BACKEND_ERROR",
      severity: "error",
      pattern: /\b(?:cuda|hip|optix|vulkan)\s+error\b/i,
    },
  ];

  for (const rawLine of logText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let matched = false;
    for (const rule of rules) {
      if (rule.pattern.test(line)) {
        const key = `${rule.code}:${line.slice(0, 120)}`;
        if (!seen.has(key)) {
          seen.add(key);
          alerts.push({ code: rule.code, severity: rule.severity, message: line.slice(0, 240) });
        }
        matched = true;
        break;
      }
    }
    if (!matched && /^warning:/i.test(line)) {
      const key = `BLENDER_WARNING:${line.slice(0, 120)}`;
      if (!seen.has(key)) {
        seen.add(key);
        alerts.push({ code: "BLENDER_WARNING", severity: "warning", message: line.slice(0, 240) });
      }
    }
  }
  return alerts;
}

export function inspectBlenderPngFrame(imagePath: string): BlenderFramePixelCheck {
  const absPath = path.resolve(imagePath);
  if (!fs.statSync(absPath, { throwIfNoEntry: false })?.isFile()) {
    return {
      path: absPath,
      validPng: false,
      width: 0,
      height: 0,
      isNearBlack: false,
      isAllTransparent: false,
      warnings: [`Rendered frame not found: ${absPath}`],
    };
  }
  const buf = fs.readFileSync(absPath);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return {
      path: absPath,
      validPng: false,
      width: 0,
      height: 0,
      isNearBlack: false,
      isAllTransparent: false,
      warnings: ["Invalid PNG signature"],
    };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const warnings: string[] = [];
  if (width <= 0 || height <= 0) {
    warnings.push("PNG has zero width or height");
    return {
      path: absPath,
      validPng: false,
      width,
      height,
      isNearBlack: false,
      isAllTransparent: false,
      warnings,
    };
  }

  let meanLuma: number | undefined;
  let lumaStdDev: number | undefined;
  let transparentRatio: number | undefined;
  let isNearBlack = false;
  let isAllTransparent = false;

  if (isToolDisabled("ffmpeg")) {
    warnings.push("Skipped FFmpeg pixel analysis: ffmpeg is disabled in plugin registry");
  } else {
    try {
      const res = runFfmpegSync(
        [
          "-hide_banner",
          "-nostdin",
          "-v",
          "error",
          "-i",
          absPath,
          "-frames:v",
          "1",
          "-vf",
          "scale=64:64:flags=area",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgba",
          "pipe:1",
        ],
        { maxBuffer: 4 * 1024 * 1024 },
      );
      const rgba =
        res.status === 0 && Buffer.isBuffer(res.stdout) ? (res.stdout as Buffer) : undefined;
      if (rgba && rgba.length === 64 * 64 * 4) {
        const pixels = 64 * 64;
        let sum = 0;
        let sumSq = 0;
        let transparent = 0;
        for (let i = 0; i < pixels; i++) {
          const r = rgba[4 * i]!;
          const g = rgba[4 * i + 1]!;
          const b = rgba[4 * i + 2]!;
          const a = rgba[4 * i + 3]!;
          if (a < 8) transparent++;
          const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          sum += y;
          sumSq += y * y;
        }
        meanLuma = Math.round((sum / pixels) * 100) / 100;
        const variance = Math.max(0, sumSq / pixels - meanLuma * meanLuma);
        lumaStdDev = Math.round(Math.sqrt(variance) * 100) / 100;
        transparentRatio = Math.round((transparent / pixels) * 10_000) / 10_000;
        isAllTransparent = transparentRatio >= 0.99;
        isNearBlack = !isAllTransparent && meanLuma < 6 && lumaStdDev < 5;
        if (isAllTransparent) {
          warnings.push("Rendered PNG frame is completely transparent");
        } else if (isNearBlack) {
          warnings.push(
            `Rendered PNG frame is near-black (meanLuma=${meanLuma}, std=${lumaStdDev})`,
          );
        }
      }
    } catch {
      // Gracefully skip FFmpeg pixel analysis when ffmpeg is unavailable or disabled.
    }
  }

  return {
    path: absPath,
    validPng: true,
    width,
    height,
    meanLuma,
    lumaStdDev,
    transparentRatio,
    isNearBlack,
    isAllTransparent,
    warnings,
  };
}

function resolvePythonExecutable(preferred?: string): string | undefined {
  for (const candidate of [preferred, "python", "python3"]) {
    if (!candidate) continue;
    const found = resolveCommandOnPath(candidate);
    if (found) return found;
  }
  return undefined;
}

function resolveVerifyScriptPath(repoRoot?: string): string | undefined {
  const candidates = [
    ...(repoRoot
      ? [path.resolve(repoRoot, "domains/modeling/tools/blender_script_verify.py")]
      : []),
    fileURLToPath(new URL("../tools/blender_script_verify.py", import.meta.url)),
  ];
  return candidates.find((candidate) =>
    fs.statSync(candidate, { throwIfNoEntry: false })?.isFile(),
  );
}

function tryPythonAstVerifier(options: {
  pythonBin: string;
  verifierScript: string;
  scriptPath?: string;
  includeSiblings: boolean;
  framePaths?: string[];
  renderLogs?: string;
  tempDir?: string;
  originalScriptPath?: string;
}): BlenderScriptVerifyReport | undefined {
  const args = [options.verifierScript];
  if (options.scriptPath) args.push("--script", options.scriptPath);
  if (options.includeSiblings) args.push("--include-siblings");
  for (const frame of options.framePaths ?? []) {
    args.push("--image", path.resolve(frame));
  }
  let logFile: string | undefined;
  let ownedTempDir: string | undefined;
  try {
    if (options.renderLogs) {
      let dir = options.tempDir;
      if (!dir) {
        ownedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-bpy-verify-log-"));
        dir = ownedTempDir;
      }
      logFile = path.join(dir, "render.log");
      fs.writeFileSync(logFile, options.renderLogs, "utf8");
      args.push("--log", logFile);
    }
    const run = spawnSync(options.pythonBin, args, {
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      windowsHide: true,
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (run.error || !run.stdout?.trim()) return undefined;
    const parsed = JSON.parse(run.stdout.trim()) as Partial<BlenderScriptVerifyReport>;
    if (typeof parsed.ok !== "boolean" || !Array.isArray(parsed.blockingIssues)) {
      return undefined;
    }
    return {
      ok: parsed.ok,
      verifierEngine: "python_ast",
      ...(options.originalScriptPath
        ? { scriptPath: path.resolve(options.originalScriptPath) }
        : {}),
      ...(Array.isArray(parsed.checkedFiles) ? { checkedFiles: parsed.checkedFiles } : {}),
      syntaxOk: parsed.syntaxOk !== false,
      syntaxErrors: Array.isArray(parsed.syntaxErrors) ? parsed.syntaxErrors : [],
      deprecatedApiIssues: Array.isArray(parsed.deprecatedApiIssues)
        ? parsed.deprecatedApiIssues
        : [],
      frameChecks: Array.isArray(parsed.frameChecks) ? parsed.frameChecks : [],
      logAlerts: Array.isArray(parsed.logAlerts) ? parsed.logAlerts : [],
      blockingIssues: parsed.blockingIssues,
    };
  } catch {
    return undefined;
  } finally {
    if (ownedTempDir) fs.rmSync(ownedTempDir, { recursive: true, force: true });
  }
}

function discoverLocalSiblings(entryPath: string, entrySource: string, maxFiles = 32): string[] {
  const scriptDir = path.dirname(entryPath);
  if (
    fs.lstatSync(scriptDir, { throwIfNoEntry: false })?.isSymbolicLink() ||
    fs.lstatSync(entryPath, { throwIfNoEntry: false })?.isSymbolicLink()
  ) {
    return [];
  }

  const siblings: string[] = [];
  const pathKey = (file: string) => (process.platform === "win32" ? file.toLowerCase() : file);
  const visited = new Set([pathKey(entryPath)]);
  const contained = (file: string) => {
    const relative = path.relative(scriptDir, file);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  const isFile = (file: string) =>
    contained(file) && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile();
  function addFile(file: string) {
    const key = pathKey(file);
    if (!visited.has(key) && siblings.length < maxFiles) {
      visited.add(key);
      siblings.push(file);
    }
  }

  function resolveModule(baseDir: string, module: string) {
    for (const part of module ? module.split(".") : []) {
      const directory = path.join(baseDir, part);
      if (!contained(directory)) break;
      const isDirectory = fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory();
      const packageEntry = path.join(directory, "__init__.py");
      if (isDirectory && isFile(packageEntry)) {
        addFile(packageEntry);
      } else if (isFile(`${directory}.py`)) {
        addFile(`${directory}.py`);
        break;
      } else if (!isDirectory) {
        break;
      }
      baseDir = directory;
    }
  }

  function scanImports(file: string, source: string) {
    // Mask strings and comments before looking for import statements in the fallback scanner.
    const code = source
      .replace(
        /#[^\r\n]*|'''(?:\\[\s\S]|(?!''')[^\\])*'''|"""(?:\\[\s\S]|(?!""")[^\\])*"""|'(?:\\[\s\S]|[^'\\\r\n])*'|"(?:\\[\s\S]|[^"\\\r\n])*"/g,
        (token) => token.replace(/[^\r\n]/g, " "),
      )
      .replace(/\\\r?\n/g, "");
    const imports =
      /(?:^|[;:])[ \t]*(?:from[ \t]+([.\p{ID_Continue} \t]+?)[ \t]+)?import(?![\p{ID_Continue}])[ \t]*(\([^)]*\)|[^\r\n;]+)/gmu;
    for (const [, from, names] of code.matchAll(imports)) {
      if (!names) continue;
      const fromPath = from?.replace(/[ \t]/g, "");
      const level = fromPath?.match(/^\.+/)?.[0].length ?? 0;
      let baseDir = level ? path.dirname(file) : scriptDir;
      let remaining = level - 1;
      while (remaining > 0 && path.relative(scriptDir, baseDir) !== "") {
        baseDir = path.dirname(baseDir);
        remaining--;
      }
      if (remaining > 0) continue;

      const module = fromPath?.slice(level) ?? "";
      resolveModule(baseDir, module);
      for (const name of names.replace(/^\(/, "").split(",")) {
        const imported = name
          .trim()
          .match(
            /^[\p{ID_Start}_][\p{ID_Continue}]*(?:[ \t]*\.[ \t]*[\p{ID_Start}_][\p{ID_Continue}]*)*/u,
          )?.[0]
          .replace(/[ \t]/g, "");
        if (imported) resolveModule(baseDir, module ? `${module}.${imported}` : imported);
      }
    }
  }

  scanImports(entryPath, entrySource);
  for (const sibling of siblings) {
    if (siblings.length >= maxFiles) break;
    let source: string;
    try {
      source = fs.readFileSync(sibling, "utf8").replace(/^\uFEFF/, "");
    } catch {
      // The verification pass reports unreadable files.
      continue;
    }
    scanImports(sibling, source);
  }
  return siblings;
}

export function verifyBlenderScript(options: {
  scriptPath?: string;
  scriptCode?: string;
  framePaths?: string[];
  renderLogs?: string;
  repoRoot?: string;
  pythonCommand?: string;
  forceTsFallback?: boolean;
  includeSiblings?: boolean;
}): BlenderScriptVerifyReport {
  let tempDir: string | undefined;
  let scriptPath = options.scriptPath ? path.resolve(options.scriptPath) : undefined;
  let sourceCode = options.scriptCode;
  const syntaxErrors: string[] = [];
  let syntaxOk = true;

  try {
    const includeSiblings =
      options.includeSiblings ??
      Boolean(scriptPath && fs.statSync(scriptPath, { throwIfNoEntry: false })?.isFile());
    if (!sourceCode && scriptPath) {
      if (!fs.statSync(scriptPath, { throwIfNoEntry: false })?.isFile()) {
        syntaxOk = false;
        syntaxErrors.push(`Blender script file not found: ${scriptPath}`);
      } else {
        sourceCode = fs.readFileSync(scriptPath, "utf8").replace(/^\uFEFF/, "");
      }
    } else if (sourceCode && !scriptPath) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-bpy-verify-"));
      scriptPath = path.join(tempDir, "scene.py");
      fs.writeFileSync(scriptPath, sourceCode, "utf8");
    }

    const pythonBin = resolvePythonExecutable(options.pythonCommand);
    const verifierScript =
      pythonBin && !options.forceTsFallback ? resolveVerifyScriptPath(options.repoRoot) : undefined;
    if (syntaxOk && pythonBin && verifierScript) {
      const pyReport = tryPythonAstVerifier({
        pythonBin,
        verifierScript,
        scriptPath,
        includeSiblings,
        framePaths: options.framePaths,
        renderLogs: options.renderLogs,
        tempDir,
        originalScriptPath: options.scriptPath,
      });
      if (pyReport) {
        return pyReport;
      }
    }

    const deprecatedApiIssues: BlenderDeprecatedApiIssue[] = [];
    const checkedFiles = scriptPath ? [path.basename(scriptPath)] : undefined;
    const blockingIssues: string[] = [...syntaxErrors];
    const siblings =
      includeSiblings && syntaxOk && scriptPath && sourceCode !== undefined
        ? discoverLocalSiblings(scriptPath, sourceCode)
        : [];
    for (const file of [scriptPath, ...siblings]) {
      const relative =
        file && scriptPath && file !== scriptPath
          ? path.relative(path.dirname(scriptPath), file).split(path.sep).join("/")
          : undefined;
      const prefix = relative ? `[${relative}] ` : "";
      let source = sourceCode;
      if (relative && file) {
        checkedFiles?.push(relative);
        try {
          source = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
        } catch (error) {
          const issue = prefix + String(error);
          syntaxErrors.push(issue);
          blockingIssues.push(issue);
          continue;
        }
      }
      if (source === undefined) continue;

      if (file && pythonBin) {
        tempDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "af-bpy-verify-"));
        const compileCheck = spawnSync(
          pythonBin,
          ["-X", `pycache_prefix=${tempDir}`, "-m", "py_compile", file],
          {
            encoding: "utf8",
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
            windowsHide: true,
            timeout: 15_000,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        if (compileCheck.status !== 0) {
          const err = (compileCheck.stderr || compileCheck.stdout || "py_compile failed").trim();
          syntaxErrors.push(prefix + err);
          blockingIssues.push(prefix + err);
        }
      }

      const issues = [...scanBlenderDeprecatedApis(source), ...scanBlenderSecurityIssues(source)];
      for (const issue of issues) {
        if (relative) issue.file = relative;
        if (issue.severity === "error") {
          blockingIssues.push(`${prefix}[${issue.code}] line ${issue.line}: ${issue.message}`);
        }
      }
      deprecatedApiIssues.push(...issues);
    }
    const frameChecks = (options.framePaths ?? []).map((frame) => inspectBlenderPngFrame(frame));
    const logAlerts = options.renderLogs ? scanBlenderRenderLogs(options.renderLogs) : [];

    for (const frame of frameChecks) {
      if (!frame.validPng || frame.isNearBlack || frame.isAllTransparent) {
        blockingIssues.push(
          ...(frame.warnings.length ? frame.warnings : [`Invalid frame: ${frame.path}`]),
        );
      }
    }
    for (const alert of logAlerts) {
      if (alert.severity === "error") {
        blockingIssues.push(`[${alert.code}] ${alert.message}`);
      }
    }

    return {
      ok: blockingIssues.length === 0,
      verifierEngine: "ts_fallback",
      ...(options.scriptPath ? { scriptPath: path.resolve(options.scriptPath) } : {}),
      ...(checkedFiles ? { checkedFiles } : {}),
      syntaxOk: syntaxErrors.length === 0,
      syntaxErrors,
      deprecatedApiIssues,
      frameChecks,
      logAlerts,
      blockingIssues,
    };
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
