/* M3U WebPlayer service worker.
 * - App shell (HTML/JS/CSS): network-first, so every deploy is picked up immediately;
 *   falls back to cache when offline.
 * - Versioned vendor files & icons: cache-first.
 * - Streams, playlists, logos, /api/*: never touched.
 */
const VERSION = '2.0.0';
const CACHE = `m3u-shell-${VERSION}`;
const SHELL = [
  '/',
  '/style.css',
  '/app.js',
  '/manifest.webmanifest',
  '/vendor/hls-1.7.4.min.js',
  '/vendor/hls-1.7.4.worker.js',
  '/icons/icon.svg',
  '/icons/icon-192.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;       // streams, logos, playlists
  if (url.pathname.startsWith('/api/')) return;          // proxy & config
  if (req.headers.has('range')) return;                  // media byte ranges

  if (req.mode === 'navigate') {
    e.respondWith(networkFirst(new Request('/'), req));
    return;
  }
  if (url.pathname.startsWith('/vendor/') || url.pathname.startsWith('/icons/')) {
    e.respondWith(cacheFirst(req));
    return;
  }
  e.respondWith(networkFirst(req, req));
});

async function networkFirst(cacheKey, req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetchWithTimeout(req, 4000);
    if (res.ok) cache.put(cacheKey, res.clone());
    return res;
  } catch {
    const hit = await cache.match(cacheKey, { ignoreSearch: true });
    if (hit) return hit;
    throw new Error('offline');
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

function fetchWithTimeout(req, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(req).then((r) => { clearTimeout(t); resolve(r); }, (err) => { clearTimeout(t); reject(err); });
  });
}
