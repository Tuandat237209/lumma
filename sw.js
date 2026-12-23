// sw.js — Service Worker cho LumaGrade PWA.
// Chiến lược Network-First cho HTML/CSS/JS/manifest để ưu tiên bản mới nhất mỗi khi cập nhật GitHub Pages,
// đồng thời vẫn mở và chỉnh màu được bình thường khi ngoại tuyến.

const APP_VERSION = '20261224';
const CACHE_NAME = `lumagrade-pwa-${APP_VERSION}`;

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  `./style.css?v=${APP_VERSION}`,
  `./app.js?v=${APP_VERSION}`,
  `./engine.js?v=${APP_VERSION}`,
  `./export.js?v=${APP_VERSION}`,
  `./grading.js?v=${APP_VERSION}`,
  `./storage.js?v=${APP_VERSION}`,
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-192-maskable.png',
  './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.allSettled(
        PRECACHE_ASSETS.map(async (url) => {
          const req = new Request(url, { cache: 'reload' });
          const res = await fetch(req);
          if (res && res.ok) {
            await cache.put(url, res.clone());
          }
        })
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('lumagrade-') && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function isAppShellRequest(request, url) {
  if (request.mode === 'navigate') return true;
  if (url.pathname.endsWith('/')) return true;
  return /\.(?:html?|css|m?js|json)$/i.test(url.pathname);
}

async function networkFirst(request, { isNavigate = false } = {}) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const fresh = await fetch(request, { cache: 'no-cache' });
    if (fresh && fresh.ok && fresh.type === 'basic') {
      await cache.put(request, fresh.clone());
      if (isNavigate) {
        await cache.put('./index.html', fresh.clone());
      }
    }
    return fresh;
  } catch {
    const exact = await cache.match(request);
    if (exact) return exact;
    if (isNavigate) {
      return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
    }
    const loose = await cache.match(request, { ignoreSearch: true });
    return loose || Response.error();
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const fetchPromise = fetch(request)
    .then(async (res) => {
      if (res && res.ok && res.type === 'basic') {
        await cache.put(request, res.clone());
      }
      return res;
    })
    .catch(() => null);

  return cached || (await fetchPromise) || Response.error();
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  // Tuyệt đối không cache API ngoài (ví dụ Gemini API)
  if (url.origin !== self.location.origin) return;

  if (isAppShellRequest(req, url)) {
    event.respondWith(networkFirst(req, { isNavigate: req.mode === 'navigate' }));
    return;
  }

  event.respondWith(staleWhileRevalidate(req));
});
