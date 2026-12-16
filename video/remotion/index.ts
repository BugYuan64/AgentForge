import { registerRoot } from "remotion";
import { RemotionRoot } from "./Root.js";

registerRoot(RemotionRoot);

export type {
  CustomShotProps,
  StoryboardCompositionProps,
} from "./components/StoryboardComposition.js";
export { StoryboardComposition } from "./components/StoryboardComposition.js";
export { DEFAULT_STORYBOARD, RemotionRoot } from "./Root.js";
export type { ThemeTokens } from "./themes.js";
export { getTheme, THEMES } from "./themes.js";
