import { linearTiming, TransitionSeries } from "@remotion/transitions";
import React from "react";
import { AbsoluteFill, Sequence, useDelayRender } from "remotion";
import {
  computeShotTimeline,
  type Storyboard,
  totalStoryboardFrames,
} from "../../../shared/contracts/index.js";
import { BeatGridProvider, type CustomShotProps, UnifiedLookLayer } from "../primitives/index.js";
import { resolveTheme } from "../themes.js";
import { AutoKineticLyricsLayer } from "./storyboardCaptions.js";
import { resolveAsset, ShotContent, ShotFrame } from "./storyboardShotRenderer.js";
import { getTransitionPresentation } from "./storyboardTransitions.js";

export { normalizeCaptionsForPaging } from "./storyboardCaptions.js";
export type { CustomShotProps };

export interface StoryboardCompositionProps {
  storyboard: Storyboard;
  assetDataUris?: Record<string, string>;
  activeShotId?: string;
  customShotRenderers?: Record<string, React.ComponentType<CustomShotProps>>;
}

// Remotion captures the first frame immediately. Hold it until the project font is usable.
function useProjectFont(
  id: string | undefined,
  assets: StoryboardCompositionProps["assetDataUris"],
) {
  const family = `VCFont${React.useId().replace(/[^a-z0-9]/gi, "")}`;
  const url = resolveAsset(assets, id);
  const { delayRender, continueRender, cancelRender } = useDelayRender();
  React.useLayoutEffect(() => {
    if (!id) return;
    if (!url) return cancelRender(new Error(`Missing project font '${id}'`));
    const handle = delayRender(`Loading project font ${id}`);
    const font = new FontFace(family, `url(${JSON.stringify(url)})`);
    let pending = true;
    font
      .load()
      .then((loaded) => {
        if (!pending) return;
        document.fonts.add(loaded);
        pending = false;
        continueRender(handle);
      })
      .catch((error) => {
        if (pending) cancelRender(error);
      });
    return () => {
      if (pending) continueRender(handle);
      pending = false;
      document.fonts.delete(font);
    };
  }, [id, url, family, delayRender, continueRender, cancelRender]);
  return id ? `"${family}", ` : "";
}

