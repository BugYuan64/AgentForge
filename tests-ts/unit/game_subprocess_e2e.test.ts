import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createGameMcpServer } from "../../domains/game/src/mcp/server.js";
import { recordGameVisualReview } from "../../domains/game/src/shared/gameService.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFakeGodotBinary(
  dir: string,
  options: { failGraphics?: boolean; corruptExport?: boolean } = {},
): string {
  const scriptJs = path.join(dir, "fake-godot.cjs");
  fs.writeFileSync(
    scriptJs,
    `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
function makePng(w, h) {
  const b = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a", "hex").copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b[24] = 8;
  b[25] = 6;
  return b;
}
if (args.includes("--version")) {
  console.log("4.3.stable.official.77dcf97d8");
  process.exit(0);
}
if (args.includes("--import")) {
  process.exit(0);
}
const exportIdx = args.indexOf("--export-release") >= 0 ? args.indexOf("--export-release") : args.indexOf("--export-debug");
if (exportIdx >= 0) {
  const outPath = args[exportIdx + 2];
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, ${options.corruptExport ? 'Buffer.from("BAD!")' : 'Buffer.from("GDPCmockpkg123456")'});
  process.exit(0);
}
const sepIdx = args.indexOf("--");
if (sepIdx >= 0 && args[sepIdx + 2]) {
  if (${options.failGraphics ? "true" : "false"}) {
    console.error("ERROR: Cannot open display");
    process.exit(1);
  }
  const outPng = args[sepIdx + 2];
  fs.mkdirSync(path.dirname(outPng), { recursive: true });
  fs.writeFileSync(outPng, makePng(16, 9));
  process.exit(0);
}
const scriptIdx = args.indexOf("--script");
if (scriptIdx >= 0) {
  const sp = args[scriptIdx + 1];
  const src = fs.existsSync(sp) ? fs.readFileSync(sp, "utf8") : "";
  if (src.includes("PARSE_FAIL")) {
    console.error("PARSE ERROR: mock parse error in " + sp);
    process.exit(1);
  }
  process.exit(0);
}
if (args.some((a) => a.includes("broken.tscn"))) {
  console.error("SCRIPT ERROR: Failed loading broken.tscn");
  process.exit(1);
}
process.exit(0);
`,
    "utf8",
  );
  if (process.platform === "win32") {
    const cmd = path.join(dir, "godot.cmd");
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${scriptJs}" %*\r\n`, "utf8");
    return cmd;
  }
  const sh = path.join(dir, "godot.sh");
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${scriptJs}" "$@"\n`, {
    mode: 0o755,
  });
  return sh;
}

function writeMatchingTemplates(dir: string, version = "4.3.stable"): string {
  const tplRoot = path.join(dir, "templates");
  const verDir = path.join(tplRoot, version);
  fs.mkdirSync(verDir, { recursive: true });
  fs.writeFileSync(path.join(verDir, "windows_release_x86_64.exe"), "mock-template");
  return tplRoot;
}

async function connectInMemory(server: McpServer) {
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  await server.connect(sT);
  const client = new Client({ name: "game-e2e-test", version: "1.0.0" });
  await client.connect(cT);
  return client;
}

