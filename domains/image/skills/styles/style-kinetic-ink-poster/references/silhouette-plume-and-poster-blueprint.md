# Silhouette Plume & Poster Blueprint (Clean-Room Reference)

Brush-plume math and prompt scaffolding for `style-kinetic-ink-poster`.

## 1. Painterly Energy / Ink Plume Algorithm (Canvas 2D in `render_html`)

```js
// Deterministic seeded PRNG — never Math.random()
function drawPainterlyPlume(ctx, spineFn, count, seed, coreColor, edgeColor) {
  for (let i = 0; i < count; i++) {
    const u = hash1(seed + i * 17);          // 0..1 along spine
    const radial = (hash1(seed + i * 31) - 0.5) * 2; // -1..1 cross-section
    const { x, y, tx, ty, width } = spineFn(u);
    const nx = -ty, ny = tx;
    const angleJitter = (hash1(seed + i * 47) - 0.5) * 0.42;
    const cosJ = Math.cos(angleJitter), sinJ = Math.sin(angleJitter);
    const dirX = tx * cosJ - ty * sinJ;
    const dirY = tx * sinJ + ty * cosJ;

    const px = x + nx * radial * width * 0.5;
    const py = y + ny * radial * width * 0.5;
    const len = 28 + hash1(seed + i * 61) * 90;
    const thick = (2 + (1 - Math.abs(radial)) * 9) * (0.4 + 0.8 * (1 - u * 0.4));

    ctx.strokeStyle = Math.abs(radial) < 0.35 ? coreColor : edgeColor;
    ctx.globalAlpha = (1 - Math.abs(radial) * 0.82) * (0.28 + 0.55 * (1 - u * 0.3));
    ctx.lineWidth = thick;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(px - dirX * len * 0.4, py - dirY * len * 0.4);
    ctx.lineTo(px + dirX * len * 0.6, py + dirY * len * 0.6);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}
```

Fade discrete ash/ember sparks using `alpha = Math.sin(Math.PI * normalizedLife)` with seeded size, speed, and trajectory so every frozen poster snapshot captures mid-flight organic energy.

## 2. Recommended Duo-Tone Palette Pairs

| Mood | Ground Ink | Primary Plume / Rim | Core Highlight | Typography Ink |
| --- | --- | --- | --- | --- |
| Storm Electric | `#0A0E17` | `#2E6CF6` | `#DDEFFF` | `#F4F7FC` |
| Vermilion Ember | `#120C0B` | `#E44828` | `#FFD88A` | `#F7EFE2` |
| Ultraviolet Mist | `#120D1A` | `#8F48FF` | `#F0DAFF` | `#F6F2FB` |
| Mineral Ink Wash | `#0E1615` | `#2FA89B` | `#E2F7F2` | `#EEF4F0` |

## 3. Diffusion Prompt Architecture (`executionTokens.forDiffusion`)

- `Full-bleed dramatic backlit silhouette poster art of <USER_SUBJECT> framed boldly against swirling dark ink mist, sweeping diagonal energy plume composed of expressive tapered painterly brush strokes and drifting embers, crisp rim lighting carving the outer contour, high-contrast duo-tone palette (<PALETTE>), subtle matte print grain, generous uncluttered sky margin for headline overlay, zero text, zero letters, zero watermark.`
- **Recommended `antiDriftNegatives`**:
  `smooth airbrushed neon laser tube`, `plastic 3D CGI gloss`, `muddy low-contrast gray`, `cluttered bright background`, `garbled typography`, `copyrighted franchise logo`, `watermark`.
