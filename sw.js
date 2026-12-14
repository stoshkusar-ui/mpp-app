// Офлайн-кэш приложения + приём файла через «Поделиться → МПП Заказы»
const CACHE = 'mpp-v4.0.0';
const SHELL = ['./', 'index.html', 'app.js', 'style.css', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' }))))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== 'mpp-inbox').map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin) return;
  // файл из Telegram: сохраняем во «входящие», приложение загрузит его при открытии
  if (e.request.method === 'POST' && u.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const form = await e.request.formData();
        const f = form.get('file') || [...form.values()].find(v => v instanceof File);
        if (f) {
          const c = await caches.open('mpp-inbox');
          await c.put('inbox', new Response(await f.text(), { headers: { 'content-type': 'application/json' } }));
        }
      } catch (err) { /* приложение покажет, что файла нет */ }
      return Response.redirect(new URL('./#import', self.registration.scope).href, 303);
    })());
    return;
  }
  if (e.request.method !== 'GET') return;
  // всегда сверяемся с сервером (no-cache), чтобы новая версия приходила сразу; без сети — из кэша
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(r => {
    if (r.ok) { const cp = r.clone(); caches.open(CACHE).then(c => c.put(e.request, cp)); }
    return r;
  }).catch(() => caches.match(e.request).then(r => r || caches.match('index.html'))));
});
