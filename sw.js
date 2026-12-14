// Офлайн-кэш приложения + приём файла через «Поделиться → МПП Заказы»
const CACHE = 'mpp-v4.4.0';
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
  // Мгновенный запуск: программа берётся из памяти телефона, обновление скачивается в фоне
  // (новая версия приходит вместе с новым sw.js — он проверяется при каждом открытии)
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(e.request, { ignoreSearch: e.request.mode === 'navigate' });
    const net = fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; });
    if (hit) { net.catch(() => {}); return hit; }
    return net.catch(() => c.match('index.html'));
  }));
});
