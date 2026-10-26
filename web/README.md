# Web test page

A local page for trying the Khmer/English Whisper model. Everything runs on this computer.

    bash web/run.sh          # this computer only: http://localhost:8000 (no model in memory until you use it)
    bash web/run.sh lan      # everyone on the same Wi-Fi
    bash web/run.sh stop

Log: `logs/web.log`.

## Accounts

The page needs a sign-in. There is no sign-up form: accounts are made on this computer, and the password is printed
once (only its scrypt hash is kept, in `storage/app.db`):

    .venv/bin/python -m web.users add you@example.com      # random password, printed once
    .venv/bin/python -m web.users reset you@example.com    # new random password; signs that account out everywhere
    .venv/bin/python -m web.users list
    .venv/bin/python -m web.users delete you@example.com   # also deletes its History and Ask AI conversations

A sign-in lasts 30 days (an HttpOnly cookie; only its sha256 is stored). After 8 wrong passwords from one address,
that address waits 15 minutes. Each account sees only its own files, jobs, History and conversations; the Gemini key
and the models are shared by everyone using this computer.

## Using it from another laptop on the same Wi-Fi

1. Start with `bash web/run.sh lan`; it prints this computer's address, e.g. `172.20.10.5`.
2. Open the firewall once (firewalld's default zone blocks incoming ports; this lasts until reboot/reload):
   `sudo firewall-cmd --add-port=8000/tcp --add-port=8443/tcp`
3. On the other laptop open `http://<address>:8000` for files and test clips.
   For the **live microphone** open `https://<address>:8443` instead: browsers only allow the microphone on
   localhost or https. The certificate is self-signed, so the browser warns once ("Advanced" -> "Proceed").
4. The address changes when the Wi-Fi gives out a new one: run `bash web/run.sh stop` and `bash web/run.sh lan` again.

Only people with an account (see *Accounts*) can use the page. Only private-network clients and this computer's own
names are accepted as `Host`, and other websites cannot make the browser call it. Plain http sends the password
unencrypted over the Wi-Fi: on a network you do not trust, sign in on the https address.
Some hotspots/routers block device-to-device traffic ("client isolation"); then the other laptop cannot connect at all.
The certificate and key are in `web/certs/` (not committed).

## Tabs

- **Live microphone** – press *Start listening* once. It records while you speak (red *Recording*), pauses by itself
  when you stop (green *Paused · listening*), and keeps going until you press *Stop*; there is no length limit.
  Grey italic text is a draft of the sentence still being spoken. Every sentence then goes through a queue in two passes:
  1. *quick*: a fast greedy transcript as soon as you pause;
  2. *✓ checked*: when nothing else is waiting, the saved audio is listened to again with beam search, and neighbouring
     pieces less than 1.5 s apart are joined (up to 15 s) so the model hears the whole sentence. On a test sentence cut
     by a pause this took the Khmer CER from 9.2 % to 3.7 %. On a CPU the careful pass is slow (~2x the audio length).
  The line under the meter shows how many sentences wait for each pass. Click a sentence to correct it (*✎ edited*:
  the second pass never overwrites your text), ▶ plays the recorded audio, ↻ transcribes it again with each model and
  lets you pick one. Copy / download `.txt` at the bottom; *Clear screen* does not delete the recordings.
- **Upload or record a file** – any audio or video file ffmpeg can read (mp3, m4a, wav, flac, ogg/opus, mp4, mkv, mov,
  webm, browser recordings...), any length, up to 3 GB. Each file goes through visible steps, each with its own progress:
  1. *Reading the file*: `ffprobe` checks there is sound in it. A picture, PDF, document or a video without a sound track
     is refused with a plain message instead of a wall of ffmpeg errors. Cover art in an mp3/m4a does not count as video.
  2. *Converting*: `ffmpeg` turns the sound track into a 16 kHz mono WAV, exactly what the model reads. The original
     upload is deleted as soon as this is done; the WAV can be downloaded from the page until the job is
     forgotten (the server keeps the last 20).
  3. *Finding speech*: the voice detector, block by block.
  4. *Transcribing*: cut at silences into chunks of up to 15 s (10 / 15 / 20 s selectable), decoded in batches; the
     text appears as it is produced, with an estimate of the time left. Download `.txt` or `.srt`.
  Two files are processed at a time, others wait in a queue. *Cancel* stops at once (ffmpeg is killed, decoding stops
  between two tokens); text already produced stays on screen.
- **Test clips** – random clips from the held-out test sets (never used in training) next to the correct text, with CER
  (Khmer) or WER (English). *Compare v1 · v2* runs both fine-tuned models on the same clip.

- **History** – every uploaded file and every live session, saved when it is done: the audio (FLAC in
  `storage/audio/`), the name and details of the file, and every model's text with its times (click a time to play
  from there). Search finds words in names, transcripts and summaries. With Gemini connected, each recording gets a
  summary in the background (title, a few sentences, key points, things to do, people mentioned, in the language
  spoken). *Summarize again* asks once more; *Delete* removes the row, its conversation and its audio copy (a live
  session's own folder in `recordings/` stays, as training material). Test clips are not saved.
- **Ask AI** – a chat with Gemini about your recordings, laid out like a chat app. Chats are kept on the left (newest
  first, by day; search, rename, delete) and named after their first question. The composer: **+** picks what the chat
  is about (all recordings, or one; History's *Ask AI about this* starts a chat about that one), **Think** asks for a
  slower, more careful answer, the **microphone** turns a spoken question into text with the model picked in the top
  bar (nothing is saved), and send / stop. Answers stream in as Gemini writes them; stopping keeps what was written.
  Answers read the recordings' transcripts and summaries (newest first, full text while it fits in ~160,000
  characters, then summaries only), cite them as #12 links, and come in the language of the question. Each answer
  can be copied or asked again. **The transcript text is sent to Google** (not the audio).

Summaries and answers use the best Gemini text model the key has (newest flash). When its daily limit is used up
(a free-tier key allows ~20 requests a day per model, and Google counts some models under a shared limit), the next
model is tried, e.g. a flash-lite one, and the model used is shown under the text.

## Models (the Model menu in the top bar)

- **Your models** – *Fine-tuned v2* (the default: v1 trained one more pass on more Khmer, English and Khmer-English
  code-switch data), *Fine-tuned v1* (the first training run) and *Original* (the checkpoint v1 started from).
  Held-out clean tests, v1 -> v2: FLEURS Khmer CER 12.7 -> 12.6 %, khm-asr-open CER 12.7 -> 12.4 %, FLEURS English
  WER 11.1 -> 8.3 %, code-switch CER 14.1 -> 4.5 %.
- **Khmer · community** – *Qwen3-ASR Khmer* (`seanghay/Qwen3-ASR-0.6B-Khmer`, Apache-2.0): a Khmer-only fine-tune of
  Qwen3-ASR-0.6B, a speech LLM rather than Whisper (`qwen.py`). 1.6 GB, downloaded on first use; runs in float32 on a
  CPU (bf16 is ~50% slower there). It writes Khmer even for English speech. Its model code comes from the `qwen-asr`
  package installed with `--no-deps` (see requirements.txt); its word-timestamp aligner is not used.
- **Khmer · community** – also *Whisper large-v3 Khmer* (`metythorn/whisper-large-v3`, MIT): Khmer + English, 1.55 B
  parameters, 6.2 GB download, 6.2 GB of memory in float32 (bfloat16, half that, when memory is short). On a CPU it
  decodes greedily (5x faster than 5 beams, as accurate on our test clip) and is still slow: ~2.5x real time in float32.
  Its own language detection always says English, so *Auto* gives it the English token, which still writes Khmer for
  Khmer speech (Khmer clip CER 1.8 %, English WER 5.9 %).
- **Whisper · OpenAI** – OpenAI's own checkpoints, tiny to large-v3 (`openai/whisper-*`). Multilingual, Khmer included,
  but never tuned for it. Each is downloaded from Hugging Face the first time it is used (150 MB to 3.1 GB, kept in
  `~/.cache/huggingface`); the menu shows the size until then. Only two local models stay in memory at once: picking a
  third unloads the one used longest ago.
- **Gemini · Google cloud** – *Connect Gemini…* in the menu asks for your API key (get one at
  https://aistudio.google.com/apikey). It is checked with Google before it is saved, kept only on this computer in
  `web/secrets/gemini.key` (mode 0600, git-ignored; `GEMINI_API_KEY` in the environment works too) and never sent back
  to the page, which only shows its last four characters. The menu then lists the Gemini models your key can use.
  **With a Gemini model the audio is sent to Google** (the sidebar says so) and Google's pricing and rate limits apply:
  chunks go up to 20 to a request (a free-tier key may allow only 20 requests a day per model, and Google may count one model under another's limit). A short rate limit is waited out; a used-up daily limit fails at once, saying when it resets. Live mode makes no grey
  draft text with Gemini, to save requests. In `lan` mode anyone on the Wi-Fi can use (or replace) the saved key.

**Several models at once.** Tick up to four models in the menu (the first ticked is the main one). A file is uploaded,
converted and cut into chunks once; then every ticked model transcribes the same chunks, so the page can put their
texts side by side, row by row. Local models take turns on the CPU/GPU (those already in memory first); Gemini models
run at the same time on Google's side. A model that fails only fails its own column, and can be run again (*Retry*) or swapped for another model (*Try another model*) on the audio already converted and cut, without uploading the file again. Test clips score every ticked
model; the live microphone uses the main model (↻ on a sentence re-listens with all ticked models).

**Keeping the computer usable.** On a CPU the chunks of a file are transcribed one at a time, in order (on a GPU,
8 at once): batching would save ~30% time but needs much more memory, and one at a time lets the page show each
chunk being transcribed in turn. The model uses one core less than PyTorch's default, so the computer stays
responsive. Two files are worked on at once and the rest wait in line (see *Activity*); before a model is loaded
next to others, less than 3 GB of free memory makes the others unload first.

## How it works (and why)

- Model: `models/whisper-small-km-en-v2/final` (fp16 on the GPU); v1 stays in `models/whisper-small-km-en/final`.
  The *Original* option is the starting checkpoint `PhanithLIM/whisper-small-aug-28-april-lightning-v1`, for comparison.
- Voice detection: Silero VAD (the ONNX file inside faster-whisper). **It is run in independent ~30 s blocks, and the
  live detector clears its state every 10 s while idle.** One continuous run over a long recording drifts and misses
  whole sentences (on a 25 min test 14 of 100 sentences were mostly lost; blocks fixed it: long-recording CER 24% -> 14%).
- Chunks are at most ~15 s: Khmer is token-heavy and the Whisper decoder holds only 448 tokens, so ~20 s of fast
  Khmer speech can already overflow it.
- Language *Auto* compares only the Khmer and English language tokens (99-way detection can drift to Thai/Lao).
- The model was trained without timestamp tokens, so timestamps come from the voice detector, not from the model.

## Files

- `server.py` – FastAPI app: file/clip jobs (`/api/...`), the live websocket (`/ws/live`) and `static/` at `/static`
- `qwen.py` – Qwen3-ASR models (load, prompt, generate)
- `gemini.py` – Google Gemini as a model: the saved API key, the model list, one request per chunk; `generate()` for
  text (summaries, answers)
- `db.py` – SQLite (`storage/app.db`): accounts, sign-in sessions, saved transcripts, Ask AI messages
- `users.py` – make and reset accounts (`python -m web.users`)
- `assistant.py` – Gemini summaries of saved transcripts, and answers to questions about them
- `livevad.py` – streaming voice detector + utterance cutter for the live mode
- `static/` – the page, plain HTML/CSS/JS (no build step; served with `Cache-Control: no-cache`, so a reload shows edits):
  - `index.html` – the page shell: sidebar, top bar (model, language), the panels; `login.html` – the sign-in page
  - `css/app.css` – design tokens (light/dark) and shared components; `css/upload.css` – the upload panel
  - `js/common.js` – shared helpers (`window.App`: toasts, icons, settings, formatting)
  - `js/live.js`, `js/clips.js`, `js/upload.js`, `js/activity.js` – the transcription tabs
  - `js/history.js`, `js/assistant.js`, `css/library.css` – History and Ask AI (and the sign-in page's styles)

Uploads and their converted WAVs are kept in `logs/uploads/` (on disk, not `/tmp`, which is a RAM disk here). A WAV is
deleted when its job is forgotten; anything left by an earlier run is cleared once it is an hour old.

## Saved live sessions (`recordings/`, git-ignored)

Each *Start listening* creates `recordings/<date-time>/` (and a History row that follows its text):

- `session.wav` – everything the microphone heard, from start to *Stop*, pauses included (16 kHz mono, ~115 MB
  per hour); the sentence times are positions in it. *.wav* on the Live page downloads it once *Stop* is pressed,
  and History plays it (sessions from before it existed play their utterances only, with silence between)
- `clips/<n>.wav` – every utterance as the voice detector cut it (16 kHz mono); `clips.jsonl` – where each one starts
  and ends in the session, so History can put them back on one timeline
- `sentences/<a>-<b>.wav` – utterances a..b joined by the second pass
- `transcript.jsonl` – one row per sentence in the training-manifest format (`path` relative to the project, `text`,
  `lang`, `duration`, `source: "live"`) plus `start`/`end`, `status` (quick / checked / edited) and, after a
  correction, the model's own text in `model_text`. Rows marked `edited` are hand-checked training material.

The GPU is 6 GB: if training or an evaluation is using it at the same time, the page retries in smaller batches
instead of failing, but it will be slower.
