import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeRecommendedMusicVolume } from "../domains/video/src/shared/audio.js";
import { StoryboardSchema } from "../domains/video/src/shared/contracts/index.js";
import { VideoWorkspace } from "../domains/video/src/shared/workspace.js";
import { cleanupProjectBuild } from "../domains/video/src/video-code/cleanup.js";
import { filterSpikesOutsideCutWindows } from "../domains/video/src/video-code/qc.js";
import { prepareVisionAttachment } from "../platform/roles/shared/imageAttachmentPrep.js";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Audio loudness calibration, intentional flash QC masking, cleanup hardlinks, and vision attachment prep", () => {
  it("calibrates music_video backgroundAudioVolume from measured LUFS cleanly", () => {
    expect(computeRecommendedMusicVolume(-7.5)).toBe(0.48);
    expect(computeRecommendedMusicVolume(-14.0)).toBe(1);
    expect(computeRecommendedMusicVolume(-20.0)).toBe(1);
    expect(computeRecommendedMusicVolume(-3.0)).toBe(0.35);
    expect(computeRecommendedMusicVolume(undefined)).toBe(0.65);
  });

  it("masks intentional SpotlightFreeze / flashFrames spikes while preserving genuine mid-shot jitter", () => {
    const storyboard = StoryboardSchema.parse({
      title: "Flash Mask Test",
      category: "music_video",
      fps: 30,
      width: 1920,
      height: 1080,
      beatFrames: [0, 30, 60, 90, 120, 150, 180],
      shots: [
        {
          id: "s01",
          kind: "custom",
          title: "Intro",
          durationInFrames: 90,
          customFile: "shots/s01.tsx",
          beatIntent: "build",
          props: {},
        },
        {
          id: "s02",
          kind: "custom",
          title: "Freeze Shot",
          durationInFrames: 90,
          customFile: "shots/s02.tsx",
          beatIntent: "freeze",
          impactProfile: { flashFrames: [28] },
          props: { freezeAtFrame: 28 },
        },
      ],
    });

    // s02 starts at frame 90 (3.0s). Freeze flash at local frame 28 -> global frames 118..121 (3.933..4.033s).
    // Genuine mid-shot jitter in s01 at 1.500s (frame 45) must remain unexpected.
    const result = filterSpikesOutsideCutWindows(
      [1.5, 3.0, 3.933, 3.967, 4.0, 4.033],
      storyboard,
      30,
    );
    expect(result.masked).toContain(3.0);
    expect(result.maskedIntentionalFlashes).toEqual([3.933, 3.967, 4.0, 4.033]);
    expect(result.unexpected).toEqual([1.5]);
  });

  it("masks beat-aligned freeze-flash spikes on beatIntent='freeze' shots even without explicit props.freezeAtFrame", () => {
    const storyboard = StoryboardSchema.parse({
      title: "Freeze Auto Mask Test",
      category: "music_video",
      fps: 30,
      width: 1920,
      height: 1080,
      beatFrames: [0, 30, 60, 90, 116, 150],
      shots: [
        {
          id: "s01",
          kind: "custom",
          title: "Intro",
          durationInFrames: 90,
          customFile: "shots/s01.tsx",
          props: {},
        },
        {
          id: "s02",
          kind: "custom",
          title: "Freeze Only BeatIntent",
          durationInFrames: 90,
          customFile: "shots/s02.tsx",
          beatIntent: "freeze",
          props: {},
        },
      ],
    });
    // beatFrame 116 -> 118..121 (3.933..4.033s) within [116-1.5, 116+5.5]/30
    const result = filterSpikesOutsideCutWindows([3.933, 3.967, 4.0], storyboard, 30);
    expect(result.unexpected).toEqual([]);
    expect(result.maskedIntentionalFlashes.length).toBe(3);
  });

  it("reports alreadyHardlinkedDiffusionClips transparently during deduplicatedDiffusionClips cleanup", () => {
    const root = makeTmp("af-cleanup-hl-");
    const ws = new VideoWorkspace(path.join(root, "data"));
    const projDir = path.join(root, "proj");
    ws.createProject({ id: "hl-proj", projectDir: projDir, name: "HL Test" });

    const diffDir = path.join(projDir, "diffusion");
    fs.mkdirSync(diffDir, { recursive: true });
    const diffClip = path.join(diffDir, "diff_abc123.mp4");
    fs.writeFileSync(diffClip, Buffer.from(`00000018ftypmp4200000000mp42isom${"x".repeat(2048)}`));

    // Register via hardlink (same inode)
    ws.registerAssetFromFile("hl-proj", diffClip, {
      id: "diff_s01",
      kind: "video",
      filename: "diff_s01.mp4",
      linkMode: "hardlink",
    });

    const report = cleanupProjectBuild({ workspace: ws, repoRoot: root }, "hl-proj", {
      deduplicatedDiffusionClips: true,
      tempFiles: false,
      shotPreviews: false,
      shotStills: false,
    });
    expect(report.ok).toBe(true);
    // On NTFS/POSIX where hardlinks succeed, report explicitly notes zero-byte hardlink deduplication.
    const diffStat = fs.statSync(diffClip);
    const assetStat = fs.statSync(path.join(projDir, "assets", "diff_s01.mp4"));
    if (diffStat.ino !== 0 && diffStat.ino === assetStat.ino && diffStat.dev === assetStat.dev) {
      expect(report.alreadyHardlinkedDiffusionClips).toBe(1);
      expect(report.notes?.some((n) => /hardlink/i.test(n))).toBe(true);
    } else {
      expect(report.removedFiles).toBeGreaterThanOrEqual(1);
    }
  });

  it("prepareVisionAttachment copies small files intact without mutating originals", () => {
    const dir = makeTmp("af-vatt-");
    const src = path.join(dir, "tiny.jpg");
    const staging = path.join(dir, "staged");
    const payload = Buffer.from("fake-small-jpeg-bytes");
    fs.writeFileSync(src, payload);
    const res = prepareVisionAttachment(src, { stagingDir: staging, maxEdge: 1280, quality: 85 });
    expect(res.compressed).toBe(false);
    expect(fs.readFileSync(res.preparedPath)).toEqual(payload);
    expect(fs.readFileSync(src)).toEqual(payload);
  });
});
