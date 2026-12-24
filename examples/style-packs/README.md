# Optional Prompt Methodology References

VideoCreator is **style-neutral by default** — it does **not** enforce or inject any visual aesthetic automatically. Modular craft styles now live strictly as on-demand `"style"`-tagged skills under `domains/media/skills/styles/` (`style-papercraft-3d`, `style-guofeng-craft-macro`, `style-craft-stopmotion-hybrid`).

The former `promptPacks` registry pool, `stylePackId` storyboard field, `style-packs/*.json` definitions, and `examples/style-packs/skills/` directory have been retired; all unique rules were merged into the style skills above.

Remaining optional methodology references in this directory (never auto-loaded):

- `cinematic-motion/` — Optional action-genre motion/impact macros and camera physics pack, referenced only when explicitly opted into by the action blueprint compiler.
- `static-visual/` — Optional static-series layout skeletons, anti-collapse rules, and series quota presets.
