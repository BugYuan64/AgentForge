extends Node
# SPDX-License-Identifier: MIT

signal capture_state_entered(state_name: String)

var capture_state: String = ""


## Connect this signal to the fixture code that places the scene in a capture state.
func _vc_enter_state(state_name: String) -> void:
	capture_state = state_name
	capture_state_entered.emit(state_name)
