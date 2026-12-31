# Science & Knowledge Explainer Craft (科普讲解创作规约)

Use this reference when explaining natural science, astronomy, physics, mathematics, or historical mechanisms where visual mental models matter more than source-code snippets.

## 1. Four-Act Pedagogical Arc
1. **Cold Hook (0–6s)**: Open with one counter-intuitive everyday question or concrete paradox (e.g., *"Why isn't a year an exact integer?"*) paired with an immediately moving visual diagram—never a static blank title card.
2. **Core Mechanism (6–25s)**: Reveal the physical or mathematical cause using ONE continuous geometric/spatial metaphor (orbit, vector, ratio bar, clock dial, timeline) whose numerical counter updates live on screen.
3. **Edge-Case & Correction (25–50s)**: Show what breaks under a naive rule (e.g., accumulating `0.2422` day drift -> leap day every 4 years -> 11-minute overcorrection -> 100/400-year Gregorian rule) with concrete side-by-side comparisons (`1900 ✗ / 2000 ✓ / 2100 ✗`).
4. **Aha! Takeaway & Callback (50–75s)**: Return to the opening visual metaphor transformed by the full rule, locking the core formula and human significance into memory.

## 2. Visual & Motion Hygiene
- **Bespoke visual metaphors via custom TSX**: Author clean SVG/Canvas Remotion custom shots (`shot_code(action="write_shot")` + `shot_code(action="write_shared")` for shared palette/geometry helpers) using `CameraKeyframeRig`, `MicroBreath` (zero frozen frames), `DiegeticLabel` (in-scene scientific callouts without heavy black boxes), `SpotlightFreeze` (key-number emphasis), and `TextureOverlay` (subtle grain/vignette unity).
- **One idea per shot, zero text overlap**: Reserve the bottom `18%` of the frame strictly for `cinema_clean` subtitles; keep labels above `76%` height and leave generous breathing space around focal diagrams.
- **Fact-check every number on screen**: Verify formulas, units, decimals, and dates against authoritative references before rendering; visually inspect every chapter frame via `render_media(action="still")` and `qc_and_report({ action: "verify_qc", sampleMode: "per_shot" })`.

## 3. Narration, Multi-Color Subtitles & Sound Design
- Inspect `videocreator://tts-voices` and pick a clear narrator voice (`edge-tts` e.g. `zh-CN-YunxiNeural` or `zh-CN-YunjianNeural`).
- Enable `subtitleStyle: { mode: "cinema_clean", baseColor: "#F8F4EC", emphasisPalette: { gold: "#F5C451", accent: "#6EE7FF", danger: "#FF6B57" } }` and highlight key numbers/terms inline (`[gold:365.2422 天]`, `[accent:5小时48分46秒]`, `[danger:11分钟]`). TTS automatically strips markup before synthesis while preserving visual emphasis.
- Run `audio_manage(action="analyze")` on background music, configure `musicTracks` (ducked cleanly under narration) + `audioDuckingCues` around key reveal beats, add subtle `sfxCues` on chapter transitions/number lock-ins, and finish with `render_media({ action: "final", normalizeLoudness: true })` (`-14 LUFS / -1.5 dBTP`).