function parseTextJson(res: unknown): Record<string, unknown> {
  const content = (res as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Game Domain Mock-Godot 4 Subprocess E2E", () => {
  it("runs ideation -> manifest inheritance -> scaffold -> headless/batch_check -> visual_capture/sheet -> slice gate -> export -> report -> cleanup", async () => {
    const binDir = makeTmpDir("af-fake-godot-");
    const godotCommand = writeFakeGodotBinary(binDir);
    const exportTemplatesDir = writeMatchingTemplates(binDir);
    const dataRoot = makeTmpDir("af-game-e2e-data-");
    const userDir = makeTmpDir("af-game-e2e-user-");

    const srv = createGameMcpServer({
      repoRoot,
      dataRoot,
      probeOptions: {
        godotCommand,
        exportTemplatesDir,
        hasDisplaySession: true,
        probeGraphicalContext: () => ({ available: true, detail: "Mock display ready" }),
      },
    });
    const client = await connectInMemory(srv.server);
    try {
      // 1. Ideation -> Prompt with lossless inheritance -> enriched forGodot tokens
      const ideaRes = await client.callTool({
        name: "game_ideation",
        arguments: {
          action: "save",
          projectId: "e2e-g1",
          bundle: {
            domain: "game",
            briefSummary: "2D dodge arena",
            recommendedProposalId: "opt-a",
            comparisonSummary: "Three arcade loops",
            proposals: [
              {
                id: "opt-a",
                title: "Neonless Slate Arena",
                visualWorld: {
                  medium: "Crisp 2D flat ink",
                  semanticColorPairs: { player: ["#112233", "#ffcc00"] },
                },
                lookAndCraft: {
                  colorArc: "Muted paper floor with amber hazards",
                  antiDriftNegatives: ["no blurry bloom"],
                },
                styleDirection: "Top-down 2D tactical dodge game with crisp silhouettes",
                flowStructure: ["Boot pad", "Wave 1", "Victory/Retry"],
                differentiators: ["Input buffer", "Dual-track verification"],
                toolingAndAssets: ["godot4", "game_script_coder"],
                tradeoffs: "Single arena scope",
              },
              {
                id: "opt-b",
                title: "Vertical Shaft",
                visualWorld: { medium: "Crisp 2D side-scroller" },
                lookAndCraft: { lightingArchitecture: "High-contrast rim silhouette" },
                styleDirection: "Side-scrolling 2D climber with jump stamina",
                flowStructure: ["Launch ledge", "Rising hazards", "Summit reset"],
                differentiators: ["Coyote time", "Headless checks"],
                toolingAndAssets: ["godot4"],
                tradeoffs: "Camera tuning",
                roleModelPlan: [
                  {
                    role: "game_script_coder",
                    executorId: "codex-cli",
                    currentModel: "cli-default",
                  },
                ],
              },
              {
                id: "opt-c",
                title: "Hex Guard",
                visualWorld: { medium: "Orthographic 3D board" },
                lookAndCraft: { microSurface: "Matte ceramic hex tiles" },
                styleDirection: "Orthographic 3D turn-based tile defense",
                flowStructure: ["Deploy units", "Defend core", "Win or restart"],
                differentiators: ["Replay determinism", "Capture sheet"],
                toolingAndAssets: ["godot4", "blender-3d"],
                tradeoffs: "UI density",
                roleModelPlan: [
                  {
                    role: "game_scene_coder",
                    executorId: "codex-cli",
                    currentModel: "cli-default",
                  },
                ],
              },
            ],
          },
        },
      });
      const ideaJson = parseTextJson(ideaRes);
      expect((ideaJson.richnessAudit as { passed: boolean }).passed).toBe(true);
      const bundleId = String(ideaJson.id);

      const promptRes = await client.callTool({
        name: "game_prompt",
        arguments: {
          action: "save",
          projectId: "e2e-g1",
          projectDir: userDir,
          proposalBundleId: bundleId,
          proposalOptionId: "opt-a",
          spec: {
            domain: "game",
            coreLoop: "Move, dash, collect 3 cores, reach exit",
            playerControls: ["WASD move", "Space dash", "R restart"],
            winConditions: ["3 cores + exit wins; 0 HP fails; R resets"],
            audioCues: ["Dash whoosh", "Core chime"],
            cameraViewportSpec: "2D fixed viewport 1280x720",
            figureGroundReadability: "Low-saturation backdrop with bold silhouettes",
            targetEngineId: "godot4",
            verificationCriteria: ["Headless logic boot test", "Visual HUD readability check"],
          },
        },
      });
      const promptJson = parseTextJson(promptRes);
      expect(promptJson.inheritedFields).toEqual(
        expect.arrayContaining([
          "spec.artDirection",
          "bible.worldMedium",
          "bible.semanticColorPairs",
        ]),
      );
      const manifestOnDisk = JSON.parse(
        fs.readFileSync(String(promptJson.designManifestPath), "utf8"),
      ) as {
        executionTokens: {
          forGodot: {
            playerControls: string[];
            cameraViewport: string;
            semanticColorPairs: string[];
          };
        };
      };
      const forGodot = manifestOnDisk.executionTokens.forGodot;
      expect(forGodot.playerControls).toContain("WASD move");
      expect(forGodot.cameraViewport).toContain("2D fixed viewport");
      expect(forGodot.semanticColorPairs[0]).toContain("player:");

      // 2. Scaffold consumes game-design-manifest.json (2d + audioBuses + proposal linkage)
      const scafRes = await client.callTool({
        name: "godot_scaffold",
        arguments: { projectId: "e2e-g1", projectDir: userDir },
      });
      const scafJson = parseTextJson(scafRes);
      expect(scafJson.dimension).toBe("2d");
      expect(scafJson.consumedManifest).toBe(true);
      expect(scafJson.proposalBundleId).toBe(bundleId);

      // 3. Author two test scripts (one ok, one parse error)
      const authorRes = await client.callTool({
        name: "godot_author",
        arguments: {
          projectId: "e2e-g1",
          writeFiles: [
            {
              relativePath: "scripts/test_ok.gd",
              content: "extends SceneTree\n# PASS_OK\nfunc _initialize():\n\tquit(0)\n",
            },
            {
              relativePath: "scripts/test_bad.gd",
              content: "extends SceneTree\n# PARSE_FAIL\nfunc _initialize():\n\tquit(1)\n",
            },
          ],
          registerScripts: ["scripts/test_ok.gd", "scripts/test_bad.gd"],
        },
      });
      expect(authorRes.isError).not.toBe(true);

      // 4. Headless check & parse-error classification
      const okHeadless = parseTextJson(
        await client.callTool({
          name: "godot_verify",
          arguments: {
            projectId: "e2e-g1",
            check: "headless_check",
            testScript: "res://scripts/test_ok.gd",
          },
        }),
      );
      expect((okHeadless.result as { verdict: string }).verdict).toBe("passed");

      const badHeadless = parseTextJson(
        await client.callTool({
          name: "godot_verify",
          arguments: {
            projectId: "e2e-g1",
            check: "headless_check",
            testScript: "res://scripts/test_bad.gd",
          },
        }),
      );
      expect(
        (badHeadless.result as { verdict: string; metrics: { errorCode: string } }).verdict,
      ).toBe("failed");
      expect((badHeadless.result as { metrics: { errorCode: string } }).metrics.errorCode).toBe(
        "SCRIPT_PARSE_ERROR",
      );

      // 5. Batch check with genuine retryFailedOnly cache reuse (test_ok cached, test_bad re-run)
      const batchRes = parseTextJson(
        await client.callTool({
          name: "godot_verify",
          arguments: {
            projectId: "e2e-g1",
            check: "batch_check",
            testScripts: ["res://scripts/test_ok.gd", "res://scripts/test_bad.gd"],
            retryFailedOnly: true,
          },
        }),
      );
      const batchData = batchRes.result as {
        passed: number;
        failed: number;
        skippedCached: number;
      };
      expect(batchData.passed).toBe(1);
      expect(batchData.failed).toBe(1);
      expect(batchData.skippedCached).toBe(1);

      // 6. Visual capture returns real persisted PNG + inline MCP image content
      const capRes = await client.callTool({
        name: "godot_verify",
        arguments: { projectId: "e2e-g1", check: "visual_capture" },
      });
      const capBlocks = capRes.content as Array<{ type: string; text?: string; mimeType?: string }>;
      expect(capBlocks.some((b) => b.type === "image" && b.mimeType === "image/png")).toBe(true);
      const capJson = JSON.parse(capBlocks[0]!.text!) as {
        result: { verdict: string; capturePath: string };
        job: { jobId: string };
      };
      expect(capJson.result.verdict).toBe("passed");
      expect(fs.existsSync(capJson.result.capturePath)).toBe(true);

      // 7. Capture sheet captures multiple states & persists capture-manifest.json
      const sheetRes = parseTextJson(
        await client.callTool({
          name: "godot_verify",
          arguments: {
            projectId: "e2e-g1",
            check: "capture_sheet",
            states: [
              { label: "boot", scene: "scenes/main.tscn" },
              { label: "hud", scene: "scenes/main.tscn" },
            ],
          },
        }),
      );
      const sheetData = sheetRes.result as {
        verdict: string;
        capturePaths: string[];
        manifestPath: string;
      };
      expect(sheetData.verdict).toBe("passed");
      expect(sheetData.capturePaths).toHaveLength(2);
      expect(fs.existsSync(sheetData.manifestPath)).toBe(true);

      // 8. Upsert export preset BEFORE slice approval so workspace contentHash stays locked
      const presetRes = await client.callTool({
        name: "godot_export",
        arguments: {
          projectId: "e2e-g1",
          action: "export_preset_upsert",
          preset: "Windows Desktop",
          platform: "Windows Desktop",
          exportPath: "exports/game.pck",
        },
      });
      expect(presetRes.isError).not.toBe(true);

      // 9. Re-run visual capture on final contentHash, record visual review, approve slice -> export -> report -> cleanup
      const finalCapRes = await client.callTool({
        name: "godot_verify",
        arguments: { projectId: "e2e-g1", check: "visual_capture" },
      });
      const finalCapJson = JSON.parse(
        (finalCapRes.content as Array<{ text?: string }>)[0]!.text!,
      ) as { result: { capturePath: string }; job: { jobId: string } };
      recordGameVisualReview(userDir, {
        reviewId: "rev-e2e-1",
        reviewer: "mock-reviewer",
        verdict: "approve",
        summary: "Clear figure-ground contrast",
        blockingCount: 0,
      });
      const approveRes = parseTextJson(
        await client.callTool({
          name: "godot_verify",
          arguments: {
            projectId: "e2e-g1",
            check: "approve_slice",
            jobId: finalCapJson.job.jobId,
            verdict: "approved",
            headlessPassed: true,
            visualReviewId: "rev-e2e-1",
            visualReviewVerdict: "approve",
          },
        }),
      );
      expect((approveRes.receipt as { verdict: string }).verdict).toBe("approved");

      const expRes = parseTextJson(
        await client.callTool({
          name: "godot_export",
          arguments: {
            projectId: "e2e-g1",
            action: "export_release",
            preset: "Windows Desktop",
            filename: "game.pck",
            requireVisualVerified: true,
          },
        }),
      );
      expect(expRes.ok).toBe(true);
      expect(expRes.verdict).toBe("passed");
      expect(fs.existsSync(String(expRes.outputPath))).toBe(true);

      const repRes = parseTextJson(
        await client.callTool({
          name: "godot_export",
          arguments: { projectId: "e2e-g1", action: "build_report" },
        }),
      );
      expect(repRes.effectiveState).toBe("passed");
      expect((repRes.visualReviews as Array<{ reviewId: string }>)[0]?.reviewId).toBe("rev-e2e-1");

      const showRes = parseTextJson(
        await client.callTool({
          name: "godot_export",
          arguments: { projectId: "e2e-g1", action: "show_report" },
        }),
      );
      expect(showRes.effectiveState).toBe("passed");

      const cleanRes = parseTextJson(
        await client.callTool({
          name: "godot_export",
          arguments: { projectId: "e2e-g1", action: "cleanup", tempCaptures: true, dryRun: false },
        }),
      );
      expect(cleanRes.dryRun).toBe(false);
      // Latest approved capture & exported PCK must still exist!
      expect(fs.existsSync(finalCapJson.result.capturePath)).toBe(true);
      expect(fs.existsSync(String(expRes.outputPath))).toBe(true);
    } finally {
      await client.close();
      await srv.server.close();
    }
  });

  it("honestly returns unavailable on display failure and fails on corrupted export bytes", async () => {
    const binDir = makeTmpDir("af-fake-godot-neg-");
    const godotCommand = writeFakeGodotBinary(binDir, { failGraphics: true, corruptExport: true });
    const exportTemplatesDir = writeMatchingTemplates(binDir);
    const dataRoot = makeTmpDir("af-game-neg-data-");
    const userDir = makeTmpDir("af-game-neg-user-");

    const srv = createGameMcpServer({
      repoRoot,
      dataRoot,
      probeOptions: { godotCommand, exportTemplatesDir, hasDisplaySession: true },
    });
    const client = await connectInMemory(srv.server);
    try {
      await client.callTool({
        name: "godot_scaffold",
        arguments: { projectId: "neg-g1", projectDir: userDir },
      });
      const capRes = parseTextJson(
        await client.callTool({
          name: "godot_verify",
          arguments: { projectId: "neg-g1", check: "visual_capture" },
        }),
      );
      expect((capRes.result as { verdict: string }).verdict).toBe("unavailable");

      await client.callTool({
        name: "godot_export",
        arguments: {
          projectId: "neg-g1",
          action: "export_preset_upsert",
          preset: "Win",
          platform: "Windows Desktop",
          exportPath: "exports/bad.pck",
        },
      });
      const badExp = parseTextJson(
        await client.callTool({
          name: "godot_export",
          arguments: {
            projectId: "neg-g1",
            action: "export_release",
            preset: "Win",
            filename: "bad.pck",
            allowUnverifiedSlice: true,
          },
        }),
      );
      expect(badExp.ok).toBe(false);
      expect((badExp.job as { errorCode: string }).errorCode).toBe("EXPORT_ARTIFACT_INVALID");
    } finally {
      await client.close();
      await srv.server.close();
    }
  });
});
