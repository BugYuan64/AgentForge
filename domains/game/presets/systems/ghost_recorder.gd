# SPDX-License-Identifier: MIT
class_name GhostRecorder
extends Node

@export var sample_interval_sec: float = 0.05
@export var max_samples: int = 6000
@export var prefer_highest_progress: bool = false

var _samples: Array[Dictionary] = []
var _latest: Dictionary = {}
var _peak_progress: float = 0.0
var _best: Array[Dictionary] = []
var _best_duration_sec: float = 0.0
var _best_progress: float = 0.0
var _best_completed: bool = false


func begin_run() -> void:
	_samples = []
	_latest = {}
	_peak_progress = 0.0


# Record elapsed run time and normalized course progress. The caller owns the ghost visual.
func record_sample(time_sec: float, pos: Vector3, yaw: float, progress: float = 0.0) -> void:
	if not is_finite(time_sec) or time_sec < 0.0 or not pos.is_finite() or not is_finite(yaw) or not is_finite(progress):
		return
	if not _latest.is_empty() and time_sec <= float(_latest["t"]):
		return
	var ratio: float = clampf(progress, 0.0, 1.0)
	_latest = {"t": time_sec, "position": pos, "yaw": yaw, "progress": ratio}
	_peak_progress = maxf(_peak_progress, ratio)
	# Reserve a slot for the final pose, even if it falls between sample ticks.
	if _samples.is_empty() or (
		_samples.size() < maxi(1, max_samples) - 1
		and time_sec - float(_samples.back()["t"]) + 0.000000001 >= maxf(0.0, sample_interval_sec)
	):
		_samples.append(_latest)


func finish_run(completed: bool = true) -> bool:
	if _latest.is_empty():
		return false
	var duration_sec: float = _latest["t"]
	var progress: float = _peak_progress
	if max_samples <= 1:
		_samples.clear()
		_samples.append(_latest)
	elif float(_samples.back()["t"]) < duration_sec:
		_samples.append(_latest)
	var run: Array[Dictionary] = _samples
	begin_run()
	if not prefer_highest_progress and not completed:
		return false
	if has_best_run():
		if prefer_highest_progress and progress != _best_progress:
			if progress < _best_progress:
				return false
		elif completed != _best_completed:
			if not completed:
				return false
		elif duration_sec >= _best_duration_sec:
			return false
	_best = run
	_best_duration_sec = duration_sec
	_best_progress = progress
	_best_completed = completed
	return true


func sample_best_at(time_sec: float) -> Dictionary:
	if not has_best_run() or not is_finite(time_sec):
		return {}
	var low: int = 0
	var high: int = _best.size() - 1
	if time_sec <= float(_best[low]["t"]):
		return _best[low].duplicate()
	if time_sec >= float(_best[high]["t"]):
		return _best[high].duplicate()
	while high - low > 1:
		var mid: int = low + ((high - low) >> 1)
		if float(_best[mid]["t"]) <= time_sec:
			low = mid
		else:
			high = mid
	var a: Dictionary = _best[low]
	var b: Dictionary = _best[high]
	var from_pos: Vector3 = a["position"]
	var ratio: float = inverse_lerp(float(a["t"]), float(b["t"]), time_sec)
	return {
		"t": time_sec,
		"position": from_pos.lerp(b["position"], ratio),
		"yaw": lerp_angle(float(a["yaw"]), float(b["yaw"]), ratio),
		"progress": lerpf(float(a["progress"]), float(b["progress"]), ratio),
	}


# Positive means behind the best run's first crossing. NAN means no comparable sample.
func compute_time_delta(current_time_sec: float, current_progress: float) -> float:
	if not has_best_run() or not is_finite(current_time_sec) or not is_finite(current_progress):
		return NAN
	var target: float = clampf(current_progress, 0.0, 1.0)
	if target <= float(_best[0]["progress"]):
		return current_time_sec - float(_best[0]["t"])
	for index in range(1, _best.size()):
		var b: Dictionary = _best[index]
		if float(b["progress"]) < target:
			continue
		var a: Dictionary = _best[index - 1]
		var ratio: float = inverse_lerp(float(a["progress"]), float(b["progress"]), target)
		return current_time_sec - lerpf(float(a["t"]), float(b["t"]), ratio)
	return NAN


func has_best_run() -> bool:
	return not _best.is_empty()
