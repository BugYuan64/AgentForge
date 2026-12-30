extends CharacterBody2D
# SPDX-License-Identifier: MIT

@export var move_speed: float = 240.0
@export var acceleration: float = 1600.0
@export var friction: float = 2000.0
@export var dash_enabled: bool = false
@export var dash_speed: float = 560.0
@export var dash_duration: float = 0.12
@export var dash_cooldown: float = 0.30

var _facing: Vector2 = Vector2.RIGHT
var _dash_direction: Vector2 = Vector2.RIGHT
var _dash_remaining: float = 0.0
var _cooldown_remaining: float = 0.0


func _ready() -> void:
	motion_mode = CharacterBody2D.MOTION_MODE_FLOATING


func _physics_process(delta: float) -> void:
	var direction: Vector2 = Input.get_vector(
		_resolve_action(&"move_left", &"ui_left"),
		_resolve_action(&"move_right", &"ui_right"),
		_resolve_action(&"move_up", &"ui_up"),
		_resolve_action(&"move_down", &"ui_down")
	)
	if not direction.is_zero_approx():
		_facing = direction.normalized()

	_cooldown_remaining = maxf(0.0, _cooldown_remaining - delta)
	var dash_action: StringName = _resolve_action(&"action_dash", &"ui_accept")
	if not dash_enabled:
		_dash_remaining = 0.0
	elif _dash_remaining <= 0.0 and _cooldown_remaining <= 0.0:
		if Input.is_action_just_pressed(dash_action):
			_dash_direction = _facing
			_dash_remaining = maxf(0.0, dash_duration)
			_cooldown_remaining = _dash_remaining + maxf(0.0, dash_cooldown)

	if _dash_remaining > 0.0:
		velocity = _dash_direction * dash_speed
		_dash_remaining = maxf(0.0, _dash_remaining - delta)
	else:
		var rate: float = friction if direction.is_zero_approx() else acceleration
		velocity = velocity.move_toward(direction * move_speed, maxf(0.0, rate) * delta)
	move_and_slide()


func _resolve_action(preferred: StringName, fallback: StringName) -> StringName:
	return preferred if InputMap.has_action(preferred) else fallback
