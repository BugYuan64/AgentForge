import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DeterministicTtsProvider,
  generateDeterministicWav,
  probeAudioDurationSec,
  syncAudioTimeline,
} from "../../domains/media/src/shared/audio.js";
import { RevisionConflictError, VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import { parseCsvRows } from "../../domains/media/src/video-code/batch.js";
import {
  validateCustomShotSource,
  writeCustomShot,
} from "../../domains/media/src/video-code/customShotSandbox.js";

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videocreator-core-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("V1/V3/V5/V7 Core Engine unit checks", () => {
  it("manages project lifecycle, optimistic revision locking, stale transition, and asset hashing", () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);

    const created = ws.createProject({
      id: "demo-promo",
      name: "Launch Promo",
      templateId: "tpl-product-promo",
    });
    expect(created.id).toBe("demo-promo");
    expect(created.revision).toBe(1);
    expect(created.storyboard.shots.length).toBe(3);

    // Mark as qc_passed, then update shot props -> must bump revision and transition to stale
    created.status = "qc_passed";
    ws.saveProject(created, false);

    const updated = ws.setShotProps(
      "demo-promo",
      "intro",
      {
        headline: "Updated Headline",
      },
      1,
    );
    expect(updated.revision).toBe(2);
    expect(updated.status).toBe("stale");
    expect(updated.contentHash).not.toBe(created.contentHash);

    // Stale expectedRevision must throw RevisionConflictError
    expect(() => ws.setShotProps("demo-promo", "intro", { headline: "Conflict" }, 1)).toThrow(
      RevisionConflictError,
    );

    // Asset registration & data URI resolution
    const fakePng = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    const { asset } = ws.writeAssetBuffer("demo-promo", fakePng, {
      id: "hero-ui",
      kind: "ui_capture",
      filename: "hero.png",
      width: 1,
      height: 1,
    });
    expect(asset.sha256).toHaveLength(64);
    const uris = ws.resolveAssetDataUris("demo-promo");
    expect(uris["hero-ui"]).toMatch(/^data:image\/png;base64,/);
  });

  it("generates valid WAV audio, probes real duration with ffprobe, and syncs storyboard frames", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    ws.createProject({
      id: "audio-sync-test",
      name: "Audio Sync Test",
      templateId: "tpl-product-promo",
    });

    const wav = generateDeterministicWav({ durationSec: 2.0 });
    const wavPath = path.join(root, "sample.wav");
    fs.writeFileSync(wavPath, wav);
    const probed = probeAudioDurationSec(wavPath);
    expect(probed).toBeGreaterThan(1.85);
    expect(probed).toBeLessThan(2.15);

    const synced = await syncAudioTimeline(ws, "audio-sync-test", {
      ttsProvider: new DeterministicTtsProvider(),
      paddingSec: 0.25,
    });
    expect(synced.syncedShots.length).toBe(3);
    for (const s of synced.syncedShots) {
      expect(s.audioAssetId).toBeTruthy();
      expect(s.durationSec).toBeGreaterThan(1.0);
      expect(s.durationInFrames).toBeGreaterThanOrEqual(30);
    }
  });

  it("enforces custom shot WritePolicy, rejects forbidden imports, and rolls back invalid TSX", async () => {
    const root = makeTempRoot();
    const ws = new VideoWorkspace(root);
    const project = ws.createProject({
      id: "custom-sandbox",
      name: "Custom Shot Sandbox",
      storyboard: {
        schemaVersion: 1,
        title: "Custom Demo",
        category: "tech_explainer",
        theme: "obsidian-editorial",
        fps: 30,
        width: 1280,
        height: 720,
        shots: [
          {
            kind: "custom",
            id: "hero-custom",
            title: "Custom Hero",
            customFile: "shots/hero-custom.tsx",
            durationInFrames: 60,
            transition: "fade",
            props: {},
          },
        ],
      },
    });
    expect(project.storyboard.shots[0]?.kind).toBe("custom");

    // Forbidden import must be rejected before write
    const badIssues = validateCustomShotSource(
      `import fs from "node:fs"; export const CustomShot = () => null;`,
    );
    expect(badIssues.length).toBeGreaterThan(0);

    // Valid custom TSX importing Remotion ecosystem packages & lucide-react compiles cleanly
    const validTsx = `import React from "react";
import { noise2D } from "@remotion/noise";
import { makeStar } from "@remotion/shapes";
import { Sparkles } from "lucide-react";
import { AbsoluteFill, interpolate, useCurrentFrame } from "remotion";

export const CustomShot: React.FC = () => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 15], [0, 1], { extrapolateRight: "clamp" });
  const star = makeStar({ points: 5, innerRadius: 18, outerRadius: 40 });
  const drift = noise2D("drift", frame / 30, 0) * 8;
  return (
    <AbsoluteFill style={{ backgroundColor: "#101828", color: "#fff", opacity }}>
      <svg width={90} height={90} style={{ transform: \`translateX(\${drift}px)\` }}>
        <path d={star.path} fill="#38bdf8" />
      </svg>
      <Sparkles size={28} />
      Hello Custom
    </AbsoluteFill>
  );
};
`;
    const okResult = await writeCustomShot(ws, "custom-sandbox", "hero-custom", validTsx, {
      repoRoot: process.cwd(),
    });
    expect(okResult.ok, okResult.diagnostics.join("\n")).toBe(true);
    expect(okResult.sha256).toHaveLength(64);

    // Type error in update must fail and roll back to previous valid TSX!
    const brokenTsx = `import React from "react";
export const CustomShot: React.FC = () => {
  const n: number = "not-a-number";
  return <div>{n}</div>;
};
`;
    const failResult = await writeCustomShot(ws, "custom-sandbox", "hero-custom", brokenTsx, {
      repoRoot: process.cwd(),
    });
    expect(failResult.ok).toBe(false);
    const savedOnDisk = fs.readFileSync(
      path.join(ws.getProjectPaths("custom-sandbox").shotsDir, "hero-custom.tsx"),
      "utf8",
    );
    expect(savedOnDisk).toBe(validTsx);
  });

  it("parses RFC-4180 CSV with quoted commas and escaped quotes", () => {
    const csv = `headline,metricValue,metricLabel,sellingPoints,ctaText\r\n"Fast, Crisp Renders",10x,"Speedup","Zero glitches;Brand safe;Batch ready","Try ""Now"""\r\n`;
    const rows = parseCsvRows(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.headline).toBe("Fast, Crisp Renders");
    expect(rows[0]?.ctaText).toBe('Try "Now"');
  });
});
