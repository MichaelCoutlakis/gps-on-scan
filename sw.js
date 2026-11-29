// Service worker: this is what makes the app work with no network.
//
// On install it downloads every file the app needs into a named cache. After that, every
// request the page makes goes through `fetch` below and is answered from the cache.
// The network is never needed again until you publish a new version.
//
// To ship an update: change VERSION. The browser sees sw.js has changed (it checks on each
// launch when online), installs the new worker next to the old one, and the page shows a
// "new version ready" toast. Tapping Reload activates it.

const VERSION = 'v5';
// Other apps may share this origin (e.g. several apps under one github.io address), and
// caches are per origin, not per path. So every cache name carries this app's prefix, and
// we only ever read or delete caches with that prefix.
const PREFIX = 'gps-on-scan-';
const CACHE = `${PREFIX}${VERSION}`;

const ASSETS = [
  './',
  './index.html',
  './css/app.css',
  './js/app.js',
  './js/db.js',
  './js/geo.js',
  './js/viewer.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // If any file fails to download, the install fails and the old version stays in charge.
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ASSETS)));
});

self.addEventListener('activate', (event) => {
  // Delete this app's caches from older versions (never other apps' caches),
  // then take control of open pages.
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => k.startsWith(PREFIX) && k !== CACHE)
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  // Look only in our own cache (caches.match() alone would search every app's caches).
  const cached = (r, opts) => caches.open(CACHE).then((c) => c.match(r, opts));

  // Page loads (including deep links like ./#map=…) always get the cached app shell.
  if (req.mode === 'navigate') {
    event.respondWith(cached('./index.html').then((hit) => hit || fetch(req)));
    return;
  }

  // Everything else: cache first, network as fallback.
  event.respondWith(
    cached(req, { ignoreSearch: true }).then((hit) => hit || fetch(req)),
  );
});
