"""Accounts for the web page (stored in storage/app.db, see web/db.py). There is no sign-up page: accounts are made here.

  .venv/bin/python -m web.users add you@example.com      # new account, prints a random password once
  .venv/bin/python -m web.users reset you@example.com    # new random password (signs the account out everywhere)
  .venv/bin/python -m web.users list
  .venv/bin/python -m web.users delete you@example.com   # also deletes that account's transcripts and chats

The password is shown only here, once: only its scrypt hash is stored.
"""
import argparse
import re
import secrets
import string
import sys

from . import db

ALPHABET = string.ascii_letters + string.digits


def random_password(n=16):
    """Letters and digits only (easy to type and to paste), at least one of each kind: ~95 bits."""
    while True:
        p = "".join(secrets.choice(ALPHABET) for _ in range(n))
        if any(c.islower() for c in p) and any(c.isupper() for c in p) and any(c.isdigit() for c in p):
            return p


def main(argv=None):
    ap = argparse.ArgumentParser(description="Manage the web page's accounts")
    ap.add_argument("action", choices=["add", "reset", "list", "delete"])
    ap.add_argument("email", nargs="?")
    ap.add_argument("--password", help="use this password instead of a random one (at least 10 characters)")
    a = ap.parse_args(argv)
    db.init()
    if a.action == "list":
        for u in db.list_users():
            print(u["email"])
        return 0
    email = (a.email or "").strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        ap.error("give an email address")
    if a.action == "delete":
        print("deleted" if db.delete_user(email) else "no such account")
        return 0
    known = any(u["email"].lower() == email for u in db.list_users())
    if a.action == "add" and known:
        ap.error(f"{email} already exists: use reset to give it a new password")
    if a.action == "reset" and not known:
        ap.error(f"no account {email}: use add")
    if a.password is not None and len(a.password) < 10:
        ap.error("the password must be at least 10 characters")
    password = a.password or random_password()
    db.set_user(email, password)
    print(f"{'created' if a.action == 'add' else 'new password for'} {email}")
    print(f"password: {password}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
