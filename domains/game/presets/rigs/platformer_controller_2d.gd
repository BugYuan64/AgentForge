extends CharacterBody2D
# SPDX-License-Identifier: MIT

@export var move_speed: float = 220.0
@export var horizontal_acceleration: float = 1800.0
@export var gravity: float = 1250.0
@export var max_fall_speed: float = 700.0
@export var jump_speed: float = 440.0
@export_range(0.0, 1.0) var jump_release_multiplier: float = 0.45
@export var coyote_time: float = 0.10
@export var jump_buffer_time: float = 0.12

var _coyote_remaining: float = 0.0
var _jump_buffer_remaining: float = 0.0
var _jump_rising: bool = false


func _physics_process(delta: float) -> void:
	var grounded: bool = is_on_floor()
	if grounded:
		_coyote_remaining = maxf(0.0, coyote_time)
		_jump_rising = false
	else:
		velocity.y = minf(velocity.y + gravity * delta, max_fall_speed)

	var left: StringName = _resolve_action(&"move_left", &"ui_left")
	var right: StringName = _resolve_action(&"move_right", &"ui_right")
	var axis: float = Input.get_axis(left, right)
	velocity.x = move_toward(velocity.x, axis * move_speed, horizontal_acceleration * delta)

	var jump: StringName = _resolve_action(&"action_jump", &"ui_accept")
	var jump_pressed: bool = Input.is_action_just_pressed(jump)
	if jump_pressed:
		_jump_buffer_remaining = maxf(0.0, jump_buffer_time)
	if (jump_pressed or _jump_buffer_remaining > 0.0) and (grounded or _coyote_remaining > 0.0):
		velocity.y = -jump_speed
		_jump_buffer_remaining = 0.0
		_coyote_remaining = 0.0
		_jump_rising = true
	if _jump_rising and not Input.is_action_pressed(jump):
		if velocity.y < 0.0:
			velocity.y *= jump_release_multiplier
		_jump_rising = false

	move_and_slide()
	if not grounded:
		_coyote_remaining = maxf(0.0, _coyote_remaining - delta)
	_jump_buffer_remaining = maxf(0.0, _jump_buffer_remaining - delta)


func _resolve_action(preferred: StringName, fallback: StringName) -> StringName:
	return preferred if InputMap.has_action(preferred) else fallback
