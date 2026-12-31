---
name: style-editorial-kinetic-typography
description: Direct Swiss-editorial kinetic typography motion pieces in Remotion with disciplined grid choreography, split-mask reveals, and high-contrast pacing.
domain: video
domains: [video, media]
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["kinetic typography", "editorial kinetic", "swiss kinetic", "动态排版", "字体动效", "瑞士平面动效"]
---

# Editorial Kinetic Typography · 瑞士动态排版

Read [Kinetic type rhythm and grid](references/kinetic-type-rhythm-and-grid.md) via `media_catalog(action="read_skill", skillId="style-editorial-kinetic-typography", subPath="references/kinetic-type-rhythm-and-grid.md")` for grid construction, line masks, and frame timing.

## Visual & motion anchors

- Run on `productionTrack: "code_motion"` (`visualDriver: "code_motion"` / `"code_only"` with zero task reference images). Lock a stark editorial palette (ink, warm paper or charcoal ground, plus one disciplined accent) in `motionDesignBible` and `themeOverrides`.
- Build every shot on a visible or implied 12-column baseline grid using crisp grotesque/serif display contrast, hairline rules, index numerals, and masked line-by-line reveals (`EditorialKineticStage`, `MorphingVectorStage`, `useShotPhases`).
- Contrast punchy 0.8–1.8s kinetic accent beats with deliberate 4.5–7.0s typographic reading holds that evolve across 2–3 internal phases (scale shift, grid realignment, rule sweep).
- Use tight overshoot-free easing curves (`cubic-bezier` / critically damped springs) synchronized to audio transients or narrative beats; never use generic bounce, rainbow glow, or floating particle clutter.

## Review checks

- Audit every frame for zero glyph clipping, >= 8% outer safe zone, readable contrast across transitions, and genuine procedural typography choreography rather than static text slides.
- Verify approved copy verbatim in the user's requested language before final render and `qc_and_report(action="visual_review")`.
