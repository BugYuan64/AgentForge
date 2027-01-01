# SPDX-License-Identifier: MIT
class_name InstantRetryTracker
extends Node

signal near_miss_recorded(progress_ratio: float, best_ratio: float)
signal instant_retry_completed(attempt: int, duration_ms: int)

@export var max_retry_budget_ms: int = 1000

var _attempt: int = 0
var _progress: float = 0.0
var _best_progress: float = 0.0
var _best_before_attempt: float = 0.0
var _last_fail_progress: float = 0.0
var _near_miss_ratio: float = 0.0
var _last_retry_duration_ms: int = -1
var _attempt_started_at_ms: int = -1
var _failed_at_ms: int = -1
var _resetting: bool = false


func begin_attempt() -> void:
	if not _resetting:
		_start_attempt(Time.get_ticks_msec())


func update_progress(ratio: float) -> void:
	if _resetting or _failed_at_ms >= 0:
		return
	_progress = clampf(ratio, 0.0, 1.0) if is_finite(ratio) else 0.0
	_best_progress = maxf(_progress, _best_progress)


func record_failure(progress_ratio: float) -> Dictionary:
	if _resetting or _failed_at_ms >= 0:
		return get_snapshot()
	update_progress(progress_ratio)
	_failed_at_ms = Time.get_ticks_msec()
	_last_fail_progress = _progress
	# On a first attempt, the finish line is the comparison target.
	var comparison: float = _best_before_attempt if _best_before_attempt > 0.0 else 1.0
	_near_miss_ratio = minf(1.0, _progress / comparison)
	var state: Dictionary = get_snapshot()
	near_miss_recorded.emit(_last_fail_progress, _best_progress)
	return state


# The callable restores gameplay synchronously before the new attempt begins.
func trigger_instant_retry(reset_callable: Callable) -> Dictionary:
	if _resetting or not reset_callable.is_valid():
		return get_snapshot()
	var requested_at_ms: int = Time.get_ticks_msec()
	var measured_from_ms: int = _failed_at_ms if _failed_at_ms >= 0 else requested_at_ms
	_resetting = true
	reset_callable.call()
	var finished_at_ms: int = Time.get_ticks_msec()
	_last_retry_duration_ms = finished_at_ms - measured_from_ms
	_start_attempt(finished_at_ms)
	var state: Dictionary = get_snapshot()
	instant_retry_completed.emit(_attempt, _last_retry_duration_ms)
	_resetting = false
	return state


func get_snapshot() -> Dictionary:
	return {
		"attempt": _attempt,
		"progress": _progress,
		"best_progress": _best_progress,
		"last_fail_progress": _last_fail_progress,
		"near_miss_ratio": _near_miss_ratio,
		"last_retry_duration_ms": _last_retry_duration_ms if _last_retry_duration_ms >= 0 else null,
		"within_retry_budget": _last_retry_duration_ms < max_retry_budget_ms if _last_retry_duration_ms >= 0 else null,
		"attempt_started_at_ms": _attempt_started_at_ms if _attempt_started_at_ms >= 0 else null,
	}


func _start_attempt(now_ms: int) -> void:
	_attempt += 1
	_progress = 0.0
	_best_before_attempt = _best_progress
	_attempt_started_at_ms = now_ms
	_failed_at_ms = -1
