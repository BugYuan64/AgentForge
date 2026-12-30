# Vertical Slice Feasibility Matrix

Assess each proposal against the user's platform, controls, duration or scope, asset constraints, and requested look. Keep the chosen art direction and core player decision intact when reducing scope.

## Compare credible proposals

Use one row per requirement for each proposal. Record the smallest playable implementation, the dependency that could block it, and the proof that can be produced in the current environment.

| Dimension | Feasibility question | Acceptance evidence | Scope reduction to consider |
| --- | --- | --- | --- |
| Core loop | Can the player complete an action, see its consequence, and decide what to do next? | One repeatable cycle with clear cost, reward, and end condition. | Build one encounter or board layout around the same decision. |
| Controls | Are required bindings and devices available on the target? | Declared InputMap actions and a live run with each required input path. | Reduce optional actions while keeping promised input devices. |
| State and retry | Can all required transitions be reproduced? | Assert win, fail, and retry plus clean reset of resources, timers, and cue state. | Shorten progression before the final state while preserving the state rules. |
| Camera and HUD | Can the player see the decision area and read feedback at the target size? | Real captures of the densest state and smallest supported viewport. | Limit the density or size of the playable space. |
| Collision and feedback | Is contact consistent with the visible shape and timing? | Deterministic contact/near-miss logic and paired clean/overlay captures. | Reduce hazard variants while keeping the signature interaction. |
| Assets | Are required external assets available, importable, and approved for use? | Declared handoff dependencies and successful import of required assets. | Use scoped placeholders where the user allows them and identify them in the manifest. |
| Audio and response | Can timed feedback be heard, measured, and repeated? | Routed gameplay cues, timing evidence, and supported accessibility toggles. | Limit optional cue layers and keep feedback for core decisions. |
| Runtime and packaging | Are Godot, graphics, and target export templates available for the promised delivery? | Tool and graphics probes, live capture, and target export evidence when requested. | Confirm scope with the user when the required platform or verification is blocked. |

A proposal is ready for selection when its critical dependencies and acceptance evidence are explicit. Label missing dependencies as conditional and identify who or what resolves each one.

### Check the highest-risk mechanic first

Prototype a single input-to-consequence cycle when feasibility hinges on a new mechanic. Use representative collision geometry and timing. Record the observable result and carry that case forward as an acceptance check for the selected option.

## Stage the dependency graph

| Stage | Owner and contract | Exit evidence |
| --- | --- | --- |
| Scaffold | Brain registers the user's absolute `projectDir` and selects the approved slice scope. | Workspace loads and the manifest names the entry scene. |
| Stage 1 foundation | Assign `worker:game_world_architect` to shared InputMap, collision layers, `default_bus_layout.tres`, `event_bus.gd`, and `game_state_machine.gd`. | Shared interfaces are named, their dependents are identified, and import/boot findings are addressed. |
| Parallel authoring | Assign `worker:game_script_coder` and `worker:game_scene_coder` disjoint paths after shared interfaces and required assets are available. | Staged files pass applicable smoke checks and the integrated workspace lints. |
| Playable integration | Owners connect logic, camera, HUD, and feedback to the current scene revision. | Required interaction works from boot through completion and retry. |
| Review and export | Visual Reviewer reviews current real captures. Brain gates package delivery with the approved receipt and export readiness. | Findings have current evidence, the scorecard meets the floor, and any requested package is verified. |

In `architectureContract.modules` give each module a stable `moduleId`, one owner per `ownedPaths` entry, and explicit `dependsOn` edges. A worker blocked by a material choice returns `needs_input` with drafts preserved for resumption. Update the contract for dependent workers after the choice is made.

## Evidence budget for the selected slice

- Record at least one representative normal state and one peak-decision state, plus damage, fail, win, and retry when part of the loop. State how to reach each one and what should visibly change.
- Reserve a clean and collision-overlay pair for the most consequential hit or movement boundary. For a pointer-driven mechanic, define the hit target, coordinates or setup, and a near-miss case.
- Map import, parsing, and gameplay logic to headless checks. Map readability, HUD, hit alignment, and timing to live graphical captures. Document unavailable graphics and identify the states still needing capture.
- Record the requested platform and export mode up front. Require version-matched templates and an approved current slice before packaging, then validate the build or resource pack on the target where available.

## Handoff checklist

1. Describe the decision, action, feedback, and replay incentive in one repeatable loop.
2. List the win, fail, and reset rules, including numeric thresholds that affect play.
3. Record user-intent constraints, selected viewport and controls, asset dependencies, and optional feedback settings.
4. Carry acceptance scenarios and ownership into `game-design-manifest.json`.
5. Link the [domain orchestration workflow](../../game-domain-orchestration/SKILL.md) and [scorecard and redlines](../../game-visual-review-rubric/references/game-five-axis-scorecard-and-redlines.md) for implementation and review.
