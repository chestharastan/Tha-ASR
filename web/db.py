"""The page's own database: accounts, sign-in sessions, every saved transcript (with its audio) and the Ask-AI chats.

One SQLite file, storage/app.db (git-ignored, like the audio copies next to it in storage/audio/). SQLite is enough for
one computer: every call opens its own short connection (the server is threaded) and WAL lets readers run while a
transcript is being written.

  users        email + scrypt password hash
  sessions     sign-in cookies (only their sha256 is stored: a copy of the database cannot be used to sign in)
  transcripts  one row per uploaded file or live-microphone session: what was sent (audio, name, models) and what came
               back (text, every model's output, segments), plus the Gemini summary once it is made
  conversations  Ask-AI chats: a title, and what they are about (transcript_id; NULL = all recordings)
  messages       the questions and answers of each conversation
"""
import contextlib
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STORAGE = ROOT / "storage"
AUDIO = STORAGE / "audio"
DB_FILE = STORAGE / "app.db"
SESSION_DAYS = 30
SCRYPT = {"n": 2 ** 14, "r": 8, "p": 1}  # ~50 ms per check: slow enough against guessing, fast enough to sign in

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password TEXT NOT NULL,
  created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created REAL NOT NULL,
  expires REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS transcripts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  language TEXT,
  models TEXT NOT NULL DEFAULT '[]',
  media TEXT,
  duration REAL,
  audio_path TEXT,
  text TEXT NOT NULL DEFAULT '',
  outputs TEXT NOT NULL DEFAULT '[]',
  created REAL NOT NULL,
  updated REAL NOT NULL,
  summary TEXT,
  summary_status TEXT NOT NULL DEFAULT 'none',
  summary_error TEXT,
  summary_model TEXT,
  summary_at REAL
);
CREATE INDEX IF NOT EXISTS transcripts_user ON transcripts(user_id, created DESC);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  transcript_id INTEGER REFERENCES transcripts(id) ON DELETE CASCADE,
  created REAL NOT NULL,
  updated REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS conversations_user ON conversations(user_id, updated DESC);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  model TEXT,
  error INTEGER NOT NULL DEFAULT 0,
  meta TEXT,
  created REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id, id);
