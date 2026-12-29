# Optional Prompt Methodology References

VideoCreator is **style-neutral by default** — it does **not** enforce or inject any visual aesthetic automatically. All **17** modular craft styles live strictly as on-demand `"style"`-tagged skills under `domains/{image,video,modeling,game}/skills/styles/` (5 Image, 5 Video, 5 Modeling, 2 Game). Optional methodology packs live under `domains/video/presets/methodology-packs/` (`builtin-methodology-packs`, disabled by default).

The former `promptPacks` registry pool, `stylePackId` storyboard field, `style-packs/*.json` definitions, and `examples/style-packs/skills/` directory have been retired; all unique rules were merged into the style skills above.

Remaining optional methodology references in this directory (never auto-loaded):

- `cinematic-motion/` — Optional action-genre motion/impact macros and camera physics pack, referenced only when explicitly opted into by the action blueprint compiler.
- `static-visual/` — Optional static-series layout skeletons, anti-collapse rules, and series quota presets.
