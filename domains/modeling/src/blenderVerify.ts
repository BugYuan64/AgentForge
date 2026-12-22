import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCommandOnPath } from "../../../platform/config/envCheck.js";
import { isToolDisabled } from "../../../platform/config/runtimeContext.js";
import { runFfmpegSync } from "../../../platform/drivers/ffmpegDriver.js";

export interface BlenderDeprecatedApiIssue {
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
  syntaxOk: boolean;
  syntaxErrors: string[];
  deprecatedApiIssues: BlenderDeprecatedApiIssue[];
  frameChecks: BlenderFramePixelCheck[];
  logAlerts: BlenderLogAlert[];
  blockingIssues: string[];
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function findGuardContext(lines: string[], lineIndex: number): boolean {
  const start = Math.max(0, lineIndex - 8);
  for (let i = lineIndex; i >= start; i--) {
    const line = lines[i] ?? "";
    if (
      /\bif\b.*(?:bpy\.app\.version|hasattr\s*\([^)]*(?:compositing_node_group|layers|node_tree|glare_type))/.test(
        line,
      )
    ) {
      return true;
    }
  }
  return false;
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
  framePaths?: string[];
  renderLogs?: string;
  tempDir?: string;
  originalScriptPath?: string;
}): BlenderScriptVerifyReport | undefined {
  const args = [options.verifierScript];
  if (options.scriptPath) args.push("--script", options.scriptPath);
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

export function verifyBlenderScript(options: {
  scriptPath?: string;
  scriptCode?: string;
  framePaths?: string[];
  renderLogs?: string;
  repoRoot?: string;
  pythonCommand?: string;
  forceTsFallback?: boolean;
}): BlenderScriptVerifyReport {
  let tempDir: string | undefined;
  let scriptPath = options.scriptPath ? path.resolve(options.scriptPath) : undefined;
  let sourceCode = options.scriptCode;
  const syntaxErrors: string[] = [];
  let syntaxOk = true;

  try {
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

    const pythonBin = options.forceTsFallback
      ? undefined
      : resolvePythonExecutable(options.pythonCommand);
    const verifierScript = pythonBin ? resolveVerifyScriptPath(options.repoRoot) : undefined;
    if (syntaxOk && pythonBin && verifierScript) {
      const pyReport = tryPythonAstVerifier({
        pythonBin,
        verifierScript,
        scriptPath,
        framePaths: options.framePaths,
        renderLogs: options.renderLogs,
        tempDir,
        originalScriptPath: options.scriptPath,
      });
      if (pyReport) {
        return pyReport;
      }
    }

    if (syntaxOk && scriptPath && sourceCode !== undefined && pythonBin) {
      const compileCheck = spawnSync(pythonBin, ["-m", "py_compile", scriptPath], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (compileCheck.status !== 0) {
        syntaxOk = false;
        const err = (compileCheck.stderr || compileCheck.stdout || "py_compile failed").trim();
        syntaxErrors.push(err);
      }
    }

    const deprecatedApiIssues = sourceCode ? scanBlenderDeprecatedApis(sourceCode) : [];
    const frameChecks = (options.framePaths ?? []).map((frame) => inspectBlenderPngFrame(frame));
    const logAlerts = options.renderLogs ? scanBlenderRenderLogs(options.renderLogs) : [];

    const blockingIssues: string[] = [...syntaxErrors];
    for (const issue of deprecatedApiIssues) {
      if (issue.severity === "error") {
        blockingIssues.push(`[${issue.code}] line ${issue.line}: ${issue.message}`);
      }
    }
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
      syntaxOk,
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