"""
JSON_COLS = ("models", "media", "outputs", "summary", "meta")


@contextlib.contextmanager
def connect():
    con = sqlite3.connect(DB_FILE, timeout=15)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    try:
        with con:  # one transaction: committed on success, rolled back on an exception
            yield con
    finally:
        con.close()


def init():
    STORAGE.mkdir(exist_ok=True)
    AUDIO.mkdir(exist_ok=True)
    STORAGE.chmod(0o700)  # transcripts and password hashes: this account only
    with connect() as con:
        con.execute("PRAGMA journal_mode = WAL")
        cols = [r["name"] for r in con.execute("PRAGMA table_info(messages)")]
        if cols and "conversation_id" not in cols:  # the first version: one thread per recording, no conversations
            con.execute("ALTER TABLE messages RENAME TO messages_v1")
            con.execute("DROP INDEX IF EXISTS messages_thread")
        con.executescript(SCHEMA)
        if cols and "conversation_id" not in cols:
            for g in con.execute("SELECT DISTINCT user_id, transcript_id FROM messages_v1").fetchall():
                now = time.time()
                cid = con.execute("INSERT INTO conversations (user_id, title, transcript_id, created, updated) "
                                  "VALUES (?, 'Earlier conversation', ?, ?, ?)", (*g, now, now)).lastrowid
                con.execute("INSERT INTO messages (user_id, conversation_id, role, text, model, error, created) "
                            "SELECT user_id, ?, role, text, model, error, created FROM messages_v1 "
                            "WHERE user_id = ? AND transcript_id IS ? ORDER BY id", (cid, *g))
            con.execute("DROP TABLE messages_v1")


def _row(r):
    if r is None:
        return None
    out = dict(r)
    for k in JSON_COLS:
        if k in out and isinstance(out[k], str):
            try:
                out[k] = json.loads(out[k])
            except ValueError:
                pass
    return out


def _dump(v):
    return None if v is None else json.dumps(v, ensure_ascii=False)


# ---------------------------------------------------------------- accounts

def hash_password(password):
    salt = os.urandom(16)
    h = hashlib.scrypt(password.encode(), salt=salt, dklen=32, **SCRYPT)
    return f"scrypt${SCRYPT['n']}${SCRYPT['r']}${SCRYPT['p']}${salt.hex()}${h.hex()}"


def check_password(password, stored):
    try:
        _, n, r, p, salt, want = stored.split("$")
        got = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), dklen=len(want) // 2,
                             n=int(n), r=int(r), p=int(p))
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(got.hex(), want)


_DUMMY = None


def verify_user(email, password):
    """The user, or None. A wrong email costs as long as a wrong password, so timing does not tell which it was."""
    global _DUMMY
    with connect() as con:
        r = con.execute("SELECT * FROM users WHERE email = ?", (email.strip(),)).fetchone()
    if r is None:
        _DUMMY = _DUMMY or hash_password(secrets.token_hex(8))
        check_password(password, _DUMMY)
        return None
    return {"id": r["id"], "email": r["email"]} if check_password(password, r["password"]) else None


def set_user(email, password):
    """Create the account, or give an existing one this new password (and sign it out everywhere)."""
    with connect() as con:
        r = con.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
        if r:
            con.execute("UPDATE users SET password = ? WHERE id = ?", (hash_password(password), r["id"]))
            con.execute("DELETE FROM sessions WHERE user_id = ?", (r["id"],))
            return r["id"], False
        cur = con.execute("INSERT INTO users (email, password, created) VALUES (?, ?, ?)",
                          (email, hash_password(password), time.time()))
        return cur.lastrowid, True


def list_users():
    with connect() as con:
        return [dict(r) for r in con.execute("SELECT id, email, created FROM users ORDER BY id")]


def delete_user(email):
    with connect() as con:
        return con.execute("DELETE FROM users WHERE email = ?", (email,)).rowcount


def _token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def new_session(user_id):
    token = secrets.token_urlsafe(32)
    now = time.time()
    with connect() as con:
        con.execute("DELETE FROM sessions WHERE expires < ?", (now,))
        con.execute("INSERT INTO sessions (token, user_id, created, expires) VALUES (?, ?, ?, ?)",
                    (_token_hash(token), user_id, now, now + SESSION_DAYS * 86400))
    return token


def session_user(token):
    if not token or len(token) > 200:
        return None
    with connect() as con:
        r = con.execute("SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id "
                        "WHERE s.token = ? AND s.expires > ?", (_token_hash(token), time.time())).fetchone()
    return dict(r) if r else None


def end_session(token):
    with connect() as con:
        con.execute("DELETE FROM sessions WHERE token = ?", (_token_hash(token or ""),))


# ---------------------------------------------------------------- transcripts

def save_transcript(user_id, source_key, **fields):
    """Insert or update the transcript for one job / live session (source_key: "job:<id>" or "live:<session>").
    Returns its id."""
    now = time.time()
    vals = {k: _dump(v) if k in JSON_COLS else v for k, v in fields.items()}
    with connect() as con:
        r = con.execute("SELECT id FROM transcripts WHERE source_key = ?", (source_key,)).fetchone()
        if r:
            sets = ", ".join(f"{k} = ?" for k in vals)
            con.execute(f"UPDATE transcripts SET {sets}, updated = ? WHERE id = ?", (*vals.values(), now, r["id"]))
            return r["id"]
        cols = ", ".join(vals)
        cur = con.execute(f"INSERT INTO transcripts (user_id, source_key, created, updated, {cols}) "
                          f"VALUES (?, ?, ?, ?, {', '.join('?' * len(vals))})", (user_id, source_key, now, now,
                                                                                *vals.values()))
        return cur.lastrowid


def transcript_by_key(source_key):
    with connect() as con:
        return _row(con.execute("SELECT * FROM transcripts WHERE source_key = ?", (source_key,)).fetchone())


def get_transcript(user_id, tid):
    with connect() as con:
        return _row(con.execute("SELECT * FROM transcripts WHERE id = ? AND user_id = ?", (tid, user_id)).fetchone())


def list_transcripts(user_id, query="", limit=200):
    """Newest first, without the long columns (the list view)."""
    sql = ("SELECT id, kind, name, status, language, models, duration, created, updated, summary_status, "
           "substr(text, 1, 240) AS preview, length(text) AS chars, json_extract(summary, '$.title') AS title "
           "FROM transcripts WHERE user_id = ?")
    args = [user_id]
    if query:
        sql += " AND (name LIKE ? OR text LIKE ? OR summary LIKE ?)"
        args += [f"%{query}%"] * 3
    sql += " ORDER BY created DESC LIMIT ?"
    with connect() as con:
        return [_row(r) for r in con.execute(sql, (*args, limit))]


def context_transcripts(user_id, limit=200):
    """Everything Ask-AI may read, newest first."""
    with connect() as con:
        return [_row(r) for r in con.execute(
            "SELECT id, kind, name, created, duration, text, summary FROM transcripts "
            "WHERE user_id = ? AND text != '' ORDER BY created DESC LIMIT ?", (user_id, limit))]


def set_summary(tid, status, summary=None, error=None, model=None):
    with connect() as con:
        con.execute("UPDATE transcripts SET summary_status = ?, summary = COALESCE(?, summary), summary_error = ?, "
                    "summary_model = COALESCE(?, summary_model), summary_at = ? WHERE id = ?",
                    (status, _dump(summary), error, model, time.time() if status == "done" else None, tid))


def delete_transcript(user_id, tid):
    """Removes the row (its chat goes with it) and the stored audio copy."""
    t = get_transcript(user_id, tid)
    if t is None:
        return False
    with connect() as con:
        con.execute("DELETE FROM transcripts WHERE id = ?", (tid,))
    if t["audio_path"]:
        (ROOT / t["audio_path"]).unlink(missing_ok=True)
    return True


# ---------------------------------------------------------------- Ask-AI conversations

CONVERSATION = ("SELECT c.id, c.title, c.transcript_id, c.created, c.updated, t.name AS transcript_name, "
                "json_extract(t.summary, '$.title') AS transcript_title FROM conversations c "
                "LEFT JOIN transcripts t ON t.id = c.transcript_id WHERE c.user_id = ?")


def create_conversation(user_id, title, transcript_id=None):
    now = time.time()
    with connect() as con:
        cid = con.execute("INSERT INTO conversations (user_id, title, transcript_id, created, updated) "
                          "VALUES (?, ?, ?, ?, ?)", (user_id, title, transcript_id, now, now)).lastrowid
    return get_conversation(user_id, cid)


def get_conversation(user_id, cid):
    with connect() as con:
        r = con.execute(CONVERSATION + " AND c.id = ?", (user_id, cid)).fetchone()
    return dict(r) if r else None


def list_conversations(user_id, limit=300):
    with connect() as con:
        return [dict(r) for r in con.execute(CONVERSATION + " ORDER BY c.updated DESC LIMIT ?", (user_id, limit))]


def update_conversation(user_id, cid, **fields):
    """title and/or transcript_id (None = all recordings)."""
    sets = ", ".join(f"{k} = ?" for k in fields)
    with connect() as con:
        con.execute(f"UPDATE conversations SET {sets} WHERE id = ? AND user_id = ?", (*fields.values(), cid, user_id))
    return get_conversation(user_id, cid)


def delete_conversation(user_id, cid):
    with connect() as con:
        return con.execute("DELETE FROM conversations WHERE id = ? AND user_id = ?", (cid, user_id)).rowcount


def add_message(user_id, conversation_id, role, text, model=None, error=False, meta=None):
    now = time.time()
    with connect() as con:
        mid = con.execute("INSERT INTO messages (user_id, conversation_id, role, text, model, error, meta, created) "
                          "VALUES (?, ?, ?, ?, ?, ?, ?, ?)", (user_id, conversation_id, role, text, model, int(error),
                                                              _dump(meta), now)).lastrowid
        con.execute("UPDATE conversations SET updated = ? WHERE id = ?", (now, conversation_id))
    return {"id": mid, "role": role, "text": text, "model": model, "error": bool(error), "meta": meta or {},
            "created": now}


def messages(user_id, conversation_id, limit=500):
    with connect() as con:
        rows = con.execute("SELECT id, role, text, model, error, meta, created FROM messages "
                           "WHERE user_id = ? AND conversation_id = ? ORDER BY id DESC LIMIT ?",
                           (user_id, conversation_id, limit)).fetchall()
    return [dict(_row(r), error=bool(r["error"]), meta=_row(r)["meta"] or {}) for r in reversed(rows)]


def delete_messages_after(user_id, conversation_id, message_id):
    """Drop the messages after this one (an answer made again replaces the old one)."""
    with connect() as con:
        con.execute("DELETE FROM messages WHERE user_id = ? AND conversation_id = ? AND id > ?",
                    (user_id, conversation_id, message_id))
