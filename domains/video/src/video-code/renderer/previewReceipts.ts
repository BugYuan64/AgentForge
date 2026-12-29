import fs from "node:fs";
import path from "node:path";
import { computeShotTimeline, type Storyboard } from "../../shared/contracts/index.js";
import { sha256File, shortId } from "../../shared/hash.js";
import { resolveContainedPath } from "../../shared/paths.js";
import type { PreviewSheetOptions, PreviewSheetTarget, VerifiedPreviewReceipt } from "./types.js";

const VERIFIED_PREVIEW_RECEIPT_REL = "renders/stills/latest-verified-preview.json";

export function planPreviewSheetTargets(
  storyboard: Storyboard,
  options?: Pick<PreviewSheetOptions, "sampleMode" | "maxShots">,
): PreviewSheetTarget[] {
  const maxShots = options?.maxShots ?? 24;
  if (!Number.isSafeInteger(maxShots) || maxShots < 1) {
    throw new RangeError("Preview sheet maxShots must be a positive integer");
  }
  const timeline = computeShotTimeline(storyboard).slice(0, maxShots);
  const endpoints = (entry: (typeof timeline)[number], index: number) => {
    const { shot, startFrame, overlapWithPrev } = entry;
    const lastFrame = shot.durationInFrames - 1;
    const mid = Math.floor(shot.durationInFrames / 2);
    const nextOverlap = timeline[index + 1]?.overlapWithPrev ?? 0;
    // Sample outside cross-shot transitions and let standalone fades settle.
    const edge =
      shot.transition === "cut" ? 0 : Math.ceil(Math.min(storyboard.fps * 0.23, lastFrame / 4));
    const open = Math.min(mid, overlapWithPrev || edge);
    const end = Math.max(mid, lastFrame - (nextOverlap || edge));
    const target = (localFrame: number, tag: PreviewSheetTarget["tag"]): PreviewSheetTarget => ({
      shotId: shot.id,
      title: shot.title,
      localFrame,
      globalFrame: startFrame + localFrame,
      tag,
    });
    return { open: target(open, "open"), mid: target(mid, "mid"), end: target(end, "end") };
  };

  if (options?.sampleMode === "seam") {
    if (timeline.length === 0) return [];
    if (timeline.length === 1) {
      const single = endpoints(timeline[0]!, 0);
      return [single.open, single.end];
    }
    const pairs: PreviewSheetTarget[] = [];
    for (let i = 1; i < timeline.length; i++) {
      const prev = endpoints(timeline[i - 1]!, i - 1);
      const entry = timeline[i]!;
      const curr = endpoints(entry, i);
      pairs.push(prev.end);
      if (entry.overlapWithPrev > 0) {
        const localFrame = Math.floor(entry.overlapWithPrev / 2);
        pairs.push({
          ...curr.open,
          localFrame,
          globalFrame: entry.startFrame + localFrame,
          tag: "mid",
        });
      }
      pairs.push(curr.open);
    }
    return pairs;
  }

  return timeline.flatMap((entry, i) => {
    const pts = endpoints(entry, i);
    return options?.sampleMode === "tri" ? [pts.open, pts.mid, pts.end] : [pts.mid];
  });
}

export function writeVerifiedPreviewReceipt(
  projectDir: string,
  receipt: VerifiedPreviewReceipt,
): string {
  const target = resolveContainedPath(projectDir, VERIFIED_PREVIEW_RECEIPT_REL);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tempPath = `${target}.${shortId("tmp")}`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, target);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  return target;
}

export function assertVerifiedPreviewReceipt(
  projectDir: string,
  expectedPreviewKey: string,
  options?: { requiredSampleMode?: "mid" | "tri" | "seam" },
): VerifiedPreviewReceipt {
  const target = resolveContainedPath(projectDir, VERIFIED_PREVIEW_RECEIPT_REL);
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      `Final render blocked: no verified preview receipt found at ${VERIFIED_PREVIEW_RECEIPT_REL}. Run render_media(action="preview_sheet", sampleMode="seam") first or pass requireVerifiedPreview=false.`,
    );
  }
  const receipt = JSON.parse(fs.readFileSync(target, "utf8")) as VerifiedPreviewReceipt;
  if (receipt.previewContentKey !== expectedPreviewKey) {
    throw new Error(
      `Final render blocked: verified preview receipt (${receipt.previewContentKey.slice(0, 12)}) does not match current project state (${expectedPreviewKey.slice(0, 12)}). Re-run render_media(action="preview_sheet", sampleMode="seam") after edits.`,
    );
  }
  if (options?.requiredSampleMode && receipt.sampleMode !== options.requiredSampleMode) {
    throw new Error(
      `Final render blocked: verified preview receipt has sampleMode '${receipt.sampleMode}', expected '${options.requiredSampleMode}'. Re-run render_media(action="preview_sheet", sampleMode="${options.requiredSampleMode}").`,
    );
  }
  if (typeof receipt.sheetRelativePath !== "string") {
    throw new Error(
      "Final render blocked: verified preview receipt has no valid sheetRelativePath.",
    );
  }
  let sheetAbs: string;
  try {
    sheetAbs = resolveContainedPath(projectDir, receipt.sheetRelativePath);
  } catch (error) {
    throw new Error(
      `Final render blocked: invalid verified preview sheet path: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!fs.lstatSync(sheetAbs, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      `Final render blocked: verified preview sheet is missing or is not a regular file at '${receipt.sheetRelativePath}'.`,
    );
  }
  if (receipt.sheetSha256 !== undefined && sha256File(sheetAbs).sha256 !== receipt.sheetSha256) {
    throw new Error(
      `Final render blocked: verified preview sheet SHA-256 mismatch at '${receipt.sheetRelativePath}'.`,
    );
  }
  return receipt;
}
