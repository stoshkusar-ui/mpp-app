'use strict';
// МПП Заказы — офлайн-приложение торгового представителя
const VERSION = '5.8.0';
// Демо-режим для презентации: отдельная база на телефоне, рабочие данные не затрагиваются
// Кнопка демо видна только на телефоне руководителя: включается один раз ссылкой …/mpp-app/#demo
const BOSS = (() => { try { return localStorage.getItem('mpp_boss') === '1'; } catch (e) { return false; } })();
const DEMO = (() => { try { return localStorage.getItem('mpp_demo') === '1'; } catch (e) { return false; } })();
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (Math.round((n || 0) * 100) / 100).toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const qfmt = n => (Math.round((n || 0) * 1000) / 1000).toLocaleString('ru-RU');
const today = () => new Date().toISOString().slice(0, 10);
const uuid = () => crypto.randomUUID ? crypto.randomUUID()
  : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));

// ---------- IndexedDB ----------
const STORES = ['kv', 'warehouses', 'price_types', 'clients', 'products', 'prices', 'stock', 'orders', 'folders'];
let idb;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DEMO ? 'mpp-demo' : 'mpp', 2);
    r.onupgradeneeded = () => STORES.forEach(s => r.result.objectStoreNames.contains(s) || r.result.createObjectStore(s, { keyPath: s === 'kv' ? 'k' : 'id' }));
    r.onsuccess = () => { idb = r.result; idb.onversionchange = () => { idb.close(); location.reload(); }; res(idb); };
    r.onerror = () => rej(r.error);
  });
}
const tx = (stores, mode = 'readonly') => idb.transaction(stores, mode);
const done = t => new Promise((res, rej) => { t.oncomplete = res; t.onerror = t.onabort = () => rej(t.error); });
const getAll = s => new Promise((res, rej) => { const r = tx([s]).objectStore(s).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function kvGet(k, def) { const r = await new Promise(res => { const q = tx(['kv']).objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(); }); return r ? r.v : def; }
async function kvSet(k, v) { const t = tx(['kv'], 'readwrite'); t.objectStore('kv').put({ k, v }); await done(t); }
async function putOrder(o) { const t = tx(['orders'], 'readwrite'); t.objectStore('orders').put(o); await done(t); S.orders.set(o.id, o); }
async function delOrder(id) { const t = tx(['orders'], 'readwrite'); t.objectStore('orders').delete(id); await done(t); S.orders.delete(id); }

// ---------- состояние в памяти ----------
const S = { agent: null, created: '', clients: new Map(), products: new Map(), prices: new Map(), stock: new Map(),
  warehouses: new Map(), price_types: new Map(), orders: new Map(), folders: new Map(), newClients: [], groups: [], syncing: false, lastSync: 0 };

// Чтение нескольких хранилищ одной транзакцией, параллельно
function getMany(names) {
  return new Promise((res, rej) => {
    const t = tx(names), out = {};
    names.forEach(n => { const r = t.objectStore(n).getAll(); r.onsuccess = () => { out[n] = r.result; }; });
    t.oncomplete = () => res(out); t.onerror = t.onabort = () => rej(t.error);
  });
}
// Этап 1 (быстро): МПП, клиенты, заказы — сразу показываем экран
async function loadCore() {
  const d = await getMany(['kv', 'warehouses', 'price_types', 'clients', 'orders', 'folders']);
  const kv = new Map(d.kv.map(x => [x.k, x.v]));
  S.agent = kv.get('agent') || null; S.lastSync = kv.get('lastSync') || 0; S.created = kv.get('created') || '';
  S.newClients = kv.get('newClients') || [];
  S.boss = kv.get('boss') || null;
  for (const n of ['warehouses', 'price_types', 'clients', 'orders', 'folders']) S[n] = new Map(d[n].map(x => [x.id, x]));
}
// Этап 2 (в фоне): товары, цены, остатки
let catalogReady = false;
async function loadCatalog() {
  const d = await getMany(['products', 'prices', 'stock']);
  S.products = new Map(d.products.map(x => [x.id, x]));
  S.prices = new Map(d.prices.map(x => [x.id, x.price]));
  rebuildStock(d.stock);
  S.groups = [...new Set(d.products.map(p => p.grp).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru', { numeric: true }));
  catalogReady = true;
}
async function loadAll() { await loadCore(); await loadCatalog(); }
// Остатки по складам: основной склад МПП + дополнительные (у МСЦ — магазин и уценка)
function rebuildStock(rows) {
  S.stockBy = new Map();
  const main = mainWh();
  for (const r of rows) {
    const w = r.warehouse_id || main;
    if (!S.stockBy.has(w)) S.stockBy.set(w, new Map());
    const m = S.stockBy.get(w); m.set(r.product_id, (m.get(r.product_id) || 0) + r.qty);
  }
}
const mainWh = () => (S.agent && S.agent.warehouse_id) || '';
// склады, доступные МПП (основной первым)
function whList() {
  const ids = (S.agent && Array.isArray(S.agent.warehouse_ids) && S.agent.warehouse_ids.length) ? S.agent.warehouse_ids : [mainWh()];
  return ids.filter((x, i) => ids.indexOf(x) === i);
}
const whName = id => ((S.warehouses.get(id) || {}).name) || 'Склад';
const orderWh = o => (o && o.warehouse_id && whList().includes(o.warehouse_id)) ? o.warehouse_id : mainWh();
const stockOf = (pid, wh) => { const m = S.stockBy && S.stockBy.get(wh || mainWh()); return (m && m.get(pid)) || 0; };
// Тип цен клиента по договору (или по умолчанию)
const clientPT = client => (client && client.price_type_id) || (S.agent && S.agent.price_type_id) || '';
// Правило типа цен склада (магазин — розничная или по договору, уценка — дилерская)
const whRule = wh => (S.agent && Array.isArray(S.agent.warehouse_pt)) ? S.agent.warehouse_pt.find(r => r.warehouse_id === wh) || null : null;
// Тип цен заказа: у дополнительного склада — по его правилу; иначе выбранный МПП или по договору клиента
function orderPT(o, client) {
  const r = whRule(orderWh(o));
  if (r) return (r.by_contract && client && client.price_type_id) ? client.price_type_id : r.price_type_id;
  return o.price_type_id || clientPT(client);
}
// Типы цен для выбора: только из договоров клиентов этого МПП
function allowedPT() {
  let ids = (S.agent && Array.isArray(S.agent.price_type_ids) && S.agent.price_type_ids.length) ? S.agent.price_type_ids : null;
  if (!ids) { const set = new Set(); for (const c of S.clients.values()) { const t = clientPT(c); if (t) set.add(t); } ids = [...set]; }
  return ids.filter(id => S.price_types.has(id)).map(id => S.price_types.get(id)).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}
function priceFor(productId, client, ptOverride) {
  const pt = ptOverride || clientPT(client);
  let p = S.prices.get(productId + '|' + pt);
  if (p === undefined && S.agent && S.agent.price_type_id) p = S.prices.get(productId + '|' + S.agent.price_type_id);
  return Math.round(p || 0);   // целые тенге: округление по правилам математики
}

// ---------- обмен файлами (через Telegram) ----------
const DATA_STORES = ['warehouses', 'price_types', 'clients', 'products', 'prices', 'stock', 'folders'];

// Файл данных от 1С: {format:'mpp-data', agent, created, tables, orders}
async function importData(text, quiet) {
  let d;
  try { d = JSON.parse(text); } catch (e) { throw new Error('Это не файл данных МПП'); }
  if (d && d.format === 'mpp-boss' && d.agent && Array.isArray(d.orders)) return importBoss(d, quiet);
  if (!d || d.format !== 'mpp-data' || !d.tables || !d.agent) throw new Error('Это не файл данных МПП');
  if (DEMO && d.agent.login !== 'demo') {
    if (!confirm('Сейчас включён демо-режим: в нём заказы в 1С не уходят. Выключить демо и загрузить рабочие данные?')) return false;
    try { localStorage.removeItem('mpp_demo'); sessionStorage.setItem('mpp_pending_file', text); } catch (e) {}
    location.reload(); return false;
  }
  if (S.agent && S.agent.login && S.agent.login.toLowerCase() !== String(d.agent.login).toLowerCase()) {
    const unsent = [...S.orders.values()].filter(o => o.status === 'queued' || o.status === 'draft').length;
    if (!confirm(`Файл для другого МПП (${d.agent.name || d.agent.login}). Заменить данные на телефоне?` + (unsent ? ` Неотправленные заказы (${unsent}) будут удалены.` : ''))) return false;
    const t0 = tx(STORES, 'readwrite'); STORES.forEach(s => t0.objectStore(s).clear()); await done(t0);
  }
  const prev = await kvGet('created', '');
  if (prev && d.created < prev && !confirm('Этот файл старее уже загруженного. Всё равно загрузить?')) return false;
  const t = tx(STORES, 'readwrite');
  for (const name of DATA_STORES) {
    if (!Array.isArray(d.tables[name])) continue;
    const st = t.objectStore(name); st.clear();
    for (const row of d.tables[name]) {
      if (!row.id) row.id = row.product_id + '|' + (name === 'prices' ? row.price_type_id : row.warehouse_id);
      st.put(row);
    }
  }
  const ost = t.objectStore('orders');
  let changed = 0;
  for (const x of d.orders || []) {
    const o = S.orders.get(x.id);
    if (o && (o.status !== x.status || o.onec_number !== x.onec_number || (x.ship_number && o.ship_n !== x.ship_number))) {
      o.status = x.status; o.onec_number = x.onec_number; o.error = x.error || null;
      if (x.ship_number) { o.ship_n = x.ship_number; o.ship_e = null; }
      ost.put(o); changed++;
    }
  }
  const kv = t.objectStore('kv');
  kv.put({ k: 'agent', v: d.agent }); kv.put({ k: 'created', v: d.created }); kv.put({ k: 'lastSync', v: Date.now() });
  await done(t);
  S.agent = d.agent;
  await loadAll();
  if (!quiet) toast(`Данные на ${fmtCreated(d.created)} загружены: ${S.clients.size} клиентов, ${S.products.size} товаров` + (changed ? `, статусов заказов: ${changed}` : ''));
  return true;
}
// Файл руководителя: заказы всех МПП и их состояние
async function importBoss(d, quiet) {
  if (S.agent && S.agent.login !== 'boss') {
    if (!confirm('Это файл руководителя. Заменить данные МПП на этом телефоне режимом руководителя?')) return false;
    const t0 = tx(STORES, 'readwrite'); STORES.forEach(s => t0.objectStore(s).clear()); await done(t0);
  }
  const prev = await kvGet('created', '');
  if (prev && S.agent && S.agent.login === 'boss' && d.created < prev && !quiet && !confirm('Этот файл старее уже загруженного. Всё равно загрузить?')) return false;
  const t = tx(['kv'], 'readwrite'); const kv = t.objectStore('kv');
  kv.put({ k: 'agent', v: d.agent }); kv.put({ k: 'created', v: d.created }); kv.put({ k: 'boss', v: d }); kv.put({ k: 'lastSync', v: Date.now() });
  await done(t);
  try { localStorage.setItem('mpp_boss', '1'); } catch (e) {}
  S.agent = d.agent; S.boss = d; S.created = d.created; catalogReady = true;
  if (!quiet) toast(`Режим руководителя: заказы на ${fmtCreated(d.created)} (${d.orders.length} счетов за 7 дней)`);
  if (location.hash === '#welcome' || location.hash === '#import' || location.hash === '#clients') history.replaceState(null, '', '#border');
  return true;
}
const fmtCreated = c => c ? new Date(c).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';

function pickFile() {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.json,application/json,text/plain,*/*';
  inp.onchange = async () => {
    const f = inp.files[0]; if (!f) return;
    try { if (await importData(await f.text())) { location.hash = '#clients'; render(); } } catch (e) { toast(e.message); }
  };
  inp.click();
}

// Файл, присланный через «Поделиться → МПП Заказы» (сохраняет service worker)
async function importShared() {
  if (!('caches' in window)) return false;
  const c = await caches.open('mpp-inbox');
  const r = await c.match('inbox');
  if (!r) return false;
  await c.delete('inbox');
  try { return await importData(await r.text()); } catch (e) { toast(e.message); return false; }
}
let inboxBusy = false;
async function checkInbox() {
  if (inboxBusy) return; inboxBusy = true;
  const loader = $('#loader');
  try {
    const c = 'caches' in window && await caches.open('mpp-inbox');
    if (!c || !(await c.match('inbox'))) return;
    loader.hidden = false;
    if (await importShared()) { catalogReady = true; if (location.hash === '#import' || location.hash === '#welcome') history.replaceState(null, '', '#clients'); }
    render();
  } finally { loader.hidden = true; inboxBusy = false; }
}

// Заказы → файл → «Поделиться» → чат с ботом в Telegram
function ordersFile(list) {
  const name = (S.agent && S.agent.login) || 'mpp';
  const body = { format: 'mpp-orders', version: 1, login: S.agent && S.agent.login, name: S.agent && S.agent.name, key: S.agent && S.agent.key,
    created: new Date().toISOString(), orders: list.map(o => {
      const c = S.clients.get(o.client_id);
      return { id: o.id, client_id: o.client_id, client_name: c ? c.name : '', price_type_id: orderPT(o, c), warehouse_id: orderWh(o), ship: !!o.ship, doc_date: o.doc_date, ship_date: o.ship_date,
        comment: o.comment, items: o.items.map(i => ({ product_id: i.product_id, name: (S.products.get(i.product_id) || {}).name || '', qty: i.qty, price: Math.round(i.price || 0) })) };
    }) };
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  return new File([JSON.stringify(body)], `ZAKAZY_${name}_${stamp}.json`, { type: 'application/json' });
}
// Автоотправка: бот-почтальон кладёт файл заказов в канал офиса, 1С забирает его сама
const postOK = () => !!(S.agent && S.agent.post && S.agent.post.token && S.agent.post.chat);
async function postCall(method, form) {
  const r = await fetch(`https://api.telegram.org/bot${S.agent.post.token}/${method}`, { method: 'POST', body: form });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.description || ('HTTP ' + r.status));
  return j.result;
}
let autoBusy = false;
async function autoSend(list, quiet) {
  if (autoBusy) return false;
  autoBusy = true;
  try {
    const fd = new FormData();
    fd.append('chat_id', S.agent.post.chat);
    fd.append('caption', `mpp-orders ${S.agent.login} · ${S.agent.name || ''} · заказов: ${list.length}`);
    fd.append('document', ordersFile(list));
    await postCall('sendDocument', fd);
    for (const o of list) { o.status = 'sent'; o.error = null; o.sentAt = Date.now(); await putOrder(o); }
    if (!quiet) toast(`Отправлено в офис: ${list.length}. Статус обновится сам примерно через минуту.`);
    setTimeout(pollStatuses, 40000); setTimeout(pollStatuses, 75000); setTimeout(pollStatuses, 120000);
    return true;
  } catch (e) {
    if (!quiet) toast('Автоотправка не удалась: ' + e.message);
    reportError('заказы не отправились: ' + e.message);
    return false;
  } finally { autoBusy = false; }
}
// Статусы заказов из канала офиса: 1С публикует «#st {json}», почтальон их видит.
// Читаем без подтверждения (offset не передаём), чтобы статусы видели все телефоны; старые чистит 1С.
let stBusy = false;
async function pollStatuses() {
  if (stBusy || !postOK() || !navigator.onLine || DEMO) return;
  stBusy = true;
  try {
    const u = `https://api.telegram.org/bot${S.agent.post.token}/getUpdates?timeout=0&limit=100&allowed_updates=${encodeURIComponent('["channel_post"]')}`;
    const j = await (await fetch(u, { cache: 'no-store' })).json();
    if (!j.ok) return;
    let changed = 0, loaded = [], shipped = [], shipErr = [], df = null;
    for (const up of j.result) {
      const cp = up.channel_post;
      // файл данных для этого МПП: «#df ЛОГИН СОЗДАН» + zip (берём самый свежий)
      const cap = cp && cp.caption;
      if (cap && cap.startsWith('#df ') && cp.document) {
        const [, l, c] = cap.split(' ');
        if (String(l) === String(S.agent.login) && (!df || c > df.created)) df = { created: c, file_id: cp.document.file_id };
        continue;
      }
      const t = cp && cp.text;
      if (t && t.startsWith('#ncr ')) { if (await applyNewClientResult(t.slice(5))) changed++; continue; }
      if (!t || !t.startsWith('#st ')) continue;
      let d; try { d = JSON.parse(t.slice(4)); } catch (e) { continue; }
      if (!d || String(d.l) !== String(S.agent.login) || !Array.isArray(d.o)) continue;
      for (const x of d.o) {
        const o = S.orders.get(x.id);
        if (!o || o.status === 'loaded' && x.status !== 'loaded') continue;
        const shipCh = (x.s && o.ship_n !== x.s) || (x.se && o.ship_e !== x.se);
        if (o.status !== x.status || (o.onec_number || '') !== (x.n || '') || shipCh) {
          const wasLoaded = o.status === 'loaded' && o.onec_number === (x.n || '');
          o.status = x.status; o.onec_number = x.n || ''; o.error = x.e || null;
          if (x.s) { o.ship_n = x.s; o.ship_e = null; } else if (x.se) o.ship_e = x.se;
          await putOrder(o); changed++;
          if (x.s) shipped.push(x.s); else if (x.se) shipErr.push(x.se); else if (x.status === 'loaded' && !wasLoaded) loaded.push(x.n);
        }
      }
    }
    if (changed) {
      if (shipped.length) toast(`Реализация проведена № ${shipped.join(', ')}`);
      else if (shipErr.length) toast('Реализация не проведена: ' + shipErr[0]);
      else if (loaded.length) toast(`В 1С создан счёт № ${loaded.join(', ')}`);
      const r = location.hash.slice(1).split('/')[0];
      if (['orders', 'cart', 'client', 'clients', 'sync', ''].includes(r)) render();
    }
    await resendStale();
    if (df && df.created > (S.created || '')) pendingData = df;
    else if (!df || df.created <= (S.created || '')) await requestDataIfOld();
    await applyPendingData();
  } catch (e) { /* нет сети — попробуем позже */ } finally { stBusy = false; }
}

// Заказ «Ждёт 1С» дольше 3 часов (1С была выключена, Telegram хранит сообщения только сутки) — отправляем ещё раз сами.
// Дубля в 1С не будет: 1С узнаёт заказ по его номеру в приложении.
async function resendStale() {
  if (S.agent.role === 'boss' || DEMO) return;
  const now = Date.now();
  const stale = [...S.orders.values()].filter(o => o.status === 'sent' && o.sentAt && now - o.sentAt > 3 * 3600000);
  if (!stale.length) return;
  if (now - await kvGet('autoResendAt', 0) < 3 * 3600000) return;
  await kvSet('autoResendAt', now);
  if (await autoSend(stale, true)) toast(`Заказы без ответа 1С отправлены повторно: ${stale.length}`);
}

// ---------- автозагрузка данных из канала офиса ----------
// 1С кладёт в канал zip с данными МПП, зашифрованный его личным ключом; приложение скачивает и загружает само.
let pendingData = null, dataBusy = false, lastLoadErr = null;
const EDIT_ROUTES = ['order', 'cart', 'newclient'];
// Файл данных из канала: скрипт вида window.__mppDF("base64 зашифрованного zip")
function loadScriptData(url) {
  return new Promise((res, rej) => {
    const sc = document.createElement('script');
    const done = (fn, v) => { clearTimeout(tm); delete window.__mppDF; sc.remove(); fn(v); };
    const tm = setTimeout(() => done(rej, new Error('файл не загрузился за 90 с')), 90000);
    window.__mppDF = b64 => {
      try { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); done(res, u); }
      catch (e) { done(rej, e); }
    };
    sc.onerror = () => done(rej, new Error('файл из Telegram не загрузился'));
    sc.src = url; document.head.appendChild(sc);
  });
}
function loadZipLib() {
  if (window.zip) return Promise.resolve(window.zip);
  return new Promise((res, rej) => {
    const sc = document.createElement('script'); sc.src = 'zip.min.js';
    sc.onload = () => res(window.zip); sc.onerror = () => rej(new Error('не загрузилась библиотека zip'));
    document.head.appendChild(sc);
  });
}
async function applyPendingData() {
  if (!pendingData || dataBusy) return;
  const route = location.hash.slice(1).split('/')[0];
  if (EDIT_ROUTES.includes(route)) return;          // МПП оформляет заказ — загрузим, когда выйдет с экрана
  dataBusy = true;
  const df = pendingData;
  try {
    const f = await postCall('getFile', (() => { const fd = new FormData(); fd.append('file_id', df.file_id); return fd; })());
    const url = `https://api.telegram.org/file/bot${S.agent.post.token}/${f.file_path}`;
    let bytes;
    if (/\.js$/i.test(f.file_path)) bytes = await loadScriptData(url);   // файлы Telegram не читаются fetch'ем (нет CORS)
    else {
      const r = await fetch(url, { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      bytes = new Uint8Array(await r.arrayBuffer());
    }
    const zip = await loadZipLib();
    zip.configure({ useWebWorkers: false });
    const reader = new zip.ZipReader(new zip.Uint8ArrayReader(bytes));
    const entries = await reader.getEntries();
    const text = await entries[0].getData(new zip.TextWriter(), { password: S.agent.key });
    await reader.close();
    if (EDIT_ROUTES.includes(location.hash.slice(1).split('/')[0])) return;   // пока качали, начали заказ
    if (await importData(text, true)) {
      pendingData = null;
      await kvSet('loadErr', null); lastLoadErr = null;
      setTimeout(() => sendHeartbeat(false, true), 1000);   // руководитель сразу видит свежие данные в «статусе»
      toast(S.agent.role === 'boss' ? `Заказы МПП обновлены на ${fmtCreated(S.created)}` : `Данные обновлены: остатки и цены на ${fmtCreated(S.created)}`);
      render();
    }
  } catch (e) {
    if (/password/i.test(e.message)) pendingData = null;   // не наш ключ — не пытаемся снова
    const msg = 'данные из 1С не загрузились: ' + (e.message || e);
    await kvSet('loadErr', { t: Date.now(), msg }); lastLoadErr = msg;
    reportError(msg, true);
  } finally { dataBusy = false; }
}
// Данные старше часа и свежих в канале нет — просим 1С прислать (не чаще раза в 30 минут)
async function requestDataIfOld() {
  if (!S.created || !S.agent.key) return;
  const age = Date.now() - new Date(S.created).getTime();
  const last = await kvGet('dataRequested', 0);
  const boss = S.agent.role === 'boss';
  if (age < (boss ? 15 : 60) * 60000 || Date.now() - last < (boss ? 10 : 30) * 60000) return;
  await kvSet('dataRequested', Date.now());
  const fd = new FormData();
  fd.append('chat_id', S.agent.post.chat);
  fd.append('text', `#rq ${S.agent.login} ${S.agent.key}`);
  fd.append('disable_notification', 'true');
  try { await postCall('sendMessage', fd); setTimeout(pollStatuses, 60000); setTimeout(pollStatuses, 120000); } catch (e) { /* позже */ }
}
// ---------- состояние приложения → 1С (для руководителя: статус и сбои) ----------
// «#hb {...}» в канал офиса: версия, время данных, очередь заказов, последняя ошибка. 1С удаляет сообщение сразу.
const isNetErr = m => /failed to fetch|networkerror|load failed|network|сети|timeout|aborted/i.test(m || '');
async function reportError(msg, always) {
  if (DEMO || (!always && isNetErr(msg))) return;            // обрыв сети — не сбой: заказы ждут в очереди и уйдут сами
  try { await kvSet('lastErr', { t: Date.now(), msg: String(msg).slice(0, 200) }); } catch (e) {}
  setTimeout(() => sendHeartbeat(true), 1500);
}
let hbBusy = false;
async function sendHeartbeat(urgent, now) {
  if (hbBusy || DEMO || !postOK() || !navigator.onLine || !S.agent.key || S.agent.role === 'boss') return;
  const last = await kvGet('hbAt', 0);
  if (!now && Date.now() - last < (urgent ? 2 * 60000 : 30 * 60000)) return;
  hbBusy = true;
  try {
    const err = await kvGet('lastErr', null);
    const cnt = st => [...S.orders.values()].filter(o => o.status === st).length;
    const body = { l: S.agent.login, k: S.agent.key, v: VERSION + (OLD_HOST ? ' (старый адрес)' : ''), c: S.created || '', q: cnt('queued'), w: cnt('sent'), e: err ? err.msg : '' };
    const fd = new FormData();
    fd.append('chat_id', S.agent.post.chat);
    fd.append('text', '#hb ' + JSON.stringify(body));
    fd.append('disable_notification', 'true');
    await postCall('sendMessage', fd);
    await kvSet('hbAt', Date.now());
    if (err) await kvSet('lastErr', null);
  } catch (e) { /* нет сети — сообщим позже */ } finally { hbBusy = false; }
}
window.addEventListener('error', e => reportError('ошибка приложения: ' + (e.message || '')));
window.addEventListener('unhandledrejection', e => reportError('ошибка приложения: ' + ((e.reason && e.reason.message) || e.reason || '')));

async function requestDataNow() {
  if (!postOK()) { toast('Нет связи с офисом: загрузите файл данных от бота один раз.'); return; }
  await kvSet('dataRequested', 0);
  const fd = new FormData();
  fd.append('chat_id', S.agent.post.chat);
  fd.append('text', `#rq ${S.agent.login} ${S.agent.key}`);
  fd.append('disable_notification', 'true');
  try {
    await postCall('sendMessage', fd);
    await kvSet('dataRequested', Date.now());
    toast('Запросил свежие данные у 1С — загрузятся сами через 1–2 минуты');
    [30000, 60000, 100000, 150000].forEach(t => setTimeout(pollStatuses, t));
  } catch (e) { toast('Не удалось: ' + e.message); }
}

// Неотправленные заказы уходят сами, как только есть интернет
async function flushQueue() {
  if (!postOK() || !navigator.onLine) return;
  const list = [...S.orders.values()].filter(o => o.status === 'queued');
  if (list.length && await autoSend(list, true)) { toast(`Неотправленные заказы (${list.length}) ушли в офис`); render(); }
}
async function sendOrders() {
  const list = [...S.orders.values()].filter(o => o.status === 'queued');
  if (!list.length) { toast('Нет заказов к отправке'); return; }
  if (DEMO) { await demoSend(list); return; }
  if (postOK()) {
    if (!navigator.onLine) { toast('Нет интернета. Заказ сохранён и уйдёт в офис сам, когда появится сеть.'); render(); return; }
    if (await autoSend(list)) { render(); return; }
    if (!confirm('Автоотправка не удалась. Отправить файл вручную через «Поделиться»?')) { render(); return; }
  }
  const file = ordersFile(list);
  let ok = false;
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Заказы МПП', text: `Заказы: ${list.length}` });
      ok = true;
    } catch (e) {
      if (e.name === 'AbortError') return;
      toast('Не удалось открыть «Поделиться»: ' + e.message);
    }
  }
  if (!ok) { // компьютер или старый браузер: скачать файл и отправить боту вручную
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
    ok = confirm('Файл заказов сохранён. Отправьте его боту в Telegram. Отметить заказы как отправленные?');
  }
  if (!ok) return;
  for (const o of list) { o.status = 'sent'; o.error = null; o.sentAt = Date.now(); await putOrder(o); }
  toast(`Заказов в файле: ${list.length}. В Telegram выберите чат с ботом и нажмите «Отправить». Бот ответит «Файл получен».`);
  render();
}

// Счёт на оплату (PDF) придёт от бота в Telegram
async function requestInvoice(o) {
  if (DEMO) { location.hash = '#invoice/' + o.id; return; }
  if (postOK() && navigator.onLine) {
    try {
      const fd = new FormData();
      fd.append('chat_id', S.agent.post.chat);
      fd.append('text', `/invoice ${o.id} ${S.agent.login} ${S.agent.key}`);
      await postCall('sendMessage', fd);
      toast('Запрос отправлен. Счёт в PDF придёт от бота в Telegram в течение минуты.');
      return;
    } catch (e) { /* пробуем через ссылку на бота */ }
  }
  if (S.agent && S.agent.bot) { location.href = `https://t.me/${S.agent.bot}?start=inv_${o.id}`; return; }
  toast('Напишите боту в Telegram «счёт» — он пришлёт список счетов с кнопками.');
}

// Складская накладная по проведённой реализации — PDF придёт от бота
async function requestNakl(o) {
  if (DEMO) { toast('В демо накладная не формируется. В работе PDF придёт от бота в Telegram.'); return; }
  if (postOK() && navigator.onLine) {
    try {
      const fd = new FormData();
      fd.append('chat_id', S.agent.post.chat);
      fd.append('text', `/nakl ${o.id} ${S.agent.login} ${S.agent.key}`);
      await postCall('sendMessage', fd);
      toast('Запрос отправлен. Накладная в PDF придёт от бота в Telegram в течение минуты.');
      return;
    } catch (e) { /* пробуем через ссылку на бота */ }
  }
  if (S.agent && S.agent.bot) { location.href = `https://t.me/${S.agent.bot}?start=nak_${o.id}`; return; }
  toast('Нет связи с ботом. Попробуйте позже.');
}

async function resetAll() {
  if (DEMO) return demoRestart();
  const unsent = [...S.orders.values()].filter(o => o.status === 'queued' || o.status === 'draft').length;
  if (!confirm('Удалить с телефона все данные и заказы?' + (unsent ? ` Неотправленных заказов: ${unsent}.` : ''))) return;
  const t = tx(STORES, 'readwrite'); STORES.forEach(s => t.objectStore(s).clear()); await done(t);
  S.agent = null; await loadAll(); location.hash = '#welcome'; render();
}

// ---------- интерфейс ----------
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, 3500); }
function updateNet() {
  const n = $('#net'); const q = [...S.orders.values()].filter(o => o.status === 'queued').length;
  const parts = [];
  if (S.agent && S.created) {
    const age = (Date.now() - new Date(S.created)) / 36e5;
    if (age > 12) parts.push(postOK() ? `Данные от ${fmtCreated(S.created)} — обновляются, подождите минуту` : `Данные от ${fmtCreated(S.created)} — напишите боту «обновить»`);
  }
  if (q) parts.push(`Не отправлено заказов: ${q}`);
  n.textContent = parts.join(' · '); n.hidden = !parts.length;
}
function setHeader(title, back) {
  $('#title').textContent = title;
  const b = $('#back'); b.hidden = !back; b.onclick = () => back === true ? history.back() : (location.hash = back);
}
function setTab(name) {
  $('#tabs').hidden = false;
  document.querySelectorAll('#tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === name));
}
const ui = { clientQ: '', prodQ: '', prodGrp: '', orderQ: '', orderGrp: '', onlyStock: false, orderOnlyStock: localStorage.getItem('orderOnlyStock') !== '0' };
const STATUS = { draft: 'Черновик', queued: 'Не отправлен', sent: 'Ждёт 1С', loaded: 'В 1С', error: 'Ошибка' };
const badge = o => (o.ship_n ? `<span class="badge loaded">🚚 Реализация № ${esc(o.ship_n)}</span>`
  : `<span class="badge ${o.status}">${o.status === 'sent' && o.ship ? 'Ждёт реализацию' : (STATUS[o.status] || o.status)}${o.onec_number ? ' № ' + esc(o.onec_number) : ''}</span>`)
  + (o.ship_e && !o.ship_n && o.status === 'loaded' ? ' <span class="badge error">реализация не проведена</span>' : '');
// заказ можно править, пока по нему нет счёта в 1С
const canEdit = o => ['draft', 'queued', 'error'].includes(o.status) && !o.onec_number;
const orderTotal = o => o.items.reduce((s, i) => s + i.qty * i.price, 0);

// Переезд на новый адрес: старое приложение (github.io) показывает плашку со ссылкой
const NEW_URL = 'https://mpp-zakazy.pages.dev/';
const OLD_HOST = /github\.io$/i.test(location.hostname);
function movedBanner() {
  if (!OLD_HOST) return;
  let b = document.getElementById('moved');
  if (!b) {
    b = document.createElement('div'); b.id = 'moved';
    b.style.cssText = 'background:#b42318;color:#fff;padding:10px 12px;font-size:14px;line-height:1.35';
    document.getElementById('top').after(b);
  }
  const q = [...S.orders.values()].filter(o => o.status === 'queued' || o.status === 'draft' || o.status === 'error').length;
  b.innerHTML = '<b>Приложение переехало на новый адрес.</b> Это старое скоро перестанет работать.<br>'
    + (q ? `Сначала отправьте неотправленные заказы (${q}) — откройте «Заказы».<br>` : '')
    + '1) Откройте новое приложение и установите его на главный экран. 2) Напишите боту «файл» и откройте присланный файл в новом приложении.<br>'
    + `<a href="${NEW_URL}" target="_blank" rel="noopener" style="display:inline-block;margin-top:6px;background:#fff;color:#b42318;padding:6px 10px;border-radius:8px;font-weight:700;text-decoration:none">Открыть новое приложение</a>`;
}

function render() {
  updateNet(); movedBanner();
  const v = $('#view'); const [route, arg] = location.hash.slice(1).split('/');
  if (route === 'demo') { if (!DEMO && enterDemo()) return; history.replaceState(null, '', S.agent ? '#clients' : '#welcome'); return render(); }
  if (!S.agent) return viewWelcome(v);
  if (isBoss()) return renderBoss(v, route, arg);
  if (route === 'import') { history.replaceState(null, '', '#clients'); checkInbox(); return render(); }
  $('#tabs').hidden = false;
  const bar = document.querySelector('.bar'); if (bar) bar.remove();
  if (!catalogReady && (route === 'order' || route === 'products' || route === 'cart')) {
    setHeader(route === 'products' ? 'Остатки' : 'Заказ', route === 'products' ? null : '#orders');
    setTab(route === 'products' ? 'products' : 'orders');
    v.innerHTML = '<div class="empty">Загружаю товары и цены…</div>'; return;
  }
  switch (route) {
    case 'client': return viewClient(v, decodeURIComponent(arg));
    case 'order': return viewOrder(v, arg);
    case 'cart': return viewCart(v, arg);
    case 'products': return viewProducts(v);
    case 'orders': return viewOrders(v);
    case 'pick': return viewPickClient(v);
    case 'sync': return viewSync(v);
    case 'newclient': return viewNewClient(v);
    case 'invoice': return viewInvoice(v, arg);
    case 'boss': return viewBossDemo(v);
    default: return viewClients(v);
  }
}

// ---------- РЕЖИМ РУКОВОДИТЕЛЯ ----------
const isBoss = () => !!(S.agent && S.agent.role === 'boss' && !DEMO && S.boss);
const bf = { view: 'inv', period: 'today', only: 'all', mpp: '', q: '' };
let bossTabs = false;
function renderBoss(v, route, arg) {
  if (!bossTabs) {
    $('#tabs').innerHTML = `<a href="#border" data-tab="border"><span>🧾</span>Заказы</a><a href="#bmpp" data-tab="bmpp"><span>👥</span>МПП</a><a href="#sync" data-tab="sync"><span>⚙</span>Обмен</a>`;
    bossTabs = true;
  }
  $('#tabs').hidden = false;
  const bar = document.querySelector('.bar'); if (bar) bar.remove();
  if (route === 'bo') return viewBossOrder(v, arg);
  if (route === 'bs') return viewBossShip(v, arg);
  if (route === 'bmpp') return viewBossMpps(v);
  if (route === 'sync') return viewBossSync(v);
  if (route !== 'border') history.replaceState(null, '', '#border');
  return viewBossOrders(v);
}
const shortName = n => String(n || '').replace(/\s+(МПП|КАМ)\b.*$/i, '').split(/\s+/).slice(0, 2).join(' ');
const mppById = id => (S.boss.mpps || []).find(m => m.id === id) || { name: 'МПП', color: '⚪' };
const isoDay = iso => String(iso || '').slice(0, 10);
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const fmtIso = iso => iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)} ${iso.slice(11, 16)}` : '';
const payCls = p => /^оплачен$/i.test(p) ? 'loaded' : /частично/i.test(p) ? 'queued' : /отмен/i.test(p) ? 'draft' : p ? 'error' : 'draft';
const shipCls = p => /^отгружен$/i.test(p) ? 'loaded' : /частично/i.test(p) ? 'queued' : p ? 'sent' : 'draft';
function bossFiltered() {
  const t = todayIso(), q = bf.q.trim().toLowerCase();
  return S.boss.orders.filter(o => {
    const cancelled = /отмен/i.test(o.pay);
    if (bf.only === 'cancel') { if (!cancelled) return false; } else if (cancelled) return false;
    if (bf.period === 'today' && isoDay(o.d) !== t) return false;
    if (bf.mpp && o.m !== bf.mpp) return false;
    if (bf.only === 'noship' && /^отгружен$/i.test(o.ship)) return false;
    if (bf.only === 'nopay' && /^оплачен$/i.test(o.pay)) return false;
    if (bf.only === 'app' && !o.app) return false;
    if (q && !(o.c.toLowerCase().includes(q) || String(o.n).includes(q))) return false;
    return true;
  });
}
function bossRow(o) {
  return `<a class="row" href="#bo/${o.id}"><div class="main"><div class="nm">${o.app ? '📱 ' : ''}${esc(o.c)}</div>
    <div class="sub">№ ${esc(o.n)} · ${fmtIso(o.d)} · ${esc(shortName(mppById(o.m).name))}</div>
    <div class="sub"><span class="badge ${payCls(o.pay)}">${esc(o.pay || 'новый')}</span> <span class="badge ${shipCls(o.ship)}">${esc(o.ship || 'не отгружен')}</span></div></div>
    <div class="rt"><b>${money(Math.round(o.s || 0))} ₸</b></div></a>`;
}
function viewBossOrders(v) {
  setHeader('Заказы МПП'); setTab('border');
  const chip = (k, val, txt) => `<button class="chip ${bf[k] === val ? 'on' : ''}" data-k="${k}" data-v="${val}">${txt}</button>`;
  const ships = S.boss.ships || [];
  const top = `<div class="chips">${chip('view', 'inv', '🧾 Счета')}${chip('view', 'ship', `🚚 Отгрузки сегодня (${ships.length})`)}</div>`;
  if (bf.view === 'ship') return viewBossShips(v, top, chip);
  v.innerHTML = top + `<div class="chips">${chip('period', 'today', 'Сегодня')}${chip('period', 'week', '7 дней')}
      ${chip('only', 'all', 'Все')}${chip('only', 'noship', 'Не отгружено')}${chip('only', 'nopay', 'Не оплачено')}${chip('only', 'app', '📱 Из приложения')}${chip('only', 'cancel', 'Отменённые')}</div>
    <select class="f" id="bmpp" style="margin-bottom:8px"><option value="">Все МПП</option>${S.boss.mpps.map(m => `<option value="${m.id}" ${bf.mpp === m.id ? 'selected' : ''}>${m.color} ${esc(m.name)}</option>`).join('')}</select>
    <input class="search" id="bq" placeholder="Поиск: клиент или № счёта" value="${esc(bf.q)}">
    <div id="blist"></div>
    <div class="more">Данные из 1С на ${fmtCreated(S.created)} · обновляются сами</div>`;
  const draw = () => {
    const list = bossFiltered(), sum = list.reduce((a, o) => a + (o.s || 0), 0);
    const noship = list.filter(o => !/^отгружен$/i.test(o.ship)).length, nopay = list.filter(o => !/^оплачен$/i.test(o.pay)).length;
    $('#blist').innerHTML = `<div class="card"><div class="kv"><span class="mut">Счетов</span><b>${list.length}</b></div>
      <div class="kv"><span class="mut">Сумма</span><b>${money(Math.round(sum || 0))} ₸</b></div>
      <div class="kv"><span class="mut">Не отгружено / не оплачено</span><span>${noship} / ${nopay}</span></div></div>`
      + (list.length ? `<div class="list">${list.slice(0, 400).map(bossRow).join('')}</div>` : '<div class="empty">Нет заказов по выбранным условиям</div>');
  };
  draw();
  v.querySelectorAll('.chip').forEach(b => b.onclick = () => { bf[b.dataset.k] = b.dataset.v; render(); });
  $('#bmpp').onchange = e => { bf.mpp = e.target.value; draw(); };
  $('#bq').oninput = e => { bf.q = e.target.value; draw(); };
}
function viewBossShips(v, top, chip) {
  const mppSel = `<select class="f" id="bmpp" style="margin-bottom:8px"><option value="">Все МПП</option>${S.boss.mpps.map(m => `<option value="${m.id}" ${bf.mpp === m.id ? 'selected' : ''}>${m.color} ${esc(m.name)}</option>`).join('')}</select>`;
  v.innerHTML = top + `<div class="chips">${chip('only', 'all', 'Все')}${chip('only', 'bad', '⚠️ Несоответствие цен')}</div>` + mppSel + '<div id="blist"></div>'
    + `<div class="more">Отгрузки (реализации) за сегодня на ${fmtCreated(S.created)}. Другой день — в боте: «сводка 14.12»</div>`;
  const draw = () => {
    const list = (S.boss.ships || []).filter(x => (!bf.mpp || x.m === bf.mpp) && (bf.only !== 'bad' || !x.ok)).sort((a, b) => b.d.localeCompare(a.d));
    const sum = list.reduce((a, x) => a + (x.s || 0), 0), okc = list.filter(x => x.ok).length;
    $('#blist').innerHTML = `<div class="card"><div class="kv"><span class="mut">Отгрузка за день</span><b>${money(Math.round(sum))} ₸</b></div>
      <div class="kv"><span class="mut">Выгружено заказов</span><b>${list.length}</b></div>
      <div class="kv"><span class="mut">Цены согласно договорам</span><span class="${okc === list.length ? 'ok' : 'warn'}">${okc}</span></div></div>`
      + (list.length ? `<div class="list">${list.map((x, i) => `<a class="row" href="#bs/${encodeURIComponent(x.n + '|' + x.c)}"><div class="main">
        <div class="nm">${x.ok ? '✅' : '⚠️'} ${esc(x.c)}</div>
        <div class="sub">№ ${esc(x.n)} · ${fmtIso(x.d).slice(6)} · ${esc(shortName(mppById(x.m).name))}</div>
        ${x.ok ? '' : `<div class="sub warn">договор: ${esc(x.dog)} → отгрузка: ${esc(x.fact || x.doc)}</div>`}</div>
        <div class="rt"><b>${money(Math.round(x.s || 0))} ₸</b></div></a>`).join('')}</div>` : '<div class="empty">Отгрузок нет</div>');
  };
  draw();
  v.querySelectorAll('.chip').forEach(b => b.onclick = () => { bf[b.dataset.k] = b.dataset.v; if (b.dataset.k === 'view') bf.only = 'all'; render(); });
  $('#bmpp').onchange = e => { bf.mpp = e.target.value; draw(); };
}
function viewBossShip(v, key) {
  const k = decodeURIComponent(key || '');
  const x = (S.boss.ships || []).find(y => y.n + '|' + y.c === k);
  setHeader(x ? 'Отгрузка № ' + x.n : 'Отгрузка', '#border'); setTab('border');
  if (!x) { v.innerHTML = '<div class="empty">Отгрузка не найдена (данные обновились)</div>'; return; }
  const m = mppById(x.m);
  v.innerHTML = `<div class="card"><h2>${x.ok ? '✅' : '⚠️'} ${esc(x.c)}</h2>
    <div class="kv"><span class="mut">Реализация</span><span>№ ${esc(x.n)} от ${fmtIso(x.d)}</span></div>
    <div class="kv"><span class="mut">МПП</span><span>${m.color} ${esc(m.name)}</span></div>
    <div class="kv"><span class="mut">Сумма</span><b>${money(Math.round(x.s || 0))} ₸</b></div>
    <div class="kv"><span class="mut">Тип цен договора</span><span>${esc(x.dog)}</span></div>
    <div class="kv"><span class="mut">Тип цен в документе</span><span>${esc(x.doc || '—')}</span></div>
    <div class="kv"><span class="mut">Цены</span><span class="${x.ok ? 'ok' : 'bad'}">${x.ok ? 'согласно договору' : 'несоответствие'}</span></div>
    ${x.ok ? '' : `<div class="kv"><span class="mut">Строк с отклонением</span><span>${x.bad} из ${x.rows}</span></div>
    <div class="kv"><span class="mut">Разница с договором</span><b class="${x.diff < 0 ? 'bad' : 'ok'}">${x.diff > 0 ? '+' : ''}${money(Math.round(x.diff || 0))} ₸</b></div>`}</div>`
    + ((x.lines || []).length ? `<div class="card" style="overflow-x:auto"><b>Строки с отклонением</b><table class="invt"><tr><th>Товар</th><th>Кол.</th><th>Факт</th><th>Договор</th></tr>
      ${x.lines.map(l => `<tr><td>${esc(l[0])}<br><span class="mut">${esc(l[4])}</span></td><td>${l[1]}</td><td>${money(Math.round(l[2]))}</td><td>${l[3] ? money(Math.round(l[3])) : '—'}</td></tr>`).join('')}</table></div>`
      : (x.ok ? '' : '<div class="card mut">Тип цен в документе отличается от договора, строки по ценам совпали.</div>'));
}
function viewBossOrder(v, id) {
  const o = S.boss.orders.find(x => x.id === id);
  setHeader(o ? 'Счёт № ' + o.n : 'Счёт', '#border'); setTab('border');
  if (!o) { v.innerHTML = '<div class="empty">Счёт не найден (данные обновились)</div>'; return; }
  const m = mppById(o.m);
  v.innerHTML = `<div class="card"><h2>${o.app ? '📱 ' : ''}${esc(o.c)}</h2>
    <div class="kv"><span class="mut">Счёт</span><span>№ ${esc(o.n)} от ${fmtIso(o.d)}</span></div>
    <div class="kv"><span class="mut">МПП</span><span>${m.color} ${esc(m.name)}</span></div>
    <div class="kv"><span class="mut">Тип цен</span><span>${esc(o.pt || '—')}</span></div>
    <div class="kv"><span class="mut">Оплата</span><span class="badge ${payCls(o.pay)}">${esc(o.pay || 'новый')}</span></div>
    <div class="kv"><span class="mut">Отгрузка</span><span class="badge ${shipCls(o.ship)}">${esc(o.ship || 'не отгружен')}</span></div>
    <div class="kv"><span class="mut">Источник</span><span>${o.app ? 'приложение МПП' : 'создан в 1С'}</span></div></div>
    <div class="card" style="overflow-x:auto"><table class="invt"><tr><th>Товар</th><th>Кол.</th><th>Цена</th><th>Сумма</th></tr>
    ${(o.items || []).map(i => `<tr><td>${esc(i[0])}</td><td>${i[1]}</td><td>${money(Math.round(i[2] || 0))}</td><td>${money(Math.round(i[3] || 0))}</td></tr>`).join('')}</table>
    <div class="kv"><b>Итого</b><b>${money(Math.round(o.s || 0))} ₸</b></div></div>`;
}
function viewBossMpps(v) {
  setHeader('МПП: статус работы'); setTab('bmpp');
  const t = todayIso();
  v.innerHTML = `<div class="list">${S.boss.mpps.map(m => {
    const mine = S.boss.orders.filter(o => o.m === m.id && !/отмен/i.test(o.pay));
    const today = mine.filter(o => isoDay(o.d) === t);
    const sumT = today.reduce((a, o) => a + (o.s || 0), 0), sumW = mine.reduce((a, o) => a + (o.s || 0), 0);
    return `<a class="row" href="#border" data-m="${m.id}"><div class="main"><div class="nm">${m.color} ${esc(m.name)}</div>
      <div class="sub">сегодня: ${today.length} сч. · ${money(Math.round(sumT || 0))} ₸ · 7 дней: ${money(Math.round(sumW || 0))} ₸</div>
      ${m.status ? `<div class="sub" style="white-space:pre-line">${esc(m.status)}</div>` : ''}</div></a>`;
  }).join('')}</div>
  <div class="more">🟢 в порядке · 🟡 внимание · 🔴 сбой · ⚪ не подключён<br>Состояние на ${fmtCreated(S.created)}</div>`;
  v.querySelectorAll('a[data-m]').forEach(a => a.onclick = () => { bf.mpp = a.dataset.m; bf.period = 'today'; bf.only = 'all'; });
}
function viewBossSync(v) {
  setHeader('Обмен'); setTab('sync');
  v.innerHTML = `<div class="card"><h2>Руководитель</h2>
    <div class="kv"><span class="mut">Данные из 1С на</span><span>${fmtCreated(S.created)}</span></div>
    <div class="kv"><span class="mut">Счетов за 7 дней</span><span>${S.boss.orders.length}</span></div>
    <div class="kv"><span class="mut">Обновление</span><span class="${postOK() ? 'ok' : ''}">${postOK() ? 'автоматически' : 'файлом от бота'}</span></div>
    ${lastLoadErr ? `<div class="kv"><span class="mut">Последняя попытка</span><span class="bad">${esc(lastLoadErr)}</span></div>` : ''}</div>
    ${postOK() ? '<button class="btn" id="refreshNow">Обновить сейчас</button>' : ''}
    <button class="btn sec" id="demo">Демо-режим для презентации</button>
    <button class="btn sec" id="pick">Загрузить файл данных</button>
    <div class="card mut" style="font-size:14px">Заказы всех МПП обновляются сами: каждые 10 минут в рабочее время и при открытии приложения. Сводка, статус и сообщения о сбоях — в Telegram-боте.</div>
    <button class="btn danger" id="reset">Удалить данные с телефона</button>
    <button class="btn sec" id="upd">Проверить обновление приложения</button>
    <div class="more" id="ver">Версия ${VERSION} · режим руководителя</div>`;
  if ($('#refreshNow')) $('#refreshNow').onclick = requestDataNow;
  $('#demo').onclick = enterDemo;
  $('#pick').onclick = pickFile;
  $('#upd').onclick = checkUpdate;
  $('#reset').onclick = async () => {
    if (!confirm('Удалить данные руководителя с телефона?')) return;
    const t = tx(STORES, 'readwrite'); STORES.forEach(s => t.objectStore(s).clear()); await done(t);
    location.hash = '#welcome'; location.reload();
  };
}

function viewWelcome(v) {
  setHeader('МПП Заказы'); $('#tabs').hidden = true;
  v.innerHTML = `<div class="login card"><h2>Добро пожаловать</h2>
    <p>Данные приходят от офиса файлом в Telegram.</p>
    <ol style="padding-left:20px;line-height:1.5">
      <li>Откройте бота компании в Telegram и отправьте: <b>/reg КОД</b> (6 цифр, код подключения даёт офис)</li>
      <li>Бот пришлёт файл <b>MPP_…json</b>. Нажмите на него → «Поделиться» → <b>МПП Заказы</b>.</li>
    </ol>
    <p class="mut">Если «МПП Заказы» нет в списке «Поделиться» — сохраните файл и выберите его кнопкой ниже.</p>
    <button class="btn" id="pick">Выбрать файл данных</button>
    ${BOSS ? '<button class="btn sec" id="demo">Демо-режим для презентации</button>' : ''}</div>
    <div class="more" id="ver">Версия ${VERSION}</div>`;
  $('#pick').onclick = pickFile;
  if (BOSS) $('#demo').onclick = enterDemo;
  secretDemoTap($('#ver'));
}

function viewClients(v) {
  setHeader(S.agent ? S.agent.name || 'Клиенты' : 'Клиенты'); setTab('clients');
  const pend = S.newClients.filter(n => n.status !== 'created' || Date.now() - (n.doneAt || 0) < 86400000);
  v.innerHTML = `<input class="search" id="q" placeholder="Поиск клиента, БИН, адрес" value="${esc(ui.clientQ)}">
    ${pend.length ? `<div class="list" style="margin-bottom:10px">${pend.map(n => `<div class="row"><div class="main"><div class="nm">${esc(n.name)}</div>
      <div class="sub">${esc(n.bin)} · новый клиент${n.msg ? ' · ' + esc(n.msg) : ''}</div></div>
      <div class="rt"><span class="badge ${NC_CLASS[n.status] || ''}">${NC_STATUS[n.status] || n.status}</span>
      ${n.status !== 'sent' ? `<button class="del" data-nc="${esc(n.id)}" aria-label="Убрать">✕</button>` : ''}</div></div>`).join('')}</div>` : ''}
    <div id="res"></div><a class="fab" href="#newclient" aria-label="Новый клиент">+</a>`;
  v.querySelectorAll('button[data-nc]').forEach(b => b.onclick = async () => {
    S.newClients = S.newClients.filter(n => n.id !== b.dataset.nc); await kvSet('newClients', S.newClients); render();
  });
  const draw = () => {
    const q = ui.clientQ.toLowerCase();
    let list = [...S.clients.values()];
    if (q) list = list.filter(c => (c.name + ' ' + (c.bin || '') + ' ' + (c.address || '')).toLowerCase().includes(q));
    list.sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
    $('#res').innerHTML = !S.clients.size ? `<div class="empty">Клиентов пока нет.<br>Нажмите ⟳ для обмена.</div>` :
      !list.length ? '<div class="empty">Ничего не найдено</div>' :
      `<div class="list">${list.slice(0, 300).map(c => `<a class="row" href="#client/${encodeURIComponent(c.id)}">
        <div class="main"><div class="nm">${esc(c.name)}</div><div class="sub">${esc(c.address || c.bin || '')}</div></div>
        ${c.debt ? `<div class="rt ${c.debt > 0 ? 'bad' : 'ok'}">${money(c.debt)}</div>` : ''}</a>`).join('')}</div>
        ${list.length > 300 ? `<div class="more">Показано 300 из ${list.length}. Уточните поиск.</div>` : ''}`;
  };
  $('#q').oninput = e => { ui.clientQ = e.target.value; draw(); };
  draw();
}

function viewClient(v, id) {
  const c = S.clients.get(id);
  if (!c) { location.hash = '#clients'; return; }
  setHeader(c.name, '#clients'); setTab('clients');
  const orders = [...S.orders.values()].filter(o => o.client_id === id).sort((a, b) => b.created - a.created);
  const pt = S.price_types.get(c.price_type_id || (S.agent && S.agent.price_type_id));
  v.innerHTML = `<div class="card"><h2>${esc(c.name)}</h2>
    ${c.bin ? `<div class="kv"><span class="mut">БИН/ИИН</span><span>${esc(c.bin)}</span></div>` : ''}
    ${c.address ? `<div class="kv"><span class="mut">Адрес</span><span>${esc(c.address)}</span></div>` : ''}
    ${c.phone ? `<div class="kv"><span class="mut">Телефон</span><a href="tel:${esc(c.phone)}">${esc(c.phone)}</a></div>` : ''}
    <div class="kv"><span class="mut">Долг</span><span class="${c.debt > 0 ? 'bad' : ''}">${money(c.debt)} ₸</span></div>
    ${pt ? `<div class="kv"><span class="mut">Цены</span><span>${esc(pt.name)}</span></div>` : ''}
    ${c.has_contract === false ? '<div class="bad" style="font-size:14px;margin-top:6px">Нет договора с покупателем: заказ не загрузится в 1С. Сообщите в офис.</div>' : ''}</div>
    <button class="btn" id="new">+ Новый заказ</button>
    ${orders.length ? `<div class="list">${orders.map(o => orderRow(o)).join('')}</div>` : ''}`;
  $('#new').onclick = () => newOrder(id);
}
async function newOrder(clientId) {
  const o = { id: uuid(), client_id: clientId, doc_date: today(), ship_date: '', comment: '', items: [], status: 'draft', created: Date.now() };
  await putOrder(o); location.hash = '#order/' + o.id;
}
// Выбор клиента для нового заказа (кнопка «+» на вкладке «Заказы»)
function viewPickClient(v) {
  setHeader('Новый заказ: клиент', '#orders'); setTab('orders');
  v.innerHTML = `<input class="search" id="q" placeholder="Поиск клиента, БИН, адрес" value="${esc(ui.pickQ || '')}"><div id="res"></div>`;
  const draw = () => {
    const q = (ui.pickQ || '').toLowerCase();
    let list = [...S.clients.values()];
    if (q) list = list.filter(c => (c.name + ' ' + (c.bin || '') + ' ' + (c.address || '')).toLowerCase().includes(q));
    list.sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
    $('#res').innerHTML = !list.length ? '<div class="empty">Ничего не найдено</div>' :
      `<div class="list">${list.slice(0, 300).map(c => `<a class="row" data-id="${esc(c.id)}">
        <div class="main"><div class="nm">${esc(c.name)}</div><div class="sub">${esc(c.address || c.bin || '')}</div></div>
        ${c.has_contract === false ? '<div class="rt bad">нет договора</div>' : ''}</a>`).join('')}</div>
        ${list.length > 300 ? `<div class="more">Показано 300 из ${list.length}. Уточните поиск.</div>` : ''}`;
    $('#res').querySelectorAll('a.row').forEach(a => a.onclick = () => newOrder(a.dataset.id));
  };
  $('#q').oninput = e => { ui.pickQ = e.target.value; draw(); };
  draw();
  $('#q').focus();
}
function orderRow(o, withDel) {
  const c = S.clients.get(o.client_id);
  const href = canEdit(o) ? `#order/${o.id}` : `#cart/${o.id}`;
  return `<a class="row" href="${href}"><div class="main"><div class="nm">${esc(c ? c.name : 'Клиент удалён')}</div>
    <div class="sub">${new Date(o.created).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })} · ${o.items.length} поз.${o.warehouse_id && o.warehouse_id !== mainWh() ? ' · <span class="warn">' + esc(whName(o.warehouse_id)) + '</span>' : ''} ${o.error ? '<span class="bad">· ' + esc(o.error) + '</span>' : ''}</div></div>
    <div class="rt">${money(orderTotal(o))}<br>${badge(o)}</div>${withDel ? `<button class="del" data-del="${o.id}" aria-label="Удалить заказ">🗑</button>` : ''}</a>`;
}
// Удаление заказа с телефона (с подтверждением)
async function askDeleteOrder(o) {
  const c = S.clients.get(o.client_id);
  const name = c ? c.name : 'клиент удалён';
  let msg = `Удалить заказ «${name}» на ${money(orderTotal(o))} ₸?`;
  if (o.status === 'sent') msg += '\n\nЗаказ уже отправлен в офис. Удаление с телефона не отменяет его — если нужно отменить, сообщите в офис.';
  else if (o.status === 'loaded') msg += '\n\nСчёт в 1С' + (o.onec_number ? ' № ' + o.onec_number : '') + ' останется — заказ удалится только с телефона.';
  if (!confirm(msg)) return false;
  await delOrder(o.id); toast('Заказ удалён'); return true;
}

