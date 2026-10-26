"""Google Gemini as a transcription model, with the user's own API key.

The key is typed into the page once and kept on this computer only (web/secrets/gemini.key, mode 0600, git-ignored;
or the GEMINI_API_KEY environment variable). It is never sent back to the browser: the page only sees its last four
characters. Audio is sent to Google, so the page says so whenever a Gemini model is selected.

The voice detector's ~15 s windows are sent several to a request (one FLAC part each, up to GROUP of them) and
Gemini answers with one transcript per window, so a Gemini job lines up with the local models row by row while
spending few requests: a free-tier key may allow only 20 requests a day per model.
"""
import base64
import io
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import soundfile as sf

API = "https://generativelanguage.googleapis.com/v1beta"
KEY_FILE = Path(__file__).parent / "secrets" / "gemini.key"
PARALLEL = 2  # requests in flight: free-tier keys allow only a handful per minute anyway
GROUP = 20  # windows per request (~5 min of speech)
GROUP_BYTES = 12 << 20  # base64 audio per request; Google takes at most 20 MB in all
MAX_WAIT = 90  # s: a per-minute limit is waited out; a longer one (the daily limit) fails at once
SKIP = ("embedding", "image", "tts", "live", "robotics", "aqa", "native-audio", "computer-use", "learnlm", "gemma")
PROMPT = ("You get {n} audio clips, in order, each labelled \"Clip <number>:\". Transcribe the speech in each clip "
          "exactly as it is spoken, word for word. {lang} No translation, no timestamps, no speaker names, no notes. "
          "Answer with a JSON array of exactly {n} strings: the transcript of clip 1, clip 2, ... in order "
          "(an empty string for a clip without speech).")
LANG = {"auto": "It is Khmer or English, possibly both mixed: write Khmer in Khmer script and English in English.",
        "km": "The speech is Khmer: write it in Khmer script.",
        "en": "The speech is English."}


class GeminiError(Exception):
    """A problem worth showing the user as it is (bad key, rate limit, Google's own message)."""


_lock = threading.Lock()
_models = {"at": 0.0, "key": None, "list": []}
_thinking = {}  # model -> the thinkingConfig it accepted (thinking costs time and money; transcription needs none)


def saved_key():
    try:
        return KEY_FILE.read_text().strip() or None
    except OSError:
        return None


def api_key():
    return saved_key() or os.environ.get("GEMINI_API_KEY") or None


def key_source():
    return "saved" if saved_key() else "env" if os.environ.get("GEMINI_API_KEY") else None


def hint(key):
    return "…" + key[-4:] if key else None


def save_key(key):
    KEY_FILE.parent.mkdir(exist_ok=True)
    KEY_FILE.parent.chmod(0o700)
    tmp = KEY_FILE.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(key)
    tmp.replace(KEY_FILE)
    forget_models()


def delete_key():
    KEY_FILE.unlink(missing_ok=True)
    forget_models()


def forget_models():
    with _lock:
        _models.update(at=0.0, key=None, list=[])


