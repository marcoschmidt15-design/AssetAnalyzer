/* Portfolio Analyzer – Service Worker
 * - App-Shell: Navigation network-first, Assets stale-while-revalidate
 * - prompts.json: network-first (Cache nur als Offline-Fallback)
 * - /api/*: wird nie abgefangen oder gecacht
 * Bei Änderungen an der Shell CACHE_VERSION erhöhen.
 */
const CACHE_VERSION = 'v2';
const CACHE_NAME = `portfolio-analyzer-${CACHE_VERSION}`;
const SHELL = ['/', '/index.html', '/manifest.json', '/prompts.json'];
const ICONS = ['/icon32.png', '/icon192.png', '/icon512.png']; // fehlende Icons brechen die Installation nicht ab

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        cache.addAll(SHELL).then(() => Promise.allSettled(ICONS.map((url) => cache.add(url))))
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('portfolio-analyzer-') && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // niemals cachen

  if (url.pathname === '/prompts.json') {
    event.respondWith(networkFirst(request));
    return;
  }
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request, '/index.html'));
    return;
  }
  event.respondWith(staleWhileRevalidate(request));
});

async function networkFirst(request, fallbackKey) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request, { cache: 'no-cache' });
    if (response && response.ok) {
      cache.put(fallbackKey || request, response.clone());
    }
    return response;
  } catch (err) {
    const cached = (await cache.match(request)) || (fallbackKey && (await cache.match(fallbackKey)));
    if (cached) return cached;
    throw err;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (response && response.ok) cache.put(request, response.clone());
      return response;
    })
    .catch(() => cached);
  return cached || network;
}
