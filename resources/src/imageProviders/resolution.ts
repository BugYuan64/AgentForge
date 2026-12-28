import type {
  DiffusionProviderPlugin,
  ImageGenerationStage,
  ImageQuality,
  ImageResolutionProfile,
  ImageResolutionTier,
} from "../../../platform/contracts/pluginRegistry.js";

/**
 * Verified native resolution table for Muse Image 2.0 (`muse/muse-image-2.0`).
 * At 4K, both 1:1 (4096x4096) and 16:9 (4096x2304) reach the 4096 long edge in PNG;
 * 1K/2K return WEBP.
 */
export const MUSE_IMAGE_2_PROFILES: readonly ImageResolutionProfile[] = [
  { tier: "1K", aspect: "1:1", width: 1600, height: 1600, format: "webp" },
  { tier: "2K", aspect: "1:1", width: 2048, height: 2048, format: "webp" },
  { tier: "2K", aspect: "16:9", width: 2048, height: 1152, format: "webp" },
  { tier: "4K", aspect: "1:1", width: 4096, height: 4096, format: "png" },
  { tier: "4K", aspect: "16:9", width: 4096, height: 2304, format: "png" },
];

/**
 * Verified native resolution table for GPT-Image-2.6 Sunburst (`fuhua/gpt-image-2.6-sunburst`),
 * used as the resolution capability profile for `codex-image` (`codex_cli`).
 * Max long edge is 3840 (3840x2160 at 4K 16:9, 2880x2880 at 4K 1:1), all PNG.
 */
export const SUNBURST_26_PROFILES: readonly ImageResolutionProfile[] = [
  { tier: "1K", aspect: "1:1", width: 1254, height: 1254, format: "png" },
  { tier: "2K", aspect: "1:1", width: 2048, height: 2048, format: "png" },
  { tier: "2K", aspect: "16:9", width: 2048, height: 1152, format: "png" },
  { tier: "4K", aspect: "1:1", width: 2880, height: 2880, format: "png" },
  { tier: "4K", aspect: "16:9", width: 3840, height: 2160, format: "png" },
];

export interface ImageResolutionResolveInput {
  /** Explicitly requested width from user/caller (overrides stage default when paired with height). */
  width?: number;
  /** Explicitly requested height from user/caller (overrides stage default when paired with width). */
  height?: number;
  /** Project/canvas fallback width used only to infer aspect ratio when explicit width/height are omitted. */
  fallbackWidth?: number;
  /** Project/canvas fallback height used only to infer aspect ratio when explicit width/height are omitted. */
  fallbackHeight?: number;
  /** Aspect ratio hint such as "16:9", "9:16", "1:1", "4:3". */
  aspectRatio?: string;
  /** Generation stage: default "final" targets highest quality & resolution; "draft" targets fast 1K/2K preview. */
  stage?: ImageGenerationStage;
  /** Explicit resolution tier override ("1K" | "2K" | "4K"). */
  resolutionTier?: ImageResolutionTier;
  /** Explicit quality override ("standard" | "high"). */
  quality?: ImageQuality;
  /** Explicit WxH size string override (e.g. "4096x2304"). */
  sizeOverride?: string;
  /** When true, snaps non-profile explicit dimensions to the nearest same-aspect provider profile. */
  snapToProfile?: boolean;
}

export interface ResolvedImageRequestResolution {
  width: number;
  height: number;
  size: string;
  stage: ImageGenerationStage;
  tier: ImageResolutionTier;
  quality: ImageQuality;
  format?: "png" | "webp" | "jpeg";
  maxLongEdge: number;
  source: "explicit_size" | "explicit_dimensions" | "explicit_tier" | "provider_stage_default";
  snappedFrom?: string;
  recommendedProfileSize?: string;
  warning?: string;
}

export function formatPixelSize(width: number, height: number): string {
  return `${Math.round(width)}x${Math.round(height)}`;
}

export function parsePixelSize(raw: string | undefined): { width: number; height: number } | undefined {
  if (!raw) return undefined;
  const match = /^\s*(\d{2,5})\s*[xX×]\s*(\d{2,5})\s*$/.exec(raw);
  if (!match) return undefined;
  const width = Number.parseInt(match[1]!, 10);
  const height = Number.parseInt(match[2]!, 10);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return undefined;
  }
  return { width, height };
}

