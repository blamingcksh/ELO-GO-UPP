// Zero-dependency offline Service Worker for ELO GO UPP (GitHub Pages base: './' safe)
const SHELL_CACHE = 'elo-go-upp-shell-v2';

const CORE_PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png',
  './favicon-32.png',
  './stockfish/stockfish.js',
  './stockfish/stockfish.wasm',
  './puzzles/isomorphic-pool.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(SHELL_CACHE);
        await Promise.all(
          CORE_PRECACHE_URLS.map(async (url) => {
            try {
              const res = await fetch(url, { cache: 'reload' });
              if (res && res.ok) {
                await cache.put(url, res);
              }
            } catch {
              // Resilient: skip individual missing/transient assets so install never aborts
            }
          })
        );
      } catch {
        // Ignore cache storage errors
      }
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((k) => k.startsWith('elo-go-upp-shell-') && k !== SHELL_CACHE)
            .map((k) => caches.delete(k))
        );
      } catch {
        // Ignore cache cleanup errors
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Ignore cross-origin API calls (lichess.org, api.chess.com, huggingface.co, fonts, etc.)
  if (url.origin !== self.location.origin) return;

  // CRITICAL: Never cache version.json so UpdatePrompt stays fresh
  if (url.pathname.endsWith('/version.json') || url.pathname === '/version.json') {
    event.respondWith(fetch(request, { cache: 'no-store' }));
    return;
  }

  // Navigation requests: network-first with fallback to cached ./index.html
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const networkRes = await fetch(request);
          if (networkRes && networkRes.ok) {
            const cache = await caches.open(SHELL_CACHE);
            cache.put('./index.html', networkRes.clone()).catch(() => undefined);
          }
          return networkRes;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          const cached =
            (await cache.match('./index.html')) ||
            (await cache.match('./')) ||
            (await cache.match(request));
          if (cached) return cached;
          return new Response('Offline — please reconnect once to cache ELO GO UPP.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
      })()
    );
    return;
  }

  // Let openingLoader.ts manage versioned /openings/ caching so bundle updates never serve stale JSON
  if (url.pathname.includes('/openings/')) {
    return;
  }

  // Same-origin static assets: cache-first with background populate on miss
  const isCacheableStatic =
    url.pathname.includes('/assets/') ||
    url.pathname.includes('/stockfish/') ||
    url.pathname.includes('/puzzles/') ||
    url.pathname.includes('/ort/') ||
    /\.(?:png|jpg|jpeg|svg|webp|ico|webmanifest|wasm|js|css|json|mjs)$/i.test(url.pathname);

  if (isCacheableStatic) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        const cached = await cache.match(request);
        if (cached) {
          return cached;
        }
        try {
          const networkRes = await fetch(request);
          if (networkRes && networkRes.ok && networkRes.type === 'basic') {
            cache.put(request, networkRes.clone()).catch(() => undefined);
          }
          return networkRes;
        } catch {
          return cached || Response.error();
        }
      })()
    );
  }
});
