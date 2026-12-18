#!/usr/bin/env python3
"""Synthesize offline Kokoro narration and sample-aligned phrase captions."""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import wave
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
LOCAL_ROOTS = (REPO_ROOT / ".local", REPO_ROOT / ".local" / "atelier")
MODEL_FILES = ("model.onnx", "voices.bin", "tokens.txt")
VOICE_ALIASES = {
    "zh-female-warm": 47,
    "zh-female-clear": 45,
    "zh-female-gentle": 46,
    "zh-male-steady": 50,
    "zh-male-deep": 52,
    "en-female-heart": 0,
    "en-male-adam": 11,
}
CLAUSE_PUNCTUATION = "，。！？；,!?;"
CLAUSE_BOUNDARY = re.compile(
    rf"(?<=[{CLAUSE_PUNCTUATION}])(?![{CLAUSE_PUNCTUATION}])|(?<=\.)(?=\s)|(?<=\n)"
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--probe", action="store_true", help="Check readiness without loading the model.")
    mode.add_argument("--list-voices", action="store_true", help="Print voice aliases and speaker IDs.")
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument("--sherpa-lib", type=Path, help="Directory containing the sherpa_onnx package.")
    parser.add_argument("--text")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--voice", default="zh-female-warm")
    parser.add_argument("--speed", type=float, default=1.0)
    parser.add_argument("--lang", default="zh")
    parser.add_argument("--captions-output", type=Path)
    parser.add_argument("--threads", type=int, default=4)
    args = parser.parse_args()
    if not (args.probe or args.list_voices):
        if not args.text or not args.text.strip() or args.output is None:
            parser.error("synthesis requires non-empty --text and an --output WAV path")
        if not math.isfinite(args.speed) or args.speed <= 0:
            parser.error("--speed must be positive and finite")
        if args.threads < 1:
            parser.error("--threads must be positive")
        if args.captions_output and args.output.resolve() == args.captions_output.resolve():
            parser.error("--output and --captions-output must use different paths")
    return args


def find_model_dir(override: Path | None) -> Path:
    configured = override or os.environ.get("KOKORO_MODEL_DIR")
    if configured:
        model_dir = Path(configured).expanduser().resolve()
        missing = [name for name in MODEL_FILES if not (model_dir / name).is_file()]
        if missing:
            raise FileNotFoundError(f"Kokoro model directory {model_dir} is missing: {', '.join(missing)}")
        return model_dir
    candidates = [root / "kokoro-multi-lang-v1_1" for root in LOCAL_ROOTS]
    for model_dir in candidates:
        if all((model_dir / name).is_file() for name in MODEL_FILES):
            return model_dir
    searched = ", ".join(str(candidate) for candidate in candidates)
    raise FileNotFoundError(
        f"Kokoro model files ({', '.join(MODEL_FILES)}) not found in {searched}. "
        "Set --model-dir or KOKORO_MODEL_DIR."
    )


def load_sherpa(override: Path | None):
    configured = override or os.environ.get("KOKORO_SHERPA_LIB")
    if configured:
        lib_dir = Path(configured).expanduser().resolve()
        if not (lib_dir / "sherpa_onnx").is_dir():
            raise FileNotFoundError(f"sherpa_onnx package not found in {lib_dir}")
        sys.path.insert(0, str(lib_dir))
    else:
        candidates = [root / "voice-lib" for root in LOCAL_ROOTS]
        sys.path[:0] = [str(lib_dir) for lib_dir in candidates if (lib_dir / "sherpa_onnx").is_dir()]
    try:
        import sherpa_onnx
    except (ImportError, OSError) as exc:
        raise RuntimeError(f"Could not import sherpa_onnx. Check --sherpa-lib or KOKORO_SHERPA_LIB: {exc}") from exc
    return sherpa_onnx


def voice_id(voice: str) -> int:
    if voice in VOICE_ALIASES:
        return VOICE_ALIASES[voice]
    if re.fullmatch(r"[0-9]+", voice):
        return int(voice)
    raise ValueError(f"Unknown Kokoro voice {voice!r}. Use --list-voices or supply a speaker ID.")


def create_engine(sherpa, model_dir: Path, lang: str, threads: int):
    kokoro = sherpa.OfflineTtsKokoroModelConfig(
        model=str(model_dir / "model.onnx"),
        voices=str(model_dir / "voices.bin"),
        tokens=str(model_dir / "tokens.txt"),
        lexicon=",".join(str(model_dir / f"lexicon-{locale}.txt") for locale in ("zh", "us-en")),
        data_dir=str(model_dir / "espeak-ng-data"),
        dict_dir=str(model_dir / "dict"),
        lang=lang,
    )
    config = sherpa.OfflineTtsConfig(
        model=sherpa.OfflineTtsModelConfig(kokoro=kokoro, num_threads=threads, provider="cpu")
    )
    if not config.validate():
        raise RuntimeError(f"Invalid Kokoro model configuration in {model_dir}")
    return sherpa.OfflineTts(config)


def trim_silence(samples, sample_rate: int, np):
    active = np.flatnonzero(np.abs(samples) > 0.008)
    if not active.size:
        raise RuntimeError("Kokoro produced a silent phrase")
    start = max(0, int(active[0]) - round(0.020 * sample_rate))
    end = int(active[-1]) + 1 + round(0.030 * sample_rate)
    trimmed = samples[start:end].copy()
    fade = min(round(0.005 * sample_rate), len(trimmed) // 2)
    if fade:
        ramp = np.linspace(0, 1, fade, dtype=np.float32)
        trimmed[:fade] *= ramp
        trimmed[-fade:] *= ramp[::-1]
    return trimmed


def synthesize(args: argparse.Namespace, sherpa, model_dir: Path) -> None:
    import numpy as np

    sid = voice_id(args.voice)
    phrases = [part for part in CLAUSE_BOUNDARY.split(args.text) if any(ch.isalnum() for ch in part)]
    if not phrases:
        raise ValueError("--text contains no speakable phrases")
    engine = create_engine(sherpa, model_dir, args.lang, args.threads)
    if sid >= engine.num_speakers:
        raise ValueError(f"Speaker ID {sid} is outside 0–{engine.num_speakers - 1}")

    sample_rate = engine.sample_rate
    pieces = []
    captions = []
    cursor = 0
    for index, part in enumerate(phrases):
        phrase = part.strip()
        generated = engine.generate(phrase, sid=sid, speed=args.speed)
        samples = trim_silence(np.asarray(generated.samples, dtype=np.float32), sample_rate, np)
        start_ms = cursor * 1000 / sample_rate
        cursor += len(samples)
        end_ms = cursor * 1000 / sample_rate
        captions.append({
            "text": f" {phrase}" if index and part[0].isspace() else phrase,
            "startMs": start_ms,
            "endMs": end_ms,
            "timestampMs": (start_ms + end_ms) / 2,
            "confidence": 1,
        })
        pieces.append(samples)
        if index + 1 < len(phrases):
            pause_seconds = 0.20 if part.endswith("\n") or phrase[-1] in "。！？.!?" else 0.12
            pause_samples = round(pause_seconds * sample_rate)
            pieces.append(np.zeros(pause_samples, dtype=np.float32))
            cursor += pause_samples

    audio = np.concatenate(pieces)
    pcm = np.rint(np.clip(audio, -1, 1) * 32767).astype("<i2")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(args.output), "wb") as wav:
        wav.setparams((1, 2, sample_rate, 0, "NONE", "not compressed"))
        wav.writeframes(pcm.tobytes())
    if args.captions_output:
        args.captions_output.parent.mkdir(parents=True, exist_ok=True)
        args.captions_output.write_text(
            json.dumps({"captions": captions}, ensure_ascii=False) + "\n", encoding="utf-8"
        )


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    args = parse_args()
    if args.list_voices:
        print(json.dumps(VOICE_ALIASES))
        return 0
    if args.probe:
        try:
            model_dir = find_model_dir(args.model_dir)
            load_sherpa(args.sherpa_lib)
        except Exception as exc:
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
            return 1
        print(json.dumps({"ok": True, "modelDir": str(model_dir), "voices": list(VOICE_ALIASES)}, ensure_ascii=False))
        return 0
    try:
        model_dir = find_model_dir(args.model_dir)
        synthesize(args, load_sherpa(args.sherpa_lib), model_dir)
    except (ImportError, OSError, RuntimeError, ValueError) as exc:
        print(f"Kokoro TTS: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
