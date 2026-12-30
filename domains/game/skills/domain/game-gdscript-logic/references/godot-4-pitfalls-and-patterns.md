# Godot 4 Pitfalls and Patterns

Use the installed Godot 4.x version and the manifest's timing, controls, and simulation requirements. These patterns support any art direction.

## Foundation before parallel authoring

| Shared interface | Define in Stage 1 | Verify before consumers start |
| --- | --- | --- |
| InputMap in `project.godot` | Stable action IDs, device bindings, and deadzones | Every action called in a script is declared and has the brief's bindings. |
| `default_bus_layout.tres` | Bus names and routing for the requested audio channels | Each referenced bus exists and routes to the expected parent. |
| `event_bus.gd` | Autoload name and signals, with payload types and emission points | Listeners connect once and receive exactly one cue per committed event. |
| `game_state_machine.gd` | State IDs, legal transitions, and reset rules | Win, fail, and retry have defined entry conditions and clear transient state. |
| Collision layers and masks | Purpose, owner, and known interactions for each layer | Bodies and areas detect only the intended categories and interactions. |

Give `worker:game_world_architect` ownership of the shared files. The dependent workers use the agreed names and types and request a foundation change when an interface needs to move.

## Common Godot 4 issues

| Area | Pattern | Regression to exercise |
| --- | --- | --- |
| Character motion | Set a `CharacterBody2D` or `CharacterBody3D` velocity and call its parameterless `move_and_slide()` in `_physics_process(delta)`. Apply `delta` to acceleration or timers in seconds. | Compare travel, jumps, and landing at supported render FPS. |
| Floor state | Read `is_on_floor()` in relation to the most recent `move_and_slide()`. Store previous grounded state explicitly for transitions. | Step off a ledge, land, and retest near the coyote-time boundary. |
| Physics callbacks | When changing a collision shape or altering the tree during a physics query, defer the change when required, such as with `set_deferred("disabled", true)`. | Trigger two overlapping hit signals in one tick and confirm single damage. |
| Area detection | Align masks and layers and verify monitoring flags and signal choice. Let the physics step observe the overlap. | Start both inside and outside the trigger and exercise re-entry. |
| Scene lifecycle | Resolve scene dependencies at `_ready()` or inject them. Make deferred work resilient to a freed or replaced scene. | Retry while a delayed cue, spawn, or transition is pending. |
| Types and resources | Type values from `Dictionary` or JSON when inference would yield `Variant`. Check `res://` case, resource types, and autoload names. | Import in a clean candidate and parse dependent scripts together. |
| Shared resources | Mark mutable resources local to the scene or duplicate where required before per-instance edits. | Change one actor's state and confirm peers keep their own values. |
| Pause and time scale | Specify which nodes or timers run during pause or hitstop. Restore timing and clear buffered input on transitions. | Pause mid-action, resume, fail, and retry without stuck controls. |
| Signals | Subscribe once per owning instance and make scene reload lifecycles explicit for long-lived emitters. | Reload the scene twice and exercise one event for duplicate reactions. |

## Smoke repair and integrated tests

1. Stage the worker output over the project workspace context. Preserve `project.godot`, registered autoloads, and referenced scenes/assets when diagnosing a script parse failure.
2. Keep the `godot_author(action="author_batch")` default Godot smoke repair enabled. It checks staged scripts with `--check-only` and runs headless import/boot for foundation and resource-bearing tasks when Godot is available.
3. Inspect the first actionable diagnostic and fix the owner of the broken reference. Retest the file and the dependent scene after correcting it.
4. On the integrated revision, run lint and headless import, then execute logic assertions through `headless_check` with `testScript` or `batch_check`. Test input actions, state transitions, damage cooldown, and reset where relevant.
5. Capture rendering, HUD, visible collision alignment, and real-time feedback in a graphical session. Use [headless testing and capture](../../game-headless-testing-and-capture/SKILL.md) for the handoff.

## Escalate decisions with drafts intact

Use the worker task's `output/` boundary. If the manifest leaves an implementation-blocking decision open, add `output/needs-input.json` alongside safe partial work. The minimum payload names the unresolved decision and supplies a stable question ID.

```json
{
  "status": "needs_input",
  "summary": "Retry behavior requires a checkpoint decision.",
  "blockingQuestions": [
    {
      "id": "retry_checkpoint",
      "question": "Does retry restore the last checkpoint or restart the scene?",
      "options": ["Restore checkpoint", "Restart scene"]
    }
  ],
  "partialArtifacts": ["output/game_state_machine.gd"]
}
```

Resume the affected task with its returned `resumeWorkDir` as `resumeFromWorkDir` and a `resolvedAnswers` string map keyed by question ID. Inspect restored output and rerun the checks that apply to the finished implementation.