function productList(filterQ, grp, onlyStock, wh) {
  const q = filterQ.toLowerCase().split(/\s+/).filter(Boolean);
  let list = [...S.products.values()];
  if (grp) list = list.filter(p => p.grp === grp);
  if (onlyStock) list = list.filter(p => stockOf(p.id, wh) > 0);
  if (q.length) list = list.filter(p => { const s = (p.name + ' ' + (p.sku || '')).toLowerCase(); return q.every(w => s.includes(w)); });
  return list.sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
}
function chips(sel) {
  return `<div class="chips"><button class="chip ${!sel ? 'on' : ''}" data-g="">Все</button>${S.groups.map(g =>
    `<button class="chip ${g === sel ? 'on' : ''}" data-g="${esc(g)}">${esc(g)}</button>`).join('')}</div>`;
}

function viewProducts(v) {
  const whs = whList();
  if (!whs.includes(ui.prodWh)) ui.prodWh = whs[0];
  setHeader('Остатки' + (whs.length === 1 && S.warehouses.get(whs[0]) ? ': ' + whName(whs[0]) : ''));
  setTab('products');
  v.innerHTML = `${whs.length > 1 ? `<div class="chips" id="whs">${whs.map(w => `<button class="chip ${w === ui.prodWh ? 'on' : ''}" data-w="${esc(w)}">${esc(whName(w))}</button>`).join('')}</div>` : ''}
    <input class="search" id="q" placeholder="Название или артикул" value="${esc(ui.prodQ)}">
    <label class="mut" style="display:block;margin:0 0 8px"><input type="checkbox" id="os" ${ui.onlyStock ? 'checked' : ''}> только в наличии</label>
    <div id="ch"></div><div id="res"></div>`;
  const draw = () => {
    $('#ch').innerHTML = chips(ui.prodGrp);
    $('#ch').querySelectorAll('.chip').forEach(b => b.onclick = () => { ui.prodGrp = b.dataset.g; draw(); });
    const list = productList(ui.prodQ, ui.prodGrp, ui.onlyStock, ui.prodWh);
    $('#res').innerHTML = !list.length ? '<div class="empty">Нет товаров</div>' :
      `<div class="list">${list.slice(0, 200).map(p => { const s = stockOf(p.id, ui.prodWh); return `<div class="row">
        <div class="main"><div class="nm">${esc(p.name)}</div><div class="sub">${esc(p.sku || '')} · ${money(priceFor(p.id, null, (whRule(ui.prodWh) || {}).price_type_id))} ₸</div></div>
        <div class="rt ${s > 0 ? 'ok' : 'mut'}">${qfmt(s)} ${esc(p.unit || '')}</div></div>`; }).join('')}</div>
        ${list.length > 200 ? `<div class="more">Показано 200 из ${list.length}. Уточните поиск.</div>` : ''}`;
  };
  $('#q').oninput = e => { ui.prodQ = e.target.value; draw(); };
  $('#os').onchange = e => { ui.onlyStock = e.target.checked; draw(); };
  if ($('#whs')) $('#whs').querySelectorAll('.chip').forEach(b => b.onclick = () => { ui.prodWh = b.dataset.w; viewProducts(v); });
  draw();
}

