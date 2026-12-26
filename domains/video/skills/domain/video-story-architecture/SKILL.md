---
name: video-story-architecture
description: Narrative design and story-architecture discipline for Video Director and Visual Reviewer instances (`director:video_story_ideator`, `director:video_storyboard_architect`, `visual_reviewer:video_story_critic`). Ensures every code video and MV tells a coherent visual story with conflict, motif evolution, causal shot bridges, and bookend callback rather than disconnected visual wallpaper.
domain: video
kind: workflow
loadPolicy: auto_on_domain_task
targetRoles: [director:video_story_ideator, director:video_storyboard_architect, visual_reviewer:video_story_critic]
---

# Video Story Architecture & Narrative Craft

Every video — especially pure procedural code videos (`productionTrack: "code_motion"`) and music videos — must function as a **short visual story**, never a string of disconnected shader wallpapers or 2.5D slideshows.

## 1. Story Blueprint (`storyBlueprint`) — Mandatory for Director Ideation & Storyboarding
Every narrative, MV, or cinematic concept MUST define:
- **`premise`**: the one-sentence emotional or dramatic core of what happens across the piece.
- **`centralConflictOrQuestion`**: the tension, yearning, mystery, or contrast driving forward motion from shot 1 to the climax.
- **`protagonistOrCarrier`**: a concrete visual carrier (silhouette figure, glowing lantern, origami boat, pulse cursor, paper train, orbital lens, etc.) whose physical state changes across the film.
- **`emotionalArc`**: ordered dramatic beats (e.g. `["solitary dusk", "awakening memory", "breathless suspense before drop", "cathartic burst", "quiet resonant aftermath"]`).
- **`turningPoint`**: the single decisive moment where the visual world transforms (not just louder particles — a physical/spatial/color revelation).
- **`bookendCallback`**: how the final shot visually echoes or transforms the opening shot so the piece closes with emotional memory.
- **`motifStateArc`**: 1–3 concrete recurring props/motifs and how each visibly evolves across acts.

## 2. Per-Shot Story Progression (`narrativeSpec`)
Never write two consecutive shots that express the same static emotion:
- **`narrativeFunction`**: `cold_open_hook` -> `world_establish` -> `inciting_tension` -> `rising_turn` -> `quiet_before_drop` -> `climax_release` -> `aftermath_echo` -> `bookend_resolution`.
- **`storyDelta`**: what *new* story information, physical transformation, or emotional turn happens inside THIS shot that was not true in the previous shot.
- **`causalBridgeFromPrev`**: the physical/visual cause connecting the previous shot's exit state to this shot's entry state (e.g. "falling spark from Shot 2 ignites the window lantern in Shot 3", "torn paper horizon peels away to reveal the midnight rail").
- **`entryVisualState` / `exitVisualState`**: concrete framing, dominant lighting, and motif position at frame 0 and final frame so parallel shot coders preserve continuity.

## 3. Rhythm & Pacing Architecture
- Contrast **0.8–2.2s impact bursts** against **4.5–9.5s multi-phase narrative holds** (`contrastRatio >= 2.2`).
- Every hold >= 4.5s MUST define >= 2 concrete `internalPhases` with visible state progression (never a static held card).
- Reserve a quiet/sparse **silence-before-drop** beat right before the climax so the turning point hits with genuine emotional scale.

## 4. Visual Reviewer Story Audit (`narrativeArc` Axis · 0–10)
When scoring `aestheticScorecard.narrativeArc`:
- **8–10**: unmistakable story arc, carrier/motif transforms visibly across shots, causal bridges read effortlessly without explanation, climax feels earned, finale echoes opening.
- **6–7.9**: clear emotional progression and motif continuity, minor missed bridge or flat mid-section.
- **< 6 (Automatic Reject)**: disconnected visual wallpaper, static text cards, missing progression/climax, or 2.5D static-image slideshow.
