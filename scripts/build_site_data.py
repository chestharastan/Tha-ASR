"""Build the demo clips for the project website (docs/).

Reads the saved per-clip outputs of an evaluation run (the `*.jsonl` files `scripts/evaluate.py` writes), picks
clips at fixed quantiles of per-clip error (so the page shows a spread from perfect to bad, not only the best), and
writes
  docs/audio/<id>.mp3          the recordings (re-encoded to small mono mp3)
  docs/assets/demo-data.js     transcripts, marked differences, error rates and waveform peaks

Only FLEURS recordings (CC BY 4.0) are used as audio. The code-switch test set is synthetic speech, so its sentences
are shown as text only.

    python scripts/build_site_data.py --root ~/audio_text --run results/eval-v2-clean \
        --model-prefix models__whisper-small-km-en-v2__final
"""
import argparse
import json
import re
import subprocess
import sys
import unicodedata
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import cer_norm, clean_text, en_norm, read_jsonl  # noqa: E402

SEV = {"ok": 0, "d": 1}
KM_BASE = range(0x1780, 0x17B4)
KM_MARK = set(range(0x17B4, 0x17D2)) | {0x17D3, 0x17DD}
COENG = 0x17D2
ZW = {0x200B, 0x200C, 0x200D}


def edit_ops(a, b):
    """Levenshtein alignment of two sequences. Returns ops [(kind, i, j)], kind in match/sub/del/ins.
    del = item of `a` missing from `b`; ins = extra item in `b`."""
    n, m = len(a), len(b)
    d = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n + 1):
        d[i][0] = i
    for j in range(m + 1):
        d[0][j] = j
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            d[i][j] = min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] != b[j - 1]))
    ops, i, j = [], n, m
    while i or j:
        if i and j and d[i][j] == d[i - 1][j - 1] + (a[i - 1] != b[j - 1]):
            ops.append(("match" if a[i - 1] == b[j - 1] else "sub", i - 1, j - 1))
            i, j = i - 1, j - 1
        elif i and d[i][j] == d[i - 1][j] + 1:
            ops.append(("del", i - 1, None))
            i -= 1
        else:
            ops.append(("ins", None, j - 1))
            j -= 1
    return ops[::-1], d[n][m]


def khmer_clusters(s):
    """Split text into display units that must not be cut apart (consonant + subscripts + vowel signs)."""
    out = []
    for idx, ch in enumerate(s):
        cp = ord(ch)
        attach = bool(out) and (
            cp in KM_MARK or cp == COENG or cp in ZW or unicodedata.combining(ch)
            or (ord(s[idx - 1]) == COENG and cp in KM_BASE)
        )
        if attach:
            out[-1].append(idx)
        else:
            out.append([idx])
    return out


def segments(text, flags):
    """Merge consecutive display units with the same flag into [text, flag] pairs; flag 1 = differs."""
    segs = []
    for unit in khmer_clusters(text):
        f = max(flags[i] for i in unit)
        t = "".join(text[i] for i in unit)
        if segs and segs[-1][1] == f:
            segs[-1][0] += t
        else:
            segs.append([t, f])
    return segs


def km_diff(ref, hyp):
    """Character-level alignment on the scored characters (spaces and punctuation are not scored)."""
    ref, hyp = clean_text(ref), clean_text(hyp)
    scored = lambda s: [i for i, c in enumerate(s) if cer_norm(c)]  # noqa: E731
    ri, hi = scored(ref), scored(hyp)
    ops, dist = edit_ops([ref[i] for i in ri], [hyp[i] for i in hi])
    rf, hf = [0] * len(ref), [0] * len(hyp)
    for kind, i, j in ops:
        if kind in ("sub", "del"):
            rf[ri[i]] = 1
        if kind in ("sub", "ins"):
            hf[hi[j]] = 1
    return {"cer": 100 * dist / max(1, len(ri)), "ref": segments(ref, rf), "hyp": segments(hyp, hf)}


def en_diff(ref, hyp):
    ref, hyp = clean_text(ref), clean_text(hyp)
    rt, ht = ref.split(" "), hyp.split(" ")
    rk = [en_norm(t) for t in rt]
    hk = [en_norm(t) for t in ht]
    rs = [i for i, k in enumerate(rk) if k]
    hs = [i for i, k in enumerate(hk) if k]
    ops, dist = edit_ops([rk[i] for i in rs], [hk[i] for i in hs])
    rf, hf = [0] * len(rt), [0] * len(ht)
    for kind, i, j in ops:
        if kind in ("sub", "del"):
            rf[rs[i]] = 1
        if kind in ("sub", "ins"):
            hf[hs[j]] = 1

    def join(tokens, flags):
        segs = []
        for t, f in zip(tokens, flags):
            t += " "
            if segs and segs[-1][1] == f:
                segs[-1][0] += t
            else:
                segs.append([t, f])
        if segs:
            segs[-1][0] = segs[-1][0].rstrip()
        return segs

    return {"wer": 100 * dist / max(1, len(rs)), "ref": join(rt, rf), "hyp": join(ht, hf)}