export function parseAspectRatio(
  aspectRatio: string | undefined,
  fallbackWidth?: number,
  fallbackHeight?: number,
): { ratioW: number; ratioH: number; label: string } {
  if (aspectRatio) {
    const m = /^\s*(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)\s*$/.exec(aspectRatio);
    if (m) {
      const rw = Number.parseFloat(m[1]!);
      const rh = Number.parseFloat(m[2]!);
      if (rw > 0 && rh > 0) return { ratioW: rw, ratioH: rh, label: `${m[1]}:${m[2]}` };
    }
  }
  if (fallbackWidth && fallbackHeight && fallbackWidth > 0 && fallbackHeight > 0) {
    let a = Math.round(fallbackWidth);
    let b = Math.round(fallbackHeight);
    while (b !== 0) [a, b] = [b, a % b];
    return {
      ratioW: fallbackWidth,
      ratioH: fallbackHeight,
      label: `${Math.round(fallbackWidth / a)}:${Math.round(fallbackHeight / a)}`,
    };
  }
  return { ratioW: 1, ratioH: 1, label: "1:1" };
}

export function resolveProviderImageProfiles(
  provider: Pick<DiffusionProviderPlugin, "id" | "kind" | "defaultModel" | "resolutionProfiles">,
): readonly ImageResolutionProfile[] {
  if (provider.resolutionProfiles?.length) {
    return provider.resolutionProfiles;
  }
  if (
    /^muse-image(?:[-_]|$)/i.test(provider.id) ||
    /\bmuse\b/i.test(provider.defaultModel ?? "")
  ) {
    return MUSE_IMAGE_2_PROFILES;
  }
  if (
    /^codex-image(?:[-_]|$)/i.test(provider.id) ||
    provider.kind === "codex_cli" ||
    /sunburst/i.test(provider.defaultModel ?? "")
  ) {
    return SUNBURST_26_PROFILES;
  }
  return [];
}

export function resolveProviderMaxLongEdge(
  provider: Pick<
    DiffusionProviderPlugin,
    "id" | "kind" | "defaultModel" | "maxLongEdge" | "resolutionProfiles"
  >,
): number {
  if (provider.maxLongEdge && provider.maxLongEdge > 0) {
    return provider.maxLongEdge;
  }
  const profiles = resolveProviderImageProfiles(provider);
  if (profiles.length > 0) {
    return Math.max(...profiles.map((p) => Math.max(p.width, p.height)));
  }
  return 4096;
}

function inferTierFromDimensions(width: number, height: number): ImageResolutionTier {
  const longEdge = Math.max(width, height);
  if (longEdge >= 2800) return "4K";
  if (longEdge >= 1800) return "2K";
  return "1K";
}

function roundEven(value: number): number {
  return Math.max(64, Math.round(value / 2) * 2);
}

/**
 * Resolves the target pixel resolution (`size` = `"WxH"`) for an image generation request.
 *
 * Precedence:
 * 1. Explicit `sizeOverride` or explicit caller (`width`, `height`) — always honored verbatim.
 * 2. Explicit `resolutionTier` ("1K" | "2K" | "4K") mapped against provider's `resolutionProfiles`.
 * 3. Stage default:
 *    - `stage: "final"` (default) -> highest provider tier (`defaultFinalTier ?? "4K"`) & `quality: "high"`.
 *    - `stage: "draft"` -> fast preview tier (`defaultDraftTier ?? "2K"`) & `quality: "standard"`.
 */
