# Game Five-Axis Scorecard and Redlines

Score the current revision against the user's brief and `game-design-manifest.json`. Use `game-review-context.json` to inspect current capture coverage, hitbox evidence, machine QC, and open findings.

## Score against observable behavior

| `gameScorecard` axis | 0–5 | 6–7 | 8–10 |
| --- | --- | --- | --- |
| `figureGroundReadability` | Threats, players, or objectives lose their silhouette in relevant play states. | Players can locate critical actors and actionable spaces in tested states. | Roles remain clear at peak density and the smallest supported viewport. |
| `hudSafeZones` | Required info clips, becomes illegible, or blocks an important action. | Essential HUD is readable and leaves the action area clear across tested sizes. | Hierarchy and legibility hold through busy backgrounds, value changes, and supported layout extremes. |
| `hitboxAlignment` | Damage or blocking occurs outside the readable boundary or active cue. | Visible contacts are consistent within the tested cases. | Paired overlay and clean evidence substantiate contact and near-miss boundaries and timing. |
| `stateClarity` | Players cannot tell that an action took effect, state changed, or retry is possible. | The tested normal, action, and end states have usable cues. | Transitions remain immediately interpretable under dense play and supported feedback settings. |
| `visualCohesion` | Lighting, effects, or art direction visibly break the brief or impair reads. | Main scenes, HUD and signals follow the declared direction. | Lighting, scene materials, HUD and effects are consistent across the tested states and transitions. |
| `controlsAndFeel` | Motion strip or telemetry shows unresponsive input, stiff rail-locking, wall-sticking, or zero speed/impact feedback. | Inputs register deterministically, player motion tracks curves cleanly, and core actions emit readable cues. | Simultaneous chords/SOCD, drift/jump feel, camera anticipation, and speed/combo tension read crisply across motion strips and telemetry. |
| `assetAndStyleFidelity` | Hero actors/vehicles rely on crude untextured primitives, selectable variants lack parity, or forbidden literal copy leaks into UI/scenes. | Hero assets and environment match the brief's silhouette/material direction with zero forbidden copy. | Multi-option heroes/tracks maintain uniform high craft, expressive toon/PBR shading, and symbolic thematic motifs without text crutches. |

Use the lowest score band that matches a material defect in the required states. Give the exact state and evidence when choosing a score near the approval floor.

## Redlines and review evidence

- Any axis below 6/10 blocks `approve`. Use `revise` for a demonstrated blocking defect and specify the fix and retest.
- A missing real graphical session or missing live gameplay evidence results in `needs_brain_visual_review` with a blocking `graphics_unavailable` issue. Report which real capture states are needed.
- Failed headless verification or failed `game_qc` blocks approval. For pixel issues, inspect the affected PNG and context. Near-black, near-white, or default grey may indicate an unintended frame, while a frozen-frame alert needs comparison against the states' expected motion or variation.
- Record `domainAssessment.hitboxBasis` as `hitbox_overlay` when the current capture context confirms an overlay, or `visual_only` otherwise. With `visual_only`, `hitboxAlignment` must be 7 or lower. Name the hit regions or moments for which greater confidence requires a recapture.
- Use native PNGs to inspect details and contact sheets to compare coverage. Use movie evidence to judge temporal details such as a delayed cue, short active window, or state transition. See [headless testing and capture](../../game-headless-testing-and-capture/SKILL.md).

## Close findings across rounds

Use the staged `openFindings` list. Include one `findingResolutions` entry per `findingId` so each finding has an explicit disposition in this round.

| Status | Required evidence or note | Handling |
| --- | --- | --- |
| `resolved` | `evidenceRef` to a current capture, recording, or applicable verification result that demonstrates the fix. | Retest the affected state and the relevant regression case. |
| `waived` | `note` documenting the reason and the scope or decision supporting it. | Keep the waiver traceable in the delivery review. |
| `still_open` | Explain remaining work or evidence in `note`. | Findings above suggestion severity block approval until closed. |

Example entries for the review payload, including manual `godot_verify(check="submit_review")` via its `review` object.

```json
{
  "findingResolutions": [
    { "findingId": "hud_retry_clips", "status": "resolved", "evidenceRef": "round-2/retry-small.png" },
    { "findingId": "extra_camera_angle", "status": "waived", "note": "The approved slice uses one fixed camera." },
    { "findingId": "hazard_contact", "status": "still_open", "note": "The active-edge overlay is still missing." }
  ]
}
```

## Review handoff

1. Identify the workspace revision, target viewport, and covered gameplay states.
2. Attach the five scores, hitbox basis, and relevant machine-check findings.
3. Cite a target ID, evidence, and actionable retest for each issue. Include all prior-round dispositions alongside any new issues.
4. Record the verdict allowed by the evidence and policy. Use current approved evidence for the slice receipt.
