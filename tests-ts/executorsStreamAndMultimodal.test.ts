import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { auditWorkerRun } from "../platform/executors/audit.js";
import { agyCliExecutorPlugin } from "../platform/executors/builtin/agyCli.js";
import { claudeCliExecutorPlugin } from "../platform/executors/builtin/claudeCli.js";
import { buildClaudeIsolationBundle } from "../platform/executors/isolation.js";
import {
  dispatchPlatformDirector,
  dispatchPlatformVisualReview,
} from "../platform/orchestration/index.js";

const REPO_ROOT = path.resolve(".");

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agentforge-stream-test-"));
}

describe("streaming and multimodal worker executors", () => {
  it("builds Claude with stream-json and verbose output", () => {
    const workDir = temporaryDirectory();
    try {
      const bundle = buildClaudeIsolationBundle({}, workDir);
      expect(bundle.args).toContain("stream-json");
      expect(bundle.args).toContain("--verbose");
      expect(bundle.args).not.toContain("json");
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("allowlists Read/Write for Claude workspace-write under dontAsk and keeps read-only restricted", async () => {
    const workDir = temporaryDirectory();
    try {
      const writeLaunch = await claudeCliExecutorPlugin.prepareCliLaunch!({
        executorId: "claude-cli",
        def: { id: "claude-cli", kind: "claude_cli", binary: process.execPath },
        prompt: "Write proposals",
        workDir,
        sandbox: "workspace-write",
      });
      const allowIdx = writeLaunch.args.indexOf("--allowedTools");
      expect(allowIdx).toBeGreaterThan(-1);
      expect(writeLaunch.args[allowIdx + 1]).toContain("Read");
      expect(writeLaunch.args[allowIdx + 1]).toContain("Write");

      const roLaunch = await claudeCliExecutorPlugin.prepareCliLaunch!({
        executorId: "claude-cli",
        def: { id: "claude-cli", kind: "claude_cli", binary: process.execPath },
        prompt: "Inspect only",
        workDir,
        sandbox: "read-only",
      });
      const roDisIdx = roLaunch.args.indexOf("--disallowedTools");
      expect(roDisIdx).toBeGreaterThan(-1);
      expect(roLaunch.args[roDisIdx + 1]).toContain("Write");
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("sends Agy image evidence as a plain string prompt", async () => {
    const workDir = temporaryDirectory();
    const imagePath = path.join(workDir, "evidence.png");
    fs.writeFileSync(imagePath, "png");
    try {
      const launch = await agyCliExecutorPlugin.prepareCliLaunch!({
        def: { binary: process.execPath },
        prompt: "Return JSON",
        workDir,
        attachments: [imagePath],
      } as never);
      const event = JSON.parse(launch.stdin ?? "{}") as {
        message?: { content?: unknown };
      };
      expect(typeof event.message?.content).toBe("string");
      expect(event.message?.content).toContain("Inspect EVERY file via read_file");
      expect(event.message?.content).toContain(path.resolve(imagePath));
      expect(event.message?.content).not.toContain('"type":"image"');
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("parses Claude stream-json and legacy result envelopes", () => {
    const streamed = [
      JSON.stringify({ type: "thinking_tokens", thinking_tokens: 4 }),
      JSON.stringify({
        type: "result",
        structured_output: { answer: "streamed" },
        result: "ignored",
      }),
    ].join("\n");
    const parsedStream = claudeCliExecutorPlugin.parseOutput({ stdout: streamed } as never);
    expect(parsedStream.json).toEqual({ answer: "streamed" });

    const parsedLegacy = claudeCliExecutorPlugin.parseOutput({
      stdout: JSON.stringify({ result: { answer: "legacy" } }),
    } as never);
    expect(parsedLegacy.json).toEqual({ answer: "legacy" });
  });

  it("audits Claude stream usage once and flags unexpected MCP calls", () => {
    const stdout = [
      JSON.stringify({
        type: "assistant",
        message: {
          usage: { input_tokens: 2, output_tokens: 3 },
          content: [{ type: "tool_use", name: "mcp__rogue__inspect", input: {} }],
        },
      }),
      JSON.stringify({
        type: "result",
        usage: { input_tokens: 11, output_tokens: 17, cache_read_input_tokens: 5 },
      }),
    ].join("\n");
    const summary = auditWorkerRun({
      kind: "claude_cli",
      stdout,
      exitCode: 0,
      durationMs: 100,
      allowedMcpIds: ["trusted"],
    });
    expect(summary.inputTokens).toBe(11);
    expect(summary.outputTokens).toBe(17);
    expect(summary.cachedInputTokens).toBe(5);
    expect(summary.mcpCallCount).toBe(1);
    expect(summary.suspiciousHits).toContain("unexpected_mcp:rogue/inspect");
  });

  it("normalizes natural LLM visual_review fields (shotId, description, synonyms, long summary)", async () => {
    const tmp = temporaryDirectory();
    const imgPath = path.join(tmp, "sheet.png");
    fs.writeFileSync(imgPath, "png-placeholder");
    try {
      const res = await dispatchPlatformVisualReview({
        repoRoot: REPO_ROOT,
        dataRoot: path.join(tmp, "data"),
        evidence: {
          domain: "video",
          projectId: "proj-norm-vrev",
          round: 1,
          qcPassed: true,
          styleFidelityChecks: [],
          previousIssues: [],
          evidenceImages: [{ kind: "contact_sheet", label: "sheet", path: imgPath }],
        },
        executorOverride: {
          id: "mock-agy",
          kind: "agy_cli",
          supportsMultimodal: true,
          async execute() {
            return {
              ok: true,
              output: {
                verdict: "revise",
                summary: "A".repeat(950),
                aestheticScorecard: {
                  openingHook: 8,
                  compositionDepth: 8,
                  identityCohesion: 7,
                  motionBeatEnergy: 8,
                  typographyIntegration: 6,
                  lightingFinish: 8,
                },
                issues: [
                  {
                    shotId: "s04",
                    severity: "warning",
                    category: "typography-legibility",
                    description: `Subtle glow halo reduces contrast behind lyrics. ${"x".repeat(360)}`,
                    fix: "Deepen bottom scrim opacity by 12%.",
                  },
                  {
                    shotId: "s09",
                    severity: "critical",
                    category: "freeze",
                    description: "Hold frame lasts too long before beat drop.",
                  },
                ],
                styleFidelityFindings: [
                  "Warm amber gold seams hold across shots.",
                  "Y".repeat(320),
                ],
              },
            };
          },
        },
      });
      expect(res.report?.verdict).toBe("revise");
      expect(res.report?.summary.length).toBeLessThanOrEqual(800);
      expect(res.report?.issues).toHaveLength(2);
      expect(res.report?.issues[0]).toMatchObject({
        targetId: "s04",
        severity: "suggestion",
        category: "legibility",
      });
      expect(res.report?.issues[1]).toMatchObject({
        targetId: "s09",
        severity: "blocking",
        category: "timing",
      });
      expect(res.report?.affectedTargetIds).toEqual(["s04", "s09"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("normalizes LLM ideation proposal bundles without weakening core distinctness invariants", async () => {
    const tmp = temporaryDirectory();
    try {
      const makeOpt = (id: string, title: string) => ({
        id,
        title,
        recommendedTheme: "amber-studio",
        themeOverrides: { bg: "#120D0A", badRgba: "rgba(0,0,0,0.5)", accent: "#D4AF37" },
        visualWorld: {
          medium: "Tactile kintsugi miniature diorama",
          semanticColorPairs: { warmth: "#D4AF37 -> #1A1412" },
          typographyVoice: "Editorial serif with crisp micro-tracked captions",
          recurringSymbols: ["golden seam", "porcelain shard"],
        },
        styleDirection: `${title} distinct handcrafted visual world with rich lighting depth.`,
        flowStructure: [
          `[${title}] 0-3s hook introducing ${id} signature motif`,
          `[${title}] Chorus drop climax on exact downbeat`,
        ],
        differentiators: [`Distinct craft for ${title}`, "Beat-locked cut precision"],
        toolingAndAssets: ["codex-image", "remotion-core"],
        tradeoffs: ["Requires consistent master anchor plates"],
        roleModelPlan: [
          {
            role: "visual-reviewer",
            executorId: "agy-cli",
            model: "gemini-4-neon-xhigh",
            effort: "xhigh",
          },
        ],
      });
      const res = await dispatchPlatformDirector({
        repoRoot: REPO_ROOT,
        dataRoot: path.join(tmp, "data"),
        projectId: "proj-norm-dir",
        domain: "video",
        mode: "ideation",
        brief: "3 MV proposals",
        executorOverride: {
          id: "mock-claude",
          kind: "claude_cli",
          async execute() {
            return {
              ok: true,
              output: {
                bundle: {
                  domain: "video",
                  summary: "Three distinct 1080p beat-sync MV creative directions.",
                  proposals: [
                    makeOpt("opt a", "Kintsugi Memory Box"),
                    makeOpt("opt b", "Rainlit Film Reel"),
                    makeOpt("opt c", "Sunlit Pressed Postcards"),
                  ],
                  openQuestions: [
                    "Prefer tactile warm diorama or nocturnal neon rain?",
                    "Include kinetic subtitle typography throughout?",
                    "Target pure code or hybrid diffusion?",
                    "Fourth question should be capped cleanly.",
                  ],
                },
              },
            };
          },
        },
      });
      expect(res.proposals?.domain).toBe("video");
      expect(res.proposals?.proposals).toHaveLength(3);
      expect(res.proposals?.proposals[0]?.id).toBe("opt-a");
      expect(res.proposals?.recommendedProposalId).toBe("opt-a");
      expect(res.proposals?.proposals[0]?.themeOverrides).toEqual({
        bg: "#120D0A",
        accent: "#D4AF37",
      });
      expect(res.proposals?.proposals[0]?.visualWorld?.semanticColorPairs?.warmth).toEqual([
        "#D4AF37",
        "#1A1412",
      ]);
      expect(res.proposals?.proposals[0]?.roleModelPlan?.[0]?.role).toBe("visual_reviewer");
      expect(res.proposals?.openQuestions).toHaveLength(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
