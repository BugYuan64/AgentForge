import type { ThemeId, ThemeOverrides } from "../../shared/contracts/index.js";

export interface ThemeTokens {
  bg: string;
  bgAlt: string;
  surface: string;
  surfaceMuted: string;
  border: string;
  text: string;
  textMuted: string;
  accent: string;
  accentSoft: string;
  accentText: string;
  success: string;
  warning: string;
  gridColor: string;
  fontDisplay: string;
  fontSans: string;
  fontMono: string;
}

export const FONT_SANS =
  '"Noto Sans SC", "Source Han Sans CN", "MiSans", "PingFang SC", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif';
export const FONT_MONO =
  '"Cascadia Mono", "Source Code Pro", "SFMono-Regular", Consolas, "Noto Sans SC", "Microsoft YaHei", monospace';
const fontDisplay = `"Noto Sans SC", "Source Han Sans CN", "MiSans", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
export const FONT_SERIF = `"Source Han Serif SC", "Noto Serif SC", Georgia, "Times New Roman", ${FONT_SANS}`;

export const THEMES: Record<ThemeId, ThemeTokens> = {
  "obsidian-editorial": {
    bg: "#101112",
    bgAlt: "#181a1c",
    surface: "#202225",
    surfaceMuted: "#292c30",
    border: "#3d4248",
    text: "#f9f7ef",
    textMuted: "#b9bac0",
    accent: "#dcfa82",
    accentSoft: "#303a24",
    accentText: "#16200d",
    success: "#8ae4b6",
    warning: "#ffbf77",
    gridColor: "#f9f7ef13",
    fontDisplay,
    fontSans: FONT_SANS,
    fontMono: FONT_MONO,
  },
  "ivory-press": {
    bg: "#f6f2e9",
    bgAlt: "#ede7db",
    surface: "#fffdf7",
    surfaceMuted: "#eee8da",
    border: "#c9c0ae",
    text: "#20201b",
    textMuted: "#5e574a",
    accent: "#8e3529",
    accentSoft: "#f1dcd4",
    accentText: "#fffaf3",
    success: "#236344",
    warning: "#8c4b14",
    gridColor: "#382f2718",
    fontDisplay: FONT_SERIF,
    fontSans: FONT_SANS,
    fontMono: FONT_MONO,
  },
  "cobalt-tech": {
    bg: "#0d1430",
    bgAlt: "#131f42",
    surface: "#18264a",
    surfaceMuted: "#22335d",
    border: "#364978",
    text: "#f1f5ff",
    textMuted: "#b3c3e8",
    accent: "#92b8ff",
    accentSoft: "#243d72",
    accentText: "#091735",
    success: "#83ecc7",
    warning: "#ffcc80",
    gridColor: "#abc5ff1a",
    fontDisplay,
    fontSans: FONT_SANS,
    fontMono: FONT_MONO,
  },
  "emerald-pulse": {
    bg: "#0e1b18",
    bgAlt: "#12241e",
    surface: "#182d26",
    surfaceMuted: "#203b33",
    border: "#36584c",
    text: "#edf9f3",
    textMuted: "#afcbbf",
    accent: "#72e9b4",
    accentSoft: "#1b4839",
    accentText: "#09231a",
    success: "#a5e58f",
    warning: "#ffca7c",
    gridColor: "#b8f1d616",
    fontDisplay,
    fontSans: FONT_SANS,
    fontMono: FONT_MONO,
  },
  "amber-studio": {
    bg: "#241810",
    bgAlt: "#302015",
    surface: "#39281c",
    surfaceMuted: "#4c3524",
    border: "#674b35",
    text: "#fff3df",
    textMuted: "#e0c3a6",
    accent: "#ffb85c",
    accentSoft: "#55361f",
    accentText: "#291608",
    success: "#b9e4a4",
    warning: "#ffd08c",
    gridColor: "#ffe2b71a",
    fontDisplay,
    fontSans: FONT_SANS,
    fontMono: FONT_MONO,
  },
};

export function getTheme(themeId: ThemeId): ThemeTokens {
  return THEMES[themeId];
}

export function resolveTheme(themeId: ThemeId, overrides?: ThemeOverrides): ThemeTokens {
  const theme = { ...THEMES[themeId] };
  for (const key of Object.keys(theme) as Array<keyof ThemeTokens>) {
    const value = overrides?.[key];
    if (value !== undefined) theme[key] = value;
  }
  return theme;
}

export function resolveSubtitleFontFamily(
  fontFamily: string | undefined,
  theme: ThemeTokens,
): string {
  switch (fontFamily) {
    case "serif":
      return FONT_SERIF;
    case "mono":
      return theme.fontMono;
    case "sans":
    case undefined:
      return theme.fontSans;
    default:
      return fontFamily;
  }
}
