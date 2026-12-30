extends CharacterBody3D
# SPDX-License-Identifier: MIT

@export var movement_camera: Camera3D
@export var move_speed: float = 6.0
@export var acceleration: float = 32.0
@export var gravity: float = 19.6
@export var jump_speed: float = 6.0
@export var coyote_time: float = 0.10

var _coyote_remaining: float = 0.0


func _physics_process(delta: float) -> void:
	var input_direction: Vector2 = Input.get_vector(
		_resolve_action(&"move_left", &"ui_left"),
		_resolve_action(&"move_right", &"ui_right"),
		_resolve_action(&"move_up", &"ui_up"),
		_resolve_action(&"move_down", &"ui_down")
	)
	var forward: Vector3 = _movement_forward()
	var right: Vector3 = forward.cross(Vector3.UP)
	var target: Vector3 = (right * input_direction.x - forward * input_direction.y) * move_speed
	var horizontal: Vector2 = Vector2(velocity.x, velocity.z).move_toward(
		Vector2(target.x, target.z), maxf(0.0, acceleration) * delta
	)
	velocity.x = horizontal.x
	velocity.z = horizontal.y

	var grounded: bool = is_on_floor()
	if grounded:
		_coyote_remaining = maxf(0.0, coyote_time)
	else:
		velocity.y -= gravity * delta
	var jump_action: StringName = _resolve_action(&"action_jump", &"ui_accept")
	if Input.is_action_just_pressed(jump_action) and (grounded or _coyote_remaining > 0.0):
		velocity.y = jump_speed
		_coyote_remaining = 0.0
	move_and_slide()
	if not grounded:
		_coyote_remaining = maxf(0.0, _coyote_remaining - delta)


func _movement_forward() -> Vector3:
	var camera: Camera3D = movement_camera
	if not is_instance_valid(camera):
		camera = get_viewport().get_camera_3d()
	if not is_instance_valid(camera):
		return Vector3.FORWARD
	var forward: Vector3 = -camera.global_transform.basis.z
	forward.y = 0.0
	if forward.is_zero_approx():
		var right: Vector3 = camera.global_transform.basis.x
		right.y = 0.0
		forward = Vector3.UP.cross(right)
	return forward.normalized() if not forward.is_zero_approx() else Vector3.FORWARD


func _resolve_action(preferred: StringName, fallback: StringName) -> StringName:
	return preferred if InputMap.has_action(preferred) else fallback
