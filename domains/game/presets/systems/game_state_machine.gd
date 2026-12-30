extends Node
# SPDX-License-Identifier: MIT

enum State { BOOT, PLAY, PAUSE, WIN, FAIL, RETRY }

signal state_changed(previous_state: State, current_state: State)
signal reset_requested

var current_state: State:
	get:
		return _current_state

var _current_state: State = State.BOOT
var _dispatching: bool = false


func transition_to(state: State) -> bool:
	if _dispatching or not _can_transition(state):
		return false
	_dispatching = true
	_set_state(state)
	_dispatching = false
	return true


# Reset handlers run synchronously while RETRY is active, before PLAY resumes.
func reset_game() -> bool:
	if _dispatching:
		return false
	_dispatching = true
	if _current_state != State.RETRY:
		_set_state(State.RETRY)
	reset_requested.emit()
	_set_state(State.PLAY)
	_dispatching = false
	return true


func _can_transition(state: State) -> bool:
	match _current_state:
		State.BOOT, State.RETRY:
			return state == State.PLAY
		State.PLAY:
			return state == State.PAUSE or state == State.WIN or state == State.FAIL or state == State.RETRY
		State.PAUSE:
			return state == State.PLAY or state == State.RETRY
		State.WIN, State.FAIL:
			return state == State.RETRY
	return false


func _set_state(state: State) -> void:
	var previous: State = _current_state
	_current_state = state
	state_changed.emit(previous, current_state)
