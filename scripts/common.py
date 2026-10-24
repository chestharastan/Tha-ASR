"""Shared helpers: text normalisation, metrics, audio IO and noise mixing."""
import json
import re
import unicodedata
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
RAW = DATA / "raw"
PROC = DATA / "processed"
SR = 16000

KHMER_RE = re.compile(r"[ក-៿᧠-᧿]")
ZERO_WIDTH = dict.fromkeys(map(ord, "​‌‍⁠﻿"), None)
# Khmer + ASCII punctuation that should not count toward CER
PUNCT_RE = re.compile(r"[។-៚ៜ\s!\"#$%&'()*+,\-./:;<=>?@\[\\\]^_`{|}~«»“”‘’…]")


def clean_text(text: str) -> str:
    """Normalise a transcript used as a training target."""
    text = unicodedata.normalize("NFC", str(text)).translate(ZERO_WIDTH)
    return re.sub(r"\s+", " ", text).strip()


def is_khmer(text: str) -> bool:
    return bool(KHMER_RE.search(text))


def cer_norm(text: str) -> str:
    """Khmer has no reliable word spacing, so CER ignores spaces and punctuation."""
    return PUNCT_RE.sub("", clean_text(text))


def en_norm(text: str) -> str:
    text = clean_text(text).lower()
    text = re.sub(r"[^a-z0-9' ]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def read_jsonl(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(l) for l in f if l.strip()]


def write_jsonl(path, rows):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def load_audio(path) -> np.ndarray:
    path = ROOT / path  # manifests store paths relative to the project root
    wav, sr = sf.read(path, dtype="float32", always_2d=True)
    wav = wav.mean(axis=1)
    assert sr == SR, f"{path}: expected {SR} Hz, got {sr}"
    return wav


# ---------------------------------------------------------------- noise
# DEMAND environments are split so the noisy *test* condition uses noise the
# model never saw: NPARK and DLIVING are test-only, and for the shared
# environments training uses the first 70% of each recording, testing the rest.
NOISE_TRAIN_ENVS = ["PCAFETER", "STRAFFIC", "TBUS", "OOFFICE", "DKITCHEN"]
NOISE_TEST_ONLY_ENVS = ["NPARK", "DLIVING"]


def load_noise_bank(split: str) -> list:
    out = []
    for env in NOISE_TRAIN_ENVS + NOISE_TEST_ONLY_ENVS:
        f = RAW / "demand" / env / "ch01.wav"
        if not f.exists():
            continue
        wav = load_audio(f)
        cut = int(len(wav) * 0.7)
        if env in NOISE_TEST_ONLY_ENVS:
            if split == "test":
                out.append(wav)
        else:
            out.append(wav[:cut] if split == "train" else wav[cut:])
    return out


def mix_at_snr(speech: np.ndarray, noise: np.ndarray, snr_db: float, rng) -> np.ndarray:
    if len(noise) < len(speech):
        noise = np.tile(noise, int(np.ceil(len(speech) / len(noise))))
    start = rng.integers(0, len(noise) - len(speech) + 1)
    noise = noise[start:start + len(speech)]
    ps = np.mean(speech ** 2) + 1e-10
    pn = np.mean(noise ** 2) + 1e-10
    mixed = speech + noise * np.sqrt(ps / (pn * 10 ** (snr_db / 10)))
    peak = np.abs(mixed).max()
    return (mixed / peak * 0.95 if peak > 1 else mixed).astype(np.float32)
