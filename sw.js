// App-shell + data.json cache for offline use. Relative paths: works under /storage/.
const CACHE = "storage-command-v6";
const SHELL = [
  ".", "index.html", "styles.css", "app.js", "i18n.js", "firebase-sync.js",
  "data.json", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png"
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return; // Firebase/fonts go to network
  // inventory.enc.json: network-only, never cached — a stale ciphertext
  // would break Space<->PWA consistency. Offline, the Firestore
  // storage-inventory fallback covers the inventory instead.
  if (url.pathname.endsWith("inventory.enc.json")) {
    e.respondWith(fetch(e.request, { cache: "no-store" }));
    return;
  }
  // data.json: network-first so fresh exports win, cache as offline fallback.
  if (url.pathname.endsWith("data.json")) {
    e.respondWith(
      fetch(e.request)
        .then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; })
        .catch(() => caches.match(e.request))
    );
    return;
  }
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
});
