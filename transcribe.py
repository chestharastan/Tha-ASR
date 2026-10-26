"""Khmer / English speech-to-text with the exported int8 model (CPU only, any length).

  python transcribe.py audio.wav                  # auto-detect Khmer or English
  python transcribe.py audio.mp3 --lang km        # force Khmer
  python transcribe.py --mic --seconds 8          # record from microphone, then transcribe
"""
import argparse
import subprocess
from pathlib import Path

import numpy as np
from faster_whisper import WhisperModel

DEFAULT_MODEL = Path(__file__).parent / "models" / "export" / "whisper-small-km-en-v2-int8"


def load_audio(path):
    """Any audio/video file -> 16 kHz mono float32, with ffmpeg (faster-whisper's own decoder breaks on PyAV 19)."""
    p = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
                       capture_output=True)
    if p.returncode:
        raise SystemExit(f"ffmpeg could not read {path}: {p.stderr.decode(errors='replace').strip()}")
    return np.frombuffer(p.stdout, np.int16).astype(np.float32) / 32768


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio", nargs="?", help="audio/video file (anything ffmpeg can read)")
    ap.add_argument("--model", default=str(DEFAULT_MODEL))
    ap.add_argument("--lang", choices=["km", "en"], default=None, help="omit to auto-detect")
    ap.add_argument("--beam", type=int, default=5, help="1 = fastest, 5 = most accurate")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--mic", action="store_true")
    ap.add_argument("--seconds", type=float, default=8)
    args = ap.parse_args()

    if args.mic:
        import sounddevice as sd  # pip install sounddevice
        print(f"Recording {args.seconds:.0f}s ...")
        audio = sd.rec(int(args.seconds * 16000), samplerate=16000, channels=1, dtype="float32")
        sd.wait()
        audio = audio[:, 0]
    elif args.audio:
        audio = load_audio(args.audio)
    else:
        ap.error("give an audio file or --mic")

    model = WhisperModel(args.model, device="cpu", compute_type="int8", cpu_threads=args.threads)
    segments, info = model.transcribe(
        audio,
        language=args.lang,
        task="transcribe",
        beam_size=args.beam,
        vad_filter=True,  # Silero VAD drops non-speech (noise-only) stretches before decoding
        vad_parameters={"min_silence_duration_ms": 500},
        condition_on_previous_text=False,  # avoids repetition loops on noisy audio
        no_speech_threshold=0.6,
    )
    if args.lang is None:
        print(f"[language: {info.language} ({info.language_probability:.0%})]")
    for s in segments:
        print(f"[{s.start:6.1f}s -> {s.end:6.1f}s] {s.text.strip()}")


if __name__ == "__main__":
    main()