export function resolveImageRequestResolution(
  provider: Pick<
    DiffusionProviderPlugin,
    | "id"
    | "kind"
    | "defaultModel"
    | "resolutionProfiles"
    | "maxLongEdge"
    | "defaultDraftTier"
    | "defaultFinalTier"
  >,
  input: ImageResolutionResolveInput = {},
): ResolvedImageRequestResolution {
  const stage: ImageGenerationStage = input.stage ?? "final";
  const quality: ImageQuality = input.quality ?? (stage === "draft" ? "standard" : "high");
  const profiles = resolveProviderImageProfiles(provider);
  const maxLongEdge = resolveProviderMaxLongEdge(provider);

  const parsedOverride = parsePixelSize(input.sizeOverride);
  if (parsedOverride) {
    return {
      width: parsedOverride.width,
      height: parsedOverride.height,
      size: formatPixelSize(parsedOverride.width, parsedOverride.height),
      stage,
      tier: input.resolutionTier ?? inferTierFromDimensions(parsedOverride.width, parsedOverride.height),
      quality,
      maxLongEdge,
      source: "explicit_size",
    };
  }

  if (
    input.resolutionTier === undefined &&
    typeof input.width === "number" &&
    typeof input.height === "number" &&
    input.width > 0 &&
    input.height > 0
  ) {
    const w = Math.round(input.width);
    const h = Math.round(input.height);
    const rawSize = formatPixelSize(w, h);
    let recommended: ImageResolutionProfile | undefined;
    if (profiles.length > 0) {
      const exactMatch = profiles.find((p) => p.width === w && p.height === h);
      if (!exactMatch) {
        const targetRatio = w / h;
        const candidates = profiles
          .flatMap((p) => {
            const pRatio = p.width / p.height;
            if (Math.abs(pRatio - targetRatio) / Math.max(pRatio, targetRatio) <= 0.03) {
              return [p];
            }
            const tRatio = p.height / p.width;
            if (Math.abs(tRatio - targetRatio) / Math.max(tRatio, targetRatio) <= 0.03) {
              return [{ ...p, width: p.height, height: p.width }];
            }
            return [];
          })
          .sort((a, b) => {
            const aGe = a.width >= w && a.height >= h ? 0 : 1;
            const bGe = b.width >= w && b.height >= h ? 0 : 1;
            return aGe - bGe || Math.abs(a.width - w) - Math.abs(b.width - w);
          });
        recommended = candidates[0];
      }
    }
    if (input.snapToProfile === true && recommended) {
      return {
        width: recommended.width,
        height: recommended.height,
        size: formatPixelSize(recommended.width, recommended.height),
        stage,
        tier: recommended.tier,
        quality,
        format: recommended.format,
        maxLongEdge,
        source: "explicit_dimensions",
        snappedFrom: rawSize,
      };
    }
    return {
      width: w,
      height: h,
      size: rawSize,
      stage,
      tier: inferTierFromDimensions(w, h),
      quality,
      maxLongEdge,
      source: "explicit_dimensions",
      ...(recommended
        ? {
            recommendedProfileSize: formatPixelSize(recommended.width, recommended.height),
            warning: `Requested ${rawSize} is not a native profile for '${provider.id}'; nearest same-aspect profile is ${formatPixelSize(recommended.width, recommended.height)} (${recommended.tier}). Non-profile sizes may stall or time out.`,
          }
        : {}),
    };
  }

  const tier: ImageResolutionTier =
    input.resolutionTier ??
    (stage === "draft"
      ? (provider.defaultDraftTier ?? "2K")
      : (provider.defaultFinalTier ?? "4K"));

  const aspect = parseAspectRatio(
    input.aspectRatio,
    input.width ?? input.fallbackWidth,
    input.height ?? input.fallbackHeight,
  );
  const targetRatio = aspect.ratioW / aspect.ratioH;
  const tierProfiles = profiles.filter((p) => p.tier === tier);

  // 1. Direct aspect match in provider profiles (within 3% ratio tolerance).
  for (const profile of tierProfiles) {
    const profileRatio = profile.width / profile.height;
    if (Math.abs(profileRatio - targetRatio) / Math.max(profileRatio, targetRatio) <= 0.03) {
      return {
        width: profile.width,
        height: profile.height,
        size: formatPixelSize(profile.width, profile.height),
        stage,
        tier,
        quality,
        format: profile.format,
        maxLongEdge,
        source: input.resolutionTier ? "explicit_tier" : "provider_stage_default",
      };
    }
  }

  // 2. Transposed orientation match (e.g., 9:16 portrait from 16:9 landscape profile).
  for (const profile of tierProfiles) {
    const transposedRatio = profile.height / profile.width;
    if (Math.abs(transposedRatio - targetRatio) / Math.max(transposedRatio, targetRatio) <= 0.03) {
      return {
        width: profile.height,
        height: profile.width,
        size: formatPixelSize(profile.height, profile.width),
        stage,
        tier,
        quality,
        format: profile.format,
        maxLongEdge,
        source: input.resolutionTier ? "explicit_tier" : "provider_stage_default",
      };
    }
  }

  // 3. Proportional scaling along the tier's target long edge.
  const tierLongEdge =
    tier === "4K"
      ? maxLongEdge
      : tier === "2K"
        ? Math.min(2048, maxLongEdge)
        : tierProfiles.length > 0
          ? Math.max(...tierProfiles.map((p) => Math.max(p.width, p.height)))
          : Math.min(1600, maxLongEdge);

  const width =
    targetRatio >= 1 ? roundEven(tierLongEdge) : roundEven(tierLongEdge * targetRatio);
  const height =
    targetRatio >= 1 ? roundEven(tierLongEdge / targetRatio) : roundEven(tierLongEdge);

  return {
    width,
    height,
    size: formatPixelSize(width, height),
    stage,
    tier,
    quality,
    format: tierProfiles[0]?.format,
    maxLongEdge,
    source: input.resolutionTier ? "explicit_tier" : "provider_stage_default",
  };
}
