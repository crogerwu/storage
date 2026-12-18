# 儲存指揮中心 PWA

Standalone PWA mirror of the Muse Space `chu-cun-zhi-hui-zhong-xin`.
Deploy target: repo `crogerwu/storage` → https://crogerwu.github.io/storage/
(all paths relative, works under the `/storage/` subpath).

## Automatic Space <-> PWA consistency (encrypted export)

The Muse Space is the source of truth; the PWA must show identical data
with no manual import by the owner. Mechanism:

1. Muse exports the Space inventory to `data.private.json` (local only,
   gitignored, never pushed).
2. `python3 sync-inventory.py` encrypts it with AES-256-GCM ->
   `inventory.enc.json` (iv + ciphertext, base64). Ciphertext only, so it
   is safe to publish in the public repo. Push it with the site.
3. The decryption key lives only in `.sync-key` (base64, 32 bytes,
   chmod 600, gitignored — never printed, committed or logged) and, after
   one-time seeding, in Firestore `spaces/{sid}/items/storage-key`
   `{type:"storage-key", key:"<base64>"}`, readable only by shared-space
   members under the existing rules.
4. PWA flow after sign-in + entering the space: read the key doc, fetch
   `inventory.enc.json` network-only (service worker never caches it,
   fetch uses `cache:"no-store"` + cache-busting query), decrypt with
   WebCrypto, render. Repeats on every load and tab re-focus, so a
   Muse-side sync + push appears here automatically.
5. Fallback: Firestore `spaces/{sid}/items/storage-inventory` still loads
   if the key doc or ciphertext is unavailable (e.g. offline); once the
   encrypted export loads it wins and the fallback no longer overwrites.
6. If the key doc is missing, the PWA shows a one-time setup hint.

One-time key seeding (Muse performs, owner does nothing):
`python3 sync-inventory.py --setup` writes `storage-setup.private.json`
(inventory + `setupKey` merged, chmod 600, gitignored). While signed in
to the PWA, Muse drops that file into the upload inbox once; the import
handler seeds both the `storage-key` doc and the `storage-inventory`
fallback doc (key stripped from the inventory doc). Delete the setup
file afterwards. From then on, consistency is fully automatic:
Space change -> re-export -> `sync-inventory.py` -> push
`inventory.enc.json` -> PWA matches on next load.

## URL fetch ingest （貼連結抓檔）

In the 使用 tab, next to the upload placement advisor: paste a URL +
optional custom filename, press 「抓進收件匣」. Signed in, this queues a
pending job `{type:"url-fetch", url, filename, status:"pending",
createdAt}` in the live state (Firestore synced, shown in the job
queue); signed out, the row is disabled with a sign-in hint. Only
http/https URLs are accepted (validated in the PWA and again worker-side).

Muse-side worker: `python3 fetch-url-jobs.py <url> [custom-filename]`
downloads into `~/workspace/storage-fabric/inbox/` and prints JSON
`{file, size, sha256, contentType}`. Muse runs it for pending url-fetch
jobs (daily healthcheck + on request), then gives placement advice and
marks the job done. Worker safety: SSRF guard (all resolved addresses
must be global IPs, connection pinned to a validated IP with original
Host/SNI, each redirect hop re-validated, max 5), 500 MB cap, timeouts,
sanitized filename with collision suffixes, `.part` + rename, downloaded
files are never executed.

## Files

- `data.json` — PUBLIC SHELL ONLY: generic node types, no account names,
  figures, alerts or file names. The repo/Pages site is public, so real
  inventory must never ship in it in plaintext.
- `inventory.enc.json` — AES-256-GCM ciphertext of the real inventory;
  safe to publish (see above).
- `data.private.json`, `.sync-key`, `storage-setup.private.json` —
  local only, gitignored, never pushed.
- `sync-inventory.py` — encrypt + optional one-time setup file; prints
  only sizes/hashes.
- `firebase-sync.js` — Google sign-in + invite-code shared space on the
  existing showcase-d37b9 project/rules (no rules change). Live state
  (pick status, job queue, check-ins, placements) syncs as
  `spaces/{sid}/items/storage-state` with `type:"storage-state"`.
  Reuses the existing shared space (`spaceId`) when the user is already a
  member, so `profile.inviteCode` is never overwritten; profile pointer
  field is `storageSpaceId`.
- `sw.js` — app-shell cache; `data.json` network-first with cache
  fallback; `inventory.enc.json` network-only, never cached.
- Five languages 中/EN/DE/FR/FI, dictionary parity verified.
- Vanilla JS modules, no build step. Serve the folder as-is.