function viewOrder(v, id) {
  const o = S.orders.get(id);
  if (!o) { location.hash = '#orders'; return; }
  if (!canEdit(o)) { location.hash = '#cart/' + id; return; }
  const c = S.clients.get(o.client_id);
  setHeader('Заказ: ' + (c ? c.name : ''), '#client/' + encodeURIComponent(o.client_id)); setTab('clients');
  for (const i of o.items) i.price = Math.round(i.price || 0);   // старые черновики с тиынами
  const pts = allowedPT(), curPT = orderPT(o, c), defPT = clientPT(c);
  const whs = whList();
  v.innerHTML = `${whs.length > 1 ? `<label class="f" style="margin-top:0">Склад (с него будет счёт)</label>
    <select class="f" id="wh" style="margin-bottom:8px">${whs.map(w => `<option value="${esc(w)}" ${w === orderWh(o) ? 'selected' : ''}>${esc(whName(w))}${w === mainWh() ? ' (основной)' : ''}</option>`).join('')}</select>` : ''}
    ${whRule(orderWh(o)) ? `<div class="kv" style="margin:0 0 8px"><span class="mut">Тип цен</span><span><b>${esc((S.price_types.get(curPT) || {}).name || '—')}</b> <span class="mut">— склад ${esc(whName(orderWh(o)))}</span></span></div>`
    : pts.length > 1 ? `<label class="f" style="margin-top:0">Тип цен</label>
    <select class="f" id="pt" style="margin-bottom:8px">${pts.map(t => `<option value="${esc(t.id)}" ${t.id === curPT ? 'selected' : ''}>${esc(t.name)}${t.id === defPT ? ' (по договору)' : ''}</option>`).join('')}
      ${pts.some(t => t.id === curPT) ? '' : `<option value="${esc(curPT)}" selected>${esc((S.price_types.get(curPT) || {}).name || 'по договору')}</option>`}</select>` : ''}
    <input class="search" id="q" placeholder="Поиск товара" value="${esc(ui.orderQ)}">
    <label class="mut" style="display:block;margin:0 0 8px"><input type="checkbox" id="os" ${ui.orderOnlyStock ? 'checked' : ''}> в наличии</label>
    <div id="ch"></div><div id="res"></div>`;
  const bar = document.createElement('div'); bar.className = 'bar';
  bar.innerHTML = `<div class="sum" id="sum"></div><a class="btn" href="#cart/${id}">Корзина</a>`;
  document.body.appendChild(bar);
  const sum = () => { $('#sum').textContent = `${o.items.length} поз. · ${money(orderTotal(o))} ₸`; };
  let saveT;
  const save = () => { clearTimeout(saveT); saveT = setTimeout(() => { if (o.status !== 'draft') o.status = 'draft'; putOrder(o); updateNet(); }, 300); };
  const setQty = (pid, qty) => {
    qty = Math.max(0, Math.round(qty * 1000) / 1000);
    const i = o.items.findIndex(x => x.product_id === pid);
    if (qty === 0) { if (i >= 0) o.items.splice(i, 1); }
    else if (i >= 0) o.items[i].qty = qty;
    else o.items.push({ product_id: pid, qty, price: priceFor(pid, c, orderPT(o, c)) });
    sum(); save();
    return qty;
  };
  const draw = () => {
    $('#ch').innerHTML = chips(ui.orderGrp);
    $('#ch').querySelectorAll('.chip').forEach(b => b.onclick = () => { ui.orderGrp = b.dataset.g; draw(); });
    let list = productList(ui.orderQ, ui.orderGrp, false);
    // «в наличии»: товары с остатком + уже добавленные в заказ (чтобы их можно было убрать)
    const wh = orderWh(o);
    if (ui.orderOnlyStock) list = list.filter(p => stockOf(p.id, wh) > 0 || o.items.some(x => x.product_id === p.id));
    $('#res').innerHTML = !list.length ? '<div class="empty">Нет товаров</div>' :
      `<div class="list">${list.slice(0, 150).map(p => {
        const s = stockOf(p.id, wh), it = o.items.find(x => x.product_id === p.id);
        return `<div class="row ${it ? 'has' : ''}" data-id="${esc(p.id)}"><div class="main"><div class="nm">${esc(p.name)}</div>
          <div class="sub">${money(priceFor(p.id, c, orderPT(o, c)))} ₸ · <span class="${s > 0 ? 'ok' : 'bad'}">ост. ${qfmt(s)}</span> ${esc(p.unit || '')}</div></div>
          <div class="qty"><button data-d="-1">−</button><input inputmode="decimal" value="${it ? it.qty : ''}" placeholder="0"><button data-d="1">+</button></div></div>`;
      }).join('')}</div>${list.length > 150 ? `<div class="more">Показано 150 из ${list.length}. Уточните поиск.</div>` : ''}`;
    $('#res').querySelectorAll('.row').forEach(r => {
      const pid = r.dataset.id, inp = r.querySelector('input');
      const upd = q => { const n = setQty(pid, q); inp.value = n || ''; r.classList.toggle('has', n > 0); };
      r.querySelectorAll('button').forEach(b => b.onclick = () => upd((parseFloat(inp.value.replace(',', '.')) || 0) + Number(b.dataset.d)));
      inp.onchange = () => upd(parseFloat(inp.value.replace(',', '.')) || 0);
      inp.onfocus = () => inp.select();
    });
  };
  $('#q').oninput = e => { ui.orderQ = e.target.value; draw(); };
  if ($('#pt')) $('#pt').onchange = e => {
    o.price_type_id = e.target.value === defPT ? '' : e.target.value;
    for (const i of o.items) i.price = priceFor(i.product_id, c, orderPT(o, c));   // пересчёт цен заказа
    const zero = o.items.filter(i => !i.price).length;
    sum(); save(); draw();
    toast('Цены пересчитаны: ' + ((S.price_types.get(orderPT(o, c)) || {}).name || '') + (zero ? `. Без цены: ${zero} поз.` : ''));
  };
  if ($('#wh')) $('#wh').onchange = e => {
    o.warehouse_id = e.target.value === mainWh() ? '' : e.target.value;
    for (const i of o.items) i.price = priceFor(i.product_id, c, orderPT(o, c));   // цены по типу цен склада
    const short = o.items.filter(i => stockOf(i.product_id, orderWh(o)) < i.qty).length;
    putOrder(o); const ob = document.querySelector('.bar'); if (ob) ob.remove(); viewOrder(v, id);
    toast('Склад: ' + whName(orderWh(o)) + ', цены: ' + ((S.price_types.get(orderPT(o, c)) || {}).name || '') + (short ? `. Не хватает остатка: ${short} поз.` : ''));
  };
  $('#os').onchange = e => { ui.orderOnlyStock = e.target.checked; try { localStorage.setItem('orderOnlyStock', e.target.checked ? '1' : '0'); } catch (x) {} draw(); };
  draw(); sum();
}

