# Impact Macro and Visual Skin Catalog

Specify impact intensity independently of visual treatment. Use an impact macro when it fits the beat, and derive the visual treatment from the user's prompt. The optional example data lives in `examples/style-packs/cinematic-motion/impact-macros.json`. Load this reference with `media_catalog({ action: "read_skill", skillId: "cinematic-action-prompt", relativePath: "references/impact-and-skin-catalog.md" })`.

## Axis A — six impact macros

On applicable `segments[]` entries, `impactMacro` carries scale, timing, and environmental response.

| Macro | Read | Use in a shot |
| --- | --- | --- |
| `light` | Fast, low-mass touch or brush | Quick parry, glancing hit, fast footwork; short contact and small dust/spark response |
| `heavy` | Deep, weighty load and delayed recoil | Slow wind-up, launch, landing, or body drop; broad ground pressure and delayed debris |
| `impact_lv1` | Single clean contact | First real strike; one tight hit point, small directional debris, readable recoil |
| `impact_lv2` | Strong contact with follow-through | Heavy strike or tackle; larger shock ring, broken footing, stronger camera shake at impact |
| `impact_lv3` | Severe collision with major set change | Wall crack, platform fracture, or large debris burst; irreversible damage must persist |
| `ultimate` | Climax collision or final blow | Maximum scale, multiple synchronized reactions, but one readable focal event and a safety substitute |

Keep intensity progression coherent across segments; do not jump from `light` to `ultimate` without an on-screen escalation.

## Axis B — five visual style skins

Axis B's five skins are optional reference examples only. Default execution stays strictly style-neutral and follows the user's concrete prompt verbatim. Derive surfaces, lighting, and palette from the prompt. Use `sceneLock` and `paletteRule` for those concrete instructions and leave `styleSkin` unset unless the user explicitly calls for a supported skin that fits their brief. The user's directives govern any example used, within the shot's physics and safety requirements.

| Skin | Surface | Lighting and motion language |
| --- | --- | --- |
| `cinematic_realism` | Physical materials, lens grain, controlled depth of field | Motivated light, real mass, practical debris, restrained grade |
| `ink_wash` | Black ink, rice-paper bloom, dry brush | Ink splashes and strokes replace smoke/impact rings; paper texture stays consistent |
| `oil_2d` | Painted brush texture, visible color strokes | Team-or-foe clashes read as painted arcs, thick impasto, dramatic brush lighting |
| `pop_comic` | High-contrast halftone, bold ink contours, flat color | Speed lines, starburst impacts, comic panel geometry; still respect motion direction |
| `epic_documentary` | Real-world grain, long-lens compression, natural color | Observational camera, weather and dust, less stylized but same force and damage logic |

## Safety substitute protocols

High-intensity hits remain crisp, physical, and compliant without gore:

- `zero-blood-particle`: replace blood droplets with dust, grit, sparks, cloth fibers, or water mist; keep the hit point clear and the recoil readable.
- `zero-blood-carbonize`: replace a slicing or burning wound with a charred edge, blackened armor, or scorched fabric; no exposed tissue or red spray.
- `ink-dissolve`: dissolve the impact side into viscous ink, black smoke, or calligraphic strokes that scatter along the force direction; preserve silhouette and direction.
- `pop-shatter`: break into stylized shards, halftone fragments, paper confetti, or colored blocks; keep one dominant impact direction and avoid gore shapes.

## Composition matrix

These optional combinations illustrate how a macro, an explicitly requested skin, and a safety protocol can work together. Use the combination only if it fits the concrete prompt and the shot's safety requirements.

- `light` + `cinematic_realism` + `zero-blood-particle`: footwork/parkour brush with realistic dust.
- `heavy` + `oil_2d` + `ink-dissolve`: sculpture-like landing with painted shock waves.
- `impact_lv3` + `pop_comic` + `pop-shatter`: wall break with shards and halftone speed lines.
- `ultimate` + `ink_wash` + `ink-dissolve`: climax strike as a controlled black-ink bloom, not a gore burst.
- `impact_lv2` + `epic_documentary` + `zero-blood-carbonize`: real-world collision with charred armor and drifting ash.

## Guardrails

- Never use a safety protocol to hide weak motion: the impact point, direction, mass, recoil, and environment damage must stay legible.
- Describe concrete materials, colors, and fragments in `actionAndImpact` and `environmentFeedback`; a bare macro or skin name is not a prompt.
- Do not let a skin override `entityBoundaries` or the safety protocol; style is presentation, not permission for a new effect source.
- Report missing JSON pack data when a requested macro or skin is unavailable. Use the compiler's supported IDs and describe the user's visual treatment in concrete prompt fields.
