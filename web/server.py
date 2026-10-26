"""Local web UI for trying the Khmer/English Whisper model.

  bash web/run.sh            # then open http://localhost:8000

  /            the page (web/static/index.html)
  /ws/live     microphone stream: voice-activity detection cuts utterances, each one is transcribed when the
               speaker pauses; silence costs nothing and listening can go on for hours
  /api/...     file upload (any audio or video: converted to a 16 kHz mono WAV first) / held-out test clips,
               decoded in ~15 s chunks cut at silences (any length)
  /static/...  the page's css and js
  /login       sign-in page: everything else needs an account (python -m web.users add <email>, see web/users.py)
  /api/history, /api/assistant   saved transcripts (storage/app.db) with Gemini summaries, and questions about them
"""
import asyncio
import collections
import contextlib
import functools
import gc
import ipaddress
import json
import os
import queue
import random
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import urlparse

import jiwer
import numpy as np
import psutil
import soundfile as sf
import torch
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from faster_whisper.vad import VadOptions, get_speech_timestamps
from transformers import StoppingCriteria, StoppingCriteriaList, WhisperForConditionalGeneration, WhisperProcessor

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from common import PROC, SR, cer_norm, en_norm, is_khmer, read_jsonl  # noqa: E402
from . import assistant, db, gemini, qwen  # noqa: E402
from .netinfo import ipv4_addresses  # noqa: E402

STATIC = Path(__file__).parent / "static"
# v2: v1 trained one more pass on more Khmer + English + code-switch data (same tokenizer). Held-out clean tests,
# v1 -> v2: FLEURS km CER 12.7 -> 12.6 %, khm-asr-open CER 12.7 -> 12.4 %, FLEURS en WER 11.1 -> 8.3 %, code-switch
# CER 14.1 -> 4.5 %. The key "finetuned" stays v1, so earlier transcripts keep the name of the model that made them.
MODELS = {
    "finetuned-v2": {"short": "Fine-tuned v2", "sub": "my training run · Khmer + English + mixed", "group": "local",
                     "path": str(ROOT / "models/whisper-small-km-en-v2/final")},
    "finetuned": {"short": "Fine-tuned v1", "sub": "my first training run", "group": "local",
                  "path": str(ROOT / "models/whisper-small-km-en/final")},
    "original": {"short": "Original whisper-small", "sub": "before my training", "group": "local",
                 "path": "PhanithLIM/whisper-small-aug-28-april-lightning-v1"},
}
# Khmer-only Qwen3-ASR fine-tune (a speech LLM, not Whisper: web/qwen.py runs it), downloaded on first use.
MODELS["qwen3-km"] = {"short": "Qwen3-ASR Khmer", "sub": "seanghay · 0.6B · Khmer only", "group": "khmer", "size": "1.6 GB",
                      "path": "seanghay/Qwen3-ASR-0.6B-Khmer", "kind": "qwen"}
# OpenAI's own checkpoints: multilingual (Khmer included, but never tuned for it), downloaded on first use.
for _name, _size, _gb in [("tiny", "150 MB", 0.2), ("base", "290 MB", 0.3), ("small", "970 MB", 1.0),
                          ("medium", "3.1 GB", 3.1), ("large-v3-turbo", "1.6 GB", 3.3), ("large-v3", "3.1 GB", 6.2)]:
    MODELS[f"whisper-{_name}"] = {"short": f"Whisper {_name}", "sub": "OpenAI", "group": "whisper", "size": _size,
                                  "path": f"openai/whisper-{_name}", "ram_gb": _gb}
# A Khmer + English fine-tune of whisper-large-v3 (MIT, metythorn): the same code as the other Whisper models, but
# 1.55 B parameters: 6.2 GB in float32 and several times slower than whisper-small on a CPU.
MODELS["whisper-large-v3-km"] = {"short": "Whisper large-v3 Khmer", "sub": "metythorn · Khmer + English",
                                 "group": "khmer", "size": "6.2 GB", "path": "metythorn/whisper-large-v3",
                                 "ram_gb": 6.2, "window_mb": 1400, "cpu_beams": 1, "auto_lang": "en"}
# cpu_beams: on a CPU, greedy decoding for this one: on a Khmer test clip 49 s instead of 245 s with 5 beams, and the
# text was as good (CER 1.8 % vs 3.7 %). auto_lang: its Khmer-or-English detection always answers English, and it
# writes Khmer for Khmer speech whatever the language token says, while English speech needs the English token
# (forced Khmer turns it into made-up Khmer): so on "auto" it always gets English (Khmer clip CER 1.8 %, English WER 5.9 %)
# Memory a model takes once loaded (float32 on a CPU, half on a GPU) and per window decoded at once (5 beams):
# what the loader and batch_size() check against the free memory, so a big model never pushes the computer to swap
for _k, _v in MODELS.items():
    _v.setdefault("ram_gb", 3.2 if _v.get("kind") == "qwen" else 1.0)  # whisper-small fine-tunes: 242 M parameters
    _v.setdefault("window_mb", 450)
MAX_MODELS = 4  # models run on one file at once
MAX_LOADED = 2  # local models kept in memory at once (whisper-large is 3 GB in float32): the least recently used goes
IDLE_UNLOAD = float(os.environ.get("MODEL_IDLE_MINUTES", 2)) * 60  # a model nobody used for this long is dropped (RAM)
GEMINI = "gemini/"
SAMPLE_SETS = ["test_fleurs_km", "test_khm_asr_open", "test_fleurs_en"]  # held out: never seen in training
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
DTYPE = torch.float16 if DEVICE == "cuda" else torch.float32
# Windows decoded at once. GPU: 8. CPU: as many as free memory allows, at most 4 (measured on an 8-core Mac with
# whisper-small and 5 beams, 8 chunks: one at a time 161 s / +0.4 GB, 4 at once 109 s / +1.6 GB, 8 at once 236 s /
# +5.8 GB: the computer swapped). Chosen again before every batch, so a busy computer falls back to one at a time.
BATCH = 8 if DEVICE == "cuda" else 1  # default for single calls (live mode, relisten)
CPU_BATCH_MAX = 4
SPARE = 2 << 30  # free memory left untouched for the rest of the computer


