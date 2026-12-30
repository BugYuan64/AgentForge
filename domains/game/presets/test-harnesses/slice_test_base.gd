extends SceneTree
# SPDX-License-Identifier: MIT

## Extend this script from a headless slice test and call finish_tests() when done.
var _check_count: int = 0
var _failure_count: int = 0


func assert_eq(actual: Variant, expected: Variant, message: String = "Values differ") -> void:
	_check_count += 1
	if typeof(actual) != typeof(expected) or actual != expected:
		_fail("%s (expected %s, got %s)" % [message, str(expected), str(actual)])


func assert_true(condition: bool, message: String = "Expected true") -> void:
	_check_count += 1
	if not condition:
		_fail(message)


func wait_physics_frames(frame_count: int = 1) -> void:
	if frame_count <= 0:
		return
	for _index in range(frame_count):
		await physics_frame
	# The signal precedes node physics callbacks. Sample results after they complete.
	await create_timer(0.0, true, true).timeout


func press_action_frames(action: StringName, frame_count: int = 1) -> void:
	if not InputMap.has_action(action):
		_fail("Missing input action: %s" % action)
		return
	if frame_count <= 0:
		return
	Input.action_press(action)
	await wait_physics_frames(frame_count)
	Input.action_release(action)


func finish_tests() -> void:
	print("Slice tests: %d checks, %d failures" % [_check_count, _failure_count])
	quit(0 if _failure_count == 0 else 1)


func _fail(message: String) -> void:
	_failure_count += 1
	push_error(message)
