import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import { findBrowserExecutable } from "../../video/core/envCheck.js";
import { createControlPlaneServer } from "../../video/server/app.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-studio-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Headless Web Studio Live Chromium E2E (Preview, Diffusion Compare & Pluggable Resource Manager)", () => {
  it("serves refactored Web Studio with zero console/page errors, live Remotion Player, optional diffusion reference panel, and 6-tab pluggable resource modal", async () => {
    const root = makeTempRoot();
    const studioDist = path.resolve(process.cwd(), "studio", "dist");
    expect(fs.existsSync(path.join(studioDist, "index.html"))).toBe(true);

    const cp = createControlPlaneServer({
      repoRoot: process.cwd(),
      dataRoot: root,
      pluginsConfigPath: path.join(root, "plugins.json"),
      studioDistDir: studioDist,
      port: 0,
    });
    cp.workspace.createProject({
      id: "browser-demo",
      name: "Browser QA Promo",
      templateId: "tpl-product-promo",
    });
    const creationProject = cp.platform.store.saveCreationProject({
      schemaVersion: 1,
      id: "e2e-multi-domain",
      name: "Cross-Domain Launch",
      goal: "Build a hero 3D model and branch into video showcase and Godot scene.",
      workspaceKinds: ["modeling", "video", "game"],
      workspaceRefs: [],
      deliverables: [
        {
          id: "hero-glb",
          title: "Hero GLB",
          kind: "model_glb",
          description: "Primary 3D asset",
          required: true,
        },
      ],
      planRefs: [],
      revision: 1,
      status: "active",
      metadata: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    cp.platform.workspaces.ensureProjectWorkspaces(creationProject);
    cp.platform.planService.createPlan({
      id: "e2e-plan",
      projectId: creationProject.id,
      title: "Cross-Domain DAG Plan",
      tasks: [
        {
          id: "build-hero-glb",
          title: "Build Hero GLB",
          objective: "Generate procedural hero model",
          workspaceKind: "modeling",
          capability: "modeling.generate_glb",
          outputSpec: { kind: "model_glb", deliverableId: "hero-glb", autoAccept: true },
          writeClaims: ["model:hero"],
        },
        {
          id: "godot-scene-import",
          title: "Import Model to Godot",
          objective: "Import immutable GLB into Godot workspace",
          workspaceKind: "game",
          capability: "game.godot.import_asset",
          dependsOn: ["build-hero-glb"],
          inputArtifacts: [{ artifactId: "build-hero-glb", alias: "model" }],
          outputSpec: { kind: "godot_scene", autoAccept: true },
          writeClaims: ["game:scene:hero"],
        },
      ],
    });

    const baseUrl = await cp.listen();
    const browser = await chromium.launch({
      executablePath: findBrowserExecutable(),
      headless: true,
    });

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(baseUrl, { waitUntil: "networkidle" });
      await page.waitForSelector("text=VideoCreator");
      await page.waitForSelector("text=无头 MCP 引擎");
      await page.waitForSelector("text=扩散视觉对照");

      // Open Pluggable Resource Registry Modal & inspect tabs
      await page.getByRole("button", { name: /插件与资源管理/ }).click();
      await page.waitForSelector("text=外部大脑");
      await page.getByRole("button", { name: /扩散对照/ }).click();
      await page.waitForSelector("text=videocreator.reference.v1");
      await page.getByRole("button", { name: /外部 MCP/ }).click();
      await page.waitForSelector("text=sculta-mcp");
      await page.getByRole("button", { name: /引擎库/ }).click();
      await page.waitForSelector("text=remotion-three-3d");
      await page.getByRole("button", { name: /工具链/ }).click();
      await page.waitForSelector("text=FFmpeg Media Transcoder");
      await page.getByRole("button", { name: /资产包/ }).click();
      await page.waitForSelector("text=builtin-production-presets");
      await page.getByRole("button", { name: "取消" }).click();

      // Open expanded 15-category Resource Library Modal
      await page.getByRole("button", { name: /^资源库/ }).click();
      await page.getByRole("button", { name: /3D 模型/ }).click();
      await page.waitForSelector("text=phone");
      await page.getByRole("button", { name: /图片模板/ }).click();
      await page.waitForSelector("text=launch-orbit");
      await page.getByRole("button", { name: /风格锚点/ }).click();
      await page.waitForSelector("text=ceramic-orbit");
      await page.getByRole("button", { name: "关闭" }).click();

      // Open Multi-Domain Plan / DAG Workbench tab and verify live /api/platform/* data
      await page.getByRole("button", { name: /计划编排/ }).click();
      await page.waitForSelector("text=Plan Workbench");
      await page.waitForSelector(
        "text=Build a hero 3D model and branch into video showcase and Godot scene.",
      );
      await page.waitForSelector("text=Build Hero GLB");
      await page.waitForSelector("text=Import Model to Godot");
      await page.waitForSelector("text=Hero GLB");

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
      await cp.close();
    }
  }, 60000);
});
