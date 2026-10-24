#!/usr/bin/env bash
# One-time setup on a Linux + NVIDIA machine, then train.
# The dataset is not in git: extract it into this folder first, e.g.
#   tar -xf /media/$USER/Hello-World/speech-text-data.tar      # creates data/processed + data/raw/demand
#   bash setup_linux.sh          # create .venv and install deps
#   bash setup_linux.sh train    # start training (base model, fits a 6 GB RTX 3060)
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" != "train" ]; then
  nvidia-smi
  python3 -m venv .venv
  .venv/bin/pip install -U pip
  .venv/bin/pip install torch --index-url https://download.pytorch.org/whl/cu128
  .venv/bin/pip install -r requirements.txt
  .venv/bin/python -c "import torch; print('CUDA OK:', torch.cuda.is_available(), torch.cuda.get_device_name(0))"
  echo "Setup done. Now run: bash setup_linux.sh train"
  exit 0
fi

[ -f data/processed/train.jsonl ] || { echo "data/processed missing: extract speech-text-data.tar here first"; exit 1; }
mkdir -p logs
# whisper-base, bf16, effective batch 32 (8 x 4). Lower --batch / raise --grad_accum if CUDA OOM.
nohup .venv/bin/python -u scripts/train.py \
  --base PhanithLIM/whisper-base-aug-20-april-lightning-v1 \
  --out models/whisper-base-km-en --epochs 2 \
  --batch 8 --grad_accum 4 --bf16 --grad_ckpt --workers 6 \
  > logs/train.log 2>&1 &
echo "training started (pid $!). Watch with:  tail -f logs/train.log | tr '\r' '\n'"

# whisper-small instead (tight on 6 GB):
#   --base PhanithLIM/whisper-small-aug-28-april-lightning-v1 --out models/whisper-small-km-en \
#   --batch 2 --grad_accum 16 --bf16 --grad_ckpt --optim adamw_bnb_8bit --workers 6