function viewCart(v, id) {
  const o = S.orders.get(id);
  if (!o) { location.hash = '#orders'; return; }
  const c = S.clients.get(o.client_id);
  const edit = canEdit(o);
  const canShip = !!(S.agent && S.agent.can_ship);
  setHeader(edit ? 'Корзина' : 'Заказ', true); setTab('orders');
  const rows = o.items.map(i => { const p = S.products.get(i.product_id); return `<div class="row"><div class="main">
      <div class="nm">${esc(p ? p.name : 'Товар удалён')}</div><div class="sub">${qfmt(i.qty)} × ${money(i.price)}</div></div>
      <div class="rt">${money(i.qty * i.price)}</div></div>`; }).join('');
  v.innerHTML = `<div class="card"><h2>${esc(c ? c.name : '')}</h2>
    <div class="kv"><span class="mut">Статус</span>${badge(o)}</div>
    ${o.error ? `<div class="bad" style="font-size:14px">${esc(o.error)}</div>` : ''}
    ${o.onec_number ? `<div class="kv"><span class="mut">Счёт</span><span>№ ${esc(o.onec_number)}</span></div>` : ''}
    ${o.ship_n ? `<div class="kv"><span class="mut">Реализация</span><b>№ ${esc(o.ship_n)} — проведена</b></div>` : ''}
    ${o.ship_e && !o.ship_n ? `<div class="bad" style="font-size:14px">Реализация не проведена: ${esc(o.ship_e)}</div>` : ''}
    ${whList().length > 1 || (o.warehouse_id && o.warehouse_id !== mainWh()) ? `<div class="kv"><span class="mut">Склад</span><span>${esc(whName(orderWh(o)))}</span></div>` : ''}
    <div class="kv"><span class="mut">Тип цен</span><span>${esc((S.price_types.get(orderPT(o, c)) || {}).name || '—')}${o.price_type_id ? ' <span class="warn">(выбран)</span>' : ''}</span></div>
    <div class="kv"><span class="mut">Сумма</span><b>${money(orderTotal(o))} ₸</b></div></div>
    ${edit ? `<label class="f">Дата отгрузки</label><input class="f" type="date" id="sd" value="${esc(o.ship_date)}" min="${today()}">
    <label class="f">Комментарий</label><textarea class="f" id="cm" rows="2">${esc(o.comment)}</textarea>` :
    (o.comment ? `<div class="card">${esc(o.comment)}</div>` : '')}
    <div class="list" style="margin-top:10px">${rows || '<div class="empty">Корзина пуста</div>'}</div>
    ${edit ? `<a class="btn sec" href="#order/${o.id}">Изменить товары</a>
      <button class="btn" id="send" ${o.items.length ? '' : 'disabled'}>Сохранить и отправить в офис</button>
      ${canShip ? `<button class="btn ship" id="sendShip" ${o.items.length ? '' : 'disabled'}>🚚 Отправить и провести реализацию</button>` : ''}
      <button class="btn sec" id="later" ${o.items.length ? '' : 'disabled'}>Сохранить, отправить позже</button>
      <button class="btn danger" id="del">Удалить заказ</button>` :
      ((o.status === 'loaded' || o.status === 'sent') ? `<button class="btn" id="inv">Получить счёт на оплату</button>` : '')
      + (o.ship_n ? `<button class="btn ship" id="nakl">📦 Получить накладную</button>` : '')
      + (canShip && o.status === 'loaded' && !o.ship_n ? `<button class="btn ship" id="ship">🚚 ${o.ship_e ? 'Провести реализацию ещё раз' : 'Провести реализацию по счёту'}</button>` : '')
      + (o.status === 'sent' ? `<div class="card mut" style="font-size:14px">Если от бота нет ответа с номером счёта, нажмите «Отправить ещё раз». Дубля в 1С не будет.</div>
      <button class="btn sec" id="resend">Отправить ещё раз</button>` : '')
      + `<button class="btn sec" id="copy">Повторить заказ</button>`}`;
  if (!edit && (o.status === 'loaded' || o.status === 'sent')) $('#inv').onclick = () => requestInvoice(o);
  const askShip = () => confirm(`Провести реализацию в 1С?\n\n${c ? c.name : ''}\nСклад: ${whName(orderWh(o))}\nСумма: ${money(orderTotal(o))} ₸\n\nТовар спишется со склада, клиенту начислится долг. Если товара не хватит, реализация не создастся.`);
  if ($('#nakl')) $('#nakl').onclick = () => requestNakl(o);
  if ($('#ship')) $('#ship').onclick = async () => {
    if (!askShip()) return;
    o.ship = true; o.ship_e = null; o.status = 'queued'; await putOrder(o); location.hash = '#orders'; await sendOrders();
  };
  if ($('#sendShip')) $('#sendShip').onclick = async () => {
    if (!askShip()) return;
    o.ship_date = $('#sd').value; o.comment = $('#cm').value; o.ship = true; o.ship_e = null; o.status = 'queued'; o.error = null;
    S.orders.set(o.id, o); location.hash = '#orders'; await sendOrders(); await putOrder(o); render();
  };
  if (!edit && o.status === 'sent') $('#resend').onclick = async () => { o.status = 'queued'; await putOrder(o); location.hash = '#orders'; await sendOrders(); };
  if (edit) {
    $('#sd').onchange = e => { o.ship_date = e.target.value; putOrder(o); };
    $('#cm').onchange = e => { o.comment = e.target.value; putOrder(o); };
    $('#send').onclick = async () => {
      o.ship_date = $('#sd').value; o.comment = $('#cm').value; o.status = 'queued'; o.error = null;
      S.orders.set(o.id, o);
      location.hash = '#orders';
      await sendOrders();          // откроет «Поделиться» → выбрать чат с ботом
      await putOrder(o); render();
    };
    $('#later').onclick = async () => {
      o.ship_date = $('#sd').value; o.comment = $('#cm').value; o.status = 'queued'; o.error = null;
      await putOrder(o); toast('Заказ сохранён. Отправьте все заказы на вкладке «Заказы»'); location.hash = '#orders';
    };
    $('#del').onclick = async () => { if (await askDeleteOrder(o)) location.hash = '#orders'; };
  } else {
    $('#copy').onclick = async () => {
      const n = { id: uuid(), client_id: o.client_id, price_type_id: o.price_type_id || '', warehouse_id: o.warehouse_id || '', doc_date: today(), ship_date: '', comment: '', status: 'draft', created: Date.now(),
        items: o.items.filter(i => S.products.has(i.product_id)).map(i => ({ product_id: i.product_id, qty: i.qty, price: priceFor(i.product_id, c, orderPT(o, c)) })) };
      await putOrder(n); location.hash = '#cart/' + n.id;
    };
  }
}

