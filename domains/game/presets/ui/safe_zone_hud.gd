extends CanvasLayer
# SPDX-License-Identifier: MIT

signal pause_requested
signal resume_requested
signal retry_requested

@onready var _score_label: Label = %ScoreLabel
@onready var _health_label: Label = %HealthLabel
@onready var _state_label: Label = %StateLabel
@onready var _prompt_label: Label = %PromptLabel
@onready var _overlay: Control = %Overlay
@onready var _overlay_label: Label = %OverlayLabel
@onready var _pause_button: Button = %PauseButton
@onready var _resume_button: Button = %ResumeButton
@onready var _retry_button: Button = %RetryButton


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	_pause_button.pressed.connect(_request_pause)
	_resume_button.pressed.connect(_request_resume)
	_retry_button.pressed.connect(_request_retry)


func set_score(score: int) -> void:
	_score_label.text = "Score: %d" % score


func set_health(current_health: int, max_health: int) -> void:
	_health_label.text = "HP: %d / %d" % [current_health, max_health]


func set_prompt(prompt: String) -> void:
	_prompt_label.text = prompt


func set_state(state_name: StringName) -> void:
	var state: String = String(state_name).to_upper()
	_state_label.text = state.capitalize()
	var paused: bool = state == "PAUSE"
	_overlay.visible = paused or state == "WIN" or state == "FAIL"
	_pause_button.visible = state == "PLAY"
	_resume_button.visible = paused
	if _overlay.visible:
		_overlay_label.text = _state_label.text
		if paused:
			_resume_button.grab_focus()
		else:
			_retry_button.grab_focus()


func _request_pause() -> void:
	pause_requested.emit()


func _request_resume() -> void:
	resume_requested.emit()


func _request_retry() -> void:
	retry_requested.emit()
