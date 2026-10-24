"""Export a fine-tuned Whisper checkpoint to CTranslate2 int8 for small devices.

  python scripts/export.py models/whisper-base-km-en/final models/export/whisper-base-km-en-int8
"""
import json
import shutil
import subprocess
import sys
from pathlib import Path

src, dst = Path(sys.argv[1]), Path(sys.argv[2])
quant = sys.argv[3] if len(sys.argv) > 3 else "int8"
if dst.exists():
    shutil.rmtree(dst)
converter = Path(sys.executable).parent / "ct2-transformers-converter"
subprocess.run([str(converter), "--model", str(src), "--output_dir", str(dst), "--quantization", quant,
                "--copy_files", "tokenizer.json", "preprocessor_config.json"], check=True)

# faster-whisper reads alignment heads / lang ids from config.json; keep the generation config too
for f in ("generation_config.json",):
    if (src / f).exists():
        shutil.copy(src / f, dst / f)
size = sum(p.stat().st_size for p in dst.rglob("*") if p.is_file()) / 1e6
print(json.dumps({"exported": str(dst), "quantization": quant, "size_mb": round(size, 1)}))
