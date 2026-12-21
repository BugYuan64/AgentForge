/**
 * Pure isomorphic SVG utilities shared by Remotion BlueprintOverlay and headless asset serving.
 * Strips opaque light/white background <rect> layers (e.g. from `sculta draw`) so vector
 * blueprints tint cleanly onto dark stages without turning into a solid flood rectangle.
 */

function parseHexLuminance(rawColor: string): number | undefined {
  const value = rawColor.trim().toLowerCase();
  if (value === "white") return 1;
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (!match) return undefined;
  const hex = match[1]!;
  const expanded =
    hex.length === 3 ? `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}` : hex;
  const r = Number.parseInt(expanded.slice(0, 2), 16) / 255;
  const g = Number.parseInt(expanded.slice(2, 4), 16) / 255;
  const b = Number.parseInt(expanded.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function getAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return match?.[1] ?? match?.[2];
}

function isOpaqueLightBackgroundRect(tag: string): boolean {
  const fill = getAttr(tag, "fill");
  if (
    !fill ||
    fill.trim().toLowerCase() === "none" ||
    fill.trim().toLowerCase() === "transparent"
  ) {
    return false;
  }
  const fillOpacity = getAttr(tag, "fill-opacity") ?? getAttr(tag, "opacity");
  if (fillOpacity !== undefined && Number(fillOpacity) <= 0.05) {
    return false;
  }
  const luma = parseHexLuminance(fill);
  if (luma === undefined || luma < 0.85) {
    return false;
  }
  // Keep bordered/stroked geometry rects by only clearing their light fill when stroked,
  // or removing pure background rects completely when unstroked.
  return true;
}

export function stripOpaqueLightSvgBackgrounds(svgMarkup: string): string {
  if (!svgMarkup || !/<svg\b/i.test(svgMarkup)) {
    return svgMarkup;
  }
  return svgMarkup.replace(/<rect\b[^>]*\/?>/gi, (tag) => {
    if (!isOpaqueLightBackgroundRect(tag)) return tag;
    const stroke = getAttr(tag, "stroke");
    const hasVisibleStroke =
      Boolean(stroke) && stroke!.trim().toLowerCase() !== "none" && stroke!.trim() !== "";
    if (hasVisibleStroke) {
      // Preserve the CAD border/title-block outline while making its opaque light fill transparent.
      return tag.replace(/\bfill\s*=\s*(?:"[^"]*"|'[^']*')/i, 'fill="none"');
    }
    return "";
  });
}
