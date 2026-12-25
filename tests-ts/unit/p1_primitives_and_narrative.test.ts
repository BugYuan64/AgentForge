import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultPlatformRuntime } from "../../adapters/index.js";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import {
  StoryboardSchema,
  TransitionTypeSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { loadOrCreatePluginRegistry } from "../../domains/video/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { writeCustomShot } from "../../domains/video/src/video-code/customShotSandbox.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import {
  ANIMATION_PRIMITIVES_CATALOG,
  CameraKeyframeRig,
  DiegeticLabel,
  MicroBreath,
  SpotlightFreeze,
  TextureOverlay,
} from "../../domains/video/src/video-code/remotion/primitives/index.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, "vc-p1-suite-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("P1 Cinematic Primitives, 120-Shot Narrative Director & Built-in Skill Governance", () => {
  it("exports and catalogs the 5 lean cinematic primitives without bloating the core kit", () => {
    expect(typeof CameraKeyframeRig).toBe("function");
    expect(typeof MicroBreath).toBe("function");
    expect(typeof SpotlightFreeze).toBe("function");
    expect(typeof TextureOverlay).toBe("function");
    expect(typeof DiegeticLabel).toBe("function");

    const catalogNames = ANIMATION_PRIMITIVES_CATALOG.map((item) => item.name);
    for (const expected of [
      "CameraKeyframeRig",
      "MicroBreath",
      "SpotlightFreeze",
      "TextureOverlay",
      "DiegeticLabel",
    ]) {
      expect(catalogNames).toContain(expected);
    }
    expect(catalogNames).not.toContain("CutoutPuppet2D");
  });

  it("validates and typechecks a sandboxed custom TSX shot using all 5 new cinematic primitives", async () => {
    const dataRoot = makeTempRoot();
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "p1-tsx", name: "P1 TSX", templateId: "tpl-motion-poster" });

    const code = `import React from "react";
import { AbsoluteFill } from "remotion";
import {
  CameraKeyframeRig,
  DiegeticLabel,
  MicroBreath,
  SpotlightFreeze,
  TextureOverlay,
} from "videocreator/primitives";

export const CustomShot: React.FC<{ shot: any; theme: any }> = ({ theme }) => {
  return (
    <AbsoluteFill style={{ background: "#1b140d" }}>
      <CameraKeyframeRig
        lagFrames={0.25}
        keyframes={[
          { frame: 0, zoom: 1.0, x: 0, y: 0 },
          { frame: 24, zoom: 1.12, x: -16, y: -8, easing: "overshoot" },
          { frame: 59, zoom: 1.08, x: 0, y: 0, easing: "ease_out" },
        ]}
        shakes={[{ startFrame: 22, durationFrames: 8, amplitudePx: 6, frequencyHz: 18 }]}
      >
        <MicroBreath frequencyHz={1.25} scaleAmplitude={0.015} floatPx={4}>
          <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
            <div style={{ width: 220, height: 220, borderRadius: "50%", background: theme.accent }} />
          </AbsoluteFill>
        </MicroBreath>
      </CameraKeyframeRig>
      <DiegeticLabel
        text="托特"
        sublabel="时间赌局"
        xPct={66}
        yPct={38}
        startFrame={6}
        endFrame={54}
        showPointer
        pointerDirection="left"
      />
      <SpotlightFreeze triggerFrame={22} durationFrames={24} flashFrames={3} focusXPct={50} focusYPct={50} />
      <TextureOverlay preset="papyrus" opacity={0.22} />
      <TextureOverlay preset="vignette" opacity={0.45} />
    </AbsoluteFill>
  );
};
`;

    const result = await writeCustomShot(ws, "p1-tsx", "narrative-climax", code, {
      repoRoot,
      presetShot: {
        id: "narrative-climax",
        kind: "custom",
        customFile: "shots/narrative-climax.tsx",
        title: "Climax Dice Throw",
        durationInFrames: 60,
        transition: "flash_cut",
        transitionDurationInFrames: 8,
        sceneGroup: "act-2-wager",
        shotScale: "extreme_closeup",
        beatIntent: "drop",
        continuityProps: ["cracked-lunar-die"],
        props: {},
      },
    });
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it("supports 120-shot fast-cut storyboards, 3 new transitions, dag-narrative-story-film, and progressive narrative-storytelling skill", async () => {
    expect(TransitionTypeSchema.options).toEqual(
      expect.arrayContaining([
        "cut",
        "fade",
        "slide_left",
        "zoom",
        "whip_pan",
        "flash_cut",
        "wipe_ink",
      ]),
    );

    const shots120 = Array.from({ length: 120 }, (_, i) => ({
      id: `s-${String(i + 1).padStart(3, "0")}`,
      kind: "template" as const,
      componentId: "title_card" as const,
      title: `Beat ${i + 1}`,
      durationInFrames: 30,
      transition:
        i % 3 === 0
          ? ("cut" as const)
          : i % 3 === 1
            ? ("whip_pan" as const)
            : ("wipe_ink" as const),
      sceneGroup: `act-${Math.floor(i / 40) + 1}`,
      shotScale: i % 2 === 0 ? ("closeup" as const) : ("wide" as const),
      beatIntent: i === 0 ? ("hook" as const) : i === 119 ? ("payoff" as const) : undefined,
      props: { headline: `Beat ${i + 1}` },
    }));
    const parsed = StoryboardSchema.parse({
      title: "365 Days Fast Cut",
      category: "motion_poster",
      timingMode: "music_beats",
      subtitleStyle: { mode: "cinema_clean", baseColor: "#F8F4EC" },
      shots: shots120,
    });
    expect(parsed.shots).toHaveLength(120);

    // Built-in skill pool check & lean director slot (<= 3 default skills)
    const snapshot = loadOrCreatePluginRegistry(repoRoot, "agentforge.plugins.json", {
      skipProbes: true,
    });
    expect(snapshot.config.skills.some((s) => s.id === "narrative-storytelling")).toBe(true);
    const localSnapshot = loadOrCreatePluginRegistry(repoRoot, "agentforge.plugins.json", {
      skipProbes: true,
    });
    const directorSkills = localSnapshot.config.workers.slots?.director.skills ?? [];
    expect(directorSkills.length).toBeLessThanOrEqual(3);

    // Seeded DAG template & MCP progressive read_skill
    const dataRoot = makeTempRoot();
    const ws = new VideoWorkspace(dataRoot);
    const renderer = new VideoRenderer(ws, { repoRoot });
    const qc = new QcVerifier(ws);
    const runtime = createDefaultPlatformRuntime({
      repoRoot,
      dataRoot,
      videoWorkspace: ws,
      renderer,
      qcVerifier: qc,
    });
    try {
      const templateIds = runtime.store.listPlanTemplates().map((t) => t.id);
      expect(templateIds).toContain("dag-narrative-story-film");
    } finally {
      runtime.store.close();
    }

    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p1-mcp-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const rootSkill = await client.callTool({
        name: "media_catalog",
        arguments: { action: "read_skill", skillId: "narrative-storytelling" },
      });
      const rootJson = JSON.parse((rootSkill.content as Array<{ text: string }>)[0]!.text);
      expect(rootJson.availableFiles).toContain("references/hook-and-pacing-formula.md");
      expect(rootJson.availableFiles).toContain("references/silence-and-climax-rhythm.md");

      const refSkill = await client.callTool({
        name: "media_catalog",
        arguments: {
          action: "read_skill",
          skillId: "narrative-storytelling",
          relativePath: "references/silence-and-climax-rhythm.md",
        },
      });
      const refJson = JSON.parse((refSkill.content as Array<{ text: string }>)[0]!.text);
      expect(refJson.content.length).toBeGreaterThan(200);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