def pick(rows, key, quantiles):
    rows = sorted(rows, key=lambda r: (r[key], r["path"]))
    chosen, used = [], set()
    for q in quantiles:
        k = min(len(rows) - 1, int(q * len(rows)))
        while k < len(rows) - 1 and rows[k]["path"] in used:
            k += 1
        used.add(rows[k]["path"])
        chosen.append(rows[k])
    return chosen


def encode_and_peaks(src, dst, bars=96):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(src), "-map_metadata", "-1", "-ac", "1", "-ar", "16000",
                    "-c:a", "libmp3lame", "-b:a", "40k", str(dst)], check=True)
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(src), "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
                         check=True, capture_output=True).stdout
    x = np.abs(np.frombuffer(raw, dtype=np.float32))
    edges = np.linspace(0, len(x), bars + 1).astype(int)
    p = np.array([np.percentile(x[a:b], 90) if b > a else 0 for a, b in zip(edges[:-1], edges[1:])])
    p = np.clip(p / max(np.percentile(p, 98), 1e-6), 0.04, 1.0)
    return [int(round(v * 100)) for v in p], len(x) / 16000


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True, help="project folder that holds data/ and results/")
    ap.add_argument("--run", default="results/eval-v2-clean")
    ap.add_argument("--model-prefix", default="models__whisper-small-km-en-v2__final")
    ap.add_argument("--site", default=str(Path(__file__).resolve().parent.parent / "docs"))
    args = ap.parse_args()
    root, site = Path(args.root).expanduser(), Path(args.site)
    (site / "audio").mkdir(parents=True, exist_ok=True)
    (site / "assets").mkdir(parents=True, exist_ok=True)

    def load(name):
        rows = read_jsonl(root / args.run / f"{args.model_prefix}__{name}__clean.jsonl")
        dur = {r["path"]: r["duration"] for r in read_jsonl(root / "data/processed" / f"{name}.jsonl")}
        for r in rows:
            r["duration"] = dur.get(r["path"], 0)
        return rows

    clips = []

    def add(rows, lang, diff_fn, key, quantiles):
        seen, pool = set(), []
        for r in rows:
            k = en_norm(r["ref"]) if lang == "en" else cer_norm(r["ref"])
            if k in seen or not (5 <= r["duration"] <= 13):
                continue
            seen.add(k)
            d = diff_fn(r["ref"], r["hyp"])
            pool.append({**r, **d})
        for r in pick(pool, key, quantiles):
            cid = f"{lang}-{len([c for c in clips if c['lang'] == lang]) + 1}"
            peaks, dur = encode_and_peaks(root / r["path"], site / "audio" / f"{cid}.mp3")
            clips.append({"id": cid, "lang": lang, "source": "FLEURS", "dur": round(dur, 1),
                          "metric": "WER" if lang == "en" else "CER", "err": round(r[key], 1),
                          "ref": r["ref"], "hyp": r["hyp"], "peaks": peaks})

    add(load("test_fleurs_km"), "km", km_diff, "cer", [0.10, 0.30, 0.50, 0.70, 0.88])
    # English: many clips are perfect, so choose spread over the whole sorted list
    add(load("test_fleurs_en"), "en", en_diff, "wer", [0.25, 0.62, 0.90])

    # code-switch sentences: text only (the audio is synthetic speech)
    cs_rows = []
    for r in load("test_codeswitch"):
        if not (30 <= len(r["ref"]) <= 95) or not re.search(r"[A-Za-z]{3,}", r["ref"]):
            continue
        cs_rows.append({**r, **km_diff(r["ref"], r["hyp"])})
    mixed = []
    for r in pick(cs_rows, "cer", [0.30, 0.55, 0.72, 0.88]):
        mixed.append({"err": round(r["cer"], 1), "ref": r["ref"], "hyp": r["hyp"]})

    # keep the demo text compact: segments only carry what the page draws
    out = {"clips": clips, "mixed": mixed}
    js = "window.THA_DEMO = " + json.dumps(out, ensure_ascii=False, separators=(",", ":")) + ";\n"
    (site / "assets" / "demo-data.js").write_text(js, encoding="utf-8")
    for c in clips:
        print(f"{c['id']:6s} {c['dur']:5.1f}s  {c['metric']} {c['err']:5.1f}  {''.join(t for t, _ in c['hyp'])[:70]}")
    print(len(mixed), "mixed-language sentences;", len(js) // 1024, "KB of data")


if __name__ == "__main__":
    main()