def _call(method, path, key, body=None, timeout=120, stream=False):
    """One REST call. The key goes in a header, never in the URL (URLs end up in logs). stream: return the open
    response (Server-Sent Events) once Google has accepted the request, for the caller to read and close."""
    req = urllib.request.Request(f"{API}/{path}", method=method, headers={"x-goog-api-key": key,
                                 "Content-Type": "application/json"},
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        r = urllib.request.urlopen(req, timeout=timeout)
        if stream:
            return r
        with r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            err = json.loads(e.read() or b"{}").get("error", {})
        except ValueError:
            err = {}
        asked = re.match(r"models/([^:/]+):", path)
        raise _http_error(e.code, err, asked and asked.group(1)) from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise GeminiError(f"Could not reach Google Gemini (is this computer online?): {getattr(e, 'reason', e)}") \
            from None


class HTTPFailure(GeminiError):
    def __init__(self, code, message, retry_after=None, status=""):
        super().__init__(message)
        self.code, self.retry_after, self.status = code, retry_after, status


def _http_error(code, err, asked=None):
    msg, status = err.get("message") or f"HTTP {code}", err.get("status", "")
    retry, quota = None, {}
    for d in err.get("details") or []:
        m = re.match(r"([\d.]+)s", str(d.get("retryDelay", "")))  # RetryInfo: {"retryDelay": "17s"}
        if m:
            retry = float(m.group(1))
        for v in d.get("violations") or []:  # QuotaFailure: which limit, for which model
            quota = quota or v
    if code in (401, 403) or "API key" in msg or "API_KEY" in msg:
        return HTTPFailure(code, f"Gemini rejected the API key: {msg}", status=status)
    if code == 429:
        counted = (quota.get("quotaDimensions") or {}).get("model")
        model = asked or counted or "this model"
        per_day = "PerDay" in quota.get("quotaId", "") or (retry or 0) > MAX_WAIT
        if per_day:  # waiting it out would mean hours: say so at once
            limit = (f"{quota['quotaValue']} requests a day" if quota.get("quotaValue") else "its daily limit") + \
                (" on the free tier" if "FreeTier" in quota.get("quotaId", "") else "")
            # Google may count one model against another's limit (gemini-3.7-flash under gemini-3.8-flash)
            shared = f", which Google counts under {counted}" if counted and counted != model else ""
            when = f" It resets in about {max(1, round(retry / 3600))} h." if retry else ""
            return HTTPFailure(code, f"{model} has used up its daily limit ({limit}{shared}).{when} Try another Gemini "
                                     "model, or turn on billing for this key in Google AI Studio.", retry, "DAILY")
        return HTTPFailure(code, f"Gemini rate limit reached for {model}: {msg[:200]}", retry, status)
    return HTTPFailure(code, f"Gemini error {code}: {msg[:300]}", retry, status)


def _pretty(model_id, display):
    return display or " ".join(w.capitalize() if not w[0].isdigit() else w for w in model_id.split("-"))


def list_models(key=None, refresh=False):
    """Gemini models this key can use for generateContent, best for transcription first (newest flash). Cached
    30 min. [] when there is no key."""
    key = key or api_key()
    if not key:
        return []
    with _lock:
        if not refresh and _models["key"] == key and time.time() - _models["at"] < 1800:
            return list(_models["list"])
    found, token = [], ""
    for _ in range(10):  # pages
        r = _call("GET", "models?pageSize=1000" + (f"&pageToken={token}" if token else ""), key, timeout=20)
        for m in r.get("models", []):
            mid = m.get("name", "").removeprefix("models/")
            if (mid.startswith("gemini") and "generateContent" in m.get("supportedGenerationMethods", [])
                    and not any(s in mid for s in SKIP)):
                found.append({"id": mid, "name": _pretty(mid, m.get("displayName")),
                              "description": (m.get("description") or "")[:200]})
        token = r.get("nextPageToken")
        if not token:
            break

    def rank(m):  # stable "flash" first, then newest version; previews and dated snapshots after
        mid = m["id"]
        ver = [float(v) for v in re.findall(r"gemini-(\d+(?:\.\d+)?)", mid)] or [0.0]
        kind = 0 if "flash" in mid and "lite" not in mid else 1 if "pro" in mid else 2
        return (kind, -ver[0], "preview" in mid or "exp" in mid, bool(re.search(r"-\d{2,}", mid)), mid)
    found.sort(key=rank)
    with _lock:
        _models.update(at=time.time(), key=key, list=found)
    return list(found)


def cached_models():
    """The list without a network call (for /api/info, which the page polls)."""
    with _lock:
        return list(_models["list"]) if _models["key"] == api_key() else []


def flac_b64(audio, sr):
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="FLAC", subtype="PCM_16")  # lossless, about half the size of a WAV
    return base64.b64encode(buf.getvalue()).decode()


