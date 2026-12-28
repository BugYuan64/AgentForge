import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { chromiumToolDriver } from "../../platform/drivers/chromiumDriver.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

describe("Chromium probe", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    defaultPlatformConfigContext.reset();
  });

  it("blocks a missing absolute executable even when browser discovery can find a fallback", async () => {
    vi.stubEnv("VIDEOCREATOR_BROWSER_PATH", fileURLToPath(import.meta.url));
    const missingCommand = "Z:/definitely-missing-chromium-binary.exe";
    const command = process.platform === "win32" ? missingCommand : path.resolve(missingCommand);
    const slot = { id: "chromium", enabled: true, command };

    expect(await chromiumToolDriver.probe(undefined, { repoRoot })).toMatchObject({
      available: true,
      status: "ready",
    });
    expect(await chromiumToolDriver.probe(slot, { repoRoot })).toMatchObject({
      available: false,
      status: "blocked",
    });
    expect(await chromiumToolDriver.invoke?.(slot, { action: "launch_config", repoRoot })).toEqual({
      ok: false,
      error: "No Chromium / Chrome / Edge executable found.",
    });
  });

  it("reports a disabled Chromium resource from the runtime registry", async () => {
    defaultPlatformConfigContext.setConfiguredTools([{ id: "chromium", enabled: false }]);

    expect(await chromiumToolDriver.probe(undefined, { repoRoot })).toMatchObject({
      available: false,
      status: "disabled",
    });
  });
});

describe("Layer-2A driver and resource module paths", () => {
  it.each(["chromiumDriver.ts", "ffmpegDriver.ts"])(
    "keeps %s off the worker shim",
    (driverFile) => {
      const source = readFileSync(path.join(repoRoot, "platform/drivers", driverFile), "utf8");
      expect(source).not.toContain("workers/processUtils");
    },
  );

  it("imports runFfmpeg from the Layer-2A driver in the renderer", () => {
    const source = readFileSync(
      path.join(repoRoot, "domains/video/src/video-code/renderer.ts"),
      "utf8",
    );
    expect(source).toMatch(
      /import\s*\{[^}]*\brunFfmpeg\b[^}]*\}\s*from\s*"[^"\n]*platform\/drivers\/ffmpegDriver\.js"/,
    );
  });

  it("uses the renamed provider resource adapter module", () => {
    const pluginDir = path.join(repoRoot, "resources/src/plugins");
    expect(existsSync(path.join(pluginDir, "providerResourceAdapters.ts"))).toBe(true);
    expect(existsSync(path.join(pluginDir, "providerAndExecutorAdapters.ts"))).toBe(false);
  });
});
