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
  compositeOverlayImage,
  detectCornerBlackBorders,
  detectImageAlphaChannel,
  dispatchImageTemplateWorkerBatch,
  fitAspectImage,
  generateImageWithProvider,
  ImageWorkspace,
  removeBackgroundImage,
  trimBorderImage,
} from "../../domains/image/src/index.js";
import { createImageMcpServer } from "../../domains/image/src/mcp/server.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import {
  defaultPlatformConfigContext,
  ResourceFallbackExhaustedError,
} from "../../platform/config/runtimeContext.js";
import { CreationProjectSchema } from "../../platform/contracts/creation.js";
import type { DiffusionProviderPlugin } from "../../platform/contracts/pluginRegistry.js";
import { ImagePromptSpecSchema } from "../../platform/contracts/prompt.js";
import { importHandoffBundle } from "../../platform/core/handoff.js";
import { runFfmpegSync } from "../../platform/drivers/ffmpegDriver.js";
import { WorkerCircuitBreaker } from "../../platform/executors/circuitBreaker.js";
import { RoleExecutorRegistry } from "../../platform/executors/plugin.js";
import { evaluateMetaPromptEnrichment } from "../../platform/prompt/methodology.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runTestFfmpeg(args: string[]): void {
  const res = runFfmpegSync(["-hide_banner", "-v", "error", "-y", ...args]);
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed: ${String(res.stderr ?? res.error?.message)}`);
  }
}

function createSolidPng(outPath: string, color: string, size = "320x320"): string {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  runTestFfmpeg([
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
  return outPath;
}

function createPatternPng(outPath: string, size = "360x480"): string {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  runTestFfmpeg([
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=${size}:d=1`,
    "-frames:v",
    "1",
    "-update",
    "1",
    outPath,
  ]);
  return outPath;
}