def _text(r):
    parts = ((r.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
    return "".join(p.get("text", "") for p in parts if not p.get("thought")).strip()


def _texts(r, n):
    """The JSON array of n transcripts, or None when Gemini answered something else."""
    raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", _text(r))
    try:
        out = json.loads(raw)
    except ValueError:
        return None
    if isinstance(out, list) and len(out) == n and all(isinstance(t, str) for t in out):
        return [re.sub(r"\s+", " ", t).strip() for t in out]
    if n == 1 and raw and not raw.startswith(("[", "{")):  # one clip answered as plain text: that is the transcript
        return [re.sub(r"\s+", " ", raw).strip()]
    return None


THINKING = [{"thinkingLevel": "minimal"}, {"thinkingLevel": "low"}, {"thinkingBudget": 0}, None]


def _request(model, clips, language, key, stop, on_wait):
    """One generateContent call for a list of base64 FLAC clips -> list of texts (None: wrong shape). Waits out
    short rate limits and finds, once per model, the smallest thinking setting it accepts (transcription needs none,
    and thinking costs time and money)."""
    parts = [{"text": PROMPT.format(n=len(clips), lang=LANG.get(language, LANG["auto"]))}]
    for i, c in enumerate(clips, 1):
        parts += [{"text": f"Clip {i}:"}, {"inline_data": {"mime_type": "audio/flac", "data": c}}]
    body = {"contents": [{"role": "user", "parts": parts}],
            "generationConfig": {"responseMimeType": "application/json",
                                 "responseSchema": {"type": "ARRAY", "items": {"type": "STRING"}}}}
    r = _post(model, body, key, stop, on_wait)
    return [""] * len(clips) if r is None else _texts(r, len(clips))


def _post(model, body, key, stop=None, on_wait=None, thinking=None, timeout=300, stream=False):
    """generateContent with the smallest thinking setting the model accepts (found once per model and kind of
    request) and short rate limits waited out. None when stopped. stream: the open response of
    streamGenerateContent instead (see _sse)."""
    thinking = thinking or THINKING
    memo = (model, thinking[0] and tuple(thinking[0].items()))
    options = [_thinking[memo]] if memo in _thinking else thinking
    attempt = 0
    while True:
        if stop and stop():
            return None
        cfg = options[0]
        body["generationConfig"].pop("thinkingConfig", None)
        if cfg:
            body["generationConfig"]["thinkingConfig"] = cfg
        try:
            r = _call("POST", f"models/{model}:" + ("streamGenerateContent?alt=sse" if stream else "generateContent"),
                      key, body, timeout=timeout, stream=stream)
            _thinking[memo] = cfg
            return r
        except HTTPFailure as e:
            if e.code == 400 and cfg and len(options) > 1 and "think" in str(e).lower():
                options = options[1:]  # this model does not take that thinking setting: try the next one
                continue
            if e.status != "DAILY" and e.code in (429, 500, 502, 503, 504) and attempt < 4:
                attempt += 1
                wait = min(e.retry_after or 2 ** attempt * 2, MAX_WAIT)
                if on_wait:
                    on_wait(wait)
                end = time.time() + wait
                while time.time() < end:  # a cancel must not sit out the pause
                    if stop and stop():
                        return None
                    time.sleep(0.25)
                continue
            raise


TEXT_TRIES = 10  # models tried in turn when one has used up its daily limit (free tier: ~20 requests a day each;
# a refused request is quick and costs nothing, and Google counts some models under a shared limit)
_spent = {}  # model -> when its daily limit resets: skipped for summaries and answers until then


def text_models():
    """Models for summaries and answers, best first (newest stable flash, see list_models), without those whose daily
    limit is used up."""
    if not api_key():
        raise GeminiError("No Gemini API key: add one in the Model menu (Connect Gemini…)")
    models = [m["id"] for m in list_models() if not re.search(r"pro|preview|exp|transcribe|omni|nano|argon", m["id"])]
    if not models:
        raise GeminiError("This Gemini key has no models that can write text")
    ready = [m for m in models if _spent.get(m, 0) < time.time()]
    return ready or models  # every one spent: try anyway, Google's answer says when it resets


def _fallback(run, model=None):
    """run(model) with the given model, or with the best text model and then the next ones while a daily limit is
    used up (or a listed model turns out to be gone)."""
    if model:
        return run(model)
    first = None  # the first model's refusal: what to report if no other model works either
    for m in text_models()[:TEXT_TRIES]:
        try:
            return run(m)
        except HTTPFailure as e:
            if e.status == "DAILY":
                _spent[m] = time.time() + (e.retry_after or 3600)
            elif e.code == 404:  # listed, but "no longer available to new users"
                _spent[m] = time.time() + 86400
            else:
                raise
            first = first or e
    raise first


def _body(prompt, system, history, schema=None):
    contents = [{"role": role, "parts": [{"text": t}]} for role, t in history]
    contents.append({"role": "user", "parts": [{"text": prompt}]})
    body = {"contents": contents, "generationConfig": {}}
    if system:
        body["systemInstruction"] = {"parts": [{"text": system}]}
    if schema:
        body["generationConfig"].update(responseMimeType="application/json", responseSchema=schema)
    return body


def _need_key():
    key = api_key()
    if not key:
        raise GeminiError("No Gemini API key: add one in the Model menu (Connect Gemini…)")
    return key


def generate(prompt, system=None, history=(), schema=None, model=None, thinking=None, timeout=180):
    """Text (or JSON, with schema) from Gemini. history: earlier turns, [(role "user"|"model", text), ...].
    Returns (text, model id). Without a model: the best one, or the next ones when a daily limit is used up."""
    key = _need_key()

    def run(m):
        r = _post(m, _body(prompt, system, history, schema), key, thinking=thinking, timeout=timeout)
        text = _text(r)
        if not text:
            cand = (r.get("candidates") or [{}])[0]
            why = cand.get("finishReason") or (r.get("promptFeedback") or {}).get("blockReason") or "no text"
            raise GeminiError(f"Gemini gave no answer ({why})")
        return text, m
    return _fallback(run, model)


def stream(prompt, system=None, history=(), model=None, thinking=None, stop=None, timeout=300):
    """Like generate(), but the answer comes in pieces as Gemini writes it: (model id, iterator of text pieces).
    The model is chosen (and a used-up daily limit skipped) before the first piece. stop(): end early."""
    key = _need_key()
    body = _body(prompt, system, history)
    m, resp = _fallback(lambda m: (m, _post(m, body, key, stop, thinking=thinking, timeout=timeout, stream=True)),
                        model)
    return m, (_sse(resp, stop) if resp is not None else iter(()))


def _sse(resp, stop):
    """The text pieces of a streamGenerateContent?alt=sse response ("data: {json}" lines)."""
    got, why = False, None
    try:
        with resp:
            for raw in resp:
                if stop and stop():
                    return
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                try:
                    r = json.loads(line[5:])
                except ValueError:
                    continue
                cand = (r.get("candidates") or [{}])[0]
                why = cand.get("finishReason") or (r.get("promptFeedback") or {}).get("blockReason") or why
                parts = (cand.get("content") or {}).get("parts") or []
                piece = "".join(p.get("text", "") for p in parts if not p.get("thought"))
                if piece:
                    got = True
                    yield piece
    except (OSError, TimeoutError) as e:  # urllib's network errors are OSErrors
        raise GeminiError(f"The connection to Google Gemini broke off: {e}") from None
    if not got and not (stop and stop()):
        raise GeminiError(f"Gemini gave no answer ({why or 'no text'})")


def _groups(clips):
    """Consecutive runs of clips, at most GROUP clips and GROUP_BYTES of audio each."""
    out, cur, size = [], [], 0
    for i, c in enumerate(clips):
        if cur and (len(cur) == GROUP or size + len(c) > GROUP_BYTES):
            out.append(cur)
            cur, size = [], 0
        cur.append(i)
        size += len(c)
    return out + [cur] if cur else out


def transcribe(model, wavs, sr, language="auto", stop=None, on_step=None, on_wait=None):
    """Same contract as Engine.transcribe: (texts, langs), one text per wav. on_step(0, fraction of wavs done);
    on_wait(seconds) while a rate limit is waited out."""
    key = api_key()
    if not key:
        raise GeminiError("No Gemini API key: add one in the Model menu (Connect Gemini…)")
    clips = [flac_b64(w, sr) for w in wavs]
    texts, done, lock = [""] * len(wavs), [0], threading.Lock()

    def one(idx):
        got = _request(model, [clips[i] for i in idx], language, key, stop, on_wait)
        if got is None and len(idx) > 1:  # not one answer per clip: ask again in halves (a few more requests)
            half = len(idx) // 2
            one(idx[:half])
            one(idx[half:])
            return
        for i, t in zip(idx, got or [""]):
            texts[i] = t
        with lock:
            done[0] += len(idx)
            if on_step:
                on_step(0, min(done[0] / len(wavs), 0.99))
    with ThreadPoolExecutor(PARALLEL) as ex:
        list(ex.map(one, _groups(clips)))
    return texts, ["km" if re.search("[\u1780-\u17ff]", t) else "en" for t in texts]
