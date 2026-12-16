---
name: visual-qc-review
description: Stateless multimodal contact-sheet review checklist for catching visual, layout, and timing defects.
---

# Visual QC Review Checklist

1. **Verify Machine QC First**: If `verify_qc` reports any blocking failure (resolution mismatch, duration drift, excessive black frames, missing required audio), verdict MUST be `"revise"`.
2. **Contact Sheet Inspection**: Examine all 6 extracted keyframes for:
   - Text clipping, overlap with subtitle bar, or unreadable low-contrast text.
   - Blank/unrendered frames, broken images, or stagnant frames across the entire duration.
   - Misaligned UI callout boxes or illegible chart numeric labels.
3. **Actionable Shot-Scoped Output**: Tag every defect with its exact `shotId`, `severity` (`blocking` vs `suggestion`), `category`, and concrete `suggestedFix` so the Orchestrator reruns only affected shots.
