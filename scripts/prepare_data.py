"""Convert every raw dataset into 16 kHz mono FLAC + JSONL manifests.

Outputs (data/processed):
  audio/<source>/<id>.flac
  train.jsonl  dev.jsonl
  test_fleurs_km.jsonl  test_fleurs_en.jsonl  test_khm_asr_open.jsonl
Each row: {"path", "text", "lang", "duration", "source"}

Any training utterance whose transcript also appears in a test set is dropped,
so test scores are not inflated by leakage between the aggregated corpora.
"""
import argparse
import csv
import hashlib
import io
import re
import sys
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import librosa
import numpy as np
import pyarrow.parquet as pq
import soundfile as sf

sys.path.insert(0, str(Path(__file__).parent))
from common import PROC, RAW, ROOT, SR, cer_norm, clean_text, write_jsonl  # noqa: E402

MIN_DUR, MAX_DUR = 0.5, 30.0  # Whisper's encoder window is 30 s
TEXT_COLS = ("raw_transcription", "sentence", "transcription", "text", "transcript")
KH = "\u1780-\u17FF"
KH_GAP = re.compile(f"(?<=[{KH}]) +(?=[{KH}])")


def target_text(text: str) -> str:
    """Clean text; word-segmented corpora (a space after every word) are converted to
    natural Khmer spacing so every source teaches the same output style."""
    text = clean_text(text)
    khmer_chars = len(re.findall(f"[{KH}]", text))
    if khmer_chars and text.count(" ") / khmer_chars > 0.12:
        text = KH_GAP.sub("", text)
    return text


def to_16k(wav: np.ndarray, sr: int) -> np.ndarray:
    if wav.ndim == 2:
        wav = wav.mean(axis=1)
    if sr != SR:
        wav = librosa.resample(wav, orig_sr=sr, target_sr=SR, res_type="soxr_hq")
    return wav.astype(np.float32)


def save(wav: np.ndarray, out: Path) -> float:
    out.parent.mkdir(parents=True, exist_ok=True)
    peak = np.abs(wav).max()
    if peak > 1.0:
        wav = wav / peak * 0.99
    sf.write(out, wav, SR, format="FLAC")
    return len(wav) / SR


# ------------------------------------------------------------ parquet sources
def _parquet_job(args):
    pfile, source, split = args
    pf = pq.ParquetFile(pfile)
    cols = pf.schema_arrow.names
    tcol = next(c for c in TEXT_COLS if c in cols)
    acol = "audio"
    rows, skipped = [], Counter()
    records = (rec for batch in pf.iter_batches(batch_size=32, columns=[acol, tcol])
               for rec in batch.to_pylist())
    for rec in records:
        text = target_text(rec[tcol] or "")
        audio = rec[acol]
        if not text or not audio or not audio.get("bytes"):
            skipped["empty"] += 1
            continue
        try:
            wav, sr = sf.read(io.BytesIO(audio["bytes"]), dtype="float32")
        except Exception:
            try:
                wav, sr = librosa.load(io.BytesIO(audio["bytes"]), sr=None, mono=True)
            except Exception:
                skipped["decode"] += 1
                continue
        wav = to_16k(wav, sr)
        dur = len(wav) / SR
        if not MIN_DUR <= dur <= MAX_DUR:
            skipped["duration"] += 1
            continue
        uid = hashlib.md5(audio["bytes"]).hexdigest()[:16]
        out = PROC / "audio" / source / f"{uid}.flac"
        if not out.exists():
            save(wav, out)
        rows.append(dict(path=str(out.relative_to(ROOT)), text=text, lang="km", duration=round(dur, 2),
                         source=source, split=split))
    return pfile.name, rows, skipped


def parquet_source(repo_dir: str, source: str, pool):
    jobs = []
    for p in sorted((RAW / repo_dir).rglob("*.parquet")):
        split = "test" if p.name.startswith("test") else "train"
        jobs.append((p, source, split))
    rows = []
    for name, r, skipped in pool.map(_parquet_job, jobs):
        print(f"  {source}/{name}: kept {len(r)}, skipped {dict(skipped)}", flush=True)
        rows += r
    return rows


# ------------------------------------------------------------ fleurs
def _wav_job(args):
    src, out, text, lang, source, split = args
    if not out.exists():
        wav, sr = sf.read(src, dtype="float32")
        dur = save(to_16k(wav, sr), out)
    else:
        dur = sf.info(out).duration
    if not MIN_DUR <= dur <= MAX_DUR:
        return None
    return dict(path=str(out.relative_to(ROOT)), text=text, lang=lang, duration=round(dur, 2),
                source=source, split=split)


