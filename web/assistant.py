"""Gemini on top of the saved transcripts: a summary of each recording, and answers to questions about them.

Both send transcript text (never audio) to Google with the same API key as the Gemini transcription models.
Summaries are made once per recording, in the background as soon as it is saved, and kept in the database.
Answers read the recordings themselves: newest first, full text while it fits in CONTEXT_CHARS, then summaries only.
They stream: run_answer() hands each piece to the page as Gemini writes it, and saves the answer (or as much of it as
was written before the user pressed stop) in the conversation.
"""
import json
import time

from . import db, gemini

MAX_TRANSCRIPT = 400_000  # characters of one transcript sent for its summary (Gemini reads ~1 M tokens)
CONTEXT_CHARS = 160_000  # characters of recordings sent with a question (Khmer is ~1 token per character)
HISTORY = 12  # earlier messages of the conversation sent along, so follow-up questions work
ANSWER_THINKING = [{"thinkingLevel": "low"}, {"thinkingBudget": 1024}, None]  # a little reasoning helps answers
DEEP_THINKING = [{"thinkingLevel": "high"}, {"thinkingBudget": 8192}, None]  # "Think" in the page: slower, more careful
TITLE_CHARS = 60

SUMMARY_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "title": {"type": "STRING", "description": "a short title for the conversation, at most 8 words"},
        "summary": {"type": "STRING", "description": "what was talked about, in 2-5 sentences"},
        "key_points": {"type": "ARRAY", "items": {"type": "STRING"}},
        "action_items": {"type": "ARRAY", "items": {"type": "STRING"}},
        "people": {"type": "ARRAY", "items": {"type": "STRING"}},
        "language": {"type": "STRING", "description": "the main language spoken: km or en"},
    },
    "required": ["title", "summary", "key_points", "action_items", "people", "language"],
}
SUMMARY_SYSTEM = (
    "You summarize recorded conversations. The text comes from automatic speech recognition (Khmer and/or English), "
    "so it can contain misheard words and has no punctuation or speaker names: read through that. Write the summary in "
    "the language mostly spoken (Khmer in Khmer script, English in English), and only in that language: never mix in "
    "words or script of any other language. Only state what the recording says: no "
    "guesses, no advice. key_points: the main things said or decided (at most 8). action_items: tasks, promises or "
    "dates someone committed to (empty if none). people: names mentioned (empty if none).")
ANSWER_SYSTEM = (
    "You are the assistant inside a Khmer/English speech-to-text app. The user asks questions about their own "
    "recordings, which are below: each starts with a header \"Recording #<id>\" and its date, then its summary and its "
    "transcript. Transcripts come from automatic speech recognition, so they can contain misheard words and have no "
    "punctuation.\n"
    "Rules: answer from the recordings. When you use one, cite it as [#<id>]. If the recordings do not contain the "
    "answer, say so plainly, then you may add general knowledge, clearly marked as not coming from the recordings. "
    "Be concise: lead with the answer, then the details; use Markdown (short lists, **bold** for key facts, a table "
    "when comparing) only when it helps.\n"
    "Today is {today}.\n\n{scope}\n\n{context}\n\n"
    "LANGUAGE: always reply in the language of the user's latest message, whatever language the recordings are in. "
    "A question in English gets an answer in English (quote Khmer words from a recording in Khmer script where useful); "
    "a question in Khmer gets an answer in Khmer script.")


def _when(t):
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(t))


def _length(seconds):
    return f"{int(seconds // 60)} min {int(seconds % 60)} s" if seconds else "unknown length"


def summarize(tid):
    """Make (or make again) one recording's summary. Runs in a background thread: every outcome is written to the
    database, so the page sees it on its next poll."""
    with db.connect() as con:
        r = con.execute("SELECT name, text, created, duration FROM transcripts WHERE id = ?", (tid,)).fetchone()
    if r is None:
        return
    if not r["text"].strip():
        db.set_summary(tid, "error", error="There is no text to summarize")
        return
    db.set_summary(tid, "running")
    try:
        prompt = (f"Recording \"{r['name']}\", {_when(r['created'])}, {_length(r['duration'])}.\n\nTranscript:\n"
                  + r["text"][:MAX_TRANSCRIPT])
        text, model = gemini.generate(prompt, system=SUMMARY_SYSTEM, schema=SUMMARY_SCHEMA)
        summary = json.loads(text)
        if not isinstance(summary, dict) or not summary.get("summary"):
            raise gemini.GeminiError("Gemini's summary came back empty")
        db.set_summary(tid, "done", summary=summary, model=model)
    except gemini.GeminiError as e:
        db.set_summary(tid, "error", error=str(e))
    except Exception as e:  # never leave it "running"
        db.set_summary(tid, "error", error=f"{type(e).__name__}: {e}")


