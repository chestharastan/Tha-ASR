"""Training dataset with on-the-fly noise augmentation, and the batch collator."""
import random
import sys
from pathlib import Path

import numpy as np
import torch
from scipy.signal import butter, fftconvolve, sosfilt

sys.path.insert(0, str(Path(__file__).parent))
from common import SR, load_audio, load_noise_bank, mix_at_snr  # noqa: E402

MAX_LABEL_TOKENS = 448  # Whisper decoder context


def label_ids(tokenizer, text, lang):
    """<|lang|><|transcribe|><|notimestamps|> text <|endoftext|>.

    <|startoftranscript|> is omitted: the model prepends it as decoder_start_token,
    so the first predicted token is the language tag (keeps language ID trained).
    """
    prefix = tokenizer.convert_tokens_to_ids([f"<|{lang}|>", "<|transcribe|>", "<|notimestamps|>"])
    return prefix + tokenizer.encode(" " + text if lang == "en" else text, add_special_tokens=False) \
        + [tokenizer.eos_token_id]


class Augmenter:
    """Randomised corruption so the model learns to ignore real-world noise."""

    def __init__(self, rows, p_clean=0.3):
        self.rows = rows
        self.p_clean = p_clean
        self._noise = None
        self._lp = butter(8, 3400, "lowpass", fs=SR, output="sos")
        self._hp = butter(4, 300, "highpass", fs=SR, output="sos")

    @property
    def noise(self):  # loaded lazily inside each DataLoader worker
        if self._noise is None:
            self._noise = load_noise_bank("train")
        return self._noise

    def _rir(self, rng):
        rt60 = rng.uniform(0.15, 0.8)
        n = int(SR * rt60)
        t = np.arange(n) / SR
        rir = rng.standard_normal(n) * np.exp(-6.9 * t / rt60)
        rir[0] = 1.0
        return (rir / np.abs(rir).max()).astype(np.float32)

    def __call__(self, wav: np.ndarray, rng: np.random.Generator) -> np.ndarray:
        if rng.random() < self.p_clean:
            return wav
        if rng.random() < 0.2:  # speed perturbation (Kaldi-style, changes pitch too)
            import librosa
            wav = librosa.resample(wav, orig_sr=SR, target_sr=int(SR / rng.uniform(0.9, 1.1)),
                                   res_type="soxr_qq")
        if rng.random() < 0.25:  # room reverberation
            wet = fftconvolve(wav, self._rir(rng))[: len(wav)]
            wav = (wet / (np.abs(wet).max() + 1e-8) * (np.abs(wav).max() + 1e-8)).astype(np.float32)
        if rng.random() < 0.6 and self.noise:  # real environmental noise
            wav = mix_at_snr(wav, self.noise[rng.integers(len(self.noise))], rng.uniform(0, 25), rng)
        if rng.random() < 0.2:  # babble: other people talking in the background
            for _ in range(rng.integers(1, 4)):
                other = load_audio(self.rows[rng.integers(len(self.rows))]["path"])
                wav = mix_at_snr(wav, other, rng.uniform(5, 20), rng)
        if rng.random() < 0.15:  # white/pink-ish microphone hiss
            hiss = rng.standard_normal(len(wav)).astype(np.float32)
            if rng.random() < 0.5:
                hiss = np.cumsum(hiss) / 50
                hiss -= hiss.mean()
            wav = mix_at_snr(wav, hiss, rng.uniform(10, 35), rng)
        if rng.random() < 0.15:  # telephone channel
            wav = sosfilt(self._hp, sosfilt(self._lp, wav)).astype(np.float32)
        if rng.random() < 0.3:  # loud/quiet speakers
            wav = np.clip(wav * 10 ** (rng.uniform(-12, 6) / 20), -1, 1).astype(np.float32)
        return wav


class ASRDataset(torch.utils.data.Dataset):
    def __init__(self, rows, feature_extractor, tokenizer, augment=False):
        self.rows = rows
        self.fe = feature_extractor
        self.tok = tokenizer
        self.aug = Augmenter(rows) if augment else None

    def __len__(self):
        return len(self.rows)

    def __getitem__(self, i):
        r = self.rows[i]
        wav = load_audio(r["path"])
        if self.aug is not None:
            wav = self.aug(wav, np.random.default_rng(random.getrandbits(64)))
        wav = wav[: SR * 30]
        feats = self.fe(wav, sampling_rate=SR, return_tensors="np").input_features[0]
        return {"input_features": feats, "labels": label_ids(self.tok, r["text"], r["lang"])}


class Collator:
    def __init__(self, pad_id=-100, multiple=32):
        self.pad_id = pad_id
        self.multiple = multiple  # few distinct label lengths, so MPS doesn't cache a kernel per shape

    def __call__(self, batch):
        feats = torch.from_numpy(np.stack([b["input_features"] for b in batch]))
        n = max(len(b["labels"]) for b in batch)
        n = min(-(-n // self.multiple) * self.multiple, MAX_LABEL_TOKENS)
        labels = torch.full((len(batch), n), self.pad_id, dtype=torch.long)
        for j, b in enumerate(batch):
            labels[j, : len(b["labels"])] = torch.tensor(b["labels"])
        return {"input_features": feats, "labels": labels}
