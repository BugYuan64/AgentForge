import type React from "react";
import { Composition } from "remotion";
import {
  ASPECT_DIMENSIONS,
  type Storyboard,
  StoryboardSchema,
  TEMPLATE_PRESETS,
  totalStoryboardFrames,
} from "../../shared/contracts/index.js";
import {
  StoryboardComposition,
  type StoryboardCompositionProps,
} from "./components/StoryboardComposition.js";

const preset = TEMPLATE_PRESETS[0]!;

export const DEFAULT_STORYBOARD: Storyboard = StoryboardSchema.parse({
  title: preset.name,
  category: preset.category,
  theme: preset.theme,
  fps: preset.fps,
  ...ASPECT_DIMENSIONS[preset.aspect],
  shots: preset.sampleShots.map((shot) => ({ ...shot, kind: "template" })),
});

export const RemotionRoot: React.FC = () => (
  <>
    <Composition
      id="StoryboardVideo"
      component={StoryboardComposition as any}
      defaultProps={{ storyboard: DEFAULT_STORYBOARD }}
      width={DEFAULT_STORYBOARD.width}
      height={DEFAULT_STORYBOARD.height}
      fps={DEFAULT_STORYBOARD.fps}
      durationInFrames={totalStoryboardFrames(DEFAULT_STORYBOARD)}
      calculateMetadata={({ props }: { props: StoryboardCompositionProps }) => ({
        width: props.storyboard.width,
        height: props.storyboard.height,
        fps: props.storyboard.fps,
        durationInFrames: totalStoryboardFrames(props.storyboard),
      })}
    />
    <Composition
      id="SingleShotPreview"
      component={StoryboardComposition as any}
      defaultProps={{ storyboard: DEFAULT_STORYBOARD }}
      width={DEFAULT_STORYBOARD.width}
      height={DEFAULT_STORYBOARD.height}
      fps={DEFAULT_STORYBOARD.fps}
      durationInFrames={DEFAULT_STORYBOARD.shots[0]!.durationInFrames}
      calculateMetadata={({ props }: { props: StoryboardCompositionProps }) => {
        const { storyboard, activeShotId } = props;
        const shot = storyboard.shots.find(({ id }) => id === activeShotId) ?? storyboard.shots[0]!;
        const previewProps: StoryboardCompositionProps = { ...props, activeShotId: shot.id };
        return {
          width: storyboard.width,
          height: storyboard.height,
          fps: storyboard.fps,
          durationInFrames: shot.durationInFrames,
          props: previewProps,
        };
      }}
    />
  </>
);
