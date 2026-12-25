#!/usr/bin/env python3
"""
VideoCreator Local ASR CLI (faster-whisper -> @remotion/captions JSON).

Produces word-level caption JSON compatible with `@remotion/captions`
(`{ text, startMs, endMs, timestampMs, confidence }[]`).
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Transcribe audio into word-level @remotion/captions JSON using faster-whisper."
    )
    parser.add_argument("--version", action="store_true", help="Print faster-whisper version and exit.")
    parser.add_argument("--input", "-i", type=str, help="Input audio/video file path.")
    parser.add_argument("--output", "-o", type=str, help="Output JSON path (prints to stdout if omitted).")
    parser.add_argument(
        "--model",
        default="base",
        help="Whisper model size or local path (tiny, base, small, medium, large-v3). Default: base",
    )
    parser.add_argument(
        "--language",
        default=None,
        help="Optional ISO language code (e.g. zh, en). Auto-detected if omitted.",
    )
    parser.add_argument("--device", default="auto", help="Device: auto, cpu, cuda. Default: auto")
    parser.add_argument(
        "--compute-type",
        default="int8",
        help="CTranslate2 compute type (int8, float16, float32). Default: int8",
    )
    parser.add_argument(
        "--vad-filter",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Enable or disable Silero VAD filter (--vad-filter / --no-vad-filter; enabled by default).",
    )
    parser.add_argument(
        "--separate-vocals",
        action="store_true",
        default=False,
        help="Opt-in vocal separation using local demucs CLI if installed on PATH. Never downloads models automatically.",
    )
    parser.add_argument(
        "--music-mode",
        action="store_true",
        default=False,
        help="Relax VAD filtering for sung vocals with background music and emit music-mode guidance warnings.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        import faster_whisper  # type: ignore
    except ImportError as exc:
        sys.stderr.write(
            f"faster-whisper is not installed ({exc}). Install with: uv pip install --system faster-whisper\n"
        )
        return 1

    if args.version:
        version = getattr(faster_whisper, "__version__", "installed")
        sys.stdout.write(f"faster-whisper {version}\n")
        return 0

    if not args.input:
        sys.stderr.write("Missing required --input <audio_path>.\n")
        return 2

    input_path = Path(args.input).resolve()
    if not input_path.is_file():
        sys.stderr.write(f"Input file not found: {input_path}\n")
        return 2

    warnings: list[str] = []
    transcribe_input = input_path
    temp_demucs_dir: Path | None = None
    if args.separate_vocals:
        import shutil
        import subprocess
        import tempfile

        demucs_bin = shutil.which("demucs")
        if not demucs_bin:
            warnings.append(
                "Requested --separate-vocals, but 'demucs' is not installed on PATH. Proceeding on mixed audio; prefer importing .lrc/.srt lyrics via audio_manage(action='import_lyrics')."
            )
        else:
            temp_demucs_dir = Path(tempfile.mkdtemp(prefix="vc-demucs-"))
            try:
                proc = subprocess.run(
                    [demucs_bin, "--two-stems=vocals", "-o", str(temp_demucs_dir), str(input_path)],
                    capture_output=True,
                    text=True,
                    timeout=300,
                    check=False,
                )
                vocals_matches = list(temp_demucs_dir.rglob("vocals.wav"))
                if proc.returncode == 0 and vocals_matches:
                    transcribe_input = vocals_matches[0]
                else:
                    warnings.append(
                        f"demucs vocal separation did not produce vocals.wav (exit {proc.returncode}); falling back to mixed audio."
                    )
            except Exception as exc:
                warnings.append(f"demucs vocal separation failed ({exc}); falling back to mixed audio.")

    effective_vad = False if args.music_mode else args.vad_filter
    if args.music_mode and str(args.model).lower() in {"tiny", "base"}:
        warnings.append(
            f"music_mode enabled with Whisper '{args.model}' model: accuracy on vocal music with BGM is limited. Prefer audio_manage(action='import_lyrics') with .lrc/.srt or a larger model ('small'/'medium') with vocal separation."
        )

    model = faster_whisper.WhisperModel(
        args.model,
        device=args.device,
        compute_type=args.compute_type,
    )
    try:
        segments, info = model.transcribe(
            str(transcribe_input),
            language=args.language,
            word_timestamps=True,
            vad_filter=effective_vad,
        )

        captions: list[dict[str, object]] = []
        segment_records: list[dict[str, object]] = []

        for seg in segments:
            seg_start_ms = max(0, int(round(seg.start * 1000)))
            seg_end_ms = max(seg_start_ms + 1, int(round(seg.end * 1000)))
            segment_records.append(
                {
                    "text": seg.text.strip(),
                    "startMs": seg_start_ms,
                    "endMs": seg_end_ms,
                }
            )
            words = getattr(seg, "words", None) or []
            if words:
                for idx, word in enumerate(words):
                    w_start = max(0, int(round(word.start * 1000)))
                    w_end = max(w_start + 1, int(round(word.end * 1000)))
                    raw_text = word.word
                    text = raw_text if (idx > 0 or raw_text.startswith(" ")) else raw_text.lstrip()
                    captions.append(
                        {
                            "text": text,
                            "startMs": w_start,
                            "endMs": w_end,
                            "timestampMs": int(round((w_start + w_end) / 2)),
                            "confidence": round(float(getattr(word, "probability", 1.0)), 4),
                        }
                    )
            elif seg.text.strip():
                captions.append(
                    {
                        "text": seg.text.strip(),
                        "startMs": seg_start_ms,
                        "endMs": seg_end_ms,
                        "timestampMs": int(round((seg_start_ms + seg_end_ms) / 2)),
                        "confidence": 1.0,
                    }
                )
    finally:
        if temp_demucs_dir is not None:
            import shutil

            shutil.rmtree(temp_demucs_dir, ignore_errors=True)

    duration_sec = round(float(getattr(info, "duration", 0.0)), 3)
    avg_conf = (
        sum(float(c["confidence"]) for c in captions) / len(captions) if captions else 0.0
    )
    sparse_output = duration_sec >= 8.0 and len(captions) <= max(4, int(duration_sec / 6.0))
    if (str(args.model).lower() in {"tiny", "base"} and (avg_conf < 0.5 or sparse_output)) or (
        captions and avg_conf < 0.4
    ):
        warnings.append(
            f"Low ASR confidence ({avg_conf:.2f}) or sparse tokens ({len(captions)} in {duration_sec:.1f}s). For songs/BGM, Whisper '{args.model}' degrades sharply; import .lrc/.srt via audio_manage(action='import_lyrics') or use 'small'/'medium' with --separate-vocals."
        )

    payload = {
        "ok": True,
        "engine": "faster-whisper",
        "model": args.model,
        "language": getattr(info, "language", args.language),
        "languageProbability": round(float(getattr(info, "language_probability", 1.0)), 4),
        "durationSec": duration_sec,
        "averageConfidence": round(avg_conf, 4),
        "musicMode": bool(args.music_mode),
        "vocalsSeparated": transcribe_input != input_path,
        "warnings": warnings,
        "captions": captions,
        "segments": segment_records,
    }

    serialized = json.dumps(payload, ensure_ascii=False, indent=2)
    if args.output:
        out_path = Path(args.output).resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(serialized + "\n", encoding="utf-8")
        sys.stdout.write(
            json.dumps(
                {
                    "ok": True,
                    "outputPath": str(out_path),
                    "captionCount": len(captions),
                    "warnings": warnings,
                },
                ensure_ascii=False,
            )
            + "\n"
        )
    else:
        sys.stdout.write(serialized + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
