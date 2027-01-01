import fs from "node:fs";
import path from "node:path";

import { computeShotTimeline, StoryboardSchema, type TransitionType } from "../contracts/index.js";
import type { IVideoWorkspace } from "../interfaces.js";
import type { AutoSfxCuePlanItem, AutoSfxPlanResult } from "./types.js";

const FAST_WHOOSH = { presetId: "whoosh-fast", volume: 0.42, durationSec: 0.36 };
const DEEP_WHOOSH = { presetId: "whoosh-deep", volume: 0.45, durationSec: 0.65 };
const TRANSITION_SFX: Partial<Record<TransitionType, typeof FAST_WHOOSH>> = {
  whip_pan: FAST_WHOOSH,
  slide_left: FAST_WHOOSH,
  zoom: FAST_WHOOSH,
  curtain: DEEP_WHOOSH,
  iris: DEEP_WHOOSH,
  steam_cloud: { presetId: "swoosh-reverse", volume: 0.42, durationSec: 0.68 },
  portal_push: DEEP_WHOOSH,
  lens_dive: DEEP_WHOOSH,
  tiny_planet: DEEP_WHOOSH,
  radial_rush: FAST_WHOOSH,
  reverse_ink_mask: { presetId: "swoosh-reverse", volume: 0.42, durationSec: 0.68 },
  wipe_ink: { presetId: "paper-749880", volume: 0.5, durationSec: 0.68 },
  flash_cut: { presetId: "camera-shutter", volume: 0.42, durationSec: 0.14 },
};

export function planAutoSfxCues(
  workspace: IVideoWorkspace,
  projectId: string,
  options?: {
    repoRoot?: string;
    replaceExisting?: boolean;
    volumeScale?: number;
    includeTransitions?: boolean;
    includeDrops?: boolean;
    applyToStoryboard?: boolean;
  },
): AutoSfxPlanResult {
  let project = workspace.loadProject(projectId);
  const sb = StoryboardSchema.parse(project.storyboard);
  const fps = sb.fps;
  const volumeScale = options?.volumeScale ?? 1.0;
  const includeTransitions = options?.includeTransitions !== false;
  const includeDrops = options?.includeDrops !== false;
  const timeline = computeShotTimeline(sb);
  const lastShot = timeline.at(-1);
  const totalFrames = lastShot ? lastShot.startFrame + lastShot.shot.durationInFrames : 0;
  const maxFrame = Math.max(0, totalFrames - 1);
  const candidates: AutoSfxCuePlanItem[] = [];
  const lastCueFrame = new Map<string, number>();
  const addCue = (cue: Omit<AutoSfxCuePlanItem, "id" | "assetId">): void => {
    const frame = Math.min(maxFrame, Math.max(0, cue.frame));
    const previousFrame = lastCueFrame.get(cue.presetId);
    if (previousFrame !== undefined && frame - previousFrame < 8) return;
    lastCueFrame.set(cue.presetId, frame);
    candidates.push({
      ...cue,
      id: `auto-sfx-${cue.presetId}-${frame}`,
      assetId: `sfx-${cue.presetId}`,
      frame,
      volume: cue.volume * volumeScale,
    });
  };

  if (includeDrops) {
    const dropShots = new Map(
      timeline
        .filter(({ shot }) => shot.beatIntent === "drop")
        .map(({ shot, startFrame }) => [startFrame, shot.id] as const),
    );
    const dropFrames = [
      ...(sb.musicSections ?? [])
        .filter((section) => section.role === "drop")
        .map((section) => section.startFrame),
      ...dropShots.keys(),
    ].sort((a, b) => a - b);
    const minDropGap = Math.round(fps * 0.8);
    const riserLead = Math.round(fps * 1.25);
    const minRiserFrame = Math.round(fps * 0.6);
    let lastDropFrame = -Infinity;
    for (const dropFrame of dropFrames) {
      if (dropFrame - lastDropFrame <= minDropGap) continue;
      lastDropFrame = dropFrame;
      const shotId = dropShots.get(dropFrame);
      const shotContext = shotId === undefined ? {} : { shotId };
      if (dropFrame >= minRiserFrame) {
        addCue({
          presetId: "riser-tension",
          frame: Math.max(0, dropFrame - riserLead),
          volume: 0.45,
          durationSec: 1.25,
          reason: "drop_riser",
          ...shotContext,
        });
      }
      addCue({
        presetId: "bass-drop",
        frame: dropFrame,
        volume: 0.62,
        durationSec: 1.1,
        reason: "drop_impact",
        ...shotContext,
      });
    }
  }

  if (includeTransitions) {
    const transitionLead = Math.round(fps * 0.08);
    for (const { shot, startFrame } of timeline.slice(1)) {
      const preset = TRANSITION_SFX[shot.transition];
      if (!preset) continue;
      addCue({
        ...preset,
        frame: Math.max(0, startFrame - transitionLead),
        reason: "transition_whoosh",
        shotId: shot.id,
      });
    }
  }

  candidates.sort((a, b) => a.frame - b.frame);
  if (options?.applyToStoryboard !== true) {
    return { cues: candidates, importedAssetIds: [], appliedToStoryboard: false };
  }

  const presetDir = path.resolve(
    options.repoRoot ?? process.cwd(),
    "domains/video/presets/audio/sfx",
  );
  const availableAssetIds = new Set(project.assets.map(({ id }) => id));
  const importedAssetIds: string[] = [];
  const usedPresets = new Map(candidates.map(({ presetId, assetId }) => [presetId, assetId]));
  for (const [presetId, assetId] of usedPresets) {
    if (availableAssetIds.has(assetId)) continue;
    const wavPath = path.join(presetDir, `${presetId}.wav`);
    if (!fs.statSync(wavPath, { throwIfNoEntry: false })?.isFile()) continue;
    const registered = workspace.registerAssetFromFile(projectId, wavPath, {
      id: assetId,
      kind: "audio",
      filename: `${assetId}.wav`,
    });
    project = registered.project;
    availableAssetIds.add(assetId);
    importedAssetIds.push(assetId);
  }

  const cues = candidates.filter(({ assetId }) => availableAssetIds.has(assetId));
  const plannedIds = new Set(cues.map(({ id }) => id));
  const existing =
    options.replaceExisting === true
      ? []
      : (sb.sfxCues ?? []).filter(({ id }) => id === undefined || !plannedIds.has(id));
  const sfxCues = cues.map(({ id, assetId, frame, volume, durationSec }) => ({
    id,
    assetId,
    frame,
    volume,
    durationSec,
  }));
  const updated = workspace.updateStoryboard(
    projectId,
    { ...sb, sfxCues: [...existing, ...sfxCues] },
    project.revision,
  );
  return { cues, importedAssetIds, appliedToStoryboard: true, project: updated };
}