def batch_size(key=None):
    if DEVICE == "cuda":
        return 8
    room = psutil.virtual_memory().available - SPARE
    per = (MODELS[key]["window_mb"] if key in MODELS else 450) << 20  # extra memory per window decoded at once
    return max(1, min(CPU_BATCH_MAX, int(room // per)))
if DEVICE == "cpu":  # leave one core to the person using the computer (costs ~2% speed on an 8-core Mac)
    torch.set_num_threads(max(1, torch.get_num_threads() - 1))
MIN_FREE = 3 << 30  # bytes of free memory wanted before another model is loaded next to the ones in memory


KHMER = re.compile("[\u1780-\u17ff]")
QWEN_TOKENS_PER_S = 12  # Qwen's tokenizer on Khmer: ~7-14 tokens per second of speech (test sets)
TOKENS_PER_S = {"km": 20, "en": 3}  # median text tokens per second of speech in the test sets: Khmer is token-heavy
PROMPT_TOKENS = 4  # <|startoftranscript|><|lang|><|transcribe|><|notimestamps|>


class Watch(StoppingCriteria):
    """Called by generate() after every token. stop: ends it early once a cancelled upload no longer wants its text
    (on a CPU one batch of 8 windows with beam search takes about a minute, too long to make a cancel wait).
    on_step(fraction): how far the batch has got, so the page's bar moves inside a batch instead of jumping from 0 to
    100 %. The batch ends with its longest text, expected at `expect` tokens; capped below 1 since that is a guess."""

    DRAFT_EVERY = 0.6  # s between drafts: decoding the running text is cheap, but not free

    def __init__(self, stop, on_step, expect, on_draft=None, decode=None, n=1, start=None):
        self.stop, self.on_step, self.expect = stop, on_step, max(expect, 1)
        self.on_draft, self.decode, self.n, self.last = on_draft, decode, n, 0.0
        self.start = PROMPT_TOKENS if start is None else start  # tokens before the answer (Qwen: the whole audio)

    def __call__(self, input_ids, scores, **kwargs):
        if self.on_step:
            self.on_step(min((input_ids.shape[1] - self.start) / self.expect, 0.95))
        if self.on_draft and time.time() - self.last > self.DRAFT_EVERY:
            # the text so far of each of the n windows in the batch: with beam search the rows come in one group per
            # window (2 x beams candidates each in current transformers), best first: the first row of a group is
            # the best guess so far
            self.last = time.time()
            rows = input_ids[::max(input_ids.shape[0] // self.n, 1)][:self.n, self.start:]
            self.on_draft([t.strip().rstrip("\ufffd") for t in self.decode(rows)])
        flag = bool(self.stop and self.stop())
        return torch.full((input_ids.shape[0],), flag, dtype=torch.bool, device=input_ids.device)


class Engine:
    """Loads models lazily and runs them one request at a time."""

    def __init__(self):
        self.loaded = collections.OrderedDict()  # least recently used first
        self.load_lock = threading.Lock()
        self.run_lock = threading.Lock()
        self.used = {}  # key -> when it was last asked for or last finished decoding
        self.users = collections.Counter()  # key -> decodes running + live sessions open: never unloaded while > 0

    @contextlib.contextmanager
    def using(self, key):
        self.users[key] += 1
        try:
            yield
        finally:
            self.users[key] -= 1
            self.used[key] = time.time()

    def unload_idle(self):
        """Drop models nobody has used for IDLE_UNLOAD seconds; the next request loads them again (a few seconds)."""
        with self.load_lock:
            idle = [k for k in self.loaded if self.users[k] <= 0 and time.time() - self.used.get(k, 0) > IDLE_UNLOAD]
            for k in idle:
                self.loaded.pop(k, None)
        if idle:
            gc.collect()
            print(f"unloaded idle model(s): {', '.join(idle)}", flush=True)

    def get(self, key):
        self.used[key] = time.time()
        if key in self.loaded:  # no lock once loaded: a first load of another model must not stall live decoding
            try:
                self.loaded.move_to_end(key)
                return self.loaded[key]
            except KeyError:  # dropped by another thread just now: load it again below
                pass
        with self.load_lock:
            if key not in self.loaded:
                while len(self.loaded) >= MAX_LOADED:  # whoever still uses a dropped model keeps its own reference
                    self.loaded.popitem(last=False)
                need = MODELS[key]["ram_gb"] * (0.5 if DEVICE == "cuda" else 1) * 2 ** 30 + SPARE
                if self.loaded and psutil.virtual_memory().available < max(need, MIN_FREE):
                    self.loaded.clear()  # short of memory: load alone rather than push the computer into swap
                    gc.collect()
                free, dtype = psutil.virtual_memory().available, DTYPE
                if DEVICE == "cpu" and free < need - SPARE / 2:
                    # float32 does not fit: bfloat16 takes half the memory (same text in our tests, ~50% slower on
                    # this CPU). If even that does not fit, say so instead of pushing the computer into swap.
                    half = MODELS[key]["ram_gb"] / 2 * 2 ** 30
                    if free < half + SPARE / 2:
                        raise MemoryError(f"{MODELS[key]['short']} needs about {MODELS[key]['ram_gb'] / 2:.1f} GB of "
                                          f"free memory and only {free / 2 ** 30:.1f} GB is free: close other apps, "
                                          "or pick a smaller model")
                    dtype = torch.bfloat16
                    print(f"{key}: only {free / 2 ** 30:.1f} GB free, loading in bfloat16", flush=True)
                path = MODELS[key]["path"]
                if MODELS[key].get("kind") == "qwen":
                    self.loaded[key] = qwen.load(path, dtype, DEVICE)  # float32 on a CPU: bf16 there is ~50% slower
                    return self.loaded[key]
                proc = WhisperProcessor.from_pretrained(path)
                model = WhisperForConditionalGeneration.from_pretrained(path, dtype=dtype).to(DEVICE).eval()
                model.config.forced_decoder_ids = None  # language is chosen below, never forced by the checkpoint
                model.generation_config.forced_decoder_ids = None
                self.loaded[key] = (proc, model)
            return self.loaded[key]

    def _detect(self, proc, model, feats):
        """Khmer or English per clip: compare only those two language tokens (99-way detection can drift)."""
        tok = proc.tokenizer
        ids = [tok.convert_tokens_to_ids(f"<|{l}|>") for l in ("km", "en")]
        sot = torch.full((feats.shape[0], 1), tok.convert_tokens_to_ids("<|startoftranscript|>"), device=DEVICE)
        logits = model(input_features=feats, decoder_input_ids=sot).logits[:, -1, :]
        return [("km", "en")[i] for i in logits[:, ids].argmax(-1).tolist()]

    def transcribe(self, key, wavs, language="auto", beams=5, stop=None, on_step=None, on_wait=None, on_hold=None,
                   on_draft=None):
        """wavs: list of 16 kHz float32 arrays (each up to 30 s). Returns (texts, languages).
        stop: optional function; when it returns True generation ends early (the caller throws the text away).
        on_hold(waiting): optional; True while another job has the model, False once this one has it.
        on_draft(i, texts): optional; the running text of wavs i, i+1, ... while they are decoded (local models).
        on_step(i, fraction): optional; called while batch i (of BATCH wavs) is being decoded.
        If the GPU is shared with another job (training, evaluation) and runs out of memory, retry in halves.
        A "gemini/<id>" key goes to Google instead (web/gemini.py), with the same arguments and results."""
        if key.startswith(GEMINI):
            return gemini.transcribe(key[len(GEMINI):], wavs, SR, language, stop, on_step, on_wait)
        if DEVICE == "cpu" and key in MODELS:
            beams = min(beams, MODELS[key].get("cpu_beams", beams))
        try:
            with self.using(key):
                return self._transcribe(key, wavs, language, beams, stop, on_step, on_hold, on_draft)
        except torch.cuda.OutOfMemoryError:
            pass  # retry outside the handler: inside it the failed call's tensors are still alive and block the retry
        torch.cuda.empty_cache()
        if len(wavs) == 1:
            with self.using(key):  # last resort: greedy decoding needs the least memory
                return self._transcribe(key, wavs, language, 1, stop)
        half = len(wavs) // 2
        a = self.transcribe(key, wavs[:half], language, beams, stop)
        b = self.transcribe(key, wavs[half:], language, beams, stop)
        return a[0] + b[0], a[1] + b[1]

    @torch.inference_mode()
    def _transcribe(self, key, wavs, language, beams, stop=None, on_step=None, on_hold=None, on_draft=None):
        proc, model = self.get(key)
        texts, langs = [], []
        is_qwen = MODELS[key].get("kind") == "qwen"
        size = max(len(wavs), 1) if on_step else BATCH  # a job's windows come sized by batch_size() already
        for i in range(0, len(wavs), size):
            if not is_qwen:  # Qwen's processor makes its own features, from the prompt and the audio together
                feats = proc.feature_extractor(wavs[i:i + size], sampling_rate=SR, return_tensors="pt")
                feats = feats.input_features.to(DEVICE, model.dtype)  # float32, or bfloat16 when memory is short
            # wait for the model in short steps: a job stopped while another one decodes must let go of its slot
            # now, not after that job's batch (a minute or more on a CPU)
            held = False
            while not self.run_lock.acquire(timeout=0.25):
                if on_hold and not held:
                    held = True
                    on_hold(True)
                if stop and stop():
                    return texts, langs
            try:
                if held:
                    on_hold(False)
                if stop and stop():  # cancelled while another job had the model
                    break
                if MODELS[key].get("kind") == "qwen":
                    part = wavs[i:i + size]

                    def criteria(start, part=part, i=i):  # built once the prompt (with the audio) is tokenized
                        if not (stop or on_step or on_draft):
                            return None
                        return StoppingCriteriaList([Watch(
                            stop, (lambda f: on_step(i, f)) if on_step else None,
                            max(len(w) / SR for w in part) * QWEN_TOKENS_PER_S,
                            (lambda t: on_draft(i, [qwen.clean(x) for x in t])) if on_draft else None,
                            functools.partial(proc.batch_decode, skip_special_tokens=True), len(part), start)])
                    t, lg = qwen.generate(proc, model, part, language, criteria)
                    texts += t
                    langs += lg
                    continue
                auto = MODELS[key].get("auto_lang")
                lang = ([auto] * feats.shape[0] if auto else self._detect(proc, model, feats)) if language == "auto" \
                    else [language] * feats.shape[0]
                expect = max(len(w) / SR * TOKENS_PER_S[lg] for w, lg in zip(wavs[i:i + size], lang))
                step = (lambda f, i=i: on_step(i, f)) if on_step else None
                draft = (lambda texts, i=i: on_draft(i, texts)) if on_draft else None
                halt = StoppingCriteriaList([Watch(stop, step, expect, draft, functools.partial(
                    proc.batch_decode, skip_special_tokens=True), feats.shape[0])]) if stop or on_step or on_draft else None
                ids = model.generate(feats, language=lang, task="transcribe", num_beams=beams, max_new_tokens=440,
                                     stopping_criteria=halt)
            finally:
                self.run_lock.release()
            new = [t.strip().rstrip("�") for t in proc.batch_decode(ids, skip_special_tokens=True)]  # cut-off byte
            texts += new
            # the language the text is really in: a fine-tune can answer the Khmer-or-English question wrongly and
            # still write Khmer (metythorn/whisper-large-v3 does), so the script decides when there is text
            langs += [("km" if KHMER.search(t) else "en") if t else lg for t, lg in zip(new, lang)]
        return texts, langs


engine = Engine()
app = FastAPI(title="Khmer/English speech test")
JOBS: dict[str, dict] = {}
class Slots:
    """At most `size` jobs work at once (each holds its whole recording in RAM), and the others wait in line,
    first come first served, so the page can say "2nd in line" and mean it. A waiting job can still be cancelled."""

    def __init__(self, size):
        self.size, self.busy, self.line = size, [], []
        self.cond = threading.Condition()

    def acquire(self, job):
        with self.cond:
            self.line.append(job["id"])
            try:
                while not (len(self.busy) < self.size and self.line[0] == job["id"]):
                    if job["_cancel"]:
                        raise Cancelled
                    self.cond.wait(0.5)
                self.busy.append(job["id"])
            finally:
                self.line.remove(job["id"])
                self.cond.notify_all()

    def release(self, job):
        with self.cond:
            if job["id"] in self.busy:
                self.busy.remove(job["id"])
            self.cond.notify_all()


JOB_SLOTS = Slots(2)
UPLOADS = ROOT / "logs" / "uploads"  # on disk: /tmp is a RAM disk on this machine
MAX_UPLOAD = 3 << 30
_hosts = (0.0, set())


def own_hosts():
    """The names and addresses this computer answers to (localhost, its Wi-Fi/LAN IPs). Re-read every 30 s because
    the address changes when the Wi-Fi (or a phone hotspot) hands out a new one."""
    global _hosts
    if time.time() - _hosts[0] > 30:
        names = {"localhost", "127.0.0.1", socket.gethostname()} | set(ipv4_addresses())
        _hosts = (time.time(), names)
    return _hosts[1]


def request_ok(headers, client_ip):
    """Only this computer's own names as Host (blocks DNS rebinding) and only private-network clients (the router
    should never forward the internet here, but this makes sure)."""
    host = headers.get("host", "").rsplit(":", 1)[0].strip("[]")
    try:
        ip = ipaddress.ip_address(client_ip)
        private = ip.is_private or ip.is_loopback or ip.is_link_local
    except ValueError:
        private = False
    return host in own_hosts() and private


def local_origin(origin):
    """A page opened from another website must not be able to use this server (a plain multipart POST or a
    websocket needs no CORS permission). Pages served by this server itself send our own host as Origin."""
    return not origin or urlparse(origin).hostname in own_hosts()


COOKIE = "ks_session"
OPEN_PATHS = {"/login", "/api/auth/login"}  # reachable before signing in (and /static/: the page's own css and js)
LOGIN_TRIES, LOGIN_WINDOW = 8, 900  # wrong passwords allowed per client address per 15 min
_login_fails: dict[str, list[float]] = collections.defaultdict(list)
db.init()


@app.middleware("http")
async def only_from_here(request, call_next):
    if not request_ok(request.headers, request.client.host if request.client else ""):
        return JSONResponse({"detail": "not allowed"}, status_code=403)
    if request.method != "GET" and not local_origin(request.headers.get("origin")):
        return JSONResponse({"detail": "cross-origin request refused"}, status_code=403)
    token, path = request.cookies.get(COOKIE), request.url.path
    request.state.user = await asyncio.to_thread(db.session_user, token) if token else None
    if request.state.user is None and path not in OPEN_PATHS and not path.startswith("/static/"):
        if path == "/":
            return RedirectResponse("/login", 303)
        return JSONResponse({"detail": "Sign in first", "error_code": "auth"}, status_code=401)
    return await call_next(request)


def account(request):
    """The signed-in user's id."""
    return request.state.user["id"]


@app.get("/login")
def login_page(request: Request):
    if request.state.user:
        return RedirectResponse("/", 303)
    return FileResponse(STATIC / "login.html", headers={"Cache-Control": "no-store"})


@app.post("/api/auth/login")
def login(request: Request, email: str = Form(...), password: str = Form(...)):
    ip = request.client.host if request.client else ""
    now = time.time()
    fails = _login_fails[ip] = [t for t in _login_fails[ip] if now - t < LOGIN_WINDOW]
    if len(fails) >= LOGIN_TRIES:
        wait = int(LOGIN_WINDOW - (now - fails[0])) // 60 + 1
        raise HTTPException(429, f"Too many wrong passwords. Try again in {wait} min.")
    user = db.verify_user(email[:200], password[:200])
    if user is None:
        fails.append(now)
        raise HTTPException(401, "Wrong email or password")
    _login_fails.pop(ip, None)
    out = JSONResponse({"email": user["email"]})
    out.set_cookie(COOKIE, db.new_session(user["id"]), max_age=db.SESSION_DAYS * 86400, httponly=True,
                   samesite="lax", secure=request.url.scheme == "https", path="/")
    return out


@app.post("/api/auth/logout")
def logout(request: Request):
    db.end_session(request.cookies.get(COOKIE))
    out = JSONResponse({"ok": True})
    out.delete_cookie(COOKIE, path="/")
    return out


@app.get("/api/auth/me")
def me(request: Request):
    return {"email": request.state.user["email"]}


@functools.lru_cache(maxsize=8)
def manifest_rows(name):
    return read_jsonl(PROC / f"{name}.jsonl")


# ---------------------------------------------------------------- file / clip pipeline
# A job goes queued -> probing (ffprobe: is there any sound at all?) -> converting (ffmpeg -> 16 kHz mono PCM16 WAV
# on disk: exactly what the model reads, kept so it can be downloaded) -> detecting (voice detector) -> transcribing.
# Each stage owns a slice of the overall progress bar; conversion of a long video is the slow part on a fast GPU.
STAGES = {"queued": (0, 0), "probing": (0, .02), "converting": (.02, .20), "detecting": (.20, .30),
          "transcribing": (.30, 1.0)}
FINISHED = ("done", "error", "cancelled")
IMAGE_CODECS = {"png", "mjpeg", "jpeg2000", "jpegls", "bmp", "gif", "webp", "tiff", "qoi"}
DOC_EXT = {".pdf", ".doc", ".docx", ".odt", ".rtf", ".txt", ".md", ".csv", ".xls", ".xlsx", ".ppt", ".pptx", ".zip",
           ".html", ".json", ".srt", ".vtt"}


class JobError(Exception):
    """A problem with the file itself, in words the page can show as they are."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Cancelled(Exception):
    pass


def update(job, **kv):
    """Every change to a running job goes through here. Once the user has cancelled, the worker must not write
    again (a late "transcribing" would bring a cancelled job back to life): it gets Cancelled and stops instead."""
    with job["_lock"]:
        if job["_cancel"]:
            raise Cancelled
        job.update(kv)


def set_stage(job, stage, message, sp=None, eta=None, detail=None):
    lo, hi = STAGES[stage]
    update(job, stage=stage, status=stage, message=message, stage_progress=sp, eta=eta, detail=detail,
           progress=round(lo + (hi - lo) * (sp or 0), 4))


def note(job, text, level="info", model=None):
    """One line of the job's activity log (shown under "Details" in the page)."""
    with job["_lock"]:
        job["log"] = (job["log"] + [{"t": round(time.time(), 2), "text": text, "level": level, "model": model}])[-200:]


def size_text(n):
    return f"{n / 1e6:.1f} MB" if n >= 1e6 else f"{n / 1e3:.0f} KB"


def stage_eta(t0, sp):
    """Seconds left in the current stage at its rate so far (None until there is enough to go by)."""
    el = time.time() - t0
    return round(el * (1 - sp) / sp, 1) if sp and sp > 0.02 and el > 1 else None


def clock(s):
    return f"{int(s // 60)}:{int(s % 60):02d}"


def tail(stderr, path, name):
    """The end of ffmpeg's complaint, as a short hint: one line, and the upload's original name instead of our
    temporary path."""
    msg = stderr.decode(errors="replace").replace(str(path), name)
    msg = re.sub(r"\s+", " ", re.sub(r"\[[\w:-]+ @ 0x[0-9a-f]+\] ?", "", msg)).strip()  # "[mp3 @ 0x7f..]" prefixes
    return f" ({msg[-200:]})" if msg else ""


def guess_not_media(path, name):
    """ffprobe could not read it: say what it probably is, from its first bytes and its extension."""
    with open(path, "rb") as f:
        head = f.read(2048)
    ext = Path(name).suffix.lower()
    if head.startswith(b"%PDF"):
        return "a PDF"
    if head[:4] in (b"\x89PNG", b"GIF8") or head[:3] == b"\xff\xd8\xff":
        return "an image"
    if ext in DOC_EXT or head.startswith(b"PK\x03\x04"):  # docx/xlsx/pptx are zip files
        return "a document"
    if all(b >= 32 or b in (9, 10, 13) for b in head):  # no control bytes: plain text (UTF-8 bytes are >= 128)
        return "a text document"
    return None


def probe(path, name):
    """ffprobe -> (media info for the page, index of the audio stream to convert). Raises JobError when there is
    nothing to transcribe."""
    try:
        p = subprocess.run(["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-print_format", "json",
                            "-show_format", "-show_streams", str(path)], capture_output=True, timeout=60)
        info = json.loads(p.stdout or b"{}") if p.returncode == 0 else {}
        err = p.stderr
    except (subprocess.TimeoutExpired, ValueError):
        info, err = {}, b""
    fmt, streams = info.get("format") or {}, info.get("streams") or []
    if not fmt:
        what = guess_not_media(path, name)
        if what:
            raise JobError("no_audio", f"This looks like {what}, it has no sound to transcribe")
        raise JobError("unreadable", "This isn't an audio or video format we can read" + tail(err, path, name))
    fname = fmt.get("format_name", "")

    def is_picture(s):  # cover art in an mp3/m4a, or a single image: not a video
        return s.get("disposition", {}).get("attached_pic") or (
            s.get("codec_name") in IMAGE_CODECS and (int(s.get("nb_frames") or 0) <= 1 or fname.endswith("_pipe")
                                                     or fname == "image2"))
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    pics = [s for s in streams if s.get("codec_type") == "video" and is_picture(s)]
    video = [s for s in streams if s.get("codec_type") == "video" and not is_picture(s)]
    if not audio:
        if fname == "tty" or guess_not_media(path, name) == "a text document":  # ffmpeg plays .txt as ANSI art
            raise JobError("no_audio", "This looks like a text document, it has no sound to transcribe")
        if video:
            raise JobError("no_audio", "This video has no sound track")
        if pics:
            raise JobError("no_audio", "This looks like an image, it has no sound to transcribe")
        if any(s.get("codec_type") == "subtitle" for s in streams):
            raise JobError("no_audio", "This looks like a subtitle file, it has no sound to transcribe")
        raise JobError("no_audio", "This file has no sound to transcribe")
    a = next((s for s in audio if s.get("disposition", {}).get("default")), audio[0])  # the main language track
    v = video[0] if video else {}
    ext = Path(name).suffix.lower().lstrip(".")
    names = fname.split(",")  # e.g. "mov,mp4,m4a,3gp,3g2,mj2": the one matching the extension says it best

    def num(x, cast=float):
        try:
            return cast(x)
        except (TypeError, ValueError):
            return None
    dur = num(fmt.get("duration")) or num(a.get("duration"))
    media = {"name": name, "size": num(fmt.get("size"), int) or os.path.getsize(path),
             "kind": "video" if video else "audio", "container": ext if ext in names else names[0],
             "duration": dur, "audio_codec": a.get("codec_name"), "video_codec": v.get("codec_name"),
             "width": v.get("width"), "height": v.get("height"), "sample_rate": num(a.get("sample_rate"), int),
             "channels": a.get("channels"), "bit_rate": num(fmt.get("bit_rate"), int)}
    return media, a["index"]


def convert(job, src, dst, media, stream):
    """ffmpeg -> 16 kHz mono PCM16 WAV. A Popen, so a cancel can kill it; `-progress` says how far it has got."""
    dur, what = media["duration"], "video" if media["kind"] == "video" else "audio"
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", str(src),  # no network URLs
           "-map", f"0:{stream}", "-vn", "-sn", "-dn", "-ac", "1", "-ar", str(SR), "-c:a", "pcm_s16le",
           "-progress", "pipe:1", "-nostats", "-y", str(dst)]
    t0 = time.time()
    set_stage(job, "converting", f"Converting {what} to 16 kHz mono audio", 0.0 if dur else None)
    with tempfile.TemporaryFile() as err:  # a file, not a pipe: a corrupt file can log more than a pipe holds
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=err, text=True)
        job["_proc"] = proc
        try:
            if job["_cancel"]:  # cancelled before _proc was set: the cancel request could not kill it
                proc.kill()
            for line in proc.stdout:
                key, _, val = line.strip().partition("=")
                if key == "out_time_us" and val.isdigit():  # "N/A" until the first packet
                    done = int(val) / 1e6
                    sp = min(done / dur, 1.0) if dur else None  # a browser recording often has no duration
                    el = time.time() - t0
                    set_stage(job, "converting", f"Converting {what} to 16 kHz mono audio" +
                              ("" if dur else f" ({clock(done)} so far)"), sp, stage_eta(t0, sp),
                              {"done_s": round(done, 1), "total_s": dur, "speed": round(done / el, 1) if el > 0.2 else None})
            proc.wait()
        finally:
            job["_proc"] = None
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        if job["_cancel"]:
            raise Cancelled
        if proc.returncode:
            err.seek(0)
            raise JobError("unreadable", "Could not convert this file" + tail(err.read(), src, media["name"]))


def find_speech(audio, opts, block=30 * SR, search=3 * SR, progress=None):
    """Speech segments in samples. Silero VAD keeps one recurrent state over its whole input and, on a long
    recording, drifts into missing whole sentences (on a 25 min test ~10% of the speech was never detected).
    So run it on ~30 s blocks, each with a fresh state, cut at the quietest 100 ms near each block end.
    progress(done, total) is called after each block."""
    cuts, frame = [0], SR // 10
    while len(audio) - cuts[-1] > block + search:
        c = cuts[-1] + block
        quiet = np.abs(audio[c - search:c + search])[:2 * search // frame * frame].reshape(-1, frame).mean(1)
        cuts.append(c - search + int(quiet.argmin()) * frame + frame // 2)
    cuts.append(len(audio))
    segs = []
    for k, (a, b) in enumerate(zip(cuts, cuts[1:])):
        segs += [{"start": v["start"] + a, "end": v["end"] + a} for v in get_speech_timestamps(audio[a:b], opts)]
        if progress:
            progress(k + 1, len(cuts) - 1, sum(s["end"] - s["start"] for s in segs) / SR)
    return segs


def make_windows(segs, max_len, max_gap=1.0):
    """Join neighbouring speech segments (gap <= max_gap s) into decode windows of at most max_len seconds.

    Khmer is token-heavy: ~20 s of fast speech can already need more than the decoder's 448 tokens,
    so windows stay at ~15 s, like the packed windows the model was trained on."""
    wins, cur = [], None
    for s in segs:
        st, en = s["start"] / SR, s["end"] / SR
        if cur and st - cur[1] <= max_gap and en - cur[0] <= max_len:
            cur[1] = en
        else:
            if cur:
                wins.append(cur)
            cur = [st, en]
    if cur:
        wins.append(cur)
    return wins


def score(ref, hyp):
    """Khmer: CER (spaces/punctuation ignored). English: WER."""
    if is_khmer(ref):
        r = cer_norm(ref)
        return {"metric": "CER", "value": 100 * jiwer.cer(r, cer_norm(hyp) or "x")} if r else None
    r = en_norm(ref)
    return {"metric": "WER", "value": 100 * jiwer.wer(r, en_norm(hyp) or "x")} if r else None


def work(job, src, cleanup, language, chunk):
    name = job["_name"]
    set_stage(job, "probing", "Reading the file")
    if os.path.getsize(src) == 0:
        raise JobError("empty", "This file is empty (0 bytes)")
    media, stream = probe(src, name)
    update(job, media=media)
    note(job, "Read the file: " + " · ".join(str(x) for x in [
        media["kind"].capitalize(), media["container"], media["duration"] and clock(media["duration"]),
        media["video_codec"] and f"{media['width']}×{media['height']} {media['video_codec']}",
        media["audio_codec"], media["sample_rate"] and f"{media['sample_rate'] / 1000:g} kHz",
        media["channels"] and f"{media['channels']} ch"] if x))
    fd, wav = tempfile.mkstemp(prefix="wav-", suffix=".wav", dir=UPLOADS)
    os.close(fd)
    job["_wav"] = wav  # set at once, so whoever forgets this job deletes the file
    try:
        convert(job, src, wav, media, stream)
    except BaseException:
        job["_wav"] = None
        Path(wav).unlink(missing_ok=True)
        raise
    if cleanup:  # the original is not needed any more (it can be gigabytes of video)
        Path(src).unlink(missing_ok=True)
        job["_src"] = None
    audio, _ = sf.read(wav, dtype="float32")
    if not len(audio):
        job["_wav"] = None
        Path(wav).unlink(missing_ok=True)
        raise JobError("empty", "This file has 0 seconds of audio")
    update(job, audio_seconds=len(audio) / SR, converted={
        "format": "wav", "sample_rate": SR, "channels": 1, "duration": len(audio) / SR,
        "size": os.path.getsize(wav), "url": f"/api/job/{job['id']}/audio"})
    note(job, f"Converted to 16 kHz mono WAV: {clock(len(audio) / SR)}, {size_text(os.path.getsize(wav))}", "ok")

    t0 = time.time()
    set_stage(job, "detecting", "Finding speech", 0.0, detail={"block": 0, "blocks": None, "speech_s": 0.0})

    def on_block(done, total, speech):
        set_stage(job, "detecting", f"Finding speech: part {done} of {total}", done / total,
                  stage_eta(t0, done / total), {"block": done, "blocks": total, "speech_s": round(speech, 1)})
    # split at short pauses (250 ms) so a chunk ends at a natural break, not mid-word when speech runs on
    segs = find_speech(audio, VadOptions(max_speech_duration_s=chunk, min_silence_duration_ms=250,
                                         speech_pad_ms=300, threshold=0.35), progress=on_block)
    wins = make_windows(segs, chunk)
    update(job, speech_seconds=sum(s["end"] - s["start"] for s in segs) / SR, windows=len(wins), windows_done=0,
           chunks=[{"start": round(a, 2), "end": round(b, 2)} for a, b in wins])
    job["_wins"], job["_language"] = wins, language  # kept with the WAV, so one model can be run again later
    note(job, f"Found speech: {len(wins)} chunk{'s' * (len(wins) != 1)}, {clock(job['speech_seconds'])} of speech"
         if wins else "No speech found", "ok" if wins else "warn")
    update(job, detail=None)
    run_models(job, audio, wins, language)


def short(key):
    return MODELS[key]["short"] if key in MODELS else key[len(GEMINI):] if key.startswith(GEMINI) else key


def update_run(job, run, **kv):
    """Like update(), for one model's run inside a job; the job's overall numbers follow from all its runs."""
    with job["_lock"]:
        if job["_cancel"]:
            raise Cancelled
        run.update(kv)
        runs = job["runs"]
        sp = sum(r["progress"] for r in runs) / len(runs)
        active = [r["eta"] for r in runs if r["stage"] == "transcribing" and r["eta"] is not None]
        left = sum(r["stage"] not in FINISHED for r in runs)
        lo, hi = STAGES["transcribing"]
        job.update(stage="transcribing", status="transcribing", stage_progress=sp, progress=round(lo + (hi - lo) * sp, 4),
                   eta=max(active) if active else None, segments=runs[0]["segments"],
                   windows_done=runs[0]["windows_done"], score=runs[0]["score"],
                   message=runs[0]["message"] if len(runs) == 1 else
                   f"Transcribing with {len(runs)} models" + (f" ({len(runs) - left} done)" if left < len(runs) else ""))


def run_one(job, run, audio, wins, language):
    """One model over every window, in batches. Each window gives one segment (even an empty one), so all the runs of a
    job line up row by row for the side-by-side view."""
    model, t0 = run["model"], time.time()
    if not wins:
        return update_run(job, run, stage="done", message="No speech found", progress=1.0, elapsed=0.0)
    update_run(job, run, started=round(time.time(), 2))
    if not model.startswith(GEMINI) and model not in engine.loaded:
        msg = "Loading the model" if downloaded(model) else \
            f"Downloading {short(model)} ({MODELS[model].get('size', '')}, first time only)"
        update_run(job, run, stage="loading", message=msg)
        note(job, msg, model=model)
        engine.get(model)
    t0 = time.time()
    update_run(job, run, stage="transcribing", message=f"Transcribing 0 / {len(wins)}")
    note(job, "Started transcribing" + (" (sent to Google)" if model.startswith(GEMINI) else ""), model=model)
    shown = [0.0]  # last time the in-batch progress was written: generate() calls back after every token

    def on_step(_, frac, i=0, n=0):
        if time.time() - shown[0] > 0.3:
            shown[0] = time.time()
            sp = (i + frac * n) / len(wins)
            update_run(job, run, progress=sp, eta=stage_eta(t0, sp))
    def on_wait(seconds):
        update_run(job, run, message=f"Gemini rate limit: trying again in {seconds:.0f} s")

    def on_draft(_, texts, i=0):  # the words so far of windows i, i+1, ...: the page types them into their rows
        update_run(job, run, drafts=[{"i": i + k, "text": t} for k, t in enumerate(texts) if t])

    def on_hold(waiting):  # the one model lock is busy with another file's batch
        update_run(job, run, stage="waiting" if waiting else "transcribing",
                   message="Waiting for the model: another file is using it" if waiting else
                   f"Transcribing {run['windows_done']} / {len(wins)}")
    cloud = model.startswith(GEMINI)
    i = 0
    while i < len(wins):
        # Gemini: many windows per request, few requests. Local: what memory allows right now (see batch_size)
        step = gemini.GROUP * gemini.PARALLEL if cloud else batch_size(model)
        part = wins[i:i + step]
        update_run(job, run, chunk={"from": i + 1, "to": i + len(part), "of": len(wins),
                                    "start": round(part[0][0], 2), "end": round(part[-1][1], 2)})
        texts, langs = engine.transcribe(model, [audio[int(a * SR):int(b * SR)] for a, b in part], language,
                                         stop=lambda: job["_cancel"],
                                         on_step=functools.partial(on_step, i=i, n=len(part)), on_wait=on_wait,
                                         on_hold=on_hold, on_draft=functools.partial(on_draft, i=i))
        new = [{"start": a, "end": b, "text": t, "lang": lg} for (a, b), t, lg in zip(part, texts, langs)]
        done = i + len(part)
        update_run(job, run, segments=run["segments"] + new, windows_done=done, drafts=[],  # new lists: readers keep theirs
                   progress=done / len(wins), eta=stage_eta(t0, done / len(wins)),
                   message=f"Transcribing {done} / {len(wins)}")
        i = done
    sc = score(job["reference"], " ".join(x["text"] for x in run["segments"])) if job.get("reference") else None
    update_run(job, run, stage="done", message="Done", progress=1.0, eta=None, score=sc, elapsed=time.time() - t0,
               chunk=None)
    note(job, f"Done in {clock(time.time() - t0)}" + (f" · {sc['metric']} {sc['value']:.1f}%" if sc else ""), "ok",
         model)


def run_safely(job, run, *args):
    """A model that fails (a Gemini quota, a download that breaks) only fails its own column."""
    try:
        run_one(job, run, *args)
    except Cancelled:
        pass
    except gemini.GeminiError as e:
        _fail_run(job, run, str(e), gemini_code(e), getattr(e, "retry_after", None))
    except MemoryError as e:  # the loader's own check, or a real out-of-memory while decoding
        _fail_run(job, run, str(e) or "Not enough free memory for this model", "memory")
    except Exception as e:
        _fail_run(job, run, f"{type(e).__name__}: {e}", "internal")


def gemini_code(e):
    """gemini_quota: the daily limit (retry once it resets, or use another model); gemini_rate: per-minute limit
    still hit after waiting; gemini_auth: the key; gemini: anything else from Google or the network."""
    code, status = getattr(e, "code", None), getattr(e, "status", "")
    return ("gemini_quota" if status == "DAILY" else "gemini_rate" if code == 429 else
            "gemini_auth" if code in (401, 403) or "API key" in str(e) else "gemini")


def _fail_run(job, run, message, code, retry_after=None):
    if not job["_cancel"]:
        note(job, message, "error", run["model"])
    try:
        update_run(job, run, stage="error", message=message, error=message, error_code=code, eta=None, chunk=None,
                   retry_at=round(time.time() + retry_after) if retry_after else None)
    except Cancelled:
        pass


def run_models(job, audio, wins, language, runs=None):
    """Local models take turns on the one CPU/GPU (those already in memory first, so nothing is loaded twice);
    Gemini models run at the same time, on Google's computers. runs: only these (a job run again)."""
    runs = job["runs"] if runs is None else runs
    local = [r for r in runs if not r["model"].startswith(GEMINI)]
    local.sort(key=lambda r: r["model"] not in engine.loaded)
    for k, r in enumerate(local[1:], 1):
        update_run(job, r, message=f"Waiting for {short(local[k - 1]['model'])}")

    def locals_in_turn():
        for r in local:
            if job["_cancel"]:
                return
            run_safely(job, r, audio, wins, language)
    threads = [threading.Thread(target=locals_in_turn, daemon=True)] + [
        threading.Thread(target=run_safely, args=(job, r, audio, wins, language), daemon=True)
        for r in runs if r["model"].startswith(GEMINI)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    if job["_cancel"]:
        raise Cancelled


def main_language(segments):
    """km or en: the language of most of the text."""
    count = collections.Counter()
    for s in segments:
        count[s.get("lang")] += len(s.get("text") or "")
    count.pop(None, None)
    return count.most_common(1)[0][0] if count else None


def to_flac(src, dst):
    """A 16 kHz WAV as FLAC (lossless, about half the size), a minute at a time so a long file never sits in RAM."""
    tmp = Path(str(dst) + ".tmp")
    with sf.SoundFile(src) as f, sf.SoundFile(tmp, "w", SR, 1, "PCM_16", format="FLAC") as out:
        for block in f.blocks(blocksize=60 * SR, dtype="int16"):
            out.write(block)
    tmp.replace(dst)


def summarize_later(tid):
    """Every new transcript gets a Gemini summary in the background, when a key is connected (the page shows how it
    goes, and can ask again)."""
    if gemini.api_key():
        db.set_summary(tid, "queued")
        threading.Thread(target=assistant.summarize, args=(tid,), daemon=True).start()


def record_job(job):
    """A finished upload goes into its account's History (storage/app.db): what was sent (the converted audio, as
    FLAC in storage/audio/, the file's name and details, the models) and what came back (every model's text and
    segments). Called again when a failed model is run again: the same row is updated."""
    if job["source"] != "upload" or not job.get("_user"):
        return  # test clips are not the user's own audio
    key = f"job:{job['id']}"
    audio = db.AUDIO / f"job-{job['id']}.flac"
    if not audio.exists() and job["_wav"] and os.path.exists(job["_wav"]):
        to_flac(job["_wav"], audio)
    with job["_lock"]:
        runs = [dict(r) for r in job["runs"]]
    outputs = [{"model": r["model"], "name": short(r["model"]), "status": r["stage"], "error": r["error"],
                "text": " ".join(s["text"] for s in r["segments"] if s["text"]),
                "segments": [{k: s[k] for k in ("start", "end", "text", "lang")} for s in r["segments"]]}
               for r in runs]
    best = next((o for o in outputs if o["status"] == "done" and o["text"]), None)
    text = best["text"] if best else ""
    old = db.transcript_by_key(key)
    tid = db.save_transcript(
        job["_user"], key, kind="file", name=job["name"], status="done",
        language=main_language(best["segments"]) if best else None, models=job["models"], media=job["media"],
        duration=job["audio_seconds"], audio_path=str(audio.relative_to(ROOT)) if audio.exists() else None,
        text=text, outputs=outputs)
    if text and (old is None or old["text"] != text):
        summarize_later(tid)
    note(job, "Saved to History", "ok")




def record_live(user_id, name, model, final=False):
    """Copy a live session's sentences into its History row (made when the session starts). final: the session has
    ended: its audio is put together as one FLAC (every utterance at its own time, silence between: FLAC packs silence
    to almost nothing) and the summary is asked for. A session in which nothing was said is dropped from History."""
    d = REC / name
    with REC_LOCK:
        rows = sorted(read_rows(d), key=lambda r: r["start"])
    key = f"live:{name}"
    text = " ".join(r["text"] for r in rows if r["text"])
    if final and not text:
        old = db.transcript_by_key(key)
        if old:
            db.delete_transcript(old["user_id"], old["id"])
        return
    segs = [{"start": r["start"], "end": r["end"], "text": r["text"], "lang": r["lang"], "status": r["status"]}
            for r in rows if r["text"]]
    fields = dict(text=text, language=main_language(segs), duration=max((r["end"] for r in rows), default=0.0),
                  outputs=[{"model": model, "name": short(model), "status": "done", "error": None, "text": text,
                            "segments": segs}])
    if final:
        audio = db.AUDIO / f"live-{name}.flac"
        try:
            if (d / "session.wav").exists():  # the whole session as it was heard
                to_flac(d / "session.wav", audio)
                seconds = sf.info(str(audio)).duration
            else:  # sessions recorded before session.wav existed: their utterances only
                seconds = live_audio(d, audio)
            fields["duration"] = max(fields["duration"], seconds)
            fields["audio_path"] = str(audio.relative_to(ROOT))
        except (OSError, RuntimeError, ValueError) as e:
            print(f"live session {name}: could not save its audio: {e}", flush=True)
        fields["status"] = "done"
    old = db.transcript_by_key(key)
    tid = db.save_transcript(user_id, key, **fields)
    if final and (old is None or old["summary_status"] == "none" or old["text"] != text):
        summarize_later(tid)


def live_audio(d, dst):
    """The session's utterances (clips/<id>.wav, times in clips.jsonl) laid out on one timeline -> seconds long."""
    times = sorted(read_jsonl(d / "clips.jsonl"), key=lambda c: c["start"]) if (d / "clips.jsonl").exists() else []
    tmp = Path(str(dst) + ".tmp")
    at = 0  # samples written so far
    with sf.SoundFile(tmp, "w", SR, 1, "PCM_16", format="FLAC") as out:
        for c in times:
            f = d / "clips" / f"{c['id']}.wav"
            if not f.exists():
                continue
            audio, _ = sf.read(f, dtype="int16")
            start = max(int(c["start"] * SR), at)  # never overlap the previous clip
            while at < start:
                n = min(start - at, 60 * SR)
                out.write(np.zeros(n, np.int16))
                at += n
            out.write(audio)
            at += len(audio)
    if not at:
        tmp.unlink(missing_ok=True)
        raise ValueError("no audio was recorded")
    tmp.replace(dst)
    return at / SR


def settle(job):
    """Finish the job once none of its runs is still going (a retried run may outlive the first pass)."""
    runs = job["runs"]
    if job["_cancel"] or any(r["stage"] not in FINISHED for r in runs):
        return
    if any(r["stage"] == "done" for r in runs):
        finish(job, "done", "Done" if any(r["segments"] for r in runs) else "No speech found in this file")
        try:
            record_job(job)
        except Exception as e:  # the history is a copy: never let it fail the job itself
            note(job, f"Could not save to History: {type(e).__name__}: {e}", "warn")
    else:
        first = next((r for r in runs if r["error"]), runs[0])
        finish(job, "error", first["error"] or "No model could transcribe this file", first["error_code"] or "internal")


def finish(job, stage, message, code=None):
    with job["_lock"]:
        if job["stage"] in FINISHED:  # already marked cancelled by the cancel request
            return
        if stage != "done":  # runs that never got to finish say why
            for r in job["runs"]:
                if r["stage"] not in FINISHED:
                    r.update(stage="cancelled" if stage == "cancelled" else "error", eta=None,
                             message="Cancelled" if stage == "cancelled" else message, error_code=code,
                             error=None if stage == "cancelled" else message)
        job["log"] = (job["log"] + [{"t": round(time.time(), 2), "level": {"done": "ok", "error": "error"}.get(stage, "warn"),
                                     "model": None, "text": f"{message} · {clock(time.time() - job['_t0'])} in all"
                                     if stage == "done" else message}])[-200:]
        job.update(stage=stage, status=stage, message=message, eta=None, error_code=code, detail=None,
                   error=message if stage == "error" else None, elapsed=time.time() - job["_t0"],
                   **({"progress": 1.0, "stage_progress": 1.0} if stage == "done" else {}))


@contextlib.contextmanager
def worker(job):
    """Counts the threads working on a job: "Run again" must wait until a stopped one has really let go, or two
    workers would share the job."""
    with job["_lock"]:
        job["_active"] += 1
    try:
        yield
    finally:
        with job["_lock"]:
            job["_active"] -= 1


def run_job(job, src, cleanup, language, chunk):
    with worker(job):
        _run_job(job, src, cleanup, language, chunk)


def _run_job(job, src, cleanup, language, chunk):
    try:
        JOB_SLOTS.acquire(job)
        try:
            job["_t0"] = time.time() - (job["elapsed"] or 0)  # a job run again keeps counting from where it stopped
            note(job, "Started")
            work(job, src, cleanup, language, chunk)
        finally:
            JOB_SLOTS.release(job)
        settle(job)
    except Cancelled:
        finish(job, "cancelled", "Cancelled", "cancelled")
    except JobError as e:
        finish(job, "error", str(e), e.code)
    except gemini.GeminiError as e:
        finish(job, "error", str(e), "gemini")
    except Exception as e:  # shown in the page
        finish(job, "error", f"Something went wrong: {type(e).__name__}: {e}", "internal")
    finally:
        # keep the original while it may still be needed: stopped (or failed for a reason other than the file)
        # before it was converted, it is what "Run again" starts from. forget() deletes it with the job.
        bad_file = job["error_code"] in ("no_audio", "unreadable", "empty")
        if cleanup and (job["converted"] or bad_file or job["id"] not in JOBS):
            Path(src).unlink(missing_ok=True)
            job["_src"] = None
        if job["id"] not in JOBS:  # forgotten while it ran
            forget(job)


def forget(job):
    """Drop a job's converted WAV (and stop it if it is still running)."""
    job["_cancel"] = True
    if job["_proc"]:
        job["_proc"].kill()
    for f in (job["_wav"], job["_src"] if job["_cleanup"] else None):
        if f:
            Path(f).unlink(missing_ok=True)


def sweep_uploads(age=3600):
    """Delete files nothing points at any more: jobs live only in memory, so a restart (or a crash) leaves its
    uploads and WAVs behind. Only files untouched for an hour: a second copy of the server (another port) may be
    using the same folder right now."""
    UPLOADS.mkdir(parents=True, exist_ok=True)
    mine = {j[k] for j in list(JOBS.values()) for k in ("_wav", "_src")}
    for f in UPLOADS.iterdir():
        try:
            if f.is_file() and str(f) not in mine and time.time() - f.stat().st_mtime > age:
                f.unlink()
        except OSError:
            pass


def sample_row(ref):
    manifest, _, idx = ref.partition(":")
    if manifest not in SAMPLE_SETS or not idx.isdigit():
        raise HTTPException(400, "bad sample reference")
    rows = manifest_rows(manifest)
    if int(idx) >= len(rows):
        raise HTTPException(400, "bad sample reference")
    return rows[int(idx)]


@app.post("/api/transcribe")
async def transcribe(request: Request, file: UploadFile | None = File(None), sample: str = Form(""),
                     model: str = Form("finetuned-v2"), models: str = Form(""), language: str = Form("auto"),
                     chunk: float = Form(15.0)):
    """models: several keys, comma-separated (up to 4): the file is read, converted and cut once, then every model
    transcribes the same windows. `model` alone still works."""
    keys = list(dict.fromkeys(k.strip() for k in (models or model).split(",") if k.strip()))
    if not 1 <= len(keys) <= MAX_MODELS or not all(map(valid_model, keys)) or language not in ("auto", "km", "en"):
        raise HTTPException(400, "bad model or language")
    sweep_uploads()
    runs = [{"model": k, "stage": "waiting", "message": "Waiting", "progress": 0.0, "eta": None, "windows_done": 0,
             "segments": [], "error": None, "error_code": None, "elapsed": None, "score": None, "retry_at": None,
             "chunk": None, "started": None, "drafts": []} for k in keys]
    job = {"id": uuid.uuid4().hex[:10], "model": keys[0], "models": keys, "runs": runs, "stage": "queued",
           "status": "queued",
           "message": "Waiting for another file to finish", "stage_progress": None, "progress": 0.0, "eta": None,
           "media": None, "converted": None, "audio_seconds": None, "speech_seconds": None, "windows": None,
           "windows_done": 0, "segments": [], "elapsed": None, "error": None, "error_code": None,
           "chunks": None, "created": round(time.time(), 2), "name": None, "size": None, "source": "sample" if sample else "upload",
           "log": [], "detail": None,
           "_lock": threading.Lock(), "_cancel": False, "_proc": None, "_wav": None, "_t0": time.time(), "_src": None,
           "_cleanup": False, "_chunk": min(max(chunk, 5), 20), "_language": language, "_active": 0,
           "_user": account(request)}
    if sample:
        row = sample_row(sample)  # a flac in the repo: converted like an upload, but never deleted
        path, cleanup, job["_name"] = str(ROOT / row["path"]), False, Path(row["path"]).name
        job["reference"], job["score"] = row["text"], None
    elif file is not None:
        suffix = re.sub(r"[^A-Za-z0-9.]", "", Path(file.filename or "").suffix)[:8] or ".bin"
        fd, path = tempfile.mkstemp(prefix="up-", suffix=suffix, dir=UPLOADS)
        size = 0
        try:
            with os.fdopen(fd, "wb") as f:
                while block := await file.read(1 << 20):
                    size += len(block)
                    if size > MAX_UPLOAD:
                        break
                    f.write(block)
        except BaseException:
            Path(path).unlink(missing_ok=True)
            raise
        if size > MAX_UPLOAD:
            Path(path).unlink(missing_ok=True)
            return JSONResponse({"detail": "This file is larger than 3 GB", "error_code": "too_large"}, 413)
        cleanup, job["_name"] = True, Path(file.filename or "").name[:200] or "upload" + suffix
        job["size"] = size
    else:
        raise HTTPException(400, "send a file or a sample")
    job.update(name=job["_name"], _src=path, _cleanup=cleanup)
    note(job, f"Received {job['name']}" + (f" ({size_text(job['size'])})" if job["size"] else "") +
         (f" · {len(keys)} models" if len(keys) > 1 else ""))
    for old in list(JOBS)[:-20]:
        forget(JOBS.pop(old))
    JOBS[job["id"]] = job
    threading.Thread(target=run_job, args=(job, path, cleanup, language, job["_chunk"]),
                     daemon=True).start()
    return {"id": job["id"]}


def get_job(job_id, request):
    """A job of the signed-in user (someone else's is "unknown", like one that does not exist)."""
    job = JOBS.get(job_id)
    if job is None or job["_user"] != account(request):
        raise HTTPException(404, "unknown job")
    return job


def can_restart(job):
    if job["stage"] not in ("cancelled", "error") or job["error_code"] in ("no_audio", "unreadable", "empty"):
        return False
    converted = job["converted"] and job["_wav"] and os.path.exists(job["_wav"]) and "_wins" in job
    return bool(converted or (job["_src"] and os.path.exists(job["_src"])))


def queue_info(job):
    """Where a waiting job stands: its place in line and what is in front of it (running first, then the line)."""
    if job["stage"] != "queued":
        return {"queue_position": None, "ahead": []}
    with JOB_SLOTS.cond:
        line, busy = list(JOB_SLOTS.line), list(JOB_SLOTS.busy)
    pos = line.index(job["id"]) if job["id"] in line else len(line)
    ahead = [JOBS[i] for i in busy + line[:pos] if i in JOBS and i != job["id"]]
    return {"queue_position": pos + 1, "ahead": [{"id": j["id"], "stage": j["stage"], "progress": j["progress"],
                                                  **({"name": j["name"], "message": j["message"]} if j["_user"] == job["_user"]
                                                     else {"name": "Another account's file", "message": ""})}
                                                 for j in ahead]}


def public(job, since=0, have=(), full=True):
    """The job as the page sees it. full=False: the list view (no texts, no log)."""
    with job["_lock"]:  # one snapshot, so the stage, the counts and the segments agree
        out = {k: v for k, v in job.items() if not k.startswith("_") and k not in ("segments", "runs", "log")
               and (full or k != "chunks")}
        segs, log = job["segments"], list(job["log"])
        runs = [dict(r) for r in job["runs"]]
    out.update(queue_info(job), can_restart=can_restart(job), total_segments=len(segs))
    for i, r in enumerate(runs):
        r["total_segments"] = len(r["segments"])
        r["segments"] = r["segments"][have[i] if i < len(have) else 0:] if full else []
    out["runs"] = runs
    if full:
        out["segments"], out["log"] = segs[max(since, 0):], log
    return out


@app.get("/api/jobs")
def jobs_list(request: Request):
    """Every job of this account the server remembers, newest first: also those started from another tab, device or
    page load. The slots count everyone's: they are shared."""
    jobs = sorted([j for j in list(JOBS.values()) if j["_user"] == account(request)], key=lambda j: -j["created"])
    with JOB_SLOTS.cond:
        busy = len(JOB_SLOTS.busy)
    return {"slots": {"running": busy, "max": JOB_SLOTS.size}, "jobs": [public(j, full=False) for j in jobs]}


@app.post("/api/jobs/clear")
def jobs_clear(request: Request):
    done = [i for i, j in list(JOBS.items()) if j["stage"] in FINISHED and j["_user"] == account(request)]
    for i in done:
        forget(JOBS.pop(i))
    return {"ok": True, "removed": len(done)}


@app.post("/api/job/{job_id}/restart")
def restart_job(request: Request, job_id: str):
    """Run a stopped or failed job again from what the server still has: the converted WAV (only the models that did
    not finish run again) or, if it was stopped before conversion, the original upload."""
    job = get_job(job_id, request)
    for _ in range(60):  # a stop takes effect at the next token or block: give the old worker time to let go
        if not job["_active"]:
            break
        time.sleep(0.25)
    with job["_lock"]:
        if job["_active"]:
            raise HTTPException(409, "still stopping: try again in a few seconds")
        if not can_restart(job):
            raise HTTPException(409, "this file is no longer kept: upload it again"
                                if job["stage"] in ("cancelled", "error") else "only a stopped or failed job can run again")
        again = [r for r in job["runs"] if r["stage"] != "done"]
        converted = bool(job["converted"] and job["_wav"] and os.path.exists(job["_wav"]) and "_wins" in job)
        for r in again:
            r.update(stage="waiting", message="Waiting", progress=0.0, eta=None, windows_done=0, segments=[], drafts=[],
                     error=None, error_code=None, elapsed=None, score=None, retry_at=None, chunk=None, started=None)
        if job["runs"][0] in again:
            job.update(segments=[], windows_done=0, score=None)
        job.update(_cancel=False, stage="queued", status="queued", message="Waiting for another file to finish",
                   error=None, error_code=None, eta=None, detail=None, stage_progress=None,
                   progress=job["progress"] if converted else 0.0)
        job["log"] = (job["log"] + [{"t": round(time.time(), 2), "text": "Run again", "level": "info",
                                     "model": None}])[-200:]
    if converted:
        def resume():
            with worker(job):
                _resume()

        def _resume():
            try:
                JOB_SLOTS.acquire(job)
                try:
                    job["_t0"] = time.time() - (job["elapsed"] or 0)
                    note(job, "Started again")
                    audio, _ = sf.read(job["_wav"], dtype="float32")
                    run_models(job, audio, job["_wins"], job["_language"], again)
                finally:
                    JOB_SLOTS.release(job)
                settle(job)
            except Cancelled:
                finish(job, "cancelled", "Cancelled", "cancelled")
            except Exception as e:
                finish(job, "error", f"Something went wrong: {type(e).__name__}: {e}", "internal")
        threading.Thread(target=resume, daemon=True).start()
    else:
        job.update(media=None, converted=None, segments=[])
        threading.Thread(target=run_job, args=(job, job["_src"], job["_cleanup"], job["_language"], job["_chunk"]),
                         daemon=True).start()
    return {"ok": True}


@app.get("/api/job/{job_id}")
def job_status(request: Request, job_id: str, since: int = 0, since_runs: str = ""):
    """since: segments of the primary model the page already has; since_runs: the same per run ("12,12,3")."""
    have = [int(x) if x.strip().isdigit() else 0 for x in since_runs.split(",")] if since_runs else []
    return JSONResponse(public(get_job(job_id, request), since, have))


@app.post("/api/job/{job_id}/cancel")
def cancel_job(request: Request, job_id: str):
    """Marked cancelled at once (the page sees it on its next poll); ffmpeg is killed, and the worker stops at its
    next check (between voice-detector blocks, or inside generate() via Watch)."""
    job = get_job(job_id, request)
    with job["_lock"]:
        if job["stage"] in FINISHED:
            return {"ok": True}
        job["_cancel"] = True
        job.update(stage="cancelled", status="cancelled", message="Cancelled", eta=None, error_code="cancelled",
                   elapsed=time.time() - job["_t0"])
        for r in job["runs"]:
            if r["stage"] not in FINISHED:
                r.update(stage="cancelled", message="Cancelled", eta=None, error_code="cancelled", chunk=None)
        job["detail"] = None
        job["log"] = (job["log"] + [{"t": round(time.time(), 2), "text": "Stopped", "level": "warn", "model": None}])[-200:]
    proc = job["_proc"]
    if proc:
        proc.kill()
    return {"ok": True}


@app.post("/api/job/{job_id}/retry")
def retry_job_run(request: Request, job_id: str, model: str = Form(...), new_model: str = Form("")):
    """Run one failed (or stopped) model of a job again, on the WAV and windows already made: nothing is uploaded or
    converted twice. new_model: run a different model in its place (e.g. another Gemini model after a daily limit)."""
    job = get_job(job_id, request)
    new_model = new_model.strip() or model
    with job["_lock"]:
        run = next((r for r in job["runs"] if r["model"] == model), None)
        if run is None or run["stage"] not in ("error", "cancelled"):
            raise HTTPException(409, "only a failed or stopped model can be run again")
        if job["_cancel"] or "_wins" not in job or not job["_wav"] or not os.path.exists(job["_wav"]):
            raise HTTPException(409, "this file is no longer kept: upload it again")
        if not valid_model(new_model) or (new_model != model and new_model in job["models"]):
            raise HTTPException(400, "bad model, or it is already in this job")
        run.update(model=new_model, stage="waiting", message="Waiting", progress=0.0, eta=None, windows_done=0, drafts=[],
                   segments=[], error=None, error_code=None, elapsed=None, score=None, retry_at=None)
        job["models"] = [r["model"] for r in job["runs"]]
        job["model"] = job["models"][0]
        if run is job["runs"][0]:  # the top-level texts are the first model's: they start again too
            job.update(segments=[], windows_done=0, score=None)
        if job["stage"] in FINISHED:  # open the job again; its time keeps counting from where it stopped
            job["_t0"] = time.time() - (job["elapsed"] or 0)
            job.update(stage="transcribing", status="transcribing", error=None, error_code=None, elapsed=None)

    def again():
        with worker(job):
            _again()

    def _again():
        try:
            JOB_SLOTS.acquire(job)
            try:
                audio, _ = sf.read(job["_wav"], dtype="float32")
                run_safely(job, run, audio, job["_wins"], job["_language"])
            finally:
                JOB_SLOTS.release(job)
        except Cancelled:
            pass
        finally:
            settle(job)
    threading.Thread(target=again, daemon=True).start()
    return {"ok": True, "model": new_model}


@app.get("/api/job/{job_id}/peaks")
def job_peaks(request: Request, job_id: str, n: int = 800):
    """The shape of the whole recording for the page's waveform: n loudness values 0..1 (peak per slice, scaled so
    the loudest slice is 1), read from the converted WAV."""
    job = get_job(job_id, request)
    wav = job["_wav"]
    if not job["converted"] or not wav or not os.path.exists(wav):
        raise HTTPException(404, "not converted yet")
    n = min(max(n, 50), 4000)
    key = f"_peaks{n}"
    if key not in job:
        audio, _ = sf.read(wav, dtype="float32")
        size = max(len(audio) // n, 1)
        peaks = np.abs(audio[:size * n].reshape(-1, size)).max(axis=1) if len(audio) >= n else np.abs(audio)
        top = float(peaks.max()) or 1.0
        job[key] = [round(float(p) / top, 3) for p in peaks]
    return {"peaks": job[key], "duration": job["converted"]["duration"]}


@app.get("/api/job/{job_id}/audio")
def job_audio(request: Request, job_id: str):
    """The converted 16 kHz mono WAV: exactly what the model heard."""
    job = get_job(job_id, request)
    wav = job["_wav"]
    if not job["converted"] or not wav or not os.path.exists(wav):
        raise HTTPException(404, "no converted audio for this job")
    return FileResponse(wav, media_type="audio/wav", filename=f"{Path(job['_name']).stem or 'audio'}-16k.wav")


@app.get("/api/samples")
def samples(n: int = 8):
    rows = []
    for name in SAMPLE_SETS:
        rows += [{"manifest": name, "index": i, "lang": r["lang"], "source": r["source"],
                  "duration": r["duration"], "text": r["text"]}
                 for i, r in enumerate(manifest_rows(name)) if 3 <= r["duration"] <= 20]
    return random.sample(rows, min(max(n, 1), 50))


@app.get("/api/sample_audio")
def sample_audio(manifest: str, index: int):
    return FileResponse(ROOT / sample_row(f"{manifest}:{index}")["path"], media_type="audio/flac")


def valid_model(key):
    """A local model, or "gemini/<id>" once a key is set (the id goes into Google's URL: plain names only)."""
    return key in MODELS or (bool(re.fullmatch(r"gemini/[a-z0-9][a-z0-9.\-]{1,80}", key))
                             and bool(gemini.api_key()))


@functools.lru_cache(maxsize=32)
def _in_hf_cache(repo):
    from huggingface_hub import try_to_load_from_cache
    return isinstance(try_to_load_from_cache(repo, "config.json"), str)


def downloaded(key):
    path = MODELS[key]["path"]
    if path.startswith("/"):
        return Path(path).exists()
    if _in_hf_cache(path):  # cached as True only: a "no" is asked again, since it changes after the first use
        return True
    _in_hf_cache.cache_clear()
    return False


def model_list():
    out = []
    for k, v in MODELS.items():
        have = downloaded(k)
        sub = v["sub"] + ("" if have or "size" not in v else f" · {v['size']} download")
        out.append({"key": k, "label": f"{v['short']} ({sub})", "short": v["short"], "sub": sub, "group": v["group"],
                    "cloud": False, "ready": have or not v["path"].startswith("/"), "loaded": k in engine.loaded,
                    "downloaded": have, "size": None if have else v.get("size")})
    for m in gemini.cached_models():
        out.append({"key": GEMINI + m["id"], "label": f"{m['name']} (Google cloud)", "short": m["name"],
                    "sub": "Google cloud", "group": "gemini", "cloud": True, "ready": True, "loaded": True,
                    "downloaded": True, "size": None})
    return out


def gemini_state(error=None):
    models = gemini.cached_models()
    return {"configured": bool(gemini.api_key()), "key_hint": gemini.hint(gemini.api_key()),
            "source": gemini.key_source(), "default_model": GEMINI + models[0]["id"] if models else None,
            "error": error or _gemini_error[0]}


_gemini_error = [None]  # why the model list could not be read (offline, key revoked...), shown in the dialog


def refresh_gemini(key=None):
    try:
        gemini.list_models(key, refresh=True)
        _gemini_error[0] = None
    except gemini.GeminiError as e:
        _gemini_error[0] = str(e)


@app.get("/api/info")
def info(request: Request):
    if gemini.api_key() and not gemini.cached_models() and not _gemini_error[0]:
        threading.Thread(target=refresh_gemini, daemon=True).start()  # filled in by the next poll
    return {"device": torch.cuda.get_device_name(0) if DEVICE == "cuda" else "cpu", "models": model_list(),
            "gemini": gemini_state(), "user": {"email": request.state.user["email"]}}


@app.post("/api/gemini/key")
def gemini_key(key: str = Form(...)):
    """Checked by listing models with it before it is saved: a key Google refuses is never kept."""
    key = key.strip()
    if not re.fullmatch(r"[A-Za-z0-9_\-.]{20,200}", key):
        raise HTTPException(400, "That doesn't look like a Gemini API key (it usually starts with AIza)")
    try:
        found = gemini.list_models(key, refresh=True)
    except gemini.GeminiError as e:
        raise HTTPException(400, str(e).replace("Gemini rejected the API key", "Google rejected this key"))
    if not found:
        raise HTTPException(400, "This key works, but it has no Gemini models that can transcribe")
    gemini.save_key(key)
    gemini.list_models(key)  # save_key cleared the cache: fill it again from what we just read
    _gemini_error[0] = None
    return {"ok": True, "key_hint": gemini.hint(key), "models": [m for m in model_list() if m["cloud"]],
            "default_model": gemini_state()["default_model"]}


@app.delete("/api/gemini/key")
def gemini_key_delete():
    gemini.delete_key()
    _gemini_error[0] = None
    if gemini.api_key():  # GEMINI_API_KEY in the environment: nothing we can delete
        threading.Thread(target=refresh_gemini, daemon=True).start()
    return {"ok": True, "source": gemini.key_source()}


@app.get("/api/gemini/models")
def gemini_models(refresh: bool = False):
    if refresh:
        refresh_gemini()
    return {"models": [m for m in model_list() if m["cloud"]], "default_model": gemini_state()["default_model"]}


# ---------------------------------------------------------------- live microphone

from .livevad import FRAME, Segmenter  # noqa: E402

# Every live session is kept on disk, so it can be replayed, re-listened, corrected and later used for training:
#   recordings/<session>/session.wav             everything the microphone sent, start to Stop (the sentence times
#                                                are positions in it)
#   recordings/<session>/clips/<id>.wav          each utterance as the voice detector cut it
#   recordings/<session>/sentences/<a>-<b>.wav  utterances a..b joined by the second pass
#   recordings/<session>/transcript.jsonl       one row per sentence, in the training-manifest format
#                                                (path relative to the project, text, lang, duration) plus times/status
REC = ROOT / "recordings"
REC_LOCK = threading.Lock()
SESSION_RE = re.compile(r"^\d{8}-\d{6}(-\d+)?$")
KEY_RE = re.compile(r"^\d+(-\d+)?$")
JOIN_GAP = 1.5   # s: utterances closer than this are re-listened together (one sentence cut by a short pause)
JOIN_MAX = 15.0  # s: longest joined audio (Khmer is token-heavy: the decoder holds only 448 tokens)
JOIN_SIL = np.zeros(int(0.3 * SR), np.float32)
RECORDING = set()  # sessions whose session.wav is still being written (its header is final only once closed)


def new_session():
    base = time.strftime("%Y%m%d-%H%M%S")
    name, i = base, 1
    while (REC / name).exists():
        i += 1
        name = f"{base}-{i}"
    (REC / name / "clips").mkdir(parents=True)
    return name


def session_dir(name, request):
    """A live session of the signed-in user. Sessions recorded before accounts existed have no owner: anyone signed
    in may open those."""
    if not SESSION_RE.match(name or "") or not (REC / name).is_dir():
        raise HTTPException(404, "unknown session")
    row = db.transcript_by_key(f"live:{name}")
    if row and row["user_id"] != account(request):
        raise HTTPException(404, "unknown session")
    return REC / name


def read_rows(d):
    f = d / "transcript.jsonl"
    return read_jsonl(f) if f.exists() else []


def write_rows(d, rows):
    rows.sort(key=lambda r: r["start"])
    tmp = d / "transcript.jsonl.tmp"
    tmp.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
    tmp.replace(d / "transcript.jsonl")


def update_rows(d, fn):
    """Read-modify-write transcript.jsonl under one lock (the live socket and the edit endpoint both write it)."""
    with REC_LOCK:
        rows = read_rows(d)
        out = fn(rows)
        write_rows(d, rows)
        return out


def clip_path(d, key):
    return d / ("clips" if "-" not in key else "sentences") / f"{key}.wav"


def make_row(d, key, text, lang, start, end, clips, status, model):
    return {"key": key, "path": str(clip_path(d, key).relative_to(ROOT)), "text": text, "lang": lang,
            "duration": round(end - start, 2), "start": round(start, 2), "end": round(end, 2),
            "source": "live", "clips": clips, "status": status, "model": model}


@app.websocket("/ws/live")
async def live(ws: WebSocket, model: str = "finetuned-v2", language: str = "auto", pause: float = 0.8):
    """Two passes over a queue: every utterance gets a fast greedy transcript as soon as the speaker pauses ("quick"),
    then, while nobody is waiting, the stored audio is listened to again with beam search ("refine"), with short
    neighbouring utterances joined so the model hears the whole sentence. Quick jobs always go first."""
    if not request_ok(ws.headers, ws.client.host if ws.client else "") or not local_origin(ws.headers.get("origin")):
        await ws.close(code=1008)
        return
    await ws.accept()
    user = await asyncio.to_thread(db.session_user, ws.cookies.get(COOKIE))
    if user is None:
        await ws.send_json({"type": "error", "message": "You are signed out: reload the page and sign in again."})
        await ws.close(code=1008)
        return
    if not valid_model(model) or language not in ("auto", "km", "en"):
        await ws.close(code=1008)
        return
    cloud = model.startswith(GEMINI)
    try:
        if not cloud:
            await asyncio.to_thread(engine.get, model)  # load now, so the first utterance is not slow
    except Exception as e:  # out of memory, offline first download...: tell the page instead of a silent close
        await ws.send_json({"type": "error", "message": f"could not load the model: {type(e).__name__}: {e}"})
        await ws.close()
        return
    seg = Segmenter(pause=min(max(pause, 0.3), 3.0))
    name = new_session()
    d = REC / name
    await asyncio.to_thread(db.save_transcript, user["id"], f"live:{name}", kind="live", name="Live microphone",
                            status="recording", language=language if language != "auto" else None, models=[model])
    synced = [0.0]

    async def sync(final=False):
        """The History row follows the transcript: at most every few seconds while recording, and once at the end."""
        if final or time.time() - synced[0] > 3:
            synced[0] = time.time()
            try:
                await asyncio.to_thread(record_live, user["id"], name, model, final)
            except Exception as e:
                print(f"live session {name}: could not save to History: {type(e).__name__}: {e}", flush=True)
    quick, refine = collections.deque(), collections.deque()
    partial = None  # newest draft of the sentence still being spoken; decoded only when nothing else waits
    group = []  # finished utterances (uid, audio, start, end) waiting to be joined for the second pass
    wake, closing = asyncio.Event(), False

    async def send(obj):
        try:
            await ws.send_json(obj)
        except Exception:
            pass

    async def send_queue(running=None):
        checking = sum(j[0] == "refine" for j in refine) + (running == "refine")  # not the end-of-stop marker
        await send({"type": "queue", "waiting": len(quick), "checking": checking})

    def close_group():
        if cloud:  # Gemini: no second, careful pass (no beam search to gain, and every request counts)
            group.clear()
        if group:
            refine.append(("refine", list(group)))
            group.clear()
            wake.set()

    async def decode(audio, beams):
        texts, langs = await asyncio.to_thread(engine.transcribe, model, [audio], language, beams)
        return texts[0], langs[0]

    async def decoder():
        nonlocal partial
        while not closing:
            if quick:
                job = quick.popleft()
            elif refine:
                job = refine.popleft()
            elif partial is not None and not cloud:  # Gemini: no drafts, each one would be a paid request
                job, partial = partial, None
            else:
                wake.clear()
                await wake.wait()
                continue
            kind = job[0]
            await send_queue(kind)
            t0 = time.time()
            try:
                if kind == "sync":  # everything queued before the flush has been sent
                    await send({"type": "sync"})
                elif kind == "partial":
                    _, uid, audio, start = job
                    text, lang = await decode(audio, 1)
                    await send({"type": "partial", "id": uid, "text": text, "lang": lang, "start": start})
                elif kind == "quick":
                    _, uid, audio, start, end = job
                    text, lang = await decode(audio, 1)
                    key = str(uid)

                    def put(rows):
                        rows.append(make_row(d, key, text, lang, start, end, [uid], "quick", model))
                    if text:
                        await asyncio.to_thread(update_rows, d, put)
                        await sync()
                    await send({"type": "final", "id": uid, "key": key, "text": text, "lang": lang,
                                "start": start, "end": end, "took": time.time() - t0})
                else:  # refine
                    members = job[1]
                    ids = [m[0] for m in members]
                    keys = {str(i) for i in ids}
                    rows = await asyncio.to_thread(read_rows, d)
                    if any(r["key"] in keys and r["status"] == "edited" for r in rows):
                        await send({"type": "refined", "ids": ids, "skipped": True})  # never overwrite the user's text
                        await send_queue()
                        continue
                    await send({"type": "checking", "ids": ids})
                    parts = []
                    for m in members:
                        parts += [m[1], JOIN_SIL]
                    audio = np.concatenate(parts[:-1])
                    text, lang = await decode(audio, 5)
                    start, end = members[0][2], members[-1][3]
                    key = str(ids[0]) if len(ids) == 1 else f"{ids[0]}-{ids[-1]}"
                    if len(ids) > 1:
                        (d / "sentences").mkdir(exist_ok=True)
                        await asyncio.to_thread(sf.write, clip_path(d, key), audio, SR, subtype="PCM_16")

                    def swap(rows):
                        if any(r["key"] in keys and r["status"] == "edited" for r in rows):
                            return False  # edited while we were decoding
                        rows[:] = [r for r in rows if r["key"] not in keys]
                        if text:
                            rows.append(make_row(d, key, text, lang, start, end, ids, "checked", model))
                        return True
                    if await asyncio.to_thread(update_rows, d, swap):
                        await sync()
                        await send({"type": "refined", "ids": ids, "key": key, "text": text, "lang": lang,
                                    "start": start, "end": end, "took": time.time() - t0})
                    else:
                        await send({"type": "refined", "ids": ids, "skipped": True})
            except Exception as e:
                await send({"type": "error", "message": f"{type(e).__name__}: {e}"})
            await send_queue()

    task = asyncio.create_task(decoder())
    # the whole session, written as it arrives (never held in RAM): the page sends audio all the time, pauses too
    rec = sf.SoundFile(d / "session.wav", "w", SR, 1, "PCM_16")
    RECORDING.add(name)

    def end_recording():  # on Stop (no more audio comes) or when the page goes away
        if not rec.closed:
            rec.close()
            RECORDING.discard(name)
    await send({"type": "ready", "session": name, "folder": str(d)})
    if not cloud:
        engine.users[model] += 1  # silence between utterances can be long: keep the model while the page listens
    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            flushed = False
            if msg.get("bytes"):
                raw = np.frombuffer(msg["bytes"], np.int16)
                if not rec.closed:
                    rec.write(raw)
                events = await asyncio.to_thread(seg.feed, raw.astype(np.float32) / 32768)
            elif msg.get("text") == "flush":
                end_recording()
                await send({"type": "recorded"})  # session.wav is complete: the page may offer it now
                events = await asyncio.to_thread(seg.feed, np.zeros(0, np.float32), True)
                flushed = True
            else:
                continue
            for ev in events:
                if ev[0] == "state":
                    await send({"type": "state", "state": ev[1]})
                elif ev[0] == "final":
                    _, uid, audio, start, end = ev
                    await asyncio.to_thread(sf.write, d / "clips" / f"{uid}.wav", audio, SR, subtype="PCM_16")
                    with open(d / "clips.jsonl", "a", encoding="utf-8") as f:  # where each clip sits in the session
                        f.write(json.dumps({"id": uid, "start": round(start, 3), "end": round(end, 3)}) + "\n")
                    if group and (start - group[-1][3] > JOIN_GAP or
                                  sum(len(m[1]) for m in group) / SR + 0.3 * len(group) + (end - start) > JOIN_MAX):
                        close_group()
                    group.append((uid, audio, start, end))
                    quick.append(("quick", uid, audio, start, end))
                    partial = None
                    wake.set()
                    await send({"type": "queued", "id": uid, "start": start, "end": end})
                    await send_queue()
                else:  # partial: replaces any older draft
                    partial = ("partial", *ev[1:])
                    wake.set()
            # a long enough silence after the last utterance: its group is complete
            if group and not seg.speaking and seg.t * FRAME / SR - group[-1][3] > JOIN_GAP:
                close_group()
            if flushed:  # the page closes the socket when it sees this
                close_group()
                partial = None
                refine.append(("sync",))
                wake.set()
    except WebSocketDisconnect:
        pass
    finally:
        end_recording()
        closing = True  # nobody is listening any more: do not decode what is still queued
        quick.clear()
        refine.clear()
        wake.set()
        try:
            await task
        finally:
            if not cloud:
                engine.users[model] -= 1
                engine.used[model] = time.time()
            await sync(final=True)


@app.get("/api/live/clip")
def live_clip(request: Request, session: str, key: str):
    d = session_dir(session, request)
    if not KEY_RE.match(key) or not clip_path(d, key).exists():
        raise HTTPException(404, "unknown clip")
    return FileResponse(clip_path(d, key), media_type="audio/wav")


@app.get("/api/live/recording")
def live_recording(request: Request, session: str):
    """The whole session as one WAV (16 kHz mono), once Stop was pressed."""
    d = session_dir(session, request)
    if session in RECORDING:
        raise HTTPException(409, "still recording: press Stop first")
    if not (d / "session.wav").exists():
        raise HTTPException(404, "this session was recorded before whole-session recordings were kept")
    return FileResponse(d / "session.wav", media_type="audio/wav", filename=f"live-{session}.wav")


@app.post("/api/live/relisten")
def live_relisten(request: Request, session: str = Form(...), key: str = Form(...), model: str = Form("finetuned-v2"),
                  language: str = Form("auto")):
    """Transcribe one stored sentence again (careful beam search), e.g. with the other model. Changes nothing."""
    d = session_dir(session, request)
    if not KEY_RE.match(key) or not clip_path(d, key).exists() or not valid_model(model) \
            or language not in ("auto", "km", "en"):
        raise HTTPException(404, "unknown clip or model")
    audio, _ = sf.read(clip_path(d, key), dtype="float32")
    t0 = time.time()
    try:
        texts, langs = engine.transcribe(model, [audio], language, 5)
    except Exception as e:
        raise HTTPException(500, f"{type(e).__name__}: {e}")
    return {"text": texts[0], "lang": langs[0], "model": model, "took": time.time() - t0}


@app.post("/api/live/edit")
def live_edit(request: Request, session: str = Form(...), key: str = Form(...), text: str = Form(...)):
    """Correct a sentence by hand. The model's own text is kept in `model_text`; status becomes `edited` and the
    second pass will not overwrite it. The session's History row follows."""
    d = session_dir(session, request)
    text = re.sub(r"\s+", " ", text).strip()

    def edit(rows):
        for r in rows:
            if r["key"] == key:
                r.setdefault("model_text", r["text"])
                r["text"], r["status"] = text, "edited"
                return r
        return None
    row = update_rows(d, edit)
    if row is None:
        raise HTTPException(404, "this sentence was just re-listened and replaced: edit the new one")
    saved = db.transcript_by_key(f"live:{session}")
    if saved:
        record_live(saved["user_id"], session, row["model"])  # the text only: audio and summary stay
    return row


# ---------------------------------------------------------------- history and Ask AI
# Every finished upload and live session of an account is kept in storage/app.db (record_job, record_live), with its
# audio in storage/audio/. Gemini summarizes each one and answers questions about them (web/assistant.py).

def own_transcript(request, tid):
    t = db.get_transcript(account(request), tid)
    if t is None:
        raise HTTPException(404, "This recording is not in your History (deleted?)")
    return t


def history_item(t):
    """A transcript as the page shows it; outputs keep their segments (the page lists them with their times)."""
    t = {k: v for k, v in t.items() if k not in ("user_id", "source_key")}
    t["audio_url"] = f"/api/history/{t['id']}/audio" if t.get("audio_path") else None
    t.pop("audio_path", None)
    t["gemini"] = bool(gemini.api_key())
    return t


@app.get("/api/history")
def history(request: Request, q: str = ""):
    items = db.list_transcripts(account(request), q.strip()[:200])
    return {"items": items, "gemini": bool(gemini.api_key())}


@app.get("/api/history/{tid}")
def history_get(request: Request, tid: int):
    return history_item(own_transcript(request, tid))


@app.delete("/api/history/{tid}")
def history_delete(request: Request, tid: int):
    """Deletes the row, its Ask-AI conversation and its audio copy. A live session's own folder in recordings/ (the
    training material) stays."""
    own_transcript(request, tid)
    db.delete_transcript(account(request), tid)
    return {"ok": True}


@app.get("/api/history/{tid}/audio")
def history_audio(request: Request, tid: int):
    t = own_transcript(request, tid)
    path = ROOT / t["audio_path"] if t["audio_path"] else None
    if not path or not path.exists():
        raise HTTPException(404, "The audio of this recording was not kept")
    return FileResponse(path, media_type="audio/flac", filename=f"{Path(t['name']).stem or 'recording'}.flac")


@app.post("/api/history/{tid}/summarize")
def history_summarize(request: Request, tid: int):
    """Make the summary again (or for the first time, e.g. after connecting Gemini)."""
    t = own_transcript(request, tid)
    if not gemini.api_key():
        raise HTTPException(400, "Connect Google Gemini first (Model menu → Connect Gemini…)")
    if not t["text"].strip():
        raise HTTPException(400, "There is no text to summarize")
    if t["summary_status"] in ("queued", "running"):
        return {"ok": True, "summary_status": t["summary_status"]}
    summarize_later(tid)
    return {"ok": True, "summary_status": "queued"}


def scope_id(request, scope):
    """What a conversation is about: "all" (or "") = every recording, else one recording's id."""
    if scope in ("", "all"):
        return None
    if not scope.isdigit():
        raise HTTPException(400, "bad recording id")
    return own_transcript(request, int(scope))["id"]


def own_conversation(request, cid):
    c = db.get_conversation(account(request), cid)
    if c is None:
        raise HTTPException(404, "This conversation was deleted")
    return c


@app.get("/api/assistant/conversations")
def conversations(request: Request):
    return {"conversations": db.list_conversations(account(request)), "gemini": bool(gemini.api_key())}


@app.get("/api/assistant/conversations/{cid}")
def conversation_get(request: Request, cid: int):
    return {"conversation": own_conversation(request, cid), "messages": db.messages(account(request), cid)}


@app.post("/api/assistant/conversations/{cid}")
def conversation_update(request: Request, cid: int, title: str = Form(None), scope: str = Form(None)):
    """Rename it, or change what it is about."""
    own_conversation(request, cid)
    fields = {}
    if title is not None and title.strip():
        fields["title"] = " ".join(title.split())[:120]
    if scope is not None:
        fields["transcript_id"] = scope_id(request, scope)
    return db.update_conversation(account(request), cid, **fields) if fields else own_conversation(request, cid)


@app.delete("/api/assistant/conversations/{cid}")
def conversation_delete(request: Request, cid: int):
    own_conversation(request, cid)
    db.delete_conversation(account(request), cid)
    return {"ok": True}


@app.post("/api/assistant/ask")
async def assistant_ask(request: Request, question: str = Form(""), conversation: str = Form(""),
                        scope: str = Form("all"), think: bool = Form(False), regenerate: bool = Form(False)):
    """Ask Gemini, the answer streaming back as it is written: one JSON event per line (see assistant.run_answer;
    the first line is {"type": "conversation"}). A new conversation (no `conversation`) is made, named after the
    question. If the page stops reading (its stop button), Gemini is stopped and the answer so far is kept."""
    question = question.strip()
    if not regenerate and not question:
        raise HTTPException(400, "Type a question first")
    if len(question) > 8000:
        raise HTTPException(400, "That question is too long (8,000 characters at most)")
    if not gemini.api_key():
        raise HTTPException(400, "Connect Google Gemini first (Model menu → Connect Gemini…)")
    user = account(request)
    if conversation:
        if not conversation.isdigit():
            raise HTTPException(400, "bad conversation id")
        conv = own_conversation(request, int(conversation))
    elif regenerate:
        raise HTTPException(400, "nothing to answer again")
    else:
        conv = await asyncio.to_thread(db.create_conversation, user, assistant.title_from(question),
                                       scope_id(request, scope))
    events, stop = queue.Queue(), threading.Event()
    threading.Thread(target=assistant.run_answer, args=(user, conv, question, think, regenerate, events.put,
                                                        stop.is_set), daemon=True).start()

    async def lines():
        yield json.dumps({"type": "conversation", "conversation": conv}, ensure_ascii=False) + "\n"
        try:
            while True:
                try:
                    ev = await asyncio.to_thread(events.get, timeout=1.0)
                except queue.Empty:
                    if await request.is_disconnected():
                        return
                    continue
                yield json.dumps(ev, ensure_ascii=False) + "\n"
                if ev["type"] in ("done", "error"):
                    return
        finally:
            stop.set()  # the page went away or pressed stop: the answer so far is saved, marked as stopped
    return StreamingResponse(lines(), media_type="application/x-ndjson", headers={"Cache-Control": "no-store"})


DICTATE_MAX = 120  # seconds of a spoken question


@app.post("/api/assistant/dictate")
def assistant_dictate(request: Request, file: UploadFile = File(...), model: str = Form("finetuned-v2"),
                      language: str = Form("auto")):
    """A spoken question (a browser recording) -> its text, with the model picked in the top bar: the app's own
    speech recognition fills the chat box. Nothing is saved."""
    if not valid_model(model) or language not in ("auto", "km", "en"):
        raise HTTPException(400, "bad model or language")
    UPLOADS.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=UPLOADS, prefix="ask-", suffix=".bin") as f:
        shutil.copyfileobj(file.file, f, 1 << 20)
        f.flush()
        if f.tell() > 50 << 20:
            raise HTTPException(413, "That recording is too long")
        p = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", f.name,
                            "-t", str(DICTATE_MAX), "-vn", "-ac", "1", "-ar", str(SR), "-f", "s16le", "pipe:1"],
                           capture_output=True, timeout=120)
    if p.returncode or not p.stdout:
        raise HTTPException(400, "Could not read that recording" + tail(p.stderr, f.name, "the recording"))
    audio = np.frombuffer(p.stdout, np.int16).astype(np.float32) / 32768
    segs = find_speech(audio, VadOptions(max_speech_duration_s=20, min_silence_duration_ms=250, speech_pad_ms=300,
                                         threshold=0.35))
    wins = make_windows(segs, 20)
    if not wins:
        return {"text": "", "model": model}
    try:
        texts, _ = engine.transcribe(model, [audio[int(a * SR):int(b * SR)] for a, b in wins], language, 1)
    except MemoryError as e:
        raise HTTPException(503, str(e) or "Not enough free memory for this model")
    except gemini.GeminiError as e:
        raise HTTPException(502, str(e))
    return {"text": " ".join(t for t in texts if t).strip(), "model": model}


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-store"})


class NoCacheStatic(StaticFiles):
    """The page's css/js: the browser asks again on every load (a cheap 304 when unchanged), so edits show up."""

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/static", NoCacheStatic(directory=STATIC), name="static")  # behind only_from_here like everything else
sweep_uploads()


# No model is loaded at start: the server sleeps (no model in RAM, no CPU/GPU use) until a file, a clip or the live
# microphone asks for one, and goes back to sleep IDLE_UNLOAD after the last use.
def unload_idle_models():
    while True:
        time.sleep(30)
        try:
            engine.unload_idle()
        except Exception as e:  # never let the sweeper die
            print(f"idle unload failed: {e}", flush=True)


threading.Thread(target=unload_idle_models, daemon=True).start()
