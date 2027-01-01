import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReferenceBreakdownSchema,
  StoryboardSchema,
  TripleReviewSheetsSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../domains/video/src/shared/directorAdvisories.js";
import { buildReplicationDraft } from "../../domains/video/src/shared/replicationDraft.js";
import { compareVideoSequences } from "../../domains/video/src/shared/sequenceCompare.js";
import { buildStoryboardSchemaHints } from "../../domains/video/src/shared/storyboardSchemaHints.js";
import { analyzeReferenceVideo } from "../../domains/video/src/shared/videoBreakdown.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { extractTripleReviewSheets } from "../../domains/video/src/video-code/qc/qcKeyframesAndDrift.js";
import {
  evaluateCodeAnimationVitality,
  evaluateProceduralCraftDensity,
} from "../../domains/video/src/video-code/qc/qcPacingAndCraft.js";
import {
  ANIMATION_PRIMITIVES_CATALOG,
  computeRevealIgnitionPulse,
  computeRevealLayerOpacity,
  computeSdfSweepClipPath,
  easeOutExpo,
  isNonTrivialRevealLayer,
  LayeredRevealStage,
} from "../../domains/video/src/video-code/remotion/primitives/index.js";
import {
  analyzeIntraShotSequence,
  buildMediumRgbFrameFromRaw,
  compareRevealFidelity,
  decodeMediumRgbFrameSeries,
  MEDIUM_FRAME_HEIGHT,
  MEDIUM_FRAME_WIDTH,
} from "../../platform/media-utils/imageMetrics.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "af-reveal-"): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRawFrame(
  width: number,
  height: number,
  pixelFn: (x: number, y: number) => [number, number, number],
) {
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x / width, y / height);
      const idx = (y * width + x) * 3;
      rgb[idx] = Math.max(0, Math.min(255, Math.round(r)));
      rgb[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      rgb[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }
  return buildMediumRgbFrameFromRaw(rgb, width, height);
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function makeSyntheticProgressiveClip(outPath: string, sharp: boolean): boolean {
  // 2s @ 24fps clip: monochrome dark frame revealing left half then right half in vivid gold/cobalt.
  const vf = sharp
    ? "geq=r='if(lt(T,0.5),42,if(lt(T,1.15),if(lt(X,W/2),245,42),if(lt(X,W/2),245,60)))':g='if(lt(T,0.5),42,if(lt(T,1.15),if(lt(X,W/2),185,42),if(lt(X,W/2),185,125)))':b='if(lt(T,0.5),42,if(lt(T,1.15),if(lt(X,W/2),60,42),if(lt(X,W/2),60,235)))'"
    : "geq=r='42+200*clip((T-0.25)/1.4-hypot(X/W-0.5,Y/H-0.5)*1.4,0,1)':g='42+140*clip((T-0.25)/1.4-hypot(X/W-0.5,Y/H-0.5)*1.4,0,1)':b='42+90*clip((T-0.25)/1.4-hypot(X/W-0.5,Y/H-0.5)*1.4,0,1)'";
  const res = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=256x144:r=24:d=2",
      "-vf",
      vf,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      outPath,
    ],
    { windowsHide: true },
  );
  return res.status === 0 && fs.existsSync(outPath);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Layered Reveal Choreography & Intra-Shot QC Pipeline", () => {
  it("keeps Zod contracts backward compatible and builds storyboard schema hints cleanly", () => {
    const legacyStoryboard = StoryboardSchema.parse({
      title: "Legacy",
      category: "product_promo",
      shots: [
        {
          id: "s1",
          title: "Shot 1",
          kind: "template",
          componentId: "title_card",
          durationInFrames: 60,
          props: { headline: "Hello" },
        },
      ],
    });
    expect(legacyStoryboard.shots[0]?.revealChoreography).toBeUndefined();

    const parsedReveal = StoryboardSchema.parse({
      title: "Reveal",
      category: "product_promo",
      productionTrack: "code_motion",
      shots: [
        {
          id: "s1",
          title: "Museum",
          kind: "custom",
          customFile: "shots/s1.tsx",
          durationInFrames: 105,
          visualDriver: "code_motion",
          revealChoreography: {
            baseGrade: "monochrome",
            structureGrammar: "split_half",
            layers: [
              {
                id: "dove1",
                maskSource: "polygon",
                order: 0,
                tOnSec: 0.1,
                polygon: [
                  [0.14, 0.64],
                  [0.29, 0.64],
                  [0.29, 0.85],
                  [0.14, 0.85],
                ],
              },
              {
                id: "shell_left",
                maskSource: "polygon",
                order: 1,
                tOnSec: 0.76,
                polygon: [
                  [0.2, 0.18],
                  [0.5, 0.18],
                  [0.5, 0.52],
                  [0.2, 0.52],
                ],
              },
              {
                id: "shell_right",
                maskSource: "polygon",
                order: 2,
                tOnSec: 0.96,
                polygon: [
                  [0.5, 0.18],
                  [0.8, 0.18],
                  [0.8, 0.52],
                  [0.5, 0.52],
                ],
              },
            ],
          },
        },
      ],
    });
    expect(parsedReveal.shots[0]?.revealChoreography?.layers).toHaveLength(3);
    expect(TripleReviewSheetsSchema.parse({ openingStripRelativePath: "a.png" })).toEqual({
      openingStripRelativePath: "a.png",
    });
    expect(
      TripleReviewSheetsSchema.parse({
        intraShotProgressionStrips: [{ shotId: "s1", relativePath: "intra-shot-s1.png" }],
      }).intraShotProgressionStrips,
    ).toHaveLength(1);
    expect(() => buildStoryboardSchemaHints()).not.toThrow();
  });

  it("distinguishes crisp discrete layered reveals from blurry radial feather washes", () => {
    const w = 128;
    const h = 72;
    const base = [45, 45, 45] as [number, number, number];
    const gold = [245, 190, 60] as [number, number, number];
    const cobalt = [65, 130, 235] as [number, number, number];
    const sharpFrames = [
      { tOffsetSec: 0, frame: makeRawFrame(w, h, () => base) },
      { tOffsetSec: 0.3, frame: makeRawFrame(w, h, (x) => (x < 0.5 ? gold : base)) },
      { tOffsetSec: 0.6, frame: makeRawFrame(w, h, (x) => (x < 0.5 ? gold : cobalt)) },
      { tOffsetSec: 0.9, frame: makeRawFrame(w, h, (x) => (x < 0.5 ? gold : cobalt)) },
    ];
    const blurryFrames = [0, 0.3, 0.6, 0.9].map((tOffsetSec, idx) => {
      const r = idx * 0.25;
      return {
        tOffsetSec,
        frame: makeRawFrame(w, h, (x, y) => {
          const d = Math.hypot(x - 0.5, y - 0.5);
          const m = idx === 0 ? 0 : 1 - smoothstep(r - 0.28, r + 0.28, d);
          return [
            base[0] + (gold[0] - base[0]) * m,
            base[1] + (gold[1] - base[1]) * m,
            base[2] + (gold[2] - base[2]) * m,
          ];
        }),
      };
    });

    const sharp = analyzeIntraShotSequence(sharpFrames, 30);
    const blurry = analyzeIntraShotSequence(blurryFrames, 30);
    expect(sharp.isProgressiveReveal).toBe(true);
    expect(sharp.detectedStructureGrammar).toBe("split_half");
    expect(sharp.meanEdgeSharpness).toBeGreaterThan(blurry.meanEdgeSharpness + 0.2);
    expect(sharp.discreteStepCount).toBeGreaterThanOrEqual(2);

    const selfCmp = compareRevealFidelity(sharp, sharp);
    const blurCmp = compareRevealFidelity(sharp, blurry);
    expect(selfCmp.score).toBeCloseTo(100, 1);
    expect(blurCmp.score).toBeLessThan(selfCmp.score - 20);
    expect(blurCmp.warning).toMatch(/softer/i);
  });

  it("extracts intraShotStripPath and propagates metadata via replicationDraft and directorAdvisories", async () => {
    const dataRoot = makeTempDir("af-rev-data-");
    const projectDir = makeTempDir("af-rev-proj-");
    const sharpMp4 = path.join(dataRoot, "sharp-split.mp4");
    const blurryMp4 = path.join(dataRoot, "blurry-wash.mp4");
    if (!makeSyntheticProgressiveClip(sharpMp4, true)) return;
    expect(makeSyntheticProgressiveClip(blurryMp4, false)).toBe(true);

    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({
      id: "rev-proj",
      name: "Reveal Test",
      templateId: "tpl-motion-poster",
      projectDir,
    });
    const analysis = await analyzeReferenceVideo(ws, project.id, {
      sourcePath: sharpMp4,
      // Keep the 2s progressive split-half shot intact as one segment rather than splitting mid-reveal.
      sceneThreshold: 40,
      minSegmentSec: 2.5,
    });
    expect(
      ReferenceBreakdownSchema.parse(analysis.breakdown).segments[0]?.detectedStructureGrammar,
    ).toBe("split_half");
    const seg = analysis.breakdown.segments[0]!;
    expect(seg.intraShotStripPath && fs.existsSync(seg.intraShotStripPath)).toBe(true);

    const cmpBlur = await compareVideoSequences({
      breakdown: analysis.breakdown,
      referenceVideoPath: sharpMp4,
      candidateVideoPath: blurryMp4,
      outputDir: path.join(projectDir, "cmp"),
      compareVisuals: true,
    });
    expect(cmpBlur.revealFidelity?.edgeSharpnessRef).toBeGreaterThan(
      (cmpBlur.revealFidelity?.edgeSharpnessCandidate ?? 1) + 0.3,
    );
    expect(cmpBlur.revealFidelity?.score).toBeLessThan(70);
    expect(cmpBlur.revealFidelity?.warning).toMatch(/softer/i);

    const draft = await buildReplicationDraft(ws, project.id, analysis.breakdown, {
      mode: "code",
    });
    expect(draft.codeGuidePath).toBeTruthy();
    const guide = fs.readFileSync(draft.codeGuidePath!, "utf8");
    expect(guide).toContain("## Intra-Shot Reveal Plan");
    expect(guide).toContain("split_half");

    const draftSb = StoryboardSchema.parse(draft.storyboardDraft);
    const warnings = analyzeStoryboardDirection(draftSb, {
      referenceBreakdown: analysis.breakdown,
    });
    expect(warnings.some((a) => a.code === "missing_intra_shot_reveal_plan")).toBe(true);

    const sheets = extractTripleReviewSheets(
      sharpMp4,
      path.join(projectDir, "qc"),
      StoryboardSchema.parse({
        title: "Reveal Strip Check",
        category: "product_promo",
        fps: 24,
        shots: [
          {
            id: "s1",
            title: "Split Half",
            kind: "custom",
            customFile: "shots/s1.tsx",
            durationInFrames: 48,
            internalPhases: [
              { label: "p1", startFraction: 0, endFraction: 0.5, visualAction: "left half on" },
              { label: "p2", startFraction: 0.5, endFraction: 1, visualAction: "right half on" },
            ],
          },
        ],
      }),
      2.0,
      projectDir,
    );
    expect(sheets.intraShotProgressionStrips).toHaveLength(1);
    expect(
      fs.existsSync(path.join(projectDir, sheets.intraShotProgressionStrips![0]!.relativePath)),
    ).toBe(true);

    // Simple shot without internalPhases/revealChoreography keeps legacy 3-strip shape.
    const legacySheets = extractTripleReviewSheets(
      sharpMp4,
      path.join(projectDir, "qc-legacy"),
      StoryboardSchema.parse({
        title: "Legacy Check",
        category: "product_promo",
        fps: 24,
        shots: [
          {
            id: "s1",
            title: "Simple",
            kind: "template",
            componentId: "title_card",
            durationInFrames: 48,
            props: { headline: "Hi" },
          },
        ],
      }),
      2.0,
      projectDir,
    );
    expect(legacySheets.intraShotProgressionStrips).toBeUndefined();
  });

  it("exports LayeredRevealStage helpers and enforces anti-cheat editorial reveal QC gate", () => {
    expect(typeof LayeredRevealStage).toBe("function");
    expect(ANIMATION_PRIMITIVES_CATALOG.some((item) => item.name === "LayeredRevealStage")).toBe(
      true,
    );
    expect(easeOutExpo(0)).toBe(0);
    expect(easeOutExpo(1)).toBe(1);
    expect(easeOutExpo(0.25)).toBeGreaterThan(0.8);
    expect(computeRevealLayerOpacity(0.05, 0.2, 6, 60)).toBe(0);
    expect(computeRevealLayerOpacity(0.4, 0.2, 6, 60)).toBe(1);
    expect(computeRevealIgnitionPulse(0.23, 0.2, 0.2)).toBeGreaterThan(0.1);
    expect(computeRevealIgnitionPulse(0.6, 0.2, 0.2)).toBe(0);
    expect(computeSdfSweepClipPath(0.5, "left_to_right")).toContain("inset(");
    expect(computeSdfSweepClipPath(0.5, "center_out")).toContain("circle(");
    expect(
      isNonTrivialRevealLayer({
        id: "full",
        maskSource: "polygon",
        order: 0,
        tOnSec: 0,
        attackFrames: 6,
        edgeFeatherPx: 1,
        ignitionPulse: 0.1,
        polygon: [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
        ],
      }),
    ).toBe(false);

    const projectDir = makeTempDir("af-rev-qc-");
    fs.mkdirSync(path.join(projectDir, "shots"), { recursive: true });
    const validSrc = `
      import { LayeredRevealStage } from "videocreator/primitives";
      export const Shot1 = ({ shot, assetDataUris }: any) => (
        <LayeredRevealStage src={assetDataUris.plate} choreography={shot.revealChoreography} />
      );
    `;
    const remoteSrc = `
      import { LayeredRevealStage } from "videocreator/primitives";
      export const Shot1 = ({ shot }: any) => (
        <LayeredRevealStage src="https://example.com/photo.jpg" choreography={shot.revealChoreography} />
      );
    `;
    const bareImgSrc = `
      import { Img } from "remotion";
      export const Shot1 = () => <Img src="local.png" />;
    `;
    const validLayers = [
      {
        id: "l1",
        maskSource: "polygon" as const,
        order: 0,
        tOnSec: 0.1,
        polygon: [
          [0.1, 0.6],
          [0.3, 0.6],
          [0.3, 0.85],
          [0.1, 0.85],
        ] as [number, number][],
      },
      {
        id: "l2",
        maskSource: "polygon" as const,
        order: 1,
        tOnSec: 0.6,
        polygon: [
          [0.2, 0.2],
          [0.5, 0.2],
          [0.5, 0.5],
          [0.2, 0.5],
        ] as [number, number][],
      },
      {
        id: "l3",
        maskSource: "polygon" as const,
        order: 2,
        tOnSec: 0.9,
        polygon: [
          [0.5, 0.2],
          [0.8, 0.2],
          [0.8, 0.5],
          [0.5, 0.5],
        ] as [number, number][],
      },
    ];
    const mkSb = (layers: typeof validLayers) =>
      StoryboardSchema.parse({
        title: "QC Reveal",
        category: "product_promo",
        productionTrack: "code_motion",
        shots: [
          {
            id: "s1",
            title: "Shot 1",
            kind: "custom",
            customFile: "shots/s1.tsx",
            durationInFrames: 90,
            visualDriver: "code_motion",
            revealChoreography: {
              baseGrade: "monochrome",
              layers,
            },
          },
        ],
      });

    // Valid editorial reveal passes vitality + craft density
    fs.writeFileSync(path.join(projectDir, "shots", "s1.tsx"), validSrc, "utf8");
    const okVitality = evaluateCodeAnimationVitality(projectDir, mkSb(validLayers));
    expect(okVitality?.passed).toBe(true);
    expect(okVitality?.editorialRevealShots).toBe(1);
    expect(evaluateProceduralCraftDensity(projectDir, mkSb(validLayers))?.passed).toBe(true);

    // Dummy simultaneous layers blocked
    const simultaneous = validLayers.map((l) => ({ ...l, tOnSec: 0 }));
    expect(evaluateCodeAnimationVitality(projectDir, mkSb(simultaneous))?.passed).toBe(false);

    // Dummy full-frame polygons blocked
    const fullBox: [number, number][] = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ];
    const fullBoxes = validLayers.map((l) => ({ ...l, polygon: fullBox }));
    expect(evaluateCodeAnimationVitality(projectDir, mkSb(fullBoxes))?.passed).toBe(false);

    // 3 copies of the same mask blocked
    const duplicated = validLayers.map((l) => ({ ...l, polygon: validLayers[0]!.polygon }));
    expect(evaluateCodeAnimationVitality(projectDir, mkSb(duplicated))?.passed).toBe(false);

    // Remote src blocked
    fs.writeFileSync(path.join(projectDir, "shots", "s1.tsx"), remoteSrc, "utf8");
    expect(evaluateCodeAnimationVitality(projectDir, mkSb(validLayers))?.passed).toBe(false);

    // Ordinary bare <Img> still blocked
    fs.writeFileSync(path.join(projectDir, "shots", "s1.tsx"), bareImgSrc, "utf8");
    expect(evaluateCodeAnimationVitality(projectDir, mkSb(validLayers))?.passed).toBe(false);
  });

  it("verifies real Ordos v4 (crisp discrete layers) beats v3 (wide feather washes) when fixtures exist", () => {
    const v3 =
      "c:\\Users\\BaiUo\\Desktop\\Video\\内蒙古鄂尔多斯_黑白点亮转场_15s_无配乐_全AI版.mp4";
    const v4 =
      "c:\\Users\\BaiUo\\Desktop\\Video\\内蒙古鄂尔多斯_黑白点亮转场_15s_无配乐_v4_逐层精修版.mp4";
    if (!fs.existsSync(v3) || !fs.existsSync(v4)) return;

    const sampleShot = (file: string, startSec: number, endSec: number) => {
      const frames = decodeMediumRgbFrameSeries(
        file,
        startSec + 0.03,
        endSec - 0.03,
        12,
        MEDIUM_FRAME_WIDTH,
        MEDIUM_FRAME_HEIGHT,
      );
      return analyzeIntraShotSequence(frames, 60);
    };

    const windows: Array<[string, number, number]> = [
      ["shot01_bridge", 0.0, 2.0],
      ["shot02_junwangfu", 2.0, 3.7],
      ["shot03_kubuqi", 3.7, 5.3],
      ["shot04_mausoleum", 5.3, 7.05],
      ["shot05_axis", 7.05, 8.75],
      ["shot06_museum", 8.75, 10.5],
      ["shot07_lotus", 10.5, 12.1],
      ["shot08_library", 12.1, 13.85],
    ];
    let v4SharpWins = 0;
    let v4StepSum = 0;
    let v3StepSum = 0;
    for (const [name, a, b] of windows) {
      const m3 = sampleShot(v3, a, b);
      const m4 = sampleShot(v4, a, b);
      console.log(
        `[REGRESSION ${name}] v3(sharp=${m3.meanEdgeSharpness.toFixed(3)}, steps=${m3.discreteStepCount}, grammar=${m3.detectedStructureGrammar}) vs v4(sharp=${m4.meanEdgeSharpness.toFixed(3)}, steps=${m4.discreteStepCount}, grammar=${m4.detectedStructureGrammar})`,
      );
      if (m4.meanEdgeSharpness > m3.meanEdgeSharpness) v4SharpWins++;
      v4StepSum += m4.discreteStepCount;
      v3StepSum += m3.discreteStepCount;
    }
    expect(v4SharpWins).toBeGreaterThanOrEqual(6);
    expect(v4StepSum).toBeGreaterThan(v3StepSum);
  });
});