function viewOrders(v) {
  setHeader('Заказы'); setTab('orders');
  const list = [...S.orders.values()].sort((a, b) => b.created - a.created);
  const q = list.filter(o => o.status === 'queued').length;
  const loaded = list.filter(o => o.status === 'loaded').length;
  const waiting = list.filter(o => o.status === 'sent').length;
  v.innerHTML = (q ? `<button class="btn" id="sendAll">Отправить в офис (${q})</button>` : '')
    + (list.length ? `<div class="list">${list.slice(0, 300).map(o => orderRow(o, true)).join('')}</div>` : '<div class="empty">Заказов нет.<br>Нажмите «+», чтобы выбрать клиента и создать заказ.</div>')
    + (waiting ? `<button class="btn sec" id="resendAll">Отправить ещё раз ждущие 1С (${waiting})</button>` : '')
    + (loaded ? `<button class="btn sec" id="delLoaded">Удалить загруженные в 1С (${loaded})</button>` : '')
    + `<a class="fab" href="#pick" aria-label="Новый заказ">+</a>`;
  if (q) $('#sendAll').onclick = sendOrders;
  v.querySelectorAll('button.del').forEach(b => b.onclick = async e => {
    e.preventDefault(); e.stopPropagation();
    const o = S.orders.get(b.dataset.del);
    if (o && await askDeleteOrder(o)) render();
  });
  if (waiting) $('#resendAll').onclick = async () => {
    for (const o of list.filter(o => o.status === 'sent')) { o.status = 'queued'; await putOrder(o); }
    await sendOrders();
  };
  if (loaded) $('#delLoaded').onclick = async () => {
    if (!confirm(`Удалить с телефона ${loaded} заказ(ов), уже загруженных в 1С? Счета в 1С останутся.`)) return;
    for (const o of list.filter(o => o.status === 'loaded')) await delOrder(o.id);
    toast('Загруженные заказы удалены с телефона'); render();
  };
}

