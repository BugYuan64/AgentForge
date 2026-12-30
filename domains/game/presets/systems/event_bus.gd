extends Node
# SPDX-License-Identifier: MIT

## Add as an autoload or as a scene-local node to share gameplay notifications.
@warning_ignore("unused_signal")
signal state_changed(previous_state: StringName, current_state: StringName)
@warning_ignore("unused_signal")
signal score_changed(score: int)
@warning_ignore("unused_signal")
signal health_changed(current_health: int, max_health: int)
@warning_ignore("unused_signal")
signal damage_taken(amount: int)
@warning_ignore("unused_signal")
signal victory_reached
@warning_ignore("unused_signal")
signal game_over_reached
@warning_ignore("unused_signal")
signal reset_requested
@warning_ignore("unused_signal")
signal sfx_requested(cue: StringName)
