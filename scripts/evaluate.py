"""Evaluate a Whisper model on a manifest, clean and with held-out noise.

Khmer is scored with CER (spaces/punctuation ignored), English with WER.

  python scripts/evaluate.py --model PhanithLIM/whisper-base-aug-20-april-lightning-v1 \
      --manifest data/processed/test_fleurs_km.jsonl --conditions clean snr10 snr5
  python scripts/evaluate.py --backend ct2 --model models/export/ct2-int8 ...
"""
import argparse
import json
import sys
import time
from pathlib import Path

import jiwer
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from common import ROOT, cer_norm, en_norm, load_audio, load_noise_bank, mix_at_snr, read_jsonl  # noqa: E402


def make_input(rows, condition, noise_bank):
    """Deterministic: utterance i always gets the same noise clip and offset."""
    out = []
    for i, r in enumerate(rows):
        wav = load_audio(r["path"])
        if condition != "clean":
            rng = np.random.default_rng(10_000 + i)
            noise = noise_bank[rng.integers(len(noise_bank))]
            wav = mix_at_snr(wav, noise, float(condition.removeprefix("snr")), rng)
        out.append(wav)
    return out


class HFBackend:
    def __init__(self, model_id, device, beams):
        import torch
        from transformers import WhisperForConditionalGeneration, WhisperProcessor
        self.torch = torch
        self.device = device
        self.dtype = torch.float16 if device != "cpu" else torch.float32
        self.proc = WhisperProcessor.from_pretrained(model_id)
        self.model = WhisperForConditionalGeneration.from_pretrained(
            model_id, torch_dtype=self.dtype).to(device).eval()
        self.beams = beams

    def transcribe(self, wavs, lang):
        feats = self.proc.feature_extractor(wavs, sampling_rate=16000, return_tensors="pt").input_features
        with self.torch.inference_mode():
            ids = self.model.generate(feats.to(self.device, self.dtype), language=lang, task="transcribe",
                                      num_beams=self.beams, max_new_tokens=440)
        return self.proc.batch_decode(ids, skip_special_tokens=True)


class CT2Backend:
    def __init__(self, model_dir, device, beams):
        from faster_whisper import WhisperModel
        self.model = WhisperModel(model_dir, device="cpu", compute_type="int8", cpu_threads=8)
        self.beams = beams

    def transcribe(self, wavs, lang):
        out = []
        for w in wavs:
            segs, _ = self.model.transcribe(w, language=lang, beam_size=self.beams,
                                            condition_on_previous_text=False, vad_filter=False)
            out.append("".join(s.text for s in segs))
        return out


def score(refs, hyps, lang):
    if lang == "km":
        r = [cer_norm(x) for x in refs]
        h = [cer_norm(x) for x in hyps]
        return {"cer": 100 * jiwer.cer(r, h)}
    r = [en_norm(x) for x in refs]
    h = [en_norm(x) for x in hyps]
    return {"wer": 100 * jiwer.wer(r, h), "cer": 100 * jiwer.cer(r, h)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--backend", choices=["hf", "ct2"], default="hf")
    ap.add_argument("--manifest", nargs="+", required=True)
    ap.add_argument("--conditions", nargs="+", default=["clean", "snr10", "snr5"])
    ap.add_argument("--limit", type=int, default=0, help="first N rows only (0 = all)")
    ap.add_argument("--batch", type=int, default=16)
    ap.add_argument("--beams", type=int, default=1)
    ap.add_argument("--device", default=None, help="cuda / mps / cpu (default: auto)")
    ap.add_argument("--out", default=str(ROOT / "results"))
    args = ap.parse_args()

    if args.device is None:
        import torch
        args.device = "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
    backend = (HFBackend if args.backend == "hf" else CT2Backend)(args.model, args.device, args.beams)
    noise_bank = load_noise_bank("test")
    assert noise_bank or args.conditions == ["clean"], "DEMAND noise not found; run download.sh"
    tag = args.model.rstrip("/").replace("/", "__")
    Path(args.out).mkdir(parents=True, exist_ok=True)
    summary = {}
    for manifest in args.manifest:
        rows = read_jsonl(manifest)
        if args.limit:
            # spread the subset across the file, not just the first speakers
            step = max(1, len(rows) // args.limit)
            rows = rows[::step][: args.limit]
        lang = rows[0]["lang"]
        mname = Path(manifest).stem
        for cond in args.conditions:
            t0 = time.time()
            wavs = make_input(rows, cond, noise_bank)
            hyps = []
            for i in range(0, len(wavs), args.batch):
                hyps += backend.transcribe(wavs[i:i + args.batch], lang)
            refs = [r["text"] for r in rows]
            m = score(refs, hyps, lang)
            m["n"] = len(rows)
            m["sec"] = round(time.time() - t0, 1)
            summary[f"{mname}/{cond}"] = m
            print(f"{tag} {mname} {cond}: " + ", ".join(f"{k}={v:.2f}" if isinstance(v, float) else f"{k}={v}"
                                                         for k, v in m.items()), flush=True)
            with open(Path(args.out) / f"{tag}__{mname}__{cond}.jsonl", "w", encoding="utf-8") as f:
                for r, h in zip(rows, hyps):
                    f.write(json.dumps({"ref": r["text"], "hyp": h, "path": r["path"]}, ensure_ascii=False) + "\n")
    with open(Path(args.out) / f"{tag}__summary.json", "w") as f:
        json.dump(summary, f, indent=2)


if __name__ == "__main__":
    main()
