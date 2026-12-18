# 儲存指揮中心 PWA

Standalone PWA mirror of the Muse Space `chu-cun-zhi-hui-zhong-xin`.
Deploy target: repo `crogerwu/storage` → https://crogerwu.github.io/storage/
(all paths relative, works under the `/storage/` subpath).

- `data.json` — PUBLIC SHELL ONLY: generic node types, no account names,
  figures, alerts or file names. The repo/Pages site is public, so real
  inventory must never ship in it.
- `data.private.json` — real inventory export (gitignored, never pushed).
  After signing in to the PWA, drop this file into the upload inbox once;
  it seeds Firestore `spaces/{sid}/items/storage-inventory` and from then
  on members load the real data after login. Refresh the same way.
- `firebase-sync.js` — Google sign-in + invite-code shared space on the
  existing showcase-d37b9 project/rules (no rules change). Live state
  (pick status, job queue, check-ins, placements) syncs as
  `spaces/{sid}/items/storage-state` with `type:"storage-state"`.
  Reuses the existing shared space (`spaceId`) when the user is already a
  member, so `profile.inviteCode` is never overwritten; profile pointer
  field is `storageSpaceId`.
- `sw.js` — app-shell cache; `data.json` network-first with cache fallback.
- Five languages 中/EN/DE/FR/FI, dictionary parity 92 keys each.
- Vanilla JS modules, no build step. Serve the folder as-is.
