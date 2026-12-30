extends Node
# SPDX-License-Identifier: MIT

const MIX_RATE: float = 22050.0

@export_range(0.0, 1.0) var gain: float = 0.25
@export var bus_name: StringName = &"SFX"

var _player: AudioStreamPlayer
var _playback: AudioStreamGeneratorPlayback
var _buffer_capacity: int = 0
var _samples_written: int = 0
var _sample_count: int = 0
var _start_hz: float = 0.0
var _end_hz: float = 0.0
var _noise_mix: float = 0.0
var _phase: float = 0.0
var _random: RandomNumberGenerator = RandomNumberGenerator.new()


func _ready() -> void:
	var generator: AudioStreamGenerator = AudioStreamGenerator.new()
	generator.mix_rate = MIX_RATE
	generator.buffer_length = 0.1
	_player = AudioStreamPlayer.new()
	_player.stream = generator
	add_child(_player)
	set_process(false)


func play_cue(cue: StringName) -> void:
	if not is_instance_valid(_player):
		return
	# Each cue uses a single frequency sweep and an optional short noise transient.
	match cue:
		&"click":
			_set_sweep(0.045, 1050.0, 720.0, 0.1)
		&"jump":
			_set_sweep(0.14, 300.0, 780.0, 0.0)
		&"hit":
			_set_sweep(0.12, 175.0, 68.0, 0.55)
		&"score":
			_set_sweep(0.12, 620.0, 960.0, 0.0)
		&"win":
			_set_sweep(0.28, 440.0, 1040.0, 0.0)
		&"fail":
			_set_sweep(0.23, 360.0, 95.0, 0.18)
		_:
			return

	_player.stop()
	_player.bus = bus_name if AudioServer.get_bus_index(bus_name) >= 0 else &"Master"
	_player.play()
	_playback = _player.get_stream_playback() as AudioStreamGeneratorPlayback
	if _playback == null:
		_player.stop()
		set_process(false)
		return
	_buffer_capacity = _playback.get_frames_available()
	_samples_written = 0
	_phase = 0.0
	_fill_buffer()
	set_process(true)


func _process(_delta: float) -> void:
	if _samples_written < _sample_count:
		_fill_buffer()
	elif _playback.get_frames_available() >= _buffer_capacity:
		_player.stop()
		_playback = null
		set_process(false)


func _set_sweep(duration: float, start_hz: float, end_hz: float, noise_mix: float) -> void:
	_sample_count = maxi(1, roundi(duration * MIX_RATE))
	_start_hz = start_hz
	_end_hz = end_hz
	_noise_mix = noise_mix


func _fill_buffer() -> void:
	var writable: int = mini(_playback.get_frames_available(), _sample_count - _samples_written)
	for _index in range(writable):
		var progress: float = float(_samples_written) / float(_sample_count)
		var attack: float = minf(float(_samples_written) / (0.004 * MIX_RATE), 1.0)
		var decay: float = (1.0 - progress) * (1.0 - progress)
		var sample: float = lerpf(sin(_phase), _random.randf_range(-1.0, 1.0), _noise_mix)
		sample *= gain * attack * decay
		if not _playback.push_frame(Vector2(sample, sample)):
			break
		_phase += TAU * lerpf(_start_hz, _end_hz, progress) / MIX_RATE
		_samples_written += 1