function viewSync(v) {
  setHeader('Обмен'); setTab('sync');
  const cnt = st => [...S.orders.values()].filter(o => o.status === st).length;
  const wh = S.agent && S.warehouses.get(S.agent.warehouse_id);
  v.innerHTML = `<div class="card"><h2>${esc(S.agent ? S.agent.name || S.agent.login : '')}</h2>
    <div class="kv"><span class="mut">Данные на</span><span>${fmtCreated(S.created)}</span></div>
    <div class="kv"><span class="mut">Обновление данных</span><span class="${postOK() ? 'ok' : ''}">${postOK() ? 'автоматически' : 'файлом от бота'}</span></div>
    ${lastLoadErr ? `<div class="kv"><span class="mut">Последняя попытка</span><span class="bad">${esc(lastLoadErr)}</span></div>` : ''}
    <div class="kv"><span class="mut">${whList().length > 1 ? 'Склады' : 'Склад'}</span><span>${esc(whList().length > 1 ? whList().map(whName).join(', ') : (wh ? wh.name : 'все склады'))}</span></div>
    <div class="kv"><span class="mut">Клиентов</span><span>${S.clients.size}</span></div>
    <div class="kv"><span class="mut">Товаров</span><span>${S.products.size}</span></div>
    <div class="kv"><span class="mut">Отправка заказов</span><span class="${postOK() ? 'ok' : ''}">${postOK() ? 'автоматически' : 'через «Поделиться»'}</span></div>
    <div class="kv"><span class="mut">Не отправлено заказов</span><span>${cnt('queued')}</span></div>
    <div class="kv"><span class="mut">Ждут 1С</span><span>${cnt('sent')}</span></div>
    <div class="kv"><span class="mut">С ошибкой</span><span class="${cnt('error') ? 'bad' : ''}">${cnt('error')}</span></div></div>
    <button class="btn" id="send" ${cnt('queued') ? '' : 'disabled'}>Отправить заказы в офис (${cnt('queued')})</button>
    ${postOK() ? '<button class="btn sec" id="refreshNow">Обновить данные сейчас</button>' : ''}
    <button class="btn sec" id="pick">Загрузить файл данных</button>
    <div class="card mut" style="font-size:14px">${postOK()
      ? 'Остатки и цены обновляются сами: каждый час в рабочее время и при открытии приложения, если данные старше часа. Ничего нажимать не нужно.'
      : 'Свежие остатки: напишите боту в Telegram «<b>обновить</b>», откройте присланный файл → «Поделиться» → «МПП Заказы».'}</div>
    <button class="btn danger" id="reset">Удалить данные с телефона</button>
    <button class="btn sec" id="upd">Проверить обновление приложения</button>
    ${DEMO ? `<button class="btn sec" id="boss">Сводка руководителя (пример)</button>
      <button class="btn sec" id="demoReset">Начать презентацию заново</button>
      <button class="btn" id="demoExit">Выйти из демо-режима</button>`
      : BOSS ? `<button class="btn sec" id="demo">Демо-режим для презентации</button>` : ''}
    <div class="more" id="ver">Версия ${VERSION}${DEMO ? ' · ДЕМО' : ''}</div>`;
  $('#upd').onclick = checkUpdate;
  if (DEMO) { $('#boss').onclick = () => { location.hash = '#boss'; }; $('#demoExit').onclick = exitDemo; $('#demoReset').onclick = demoRestart; }
  else if (BOSS) $('#demo').onclick = enterDemo;
  if (!DEMO) secretDemoTap($('#ver'));
  $('#send').onclick = sendOrders;
  if ($('#refreshNow')) $('#refreshNow').onclick = requestDataNow;
  $('#pick').onclick = pickFile;
  $('#reset').onclick = resetAll;
}

// Проверка новой версии приложения: заказы и данные не трогаем, обновляем только файлы программы
async function checkUpdate() {
  if (!navigator.onLine) { toast('Нет интернета'); return; }
  try {
    const r = await fetch('app.js?t=' + Date.now(), { cache: 'no-store' });
    const m = (await r.text()).match(/VERSION = '([^']+)'/);
    const latest = m ? m[1] : '';
    if (latest && latest === VERSION) { toast('У вас последняя версия ' + VERSION); return; }
    toast('Обновляю до версии ' + latest + '…');
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== 'mpp-inbox').map(k => caches.delete(k)));
    const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
    if (reg) await reg.update().catch(() => {});
    setTimeout(() => location.reload(), 800);
  } catch (e) { toast('Не удалось проверить: ' + e.message); }
}


