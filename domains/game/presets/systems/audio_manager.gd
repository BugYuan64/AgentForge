extends Node
# SPDX-License-Identifier: MIT

@export_range(1, 32) var max_voices: int = 8

var _bgm: AudioStreamPlayer
var _voices: Array[AudioStreamPlayer] = []
var _next_voice: int = 0


func _ready() -> void:
	_bgm = AudioStreamPlayer.new()
	add_child(_bgm)
	for _index in range(clampi(max_voices, 1, 32)):
		var voice: AudioStreamPlayer = AudioStreamPlayer.new()
		add_child(voice)
		_voices.append(voice)


func play_bgm(stream: AudioStream, volume_db: float = 0.0) -> void:
	if stream == null or not is_instance_valid(_bgm):
		return
	_bgm.volume_db = volume_db
	_bgm.bus = _resolve_bus(&"BGM")
	if _bgm.stream == stream and _bgm.playing:
		return
	_bgm.stream = stream
	_bgm.play()


func stop_bgm() -> void:
	if is_instance_valid(_bgm):
		_bgm.stop()


func play_sfx(stream: AudioStream, volume_db: float = 0.0) -> void:
	_play_voice(stream, &"SFX", volume_db)


func play_ui(stream: AudioStream, volume_db: float = 0.0) -> void:
	_play_voice(stream, &"UI", volume_db)


func _play_voice(stream: AudioStream, bus_name: StringName, volume_db: float) -> void:
	if stream == null or _voices.is_empty():
		return
	var chosen: int = _next_voice
	for offset in range(_voices.size()):
		var index: int = (_next_voice + offset) % _voices.size()
		if not _voices[index].playing:
			chosen = index
			break
	_next_voice = (chosen + 1) % _voices.size()
	var voice: AudioStreamPlayer = _voices[chosen]
	voice.stop()
	voice.bus = _resolve_bus(bus_name)
	voice.volume_db = volume_db
	voice.stream = stream
	voice.play()


func _resolve_bus(preferred: StringName) -> StringName:
	return preferred if AudioServer.get_bus_index(preferred) >= 0 else &"Master"
