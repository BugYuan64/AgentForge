# Optional Style Pack Examples

VideoCreator is a **style-neutral prompt-enrichment methodology** — it does **not** load, enforce, or inject any built-in visual or animation aesthetic by default. Concrete styles are always supplied by the user (via `UserStylePack`, `StyleBible`, `metaPrompt`, or reference images).

Everything in this folder is an **optional reference example** moved out of the core compilation path:

- `style-packs/` — Example `UserStylePack` / `StylePackSpec` JSON definitions (`papercraft-3d.json`, `guofeng-craft-macro.json`, `craft-stopmotion-hybrid.json`).
- `skills/` — Companion example skills (`style-papercraft-3d`, `style-guofeng-craft-macro`, `style-craft-stopmotion-hybrid`), intentionally excluded from default skill auto-discovery.
- `cinematic-motion/` — Optional action-genre motion/impact macros and camera physics pack. Only referenced when explicitly opted into by the user's style pack or action blueprint.
- `static-visual/` — Optional static-series layout skeletons, anti-collapse rules, and series quota presets.

## Using Your Own Style Pack

1. Copy any JSON file in `style-packs/` as a structural template and replace its `medium`, `paletteStrategy`, `lightingStrategy`, `cameraRules`, `pacingRules`, `bannedPatterns`, and `promptDirectives` with your own visual language.
2. Validate it against `UserStylePackSchema` (`platform/contracts/stylePack.ts`).
3. Supply it at runtime (or mount your own external pack in gitignored `agentforge.plugins.local.json` under `promptPacks`).
