import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findGodotTemplateVersions,
  normalizeGodotVersion,
} from "../../../../platform/config/envCheck.js";
import {
  getActiveToolConfig,
  isToolDisabled,
  resolveRuntimeToolCommand,
} from "../../../../platform/config/runtimeContext.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../../../../platform/plugins/toolDriver.js";
import { buildSafeSpawnInvocation } from "../../../../platform/workers/processUtils.js";

export interface GodotCompatProfile {
  version?: string;
  major?: number;
  minor?: number;
  configVersion: 5;
}

export interface GodotTemplatesCompatProfile {
  templatesDir?: string;
  installedVersions: string[];
}

export function defaultGodotTemplatesDir(): string {
  if (process.platform === "win32") {
    return path.join(
      process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
      "Godot",
      "export_templates",
    );
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Godot", "export_templates");
  }
  return path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
    "godot",
    "export_templates",
  );
}

export function probeGodotBinary(
  options: { configuredCommand?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): {
  available: boolean;
  disabled: boolean;
  resolvedPath?: string;
  version?: string;
  detail: string;
} {
  const env = options.env ?? process.env;
  if (isToolDisabled("godot")) {
    return {
      available: false,
      disabled: true,
      detail: "Resource 'godot' is disabled in plugin registry (enabled: false)",
    };
  }
  const configured =
    options.configuredCommand || env.GODOT4_BIN || resolveRuntimeToolCommand("godot", "");
  let detail = "Godot 4.x binary not configured or not found on PATH";
  for (const command of configured ? [configured] : ["godot4", "godot"]) {
    const resolvedPath = /[\\/]/.test(command) ? path.resolve(command) : command;
    const invocation = buildSafeSpawnInvocation(resolvedPath, ["--version"]);
    const result = spawnSync(invocation.command, invocation.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      timeout: options.timeoutMs ?? 10_000,
      env,
    });
    if (result.error || result.status !== 0) continue;
    const rawVersion = `${result.stdout}\n${result.stderr}`.trim();
    const version = normalizeGodotVersion(rawVersion);
    if (version) {
      return {
        available: true,
        disabled: false,
        resolvedPath,
        version,
        detail: `Godot ${version}`,
      };
    }
    detail = `Godot 4.x is required. '${command} --version' reported '${rawVersion.slice(0, 160)}'`;
  }
  return { available: false, disabled: false, detail };
}

export function probeGodotTemplatesDir(
  options: {
    templatesDir?: string;
    expectedGodotVersion?: string;
    repoRoot?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): {
  available: boolean;
  disabled: boolean;
  resolvedPath?: string;
  versions: string[];
  versionMatch: boolean;
  detail: string;
} {
  const env = options.env ?? process.env;
  if (isToolDisabled("godot")) {
    return {
      available: false,
      disabled: true,
      versions: [],
      versionMatch: false,
      detail: "Disabled because parent engine 'godot' is disabled in plugin registry",
    };
  }
  if (isToolDisabled("godot-export-templates")) {
    return {
      available: false,
      disabled: true,
      versions: [],
      versionMatch: false,
      detail: "Resource 'godot-export-templates' is disabled in plugin registry (enabled: false)",
    };
  }
  const configured =
    options.templatesDir || env.GODOT_EXPORT_TEMPLATES_DIR
      ? ""
      : resolveRuntimeToolCommand("godot-export-templates", "") ||
        getActiveToolConfig("godot-export-templates")?.command;
  const rawDir =
    options.templatesDir ||
    env.GODOT_EXPORT_TEMPLATES_DIR ||
    configured ||
    defaultGodotTemplatesDir();
  const dir =
    !path.isAbsolute(rawDir) && options.repoRoot
      ? path.resolve(options.repoRoot, rawDir)
      : path.resolve(rawDir);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    return {
      available: false,
      disabled: false,
      resolvedPath: dir,
      versions: [],
      versionMatch: false,
      detail: `Godot export templates directory not found at '${dir}'.`,
    };
  }
  const versions = findGodotTemplateVersions(dir);
  const versionMatch = options.expectedGodotVersion
    ? versions.includes(options.expectedGodotVersion)
    : versions.length > 0;
  const detail = versionMatch
    ? `Found non-empty Godot export templates under '${dir}' (${versions.join(", ")}).`
    : options.expectedGodotVersion
      ? `Expected template '${options.expectedGodotVersion}', found [${versions.join(", ")}].`
      : `No non-empty Godot export templates found under '${dir}'.`;
  return {
    available: versionMatch,
    disabled: false,
    resolvedPath: dir,
    versions,
    versionMatch,
    detail,
  };
}

export const godotToolDriver: ToolDriverPlugin<GodotCompatProfile> = {
  id: "godot",
  pool: "gameTools",
  licenseBoundary: "standard",
  workerSkillRefs: [{ skillId: "game-godot-4" }],

  probe(slot, ctx): ToolProbeReport<GodotCompatProfile> {
    if (slot?.enabled === false) {
      return {
        toolId: "godot",
        available: false,
        status: "disabled",
        detail: "Resource 'godot' is disabled in plugin registry (enabled: false).",
      };
    }
    const result = probeGodotBinary({
      configuredCommand: slot?.command?.trim() || undefined,
      env: ctx.env,
      timeoutMs: ctx.timeoutMs,
    });
    if (result.disabled) {
      return {
        toolId: "godot",
        available: false,
        status: "disabled",
        detail: result.detail,
      };
    }
    const parts = result.version?.match(/^(\d+)\.(\d+)/);
    return {
      toolId: "godot",
      available: result.available,
      status: result.available ? "ready" : "blocked",
      resolvedPath: result.resolvedPath,
      version: result.version,
      compat: {
        version: result.version,
        major: parts ? Number.parseInt(parts[1]!, 10) : undefined,
        minor: parts ? Number.parseInt(parts[2]!, 10) : undefined,
        configVersion: 5,
      },
      detail: result.detail,
    };
  },
};

export const godotTemplatesToolDriver: ToolDriverPlugin<GodotTemplatesCompatProfile> = {
  id: "godot-export-templates",
  pool: "gameTools",
  licenseBoundary: "standard",

  probe(slot, ctx): ToolProbeReport<GodotTemplatesCompatProfile> {
    if (slot?.enabled === false) {
      return {
        toolId: "godot-export-templates",
        available: false,
        status: "disabled",
        detail:
          "Resource 'godot-export-templates' is disabled in plugin registry (enabled: false).",
      };
    }
    const godotProbe = probeGodotBinary({ env: ctx.env, timeoutMs: ctx.timeoutMs });
    const result = probeGodotTemplatesDir({
      templatesDir: slot?.command?.trim() || undefined,
      expectedGodotVersion: godotProbe.version,
      repoRoot: ctx.repoRoot,
      env: ctx.env,
    });
    return {
      toolId: "godot-export-templates",
      available: result.available,
      status: result.disabled ? "disabled" : result.available ? "ready" : "blocked",
      resolvedPath: result.resolvedPath,
      compat: {
        templatesDir: result.resolvedPath,
        installedVersions: result.versions,
      },
      detail: result.detail,
    };
  },
};

if (!defaultToolDriverRegistry.has(godotToolDriver.id)) {
  defaultToolDriverRegistry.register(godotToolDriver);
}
if (!defaultToolDriverRegistry.has(godotTemplatesToolDriver.id)) {
  defaultToolDriverRegistry.register(godotTemplatesToolDriver);
}