// ---------- НОВЫЙ КЛИЕНТ ----------
const NC_STATUS = { sent: 'Ждёт 1С', created: 'Создан в 1С', exists: 'Уже есть в 1С', error: 'Ошибка' };
const NC_CLASS = { sent: 'sent', created: 'loaded', exists: 'queued', error: 'error' };
const KINDS = [['too', 'ТОО — Товарищество с ограниченной ответственностью'], ['ip', 'ИП — Индивидуальный предприниматель'], ['fl', 'Физическое лицо'], ['other', 'Другое юрлицо (АО, ГУ, КХ…)']];
// Как 1С запишет наименование (то же правило, что в обработке)
function ncNames(kind, name) {
  let t = String(name || '').replace(/\s+/g, ' ').trim(), k = kind;
  const F = [['ТОВАРИЩЕСТВО С ОГРАНИЧЕННОЙ ОТВЕТСТВЕННОСТЬЮ', 'too'], ['ИНДИВИДУАЛЬНЫЙ ПРЕДПРИНИМАТЕЛЬ', 'ip'], ['ТОО', 'too'], ['ИП', 'ip']];
  for (const [p, v] of F) {
    const u = t.toUpperCase();
    if (u.startsWith(p + ' ') || u.startsWith(p + '"') || u.startsWith(p + '«')) { t = t.slice(p.length).trim(); if (k !== 'other') k = v; break; }
    if (u.endsWith(' ' + p)) { t = t.slice(0, t.length - p.length).trim(); if (k !== 'other') k = v; break; }
  }
  while (t.length > 1 && '"«“„'.includes(t[0]) && '"»”“'.includes(t[t.length - 1])) t = t.slice(1, -1).trim();
  t = t.replace(/[«»]/g, '"');
  if (k === 'too') return { kind: k, short: t, full: 'Товарищество с ограниченной ответственностью "' + t + '"', jf: 'Юр. лицо' };
  if (k === 'ip') return { kind: k, short: 'ИП ' + t, full: 'Индивидуальный предприниматель ' + t, jf: 'Физ. лицо' };
  return { kind: k, short: t, full: t, jf: k === 'fl' ? 'Физ. лицо' : 'Юр. лицо' };
}
// Контрольная цифра ИИН/БИН Казахстана
function binValid(b) {
  if (!/^\d{12}$/.test(b)) return false;
  const d = b.split('').map(Number);
  let s = 0; for (let i = 0; i < 11; i++) s += d[i] * (i + 1);
  let k = s % 11;
  if (k === 10) { s = 0; for (let i = 0; i < 11; i++) s += d[i] * (((i + 2) % 11) + 1); k = s % 11; }
  return k !== 10 && k === d[11];
}
function folderPath(id) {
  const parts = []; let f = S.folders.get(id), guard = 0;
  while (f && guard++ < 10) { parts.unshift(f.name); f = f.parent ? S.folders.get(f.parent) : null; }
  return parts.join(' / ');
}
function viewNewClient(v) {
  setHeader('Новый клиент', '#clients'); setTab('clients');
  const folders = [...S.folders.values()].map(f => ({ id: f.id, path: folderPath(f.id) })).sort((a, b) => a.path.localeCompare(b.path, 'ru'));
  const d = ui.nc || (ui.nc = { kind: 'too', name: '', bin: '', phone: '', addr: '', addr_fact: '', same: true, email: '', contact: '', folder: folders.length ? folders[0].id : '', comment: '' });
  v.innerHTML = (DEMO ? `<div class="card" style="font-size:13px;background:#fff7ed">ДЕМО: БИН <b>123456789013</b> — клиент будет создан; БИН <b>060240012348</b> — покажет «уже есть в 1С».</div>` : '')
    + `<div class="card mut" style="font-size:14px">Клиент будет создан в 1С в выбранной папке. Если такой БИН/ИИН уже есть в базе 1С — придёт уведомление, второй карточки не будет.</div>
    <label class="f">Вид</label><select class="f" id="kind">${KINDS.map(k => `<option value="${k[0]}" ${d.kind === k[0] ? 'selected' : ''}>${k[1]}</option>`).join('')}</select>
    <label class="f">${d.kind === 'ip' ? 'ФИО предпринимателя или название ИП *' : d.kind === 'fl' ? 'ФИО полностью *' : d.kind === 'too' ? 'Название ТОО (без «ТОО» и кавычек) *' : 'Наименование полностью *'}</label><input class="f" id="name" value="${esc(d.name)}" placeholder="${d.kind === 'ip' ? 'Иванов Иван Иванович' : d.kind === 'fl' ? 'Иванов Иван Иванович' : d.kind === 'too' ? 'Ромашка' : 'АО «Ромашка»'}">
    <div id="namePrev" class="card" style="font-size:13px;margin-top:6px"></div>
    <label class="f">${d.kind === 'ip' || d.kind === 'fl' ? 'ИИН' : 'БИН'} * (12 цифр)</label><input class="f" id="bin" inputmode="numeric" maxlength="12" value="${esc(d.bin)}">
    <div id="binMsg" class="mut" style="font-size:13px;min-height:18px"></div>
    <label class="f">Телефон *</label><input class="f" id="phone" type="tel" value="${esc(d.phone)}" placeholder="+7 7__ ___ __ __">
    <label class="f">Юридический адрес *</label><input class="f" id="addr" value="${esc(d.addr)}" placeholder="г. Астана, ул. …, д. …">
    <label class="mut" style="display:block;margin:6px 0"><input type="checkbox" id="same" ${d.same ? 'checked' : ''}> фактический адрес совпадает</label>
    <div id="factBox" ${d.same ? 'hidden' : ''}><label class="f">Фактический адрес</label><input class="f" id="addr_fact" value="${esc(d.addr_fact)}"></div>
    <label class="f">Email</label><input class="f" id="email" type="email" value="${esc(d.email)}">
    <label class="f">Контактное лицо</label><input class="f" id="contact" value="${esc(d.contact)}" placeholder="ФИО, должность">
    <label class="f">Папка в 1С *</label><select class="f" id="folder">${folders.length ? folders.map(f => `<option value="${esc(f.id)}" ${d.folder === f.id ? 'selected' : ''}>${esc(f.path)}</option>`).join('') : '<option value="">— нет списка папок, обновите данные —</option>'}</select>
    <label class="f">Комментарий для офиса</label><textarea class="f" id="comment" rows="2">${esc(d.comment)}</textarea>
    <button class="btn" id="ncSend">Отправить в 1С</button>`;
  const sync = () => { for (const k of ['name', 'bin', 'phone', 'addr', 'addr_fact', 'email', 'contact', 'folder', 'comment', 'kind']) d[k] = $('#' + k).value.trim(); d.same = $('#same').checked; };
  const checkBin = () => {
    const b = $('#bin').value.replace(/\D/g, ''); $('#bin').value = b; const m = $('#binMsg');
    if (!b) { m.textContent = ''; return; }
    if (b.length < 12) { m.textContent = `Ещё ${12 - b.length} цифр`; m.className = 'mut'; return; }
    if (!binValid(b)) { m.textContent = 'Неверный БИН/ИИН: не сходится контрольная цифра'; m.className = 'bad'; return; }
    const dup = [...S.clients.values()].find(c => (c.bin || '').trim() === b);
    if (dup) { m.textContent = `Уже есть в вашей базе: ${dup.name}`; m.className = 'bad'; return; }
    m.textContent = 'БИН/ИИН корректный'; m.className = 'ok';
  };
  const prev = () => {
    const nm = $('#name').value.trim(), p = $('#namePrev');
    if (!nm) { p.innerHTML = '<span class="mut">Вид организации 1С допишет полностью сама — выберите его выше.</span>'; return; }
    const r = ncNames($('#kind').value, nm);
    p.innerHTML = `<div class="mut">Так будет в 1С:</div><div>Наименование: <b>${esc(r.short)}</b></div><div>Полное: <b>${esc(r.full)}</b></div><div>Юр./физ. лицо: <b>${r.jf}</b></div>`
      + (r.kind !== $('#kind').value ? `<div class="bad">Вид исправлен по наименованию: ${r.kind === 'ip' ? 'ИП' : 'ТОО'}</div>` : '');
  };
  $('#name').oninput = () => { prev(); sync(); };
  prev();
  $('#bin').oninput = () => { checkBin(); sync(); };
  $('#kind').onchange = () => { sync(); viewNewClient(v); };
  $('#same').onchange = () => { sync(); $('#factBox').hidden = d.same; };
  v.querySelectorAll('input,textarea,select').forEach(el => { if (!el.onchange && !el.oninput) el.onchange = sync; });
  checkBin();
  $('#ncSend').onclick = async () => {
    sync();
    const err = !d.name ? 'Укажите наименование' : !binValid(d.bin) ? 'Проверьте БИН/ИИН' : !d.phone ? 'Укажите телефон'
      : !d.addr ? 'Укажите юридический адрес' : !d.folder ? 'Выберите папку' : '';
    if (err) { toast(err); return; }
    const dup = [...S.clients.values()].find(c => (c.bin || '').trim() === d.bin);
    if (dup) { toast(`Клиент с этим БИН/ИИН уже есть у вас: ${dup.name}`); return; }
    if (S.newClients.some(n => n.bin === d.bin && n.status === 'sent')) { toast('Этот клиент уже отправлен и ждёт 1С'); return; }
    const nn = ncNames(d.kind, d.name);
    if (!nn.short) { toast('Укажите наименование'); return; }
    const req = { id: uuid(), kind: nn.kind, name: nn.short, full: nn.full, bin: d.bin, phone: d.phone, addr: d.addr, addr_fact: d.same ? d.addr : d.addr_fact,
      email: d.email, contact: d.contact, folder_id: d.folder, comment: d.comment };
    if (!DEMO && !postOK()) { toast('Нужна автоотправка (почтальон). Загрузите свежий файл данных от бота.'); return; }
    if (!navigator.onLine && !DEMO) { toast('Нет интернета. Попробуйте, когда появится сеть.'); return; }
    try {
      if (DEMO) setTimeout(() => demoNewClient(req), 2500);
      else {
        const fd = new FormData();
        fd.append('chat_id', S.agent.post.chat);
        fd.append('text', '#nc ' + JSON.stringify(Object.assign({ l: S.agent.login, k: S.agent.key }, req)));
        await postCall('sendMessage', fd);
        setTimeout(pollStatuses, 30000); setTimeout(pollStatuses, 60000); setTimeout(pollStatuses, 100000);
      }
      S.newClients.unshift(Object.assign({ status: 'sent', sentAt: Date.now() }, req));
      await kvSet('newClients', S.newClients);
      ui.nc = null;
      toast('Отправлено в 1С. Результат придёт примерно через минуту.');
      location.hash = '#clients';
    } catch (e) { toast('Не удалось отправить: ' + e.message); }
  };
}
// Ответ 1С: {l, id, status: created|exists|error, msg, client:{...}}
async function applyNewClientResult(json) {
  let r; try { r = JSON.parse(json); } catch (e) { return false; }
  if (!r || String(r.l) !== String(S.agent && S.agent.login)) return false;
  const n = S.newClients.find(x => x.id === r.id);
  if (!n || n.status === r.status) return false;
  n.status = r.status; n.msg = r.msg || ''; n.doneAt = Date.now();
  if (r.status === 'created' && r.client && r.client.id) {
    const t = tx(['clients'], 'readwrite'); t.objectStore('clients').put(r.client); await done(t);
    S.clients.set(r.client.id, r.client);
  }
  await kvSet('newClients', S.newClients);
  toast(r.status === 'created' ? `Клиент «${n.name}» создан в 1С — можно делать заказ`
    : r.status === 'exists' ? `«${n.name}»: ${r.msg || 'такой клиент уже есть в 1С'}` : `Клиент «${n.name}» не создан: ${r.msg || 'ошибка'}`);
  return true;
}

