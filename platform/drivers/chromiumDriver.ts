import fs from "node:fs";
import path from "node:path";
import { findBrowserExecutable, resolveCommandOnPath } from "../config/envCheck.js";
import {
  isToolDisabled,
  ResourceDisabledError,
  resolveRuntimeToolCommand,
} from "../config/runtimeContext.js";
import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../plugins/toolDriver.js";

export interface ChromiumCompatProfile {
  headlessArgs: string[];
  webglArgs: string[];
}

export const REMOTION_CHROMIUM_OPTIONS = { gl: "angle" } as const;

export function getChromiumLaunchFlags(options?: {
  softwareWebgl?: boolean;
  preferAngleGl?: boolean;
}): string[] {
  if (options?.preferAngleGl) {
    return ["--use-gl=angle", "--use-angle=gl"];
  }
  if (options?.softwareWebgl) {
    return [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ];
  }
  return ["--use-gl=angle"];
}

export function resolveChromiumExecutable(overrideCommand?: string): string | undefined {
  if (isToolDisabled("chromium")) {
    throw new ResourceDisabledError("browserCapture", "chromium");
  }
  const configured = overrideCommand?.trim() || resolveRuntimeToolCommand("chromium", "");
  if (configured) {
    if (path.isAbsolute(configured)) {
      return fs.statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined;
    }
    const found = resolveCommandOnPath(configured);
    if (found) return found;
  }
  return findBrowserExecutable();
}

export const chromiumToolDriver: ToolDriverPlugin<ChromiumCompatProfile> = {
  id: "chromium",
  pool: "browserCapture",
  licenseBoundary: "standard",

  probe(slot): ToolProbeReport<ChromiumCompatProfile> {
    if (slot?.enabled === false || isToolDisabled("chromium")) {
      return {
        toolId: "chromium",
        available: false,
        status: "disabled",
        detail: "Tool 'chromium' is disabled in plugin registry (enabled: false).",
      };
    }
    const customCmd = slot?.command?.trim();
    const resolvedPath =
      (customCmd
        ? path.isAbsolute(customCmd)
          ? fs.statSync(customCmd, { throwIfNoEntry: false })?.isFile()
            ? customCmd
            : undefined
          : resolveCommandOnPath(customCmd)
        : undefined) ?? findBrowserExecutable();
    if (!resolvedPath) {
      return {
        toolId: "chromium",
        available: false,
        status: "blocked",
        detail: "No Chromium / Chrome / Edge executable found.",
        fallbackHint: "Install Chrome/Edge or configure browserCapture.chromium.command.",
      };
    }
    return {
      toolId: "chromium",
      available: true,
      status: "ready",
      resolvedPath,
      compat: {
        headlessArgs: getChromiumLaunchFlags(),
        webglArgs: getChromiumLaunchFlags({ softwareWebgl: true }),
      },
      detail: `Browser executable ready at ${resolvedPath}.`,
    };
  },
};

if (!defaultToolDriverRegistry.has(chromiumToolDriver.id)) {
  defaultToolDriverRegistry.register(chromiumToolDriver);
}