def fleurs(lang_dir: str, lang: str, pool):
    base = RAW / "google__fleurs" / "data" / lang_dir
    jobs = []
    for split in ("train", "dev", "test"):
        tsv = base / f"{split}.tsv"
        if not tsv.exists():
            continue
        wavs = {p.name: p for p in (base / "audio" / split).rglob("*.wav")}
        with open(tsv, encoding="utf-8") as f:
            for row in csv.reader(f, delimiter="\t", quoting=csv.QUOTE_NONE):
                fname, raw_text = row[1], row[2]
                if fname not in wavs:
                    continue
                out = PROC / "audio" / f"fleurs_{lang}" / split / fname.replace(".wav", ".flac")
                jobs.append((wavs[fname], out, target_text(raw_text) if lang == "km" else clean_text(raw_text), lang, f"fleurs_{lang}", split))
    rows = [r for r in pool.map(_wav_job, jobs, chunksize=32) if r]
    print(f"  fleurs_{lang}: {Counter(r['split'] for r in rows)}", flush=True)
    return rows


def openslr42(pool):
    base = RAW / "openslr__SLR42" / "km_kh_male"
    index = base / "line_index.tsv"
    if not index.exists():
        print("  openslr SLR42 missing, skipping")
        return []
    jobs = []
    with open(index, encoding="utf-8") as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if len(parts) < 2:
                continue
            uid, text = parts[0].strip(), parts[-1]
            wav = base / "wavs" / f"{uid}.wav"
            if wav.exists():
                jobs.append((wav, PROC / "audio" / "openslr42" / f"{uid}.flac",
                             target_text(text), "km", "openslr42", "train"))
    rows = [r for r in pool.map(_wav_job, jobs, chunksize=32) if r]
    print(f"  openslr42: {len(rows)}", flush=True)
    return rows


# ------------------------------------------------------------ main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--only", nargs="*", help="limit to these sources (debug)")
    args = ap.parse_args()

    sources = {
        "fleurs_km": lambda p: fleurs("km_kh", "km", p),
        "fleurs_en": lambda p: fleurs("en_us", "en", p),
        "mpwt": lambda p: parquet_source("seanghay__khmer_mpwt_speech", "mpwt", p),
        "grkpp": lambda p: parquet_source("seanghay__khmer_grkpp_speech", "grkpp", p),
        "km_speech_corpus": lambda p: parquet_source("seanghay__km-speech-corpus", "km_speech_corpus", p),
        "khm_asr_open": lambda p: parquet_source("rinabuoy__khm-asr-open", "khm_asr_open", p),
        "openslr42": openslr42,
    }
    rows = []
    with ProcessPoolExecutor(args.workers) as pool:
        for name, fn in sources.items():
            if args.only and name not in args.only:
                continue
            print(f"[{name}]", flush=True)
            rows += fn(pool)

    tests = {
        "test_fleurs_km": [r for r in rows if r["source"] == "fleurs_km" and r["split"] == "test"],
        "test_fleurs_en": [r for r in rows if r["source"] == "fleurs_en" and r["split"] == "test"],
        "test_khm_asr_open": [r for r in rows if r["source"] == "khm_asr_open" and r["split"] == "test"],
    }
    dev = [r for r in rows if r["split"] == "dev"]
    held_out = {cer_norm(r["text"]) for split in list(tests.values()) + [dev] for r in split}

    train, seen, dropped = [], set(), Counter()
    for r in rows:
        if r["split"] != "train":
            continue
        key = cer_norm(r["text"])
        if key in held_out:
            dropped["overlaps_eval"] += 1
            continue
        dup = (key, round(r["duration"], 1))
        if dup in seen:  # same utterance re-packaged by several corpora
            dropped["duplicate"] += 1
            continue
        seen.add(dup)
        train.append(r)

    # an aggregated corpus's test split may itself be FLEURS test: report overlap
    km_test_texts = {cer_norm(r["text"]) for r in tests["test_fleurs_km"]}
    ov = sum(cer_norm(r["text"]) in km_test_texts for r in tests["test_khm_asr_open"])
    print(f"khm_asr_open test rows whose text is in FLEURS km test: {ov}/{len(tests['test_khm_asr_open'])}")

    for name, split in tests.items():
        write_jsonl(PROC / f"{name}.jsonl", split)
    write_jsonl(PROC / "dev.jsonl", dev)
    write_jsonl(PROC / "train.jsonl", train)

    hours = defaultdict(float)
    for r in train:
        hours[r["source"]] += r["duration"] / 3600
    print(f"dropped from train: {dict(dropped)}")
    print("train hours by source:", {k: round(v, 1) for k, v in sorted(hours.items())})
    print(f"train: {len(train)} utts, {sum(hours.values()):.1f} h | dev {len(dev)} | "
          + " | ".join(f"{k} {len(v)}" for k, v in tests.items()))


if __name__ == "__main__":
    main()
