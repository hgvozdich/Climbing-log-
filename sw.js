// Caches the app shell so it opens offline. Data lives in Supabase plus the on-device cache in sb.js.
const V = 'climb-v5';
const SHELL = ['./', 'index.html', 'sb.js', 'config.js', 'manifest.webmanifest', 'vendor/supabase.js', 'vendor/d3.min.js', 'vendor/topojson-client.min.js', 'world.json', 'states.json', 'icons/icon-180.png', 'icons/icon-192.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())) });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())) });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return; // Supabase calls go straight to the network
  // vendor libraries, maps and icons never change: cache first. App code (page, sb.js, config.js): network first, so updates show up.
  const fixed = /\/(vendor|icons)\/|\.json$/.test(u.pathname);
  const put = (k, r) => { if (r.ok) { const c = r.clone(); caches.open(V).then(x => x.put(k, c)) } return r };
  if (fixed) {
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(n => put(e.request, n))));
  } else {
    const key = e.request.mode === 'navigate' ? 'index.html' : e.request;
    e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(n => put(key, n)).catch(() => caches.match(key, { ignoreSearch: true })));
  }
});
