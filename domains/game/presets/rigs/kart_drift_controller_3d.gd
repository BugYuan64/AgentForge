extends CharacterBody3D
class_name KartDriftController3D

## Free-heading 3D arcade kart controller with SOCD last-input-wins steering,
## drift charge mini-turbo, and smooth wall-slide damping (zero rail auto-turn).

@export var max_speed := 34.0
@export var boost_speed := 48.0
@export var accel := 22.0
@export var brake_decel := 32.0
@export var coast_drag := 6.5
@export var base_turn_rate := 1.85
@export var drift_turn_rate := 2.45
@export var drift_lateral_grip := 4.5
@export var normal_lateral_grip := 11.0
@export var drift_charge_threshold := 0.85
@export var nitro_duration := 1.4

var speed := 0.0
var heading := 0.0
var drift_dir := 0
var drift_charge := 0.0
var nitro_timer := 0.0
var _steer_stack: Array[int] = []

func _unhandled_input(event: InputEvent) -> void:
	if event.is_action_pressed("steer_left"):
		_steer_stack.erase(-1)
		_steer_stack.append(-1)
	elif event.is_action_released("steer_left"):
		_steer_stack.erase(-1)
	elif event.is_action_pressed("steer_right"):
		_steer_stack.erase(1)
		_steer_stack.append(1)
	elif event.is_action_released("steer_right"):
		_steer_stack.erase(1)

func get_socd_steer() -> float:
	if not _steer_stack.is_empty():
		return float(_steer_stack[-1])
	return Input.get_axis("steer_left", "steer_right")

func _physics_process(delta: float) -> void:
	var steer := get_socd_steer()
	var throttle := Input.get_action_strength("accel")
	var braking := Input.get_action_strength("brake")
	var drift_held := Input.is_action_pressed("drift")

	var target_max := boost_speed if nitro_timer > 0.0 else max_speed
	if nitro_timer > 0.0:
		nitro_timer = max(0.0, nitro_timer - delta)

	if throttle > 0.01:
		speed = move_toward(speed, target_max * throttle, accel * delta)
	elif braking > 0.01:
		speed = move_toward(speed, -8.0, brake_decel * delta)
	else:
		speed = move_toward(speed, 0.0, coast_drag * delta)

	if drift_held and speed > 10.0:
		if drift_dir == 0 and abs(steer) > 0.1:
			drift_dir = int(sign(steer))
		if drift_dir != 0:
			drift_charge += delta
	else:
		if drift_dir != 0 and drift_charge >= drift_charge_threshold:
			nitro_timer = max(nitro_timer, nitro_duration)
			speed = min(boost_speed, speed + 10.0)
		drift_dir = 0
		drift_charge = 0.0

	var speed_factor := clampf(abs(speed) / 14.0, 0.0, 1.0)
	var turn_rate := drift_turn_rate if drift_dir != 0 else base_turn_rate
	var effective_steer := steer if drift_dir == 0 else clampf(float(drift_dir) * 0.65 + steer * 0.55, -1.25, 1.25)
	heading -= effective_steer * turn_rate * speed_factor * delta
	rotation.y = heading

	var forward := -global_transform.basis.z
	var desired_vel := forward * speed
	var grip := drift_lateral_grip if drift_dir != 0 else normal_lateral_grip
	velocity.x = lerpf(velocity.x, desired_vel.x, clampf(grip * delta, 0.0, 1.0))
	velocity.z = lerpf(velocity.z, desired_vel.z, clampf(grip * delta, 0.0, 1.0))
	move_and_slide()
	if get_slide_collision_count() > 0:
		speed *= 0.92
