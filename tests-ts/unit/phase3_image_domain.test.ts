import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import {
  compareImages,
  composeContactSheet,
  cropOrResizeImage,
  ImageWorkspace,
  upscaleImage,
} from "../../domains/image/src/index.js";
import { createImageMcpServer } from "../../domains/image/src/mcp/server.js";
import { createMediaHandlers } from "../../domains/video/src/mcp/server.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import { CreationProjectSchema } from "../../platform/contracts/creation.js";
import { ImageHandoffMetadataSchema } from "../../platform/contracts/handoff.js";
import { importHandoffBundle } from "../../platform/core/handoff.js";
import { runFfmpegSync } from "../../platform/drivers/ffmpegDriver.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function createSolidPng(outPath: string, color: string, size = "128x128"): string {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const res = runFfmpegSync([
    "-hide_banner",
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=${size}:d=1`,
    "-frames:v",
    "1",
    "-update",
    "1",
    outPath,
  ]);
  if (res.status !== 0) {
    throw new Error(
      `Failed to synthesize test PNG: ${res.stderr?.toString() ?? res.error?.message}`,
    );
  }
  return outPath;
}

async function connectInMemory(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "phase3-image-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>) {
  const blocks = result.content as Array<{ type: string; text?: string; data?: string }>;
  const textBlock = blocks.find((b) => b.type === "text");
  return {
    data: JSON.parse(textBlock?.text ?? "{}"),
    hasInlineImage: blocks.some((b) => b.type === "image" && Boolean(b.data)),
    isError: Boolean(result.isError),
  };
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 3: Standalone Image Studio 4th Domain", () => {
  it("enforces user projectDir isolation and runs real FFmpeg crop, upscale, contact sheet & compare", async () => {
    const dataRoot = makeTmpDir("af-img-data-");
    const projectDir = makeTmpDir("af-img-proj-");
    const srcDir = makeTmpDir("af-img-src-");
    const workspace = new ImageWorkspace(dataRoot, repoRoot);

    // Must reject projectDir inside platform repo
    expect(() =>
      workspace.createProject({
        projectId: "bad-repo-proj",
        title: "Bad",
        projectDir: path.join(repoRoot, ".local", "should-fail"),
      }),
    ).toThrow(/projectDir|platform repository|inside/i);

    const project = workspace.createProject({
      projectId: "poster-01",
      title: "Poster Study",
      projectDir,
      width: 1024,
      height: 1024,
    });
    expect(project.aspectRatio).toBe("1:1");

    const redPng = createSolidPng(path.join(srcDir, "red.png"), "0xCC2233", "160x120");
    const bluePng = createSolidPng(path.join(srcDir, "blue.png"), "0x2244CC", "160x120");

    const redAsset = workspace.importImageAsset(project.projectId, {
      sourcePath: redPng,
      assetId: "hero-red",
      role: "hero_keyframe",
      providerId: "external-brain-image-gen",
    });
    const blueAsset = workspace.importImageAsset(project.projectId, {
      sourcePath: bluePng,
      assetId: "hero-blue",
      role: "style_anchor",
    });
    expect(redAsset.width).toBe(160);
    expect(redAsset.height).toBe(120);
    expect(blueAsset.width).toBe(160);

    const cropped = await cropOrResizeImage(workspace, project.projectId, {
      sourceAssetId: "hero-red",
      cropRect: { x: 10, y: 10, width: 80, height: 60 },
      width: 64,
      height: 48,
      assetId: "hero-red-crop",
    });
    expect(cropped.width).toBe(64);
    expect(cropped.height).toBe(48);

    const upscaled = await upscaleImage(workspace, project.projectId, {
      sourceAssetId: "hero-red-crop",
      width: 128,
      height: 96,
      sharpen: true,
      assetId: "hero-red-up",
    });
    expect(upscaled.width).toBe(128);
    expect(upscaled.height).toBe(96);

    const sheet = await composeContactSheet(workspace, project.projectId, {
      assetIds: ["hero-red", "hero-blue"],
      columns: 2,
      tileWidth: 120,
      tileHeight: 90,
    });
    expect(fs.existsSync(sheet.outputPath)).toBe(true);
    expect(sheet.columns).toBe(2);
    expect(sheet.rows).toBe(1);

    const selfCompare = compareImages(workspace, project.projectId, {
      assetIdA: "hero-red",
      assetIdB: "hero-red",
    });
    const diffCompare = compareImages(workspace, project.projectId, {
      assetIdA: "hero-red",
      assetIdB: "hero-blue",
    });
    expect(selfCompare.overallScore).toBeGreaterThan(diffCompare.overallScore);
  });

  it("exposes 8 Image MCP tools, enforces disabled-provider governance, and round-trips ImageHandoffMetadataSchema", async () => {
    const dataRoot = makeTmpDir("af-img-mcp-data-");
    const projectDir = makeTmpDir("af-img-mcp-proj-");
    const projectDirB = makeTmpDir("af-img-mcp-proj-b-");
    const srcDir = makeTmpDir("af-img-mcp-src-");
    const platePng = createSolidPng(path.join(srcDir, "plate.png"), "0x1E3A5F", "256x144");

    const { server } = createImageMcpServer({ repoRoot, dataRoot });
    const client = await connectInMemory(server);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "image_catalog",
        "image_edit",
        "image_env",
        "image_generate",
        "image_ideation",
        "image_project",
        "image_prompt",
        "image_qc_and_handoff",
      ]);

      // Discover image domain skills (workflows + migrated styles)
      const catalogRes = parseToolJson(
        await client.callTool({ name: "image_catalog", arguments: { action: "list_skills" } }),
      );
      const skillIds = (catalogRes.data.skills as Array<{ id: string }>).map((s) => s.id);
      expect(skillIds).toEqual(
        expect.arrayContaining([
          "image-director-workflow",
          "image-visual-review-rubric",
          "style-bold-headline",
          "style-collage-journal",
          "style-editorial-minimal",
        ]),
      );

      // Create two image projects
      const createdA = parseToolJson(
        await client.callTool({
          name: "image_project",
          arguments: {
            action: "create",
            projectId: "img-a",
            title: "Alpha",
            projectDir,
            width: 1280,
            height: 720,
          },
        }),
      );
      expect(createdA.isError).toBe(false);
      expect(createdA.data.projectId).toBe("img-a");

      await client.callTool({
        name: "image_project",
        arguments: { action: "create", projectId: "img-b", title: "Beta", projectDir: projectDirB },
      });

      // Explicit external-brain-image-gen delegates cleanly (muse-image is now the default provider)
      const genDelegate = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "generate",
            projectId: "img-a",
            providerId: "external-brain-image-gen",
            prompt: "Minimalist ceramic lantern on dark slate studio table",
            role: "hero_keyframe",
            seed: 42,
          },
        }),
      );
      expect(genDelegate.isError).toBe(false);
      expect(genDelegate.data.status).toBe("delegate_to_brain");
      expect(genDelegate.data.nextTool).toBe("image_generate");
      expect(genDelegate.data.nextArgumentsTemplate.action).toBe("import");

      // Disabled provider must be blocked (Option B governance)
      const genBlocked = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "generate",
            projectId: "img-a",
            providerId: "comfyui-mcp",
            prompt: "Should fail because disabled",
          },
        }),
      );
      expect(genBlocked.isError).toBe(true);

      // Import generated plate with full metadata
      const imported = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "import",
            projectId: "img-a",
            sourcePath: platePng,
            assetId: "lantern-01",
            role: "hero_keyframe",
            providerId: "external-brain-image-gen",
            promptHash: genDelegate.data.promptHash,
            seed: 42,
            styleAnchorId: "anchor-slate",
          },
        }),
      );
      expect(imported.isError).toBe(false);
      expect(imported.hasInlineImage).toBe(true);
      expect(imported.data.assetId).toBe("lantern-01");

      // Inspect visual tokens
      const tokens = parseToolJson(
        await client.callTool({
          name: "image_qc_and_handoff",
          arguments: { action: "inspect_tokens", projectId: "img-a", assetId: "lantern-01" },
        }),
      );
      expect(tokens.data.width).toBe(256);
      expect(tokens.data.height).toBe(144);
      expect(tokens.data.dominantColors.length).toBeGreaterThan(0);

      // Export verified handoff bundle
      const exported = parseToolJson(
        await client.callTool({
          name: "image_qc_and_handoff",
          arguments: {
            action: "export_handoff",
            projectId: "img-a",
            projectDir,
            assetIds: ["lantern-01"],
            title: "Lantern Hero Plate",
            allowUnapproved: true,
          },
        }),
      );
      expect(exported.isError).toBe(false);
      const manifestPath = exported.data.manifestPath as string;
      const verified = importHandoffBundle(manifestPath, { expectedKinds: ["image"] });
      expect(verified.manifest.producer.domain).toBe("image");
      const meta = ImageHandoffMetadataSchema.parse(verified.assets[0]!.entry.metadata);
      expect(meta.role).toBe("hero_keyframe");
      expect(meta.seed).toBe(42);
      expect(meta.styleAnchorId).toBe("anchor-slate");

      // Cross-project / cross-domain import into img-b
      const reimported = parseToolJson(
        await client.callTool({
          name: "image_qc_and_handoff",
          arguments: {
            action: "import_handoff",
            projectId: "img-b",
            bundlePath: manifestPath,
          },
        }),
      );
      expect(reimported.isError).toBe(false);
      expect(reimported.data.assets).toHaveLength(1);
      expect(reimported.data.assets[0].seed).toBe(42);

      // Cross-domain handoff: Image Studio -> Video domain preserving ImageHandoffMetadataSchema + reference registration
      const videoDataRoot = makeTmpDir("af-img-to-vid-data-");
      const videoProjectDir = makeTmpDir("af-img-to-vid-proj-");
      const media = createMediaHandlers({ repoRoot, dataRoot: videoDataRoot });
      try {
        await media.handlers.media_project!({
          action: "create",
          projectId: "vid-consumer",
          title: "Video Consumer",
          projectDir: videoProjectDir,
          proposalApprovalMode: "waived_by_user",
        });
        const handoffToVideo = await media.handlers.worker_and_handoff!({
          action: "import_handoff",
          projectId: "vid-consumer",
          bundlePath: manifestPath,
          registerAsReference: true,
        });
        const videoPayload = handoffToVideo.data as {
          registeredAssets: Array<{
            imageMetadata?: { role?: string; seed?: number; styleAnchorId?: string };
          }>;
          registeredReferences?: Array<{ role?: string; notes?: string }>;
        };
        expect(videoPayload.registeredAssets).toHaveLength(1);
        expect(videoPayload.registeredAssets[0]?.imageMetadata).toMatchObject({
          role: "hero_keyframe",
          seed: 42,
          styleAnchorId: "anchor-slate",
        });
        expect(videoPayload.registeredReferences).toHaveLength(1);
        expect(videoPayload.registeredReferences?.[0]?.notes).toContain("seed=42");
      } finally {
        media.close();
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("executes image.generate -> image.inspect -> image.edit through Control Plane PlatformRuntime (Channel A)", async () => {
    const dataRoot = makeTmpDir("af-img-dag-data-");
    const projectDir = makeTmpDir("af-img-dag-proj-");
    const srcDir = makeTmpDir("af-img-dag-src-");
    const samplePng = createSolidPng(path.join(srcDir, "sample.png"), "0x2E7D32", "200x100");

    const videoWorkspace = new VideoWorkspace(dataRoot, { repoRoot });
    const runtime = createDefaultPlatformRuntime({
      repoRoot,
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
      qcVerifier: new QcVerifier(videoWorkspace),
    });

    try {
      const probes = runtime.adapters.probeAll();
      expect(probes.some((a) => a.adapterId === "image" && a.workspaceKind === "image")).toBe(true);
      const imageNodes = runtime.workflowNodes.list({ domain: "image" }).map((n) => n.id);
      expect(imageNodes).toEqual(
        expect.arrayContaining([
          "node.image.select_provider",
          "node.image.generate",
          "node.image.edit",
          "node.image.render_html",
          "node.image.inspect",
        ]),
      );
      expect(runtime.store.getPlanTemplate("dag-image-studio-pipeline")?.workspaceKinds).toEqual([
        "image",
      ]);

      const now = new Date().toISOString();
      const project = runtime.workspaces.ensureProjectWorkspaces(
        CreationProjectSchema.parse({
          id: "img-dag-1",
          name: "Image DAG Test",
          goal: "Import, inspect, and crop a hero image via Control Plane",
          workspaceKinds: ["image"],
          projectDir,
          createdAt: now,
          updatedAt: now,
        }),
      );

      const { plan } = runtime.planService.createPlan({
        projectId: project.id,
        title: "Image Pipeline",
        activate: true,
        tasks: [
          {
            id: "t-gen",
            title: "Import hero plate",
            objective: "Import a hero plate into the image workspace",
            workspaceKind: "image",
            capability: "image.generate",
            parameters: { sourcePath: samplePng, assetId: "hero-01", role: "hero_keyframe" },
            outputSpec: { kind: "image" },
            checks: [{ checkerId: "image.inspect_tokens", required: true }],
          },
          {
            id: "t-crop",
            title: "Crop square thumbnail",
            objective: "Crop a 64x64 thumbnail from the imported plate",
            workspaceKind: "image",
            capability: "image.edit",
            dependsOn: ["t-gen"],
            inputArtifacts: [{ artifactId: "t-gen", alias: "source" }],
            parameters: {
              operation: "crop",
              cropRect: { x: 20, y: 0, width: 100, height: 100 },
              width: 64,
              height: 64,
              assetId: "hero-thumb",
            },
            outputSpec: { kind: "image" },
            checks: [{ checkerId: "image.inspect_tokens", required: true }],
          },
        ],
      });

      const settled = await runtime.coordinator.runPlanUntilSettled(plan.id, {
        pollMs: 10,
        timeoutMs: 15_000,
      });
      const tasks = runtime.store.listTasks(plan.id);
      expect(
        settled.plan.status,
        JSON.stringify(tasks.map((t) => ({ id: t.id, status: t.status, lastError: t.lastError }))),
      ).toBe("completed");
      const artifacts = runtime.store.listArtifacts({ projectId: project.id });
      expect(artifacts.length).toBeGreaterThanOrEqual(2);
      const checks = runtime.store.listCheckResults({ projectId: project.id });
      expect(
        checks.filter((c) => c.checkerId === "image.inspect_tokens" && c.verdict === "passed")
          .length,
      ).toBe(2);
    } finally {
      await runtime.close();
    }
  });
});
