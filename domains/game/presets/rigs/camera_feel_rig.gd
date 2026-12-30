extends Node
# SPDX-License-Identifier: MIT

@export var camera_2d: Camera2D
@export var camera_3d: Camera3D
@export_range(0.0, 64.0) var max_offset_2d: float = 12.0
@export_range(0.0, 1.0) var max_offset_3d: float = 0.08
@export var reduce_motion: bool = false:
	set(value):
		reduce_motion = value
		if value:
			_stop_shake()

var _shake_remaining: float = 0.0
var _shake_duration: float = 0.0
var _shake_strength: float = 0.0
var _random: RandomNumberGenerator = RandomNumberGenerator.new()
var _shake_camera_2d: Camera2D
var _shake_camera_3d: Camera3D
var _offset_2d: Vector2 = Vector2.ZERO
var _offset_3d: Vector2 = Vector2.ZERO
var _hitstop_generation: int = 0
var _hitstop_deadline_ms: int = 0
var _hitstop_active: bool = false
var _previous_time_scale: float = 1.0
var _applied_time_scale: float = 1.0


func shake(strength: float = 1.0, duration: float = 0.18) -> void:
	_stop_shake()
	if reduce_motion or duration <= 0.0 or strength <= 0.0:
		return
	_shake_strength = clampf(strength, 0.0, 1.0)
	_shake_duration = minf(duration, 1.0)
	_shake_remaining = _shake_duration
	_shake_camera_2d = camera_2d
	_shake_camera_3d = camera_3d


# Use one hitstop owner per scene because Engine.time_scale is global.
func hitstop(duration: float = 0.06, time_scale: float = 0.1) -> void:
	if not is_inside_tree() or duration <= 0.0:
		return
	if not _hitstop_active:
		_previous_time_scale = Engine.time_scale
		_hitstop_active = true
	_applied_time_scale = minf(_previous_time_scale, clampf(time_scale, 0.01, 1.0))
	Engine.time_scale = _applied_time_scale
	var now_ms: int = Time.get_ticks_msec()
	_hitstop_deadline_ms = maxi(_hitstop_deadline_ms, now_ms + ceili(minf(duration, 0.5) * 1000.0))
	_hitstop_generation += 1
	var generation: int = _hitstop_generation
	var remaining: float = float(_hitstop_deadline_ms - now_ms) / 1000.0
	await get_tree().create_timer(remaining, true, false, true).timeout
	if generation == _hitstop_generation:
		_restore_time_scale()


func _process(delta: float) -> void:
	if _shake_remaining <= 0.0:
		return
	_remove_camera_offsets()
	_shake_remaining = maxf(0.0, _shake_remaining - delta)
	var magnitude: float = _shake_strength * (_shake_remaining / _shake_duration)
	var direction: Vector2 = Vector2.from_angle(_random.randf_range(0.0, TAU)) * magnitude
	if is_instance_valid(_shake_camera_2d):
		_offset_2d = direction * clampf(max_offset_2d, 0.0, 64.0)
		_shake_camera_2d.offset += _offset_2d
	if is_instance_valid(_shake_camera_3d):
		_offset_3d = direction * clampf(max_offset_3d, 0.0, 1.0)
		_shake_camera_3d.h_offset += _offset_3d.x
		_shake_camera_3d.v_offset += _offset_3d.y
	if _shake_remaining <= 0.0:
		_stop_shake()


func _remove_camera_offsets() -> void:
	if is_instance_valid(_shake_camera_2d):
		_shake_camera_2d.offset -= _offset_2d
	if is_instance_valid(_shake_camera_3d):
		_shake_camera_3d.h_offset -= _offset_3d.x
		_shake_camera_3d.v_offset -= _offset_3d.y
	_offset_2d = Vector2.ZERO
	_offset_3d = Vector2.ZERO


func _stop_shake() -> void:
	_remove_camera_offsets()
	_shake_remaining = 0.0
	_shake_camera_2d = null
	_shake_camera_3d = null


func _restore_time_scale() -> void:
	if _hitstop_active and is_equal_approx(Engine.time_scale, _applied_time_scale):
		Engine.time_scale = _previous_time_scale
	_hitstop_active = false
	_hitstop_deadline_ms = 0


func _exit_tree() -> void:
	_stop_shake()
	_hitstop_generation += 1
	_restore_time_scale()