export const StoryboardComposition: React.FC<StoryboardCompositionProps> = ({
  storyboard,
  assetDataUris,
  activeShotId,
  customShotRenderers,
}) => {
  const display = useProjectFont(storyboard.fontAssetId, assetDataUris);
  const sans = useProjectFont(storyboard.sansFontAssetId, assetDataUris);
  const mono = useProjectFont(storyboard.monoFontAssetId, assetDataUris);
  const base = resolveTheme(storyboard.theme, storyboard.themeOverrides);
  const theme = {
    ...base,
    fontSans: (sans || display) + base.fontSans,
    fontDisplay: display + base.fontDisplay,
    fontMono: mono + base.fontMono,
  };
  const activeShot =
    activeShotId === undefined
      ? undefined
      : (storyboard.shots.find((shot) => shot.id === activeShotId) ?? storyboard.shots[0]);
  const lookLayer = storyboard.lookPreset && storyboard.lookPreset !== "none" && (
    <UnifiedLookLayer preset={storyboard.lookPreset} intensity={storyboard.lookIntensity} />
  );
  const defaultShowProgressBar =
    storyboard.lyricStylePreset !== "cinema_letterbox" &&
    storyboard.productionTrack !== "diffusion_cinema" &&
    storyboard.category !== "cinematic_short";
  const effectiveShowProgressBar = storyboard.showProgressBar ?? defaultShowProgressBar;
  const timeline = computeShotTimeline(storyboard);
  const globalLyricsUri = storyboard.lyricsAssetId
    ? resolveAsset(assetDataUris, storyboard.lyricsAssetId)
    : undefined;
  const showGlobalLyrics = Boolean(
    globalLyricsUri && (storyboard.lyricStylePreset || storyboard.subtitleStyle?.mode !== "hidden"),
  );
  const hiddenLyricRanges = timeline
    .filter(({ shot }) => shot.subtitlePolicy === "hidden")
    .map(({ shot, startFrame }) => ({
      startFrame,
      endFrame: startFrame + shot.durationInFrames,
    }));

  if (activeShot) {
    const activeEntry = timeline.find((entry) => entry.shot.id === activeShot.id);
    return (
      <AbsoluteFill style={{ background: theme.bg }}>
        <Sequence
          key={activeShot.id}
          name={activeShot.title}
          from={0}
          durationInFrames={activeShot.durationInFrames}
        >
          <BeatGridProvider
            value={{
              bpm: storyboard.beatBpm,
              phaseSec: storyboard.beatPhaseSec,
              beatFrames: storyboard.beatFrames,
              sections: storyboard.musicSections,
              energyEnvelope: storyboard.audioEnergyEnvelope,
              shotOffsetFrame: 0,
            }}
          >
            <ShotFrame
              shot={activeShot}
              theme={theme}
              from={0}
              total={activeShot.durationInFrames}
              showProgressBar={effectiveShowProgressBar}
              subtitleStyle={storyboard.subtitleStyle}
              resolvedCaptionsUri={resolveAsset(assetDataUris, activeShot.captionAssetId)}
              suppressSubtitleCues={showGlobalLyrics}
            >
              <ShotContent
                shot={activeShot}
                theme={theme}
                assetDataUris={assetDataUris}
                customShotRenderers={customShotRenderers}
              />
            </ShotFrame>
          </BeatGridProvider>
        </Sequence>
        {showGlobalLyrics && (
          <AutoKineticLyricsLayer
            captionsUri={globalLyricsUri}
            preset={storyboard.lyricStylePreset}
            theme={theme}
            fps={storyboard.fps}
            hiddenRanges={hiddenLyricRanges}
            frameOffset={activeEntry?.startFrame ?? 0}
          />
        )}
        {lookLayer}
      </AbsoluteFill>
    );
  }

  const total = totalStoryboardFrames(storyboard);
  const useCrossShotTransitions = timeline.some((entry) => entry.overlapWithPrev > 0);

  if (useCrossShotTransitions) {
    return (
      <AbsoluteFill style={{ background: theme.bg }}>
        <TransitionSeries>
          {timeline.map((entry, index) => {
            const { shot, startFrame, overlapWithPrev } = entry;
            const exitTransitionOverlap = timeline[index + 1]?.overlapWithPrev ?? 0;
            return (
              <React.Fragment key={shot.id}>
                {overlapWithPrev > 0 && (
                  <TransitionSeries.Transition
                    timing={linearTiming({ durationInFrames: overlapWithPrev })}
                    presentation={getTransitionPresentation(shot.transition)}
                  />
                )}
                <TransitionSeries.Sequence
                  name={shot.title}
                  durationInFrames={shot.durationInFrames}
                >
                  <BeatGridProvider
                    value={{
                      bpm: storyboard.beatBpm,
                      phaseSec: storyboard.beatPhaseSec,
                      beatFrames: storyboard.beatFrames,
                      sections: storyboard.musicSections,
                      energyEnvelope: storyboard.audioEnergyEnvelope,
                      shotOffsetFrame: startFrame,
                    }}
                  >
                    <ShotFrame
                      shot={shot}
                      theme={theme}
                      from={startFrame}
                      total={total}
                      showProgressBar={effectiveShowProgressBar}
                      subtitleStyle={storyboard.subtitleStyle}
                      resolvedCaptionsUri={resolveAsset(assetDataUris, shot.captionAssetId)}
                      suppressSubtitleCues={showGlobalLyrics}
                      skipEnterEdge={overlapWithPrev > 0}
                      skipExitEdge={exitTransitionOverlap > 0}
                      exitTransitionOverlap={exitTransitionOverlap}
                    >
                      <ShotContent
                        shot={shot}
                        theme={theme}
                        assetDataUris={assetDataUris}
                        customShotRenderers={customShotRenderers}
                      />
                    </ShotFrame>
                  </BeatGridProvider>
                </TransitionSeries.Sequence>
              </React.Fragment>
            );
          })}
        </TransitionSeries>
        {showGlobalLyrics && (
          <BeatGridProvider
            value={{
              bpm: storyboard.beatBpm,
              phaseSec: storyboard.beatPhaseSec,
              beatFrames: storyboard.beatFrames,
              sections: storyboard.musicSections,
              energyEnvelope: storyboard.audioEnergyEnvelope,
              shotOffsetFrame: 0,
            }}
          >
            <AutoKineticLyricsLayer
              captionsUri={globalLyricsUri}
              preset={storyboard.lyricStylePreset}
              theme={theme}
              fps={storyboard.fps}
              hiddenRanges={hiddenLyricRanges}
            />
          </BeatGridProvider>
        )}
        {lookLayer}
      </AbsoluteFill>
    );
  }

  return (
    <AbsoluteFill style={{ background: theme.bg }}>
      {timeline.map(({ shot, startFrame }) => (
        <Sequence
          key={shot.id}
          name={shot.title}
          from={startFrame}
          durationInFrames={shot.durationInFrames}
        >
          <BeatGridProvider
            value={{
              bpm: storyboard.beatBpm,
              phaseSec: storyboard.beatPhaseSec,
              beatFrames: storyboard.beatFrames,
              sections: storyboard.musicSections,
              energyEnvelope: storyboard.audioEnergyEnvelope,
              shotOffsetFrame: startFrame,
            }}
          >
            <ShotFrame
              shot={shot}
              theme={theme}
              from={startFrame}
              total={total}
              showProgressBar={effectiveShowProgressBar}
              subtitleStyle={storyboard.subtitleStyle}
              resolvedCaptionsUri={resolveAsset(assetDataUris, shot.captionAssetId)}
              suppressSubtitleCues={showGlobalLyrics}
            >
              <ShotContent
                shot={shot}
                theme={theme}
                assetDataUris={assetDataUris}
                customShotRenderers={customShotRenderers}
              />
            </ShotFrame>
          </BeatGridProvider>
        </Sequence>
      ))}
      {showGlobalLyrics && (
        <BeatGridProvider
          value={{
            bpm: storyboard.beatBpm,
            phaseSec: storyboard.beatPhaseSec,
            beatFrames: storyboard.beatFrames,
            sections: storyboard.musicSections,
            energyEnvelope: storyboard.audioEnergyEnvelope,
            shotOffsetFrame: 0,
          }}
        >
          <AutoKineticLyricsLayer
            captionsUri={globalLyricsUri}
            preset={storyboard.lyricStylePreset}
            theme={theme}
            fps={storyboard.fps}
            hiddenRanges={hiddenLyricRanges}
          />
        </BeatGridProvider>
      )}
      {lookLayer}
    </AbsoluteFill>
  );
};