// ---------- ДЕМО-РЕЖИМ ----------
// Запасной вход для руководителя (нужен на iPhone: у приложения с экрана «Домой» своя память, ссылка #demo из Safari туда не попадает):
// 7 нажатий подряд на строку «Версия …»
function secretDemoTap(el) {
  if (!el) return;
  let n = 0, t = 0;
  el.addEventListener('click', () => {
    const now = Date.now(); n = now - t < 1500 ? n + 1 : 1; t = now;
    if (n >= 7) { n = 0; enterDemo(); }
  });
}
function enterDemo() {
  if (!confirm('Включить демо-режим для презентации? Будут показаны вымышленные данные; ваши рабочие данные и заказы сохранятся и вернутся после выхода из демо.')) return;
  try { localStorage.setItem('mpp_demo', '1'); localStorage.setItem('mpp_boss', '1'); } catch (e) {}
  history.replaceState(null, '', '#clients'); location.reload(); return true;
}
function exitDemo() {
  try { localStorage.removeItem('mpp_demo'); } catch (e) {}
  location.hash = '#clients'; location.reload();
}
async function demoRestart() {
  if (!confirm('Начать презентацию заново? Демо-заказы и демо-клиенты будут сброшены.')) return;
  const t = tx(STORES, 'readwrite'); STORES.forEach(s => t.objectStore(s).clear()); await done(t);
  S.agent = null; S.newClients = [];
  await importData(JSON.stringify(demoData()), true);
  toast('Демо-данные загружены заново'); location.hash = '#clients'; render();
}
let demoSeq = 0;
async function demoSend(list) {
  for (const o of list) { o.status = 'sent'; o.error = null; o.sentAt = Date.now(); await putOrder(o); }
  toast(`Отправлено в офис: ${list.length}. В демо 1С ответит через 4 секунды.`); render();
  setTimeout(async () => {
    const nums = [];
    for (const o of list) {
      demoSeq = (await kvGet('demoSeq', 0)) + 1; await kvSet('demoSeq', demoSeq);
      if (!o.onec_number) o.onec_number = 'ДЕМО-' + String(demoSeq).padStart(4, '0');
      o.status = 'loaded'; nums.push(o.onec_number);
      if (o.ship) o.ship_n = 'ДЕМО-Р' + String(demoSeq).padStart(4, '0');
      await putOrder(o);
    }
    toast(`В 1С создан счёт № ${nums.join(', ')}`); render();
  }, 4000);
}
async function demoNewClient(req) {
  const n = S.newClients.find(x => x.id === req.id); if (!n) return;
  const BASE_BINS = { '060240012348': 'ТОО «Демо Строй» — папка «Петров Б.Н. / Павлодар»' };
  if (BASE_BINS[req.bin]) { await applyNewClientResult(JSON.stringify({ l: S.agent.login, id: req.id, status: 'exists', msg: 'уже есть в 1С: ' + BASE_BINS[req.bin] })); render(); return; }
  const client = { id: 'demo-c-' + req.id.slice(0, 8), name: req.name, bin: req.bin, address: req.addr, phone: req.phone,
    price_type_id: 'pt-melk', debt: 0, has_contract: true, folder_id: req.folder_id };
  await applyNewClientResult(JSON.stringify({ l: S.agent.login, id: req.id, status: 'created', msg: 'договор «Без договора» (Мелкооптовая цена)', client }));
  render();
}
// Пример счёта на оплату (в демо вместо PDF от бота)
function viewInvoice(v, id) {
  const o = S.orders.get(id); if (!o) { location.hash = '#orders'; return; }
  const c = S.clients.get(o.client_id) || {};
  setHeader('Счёт на оплату', '#cart/' + id); setTab('orders');
  const total = orderTotal(o), vat = Math.round(total * 16 / 116 * 100) / 100;
  v.innerHTML = `<div class="card inv"><div class="mut" style="font-size:12px">ДЕМО · образец печатной формы</div>
    <h2>Счёт на оплату № ${esc(o.onec_number || '—')} от ${new Date(o.created).toLocaleDateString('ru-RU')}</h2>
    <div class="kv"><span class="mut">Поставщик</span><span>ТОО «Демо Поставщик»</span></div>
    <div class="kv"><span class="mut">Покупатель</span><span>${esc(c.name || '')}${c.bin ? ', БИН ' + esc(c.bin) : ''}</span></div>
    <table class="invt"><tr><th>№</th><th>Товар</th><th>Кол.</th><th>Цена</th><th>Сумма</th></tr>
    ${o.items.map((i, k) => { const p = S.products.get(i.product_id) || {}; return `<tr><td>${k + 1}</td><td>${esc(p.name || '')}</td><td>${qfmt(i.qty)}</td><td>${money(i.price)}</td><td>${money(i.qty * i.price)}</td></tr>`; }).join('')}
    </table>
    <div class="kv"><span class="mut">Итого</span><b>${money(total)} ₸</b></div>
    <div class="kv"><span class="mut">в т.ч. НДС 16%</span><span>${money(vat)} ₸</span></div></div>
    <button class="btn sec" id="print">Печать / сохранить PDF</button>
    <div class="card mut" style="font-size:14px">В рабочем режиме этот счёт в PDF присылает бот в Telegram — его можно сразу переслать клиенту.</div>`;
  $('#print').onclick = () => window.print();
}
// Сводка руководителя на демо-данных
function viewBossDemo(v) {
  setHeader('Сводка руководителя', '#sync'); setTab('sync');
  const mine = [...S.orders.values()].filter(o => o.status === 'loaded');
  const mySum = mine.reduce((s, o) => s + orderTotal(o), 0);
  const rows = [['Демо МПП (вы)', mySum, mine.length, 0, 4820000 + mySum, 41 + mine.length],
    ['Иванов А.С.', 1245600, 6, 0, 18350400, 87], ['Петров Б.Н. (Павлодар)', 684300, 4, 1, 9120700, 52],
    ['Сидоров В.К. (Кокшетау)', 412900, 3, 0, 6011200, 38], ['Розница Центр', 238500, 9, 0, 3940300, 140]];
  const day = rows.reduce((s, r) => s + r[1], 0), cnt = rows.reduce((s, r) => s + r[2], 0), dev = rows.reduce((s, r) => s + r[3], 0), mon = rows.reduce((s, r) => s + r[4], 0);
  v.innerHTML = `<div class="card mut" style="font-size:13px">ДЕМО. В рабочем режиме бот присылает эту сводку руководителю в Telegram в будни в 18:00, Excel — по запросу.</div>
    <div class="card"><h2>📊 Отгрузки МПП за ${new Date().toLocaleDateString('ru-RU')}</h2>
    <div class="kv"><span class="mut">Итого за день</span><b>${money(day)} ₸ · ${cnt} реал.</b></div>
    <div class="kv"><span class="mut">По ценам договоров</span><span class="ok">✅ ${cnt - dev}</span></div>
    <div class="kv"><span class="mut">С отклонением</span><span class="${dev ? 'bad' : ''}">⚠️ ${dev}</span></div>
    <div class="kv"><span class="mut">С начала месяца</span><b>${money(mon)} ₸</b></div></div>
    <div class="list">${rows.map(r => `<div class="row"><div class="main"><div class="nm">${esc(r[0])}</div>
      <div class="sub">месяц: ${money(r[4])} ₸ (${r[5]})</div></div><div class="rt">${r[2] ? money(r[1]) + ' ₸' : '—'}<br>${r[2] ? (r[3] ? `<span class="bad">⚠️ ${r[3]}</span>` : '<span class="ok">✅</span>') : ''}</div></div>`).join('')}</div>
    <div class="card" style="font-size:14px"><b>⚠️ Отклонение от цены договора</b><br>Петров Б.Н. · № 20000013041 · ТОО «Северный Двор»<br>
    договор: Мелкооптовая цена; по факту: Крупнооптовая цена<br>строк с отклонением 2 из 5, разница −18 400 ₸</div>`;
}
// Вымышленные данные для презентации
function demoData() {
  const pt = [{ id: 'pt-melk', name: 'Мелкооптовая цена' }, { id: 'pt-krup', name: 'Крупнооптовая цена' }, { id: 'pt-dil', name: 'Дилерская цена' }];
  const k = { 'pt-melk': 1, 'pt-krup': 0.93, 'pt-dil': 0.88 };
  const groups = [['Генераторы', ['Электрогенератор бензиновый 2,5 кВт', 'Электрогенератор бензиновый 5,5 кВт', 'Электрогенератор инверторный 3,5 кВт', 'Электрогенератор дизельный 6 кВт', 'Электрогенератор с АВР 8 кВт'], 160000],
    ['Насосное оборудование', ['Насосная станция 800 Вт', 'Насосная станция с инвертором 1,5 кВт', 'Насос погружной дренажный 750 Вт', 'Насос скважинный 1,1 кВт', 'Насос циркуляционный 25/40'], 45000],
    ['Стабилизаторы', ['Стабилизатор напряжения 5 кВА', 'Стабилизатор напряжения 10 кВА', 'Стабилизатор однофазный 2 кВА', 'Стабилизатор трёхфазный 15 кВА'], 60000],
    ['Сварочное', ['Сварочный аппарат инверторный 190 А', 'Сварочный аппарат 220 А', 'Полуавтомат сварочный 250 А', 'Маска сварщика «хамелеон»'], 38000],
    ['Электроинструмент', ['Дрель ударная 850 Вт', 'Перфоратор 1200 Вт', 'Шуруповёрт аккумуляторный 18 В', 'Угловая шлифмашина 125 мм', 'Гайковёрт аккумуляторный', 'Лобзик электрический 650 Вт', 'Пила дисковая 1600 Вт'], 26000],
    ['Компрессоры', ['Компрессор масляный 50 л', 'Компрессор безмасляный 24 л', 'Компрессор ременной 100 л'], 85000],
    ['Садовая техника', ['Триммер бензиновый', 'Газонокосилка бензиновая', 'Мотоблок 7 л.с.', 'Культиватор бензиновый', 'Снегоуборщик 6,5 л.с.'], 70000]];
  const products = [], prices = [], stock = [];
  let n = 0;
  for (const [g, names, base] of groups) for (const nm of names) {
    n++; const id = 'p' + n, price = Math.round(base * (0.6 + ((n * 37) % 90) / 100) / 10) * 10;
    products.push({ id, name: nm, sku: `${60 + (n % 20)}/1/${n}`, unit: 'шт', grp: g });
    for (const t of pt) prices.push({ product_id: id, price_type_id: t.id, price: Math.round(price * k[t.id]) });
    if (n % 5 !== 0) stock.push({ product_id: id, warehouse_id: 'w1', qty: (n * 7) % 23 + 1 });
  }
  const folders = [{ id: 'f-root', name: 'Демо МПП', parent: '' }, { id: 'f-ast', name: 'Астана', parent: 'f-root' }, { id: 'f-kos', name: 'Косшы', parent: 'f-root' }, { id: 'f-stp', name: 'Степногорск', parent: 'f-root' }];
  const names = ['ТОО «Северный Двор»', 'ИП Ахметов Б.К.', 'ТОО «СтройМаркет Есиль»', 'ИП Ким Е.В.', 'ТОО «Агро Сервис Акмола»', 'ИП Жуматаев Н.С.', 'ТОО «ТехноДом»', 'ИП Смагулова А.М.',
    'ТОО «Мастер Инструмент»', 'ИП Петренко В.В.', 'ТОО «Сарыарка Снаб»', 'ИП Нурланов Д.Е.', 'ТОО «Энергия Плюс»', 'ИП Байжанова Г.Т.', 'ТОО «Дом и Сад»', 'ИП Ибраев К.А.'];
  const fl = ['f-ast', 'f-ast', 'f-kos', 'f-ast', 'f-stp', 'f-ast', 'f-kos', 'f-ast', 'f-ast', 'f-stp', 'f-ast', 'f-kos', 'f-ast', 'f-ast', 'f-stp', 'f-ast'];
  const clients = names.map((nm, i) => ({ id: 'c' + (i + 1), name: nm, bin: String(900000000000 + i * 1111111), address: ['г. Астана', 'пос. Косшы', 'г. Степногорск'][i % 3] + `, ул. Демо, ${i + 3}`,
    phone: `+7 701 555 ${String(10 + i).padStart(2, '0')} ${String(30 + i).padStart(2, '0')}`, price_type_id: i % 4 === 1 ? 'pt-krup' : 'pt-melk',
    debt: i % 3 === 0 ? (i + 1) * 12500 : 0, has_contract: i !== 7, folder_id: fl[i] }));
  return { format: 'mpp-data', version: 1, created: new Date().toISOString(),
    agent: { login: 'demo', name: 'Демо МПП', can_ship: true, warehouse_id: 'w1', price_type_id: 'pt-melk', price_type_ids: pt.map(t => t.id) },
    tables: { warehouses: [{ id: 'w1', name: 'Склад Астана (демо)' }], price_types: pt, clients, products, prices, stock, folders }, orders: [] };
}

// Рабочие данные МПП попали в демо-базу (демо включили, потом загрузили свой файл / зарегистрировались).
// В демо заказы в 1С не уходят. Переносим всё в рабочую базу, демо-заказы — черновиками, и выключаем демо.
async function leaveDemoWithRealData() {
  const all = {};
  for (const s of STORES) all[s] = await getAll(s);
  let moved = 0;
  const real = await new Promise((res, rej) => {
    const r = indexedDB.open('mpp', 2);
    r.onupgradeneeded = () => STORES.forEach(s => r.result.objectStoreNames.contains(s) || r.result.createObjectStore(s, { keyPath: s === 'kv' ? 'k' : 'id' }));
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const rget = (st, k) => new Promise(res => { const q = real.transaction([st]).objectStore(st).get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(); });
  const rAgent = await rget('kv', 'agent'), rCreated = await rget('kv', 'created');
  const dCreated = (all.kv.find(x => x.k === 'created') || {}).v || '';
  const takeAll = !rAgent || !rAgent.v || String(rAgent.v.login).toLowerCase() !== String(S.agent.login).toLowerCase() || !rCreated || String(rCreated.v) < String(dCreated);
  const t = real.transaction(STORES, 'readwrite');
  for (const s of STORES) {
    if (s === 'orders') continue;
    if (!takeAll) continue;
    t.objectStore(s).clear();
    for (const row of all[s]) t.objectStore(s).put(row);
  }
  for (const o of all.orders) {
    const fake = /^ДЕМО-/.test(o.onec_number || '') || (o.status === 'sent' && !o.onec_number);
    if (fake) {
      delete o.onec_number; o.status = 'draft'; o.error = null; o.from_demo = true;
      o.comment = (o.comment ? o.comment + ' ' : '') + '[не ушёл в 1С из демо]'; moved++;
    }
    if (fake || takeAll) t.objectStore('orders').put(o);
  }
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = t.onabort = () => rej(t.error); });
  real.close();
  try {
    localStorage.removeItem('mpp_demo');
    if (S.agent.role !== 'boss') localStorage.removeItem('mpp_boss');
    localStorage.setItem('mpp_demo_fix', String(moved));
  } catch (e) {}
  location.hash = moved ? '#orders' : '#clients'; location.reload();
}

// ---------- запуск ----------
(async function start() {
  if (location.hash === '#demo') {           // демо — только по ссылке руководителя; у МПП кнопки нет
    if (DEMO) history.replaceState(null, '', '#clients');
    else if (enterDemo()) return;
    else history.replaceState(null, '', '#clients');
  }
  await openDB();
  await loadCore();                         // 1) клиенты и заказы — экран сразу
  if (DEMO && S.agent && S.agent.login !== 'demo') { try { await leaveDemoWithRealData(); return; } catch (e) { console.error(e); } }
  try {
    const fx = localStorage.getItem('mpp_demo_fix');
    if (fx !== null) {
      localStorage.removeItem('mpp_demo_fix');
      setTimeout(() => alert('Приложение было в демо-режиме, поэтому заказы не уходили в 1С. Демо выключено, ваши данные сохранены.'
        + (+fx ? `\n\n${fx} заказ(ов), сделанных в демо, перенесены в «Заказы» черновиками с пометкой «не ушёл в 1С». Проверьте их и отправьте.` : '')), 800);
    }
  } catch (e) {}
  if (!DEMO) {
    let pf = null; try { pf = sessionStorage.getItem('mpp_pending_file'); sessionStorage.removeItem('mpp_pending_file'); } catch (e) {}
    if (pf) { try { await importData(pf); } catch (e) { toast(e.message); } }
  }
  if (DEMO) {
    document.body.classList.add('demo');
    if (!S.agent) { await importData(JSON.stringify(demoData()), true); }
  }
  $('#syncBtn').onclick = () => { location.hash = '#sync'; };
  window.addEventListener('hashchange', render);
  window.addEventListener('hashchange', () => { if (pendingData) setTimeout(applyPendingData, 300); });
  if (!S.agent) { if (location.hash !== '#welcome') location.hash = '#welcome'; }
  else if (location.hash === '#import' || location.hash === '#welcome' || !location.hash) history.replaceState(null, '', '#clients');
  render();
  loadCatalog().then(() => {                 // 2) товары/цены — в фоне; перерисовываем только экраны, где они нужны
    const r = location.hash.slice(1).split('/')[0];
    if (['order', 'products', 'cart', 'sync'].includes(r)) render();
  }).catch(e => toast('Ошибка чтения данных: ' + e.message));
  checkInbox();                             // 3) файл, присланный через «Поделиться», — в фоне
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    checkInbox();
    if (navigator.serviceWorker) navigator.serviceWorker.getRegistration().then(r => r && r.update()).catch(() => {});
  });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r => r.update()).catch(() => {});
    // новая версия приложения скачалась в фоне — тихо перезапускаемся (данные и заказы сохраняются)
    let reloaded = !navigator.serviceWorker.controller; // первая установка — перезапуск не нужен
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded) return; reloaded = true;
      if (location.hash.startsWith('#order/') || location.hash.startsWith('#cart/')) toast('Приложение обновлено — изменения применятся при следующем открытии');
      else location.reload();
    });
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  window.addEventListener('online', () => { flushQueue(); pollStatuses(); });
  setTimeout(flushQueue, 1500);
  setTimeout(pollStatuses, 2500);
  setTimeout(() => sendHeartbeat(false), 6000);
  setInterval(() => { if (document.visibilityState === 'visible') sendHeartbeat(false); }, 5 * 60000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') setTimeout(() => sendHeartbeat(false), 4000); });
  setInterval(() => { if (document.visibilityState === 'visible') pollStatuses(); }, 60000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pollStatuses(); });
})();
