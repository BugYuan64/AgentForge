---
name: image-visual-review-rubric
description: Domain-specific visual review rubric for standalone images, contact sheets, typography safe zones, cutout edges, and series continuity.
domain: image
kind: workflow
targetRoles: [visual_reviewer]
loadPolicy: auto_on_domain_task
---

# Image Domain Visual Review Rubric

Apply this rubric alongside `role-visual-reviewer-core` when reviewing image deliverables, reference plates, contact sheets, or HTML-typeset posters. When no style skill is staged, judge aesthetic fidelity strictly against the user's concrete prompt and staged spec with zero assumed house style.

## Mandatory Visual Checks
1. **Framing & Aspect Integrity**: Verify exact target aspect ratio, subject scale, uncluttered focal hierarchy, and clean margins (8% safe zone for headlines/CTAs; never clip faces or key copy).
2. **Typography & Anti-Leakage**: Verify every requested word renders accurately with zero garbled glyphs, broken kerning, or unintended watermarks/sample text leaked from style references.
3. **Material & Lighting Cohesion**: Check for natural light falloff, grounded shadows, and crisp surface texture; reject plastic sheen, muddy low-contrast gray, or unintended SaaS card drift.
4. **Multi-Image & Cutout Continuity**: For series contact sheets, verify consistent palette, lighting mood, and subject identity across all cells with distinct poses/layouts. For matte cutouts/sprites, inspect edge haloing and clean alpha separation.
5. **Cross-Domain Readiness**: Confirm resolution adequacy and clean provenance before exporting via `agentforge.handoff.v1` to `video`, `modeling`, or `game`.
