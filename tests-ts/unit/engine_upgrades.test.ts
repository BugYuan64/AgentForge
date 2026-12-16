import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeShotTimeline,
  StoryboardSchema,
  stripOpaqueLightSvgBackgrounds,
  totalStoryboardFrames,
} from "../../video/contracts/index.js";
import { validateTtsPitch, validateTtsRate } from "../../video/core/audio.js";
import {
  validateCustomShotSource,
  writeCustomShot,
  writeSharedShotModule,
} from "../../video/core/customShotSandbox.js";
import { extractPaletteFromRgb, importReference } from "../../video/core/reference.js";
import { buildMuxAudioArgs, collectAudioClips } from "../../video/core/renderer.js";
import { compareShotWithReference } from "../../video/core/visualCompare.js";
import { VideoWorkspace } from "../../video/core/workspace.js";
import { createVideoMcpServer } from "../../video/mcp/server.js";
import { createControlPlaneServer } from "../../video/server/app.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-upgrades-"));
  tempDirs.push(dir);
  return dir;
}

function makeSolidImage(filename: string, color: string): void {
  execFileSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=1`, "-frames:v", "1", filename],
    { windowsHide: true, stdio: "ignore" },
  );
}

function makePatternImage(filename: string, bg: string, box: string): void {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${bg}:s=320x180:d=1`,
      "-vf",
      `drawbox=x=20:y=20:w=120:h=140:color=${box}:t=fill`,
      "-frames:v",
      "1",
      filename,
    ],
    { windowsHide: true, stdio: "ignore" },
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("VideoCreator P0/P1/P2 Engine Upgrades", () => {
  it("computes TransitionSeries timeline overlaps and clamps safely while keeping zero-overlap backward compatibility", () => {
    const legacy = StoryboardSchema.parse({
      title: "Legacy",
      category: "product_promo",
      shots: [
        {
          kind: "template",
          id: "s1",
          title: "Shot 1",
          componentId: "title_card",
          durationInFrames: 60,
          transition: "fade",
          props: { headline: "A" },
        },
        {
          kind: "template",
          id: "s2",
          title: "Shot 2",
          componentId: "title_card",
          durationInFrames: 90,
          transition: "fade",
          props: { headline: "B" },
        },
      ],
    });
    expect(totalStoryboardFrames(legacy)).toBe(150);
    expect(computeShotTimeline(legacy).map((t) => t.startFrame)).toEqual([0, 60]);

    const overlapped = StoryboardSchema.parse({
      title: "Overlapped",
      category: "product_promo",
      shots: [
        {
          kind: "template",
          id: "s1",
          title: "Shot 1",
          componentId: "title_card",
          durationInFrames: 60,
          transition: "fade",
          props: { headline: "A" },
        },
        {
          kind: "template",
          id: "s2",
          title: "Shot 2",
          componentId: "title_card",
          durationInFrames: 90,
          transition: "slide_left",
          transitionDurationInFrames: 15,
          props: { headline: "B" },
        },
        {
          kind: "template",
          id: "s3",
          title: "Shot 3",
          componentId: "title_card",
          durationInFrames: 30,
          transition: "cut",
          transitionDurationInFrames: 20,
          props: { headline: "C" },
        },
        {
          kind: "template",
          id: "s4",
          title: "Shot 4",
          componentId: "title_card",
          durationInFrames: 20,
          transition: "zoom",
          transitionDurationInFrames: 50,
          props: { headline: "D" },
        },
      ],
    });
    const timeline = computeShotTimeline(overlapped);
    expect(timeline.map((e) => e.overlapWithPrev)).toEqual([0, 15, 0, 10]);
    expect(timeline.map((e) => e.startFrame)).toEqual([0, 45, 135, 155]);
    expect(totalStoryboardFrames(overlapped)).toBe(175);
  });

  it("strips opaque light SVG backgrounds from Sculta blueprints while preserving vector borders and strokes", () => {
    const scultaSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900" width="1200" height="900">
<rect width="1200" height="900" fill="#f8fafc"/>
<rect x="20" y="20" width="1160" height="860" fill="none" stroke="#1e293b" stroke-width="2"/>
<rect x="820" y="780" width="340" height="80" fill="#ffffff" stroke="#1e293b" stroke-width="1.5"/>
<rect x="100" y="100" width="60" height="60" fill="#1e293b"/>
<line x1="600" y1="20" x2="600" y2="880" stroke="#cbd5e1" stroke-width="1"/>
</svg>`;
    const cleaned = stripOpaqueLightSvgBackgrounds(scultaSvg);
    expect(cleaned).not.toContain('fill="#f8fafc"');
    expect(cleaned).toContain(
      'x="20" y="20" width="1160" height="860" fill="none" stroke="#1e293b"',
    );
    expect(cleaned).toContain(
      'x="820" y="780" width="340" height="80" fill="none" stroke="#1e293b"',
    );
    expect(cleaned).toContain('fill="#1e293b"');
    expect(cleaned).toContain('<line x1="600"');
  });

  it("validates TTS rate/pitch safely and builds FFmpeg mux args with BGM looping, ducking, SFX cues, and composition audio", () => {
    expect(validateTtsRate("+15%")).toBe("+15%");
    expect(validateTtsRate("-10%")).toBe("-10%");
    expect(validateTtsPitch("+5Hz")).toBe("+5Hz");
    expect(validateTtsPitch("-2st")).toBe("-2st");
    expect(() => validateTtsRate("15%")).toThrow(RangeError);
    expect(() => validateTtsRate("+10%; rm -rf /")).toThrow(RangeError);
    expect(() => validateTtsPitch("bad")).toThrow(RangeError);

    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    const project = ws.createProject({
      id: "audio-mix-test",
      name: "Audio Mix Test",
      storyboard: {
        schemaVersion: 1,
        title: "Mix",
        category: "product_promo",
        theme: "obsidian-editorial",
        fps: 30,
        width: 1920,
        height: 1080,
        backgroundAudioAssetId: "bgm",
        backgroundAudioLoop: true,
        backgroundAudioVolume: 0.25,
        backgroundAudioDuckingDb: -12,
        enableCompositionAudio: true,
        sfxCues: [{ assetId: "whoosh", frame: 45, volume: 0.7, durationSec: 0.8 }],
        shots: [
          {
            kind: "template",
            id: "s1",
            title: "S1",
            componentId: "title_card",
            durationInFrames: 60,
            transition: "fade",
            audioAssetId: "vo1",
            props: { headline: "One" },
          },
          {
            kind: "template",
            id: "s2",
            title: "S2",
            componentId: "title_card",
            durationInFrames: 60,
            transition: "fade",
            transitionDurationInFrames: 10,
            audioAssetId: "vo2",
            props: { headline: "Two" },
          },
        ],
      },
    });
    const clips = collectAudioClips(project);
    expect(clips.map((c) => `${c.kind}:${c.assetId}@${c.startFrame}`)).toEqual([
      "narration:vo1@0",
      "narration:vo2@50",
      "bgm:bgm@0",
      "sfx:whoosh@45",
    ]);
    const args = buildMuxAudioArgs({
      source: "in.mp4",
      destination: "out.mp4",
      clips,
      resolveAsset: (id) => `${id}.wav`,
      fps: 30,
      durationInFrames: 110,
      includeSourceAudio: true,
    });
    expect(args).toContain("-stream_loop");
    const fcIndex = args.indexOf("-filter_complex");
    const filterComplex = args[fcIndex + 1]!;
    expect(filterComplex).toContain("[0:a:0]");
    expect(filterComplex).toContain("[acomp]");
    expect(filterComplex).toContain("eval=frame");
    expect(filterComplex).toContain("volume=0.7");
    expect(filterComplex).toContain("alimiter=limit=0.95");
    expect(filterComplex).toContain("amix=inputs=5:normalize=0");
  });

  it("supports delete_asset, prune_unused_assets, captions data URIs, and shared custom-shot modules", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    ws.createProject({
      id: "asset-shared-test",
      name: "Asset & Shared Module Test",
      storyboard: {
        schemaVersion: 1,
        title: "Shared",
        category: "tech_explainer",
        theme: "obsidian-editorial",
        fps: 30,
        width: 1280,
        height: 720,
        subtitleStyle: { mode: "overlay", bottomOffset: 36, highlightColor: "#dcfa82" },
        shots: [
          {
            kind: "custom",
            id: "hero",
            title: "Hero",
            customFile: "shots/hero.tsx",
            durationInFrames: 60,
            transition: "fade",
            captionAssetId: "cap-hero",
            props: {},
          },
        ],
      },
    });

    const pngBytes = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    ws.writeAssetBuffer("asset-shared-test", pngBytes, {
      id: "used-in-custom",
      kind: "image",
      filename: "used.png",
    });
    ws.writeAssetBuffer("asset-shared-test", pngBytes, {
      id: "orphan-old",
      kind: "image",
      filename: "orphan.png",
    });
    ws.writeAssetBuffer(
      "asset-shared-test",
      Buffer.from(
        JSON.stringify({
          captions: [{ text: "Hello ", startMs: 0, endMs: 500, timestampMs: 250, confidence: 1 }],
        }),
        "utf8",
      ),
      {
        id: "cap-hero",
        kind: "captions",
        filename: "hero-captions.json",
      },
    );

    const captionUris = ws.resolveAssetDataUris("asset-shared-test", { assetIds: ["cap-hero"] });
    expect(captionUris["cap-hero"]).toMatch(/^data:application\/json;base64,/);

    // Write shared helper under shots/_shared/ and import it from custom shot
    const hashBeforeShared = ws.computeLiveContentHash("asset-shared-test");
    const sharedRes = await writeSharedShotModule(
      ws,
      "asset-shared-test",
      "palette.ts",
      `export const ACCENT_HEX = "#dcfa82";\nexport const HERO_ASSET_ID = "used-in-custom";\n`,
      { repoRoot: process.cwd() },
    );
    expect(sharedRes.ok, sharedRes.diagnostics.join("\n")).toBe(true);
    expect(sharedRes.relativePath).toBe("shots/_shared/palette.ts");
    expect(ws.computeLiveContentHash("asset-shared-test")).not.toBe(hashBeforeShared);

    const shotRes = await writeCustomShot(
      ws,
      "asset-shared-test",
      "hero",
      `import React from "react";
import { AbsoluteFill } from "remotion";
import { ACCENT_HEX, HERO_ASSET_ID } from "./_shared/palette.js";
export const CustomShot: React.FC = () => (
  <AbsoluteFill style={{ color: ACCENT_HEX }}>{HERO_ASSET_ID}</AbsoluteFill>
);
`,
      { repoRoot: process.cwd() },
    );
    expect(shotRes.ok, shotRes.diagnostics.join("\n")).toBe(true);

    // Forbidden relative paths outside ./_shared/* must still be rejected
    expect(
      validateCustomShotSource(`import x from "./other.js"; export const CustomShot = () => null;`),
    ).toHaveLength(1);
    expect(
      validateCustomShotSource(
        `import x from "../secret.js"; export const CustomShot = () => null;`,
      ),
    ).toHaveLength(1);

    // Referenced asset inside shots/_shared must be protected from deletion/pruning
    expect(() => ws.deleteAsset("asset-shared-test", "used-in-custom")).toThrow(/still referenced/);
    expect(() => ws.deleteAsset("asset-shared-test", "cap-hero")).toThrow(/still referenced/);

    const pruned = ws.pruneUnusedAssets("asset-shared-test");
    expect(pruned.removedAssetIds).toEqual(["orphan-old"]);
    expect(pruned.freedBytes).toBe(pngBytes.byteLength);
    const revAfterPrune = pruned.project.revision;
    const prunedAgain = ws.pruneUnusedAssets("asset-shared-test");
    expect(prunedAgain.removedAssetIds).toEqual([]);
    expect(prunedAgain.project.revision).toBe(revAfterPrune);
  });

  it("extracts vivid neon accents from dark obsidian frames and evaluates backdrop_candidate role cleanly", async () => {
    // 64x64 dark obsidian #090B10 with 6 dark shadow gradients + 0.3% neon lime #DCFA82
    const rgb = Buffer.alloc(64 * 64 * 3);
    for (let i = 0; i < 4096; i++) {
      rgb[3 * i] = 9;
      rgb[3 * i + 1] = 11;
      rgb[3 * i + 2] = 16;
    }
    const darkShades: Array<[number, number, number]> = [
      [18, 24, 34],
      [34, 42, 54],
      [50, 60, 74],
      [70, 82, 96],
      [90, 102, 118],
    ];
    for (let s = 0; s < darkShades.length; s++) {
      const [r, g, b] = darkShades[s]!;
      for (let k = 0; k < 200; k++) {
        const idx = 300 + s * 200 + k;
        rgb[3 * idx] = r;
        rgb[3 * idx + 1] = g;
        rgb[3 * idx + 2] = b;
      }
    }
    for (let k = 0; k < 12; k++) {
      const idx = 2000 + k;
      rgb[3 * idx] = 220;
      rgb[3 * idx + 1] = 250;
      rgb[3 * idx + 2] = 130;
    }
    const extracted = extractPaletteFromRgb(rgb);
    expect(extracted.suggestedBackgroundHex).toBe("#090B10");
    expect(extracted.suggestedAccentHex).toBe("#DCFA82");

    // Role-aware comparison: backdrop_candidate ignores foreground layout divergence
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    ws.createProject({ id: "ref-role-test", name: "Ref Role", templateId: "tpl-product-promo" });
    const refImg = path.join(root, "backdrop.png");
    const stillImg = path.join(root, "still.png");
    makeSolidImage(refImg, "0x101420");
    makePatternImage(stillImg, "0x101420", "0x243448");

    const ref = importReference(ws, "ref-role-test", {
      shotId: "intro",
      sourcePath: refImg,
      role: "backdrop_candidate",
    });
    const compared = await compareShotWithReference(
      ws,
      {
        renderShotStill: async () => ({
          absolutePath: stillImg,
          artifact: {
            renderId: "render_stub",
            kind: "shot_still",
            shotId: "intro",
            frame: 10,
            relativePath: "renders/stills/stub.png",
            sha256: "a".repeat(64),
            bytes: fs.statSync(stillImg).size,
            durationMs: 10,
            cacheHit: false,
            inputHash: "b".repeat(64),
            width: 320,
            height: 180,
            fps: 30,
            createdAt: new Date().toISOString(),
          },
        }),
      },
      "ref-role-test",
      { shotId: "intro", referenceId: ref.id },
    );
    expect(compared.comparison.metrics.evaluationMode).toBe("atmosphere_backdrop");
    expect(compared.comparison.metrics.overallAlignmentHint).toBe("strong");
    expect(compared.comparison.metrics.advisoryNote).toContain("Backdrop mode");
  });

  it("exposes get_server_info, asset pruning, shared modules, and render job APIs on MCP and HTTP control plane", async () => {
    const root = makeTempRoot();
    const created = createVideoMcpServer({
      role: "external_brain",
      dataRoot: root,
      repoRoot: process.cwd(),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await created.server.connect(serverTransport);
    const client = new Client({ name: "upgrade-test", version: "1.0.0" });
    await client.connect(clientTransport);
    try {
      const infoRes = await client.callTool({ name: "get_server_info", arguments: {} });
      expect(infoRes.isError).not.toBe(true);
      const info = JSON.parse((infoRes.content as Array<{ text: string }>)[0]!.text);
      expect(info.version).toBe("0.3.0");
      expect(info.staleSourceDetected).toBe(false);
      expect(info.registeredToolCount).toBeGreaterThanOrEqual(43);

      const jobsRes = await client.callTool({ name: "get_render_status", arguments: {} });
      expect(jobsRes.isError).not.toBe(true);
      expect(JSON.parse((jobsRes.content as Array<{ text: string }>)[0]!.text).jobs).toEqual([]);
    } finally {
      await client.close();
      await created.server.close();
    }

    // Verify HTTP /api/health serverInfo and /api/projects/:id/render-jobs
    const server = createControlPlaneServer({ repoRoot: process.cwd(), dataRoot: root, port: 0 });
    const baseUrl = await server.listen();
    try {
      const health = await (await fetch(`${baseUrl}/api/health`)).json();
      expect(health.ok).toBe(true);
      expect(health.serverInfo.version).toBe("0.3.0");
      expect(health.serverInfo.staleSourceDetected).toBe(false);

      const createResp = await fetch(`${baseUrl}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "http-upgrade-proj", name: "HTTP Test" }),
      });
      expect(createResp.status).toBe(201);

      const pruneResp = await fetch(`${baseUrl}/api/projects/http-upgrade-proj/assets/prune`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(pruneResp.status).toBe(200);
      expect((await pruneResp.json()).removedAssetIds).toEqual([]);

      const jobsResp = await fetch(`${baseUrl}/api/projects/http-upgrade-proj/render-jobs`);
      expect(jobsResp.status).toBe(200);
      expect((await jobsResp.json()).jobs).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
