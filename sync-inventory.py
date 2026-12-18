#!/usr/bin/env python3
"""Encrypt the private storage inventory for the public PWA repo.

Consistency model (Space <-> PWA):
  Muse Space (source of truth) -> export -> data.private.json (local only)
  -> this script encrypts it with AES-256-GCM -> inventory.enc.json
  -> published in the public repo crogerwu/storage (ciphertext only, safe).
  The PWA, after Firebase sign-in + shared-space membership, reads the
  decryption key from Firestore spaces/{sid}/items/storage-key
  (members-only by the existing rules), fetches inventory.enc.json
  network-first, decrypts in-browser with WebCrypto, and renders.
  So every Muse-side inventory update + run of this script + push makes
  the PWA identical to the Space on next load — no manual import by hand.

Key handling:
  - Key lives ONLY in .sync-key next to this script (base64, 32 bytes,
    chmod 600, gitignored). Generated on first run if absent.
  - The key is never printed, logged, committed, or passed via argv;
    the Node helper below reads it from the file path directly.
  - One-time seeding: `--setup` writes storage-setup.private.json
    (inventory + setupKey merged, gitignored, chmod 600). Muse drops
    that file into the PWA upload inbox once while signed in; the PWA
    writes the key doc + inventory fallback doc to Firestore. Delete
    the setup file afterwards. Never share or commit it.

Usage:
  python3 sync-inventory.py           # encrypt data.private.json
  python3 sync-inventory.py --setup   # also write one-time setup file
Prints only sizes and hashes — never key or inventory contents.
"""
import base64
import hashlib
import json
import os
import secrets
import stat
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
KEY_FILE = HERE / ".sync-key"
PLAIN_FILE = HERE / "data.private.json"
ENC_FILE = HERE / "inventory.enc.json"
SETUP_FILE = HERE / "storage-setup.private.json"

# Node helper: reads key + plaintext from file paths (env, not argv),
# writes inventory.enc.json. AES-256-GCM, 12-byte random IV, auth tag
# appended to ciphertext — exactly what WebCrypto subtle.decrypt expects.
NODE_HELPER = r"""
const fs = require("fs");
const crypto = require("crypto");
const key = Buffer.from(fs.readFileSync(process.env.SYNC_KEY_FILE, "utf8").trim(), "base64");
if (key.length !== 32) { console.error("key must be 32 bytes"); process.exit(1); }
const plain = fs.readFileSync(process.env.SYNC_PLAIN_FILE);
JSON.parse(plain.toString("utf8")); // refuse to encrypt non-JSON
const iv = crypto.randomBytes(12);
const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
const out = {
  v: 1,
  alg: "AES-256-GCM",
  iv: iv.toString("base64"),
  data: ct.toString("base64"),
  updatedAt: new Date().toISOString()
};
fs.writeFileSync(process.env.SYNC_ENC_FILE, JSON.stringify(out) + "\n");
"""


def ensure_key() -> None:
    if KEY_FILE.exists():
        return
    KEY_FILE.write_text(base64.b64encode(secrets.token_bytes(32)).decode() + "\n")
    KEY_FILE.chmod(0o600)
    print(f"generated new sync key -> {KEY_FILE.name} (chmod 600, gitignored)")


def main() -> int:
    if not PLAIN_FILE.exists():
        print(f"missing {PLAIN_FILE.name}: export the Space inventory first", file=sys.stderr)
        return 1
    ensure_key()
    if stat.S_IMODE(KEY_FILE.stat().st_mode) & 0o077:
        KEY_FILE.chmod(0o600)
        print("tightened .sync-key permissions to 600")

    env = dict(os.environ,
               SYNC_KEY_FILE=str(KEY_FILE),
               SYNC_PLAIN_FILE=str(PLAIN_FILE),
               SYNC_ENC_FILE=str(ENC_FILE))
    subprocess.run(["node", "-e", NODE_HELPER], env=env, check=True)

    plain = PLAIN_FILE.read_bytes()
    enc = ENC_FILE.read_bytes()
    inv = json.loads(plain)
    print(f"inventory: {len(inv.get('nodes', []))} nodes, "
          f"{len(inv.get('alerts', []))} alerts, {len(inv.get('files', []))} files")
    print(f"plaintext {len(plain)} B sha256={hashlib.sha256(plain).hexdigest()[:16]}…")
    print(f"encrypted {len(enc)} B sha256={hashlib.sha256(enc).hexdigest()[:16]}… -> {ENC_FILE.name}")
    print("publish inventory.enc.json with the repo; never publish .sync-key or data.private.json")

    if "--setup" in sys.argv:
        setup = dict(inv)
        setup["setupKey"] = KEY_FILE.read_text().strip()
        SETUP_FILE.write_text(json.dumps(setup, ensure_ascii=False))
        SETUP_FILE.chmod(0o600)
        print(f"one-time setup file -> {SETUP_FILE.name} (chmod 600, gitignored; "
              "import once via PWA upload inbox while signed in, then delete)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
