import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildHtmlShowcase } from "../../domains/modeling/src/shared/htmlShowcase.js";
import { generateParityStarterShowcaseTs } from "../../domains/modeling/src/shared/modelingParity.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function expectOfflineHtml(source: string) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentforge-showcase-"));
  tempDirs.push(tempDir);
  const entryScriptPath = path.join(tempDir, "showcase.ts");
  const outputDir = path.join(tempDir, "output");
  const outputHtmlPath = path.join(outputDir, "showcase.html");
  fs.writeFileSync(entryScriptPath, source, "utf8");

  const result = await buildHtmlShowcase({ repoRoot, entryScriptPath, outputHtmlPath });

  expect(result).toMatchObject({ ok: true, offlineClean: true, externalUrls: [], outputHtmlPath });
  expect(fs.readdirSync(outputDir)).toEqual(["showcase.html"]);
  expect(fs.readFileSync(outputHtmlPath, "utf8")).toMatch(/<script>.+<\/script>/s);
}

describe("offline WebGL showcase dependencies", () => {
  it("bundles the camera-controls parity starter with all six QA hooks", async () => {
    const source = generateParityStarterShowcaseTs();
    expect(source).toContain('import CameraControls from "camera-controls"');
    expect(source).toContain("CameraControls.install({ THREE })");
    expect(source).toContain("window.__SHOWCASE__ = showcase");
    expect(source).toMatch(/\bready: false/);
    expect(source).toContain("setPreset(id: string, options?: { animate?: boolean })");
    expect(source).toContain("getPresets: () =>");
    expect(source).toContain("setTime(sec: number)");
    expect(source).toMatch(/^\s*toggleComparison,$/m);
    expect(source).toContain("getStats: () =>");
    await expectOfflineHtml(source);
  });

  it("bundles camera-controls and optional postprocessing together", async () => {
    await expectOfflineHtml(`
import * as THREE from "three";
import CameraControls from "camera-controls";
import { EffectComposer, RenderPass, EffectPass, BloomEffect, ToneMappingEffect } from "postprocessing";

CameraControls.install({ THREE });
const renderer = new THREE.WebGLRenderer();
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
camera.position.set(3, 2, 4);
const controls = new CameraControls(camera, renderer.domElement);
document.body.append(renderer.domElement);

const composer = new EffectComposer(renderer, { multisampling: 4 });
composer.addPass(new RenderPass(scene, camera));
composer.addPass(new EffectPass(
  camera,
  new BloomEffect({ luminanceThreshold: 0.85, intensity: 0.25 }),
  new ToneMappingEffect(),
));
renderer.setAnimationLoop(() => {
  controls.update(1 / 60);
  composer.render();
});
`);
  });
});
