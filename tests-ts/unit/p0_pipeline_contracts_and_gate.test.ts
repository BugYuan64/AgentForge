import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  BeatIntentSchema,
  ShotScaleSchema,
  StoryboardSchema,
  TransitionTypeSchema,
  VideoCategorySchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  containsJsxSyntax,
  writeSharedShotModule,
} from "../../domains/video/src/video-code/customShotSandbox.js";
import { prepareIsolatedWorkerBundle } from "../../domains/video/src/workers/injector.js";
import { formatMcpErrorEnvelope } from "../../platform/mcp/errorEnvelope.js";
import { evaluateMetaPromptEnrichment, evaluatePromptGate } from "../../platform/prompt/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-p0-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const text = content.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("P0: API contract normalization, blankCustom, TSX shared modules, submit_review & prompt gate", () => {
  it("#12 normalizes friendly cinematic enums, preserves .options, relaxes place/view, and exposes allowedValues on ZodError", () => {
    expect(TransitionTypeSchema.parse("none")).toBe("cut");
    expect(TransitionTypeSchema.parse("hard_cut")).toBe("cut");
    expect(TransitionTypeSchema.parse("dissolve")).toBe("fade");
    expect(TransitionTypeSchema.options).toContain("cut");

    expect(BeatIntentSchema.parse("climax")).toBe("payoff");
    expect(BeatIntentSchema.parse("intro")).toBe("hook");
    expect(BeatIntentSchema.parse("build")).toBe("escalation");
    expect(BeatIntentSchema.options).toContain("payoff");

    expect(ShotScaleSchema.parse("medium_wide")).toBe("medium_wide");
    expect(ShotScaleSchema.parse("medium_close")).toBe("medium_close");
    expect(ShotScaleSchema.parse("medium_closeup")).toBe("medium_close");
    expect(ShotScaleSchema.parse("close_up")).toBe("closeup");
    expect(ShotScaleSchema.options).toEqual(
      expect.arrayContaining(["medium_wide", "medium_close"]),
    );

    expect(VideoCategorySchema.parse("narrative_storytelling")).toBe("narrative_story");
    expect(VideoCategorySchema.parse("short_film")).toBe("cinematic_short");
    expect(VideoCategorySchema.parse("documentary")).toBe("cultural_explainer");

    const longPlace =
      "Candlelit Suzhou courtyard veranda beside rain-slicked bluestone tiles and carved lattice doors at twilight";
    const parsed = StoryboardSchema.parse({
      title: "Courtyard Rain",
      category: "narrative_storytelling",
      shots: [
        {
          id: "shot-01",
          kind: "template",
          componentId: "title_card",
          title: "Opening",
          durationInFrames: 90,
          place: longPlace,
          view: "Low 35mm dolly past wet stone eaves looking across warm lantern doorway",
          shotScale: "medium_wide",
          beatIntent: "climax",
          transition: "none",
          props: { headline: "Courtyard Rain" },
        },
      ],
    });
    expect(parsed.category).toBe("narrative_story");
    expect(parsed.shots[0]!.place).toBe(longPlace);
    expect(parsed.shots[0]!.shotScale).toBe("medium_wide");
    expect(parsed.shots[0]!.beatIntent).toBe("payoff");
    expect(parsed.shots[0]!.transition).toBe("cut");

    const bad = StoryboardSchema.safeParse({
      title: "Bad Enum",
      category: "unknown_genre_xyz",
      shots: [],
    });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      const env = formatMcpErrorEnvelope(bad.error, "storyboard_manage");
      expect(env.code).toBe("validation_error");
      expect(env.message).toContain("narrative_story");
      expect(JSON.stringify(env.details)).toContain("narrative_story");
    }
  });

  it("#11 creates 16:9 narrative/cinematic/cultural presets and blankCustom template-free projects", () => {
    const dataRoot = makeTempDir("af-p0-ws-");
    const ws = new VideoWorkspace(dataRoot, { repoRoot });

    const narrative = ws.createProject({
      id: "narr-1",
      name: "Autumn Scroll",
      category: "narrative_storytelling" as never,
      projectDir: makeTempDir("af-p0-narr-"),
    });
    expect(narrative.category).toBe("narrative_story");
    expect(narrative.templateId).toBe("tpl-narrative-story");
    expect(narrative.storyboard.width).toBe(3840);
    expect(narrative.storyboard.height).toBe(2160);

    const blankDir = makeTempDir("af-p0-blank-");
    const blank = ws.createProject({
      id: "blank-1",
      name: "Bespoke Short",
      blankCustom: true,
      projectDir: blankDir,
    });
    expect(blank.templateId).toBeUndefined();
    expect(blank.storyboard.width).toBe(3840);
    expect(blank.storyboard.height).toBe(2160);
    expect(blank.storyboard.shots).toHaveLength(1);
    expect(blank.storyboard.shots[0]!.kind).toBe("custom");
    expect(fs.existsSync(path.join(blankDir, "shots/shot-01.tsx"))).toBe(true);
    expect(blank.customShots["shot-01"]?.relativePath).toBe("shots/shot-01.tsx");
  });

  it("#13 auto-detects JSX in write_shared without extension and sets allowImportingTsExtensions in worker tsconfig", async () => {
    const dataRoot = makeTempDir("af-p0-tsx-");
    const projectDir = makeTempDir("af-p0-tsx-proj-");
    const ws = new VideoWorkspace(dataRoot, { repoRoot });
    const project = ws.createProject({
      id: "tsx-shared",
      name: "Shared TSX",
      blankCustom: true,
      projectDir,
    });

    const jsxShared = `import React from "react";
import { AbsoluteFill } from "remotion";

export const FilmFrame: React.FC<{ title: string }> = ({ title }) => (
  <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
    <span>{title}</span>
  </AbsoluteFill>
);
`;
    expect(containsJsxSyntax(jsxShared)).toBe(true);
    expect(containsJsxSyntax("export const answer = 42;")).toBe(false);

    const written = await writeSharedShotModule(ws, project.id, "filmFrame", jsxShared, {
      repoRoot,
    });
    expect(written.ok, written.diagnostics.join("; ")).toBe(true);
    expect(written.relativePath).toBe("shots/_shared/filmFrame.tsx");
    expect(fs.existsSync(path.join(projectDir, "shots/_shared/filmFrame.tsx"))).toBe(true);

    const bundle = prepareIsolatedWorkerBundle({
      repoRoot,
      dataRoot,
      runId: "run-tsx-check",
      role: "shot_coder",
      projectId: project.id,
      shotId: "shot-01",
      project: ws.loadProject(project.id),
      projectDir,
      skills: [],
      taskBrief: "Render shot-01 using ./_shared/filmFrame.tsx",
    });
    const tsconfig = JSON.parse(fs.readFileSync(bundle.tsconfigPath!, "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    expect(tsconfig.compilerOptions.allowImportingTsExtensions).toBe(true);
  });

  it("#1 & #14 enforces prompt gate, persists compiled prompts into worker snapshot without contentHash drift, and auto-fills submit_review metadata", async () => {
    const dataRoot = makeTempDir("af-p0-mcp-");
    const projectDir = makeTempDir("af-p0-mcp-proj-");
    const { server, ctx } = createMediaMcpServer({ repoRoot, dataRoot });
    const client = new Client({ name: "p0-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const createdRes = await client.callTool({
        name: "media_project",
        arguments: {
          action: "create",
          projectId: "gate-demo",
          title: "Gate Demo",
          blankCustom: true,
          projectDir,
        },
      });
      expect(createdRes.isError).toBeFalsy();

      // Thin single-shot blank storyboard should fail strict gate
      const blocked = await client.callTool({
        name: "prompt_manage",
        arguments: {
          action: "compile_storyboard",
          projectId: "gate-demo",
          gateMode: "strict",
        },
      });
      expect(blocked.isError).toBe(true);

      // Advisory mode persists prompts/compiled-storyboard.json without changing live contentHash
      const hashBefore = ctx.workspace.computeLiveContentHash("gate-demo");
      const advisory = await client.callTool({
        name: "prompt_manage",
        arguments: {
          action: "compile_storyboard",
          projectId: "gate-demo",
          gateMode: "advisory",
        },
      });
      expect(advisory.isError).toBeFalsy();
      const advisoryData = parseToolJson(advisory);
      expect(advisoryData.persistedCompiledPath).toBeTruthy();
      expect(fs.existsSync(path.join(projectDir, "prompts/compiled-storyboard.json"))).toBe(true);
      expect(ctx.workspace.computeLiveContentHash("gate-demo")).toBe(hashBefore);

      // Worker snapshot receives compiledPromptContext & handoff
      const bundle = prepareIsolatedWorkerBundle({
        repoRoot,
        dataRoot,
        runId: "run-gate-snap",
        role: "shot_coder",
        projectId: "gate-demo",
        shotId: "shot-01",
        project: ctx.workspace.loadProject("gate-demo"),
        projectDir,
        skills: [],
        taskBrief: "Build shot-01",
      });
      const snapshot = JSON.parse(fs.readFileSync(bundle.snapshotPath!, "utf8")) as Record<
        string,
        unknown
      >;
      expect(snapshot.compiledPromptContext).toBeTruthy();

      // #14 submit_review accepts flat args with verdict='pass' and auto-fills metadata
      const review1 = await client.callTool({
        name: "qc_and_report",
        arguments: {
          action: "submit_review",
          projectId: "gate-demo",
          verdict: "pass",
          summary: "Framing and pacing look clean.",
          aestheticScorecard: {
            openingHook: 8,
            compositionDepth: 8,
            identityCohesion: 8,
            motionBeatEnergy: 8,
            typographyIntegration: 8,
            lightingFinish: 8,
            narrativeArc: 8,
          },
        },
      });
      expect(review1.isError).toBeFalsy();
      const r1Data = parseToolJson(review1);
      expect(r1Data.verdict).toBe("approve");
      expect(r1Data.round).toBe(1);
      expect(r1Data.reviewerExecutor).toBe("external_brain");
      expect(typeof r1Data.reviewId).toBe("string");
      expect(String(r1Data.contentHash)).toHaveLength(64);

      // Second review auto-increments round and accepts partial nested review object
      const review2 = await client.callTool({
        name: "qc_and_report",
        arguments: {
          action: "submit_review",
          projectId: "gate-demo",
          review: {
            verdict: "changes_requested",
            summary: "Adjust title contrast",
            issues: [{ shotId: "shot-01", message: "Low contrast on opening title" }],
          },
        },
      });
      expect(review2.isError).toBeFalsy();
      const r2Data = parseToolJson(review2);
      expect(r2Data.verdict).toBe("revise");
      expect(r2Data.round).toBe(2);
      expect(r2Data.affectedShotIds).toEqual(["shot-01"]);

      // Direct evaluatePromptGate checks overall >= 60 & each dimension >= 40
      const mockAudit = evaluateMetaPromptEnrichment(
        {
          domain: "video",
          shots: [
            {
              id: "s1",
              durationSec: 4,
              energy: 3,
              subtitlePolicy: "inherit",
              visualDriver: "code_only",
              references: [],
            },
            {
              id: "s2",
              durationSec: 4,
              energy: 3,
              subtitlePolicy: "inherit",
              visualDriver: "code_only",
              references: [],
            },
          ],
          references: [],
          negatives: [],
        },
        undefined,
      );
      const gateVerdict = evaluatePromptGate(mockAudit);
      expect(gateVerdict.passed).toBe(false);
      expect(gateVerdict.blockingDimensions.length).toBeGreaterThan(0);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
