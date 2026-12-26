import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { SfxCueSchema } from "../../domains/video/src/shared/contracts/project.js";
import { PresetCraftMetadataSchema } from "../../domains/video/src/shared/contracts/resourceCatalog.js";
import { parseSubtitleMarkup } from "../../domains/video/src/shared/contracts/subtitleMarkup.js";
import {
  typecheckFilesInProcess,
  validateCustomShotSource,
} from "../../domains/video/src/video-code/customShotSandbox.js";
import { ANIMATION_PRIMITIVES_CATALOG } from "../../domains/video/src/video-code/remotion/primitives/index.js";
import {
  FONT_MONO,
  FONT_SANS,
  FONT_SERIF,
  resolveSubtitleFontFamily,
  resolveTheme,
  THEMES,
} from "../../domains/video/src/video-code/remotion/themes.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const presetIds = ["orbit-explainer", "metric-compare", "timeline-chronicle", "rule-matrix"];
const primitiveNames = [
  "OrbitDiagram",
  "MetricCompareBar",
  "TimelineTrack",
  "RuleMatrixCard",
  "VolumetricLightBloom",
  "AtmosphericParticles",
  "ProceduralCamera2D",
  "ProceduralBorderFrame",
];

const customShotSource = `
import type { FC } from "react";
import type { CustomShotProps } from "videocreator/primitives";
import { ${primitiveNames.join(", ")} } from "videocreator/primitives";

export const CustomShot: FC<CustomShotProps> = ({ shot, theme, assetDataUris }) => (
  <>
    <OrbitDiagram theme={theme} bodies={[{ angleDeg: 25, label: "Moon" }]} durationInFrames={shot.durationInFrames} />
    <MetricCompareBar theme={theme} items={[{ label: "A", value: 4 }, { label: "B", value: 7 }]} />
    <TimelineTrack theme={theme} items={[{ year: "2026", label: "Launch" }]} />
    <RuleMatrixCard theme={theme} title={shot.title} columns={["Value"]} rows={[{ label: "Rule", cells: ["Yes"], status: "pass" }]} />
    <ProceduralCamera2D zoom={[1, 1.08]}><VolumetricLightBloom rays={3} /></ProceduralCamera2D>
    <AtmosphericParticles count={16} seed={42} />
    <ProceduralBorderFrame style="mosaic_gold" />
    {assetDataUris?.caption}
  </>
);
`;

describe("Phase 3 visual authoring", () => {
  it("merges defined theme overrides into a copy of the base tokens", () => {
    const base = { ...THEMES["cobalt-tech"] };
    const theme = resolveTheme("cobalt-tech", {
      accent: "#123456",
      bg: undefined,
      fontSans: "Inter",
    });
    expect(theme).toEqual({ ...base, accent: "#123456", fontSans: "Inter" });
    expect(THEMES["cobalt-tech"]).toEqual(base);
    expect(resolveTheme("cobalt-tech")).not.toBe(THEMES["cobalt-tech"]);
  });

  it("resolves subtitle font aliases and preserves custom stacks", () => {
    const base = resolveTheme("obsidian-editorial");
    expect(base.fontSans).toBe(FONT_SANS);
    expect(base.fontMono).toBe(FONT_MONO);
    const theme = resolveTheme("obsidian-editorial", { fontSans: "Inter", fontMono: "Menlo" });
    expect(resolveSubtitleFontFamily(undefined, theme)).toBe(theme.fontSans);
    expect(resolveSubtitleFontFamily("serif", theme)).toBe(FONT_SERIF);
    expect(resolveSubtitleFontFamily("mono", theme)).toBe(theme.fontMono);
    expect(resolveSubtitleFontFamily("sans", theme)).toBe(theme.fontSans);
    expect(resolveSubtitleFontFamily('"Instrument Serif", Georgia, serif', theme)).toBe(
      '"Instrument Serif", Georgia, serif',
    );
  });

  it("prioritizes gradient tones and still resolves custom and default solid tones", () => {
    expect(
      parseSubtitleMarkup(
        "[truth:\u771f\u7406] [custom:A] [gold:B]",
        { truth: "#123456", custom: "#ABCDEF" },
        { truth: ["#8AE8FF", "#2E7BB8"] },
      ),
    ).toEqual([
      {
        text: "\u771f\u7406",
        tone: "truth",
        color: "#8AE8FF",
        gradient: ["#8AE8FF", "#2E7BB8"],
        bold: true,
      },
      { text: " " },
      { text: "A", tone: "custom", color: "#ABCDEF", bold: true },
      { text: " " },
      { text: "B", tone: "gold", color: "#F5C451", bold: true },
    ]);
  });

  it("normalizes the SFX startFrame alias to frame", () => {
    expect(SfxCueSchema.parse({ assetId: "chime", startFrame: 18 })).toEqual({
      assetId: "chime",
      frame: 18,
    });
  });

  it("advertises all eight components in the primitives catalog", () => {
    const names = ANIMATION_PRIMITIVES_CATALOG.filter(({ kind }) => kind === "component").map(
      ({ name }) => name,
    );
    expect(names).toEqual(expect.arrayContaining(primitiveNames));
  });

  it("validates the public primitives import and each preset in the custom shot sandbox", () => {
    const presetDir = path.join(repoRoot, "domains/video/presets/shots");
    const files = presetIds.map((id) => path.join(presetDir, `${id}.tsx`));
    // Feed the fixture to the same compiler host without leaving a generated shot on disk.
    const fixture = path.join(presetDir, "phase3-primitives-fixture.tsx");
    expect(validateCustomShotSource(customShotSource)).toEqual([]);
    for (const filename of files) {
      expect(validateCustomShotSource(readFileSync(filename, "utf8")), filename).toEqual([]);
    }

    const readFile = ts.sys.readFile;
    const mock = vi
      .spyOn(ts.sys, "readFile")
      .mockImplementation((filename, encoding) =>
        path.resolve(filename) === fixture ? customShotSource : readFile(filename, encoding),
      );
    try {
      const diagnostics = typecheckFilesInProcess(presetDir, [...files, fixture], repoRoot);
      expect([...diagnostics]).toEqual([]);
    } finally {
      mock.mockRestore();
    }
  }, 30_000);

  it("registers each preset with valid craft metadata and a hash of the source bytes", () => {
    const catalog = JSON.parse(
      readFileSync(path.join(repoRoot, "domains/video/presets/shots/catalog.json"), "utf8"),
    ) as {
      assets: Array<Record<string, unknown> & { id: string; relativePath: string }>;
    };
    for (const id of presetIds) {
      const entries = catalog.assets.filter((entry) => entry.id === id);
      expect(entries).toHaveLength(1);
      const entry = entries[0]!;
      expect(entry).toMatchObject({
        relativePath: `presets/shots/${id}.tsx`,
        license: "MIT",
        creator: "VideoCreator",
        useCases: expect.arrayContaining([expect.any(String)]),
        defaultProps: expect.objectContaining({ title: expect.any(String) }),
      });
      expect(PresetCraftMetadataSchema.safeParse(entry).success, id).toBe(true);
      const hash = createHash("sha256")
        .update(readFileSync(path.join(repoRoot, "domains/video", entry.relativePath)))
        .digest("hex");
      expect(entry.sha256).toBe(hash);
    }
  });
});
