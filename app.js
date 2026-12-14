'use strict';
// МПП Заказы — офлайн-приложение торгового представителя
const VERSION = '4.4.0';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (Math.round((n || 0) * 100) / 100).toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const qfmt = n => (Math.round((n || 0) * 1000) / 1000).toLocaleString('ru-RU');
const today = () => new Date().toISOString().slice(0, 10);
const uuid = () => crypto.randomUUID ? crypto.randomUUID()
  : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));

// ---------- IndexedDB ----------
const STORES = ['kv', 'warehouses', 'price_types', 'clients', 'products', 'prices', 'stock', 'orders'];
let idb;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('mpp', 1);
    r.onupgradeneeded = () => STORES.forEach(s => r.result.objectStoreNames.contains(s) || r.result.createObjectStore(s, { keyPath: s === 'kv' ? 'k' : 'id' }));
    r.onsuccess = () => res(idb = r.result);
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
  warehouses: new Map(), price_types: new Map(), orders: new Map(), groups: [], syncing: false, lastSync: 0 };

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
  const d = await getMany(['kv', 'warehouses', 'price_types', 'clients', 'orders']);
  const kv = new Map(d.kv.map(x => [x.k, x.v]));
  S.agent = kv.get('agent') || null; S.lastSync = kv.get('lastSync') || 0; S.created = kv.get('created') || '';
  for (const n of ['warehouses', 'price_types', 'clients', 'orders']) S[n] = new Map(d[n].map(x => [x.id, x]));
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
function rebuildStock(rows) {
  S.stock = new Map();
  for (const r of rows) S.stock.set(r.product_id, (S.stock.get(r.product_id) || 0) + r.qty);
}
// Тип цен клиента по договору (или по умолчанию)
const clientPT = client => (client && client.price_type_id) || (S.agent && S.agent.price_type_id) || '';
// Тип цен заказа: выбранный МПП или по договору клиента
const orderPT = (o, client) => o.price_type_id || clientPT(client);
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
const DATA_STORES = ['warehouses', 'price_types', 'clients', 'products', 'prices', 'stock'];

