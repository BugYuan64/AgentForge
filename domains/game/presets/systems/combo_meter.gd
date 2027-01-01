# SPDX-License-Identifier: MIT
class_name ComboMeter
extends Node

signal combo_updated(count: int, multiplier: int, pitch_scale: float)
signal combo_dropped(peak_count: int)

@export var base_decay_sec: float = 2.0
@export var min_decay_sec: float = 0.75
@export var max_multiplier: int = 8
@export var step_per_tier: int = 5
@export var decay_tighten_per_tier: float = 0.1

var _count: int = 0
var _time_left_sec: float = 0.0


func register_hit(base_points: int = 100) -> Dictionary:
	_count += 1
	var tier: int = _get_tier()
	var minimum_window: float = maxf(0.0, min_decay_sec)
	var base_window: float = maxf(minimum_window, base_decay_sec)
	_time_left_sec = maxf(minimum_window, base_window - tier * maxf(0.0, decay_tighten_per_tier))
	var state: Dictionary = get_snapshot()
	state["awarded_points"] = maxi(0, base_points) * (1 + tier)
	combo_updated.emit(_count, 1 + tier, 1.0 + tier * 0.08)
	return state


# Call from gameplay time so pausing does not spend the combo window.
func step_decay(delta: float) -> void:
	if _count == 0 or not is_finite(delta) or delta <= 0.0:
		return
	_time_left_sec -= delta
	if _time_left_sec <= 0.0:
		reset()


func reset() -> void:
	var peak_count: int = _count
	_count = 0
	_time_left_sec = 0.0
	if peak_count > 0:
		combo_dropped.emit(peak_count)


func get_snapshot() -> Dictionary:
	var tier: int = _get_tier()
	return {
		"count": _count,
		"multiplier": 1 + tier,
		"tier": tier,
		"pitch_scale": 1.0 + tier * 0.08,
		"time_left_sec": _time_left_sec,
	}


func _get_tier() -> int:
	var hits_per_tier: int = maxi(1, step_per_tier)
	return clampi(floori(float(_count) / hits_per_tier), 0, maxi(0, max_multiplier - 1))