def _context(user_id, transcript_id):
    """The recordings as text for the system prompt, and a sentence saying which ones are included."""
    if transcript_id is not None:
        t = db.get_transcript(user_id, transcript_id)
        items = [t] if t else []
    else:
        items = db.context_transcripts(user_id)
    if not items:
        return "There are no recordings yet.", "The user has no saved recordings yet."
    parts, room, full, brief = [], CONTEXT_CHARS, 0, 0
    for t in items:
        s = t.get("summary") if isinstance(t.get("summary"), dict) else None
        head = f"### Recording #{t['id']} · {t['name']} · {_when(t['created'])} · {_length(t['duration'])}"
        summ = f"Summary: {s.get('title', '')}. {s.get('summary', '')}" if s else ""
        if len(t["text"]) + len(head) + len(summ) < room:
            parts.append(f"{head}\n{summ}\nTranscript:\n{t['text']}")
            full += 1
        elif summ and len(head) + len(summ) < room:
            parts.append(f"{head}\n{summ}\n(Transcript left out: too long to include with the others.)")
            brief += 1
        else:
            continue
        room -= len(parts[-1])
    left = len(items) - full - brief
    scope = (f"The question is about one recording, #{items[0]['id']}." if transcript_id is not None else
             f"The user has {len(items)} recordings: {full} included in full" +
             (f", {brief} as summaries only" if brief else "") + (f", {left} older ones left out" if left else "") + ".")
    return "\n\n".join(parts), scope


def title_from(question):
    """A new conversation is named after its first question, like a chat app does."""
    t = " ".join(question.split())
    return t if len(t) <= TITLE_CHARS else t[:TITLE_CHARS - 1].rsplit(" ", 1)[0] + "…"


def run_answer(user_id, conversation, question, think, regenerate, emit, stopped):
    """Answer the question in this conversation (a thread of its own: the page reads the events as they come).
    emit(event): {"type": "user", message} once the question is saved, {"type": "model", model} once Gemini has
    accepted it, {"type": "delta", text} per piece, then {"type": "done", message} or {"type": "error", message}.
    regenerate: answer the last question again (its old answer is dropped). stopped(): the page stopped listening;
    what was written so far is saved, marked as stopped."""
    cid, tid = conversation["id"], conversation["transcript_id"]
    t0 = time.time()
    try:
        earlier = [m for m in db.messages(user_id, cid) if not m["error"]]
        if regenerate:
            last = next((m for m in reversed(db.messages(user_id, cid)) if m["role"] == "user"), None)
            if last is None:
                raise gemini.GeminiError("There is no question to answer again")
            question, asked = last["text"], last["id"]
            db.delete_messages_after(user_id, cid, last["id"])
            earlier = [m for m in earlier if m["id"] < last["id"]]
        else:
            q = db.add_message(user_id, cid, "user", question)
            asked = q["id"]
            emit({"type": "user", "message": q})
        context, scope = _context(user_id, tid)
        system = ANSWER_SYSTEM.format(today=time.strftime("%Y-%m-%d"), scope=scope, context=context)
        history = [("model" if m["role"] == "assistant" else "user", m["text"]) for m in earlier[-HISTORY:]]
        model, pieces = gemini.stream(question, system=system, history=history, stop=stopped,
                                      thinking=DEEP_THINKING if think else ANSWER_THINKING)
        emit({"type": "model", "model": model})
        text, first = [], None
        for piece in pieces:
            first = first or time.time()
            text.append(piece)
            emit({"type": "delta", "text": piece})
        meta = {"think": bool(think), "seconds": round(time.time() - t0, 1),
                "thought": round(first - t0, 1) if first else None, "stopped": stopped()}
        if stopped() and any(m["id"] > asked for m in db.messages(user_id, cid, 5)):
            return  # stopped, and the user has already asked something else: an answer here would be out of order
        msg = db.add_message(user_id, cid, "assistant", "".join(text), model=model, meta=meta)
        emit({"type": "done", "message": msg})
    except gemini.GeminiError as e:
        emit({"type": "error", "message": db.add_message(user_id, cid, "assistant", str(e), error=True)})
    except Exception as e:  # never leave the page waiting
        emit({"type": "error", "message": db.add_message(user_id, cid, "assistant", f"{type(e).__name__}: {e}",
                                                         error=True)})