function createBorderedPng(outPath: string, innerSize = "240x180", totalSize = "320x260"): string {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const [tw, th] = totalSize.split("x");
  runTestFfmpeg([
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=${innerSize}:d=1`,
    "-vf",
    `pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=black`,
    "-frames:v",
    "1",
    "-update",
    "1",
    outPath,
  ]);
  return outPath;
}

async function connectInMemory(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "image-lifecycle-test", version: "1.0.0" });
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

describe("Image Studio Lifecycle & Capability Closure (Phases 1-3)", () => {
  it("supports preflight, asset-pack catalog discovery, proposal/prompt mirroring, series, machine QC, reviews, reports, cleanup, and auto-resolved handoff", async () => {
    const dataRoot = makeTmpDir("af-img-lc-data-");
    const projectDir = makeTmpDir("af-img-lc-proj-");
    const srcDir = makeTmpDir("af-img-lc-src-");

    const good3x4 = createPatternPng(path.join(srcDir, "good-3x4.png"), "360x480");
    const pureBlack = createSolidPng(path.join(srcDir, "pure-black.png"), "0x000000", "360x480");
    const bordered = createBorderedPng(path.join(srcDir, "bordered.png"), "240x320", "360x480");

    const { server } = createImageMcpServer({ repoRoot, dataRoot });
    const client = await connectInMemory(server);
    try {
      // 1. Preflight & asset-pack template/style-anchor/font discovery
      const preflight = parseToolJson(
        await client.callTool({ name: "image_env", arguments: { action: "preflight" } }),
      );
      expect(preflight.isError).toBe(false);
      expect(preflight.data.ready).toBe(true);
      expect(preflight.data.readyProviders).toContain("external-brain-image-gen");
      expect(preflight.data.disabledProviders).toContain("comfyui-mcp");

      const templates = parseToolJson(
        await client.callTool({
          name: "image_catalog",
          arguments: { action: "list_templates", presetId: "launch-orbit" },
        }),
      );
      expect(templates.isError).toBe(false);
      expect((templates.data.templates as Array<{ id: string }>).map((t) => t.id)).toContain(
        "launch-orbit",
      );
      expect(templates.data.safeZones.fields).toEqual(
        expect.arrayContaining(["brand", "title", "subtitle", "detail"]),
      );

      const anchors = parseToolJson(
        await client.callTool({
          name: "image_catalog",
          arguments: { action: "list_style_anchors" },
        }),
      );
      expect((anchors.data.styleAnchors as Array<{ id: string }>).length).toBeGreaterThan(0);

      const fonts = parseToolJson(
        await client.callTool({ name: "image_catalog", arguments: { action: "list_fonts" } }),
      );
      expect((fonts.data.fonts as Array<{ id: string }>).length).toBeGreaterThan(0);

      // 2. Ideation save + select -> project create inherits visualBible and mirrors proposals/
      const savedProposal = parseToolJson(
        await client.callTool({
          name: "image_ideation",
          arguments: {
            action: "save",
            projectId: "lc-proj",
            bundleId: "bundle-lc",
            bundle: {
              domain: "image",
              briefSummary: "High-impact 3:4 Japanese neo-pop manga poster",
              userIntentAnchor: {
                corePremise: "Full-bleed 3:4 Japanese neo-pop 180-degree fisheye illustration",
                preservedConstraints: ["3:4", "no_text_in_image", "no black lens frame"],
              },
              recommendedProposalId: "opt-a",
              comparisonSummary: "Three distinct neo-pop framing directions.",
              proposals: [
                {
                  id: "opt-a",
                  title: "Neo-Pop Coral Fisheye",
                  styleDirection:
                    "Coral-orange Japanese neo-pop 180-degree fisheye cel-shaded manga",
                  flowStructure: [
                    "Extreme close-up face",
                    "Giant checkerboard sleeve",
                    "Graphic backdrop",
                  ],
                  differentiators: ["Coral backdrop", "Cyan eyes through orange glasses"],
                  toolingAndAssets: ["external-brain-image-gen"],
                  tradeoffs: "High graphic contrast with zero realistic depth blur.",
                  preservedUserConstraints: ["3:4", "no_text_in_image", "no black lens frame"],
                  visualWorld: {
                    medium: "2D flat cel-shaded hand-inked manga illustration",
                    semanticColorPairs: { background: "#FF5A36", accent: "#F7E648" },
                  },
                  lookAndCraft: {
                    microSurface: "Fine comic pen cross-hatching and subtle paper grain",
                    lightingArchitecture: "Flat graphic cel-shading with crisp black outlines",
                  },
                },
                {
                  id: "opt-b",
                  title: "Neo-Pop Acid Yellow Variant",
                  styleDirection: "Acid-lemon street fashion editorial print",
                  flowStructure: ["Dutch tilt portrait", "Oversized hoodie frame"],
                  differentiators: ["Lemon-dominant field", "Halftone ink splatter"],
                  toolingAndAssets: ["external-brain-image-gen"],
                  tradeoffs: "Brighter yellow backdrop lowers yellow sleeve contrast.",
                  preservedUserConstraints: ["3:4", "no_text_in_image", "no black lens frame"],
                  visualWorld: {
                    medium: "2D flat cel shading",
                    semanticColorPairs: { background: "#F7E648", accent: "#111111" },
                  },
                  lookAndCraft: {
                    microSurface: "Halftone screenprint dots",
                    lightingArchitecture: "Graphic high-key",
                  },
                },
                {
                  id: "opt-c",
                  title: "Neo-Pop Cream Zine Variant",
                  styleDirection: "Cream paper risograph underground zine",
                  flowStructure: ["Centered wide-angle lens bulge", "Diagonal color blocks"],
                  differentiators: ["Cream paper negative space", "Two-tone ink pop"],
                  toolingAndAssets: ["external-brain-image-gen"],
                  tradeoffs: "Softer punch than full coral flood.",
                  preservedUserConstraints: ["3:4", "no_text_in_image", "no black lens frame"],
                  visualWorld: {
                    medium: "2D manga ink and risograph flat fill",
                    semanticColorPairs: { background: "#FFF7E6", accent: "#FF5A36" },
                  },
                  lookAndCraft: {
                    microSurface: "Risograph overprint misregistration",
                    lightingArchitecture: "Crisp flat key",
                  },
                },
              ],
            },
          },
        }),
      );
      expect(savedProposal.isError).toBe(false);

      await client.callTool({
        name: "image_ideation",
        arguments: {
          action: "select",
          projectId: "lc-proj",
          bundleId: "bundle-lc",
          selectedProposalId: "opt-a",
        },
      });

      const created = parseToolJson(
        await client.callTool({
          name: "image_project",
          arguments: {
            action: "create",
            projectId: "lc-proj",
            title: "Lifecycle Closure Project",
            projectDir,
            width: 1080,
            height: 1440,
            proposalBundleId: "bundle-lc",
          },
        }),
      );
      expect(created.isError).toBe(false);
      expect(created.data.proposalBundleId).toBe("bundle-lc");
      expect(created.data.proposalOptionId).toBe("opt-a");
      expect(created.data.visualBible.title).toBe("Neo-Pop Coral Fisheye");
      expect(fs.existsSync(path.join(projectDir, "visual-bible.json"))).toBe(true);
      expect(fs.existsSync(path.join(projectDir, "proposals", "bundle-lc.json"))).toBe(true);

      // 3. Delegated generation -> job ledger tracks delegated_pending -> import reconciles to completed!
      const genDelegate = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "generate",
            projectId: "lc-proj",
            providerId: "external-brain-image-gen",
            prompt: "Vibrant neo-pop 3:4 fisheye manga portrait",
            role: "hero_keyframe",
            seed: 77,
          },
        }),
      );
      expect(genDelegate.isError).toBe(false);
      expect(genDelegate.data.status).toBe("delegate_to_brain");
      const delegatedJobId = genDelegate.data.job.jobId as string;
      expect(genDelegate.data.job.status).toBe("delegated_pending");
      expect(genDelegate.data.nextArgumentsTemplate.jobId).toBe(delegatedJobId);

      // Second delegated job to verify job_cancel
      const genToCancel = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "generate",
            projectId: "lc-proj",
            providerId: "external-brain-image-gen",
            prompt: "Draft to cancel",
          },
        }),
      );
      const cancelJobId = genToCancel.data.job.jobId as string;
      const cancelled = parseToolJson(
        await client.callTool({
          name: "image_project",
          arguments: {
            action: "job_cancel",
            projectId: "lc-proj",
            jobId: cancelJobId,
            reason: "Superseded",
          },
        }),
      );
      expect(cancelled.data.status).toBe("cancelled");

      // Import reconciles delegatedJobId cleanly
      const imported = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "import",
            projectId: "lc-proj",
            sourcePath: good3x4,
            assetId: "hero-01",
            role: "hero_keyframe",
            providerId: "external-brain-image-gen",
            promptHash: genDelegate.data.promptHash,
            jobId: delegatedJobId,
            seed: 77,
          },
        }),
      );
      expect(imported.isError).toBe(false);
      expect(imported.data.reconciledJob.status).toBe("completed");
      expect(imported.data.reconciledJob.assetId).toBe("hero-01");
      expect(fs.existsSync(imported.data.outputPath as string)).toBe(true);

      const jobStatus = parseToolJson(
        await client.callTool({
          name: "image_project",
          arguments: { action: "job_status", projectId: "lc-proj", jobId: delegatedJobId },
        }),
      );
      expect(jobStatus.data.status).toBe("completed");

      // 4. Series upsert + bind + machine QC + black border warning + pure black failure
      await client.callTool({
        name: "image_project",
        arguments: {
          action: "series_upsert",
          projectId: "lc-proj",
          seriesId: "deck-1",
          targetCount: 1,
          aspectRatio: "3:4",
          overviewAssetId: "hero-01",
          overviewConfirmed: true,
          canaryPages: [1],
        },
      });
      await client.callTool({
        name: "image_project",
        arguments: {
          action: "series_bind_page",
          projectId: "lc-proj",
          pageIndex: 1,
          assetId: "hero-01",
          role: "cover",
        },
      });

      // Import bad pure-black & bordered drafts to verify QC discriminators
      await client.callTool({
        name: "image_generate",
        arguments: {
          action: "import",
          projectId: "lc-proj",
          sourcePath: pureBlack,
          assetId: "bad-black",
        },
      });
      await client.callTool({
        name: "image_generate",
        arguments: {
          action: "import",
          projectId: "lc-proj",
          sourcePath: bordered,
          assetId: "has-border",
        },
      });

      const qcFail = parseToolJson(
        await client.callTool({
          name: "image_qc_and_handoff",
          arguments: { action: "verify_qc", projectId: "lc-proj", assetIds: ["bad-black"] },
        }),
      );
      expect(qcFail.data.passed).toBe(false);
      expect((qcFail.data.blockingIssues as string[]).join(" ")).toMatch(/blank|pure black/i);

      const qcBorder = parseToolJson(
        await client.callTool({
          name: "image_qc_and_handoff",
          arguments: { action: "verify_qc", projectId: "lc-proj", assetIds: ["has-border"] },
        }),
      );
      expect(qcBorder.data.passed).toBe(true);
      expect(qcBorder.data.assetChecks[0].blackBorderDetected).toBe(true);
      expect((qcBorder.data.warnings as string[]).join(" ")).toMatch(/black corners|borders/i);

      // Reject bad drafts & approve hero-01 (syncs series page 1 -> approved)
      await client.callTool({
        name: "image_qc_and_handoff",
        arguments: {
          action: "approve_asset",
          projectId: "lc-proj",
          assetId: "bad-black",
          approvalStatus: "rejected",
          notes: "Blank frame",
        },
      });
      await client.callTool({
        name: "image_qc_and_handoff",
        arguments: {
          action: "approve_asset",
          projectId: "lc-proj",
          assetId: "has-border",
          approvalStatus: "rejected",
          notes: "Letterbox border",
        },
      });
      const approved = parseToolJson(
        await client.callTool({
          name: "image_qc_and_handoff",
          arguments: {
            action: "approve_asset",
            projectId: "lc-proj",
            assetId: "hero-01",
            approvalStatus: "approved",
            notes: "Crisp 3:4 artwork",
          },
        }),
      );
      expect(approved.data.asset.approvalStatus).toBe("approved");
      expect(approved.data.series.pages[0].status).toBe("approved");

      // Re-run QC (skips rejected drafts automatically) -> clean pass!
      const qcPass = parseToolJson(
        await client.callTool({
          name: "image_qc_and_handoff",
          arguments: { action: "verify_qc", projectId: "lc-proj" },
        }),
      );
      expect(qcPass.data.passed).toBe(true);
      expect(qcPass.data.assetChecks).toHaveLength(1);
      expect(fs.existsSync(path.join(projectDir, "qc", "latest-qc.json"))).toBe(true);

      // Submit external Brain visual review
      const review = parseToolJson(
        await client.callTool({
          name: "image_qc_and_handoff",
          arguments: {
            action: "submit_review",
            projectId: "lc-proj",
            assetId: "hero-01",
            verdict: "approve",
            summary: "10/10 visual acceptance",
            imageScorecard: {
              framingAspect: 10,
              typographyAccuracy: 10,
              materialLighting: 10,
              seriesContinuity: 10,
              cutoutCleanliness: 10,
            },
          },
        }),
      );
      expect(review.isError).toBe(false);
      expect(review.data.totalReviews).toBe(1);

      // 5. Export handoff WITHOUT repeating projectDir (auto-resolved!) and check auto-attached QC receipt
      const exported = parseToolJson(
        await client.callTool({
          name: "image_qc_and_handoff",
          arguments: {
            action: "export_handoff",
            projectId: "lc-proj",
            assetIds: ["hero-01"],
            title: "Auto-resolved Handoff",
          },
        }),
      );
      expect(exported.isError).toBe(false);
      const bundle = importHandoffBundle(exported.data.manifestPath as string, {
        expectedKinds: ["image"],
        requirePassedChecks: true,
      });
      expect(bundle.manifest.checks.some((c) => c.checkerId === "image.verify_qc")).toBe(true);

      // 6. Status, delivery report, and cleanup (dryRun + rejectedDrafts removal)
      const statusRes = parseToolJson(
        await client.callTool({
          name: "image_project",
          arguments: { action: "status", projectId: "lc-proj" },
        }),
      );
      expect(statusRes.data.assetCounts.approved).toBe(1);
      expect(statusRes.data.assetCounts.rejected).toBe(2);

      const builtReport = parseToolJson(
        await client.callTool({
          name: "image_project",
          arguments: { action: "build_report", projectId: "lc-proj" },
        }),
      );
      expect(fs.existsSync(builtReport.data.reportJsonPath as string)).toBe(true);
      expect(fs.existsSync(builtReport.data.reportMarkdownPath as string)).toBe(true);

      const shownReport = parseToolJson(
        await client.callTool({
          name: "image_project",
          arguments: { action: "show_report", projectId: "lc-proj" },
        }),
      );
      expect(shownReport.data.report.latestReviewVerdict).toBe("approve");

      const dryCleanup = parseToolJson(
        await client.callTool({
          name: "image_project",
          arguments: {
            action: "cleanup",
            projectId: "lc-proj",
            dryRun: true,
            rejectedDrafts: true,
          },
        }),
      );
      expect(dryCleanup.data.removedAssetIds).toEqual(
        expect.arrayContaining(["bad-black", "has-border"]),
      );

      const realCleanup = parseToolJson(
        await client.callTool({
          name: "image_project",
          arguments: {
            action: "cleanup",
            projectId: "lc-proj",
            dryRun: false,
            rejectedDrafts: true,
          },
        }),
      );
      expect(realCleanup.data.preservedAssetCount).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("handles circuit-breaker failover strictly across enabled providers, fitMode alignment, and structured references", async () => {
    const tmp = makeTmpDir("af-img-gen-resilience-");
    const refImg = createPatternPng(path.join(tmp, "ref.png"), "128x128");
    const src600x400 = createPatternPng(path.join(tmp, "raw-600x400.png"), "600x400");

    const providers: DiffusionProviderPlugin[] = [
      {
        id: "primary-api",
        name: "Primary",
        kind: "openai_compatible_image",
        enabled: true,
        isDefault: true,
        optional: true,
        protocolVersion: "videocreator.reference.v1",
        mediaKinds: ["image"],
        args: [],
        env: {},
        timeoutSec: 30,
        notes: "",
      },
      {
        id: "secondary-api",
        name: "Secondary",
        kind: "openai_compatible_image",
        enabled: true,
        isDefault: false,
        optional: true,
        protocolVersion: "videocreator.reference.v1",
        mediaKinds: ["image"],
        args: [],
        env: {},
        timeoutSec: 30,
        notes: "",
      },
      {
        id: "disabled-local",
        name: "Disabled",
        kind: "mcp_tool",
        enabled: false,
        isDefault: false,
        optional: true,
        protocolVersion: "videocreator.reference.v1",
        mediaKinds: ["image"],
        args: [],
        env: {},
        timeoutSec: 30,
        notes: "",
      },
    ];

    const breaker = new WorkerCircuitBreaker();
    const called: string[] = [];

    // Primary fails with HTTP 429 (trips circuit), secondary succeeds, fitMode="exact_crop" aligns 600x400 -> 300x400!
    const outPath = path.join(tmp, "out-aligned.png");
    const res = await generateImageWithProvider(
      providers,
      {
        projectId: "res-proj",
        prompt: "Test failover and resolution alignment",
        providerId: "primary-api",
        width: 300,
        height: 400,
        allowFallback: true,
        fitMode: "exact_crop",
        references: [
          { sourcePath: refImg, role: "character_reference", label: "hero", gridCell: "A1" },
          { sourcePath: path.join(tmp, "missing.png"), role: "style_reference", label: "ghost" },
        ],
        outputPath: outPath,
      },
      {
        circuitBreaker: breaker,
        invokeProvider: async (provider, input) => {
          called.push(provider.id);
          if (provider.id === "primary-api") {
            throw new Error("HTTP 429 rate_limit exceeded");
          }
          fs.copyFileSync(src600x400, input.outputPath);
          return {
            outputPath: input.outputPath,
            model: "mock-v2",
            appliedReferences: input.validReferences.map((r) => ({
              role: r.role,
              resolvedPath: r.sourcePath!,
              label: r.label,
              gridCell: r.gridCell,
            })),
            droppedReferences: [],
          };
        },
      },
    );

    expect(res.status).toBe("completed");
    if (res.status !== "completed") throw new Error("Expected completed");
    expect(called).toEqual(["primary-api", "secondary-api"]);
    expect(res.providerId).toBe("secondary-api");
    expect(res.actualWidth).toBe(300);
    expect(res.actualHeight).toBe(400);
    expect(res.fitApplied).toBe("exact_crop");
    expect(res.appliedReferences).toHaveLength(1);
    expect(res.appliedReferences[0]?.gridCell).toBe("A1");
    expect(res.droppedReferences).toHaveLength(1);
    expect(breaker.check("primary-api").open).toBe(true);

    // When all enabled fail, NEVER invokes disabled-local and throws ResourceFallbackExhaustedError
    const called2: string[] = [];
    await expect(
      generateImageWithProvider(
        providers,
        {
          projectId: "res-proj",
          prompt: "Exhaust all enabled",
          providerId: "primary-api",
          width: 300,
          height: 400,
          allowFallback: true,
          outputPath: path.join(tmp, "out-exhaust.png"),
        },
        {
          circuitBreaker: breaker,
          invokeProvider: async (provider) => {
            called2.push(provider.id);
            throw new Error("Secondary failure");
          },
        },
      ),
    ).rejects.toThrow(ResourceFallbackExhaustedError);
    // primary-api was skipped immediately by open circuit, secondary-api was attempted, disabled-local was NEVER touched!
    expect(called2).toEqual(["secondary-api"]);
  });

  it("executes pro image edits (fit_aspect, trim_border, remove_background, composite) with full lineage, render_template, and parallel template workers", async () => {
    const dataRoot = makeTmpDir("af-img-pro-data-");
    const projectDir = makeTmpDir("af-img-pro-proj-");
    const srcDir = makeTmpDir("af-img-pro-src-");
    const workspace = new ImageWorkspace(dataRoot, repoRoot);

    workspace.createProject({
      projectId: "pro-proj",
      title: "Pro Edits & Templates",
      projectDir,
      width: 480,
      height: 360,
    });

    const basePng = createPatternPng(path.join(srcDir, "base.png"), "400x300");
    const whiteBgPng = createSolidPng(path.join(srcDir, "white-bg.png"), "0xFFFFFF", "200x200");
    const borderedPng = createBorderedPng(path.join(srcDir, "bordered.png"), "200x160", "320x240");
    const overlayPng = createSolidPng(path.join(srcDir, "badge.png"), "0xFF5A36", "80x80");

    workspace.importImageAsset("pro-proj", { sourcePath: basePng, assetId: "base" });
    workspace.importImageAsset("pro-proj", { sourcePath: whiteBgPng, assetId: "white" });
    workspace.importImageAsset("pro-proj", { sourcePath: borderedPng, assetId: "bordered" });
    workspace.importImageAsset("pro-proj", { sourcePath: overlayPng, assetId: "badge" });

    // fit_aspect (cover_crop + contain_pad)
    const fitted = await fitAspectImage(workspace, "pro-proj", {
      sourceAssetId: "base",
      width: 300,
      height: 400,
      mode: "cover_crop",
      assetId: "base-3x4",
    });
    expect(fitted.width).toBe(300);
    expect(fitted.height).toBe(400);
    expect(fitted.derivedFromAssetId).toBe("base");
    expect(fitted.editOperation).toBe("fit_aspect");

    // trim_border
    expect(detectCornerBlackBorders(borderedPng)).toBe(true);
    const trimmed = await trimBorderImage(workspace, "pro-proj", {
      sourceAssetId: "bordered",
      assetId: "bordered-trimmed",
    });
    expect(trimmed.trimmed).toBe(true);
    expect(trimmed.asset.width).toBeLessThan(320);
    expect(trimmed.asset.height).toBeLessThan(240);
    expect(trimmed.asset.derivedFromAssetId).toBe("bordered");
    expect(trimmed.asset.editOperation).toBe("trim_border");

    // remove_background (colorkey -> transparent RGBA PNG)
    const cutout = await removeBackgroundImage(workspace, "pro-proj", {
      sourceAssetId: "white",
      method: "colorkey",
      keyColor: "#FFFFFF",
      assetId: "white-cutout",
    });
    expect(cutout.transparentAlpha).toBe(true);
    expect(cutout.editOperation).toBe("remove_background");
    expect(detectImageAlphaChannel(workspace.resolveAssetPath("pro-proj", cutout.assetId))).toBe(
      true,
    );

    // composite
    const comp = await compositeOverlayImage(workspace, "pro-proj", {
      sourceAssetId: "base",
      overlayAssetId: "badge",
      x: 20,
      y: 20,
      overlayWidth: 64,
      overlayHeight: 64,
      opacity: 0.85,
      assetId: "base-with-badge",
    });
    expect(comp.width).toBe(400);
    expect(comp.height).toBe(300);
    expect(comp.derivedFromAssetId).toBe("base");
    expect(comp.editOperation).toBe("composite");

    // Parallel image_template_coder worker batch with mock RoleExecutorRegistry
    const workerCfgPath = path.join(srcDir, "workers.plugins.json");
    fs.writeFileSync(
      workerCfgPath,
      JSON.stringify({
        schemaVersion: 3,
        executors: { "mock-image-worker": { kind: "mock_direct", enabled: true } },
        roles: {
          workers: {
            enabled: true,
            adapters: [{ executorId: "mock-image-worker", enabled: true }],
            slots: {
              image_template_coder: {
                enabled: true,
                primary: "mock-image-worker",
                candidates: [{ executorId: "mock-image-worker", enabled: true }],
              },
            },
          },
        },
      }),
      "utf8",
    );

    const mockRegistry = new RoleExecutorRegistry();
    mockRegistry.register({
      kind: "mock_direct",
      supportsMultimodal: false,
      supportsZeroMcp: true,
      supportsStructuredJson: false,
      async executeDirect(req) {
        const outFile = path.join(req.workDir, "output", "template.html");
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        const briefPath = path.join(req.workDir, "TASK_BRIEF.md");
        const taskText = `${req.prompt}\n${fs.existsSync(briefPath) ? fs.readFileSync(briefPath, "utf8") : ""}`;
        const html = taskText.includes("BAD_EXTERNAL")
          ? '<html><script src="https://evil.example/x.js"></script></html>'
          : '<!doctype html><html><body style="margin:0;width:320px;height:240px;background:#FF5A36;color:#FFF;display:flex;align-items:center;justify-content:center;"><h1>POSTER</h1></body></html>';
        fs.writeFileSync(outFile, html, "utf8");
        return { ok: true, exitCode: 0, stdout: html, text: html };
      },
      parseOutput(raw) {
        return { text: raw.stdout, rawStdout: raw.stdout };
      },
      classifyError() {
        return null;
      },
    });

    const batch = await dispatchImageTemplateWorkerBatch({
      repoRoot,
      dataRoot,
      workspace,
      projectId: "pro-proj",
      configPath: workerCfgPath,
      registry: mockRegistry,
      allocationOverride: [
        { adapterId: "mock-image-worker", slotIndex: 0 },
        { adapterId: "mock-image-worker", slotIndex: 1 },
      ],
      tasks: [
        {
          id: "card-ok",
          objective: "Render clean poster card",
          width: 320,
          height: 240,
          renderToAsset: true,
        },
        { id: "card-bad", objective: "BAD_EXTERNAL test rejection", width: 320, height: 240 },
      ],
    });
    expect(batch.total).toBe(2);
    expect(batch.succeeded).toBe(1);
    expect(batch.failed).toBe(1);
    expect(batch.results[0]?.ok).toBe(true);
    expect(batch.results[0]?.asset?.width).toBe(320);
    expect(fs.existsSync(batch.results[0]!.htmlPath!)).toBe(true);
    expect(batch.results[1]?.ok).toBe(false);
    expect((batch.results[1]?.validationIssues ?? []).join(" ")).toMatch(/External network/i);

    // Asset-pack template render_template + retina render_html via MCP
    const { server } = createImageMcpServer({ repoRoot, dataRoot });
    const client = await connectInMemory(server);
    try {
      const tplRes = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "render_template",
            projectId: "pro-proj",
            presetId: "launch-orbit",
            imageAssetId: "base",
            props: { title: "新纪元", subtitle: "测试海报", brand: "AGENTFORGE", detail: "2026" },
            width: 960,
            height: 540,
            assetId: "tpl-poster",
          },
        }),
      );
      expect(tplRes.isError).toBe(false);
      expect(tplRes.data.width).toBe(960);
      expect(tplRes.data.height).toBe(540);
      expect(tplRes.data.editOperation).toBe("render_template");
      expect(tplRes.data.derivedFromAssetId).toBe("base");

      const htmlRetina = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "render_html",
            projectId: "pro-proj",
            htmlContent:
              '<html><body style="margin:0;background:transparent;"><div style="width:100px;height:100px;background:#FF5A36;border-radius:50%;"></div></body></html>',
            width: 160,
            height: 160,
            deviceScaleFactor: 2,
            omitBackground: true,
            assetId: "retina-badge",
          },
        }),
      );
      expect(htmlRetina.isError).toBe(false);
      expect(htmlRetina.data.width).toBe(320);
      expect(htmlRetina.data.height).toBe(320);
      expect(htmlRetina.data.transparentAlpha).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("executes batch_generate + idempotent cacheHit + real persisted outputPath via local CLI fixture provider, plus Control Plane image.verify_qc and single-still scoring", async () => {
    const dataRoot = makeTmpDir("af-img-batch-data-");
    const projectDir = makeTmpDir("af-img-batch-proj-");
    const srcDir = makeTmpDir("af-img-batch-src-");
    const samplePng = createPatternPng(path.join(srcDir, "sample.png"), "320x320");
    const sampleB64 = fs.readFileSync(samplePng).toString("base64");

    // Create a local deterministic CLI provider script returning the test PNG
    const fixtureScript = path.join(srcDir, "mock-cli-provider.mjs");
    fs.writeFileSync(
      fixtureScript,
      `const b64 = ${JSON.stringify(sampleB64)};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (buf += c));
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({ ok: true, imageBase64: b64, mimeType: "image/png", model: "fixture-v1" }));
});
`,
    );

    const customConfig = path.join(srcDir, "image.plugins.json");
    fs.writeFileSync(
      customConfig,
      JSON.stringify({
        schemaVersion: 1,
        domain: "image",
        pools: {
          imageProviders: [
            {
              id: "fixture-cli-image",
              name: "Fixture CLI Image",
              kind: "cli_agent",
              enabled: true,
              isDefault: true,
              optional: true,
              protocolVersion: "videocreator.reference.v1",
              mediaKinds: ["image"],
              command: process.execPath,
              args: [fixtureScript],
              env: {},
              timeoutSec: 30,
              notes: "",
            },
          ],
          mediaTools: [],
          browserCapture: [],
        },
      }),
    );

    // Run MCP with isolated empty temp repoRoot so it uses our standalone fallback config
    const fakeRepo = makeTmpDir("af-img-fake-repo-");
    const { server } = createImageMcpServer({
      repoRoot: fakeRepo,
      dataRoot,
      configPath: customConfig,
    });
    const client = await connectInMemory(server);
    try {
      await client.callTool({
        name: "image_project",
        arguments: {
          action: "create",
          projectId: "batch-proj",
          title: "Batch & Cache Test",
          projectDir,
          width: 320,
          height: 320,
        },
      });

      const first = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "generate",
            projectId: "batch-proj",
            prompt: "Identical cacheable prompt",
            seed: 9,
          },
        }),
      );
      expect(first.isError).toBe(false);
      expect(first.data.cacheHit).toBe(false);
      // Real persisted outputPath (NOT deleted .gen-* temp path!)
      expect(first.data.outputPath).not.toContain(".gen-");
      expect(fs.existsSync(first.data.outputPath as string)).toBe(true);
      expect(fs.existsSync(path.join(dataRoot, "image-defaults.json"))).toBe(true);

      // Second identical call hits idempotent cache!
      const second = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "generate",
            projectId: "batch-proj",
            prompt: "Identical cacheable prompt",
            seed: 9,
          },
        }),
      );
      expect(second.isError).toBe(false);
      expect(second.data.cacheHit).toBe(true);
      expect(second.data.asset.assetId).toBe(first.data.asset.assetId);

      // batch_generate with buildContactSheet=true
      const batch = parseToolJson(
        await client.callTool({
          name: "image_generate",
          arguments: {
            action: "batch_generate",
            projectId: "batch-proj",
            maxConcurrency: 2,
            buildContactSheet: true,
            items: [
              { prompt: "Batch item A", assetId: "batch-a" },
              { prompt: "Batch item B", assetId: "batch-b" },
            ],
          },
        }),
      );
      expect(batch.isError).toBe(false);
      expect(batch.data.completed).toBe(2);
      expect(fs.existsSync(batch.data.contactSheet.outputPath as string)).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }

    // Control Plane: verify node.image.verify_qc & image.verify_qc checker work end-to-end
    const dagDataRoot = makeTmpDir("af-img-dag2-data-");
    const dagProjDir = makeTmpDir("af-img-dag2-proj-");
    const videoWorkspace = new VideoWorkspace(dagDataRoot, { repoRoot });
    const runtime = createDefaultPlatformRuntime({
      repoRoot,
      dataRoot: dagDataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
      qcVerifier: new QcVerifier(videoWorkspace),
    });
    try {
      expect(runtime.workflowNodes.list({ domain: "image" }).map((n) => n.id)).toContain(
        "node.image.verify_qc",
      );
      const genNode = runtime.workflowNodes.get("node.image.generate");
      expect(genNode?.resourceSetId).toBe("image.generate");

      const now = new Date().toISOString();
      const project = runtime.workspaces.ensureProjectWorkspaces(
        CreationProjectSchema.parse({
          id: "img-qc-dag",
          name: "Image QC DAG",
          goal: "Import, fit_aspect, and run machine QC via Control Plane",
          workspaceKinds: ["image"],
          projectDir: dagProjDir,
          createdAt: now,
          updatedAt: now,
        }),
      );
      const { plan } = runtime.planService.createPlan({
        projectId: project.id,
        title: "Image Fit & QC Pipeline",
        activate: true,
        tasks: [
          {
            id: "t-import",
            title: "Import sample image",
            objective: "Import sample",
            workspaceKind: "image",
            capability: "image.generate",
            parameters: { sourcePath: samplePng, assetId: "src-1" },
            outputSpec: { kind: "image" },
          },
          {
            id: "t-fit",
            title: "Fit to 3:4",
            objective: "Fit sample to 300x400",
            workspaceKind: "image",
            capability: "image.edit",
            dependsOn: ["t-import"],
            inputArtifacts: [{ artifactId: "t-import", alias: "source" }],
            parameters: {
              operation: "fit_aspect",
              width: 300,
              height: 400,
              mode: "cover_crop",
              expectedAspectRatio: "3:4",
              assetId: "fitted-1",
            },
            outputSpec: { kind: "image" },
            checks: [{ checkerId: "image.verify_qc", required: true }],
          },
        ],
      });
      const settled = await runtime.coordinator.runPlanUntilSettled(plan.id, {
        pollMs: 10,
        timeoutMs: 15_000,
      });
      expect(settled.plan.status).toBe("completed");
      const checks = runtime.store.listCheckResults({ projectId: project.id });
      expect(checks.some((c) => c.checkerId === "image.verify_qc" && c.verdict === "passed")).toBe(
        true,
      );
    } finally {
      await runtime.close();
    }

    // Single-image full-bleed no_text_in_image scoring fix
    const singleSpec = ImagePromptSpecSchema.parse({
      domain: "image",
      title: "Neo-Pop Fisheye Portrait",
      subjectTruth:
        "Young Japanese anime girl with messy silver-pink short hair, oversized bright orange round glasses magnifying bright cyan eyes, wide excited expression, lemon yellow oversized hoodie, giant black-and-white checkerboard sleeve reaching toward the camera",
      styleDirection:
        "Japanese neo-pop art and Y2K Harajuku street fashion manga illustration with 2D flat cel shading, crisp black variable-weight outlines, and fine comic pen cross-hatching",
      aspectRatio: "3:4",
      layoutIntent:
        "Extreme 180-degree fisheye diagonal close-up filling the full 3:4 frame with giant checkerboard foreground sleeve and coral-orange graphic backdrop",
      microSurface:
        "Dense manga ink cross-hatching, fine pen linework, subtle paper grain and ink splatters",
      lightingArchitecture: "Flat 2D graphic cel shading with zero soft 3D gradients",
      opticalLook:
        "180-degree fisheye barrel distortion with dramatic foreshortening and zero black lens frame",
      valueGrouping:
        "High-key coral orange background, lemon yellow midtone, crisp black ink accents",
      textPolicy: "no_text_in_image",
      antiDriftNegatives: ["black lens frame", "vignette", "3D soft shading", "watermark", "text"],
      negatives: ["black lens frame", "vignette", "watermark"],
    });
    const audit = evaluateMetaPromptEnrichment(singleSpec);
    expect(audit.passed).toBe(true);
    expect(audit.overallScore).toBeGreaterThanOrEqual(85);
  });
});
