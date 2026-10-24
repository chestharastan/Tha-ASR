"""Fine-tune Whisper for Khmer + English with noise augmentation (runs on Apple MPS).

  python scripts/train.py --base PhanithLIM/whisper-base-aug-20-april-lightning-v1 \
      --out models/whisper-base-km-en --epochs 2
"""
import argparse
import random
import sys
from pathlib import Path

import jiwer
import torch
from transformers import (Seq2SeqTrainer, Seq2SeqTrainingArguments, WhisperForConditionalGeneration,
                          WhisperProcessor)

sys.path.insert(0, str(Path(__file__).parent))
from asr_data import MAX_LABEL_TOKENS, ASRDataset, Collator, label_ids  # noqa: E402
from common import PROC, cer_norm, en_norm, is_khmer, read_jsonl  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--epochs", type=float, default=2)
    ap.add_argument("--max_steps", type=int, default=-1)
    ap.add_argument("--lr", type=float, default=1e-5)
    ap.add_argument("--batch", type=int, default=16)
    ap.add_argument("--grad_accum", type=int, default=2)
    ap.add_argument("--en_upsample", type=int, default=3, help="repeat English rows to keep English alive")
    ap.add_argument("--eval_steps", type=int, default=1000)
    ap.add_argument("--dev_km", type=int, default=200)
    ap.add_argument("--dev_en", type=int, default=100)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--grad_ckpt", action="store_true")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--bf16", action="store_true", help="bf16 mixed precision (CUDA Ampere+, e.g. RTX 30xx)")
    ap.add_argument("--fp16", action="store_true", help="fp16 mixed precision (older CUDA GPUs)")
    ap.add_argument("--optim", default="adamw_torch", help="e.g. adamw_bnb_8bit or adafactor to save VRAM")
    args = ap.parse_args()

    random.seed(0)
    proc = WhisperProcessor.from_pretrained(args.base)
    tok = proc.tokenizer

    def fits(r):
        return len(label_ids(tok, r["text"], r["lang"])) <= MAX_LABEL_TOKENS

    train_rows = [r for r in read_jsonl(PROC / "train.jsonl") if fits(r)]
    train_rows += [r for r in train_rows if r["lang"] == "en"] * (args.en_upsample - 1)
    dev_all = read_jsonl(PROC / "dev.jsonl")
    dev_rows = random.sample([r for r in dev_all if r["lang"] == "km"], args.dev_km) + \
        random.sample([r for r in dev_all if r["lang"] == "en"], args.dev_en)
    print(f"train rows {len(train_rows)} (en {sum(r['lang'] == 'en' for r in train_rows)}), dev {len(dev_rows)}")

    model = WhisperForConditionalGeneration.from_pretrained(args.base)
    # SpecAugment on top of waveform augmentation
    model.config.apply_spec_augment = True
    model.config.mask_time_prob = 0.05
    model.config.mask_time_length = 10
    model.config.mask_feature_prob = 0.05
    model.config.mask_feature_length = 10
    model.config.forced_decoder_ids = None
    model.generation_config.forced_decoder_ids = None
    model.generation_config.task = "transcribe"
    model.generation_config.language = None  # dev eval also checks language detection
    model.generation_config.max_new_tokens = MAX_LABEL_TOKENS - 4
    if args.grad_ckpt:
        model.config.use_cache = False

    def compute_metrics(pred):
        ids = pred.predictions
        ids[ids == -100] = tok.pad_token_id
        labels = pred.label_ids
        labels[labels == -100] = tok.pad_token_id
        hyps = tok.batch_decode(ids, skip_special_tokens=True)
        refs = tok.batch_decode(labels, skip_special_tokens=True)
        km = [(r, h) for r, h in zip(refs, hyps) if is_khmer(r)]
        en = [(r, h) for r, h in zip(refs, hyps) if not is_khmer(r)]
        out = {}
        if km:
            out["cer_km"] = 100 * jiwer.cer([cer_norm(r) for r, _ in km], [cer_norm(h) for _, h in km])
        if en:
            out["wer_en"] = 100 * jiwer.wer([en_norm(r) for r, _ in en], [en_norm(h) or "x" for _, h in en])
        # single number for checkpoint selection: Khmer accuracy first, English must not collapse
        out["score"] = out.get("cer_km", 0) + 0.25 * out.get("wer_en", 0)
        return out

    targs = Seq2SeqTrainingArguments(
        output_dir=args.out,
        per_device_train_batch_size=args.batch,
        per_device_eval_batch_size=args.batch,
        gradient_accumulation_steps=args.grad_accum,
        learning_rate=args.lr,
        lr_scheduler_type="linear",
        warmup_steps=300,
        weight_decay=0.01,
        num_train_epochs=args.epochs,
        max_steps=args.max_steps,
        bf16=args.bf16,
        fp16=args.fp16,
        optim=args.optim,
        gradient_checkpointing=args.grad_ckpt,
        gradient_checkpointing_kwargs={"use_reentrant": False},  # reentrant variant breaks Whisper backward
        eval_strategy="steps",
        eval_steps=args.eval_steps,
        save_strategy="steps",
        save_steps=args.eval_steps,
        save_total_limit=3,
        load_best_model_at_end=True,
        metric_for_best_model="score",
        greater_is_better=False,
        predict_with_generate=True,
        logging_steps=25,
        report_to=["tensorboard"],
        dataloader_num_workers=args.workers,
        dataloader_persistent_workers=True,
        dataloader_prefetch_factor=4,
        remove_unused_columns=False,
        label_names=["labels"],
        seed=42,
    )
    trainer = Seq2SeqTrainer(
        model=model,
        args=targs,
        train_dataset=ASRDataset(train_rows, proc.feature_extractor, tok, augment=True),
        eval_dataset=ASRDataset(dev_rows, proc.feature_extractor, tok, augment=False),
        data_collator=Collator(),
        compute_metrics=compute_metrics,
    )
    trainer.train(resume_from_checkpoint=args.resume or None)
    final = Path(args.out) / "final"
    model.generation_config.max_new_tokens = MAX_LABEL_TOKENS - 4
    trainer.save_model(final)
    proc.save_pretrained(final)
    print(trainer.evaluate())
    print(f"saved best model to {final}")


if __name__ == "__main__":
    main()