// Файл данных от 1С: {format:'mpp-data', agent, created, tables, orders}
async function importData(text) {
  let d;
  try { d = JSON.parse(text); } catch (e) { throw new Error('Это не файл данных МПП'); }
  if (!d || d.format !== 'mpp-data' || !d.tables || !d.agent) throw new Error('Это не файл данных МПП');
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
    if (o && (o.status !== x.status || o.onec_number !== x.onec_number)) {
      o.status = x.status; o.onec_number = x.onec_number; o.error = x.error || null; ost.put(o); changed++;
    }
  }
  const kv = t.objectStore('kv');
  kv.put({ k: 'agent', v: d.agent }); kv.put({ k: 'created', v: d.created }); kv.put({ k: 'lastSync', v: Date.now() });
  await done(t);
  S.agent = d.agent;
  await loadAll();
  toast(`Данные на ${fmtCreated(d.created)} загружены: ${S.clients.size} клиентов, ${S.products.size} товаров` + (changed ? `, статусов заказов: ${changed}` : ''));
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
      return { id: o.id, client_id: o.client_id, client_name: c ? c.name : '', price_type_id: orderPT(o, c), doc_date: o.doc_date, ship_date: o.ship_date,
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
    return false;
  } finally { autoBusy = false; }
}
// Статусы заказов из канала офиса: 1С публикует «#st {json}», почтальон их видит.
// Читаем без подтверждения (offset не передаём), чтобы статусы видели все телефоны; старые чистит 1С.
let stBusy = false;
async function pollStatuses() {
  if (stBusy || !postOK() || !navigator.onLine) return;
  if (![...S.orders.values()].some(o => o.status === 'sent')) return;
  stBusy = true;
  try {
    const u = `https://api.telegram.org/bot${S.agent.post.token}/getUpdates?timeout=0&limit=100&allowed_updates=${encodeURIComponent('["channel_post"]')}`;
    const j = await (await fetch(u, { cache: 'no-store' })).json();
    if (!j.ok) return;
    let changed = 0, loaded = [];
    for (const up of j.result) {
      const t = up.channel_post && up.channel_post.text;
      if (!t || !t.startsWith('#st ')) continue;
      let d; try { d = JSON.parse(t.slice(4)); } catch (e) { continue; }
      if (!d || String(d.l) !== String(S.agent.login) || !Array.isArray(d.o)) continue;
      for (const x of d.o) {
        const o = S.orders.get(x.id);
        if (!o || o.status === 'loaded' && x.status !== 'loaded') continue;
        if (o.status !== x.status || (o.onec_number || '') !== (x.n || '')) {
          o.status = x.status; o.onec_number = x.n || ''; o.error = x.e || null;
          await putOrder(o); changed++;
          if (x.status === 'loaded') loaded.push(x.n);
        }
      }
    }
    if (changed) {
      toast(loaded.length ? `В 1С создан счёт № ${loaded.join(', ')}` : 'Статусы заказов обновлены');
      const r = location.hash.slice(1).split('/')[0];
      if (['orders', 'cart', 'client', 'sync'].includes(r)) render();
    }
  } catch (e) { /* нет сети — попробуем позже */ } finally { stBusy = false; }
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

async function resetAll() {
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
    if (age > 12) parts.push(`Данные от ${fmtCreated(S.created)} — напишите боту «обновить»`);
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
const badge = o => `<span class="badge ${o.status}">${STATUS[o.status] || o.status}${o.onec_number ? ' № ' + esc(o.onec_number) : ''}</span>`;
const orderTotal = o => o.items.reduce((s, i) => s + i.qty * i.price, 0);

function render() {
  updateNet();
  const v = $('#view'); const [route, arg] = location.hash.slice(1).split('/');
  if (!S.agent) return viewWelcome(v);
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
    default: return viewClients(v);
  }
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
    <button class="btn" id="pick">Выбрать файл данных</button></div>`;
  $('#pick').onclick = pickFile;
}

function viewClients(v) {
  setHeader(S.agent ? S.agent.name || 'Клиенты' : 'Клиенты'); setTab('clients');
  v.innerHTML = `<input class="search" id="q" placeholder="Поиск клиента, БИН, адрес" value="${esc(ui.clientQ)}"><div id="res"></div>`;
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
  const href = o.status === 'draft' || o.status === 'queued' || o.status === 'error' ? `#order/${o.id}` : `#cart/${o.id}`;
  return `<a class="row" href="${href}"><div class="main"><div class="nm">${esc(c ? c.name : 'Клиент удалён')}</div>
    <div class="sub">${new Date(o.created).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })} · ${o.items.length} поз. ${o.error ? '<span class="bad">· ' + esc(o.error) + '</span>' : ''}</div></div>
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

function productList(filterQ, grp, onlyStock) {
  const q = filterQ.toLowerCase().split(/\s+/).filter(Boolean);
  let list = [...S.products.values()];
  if (grp) list = list.filter(p => p.grp === grp);
  if (onlyStock) list = list.filter(p => (S.stock.get(p.id) || 0) > 0);
  if (q.length) list = list.filter(p => { const s = (p.name + ' ' + (p.sku || '')).toLowerCase(); return q.every(w => s.includes(w)); });
  return list.sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
}
function chips(sel) {
  return `<div class="chips"><button class="chip ${!sel ? 'on' : ''}" data-g="">Все</button>${S.groups.map(g =>
    `<button class="chip ${g === sel ? 'on' : ''}" data-g="${esc(g)}">${esc(g)}</button>`).join('')}</div>`;
}

function viewProducts(v) {
  setHeader('Остатки' + (S.agent && S.warehouses.get(S.agent.warehouse_id) ? ': ' + S.warehouses.get(S.agent.warehouse_id).name : ''));
  setTab('products');
  v.innerHTML = `<input class="search" id="q" placeholder="Название или артикул" value="${esc(ui.prodQ)}">
    <label class="mut" style="display:block;margin:0 0 8px"><input type="checkbox" id="os" ${ui.onlyStock ? 'checked' : ''}> только в наличии</label>
    <div id="ch"></div><div id="res"></div>`;
  const draw = () => {
    $('#ch').innerHTML = chips(ui.prodGrp);
    $('#ch').querySelectorAll('.chip').forEach(b => b.onclick = () => { ui.prodGrp = b.dataset.g; draw(); });
    const list = productList(ui.prodQ, ui.prodGrp, ui.onlyStock);
    $('#res').innerHTML = !list.length ? '<div class="empty">Нет товаров</div>' :
      `<div class="list">${list.slice(0, 200).map(p => { const s = S.stock.get(p.id) || 0; return `<div class="row">
        <div class="main"><div class="nm">${esc(p.name)}</div><div class="sub">${esc(p.sku || '')} · ${money(priceFor(p.id))} ₸</div></div>
        <div class="rt ${s > 0 ? 'ok' : 'mut'}">${qfmt(s)} ${esc(p.unit || '')}</div></div>`; }).join('')}</div>
        ${list.length > 200 ? `<div class="more">Показано 200 из ${list.length}. Уточните поиск.</div>` : ''}`;
  };
  $('#q').oninput = e => { ui.prodQ = e.target.value; draw(); };
  $('#os').onchange = e => { ui.onlyStock = e.target.checked; draw(); };
  draw();
}

function viewOrder(v, id) {
  const o = S.orders.get(id);
  if (!o) { location.hash = '#orders'; return; }
  if (!['draft', 'queued', 'error'].includes(o.status)) { location.hash = '#cart/' + id; return; }
  const c = S.clients.get(o.client_id);
  setHeader('Заказ: ' + (c ? c.name : ''), '#client/' + encodeURIComponent(o.client_id)); setTab('clients');
  for (const i of o.items) i.price = Math.round(i.price || 0);   // старые черновики с тиынами
  const pts = allowedPT(), curPT = orderPT(o, c), defPT = clientPT(c);
  v.innerHTML = `${pts.length > 1 ? `<label class="f" style="margin-top:0">Тип цен</label>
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
    if (ui.orderOnlyStock) list = list.filter(p => (S.stock.get(p.id) || 0) > 0 || o.items.some(x => x.product_id === p.id));
    $('#res').innerHTML = !list.length ? '<div class="empty">Нет товаров</div>' :
      `<div class="list">${list.slice(0, 150).map(p => {
        const s = S.stock.get(p.id) || 0, it = o.items.find(x => x.product_id === p.id);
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
  $('#os').onchange = e => { ui.orderOnlyStock = e.target.checked; try { localStorage.setItem('orderOnlyStock', e.target.checked ? '1' : '0'); } catch (x) {} draw(); };
  draw(); sum();
}

function viewCart(v, id) {
  const o = S.orders.get(id);
  if (!o) { location.hash = '#orders'; return; }
  const c = S.clients.get(o.client_id);
  const edit = ['draft', 'queued', 'error'].includes(o.status);
  setHeader(edit ? 'Корзина' : 'Заказ', true); setTab('orders');
  const rows = o.items.map(i => { const p = S.products.get(i.product_id); return `<div class="row"><div class="main">
      <div class="nm">${esc(p ? p.name : 'Товар удалён')}</div><div class="sub">${qfmt(i.qty)} × ${money(i.price)}</div></div>
      <div class="rt">${money(i.qty * i.price)}</div></div>`; }).join('');
  v.innerHTML = `<div class="card"><h2>${esc(c ? c.name : '')}</h2>
    <div class="kv"><span class="mut">Статус</span>${badge(o)}</div>
    ${o.error ? `<div class="bad" style="font-size:14px">${esc(o.error)}</div>` : ''}
    <div class="kv"><span class="mut">Тип цен</span><span>${esc((S.price_types.get(orderPT(o, c)) || {}).name || '—')}${o.price_type_id ? ' <span class="warn">(выбран)</span>' : ''}</span></div>
    <div class="kv"><span class="mut">Сумма</span><b>${money(orderTotal(o))} ₸</b></div></div>
    ${edit ? `<label class="f">Дата отгрузки</label><input class="f" type="date" id="sd" value="${esc(o.ship_date)}" min="${today()}">
    <label class="f">Комментарий</label><textarea class="f" id="cm" rows="2">${esc(o.comment)}</textarea>` :
    (o.comment ? `<div class="card">${esc(o.comment)}</div>` : '')}
    <div class="list" style="margin-top:10px">${rows || '<div class="empty">Корзина пуста</div>'}</div>
    ${edit ? `<a class="btn sec" href="#order/${o.id}">Изменить товары</a>
      <button class="btn" id="send" ${o.items.length ? '' : 'disabled'}>Сохранить и отправить в офис</button>
      <button class="btn sec" id="later" ${o.items.length ? '' : 'disabled'}>Сохранить, отправить позже</button>
      <button class="btn danger" id="del">Удалить заказ</button>` :
      ((o.status === 'loaded' || o.status === 'sent') ? `<button class="btn" id="inv">Получить счёт на оплату</button>` : '')
      + (o.status === 'sent' ? `<div class="card mut" style="font-size:14px">Если от бота нет ответа с номером счёта, нажмите «Отправить ещё раз». Дубля в 1С не будет.</div>
      <button class="btn sec" id="resend">Отправить ещё раз</button>` : '')
      + `<button class="btn sec" id="copy">Повторить заказ</button>`}`;
  if (!edit && (o.status === 'loaded' || o.status === 'sent')) $('#inv').onclick = () => requestInvoice(o);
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
      const n = { id: uuid(), client_id: o.client_id, price_type_id: o.price_type_id || '', doc_date: today(), ship_date: '', comment: '', status: 'draft', created: Date.now(),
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
    <div class="kv"><span class="mut">Склад</span><span>${esc(wh ? wh.name : 'все склады')}</span></div>
    <div class="kv"><span class="mut">Клиентов</span><span>${S.clients.size}</span></div>
    <div class="kv"><span class="mut">Товаров</span><span>${S.products.size}</span></div>
    <div class="kv"><span class="mut">Отправка заказов</span><span class="${postOK() ? 'ok' : ''}">${postOK() ? 'автоматически' : 'через «Поделиться»'}</span></div>
    <div class="kv"><span class="mut">Не отправлено заказов</span><span>${cnt('queued')}</span></div>
    <div class="kv"><span class="mut">Ждут 1С</span><span>${cnt('sent')}</span></div>
    <div class="kv"><span class="mut">С ошибкой</span><span class="${cnt('error') ? 'bad' : ''}">${cnt('error')}</span></div></div>
    <button class="btn" id="send" ${cnt('queued') ? '' : 'disabled'}>Отправить заказы в офис (${cnt('queued')})</button>
    <button class="btn sec" id="pick">Загрузить файл данных</button>
    <div class="card mut" style="font-size:14px">Свежие остатки: напишите боту в Telegram «<b>обновить</b>», откройте присланный файл → «Поделиться» → «МПП Заказы».</div>
    <button class="btn danger" id="reset">Удалить данные с телефона</button>
    <button class="btn sec" id="upd">Проверить обновление приложения</button>
    <div class="more">Версия ${VERSION}</div>`;
  $('#upd').onclick = checkUpdate;
  $('#send').onclick = sendOrders;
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

// ---------- запуск ----------
(async function start() {
  await openDB();
  await loadCore();                         // 1) клиенты и заказы — экран сразу
  $('#syncBtn').onclick = () => { location.hash = '#sync'; };
  window.addEventListener('hashchange', render);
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
  setInterval(() => { if (document.visibilityState === 'visible') pollStatuses(); }, 60000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pollStatuses(); });
})();
