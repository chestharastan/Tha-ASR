# Tha-ASR: Khmer + English Speech Recognition

Tha-ASR is a Whisper-small model fine-tuned for **Khmer**, **English** and **Khmer–English code-switched** speech,
together with everything around it: a data pipeline, training and evaluation scripts, and a local web app for live
and file transcription.

| | |
|---|---|
| **Model** | [`Thareah/Tha-ASR`](https://huggingface.co/Thareah/Tha-ASR) on Hugging Face: 242 M parameters, Transformers format |
| **Languages** | Khmer (`km`), English (`en`), and Khmer–English mixed in one sentence |
| **Base model** | [`PhanithLIM/whisper-small-aug-28-april-lightning-v1`](https://huggingface.co/PhanithLIM/whisper-small-aug-28-april-lightning-v1) (from `openai/whisper-small`) |
| **Web app** | Live microphone, audio/video files, history and search, side-by-side model comparison; runs on your own computer |
| **Website** | [chestharastan.github.io/Tha-ASR](https://chestharastan.github.io/Tha-ASR/): listen to real test recordings next to the model's output, and see the scores and limits |

## Results

Held-out test sets that were never used for training, clean audio, beam search with 5 beams, language token set to the
reference language. Khmer is scored with **character error rate** (CER, spaces and punctuation ignored, because Khmer
has no reliable word spacing). English is scored with **word error rate** (WER, lower-cased, punctuation removed).
Lower is better.

| Test set | Utterances | Metric | v1 | **v2 (published)** |
|---|---:|:---:|---:|---:|
| FLEURS Khmer, test split | 765 | CER | 12.74 % | **12.57 %** |
| khm-asr-open, test split | 765 | CER | 12.72 % | **12.35 %** |
| FLEURS English, test split | 647 | WER | 11.09 % | **8.27 %** |
| Khmer–English code-switch, held out | 534 | CER | 14.08 % | **4.46 %** |

- 537 of the 765 khm-asr-open test sentences also appear in the FLEURS Khmer test set, so the two Khmer scores are
  not independent measurements.
- The code-switch set was built by this project's own code-switch data pipeline (not from natural conversations) and is
  small. Read its score as a sign of progress, not as a benchmark.
- Any training utterance whose text appears in a dev or test set was removed before training.

The [model card](https://huggingface.co/Thareah/Tha-ASR) has the full training and evaluation details.

## Quick start: use the model

```bash
pip install torch transformers librosa
```

```python
import librosa
import torch
from transformers import WhisperForConditionalGeneration, WhisperProcessor

model_id = "Thareah/Tha-ASR"
processor = WhisperProcessor.from_pretrained(model_id)
model = WhisperForConditionalGeneration.from_pretrained(model_id).eval()

audio, _ = librosa.load("speech.wav", sr=16000, mono=True)  # up to 30 s; see below for longer audio
inputs = processor(audio, sampling_rate=16000, return_tensors="pt")
with torch.inference_mode():
    ids = model.generate(inputs.input_features, language="km", task="transcribe", num_beams=5, max_new_tokens=440)
print(processor.batch_decode(ids, skip_special_tokens=True)[0])
```

Use `language="en"` for English. To detect the language automatically, and to transcribe recordings longer than
30 seconds, see the [model card](https://huggingface.co/Thareah/Tha-ASR#how-to-use). Long Khmer audio should be cut at
pauses into pieces of at most ~15 s: Khmer needs many tokens per second, and Whisper's decoder holds only 448.

## The web app

A FastAPI server with a single-page interface that runs on your own computer. Audio stays there unless you choose a
Gemini model to transcribe with. The optional Gemini summaries and *Ask AI* send transcript text to Google.

- **Live microphone:** text appears while you speak. Each sentence gets a fast first pass, then a careful second pass.
  The whole session is recorded, and you can correct sentences by hand.
- **Transcribe a file:** any audio or video format ffmpeg can read, any length. It shows progress, lets you cancel,
  and exports `.txt` and `.srt`.
- **History:** every file and live session is kept with its audio. Search it, play from any sentence, and (with Gemini)
  read a summary.
- **Compare models:** run up to four models on the same audio: v2, v1, the original base model, OpenAI Whisper sizes,
  a community Khmer Qwen3-ASR, and Gemini.
- **Test clips:** held-out clips next to their reference text, with the error rate of each model.

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt   # also needs ffmpeg
.venv/bin/hf download Thareah/Tha-ASR --local-dir models/whisper-small-km-en-v2/final
.venv/bin/python -m web.users add you@example.com                    # create an account (prints its password)
bash web/run.sh                                                      # http://localhost:8000
```

`PORT=8100 bash web/run.sh` picks another port, `bash web/run.sh lan` opens it to your Wi-Fi network (HTTPS for the
microphone), and `bash web/run.sh stop` stops it. [`web/README.md`](web/README.md) explains every feature and design
decision.

## Command line (CPU, int8)

A small CPU-only path with [faster-whisper](https://github.com/SYSTRAN/faster-whisper): first export the model to
CTranslate2 int8, then transcribe any file.

```bash
.venv/bin/python scripts/export.py models/whisper-small-km-en-v2/final models/export/whisper-small-km-en-v2-int8
.venv/bin/python transcribe.py meeting.mp3              # detects Khmer or English
.venv/bin/python transcribe.py meeting.mp3 --lang km    # force Khmer
.venv/bin/python transcribe.py --mic --seconds 8        # record from the microphone
```

int8 is several times smaller and faster, but less accurate on Khmer. In a spot check on 40 Khmer clips it was far
behind the full model, so use the Transformers model or the web app when accuracy matters.

## Train your own

```bash
bash scripts/download.sh                    # datasets + DEMAND noise into data/raw (uses aria2c)
.venv/bin/python scripts/prepare_data.py    # 16 kHz FLAC + JSONL manifests in data/processed, test leakage removed
.venv/bin/python scripts/train.py --base PhanithLIM/whisper-small-aug-28-april-lightning-v1 \
    --out models/whisper-small-km-en --epochs 1 --bf16 --grad_ckpt
.venv/bin/python scripts/evaluate.py --model models/whisper-small-km-en/final \
    --manifest data/processed/test_fleurs_km.jsonl data/processed/test_khm_asr_open.jsonl data/processed/test_fleurs_en.jsonl \
    --conditions clean snr10 snr5 --beams 5 --batch 4 --out results/eval
```

- **Training** adds noise on the fly: 70 % of clips get some mix of DEMAND background noise, background speakers,
  room reverb, speed changes, microphone hiss, a telephone band and volume changes. This keeps the model usable on
  real microphones.
- **Evaluation** can add held-out noise at fixed signal-to-noise ratios (`snr10`, `snr5`), and scores Khmer with CER
  and English with WER.
- [`setup_linux.sh`](setup_linux.sh) sets up and starts training on a Linux + NVIDIA machine.

v2 continued from v1 for one more pass at learning rate 5e-6, on a larger mix that adds more Khmer, more English, and
Khmer–English code-switched speech (see the model card).

## Project layout

```
scripts/        data download and preparation, training, evaluation, CTranslate2 export
web/            the web app: server.py (API + live websocket), static/ (interface), README.md
docs/           the project website (static HTML, CSS and JS; no build step)
transcribe.py   command-line transcription with the int8 export
setup_linux.sh  one-time setup and training on Linux + NVIDIA
```

Not in git: `data/`, `models/`, `recordings/`, `storage/` (accounts and history), `logs/` and `web/secrets/`.

## The project website

`docs/` is a static site served by GitHub Pages (Settings > Pages > Deploy from a branch > `main` > `/docs`). To preview
it locally run `python3 -m http.server -d docs 8765` and open http://localhost:8765.

The listening demo uses recordings from the FLEURS test sets (CC BY 4.0), chosen at evenly spaced ranks of per-clip
error rather than by hand. To rebuild the clips from the saved evaluation outputs:

```bash
.venv/bin/python scripts/build_site_data.py --root . --run results/eval-v2-clean \
    --model-prefix models__whisper-small-km-en-v2__final
```

The score tables in `docs/index.html` are typed in from the evaluation summaries, so update them by hand when a new
model is published.

## Acknowledgements

- [OpenAI Whisper](https://github.com/openai/whisper), and the Khmer Whisper fine-tunes by
  [PhanithLIM](https://huggingface.co/PhanithLIM) that this model starts from.
- Speech data: [Google FLEURS](https://huggingface.co/datasets/google/fleurs),
  [rinabuoy/khm-asr-open](https://huggingface.co/datasets/rinabuoy/khm-asr-open),
  [seanghay/km-speech-corpus](https://huggingface.co/datasets/seanghay/km-speech-corpus),
  [seanghay/khmer_mpwt_speech](https://huggingface.co/datasets/seanghay/khmer_mpwt_speech),
  [seanghay/khmer_grkpp_speech](https://huggingface.co/datasets/seanghay/khmer_grkpp_speech);
  noise: [DEMAND](https://zenodo.org/records/1227121).
- [Silero VAD](https://github.com/snakers4/silero-vad) for speech detection, through faster-whisper.
