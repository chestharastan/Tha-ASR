#!/usr/bin/env bash
# Download every dataset in the PhanithLIM/khmer-speech-dataset collection
# (FLEURS limited to km_kh + en_us) plus DEMAND noise for augmentation.
# Uses aria2c with many connections per file because single streams are slow.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RAW="$ROOT/data/raw"
LIST="$ROOT/logs/aria2_input.txt"
mkdir -p "$RAW" "$ROOT/logs"
: > "$LIST"

add() {  # add <url> <dest-relative-to-RAW>
  printf '%s\n  dir=%s\n  out=%s\n' "$1" "$RAW/$(dirname "$2")" "$(basename "$2")" >> "$LIST"
}

hf_dataset() {  # hf_dataset <repo> [path-prefix]
  local repo="$1" prefix="${2:-}"
  curl -sL "https://huggingface.co/api/datasets/$repo/tree/main${prefix:+/$prefix}?recursive=true" \
    | python3 -c "import json,sys;[print(f['path']) for f in json.load(sys.stdin) if f['type']=='file' and f['path'].endswith(('.parquet','.tsv','.tar.gz'))]" \
    | while read -r f; do grep -qF "resolve/main/$f" "$LIST" && continue; add "https://huggingface.co/datasets/$repo/resolve/main/$f" "${repo//\//__}/$f"; done
}

# order matters: aria2 works through the list top-down, so eval sets come first
add_fleurs() {  # add_fleurs <lang>: tsv files, then test, dev, train audio
  local b="https://huggingface.co/datasets/google/fleurs/resolve/main/data/$1"
  for s in test dev train; do add "$b/$s.tsv" "google__fleurs/data/$1/$s.tsv"; done
  for s in test dev train; do add "$b/audio/$s.tar.gz" "google__fleurs/data/$1/audio/$s.tar.gz"; done
}
add_fleurs km_kh
hf_dataset seanghay/khmer_mpwt_speech
add https://huggingface.co/datasets/rinabuoy/khm-asr-open/resolve/main/data/test-00000-of-00001.parquet \
    rinabuoy__khm-asr-open/data/test-00000-of-00001.parquet
add_fleurs en_us
hf_dataset seanghay/khmer_grkpp_speech
hf_dataset seanghay/km-speech-corpus
hf_dataset rinabuoy/khm-asr-open
add https://openslr.elda.org/resources/42/km_kh_male.zip openslr__SLR42/km_kh_male.zip
# DEMAND real-world noise (CC BY-SA 3.0), a diverse subset of environments
for n in PCAFETER STRAFFIC TBUS OOFFICE DKITCHEN NPARK DLIVING; do
  add "https://zenodo.org/api/records/1227121/files/${n}_16k.zip/content" "demand/${n}_16k.zip"
done
echo "$(grep -c '^http' "$LIST") files queued"

aria2c -i "$LIST" -x 16 -s 16 -k 5M -j 6 -c --auto-file-renaming=false \
  --max-tries=20 --retry-wait=5 --summary-interval=60 --console-log-level=warn

# extract archives (data only; nothing here is executed)
for t in "$RAW"/google__fleurs/data/*/audio/*.tar.gz; do
  d="${t%.tar.gz}"; [[ -d "$d" ]] || { mkdir -p "$d" && tar -xzf "$t" -C "$d"; }
done
[[ -d "$RAW/openslr__SLR42/km_kh_male" ]] || unzip -q "$RAW/openslr__SLR42/km_kh_male.zip" -d "$RAW/openslr__SLR42"
for z in "$RAW"/demand/*.zip; do unzip -qn "$z" -d "$RAW/demand"; done
echo "DOWNLOAD DONE"
du -sh "$RAW"/*
