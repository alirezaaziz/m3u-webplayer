/* M3U WebPlayer — application logic (ES module, no build step). */

const VERSION = '2.0.0';
const HLS_WORKER = '/vendor/hls-1.7.4.worker.js';
const MPEGTS_SRC = '/vendor/mpegts-1.8.2.min.js';
const DEMO_URL = 'https://iptv-org.github.io/iptv/categories/news.m3u';
const PAGE_SIZE = 150;
const CHIP_GROUP_LIMIT = 14;

const $ = (id) => document.getElementById(id);
const vid = $('vid');
const vwrap = $('vwrap');
const list = $('chlist');

/* ═══ Storage ════════════════════════════════════════════════ */

const K = {
  sett: 'm3u_sett_v2', favs: 'm3u_favs_v1', hist: 'm3u_hist_v1', hidden: 'm3u_hidden_v1',
  lastCh: 'm3u_lastch_v2', xtream: 'm3u_xtream_v1', legacyCache: 'm3u_cache_v2', legacyLastCh: 'm3u_lastch',
};

const ls = {
  get(k) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* quota / private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

/** Tiny IndexedDB key/value store — playlists can be far larger than localStorage's ~5 MB. */
const idb = (() => {
  let dbp = null;
  const open = () => (dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('m3u-webplayer', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  };
  return {
    get: (k) => run('readonly', (s) => s.get(k)).catch(() => null),
    set: (k, v) => run('readwrite', (s) => s.put(v, k)).catch(() => toast('Could not save playlist to this browser.')),
    del: (k) => run('readwrite', (s) => s.delete(k)).catch(() => {}),
  };
})();

/* ═══ State ══════════════════════════════════════════════════ */

const ACCENTS = [
  { n: 'Violet', v: '#7c6fff' }, { n: 'Blue', v: '#4f9fff' }, { n: 'Teal', v: '#14c8a8' },
  { n: 'Pink', v: '#ff5f9e' }, { n: 'Orange', v: '#ff8c42' }, { n: 'Green', v: '#3ccf7a' },
];
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

let settings = {
  autoPlay: true, rememberVol: true, autoRetry: true, retryDelay: 10, showInfo: false,
  accent: 0, vol: 1, filters: { brightness: 100, contrast: 100, saturation: 100 },
};
let favorites = new Set();
let recent = [];            // stream URLs, most recent first
let hidden = new Set();

const st = {
  all: [], byId: new Map(), filtered: [], rendered: 0,
  current: null, cat: 'all', q: '', sort: 'custom', grid: false,
  srcName: '', srcUrl: null, savedAt: 0,
};
const cfg = { proxy: false, streamProxy: false };

let hls = null, mpp = null, engine = null, playSeq = 0;
let retryTimer = null, retryCount = 0, uiTimer = null;
let sleepInt = null, sleepEnd = 0;
let ctxCh = null, dragId = null, loadAbort = null;
let bufStart = 0, bufMs = 0, playMs = 0, healthInt = null;

/* ═══ Helpers ════════════════════════════════════════════════ */

const isMobile = () => matchMedia('(max-width: 767px)').matches;
const isTouch = () => matchMedia('(hover: none)').matches;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (id) => `<svg aria-hidden="true"><use href="#i-${id}"/></svg>`;
const setIcon = (el, id) => el.querySelector('use').setAttribute('href', `#i-${id}`);
const pad = (n) => String(n).padStart(2, '0');
const fmtTime = (s) => { const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60); return h ? `${h}:${pad(m)}:${pad(x)}` : `${m}:${pad(x)}`; };
const fmtBytes = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const timeAgo = (ts) => { const s = (Date.now() - ts) / 1000; if (s < 60) return 'just now'; if (s < 3600) return `${Math.floor(s / 60)} min ago`; if (s < 86400) return `${Math.floor(s / 3600)} h ago`; return `${Math.floor(s / 86400)} d ago`; };
const num = (n) => n.toLocaleString('en-US');
const isFav = (ch) => favorites.has(ch.url);
const isLive = (ch) => !(ch.duration > 0);
const isMixedContent = (url) => location.protocol === 'https:' && /^http:\/\//i.test(url);
const hasCredentials = (url) => /[?&](password|pass|token)=|\/\/[^/]*@/i.test(url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function initialsHTML(name) {
  const clean = String(name || '?').replace(/[[(].*?[\])]/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  const first = (w) => Array.from(w || '')[0] || '';
  let ini = parts.length > 1 ? first(parts[0]) + first(parts[1]) : Array.from(parts[0] || '?').slice(0, 2).join('');
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return `<span class="ini" style="background:hsl(${h % 360} 42% 34%)">${esc(ini.toUpperCase())}</span>`;
}
function setLogo(box, ch) {
  if (!ch.logo) { box.innerHTML = initialsHTML(ch.name); return; }
  box.innerHTML = `<img alt="" decoding="async" referrerpolicy="no-referrer" src="${esc(ch.logo)}"/>`;
  box.firstChild.addEventListener('error', () => { box.innerHTML = initialsHTML(ch.name); }, { once: true });
}

function loadScript(src) {
  loadScript.cache ??= new Map();
  if (!loadScript.cache.has(src)) {
    loadScript.cache.set(src, new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = () => { loadScript.cache.delete(src); reject(new Error('Failed to load ' + src)); };
      document.head.appendChild(s);
    }));
  }
  return loadScript.cache.get(src);
}

/* ═══ Toast / loading / errors ═══════════════════════════════ */

let toastTimer;
function toast(msg, { ms = 3200, action } = {}) {
  const t = $('toast'), act = $('toast-act');
  $('toast-msg').textContent = msg;
  act.hidden = !action;
  if (action) { act.textContent = action.label; act.onclick = () => { action.fn(); t.classList.remove('show'); }; }
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
function showLoad(msg) { $('loading').classList.add('on'); $('load-txt').textContent = msg; $('load-prog').textContent = ''; }
function setProg(t) { $('load-prog').textContent = t; }
function hideLoad() { $('loading').classList.remove('on'); }
function showWErr(msg) { const e = $('w-err'); e.textContent = msg; e.classList.add('show'); }
function hideWErr() { $('w-err').classList.remove('show'); }

/* ═══ Settings / persistence ═════════════════════════════════ */

function loadPrefs() {
  const s = ls.get(K.sett);
  if (s) settings = { ...settings, ...s, filters: { ...settings.filters, ...(s.filters || {}) } };
  favorites = new Set(ls.get(K.favs) || []);
  recent = ls.get(K.hist) || [];
  hidden = new Set(ls.get(K.hidden) || []);
}
const saveSett = () => ls.set(K.sett, settings);
const saveFavs = () => ls.set(K.favs, [...favorites]);
const saveHist = () => ls.set(K.hist, recent.slice(0, 50));
const saveHidden = () => ls.set(K.hidden, [...hidden]);

let saveTimer;
function savePlaylist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    st.savedAt ||= Date.now();
    const channels = st.all.map(({ id, name, logo, group, url, duration, tvgId }) => ({ id, name, logo, group, url, duration, tvgId }));
    idb.set('playlist', { channels, name: st.srcName, url: st.srcUrl, at: st.savedAt });
  }, 250);
}
async function loadSavedPlaylist() {
  let saved = await idb.get('playlist');
  if (!saved) {
    // one-time migration from the old localStorage cache
    const legacy = ls.get(K.legacyCache);
    if (legacy?.channels?.length) { saved = legacy; await idb.set('playlist', legacy); }
    ls.del(K.legacyCache); ls.del(K.legacyLastCh);
  }
  return saved?.channels?.length ? saved : null;
}

/* ═══ M3U parsing ════════════════════════════════════════════ */

function parseM3U(text) {
  const out = [];
  let cur = null, extGroup = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) { cur = parseExtInf(line); extGroup = null; continue; }
    if (line.startsWith('#EXTGRP:')) { extGroup = line.slice(8).trim(); continue; }
    if (line.startsWith('#')) continue;
    const ch = cur || {
      name: (() => { try { return decodeURIComponent(line.split('/').pop().split('?')[0]); } catch { return ''; } })() || `Channel ${out.length + 1}`,
      logo: '', group: 'Uncategorized', duration: -1,
    };
    if (extGroup && ch.group === 'Uncategorized') ch.group = extGroup;
    ch.url = line;
    ch.id = out.length;
    out.push(ch);
    cur = null; extGroup = null;
  }
  return out;
}
function parseExtInf(line) {
  const ch = { name: '', logo: '', group: 'Uncategorized', duration: -1 };
  const dm = line.match(/^#EXTINF:\s*(-?\d+(?:\.\d+)?)/);
  if (dm) ch.duration = parseFloat(dm[1]);
  const re = /([\w-]+)="([^"]*)"/g;
  let m, tvgName = '';
  while ((m = re.exec(line))) {
    const [, k, v] = m;
    if (k === 'tvg-logo' || k === 'logo') ch.logo = v.trim();
    else if (k === 'tvg-name') tvgName = v.trim();
    else if (k === 'tvg-id') ch.tvgId = v.trim();
    else if (k === 'group-title' && v.trim()) ch.group = v.trim();
  }
  // Display name = text after the first comma that isn't inside an attribute value.
  const rest = line.replace(re, '');
  const ci = rest.indexOf(',');
  ch.name = (ci >= 0 ? rest.slice(ci + 1) : '').trim() || tvgName || 'Channel';
  return ch;
}
const looksLikeM3U = (t) => { const h = t.trimStart().slice(0, 4096); return h.startsWith('#EXTM3U') || h.includes('#EXTINF') || /^https?:\/\//i.test(h); };

/* ═══ Loading playlists ══════════════════════════════════════ */

async function readWithProgress(res, signal) {
  const total = Number(res.headers.get('Content-Length')) || 0;
  if (!res.body?.getReader) return res.text();
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let got = 0, text = '';
  for (;;) {
    if (signal.aborted) { reader.cancel(); throw new DOMException('Aborted', 'AbortError'); }
    const { done, value } = await reader.read();
    if (done) break;
    got += value.byteLength;
    text += dec.decode(value, { stream: true });
    setProg(`Downloading… ${fmtBytes(got)}${total ? ` of ${fmtBytes(total)}` : ''}`);
  }
  return text + dec.decode();
}

async function fetchPlaylist(url, signal) {
  const attempts = [];
  if (!isMixedContent(url)) attempts.push({ label: 'Connecting…', href: url, direct: true });
  if (cfg.proxy) attempts.push({ label: 'Connecting through proxy…', href: `/api/proxy?kind=playlist&url=${encodeURIComponent(url)}` });

  let lastErr = isMixedContent(url)
    ? 'This playlist uses http://, which browsers block on secure (https) sites, and no proxy is available here.'
    : 'Could not reach the playlist.';

  for (const a of attempts) {
    setProg(a.label);
    const ctl = new AbortController();
    const kill = () => ctl.abort();
    signal.addEventListener('abort', kill, { once: true });
    const timer = setTimeout(kill, 45_000);
    try {
      const res = await fetch(a.href, { signal: ctl.signal, credentials: 'omit', cache: 'no-store' });
      if (!res.ok) {
        let detail = `Server answered ${res.status}.`;
        try { const j = await res.clone().json(); if (j?.error) detail = j.error + '.'; } catch { /* not json */ }
        lastErr = res.status === 401 || res.status === 403 ? 'Access denied — check the URL or your credentials.' : detail;
        continue;
      }
      const text = await readWithProgress(res, ctl.signal);
      if (looksLikeM3U(text)) return text;
      lastErr = 'The URL did not return an M3U playlist.';
    } catch (e) {
      if (signal.aborted) throw e;
      lastErr = e?.name === 'AbortError' ? 'The server took too long to respond.'
        : a.direct ? 'The server blocked the request (CORS) or is unreachable.' : 'Could not reach the playlist.';
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
    }
  }
  throw new Error(lastErr);
}

async function loadFromUrl(url, { name, filter, silent } = {}) {
  hideWErr();
  loadAbort?.abort();
  const ctl = (loadAbort = new AbortController());
  showLoad(silent ? 'Refreshing playlist…' : 'Fetching playlist…');
  try {
    const text = await fetchPlaylist(url, ctl.signal);
    let fallbackName = url;
    try { const u = new URL(url); fallbackName = u.pathname.endsWith('get.php') ? `${u.hostname} (Xtream)` : decodeURIComponent(u.pathname.split('/').pop()) || u.hostname; } catch { /* keep */ }
    await loadFromText(text, name || fallbackName, url, filter);
  } catch (e) {
    hideLoad();
    if (e?.name === 'AbortError') return;
    if ($('app').classList.contains('visible')) toast(e.message, { ms: 6000 });
    else showWErr(e.message);
  } finally {
    if (loadAbort === ctl) loadAbort = null;
  }
}

async function loadFromText(text, name, url = null, filter) {
  showLoad('Reading playlist…');
  await sleep(20);
  let chs = parseM3U(text);
  if (filter) chs = chs.filter(filter).map((c, i) => ({ ...c, id: i }));
  hideLoad();
  if (!chs.length) { showWErr('No channels found in this playlist.'); return; }
  st.savedAt = Date.now();
  initApp(chs, name, url, false);
  savePlaylist();
  navigator.storage?.persist?.().catch(() => {});
}

function loadFile(file) {
  if (!file) return;
  const r = new FileReader();
  r.onload = () => loadFromText(String(r.result), file.name.replace(/\.m3u8?$/i, ''), null);
  r.onerror = () => showWErr('Could not read that file.');
  r.readAsText(file, 'utf-8');
}

/* ═══ App init / navigation ══════════════════════════════════ */

function initApp(chs, name, url, fromCache) {
  stopPlayback();
  st.all = chs;
  st.byId = new Map(chs.map((c) => [c.id, c]));
  for (const c of chs) {
    c.groups = c.group.split(';').map((g) => g.trim()).filter(Boolean);
    if (!c.groups.length) c.groups = ['Uncategorized'];
    c.s = `${c.name} ${c.group}`.toLowerCase();
  }
  st.srcName = name; st.srcUrl = url; st.current = null;
  st.cat = 'all'; st.q = ''; $('sinput').value = '';

  $('welcome').hidden = true;
  $('app').classList.add('visible');
  $('stat-n').textContent = num(chs.length);
  $('btn-share').hidden = !url || hasCredentials(url);
  $('sp-btn-reload').disabled = !url;
  $('player').classList.remove('on');
  $('empty').hidden = false;
  document.title = `${name} · M3U WebPlayer`;
  updateSpPlaylist();
  buildCats();
  renderChannels();
}

function goWelcome() {
  stopPlayback();
  closeSP(); closeSidebar();
  $('app').classList.remove('visible');
  $('welcome').hidden = false;
  $('btn-back').hidden = !st.all.length;
  document.title = 'M3U WebPlayer — Free online IPTV & M3U playlist player';
}
function backToApp() {
  $('welcome').hidden = true;
  $('app').classList.add('visible');
  document.title = `${st.srcName} · M3U WebPlayer`;
}

function updateSpPlaylist() {
  $('sp-plname').textContent = st.srcName || 'Unnamed playlist';
  $('sp-plmeta').textContent = `${num(st.all.length)} channels${st.savedAt ? ` · loaded ${timeAgo(st.savedAt)}` : ''}`;
}

/* ═══ Sidebar: categories & list ═════════════════════════════ */

function buildCats() {
  const counts = new Map();
  for (const c of st.all) if (!hidden.has(c.url)) for (const g of c.groups) counts.set(g, (counts.get(g) || 0) + 1);
  const groups = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  const visible = st.all.length - st.all.filter((c) => hidden.has(c.url)).length;
  const histN = recent.filter((u) => st.all.some((c) => c.url === u)).length;
  const favN = st.all.filter(isFav).length;
  if (st.cat !== 'all' && st.cat !== 'favs' && st.cat !== 'history' && !counts.has(st.cat)) st.cat = 'all';
  if ((st.cat === 'favs' && !favN) || (st.cat === 'history' && !histN)) st.cat = 'all';

  const chip = (label, cat, n, ico = '') =>
    `<button class="catbtn${st.cat === cat ? ' on' : ''}" role="tab" aria-selected="${st.cat === cat}" data-cat="${esc(cat)}">${ico ? icon(ico) : ''}${esc(label)}<span class="catcount">${num(n)}</span></button>`;

  let html = chip('All', 'all', visible);
  if (favN) html += chip('Favorites', 'favs', favN, 'star-fill');
  if (histN) html += chip('Recent', 'history', histN, 'clock');
  if (groups.length <= CHIP_GROUP_LIMIT) {
    html += groups.map((g) => chip(g, g, counts.get(g))).join('');
  } else {
    const inGroup = counts.has(st.cat);
    html += `<select class="sp-select" id="groupsel" aria-label="Group"><option value="">${groups.length} groups…</option>${
      groups.map((g) => `<option value="${esc(g)}"${st.cat === g ? ' selected' : ''}>${esc(g)} (${counts.get(g)})</option>`).join('')}</select>`;
    if (inGroup) html = html.replace('class="sp-select"', 'class="sp-select on"');
  }
  $('cats').innerHTML = html;
}

$('cats').addEventListener('click', (e) => {
  const b = e.target.closest('.catbtn');
  if (!b) return;
  st.cat = b.dataset.cat;
  $('cats').querySelectorAll('.catbtn').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-selected', x === b); });
  const sel = $('groupsel'); if (sel) sel.value = '';
  renderChannels();
});
$('cats').addEventListener('change', (e) => {
  if (e.target.id !== 'groupsel') return;
  st.cat = e.target.value || 'all';
  $('cats').querySelectorAll('.catbtn').forEach((x) => { const on = x.dataset.cat === st.cat; x.classList.toggle('on', on); x.setAttribute('aria-selected', on); });
  renderChannels();
});

function computeFiltered() {
  const q = st.q.toLowerCase();
  let arr;
  if (st.cat === 'history') arr = recent.map((u) => st.all.find((c) => c.url === u)).filter(Boolean);
  else if (st.cat === 'favs') arr = st.all.filter(isFav);
  else if (st.cat === 'all') arr = st.all.slice();
  else arr = st.all.filter((c) => c.groups.includes(st.cat));
  arr = arr.filter((c) => !hidden.has(c.url) && (!q || c.s.includes(q)));
  const cmp = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  if (st.sort === 'az') arr.sort(cmp);
  else if (st.sort === 'za') arr.sort((a, b) => cmp(b, a));
  else if (st.sort === 'group') arr.sort((a, b) => a.group.localeCompare(b.group) || cmp(a, b));
  else if (st.sort === 'fav') arr.sort((a, b) => isFav(b) - isFav(a));
  return arr;
}

const canDrag = () => !isTouch() && st.sort === 'custom' && st.cat === 'all' && !st.q;
const GRIP = '<span class="chi-drag" aria-hidden="true"><svg viewBox="0 0 24 24"><g fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="15" cy="18" r="1.6"/></g></svg></span>';

function rowHTML(ch, drag) {
  const fav = isFav(ch);
  const logo = ch.logo
    ? `<img alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" src="${esc(ch.logo)}"/>`
    : initialsHTML(ch.name);
  return `<div class="chi${st.current?.id === ch.id ? ' on' : ''}" role="listitem" tabindex="0" data-id="${ch.id}"${drag ? ' draggable="true"' : ''}>`
    + (drag ? GRIP : '')
    + `<span class="logo-box">${logo}</span>`
    + `<span class="chi-info"><span class="chi-name">${esc(ch.name)}</span><span class="chi-grp">${esc(ch.groups.join(' · '))}</span></span>`
    + `<span class="chi-right">${isLive(ch) ? '<span class="chi-live">LIVE</span>' : ''}<button class="chi-fav${fav ? ' on' : ''}" aria-pressed="${fav}" aria-label="Favorite ${esc(ch.name)}">${icon(fav ? 'star-fill' : 'star')}</button></span>`
    + '</div>';
}

const sentinel = Object.assign(document.createElement('div'), { className: 'sentinel' });
const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) appendPage(); }, { root: list, rootMargin: '800px 0px' });
io.observe(sentinel);

function appendPage() {
  if (st.rendered >= st.filtered.length) return;
  const end = Math.min(st.filtered.length, st.rendered + PAGE_SIZE);
  const drag = canDrag();
  let html = '';
  for (let i = st.rendered; i < end; i++) html += rowHTML(st.filtered[i], drag);
  sentinel.insertAdjacentHTML('beforebegin', html);
  st.rendered = end;
}

function renderChannels({ keepScroll = false } = {}) {
  const top = list.scrollTop;
  st.filtered = computeFiltered();
  st.rendered = 0;
  const n = st.filtered.length;
  $('sbcount').textContent = `${num(n)} ${n === 1 ? 'channel' : 'channels'}`;
  list.textContent = '';
  if (!n) {
    list.innerHTML = `<div class="noresult">${icon('search')}<span>${st.q ? `No channels match “${esc(st.q)}”` : 'No channels here'}</span></div>`;
    return;
  }
  list.appendChild(sentinel);
  appendPage();
  if (keepScroll) { while (st.rendered < n && list.scrollHeight < top + list.clientHeight) appendPage(); list.scrollTop = top; }
  else list.scrollTop = 0;
}

function ensureRendered(id) {
  const idx = st.filtered.findIndex((c) => c.id === id);
  while (idx >= 0 && st.rendered <= idx) appendPage();
  return list.querySelector(`.chi[data-id="${id}"]`);
}
function markCurrent() {
  list.querySelectorAll('.chi.on').forEach((el) => el.classList.remove('on'));
  if (!st.current) return;
  const el = ensureRendered(st.current.id);
  if (el) { el.classList.add('on'); el.scrollIntoView({ block: 'nearest' }); }
}

function refreshFavUI(ch) {
  const fav = isFav(ch);
  const btn = list.querySelector(`.chi[data-id="${ch.id}"] .chi-fav`);
  if (btn) { btn.classList.toggle('on', fav); btn.setAttribute('aria-pressed', fav); btn.innerHTML = icon(fav ? 'star-fill' : 'star'); }
  if (st.current?.id === ch.id) { $('ib-fav').setAttribute('aria-pressed', fav); setIcon($('ib-fav'), fav ? 'star-fill' : 'star'); }
}
function toggleFav(ch) {
  if (isFav(ch)) favorites.delete(ch.url); else favorites.add(ch.url);
  saveFavs();
  buildCats();
  if (st.cat === 'favs' || st.sort === 'fav') renderChannels({ keepScroll: true });
  refreshFavUI(ch);
  toast(isFav(ch) ? `Added “${ch.name}” to favorites` : 'Removed from favorites', { ms: 1800 });
}

/* list interactions (event delegation) */
const rowCh = (el) => st.byId.get(Number(el?.closest('.chi')?.dataset.id));
let suppressClick = false, pressTimer = null, pressXY = null;

list.addEventListener('click', (e) => {
  if (suppressClick) { suppressClick = false; return; }
  const ch = rowCh(e.target);
  if (!ch) return;
  if (e.target.closest('.chi-fav')) { e.stopPropagation(); toggleFav(ch); return; }
  playChannel(ch);
  if (isMobile()) closeSidebar();
});
list.addEventListener('keydown', (e) => {
  const ch = rowCh(e.target);
  if (!ch || e.target.closest('.chi-fav')) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); playChannel(ch); if (isMobile()) closeSidebar(); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); e.stopPropagation();
    const row = e.target.closest('.chi');
    const next = e.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
    if (next?.classList.contains('chi')) next.focus();
  } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
    e.preventDefault();
    const r = e.target.closest('.chi').getBoundingClientRect();
    openCtx(r.left + 40, r.bottom, ch);
  }
});
list.addEventListener('contextmenu', (e) => { const ch = rowCh(e.target); if (!ch) return; e.preventDefault(); openCtx(e.clientX, e.clientY, ch); });
list.addEventListener('error', (e) => {
  if (e.target.tagName !== 'IMG') return;
  const ch = rowCh(e.target);
  e.target.outerHTML = initialsHTML(ch?.name);
}, true);

// long-press → context menu on touch screens
list.addEventListener('touchstart', (e) => {
  const ch = rowCh(e.target);
  if (!ch || e.touches.length !== 1) return;
  pressXY = [e.touches[0].clientX, e.touches[0].clientY];
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => { suppressClick = true; navigator.vibrate?.(10); openCtx(pressXY[0], pressXY[1], ch); }, 520);
}, { passive: true });
list.addEventListener('touchmove', (e) => {
  if (!pressXY) return;
  const t = e.touches[0];
  if (Math.hypot(t.clientX - pressXY[0], t.clientY - pressXY[1]) > 10) clearTimeout(pressTimer);
}, { passive: true });
list.addEventListener('touchend', () => { clearTimeout(pressTimer); pressXY = null; setTimeout(() => { suppressClick = false; }, 400); });

// drag & drop reorder (desktop, custom order, unfiltered)
list.addEventListener('dragstart', (e) => {
  const row = e.target.closest?.('.chi'); if (!row) return;
  dragId = Number(row.dataset.id);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(dragId));
  requestAnimationFrame(() => row.classList.add('dragging'));
});
list.addEventListener('dragover', (e) => {
  const row = e.target.closest('.chi');
  if (dragId === null || !row) return;
  e.preventDefault();
  list.querySelectorAll('.drop-above,.drop-below').forEach((x) => x.classList.remove('drop-above', 'drop-below'));
  if (Number(row.dataset.id) === dragId) return;
  const r = row.getBoundingClientRect();
  row.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-above' : 'drop-below');
});
list.addEventListener('drop', (e) => {
  const row = e.target.closest('.chi');
  if (dragId === null || !row) return;
  e.preventDefault();
  const tgt = Number(row.dataset.id);
  if (tgt !== dragId) reorder(dragId, tgt, row.classList.contains('drop-above'));
});
list.addEventListener('dragend', () => {
  dragId = null;
  list.querySelectorAll('.dragging,.drop-above,.drop-below').forEach((x) => x.classList.remove('dragging', 'drop-above', 'drop-below'));
});
function reorder(srcId, tgtId, before) {
  const si = st.all.findIndex((c) => c.id === srcId);
  const [moved] = st.all.splice(si, 1);
  const ti = st.all.findIndex((c) => c.id === tgtId);
  st.all.splice(before ? ti : ti + 1, 0, moved);
  savePlaylist();
  renderChannels({ keepScroll: true });
}

/* ═══ Context menu ═══════════════════════════════════════════ */

function openCtx(x, y, ch) {
  ctxCh = ch;
  $('ctx-fav-lbl').textContent = isFav(ch) ? 'Remove from favorites' : 'Add to favorites';
  $('ctx-history').hidden = !recent.includes(ch.url);
  const m = $('ctx');
  m.classList.add('open');
  const { width, height } = m.getBoundingClientRect();
  m.style.left = `${Math.max(8, Math.min(x, innerWidth - width - 8))}px`;
  m.style.top = `${Math.max(8, Math.min(y, innerHeight - height - 8))}px`;
  m.querySelector('.ctxi').focus({ preventScroll: true });
}
function closeCtx() { $('ctx').classList.remove('open'); ctxCh = null; }
$('ctx').addEventListener('click', (e) => {
  const act = e.target.closest('.ctxi')?.dataset.act;
  const ch = ctxCh;
  closeCtx();
  if (!act || !ch) return;
  switch (act) {
    case 'play': playChannel(ch); if (isMobile()) closeSidebar(); break;
    case 'fav': toggleFav(ch); break;
    case 'top': {
      const i = st.all.indexOf(ch);
      if (i > 0) { st.all.splice(i, 1); st.all.unshift(ch); savePlaylist(); renderChannels({ keepScroll: true }); }
      if (st.sort !== 'custom') toast('Moved to top — switch sort to “Custom order” to see it.');
      break;
    }
    case 'history': recent = recent.filter((u) => u !== ch.url); saveHist(); buildCats(); if (st.cat === 'history') renderChannels({ keepScroll: true }); break;
    case 'copy': copyText(ch.url, 'Stream URL copied'); break;
    case 'hide':
      hidden.add(ch.url); saveHidden(); buildCats(); renderChannels({ keepScroll: true }); updateHiddenCount();
      toast('Channel hidden', { action: { label: 'Undo', fn: () => { hidden.delete(ch.url); saveHidden(); buildCats(); renderChannels({ keepScroll: true }); updateHiddenCount(); } } });
      break;
    case 'delete': {
      const i = st.all.indexOf(ch);
      st.all.splice(i, 1); st.byId.delete(ch.id); savePlaylist(); buildCats(); renderChannels({ keepScroll: true }); $('stat-n').textContent = num(st.all.length);
      toast('Channel removed', { action: { label: 'Undo', fn: () => { st.all.splice(i, 0, ch); st.byId.set(ch.id, ch); savePlaylist(); buildCats(); renderChannels({ keepScroll: true }); $('stat-n').textContent = num(st.all.length); } } });
      break;
    }
  }
});
$('ctx').addEventListener('keydown', (e) => {
  const items = [...$('ctx').querySelectorAll('.ctxi:not([hidden])')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
});

async function copyText(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg); }
  catch { toast('Could not access the clipboard.'); }
}

/* ═══ Sort / view / search ═══════════════════════════════════ */

$('sortbtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const open = $('sortdd').classList.toggle('open');
  $('sortbtn').setAttribute('aria-expanded', open);
});
$('sortdd').addEventListener('click', (e) => {
  const o = e.target.closest('.menu-i'); if (!o) return;
  st.sort = o.dataset.sort;
  $('sort-label').textContent = o.textContent.trim();
  $('sortdd').querySelectorAll('.menu-i').forEach((x) => x.classList.toggle('on', x === o));
  $('sortdd').classList.remove('open');
  $('sortbtn').setAttribute('aria-expanded', 'false');
  renderChannels();
});
function setView(grid) {
  st.grid = grid;
  list.classList.toggle('grid', grid);
  $('vbtn-list').classList.toggle('on', !grid); $('vbtn-list').setAttribute('aria-pressed', !grid);
  $('vbtn-grid').classList.toggle('on', grid); $('vbtn-grid').setAttribute('aria-pressed', grid);
  settings.grid = grid; saveSett();
}
$('vbtn-list').addEventListener('click', () => setView(false));
$('vbtn-grid').addEventListener('click', () => setView(true));

let searchTimer;
$('sinput').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { st.q = e.target.value.trim(); renderChannels(); }, 150);
});
$('sinput').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.target.value = ''; st.q = ''; renderChannels(); e.target.blur(); }
  if (e.key === 'Enter' && st.filtered[0]) { playChannel(st.filtered[0]); e.target.blur(); if (isMobile()) closeSidebar(); }
  if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.chi')?.focus(); }
});
function focusSearch() {
  if (isMobile()) { $('swrap').classList.add('show'); openSidebar(); }
  $('sinput').focus(); $('sinput').select();
}
$('srchbtn').addEventListener('click', () => {
  const sw = $('swrap');
  if (sw.classList.contains('show')) { sw.classList.remove('show'); if (st.q) { st.q = ''; $('sinput').value = ''; renderChannels(); } }
  else focusSearch();
});

/* ═══ Mobile drawer ══════════════════════════════════════════ */

// On phones the list sits below the player; "opening" it just brings it into view.
function openSidebar() { if (isMobile()) $('sidebar').scrollIntoView({ block: 'start', behavior: 'smooth' }); }
function closeSidebar() { $('swrap').classList.remove('show'); }

/* ═══ Playback ═══════════════════════════════════════════════ */

function streamKind(url) {
  let p = url.toLowerCase();
  try { p = new URL(url).pathname.toLowerCase(); } catch { /* relative */ }
  if (/\.m3u8?$/.test(p)) return 'hls';
  if (/\.(ts|mts|m2ts)$/.test(p)) return 'ts';
  if (/\.flv$/.test(p)) return 'flv';
  if (/\.(mp4|m4v|webm|mov|mkv|ogv|mp3|aac|m4a|ogg|oga|opus|flac|wav)$/.test(p)) return 'file';
  return 'unknown';
}
function engineOrder(kind) {
  const hlsOk = !!window.Hls?.isSupported();
  const nativeHls = !!vid.canPlayType('application/vnd.apple.mpegurl');
  switch (kind) {
    case 'hls': return hlsOk ? ['hls'] : ['native'];
    case 'ts': case 'flv': return ['mpegts', 'native'];
    case 'file': return ['native'];
    default: return nativeHls && !hlsOk ? ['native'] : ['hls', 'mpegts', 'native'];
  }
}
const proxied = (url) => `/api/proxy?kind=stream&url=${encodeURIComponent(url)}`;

function stopPlayback() {
  playSeq++;
  clearRetry();
  destroyEngines();
  vid.pause();
  vid.removeAttribute('src');
  vid.load();
  setBuf(false); hideErr();
  stopHealth();
}
function destroyEngines() {
  if (hls) { try { hls.destroy(); } catch { /* ignore */ } hls = null; }
  if (mpp) { try { mpp.pause(); mpp.unload(); mpp.detachMediaElement(); mpp.destroy(); } catch { /* ignore */ } mpp = null; }
  engine = null;
}

function playChannel(ch, { viaProxy = false, isRetry = false } = {}) {
  if (!isRetry) retryCount = 0;
  clearRetry();
  destroyEngines();
  const seq = ++playSeq;
  st.current = ch;
  recent = [ch.url, ...recent.filter((u) => u !== ch.url)].slice(0, 50); saveHist();
  ls.set(K.lastCh, ch.url);

  $('empty').hidden = true;
  $('player').classList.add('on');
  updateInfoUI(ch);
  markCurrent();
  hideErr(); setBuf(true); setPlayIcon(false);
  resetControls(ch);
  startHealth();
  updateMediaSession(ch);

  vid.removeAttribute('src');
  const mixed = isMixedContent(ch.url);
  if (mixed && !cfg.streamProxy) { setBuf(false); showInsecureError(); return; }
  const useProxy = viaProxy || mixed;
  const src = useProxy ? proxied(ch.url) : ch.url;
  const canProxyRetry = !useProxy && cfg.streamProxy;

  tryEngine(ch, src, engineOrder(streamKind(ch.url)), 0, seq, canProxyRetry);
}

async function tryEngine(ch, src, engines, i, seq, canProxyRetry) {
  if (seq !== playSeq) return;
  const kind = engines[i];
  const next = () => { destroyEngines(); if (seq === playSeq) tryEngine(ch, src, engines, i + 1, seq, canProxyRetry); };
  const netFail = (msg, status) => {
    if (seq !== playSeq) return;
    if (canProxyRetry && !status) { playChannel(ch, { viaProxy: true, isRetry: true }); return; }
    // 4xx = gone / forbidden / geo-blocked: retrying won't help
    handleStreamErr(msg, { retry: !(status >= 400 && status < 500) });
  };
  if (!kind) { handleStreamErr('This stream format is not supported by your browser.', { retry: false }); return; }

  if (kind === 'hls') {
    engine = 'hls';
    let mediaRecoveries = 0;
    hls = new Hls({ workerPath: HLS_WORKER, enableWorker: true, backBufferLength: 30, maxBufferLength: 30, manifestLoadingMaxRetry: 1, levelLoadingMaxRetry: 2, fragLoadingMaxRetry: 3 });
    hls.on(Hls.Events.MANIFEST_PARSED, (_, d) => {
      if (seq !== playSeq) return;
      startVideo();
      if (d.levels.length > 1) buildQualityMenu(d.levels);
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, () => { updateStreamInfo(); updateQualityLabel(); });
    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_, d) => { if (d.subtitleTracks.length) showCC(true); });
    hls.on(Hls.Events.ERROR, (_, d) => {
      if (!d.fatal || seq !== playSeq) return;
      const D = Hls.ErrorDetails;
      if (d.details === D.MANIFEST_PARSING_ERROR || d.details === D.MANIFEST_INCOMPATIBLE_CODECS_ERROR) { next(); return; }
      if (d.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
        mediaRecoveries++;
        if (mediaRecoveries === 2) hls.swapAudioCodec();
        hls.recoverMediaError();
        return;
      }
      if (d.type === Hls.ErrorTypes.NETWORK_ERROR) {
        const code = d.response?.code;
        const why = code === 404 ? 'The stream was not found (404) — the channel is probably offline.'
          : code === 403 || code === 401 ? `Access denied (${code}) — the stream may be geo-blocked or need a subscription.`
          : code ? `The stream server answered ${code}.` : 'Network error — the channel is offline or blocks browser playback (CORS).';
        netFail(why, code);
        return;
      }
      handleStreamErr(d.type === Hls.ErrorTypes.MEDIA_ERROR ? 'This stream uses a codec your browser cannot play.' : 'Playback error.');
    });
    hls.loadSource(src);
    hls.attachMedia(vid);
    return;
  }

  if (kind === 'mpegts') {
    try { await loadScript(MPEGTS_SRC); } catch { next(); return; }
    if (seq !== playSeq) return;
    const mp = window.mpegts;
    const feat = mp?.isSupported() ? mp.getFeatureList() : null;
    if (!feat || !(isLive(ch) ? feat.mseLivePlayback : feat.msePlayback)) { next(); return; }
    engine = 'mpegts';
    const type = streamKind(ch.url) === 'flv' ? 'flv' : 'mpegts';
    mpp = mp.createPlayer({ type, isLive: isLive(ch), url: new URL(src, location.href).href }, {
      enableWorker: true, lazyLoad: false, liveBufferLatencyChasing: isLive(ch), autoCleanupSourceBuffer: true,
    });
    mpp.on(mp.Events.ERROR, (type2, detail) => {
      if (seq !== playSeq) return;
      if (type2 === mp.ErrorTypes.NETWORK_ERROR) netFail('Network error — the channel is offline or blocks browser playback (CORS).');
      else if (detail === mp.ErrorDetails.MEDIA_FORMAT_UNSUPPORTED || detail === mp.ErrorDetails.MEDIA_FORMAT_ERROR) next();
      else handleStreamErr('This stream uses a codec your browser cannot play.');
    });
    mpp.attachMediaElement(vid);
    mpp.load();
    startVideo();
    return;
  }

  // native <video>
  engine = 'native';
  vid.src = src;
  vid.dataset.seq = seq;
  vid.dataset.next = engines[i + 1] ? '1' : '';
  nativeNext = next;
  nativeNet = netFail;
  startVideo();
}
let nativeNext = null, nativeNet = null;

function startVideo() {
  vid.play().catch((e) => {
    if (e?.name === 'NotAllowedError') { setBuf(false); setPlayIcon(true); vwrap.classList.add('paused'); }
    // other errors surface through engine/error handlers
  });
}

vid.addEventListener('error', () => {
  if (engine !== 'native' || Number(vid.dataset.seq) !== playSeq || !vid.getAttribute('src')) return;
  const code = vid.error?.code;
  if (code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED && vid.dataset.next) { nativeNext?.(); return; }
  if (code === MediaError.MEDIA_ERR_NETWORK || code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) { nativeNet?.(code === MediaError.MEDIA_ERR_NETWORK ? 'Network error while loading the stream.' : 'The stream could not be opened — it may be offline or in an unsupported format.'); return; }
  handleStreamErr('This stream uses a codec your browser cannot play.');
});

function resetControls(ch) {
  showCC(false);
  $('qualitybtn').hidden = true; $('qualitybtn').textContent = 'Auto';
  $('qualitymenu').innerHTML = ''; $('qualitymenu').classList.remove('open');
  $('speedbtn').hidden = isLive(ch);
  vid.playbackRate = 1; $('speedbtn').textContent = '1×';
  buildSpeedMenu();
  $('pbuf').style.width = '0'; $('pfill').style.width = '0'; $('pthumb').style.left = '0';
  $('prog').classList.toggle('hidden', isLive(ch));
  $('tdisp').textContent = isLive(ch) ? 'LIVE' : '0:00';
  $('live-pill').hidden = !isLive(ch);
}

function updateInfoUI(ch) {
  setLogo($('vt-logo'), ch); setLogo($('ib-logo'), ch);
  $('vt-name').textContent = ch.name; $('vt-grp').textContent = ch.groups.join(' · ');
  $('ib-name').textContent = ch.name; $('ib-grp').textContent = ch.groups.join(' · ');
  $('qbadge').textContent = isLive(ch) ? 'LIVE' : 'VOD';
  const fav = isFav(ch);
  $('ib-fav').setAttribute('aria-pressed', fav); setIcon($('ib-fav'), fav ? 'star-fill' : 'star');
  ['si-res', 'si-bit', 'si-fps'].forEach((id) => { $(id).textContent = '—'; });
  document.title = `${ch.name} · M3U WebPlayer`;
}

function updateStreamInfo() {
  if (!hls) return;
  const lvl = hls.levels[hls.currentLevel];
  if (!lvl) return;
  $('si-res').textContent = lvl.width && lvl.height ? `${lvl.width}×${lvl.height}` : '—';
  $('si-bit').textContent = lvl.bitrate ? `${Math.round(lvl.bitrate / 1000)} kbps` : '—';
  $('si-fps').textContent = lvl.frameRate || lvl.attrs?.['FRAME-RATE'] || '—';
  if (lvl.height) $('qbadge').textContent = `${lvl.height}p`;
}
vid.addEventListener('loadedmetadata', () => {
  if (!hls && vid.videoHeight) { $('si-res').textContent = `${vid.videoWidth}×${vid.videoHeight}`; $('qbadge').textContent = `${vid.videoHeight}p`; }
  if (engine === 'native') {
    const has = [...vid.textTracks].some((t) => t.kind === 'subtitles' || t.kind === 'captions');
    if (has) showCC(true);
  }
});

/* subtitles */
function showCC(available) {
  const b = $('ctrl-cc');
  b.hidden = !available;
  setCC(available);
}
function setCC(on) {
  $('ctrl-cc').setAttribute('aria-pressed', on);
  if (hls) { hls.subtitleDisplay = on; if (on && hls.subtitleTrack === -1 && hls.subtitleTracks.length) hls.subtitleTrack = 0; }
  for (const t of vid.textTracks) if (t.kind === 'subtitles' || t.kind === 'captions') t.mode = on ? 'showing' : 'hidden';
}
const toggleCC = () => { if (!$('ctrl-cc').hidden) setCC($('ctrl-cc').getAttribute('aria-pressed') !== 'true'); };

/* quality & speed menus */
function buildQualityMenu(levels) {
  const opts = [{ label: 'Auto', idx: -1 }, ...levels.map((l, i) => ({ label: l.height ? `${l.height}p` : `${Math.round(l.bitrate / 1000)}k`, idx: i, h: l.height || 0, b: l.bitrate })).sort((a, b) => b.h - a.h || b.b - a.b)];
  $('qualitymenu').innerHTML = opts.map((o) => `<button class="popopt${o.idx === -1 ? ' on' : ''}" data-q="${o.idx}">${o.label}</button>`).join('');
  $('qualitybtn').hidden = false;
  updateQualityLabel();
}
function updateQualityLabel() {
  if (!hls || $('qualitybtn').hidden) return;
  const auto = hls.autoLevelEnabled;
  const cur = hls.levels[hls.currentLevel];
  $('qualitybtn').textContent = auto ? (cur?.height ? `Auto · ${cur.height}p` : 'Auto') : (cur?.height ? `${cur.height}p` : 'Manual');
}
$('qualitymenu').addEventListener('click', (e) => {
  const o = e.target.closest('.popopt'); if (!o || !hls) return;
  hls.currentLevel = Number(o.dataset.q);
  $('qualitymenu').querySelectorAll('.popopt').forEach((x) => x.classList.toggle('on', x === o));
  $('qualitymenu').classList.remove('open');
  updateQualityLabel();
});
function buildSpeedMenu() {
  $('speedmenu').innerHTML = SPEEDS.map((s) => `<button class="popopt${s === 1 ? ' on' : ''}" data-s="${s}">${s}×</button>`).join('');
}
$('speedmenu').addEventListener('click', (e) => {
  const o = e.target.closest('.popopt'); if (!o) return;
  vid.playbackRate = Number(o.dataset.s);
  $('speedbtn').textContent = `${o.dataset.s}×`;
  $('speedmenu').querySelectorAll('.popopt').forEach((x) => x.classList.toggle('on', x === o));
  $('speedmenu').classList.remove('open');
});
const togglePop = (menu, other) => (e) => { e.stopPropagation(); $(other).classList.remove('open'); $(menu).classList.toggle('open'); showUI(); };
$('speedbtn').addEventListener('click', togglePop('speedmenu', 'qualitymenu'));
$('qualitybtn').addEventListener('click', togglePop('qualitymenu', 'speedmenu'));

/* errors & auto-retry */
function setErrIcon(id, spin = false) { setIcon($('verr-icon'), id); $('verr-icon').classList.toggle('spin', spin); }
function showErr(title, msg) {
  setErrIcon('alert');
  $('verr-title').textContent = title;
  $('verr-msg').textContent = msg;
  $('verr').classList.add('on');
}
function hideErr() { $('verr').classList.remove('on'); }
function showInsecureError() {
  clearRetry();
  showErr('Insecure stream (http)', 'This channel uses plain http://, which browsers block on secure (https) websites. Copy the URL to watch it in a player like VLC, or self-host this app with the stream proxy enabled.');
  $('btn-retry').hidden = true;
}
function handleStreamErr(msg, { retry = true } = {}) {
  setBuf(false);
  stopHealth();
  $('btn-retry').hidden = false;
  if (retry && settings.autoRetry && retryCount < 3 && st.current) {
    retryCount++;
    let sec = settings.retryDelay;
    setErrIcon('refresh', true);
    $('verr-title').textContent = `Retrying (${retryCount}/3)…`;
    $('verr-msg').textContent = msg;
    $('verr-countdown').hidden = false;
    $('verr-prog-wrap').hidden = false;
    $('btn-cancel-retry').hidden = false;
    $('verr').classList.add('on');
    const tick = () => { $('verr-countdown').textContent = `${sec}s`; $('verr-prog-fill').style.width = `${(sec / settings.retryDelay) * 100}%`; };
    tick();
    const ch = st.current;
    retryTimer = setInterval(() => {
      sec--;
      if (sec > 0) { tick(); return; }
      clearRetry();
      if (st.current === ch) playChannel(ch, { isRetry: true });
    }, 1000);
  } else {
    clearRetry();
    showErr('Playback failed', msg);
  }
}
function clearRetry() {
  clearInterval(retryTimer); retryTimer = null;
  $('verr-countdown').hidden = true; $('verr-prog-wrap').hidden = true; $('btn-cancel-retry').hidden = true;
}
$('btn-retry').addEventListener('click', () => { if (st.current) playChannel(st.current); });
$('btn-cancel-retry').addEventListener('click', () => { clearRetry(); showErr('Playback failed', $('verr-msg').textContent); });
$('btn-copy-url').addEventListener('click', () => { if (st.current) copyText(st.current.url, 'Stream URL copied'); });

/* ═══ Player UI ══════════════════════════════════════════════ */

function setBuf(on) { $('vbuf').classList.toggle('on', on); }
function setPlayIcon(paused) { setIcon($('play-ico').parentNode, paused ? 'play' : 'pause'); setIcon($('bigplay-ico').parentNode, paused ? 'play' : 'pause'); }
function showUI() {
  vwrap.classList.add('ui-on'); vwrap.classList.remove('hide-cursor');
  clearTimeout(uiTimer);
  uiTimer = setTimeout(() => {
    if (vid.paused || vwrap.querySelector('.popmenu.open')) return;
    vwrap.classList.remove('ui-on'); vwrap.classList.add('hide-cursor');
  }, 3000);
}
const togglePlay = () => { if (!st.current) return; if (vid.paused) startVideo(); else vid.pause(); };
function toggleMute() { vid.muted = !vid.muted; syncVol(); }
function setVolume(v) { vid.volume = Math.min(1, Math.max(0, v)); vid.muted = vid.volume === 0; syncVol(); }
function syncVol() {
  const v = vid.muted ? 0 : vid.volume;
  $('vol').value = v;
  setIcon($('vol-ico').parentNode, v === 0 ? 'mute' : v < 0.5 ? 'vol-low' : 'vol');
  if (settings.rememberVol) { settings.vol = vid.volume; settings.muted = vid.muted; saveSett(); }
}
function navCh(d) {
  if (!st.filtered.length) return;
  const i = st.filtered.findIndex((c) => c.id === st.current?.id);
  const n = st.filtered[i < 0 ? 0 : (i + d + st.filtered.length) % st.filtered.length];
  if (n) playChannel(n);
}

const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
function toggleFS() {
  if (fsEl()) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
  const req = vwrap.requestFullscreen || vwrap.webkitRequestFullscreen;
  if (req) {
    Promise.resolve(req.call(vwrap)).then(() => screen.orientation?.lock?.('landscape').catch(() => {})).catch(() => {});
  } else if (vid.webkitEnterFullscreen) vid.webkitEnterFullscreen(); // iPhone
}
const onFS = () => setIcon($('fs-ico').parentNode, fsEl() ? 'fs-exit' : 'fs');
document.addEventListener('fullscreenchange', onFS);
document.addEventListener('webkitfullscreenchange', onFS);

vwrap.addEventListener('mousemove', () => { if (!isTouch()) showUI(); });
vwrap.addEventListener('mouseleave', () => { if (!vid.paused) vwrap.classList.remove('ui-on'); });
vwrap.addEventListener('click', (e) => {
  if (isTouch()) return;
  if (e.target === vid || e.target.classList.contains('vlay') || e.target.classList.contains('vcenter')) togglePlay();
});
vwrap.addEventListener('dblclick', (e) => { if (!isTouch() && !e.target.closest('.vctrl,.verr')) toggleFS(); });

let lastTap = 0;
vwrap.addEventListener('touchend', (e) => {
  if (e.target.closest('.vctrl,.vtop,.bigplay,.verr')) { showUI(); return; }
  e.preventDefault();
  const now = Date.now();
  if (now - lastTap < 280) { lastTap = 0; togglePlay(); return; }
  lastTap = now;
  if (vwrap.classList.contains('ui-on') && !vid.paused) { vwrap.classList.remove('ui-on'); clearTimeout(uiTimer); } else showUI();
}, { passive: false });

vid.addEventListener('waiting', () => { setBuf(true); if (!bufStart) bufStart = Date.now(); });
vid.addEventListener('playing', () => {
  setBuf(false); setPlayIcon(false); vwrap.classList.remove('paused'); hideErr();
  retryCount = 0;
  if (bufStart) { bufMs += Date.now() - bufStart; bufStart = 0; }
  if (!healthInt) healthInt = setInterval(() => { playMs += 1000; updateHealth(); }, 1000);
  if (!isTouch()) showUI();
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
});
vid.addEventListener('canplay', () => setBuf(false));
vid.addEventListener('pause', () => {
  setPlayIcon(true); vwrap.classList.add('paused', 'ui-on'); clearTimeout(uiTimer);
  clearInterval(healthInt); healthInt = null;
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
});
vid.addEventListener('progress', updateBuffered);
vid.addEventListener('timeupdate', () => {
  const d = vid.duration;
  if (d && isFinite(d)) {
    const p = vid.currentTime / d;
    $('pfill').style.width = `${p * 100}%`;
    $('pthumb').style.left = `${p * 100}%`;
    $('tdisp').textContent = `${fmtTime(vid.currentTime)} / ${fmtTime(d)}`;
    $('prog').classList.remove('hidden');
  }
});
vid.addEventListener('durationchange', () => {
  const vod = !!(vid.duration && isFinite(vid.duration));
  $('speedbtn').hidden = !vod;
  if (vod) { $('live-pill').hidden = true; $('qbadge').textContent = 'VOD'; $('prog').classList.remove('hidden'); }
});
function updateBuffered() {
  const d = vid.duration, b = vid.buffered;
  if (d && isFinite(d) && b.length) $('pbuf').style.width = `${(b.end(b.length - 1) / d) * 100}%`;
}

/* seek bar: click + drag */
const prog = $('prog');
const seekPct = (e) => { const r = prog.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
prog.addEventListener('pointerdown', (e) => {
  if (!(vid.duration && isFinite(vid.duration))) return;
  prog.setPointerCapture(e.pointerId);
  vid.currentTime = seekPct(e) * vid.duration;
  const move = (ev) => { vid.currentTime = seekPct(ev) * vid.duration; };
  const up = () => { prog.removeEventListener('pointermove', move); prog.removeEventListener('pointerup', up); };
  prog.addEventListener('pointermove', move);
  prog.addEventListener('pointerup', up);
});
prog.addEventListener('mousemove', (e) => {
  if (!(vid.duration && isFinite(vid.duration))) return;
  const p = seekPct(e);
  $('ptip').textContent = fmtTime(p * vid.duration);
  $('ptip').style.left = `${p * 100}%`;
});

$('bigplay').addEventListener('click', togglePlay);
$('ctrl-play').addEventListener('click', togglePlay);
$('ctrl-prev').addEventListener('click', () => navCh(-1));
$('ctrl-next').addEventListener('click', () => navCh(1));
$('ib-prev').addEventListener('click', () => navCh(-1));
$('ib-next').addEventListener('click', () => navCh(1));
$('ib-fav').addEventListener('click', () => { if (st.current) toggleFav(st.current); });
$('ctrl-mute').addEventListener('click', toggleMute);
$('vol').addEventListener('input', (e) => setVolume(Number(e.target.value)));
$('ctrl-fs').addEventListener('click', toggleFS);
$('ctrl-cc').addEventListener('click', toggleCC);
$('ctrl-pip').addEventListener('click', () => {
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  else vid.requestPictureInPicture?.().catch(() => toast('Picture-in-picture is not available for this stream.'));
});
$('ctrl-shot').addEventListener('click', () => {
  if (!vid.videoWidth) return;
  try {
    const c = document.createElement('canvas');
    c.width = vid.videoWidth; c.height = vid.videoHeight;
    c.getContext('2d').drawImage(vid, 0, 0);
    c.toBlob((b) => {
      if (!b) { toast('Screenshot blocked by the stream’s server (CORS).'); return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = `${(st.current?.name || 'screenshot').replace(/[^\p{L}\p{N}]+/gu, '_')}_${Date.now()}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
  } catch { toast('Screenshot blocked by the stream’s server (CORS).'); }
});
if (!document.pictureInPictureEnabled) $('ctrl-pip').hidden = true;

/* stream health */
function startHealth() {
  clearInterval(healthInt); healthInt = null;
  bufStart = 0; bufMs = 0; playMs = 0;
  $('health-dot').className = 'health-dot';
}
function stopHealth() { clearInterval(healthInt); healthInt = null; }
function updateHealth() {
  const total = bufMs + playMs;
  if (total < 5000) return;
  const ratio = bufMs / total;
  const dot = $('health-dot');
  dot.className = `health-dot show ${ratio > 0.1 ? 'bad' : ratio > 0.03 ? 'warn' : 'good'}`;
  dot.title = `Stream health: ${Math.round((1 - ratio) * 100)}% smooth`;
}

/* Media Session (lock screen, headset & keyboard media keys) */
function updateMediaSession(ch) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: ch.name, artist: ch.group, album: st.srcName,
    artwork: ch.logo && !isMixedContent(ch.logo) ? [{ src: ch.logo, sizes: '512x512' }] : [{ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
}
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const set = (a, fn) => { try { ms.setActionHandler(a, fn); } catch { /* unsupported */ } };
  set('play', () => startVideo());
  set('pause', () => vid.pause());
  set('previoustrack', () => navCh(-1));
  set('nexttrack', () => navCh(1));
}

/* sleep timer */
function setSleep(min) {
  clearSleep();
  if (!min) return;
  sleepEnd = Date.now() + min * 60000;
  document.querySelector(`#sleep-grid [data-m="${min}"]`)?.classList.add('on');
  renderSleep();
  sleepInt = setInterval(() => {
    if (Date.now() >= sleepEnd) { clearSleep(); vid.pause(); toast('Sleep timer ended — playback paused', { ms: 8000 }); }
    else renderSleep();
  }, 1000);
}
function clearSleep() {
  clearInterval(sleepInt); sleepInt = null; sleepEnd = 0;
  $('sleep-display').hidden = true;
  document.querySelectorAll('#sleep-grid .seg-btn').forEach((b) => b.classList.remove('on'));
}
function renderSleep() {
  const rem = Math.max(0, sleepEnd - Date.now());
  $('sleep-txt').textContent = `${Math.floor(rem / 60000)}:${pad(Math.floor((rem % 60000) / 1000))}`;
  $('sleep-display').hidden = false;
}
$('sleep-display').addEventListener('click', () => { clearSleep(); toast('Sleep timer cancelled'); });
$('sleep-grid').addEventListener('click', (e) => { const b = e.target.closest('.seg-btn'); if (b) setSleep(Number(b.dataset.m)); });

/* ═══ Settings panel ═════════════════════════════════════════ */

function openSP() {
  $('sp').classList.add('open'); $('sp').setAttribute('aria-hidden', 'false');
  $('spback').classList.add('open');
  syncToggles(); updateSpPlaylist(); updateHiddenCount();
  setTimeout(() => $('sp-close').focus(), 50);
}
function closeSP() { $('sp').classList.remove('open'); $('sp').setAttribute('aria-hidden', 'true'); $('spback').classList.remove('open'); }
$('btn-settings').addEventListener('click', openSP);
$('sp-close').addEventListener('click', closeSP);
$('spback').addEventListener('click', closeSP);

function syncToggles() {
  document.querySelectorAll('#sp .toggle[data-key]').forEach((t) => t.setAttribute('aria-checked', !!settings[t.dataset.key]));
  $('retry-delay-row').hidden = !settings.autoRetry;
  $('retry-delay-sel').value = String(settings.retryDelay);
}
document.querySelectorAll('#sp .toggle[data-key]').forEach((t) => t.addEventListener('click', () => {
  const k = t.dataset.key;
  settings[k] = !settings[k];
  t.setAttribute('aria-checked', settings[k]);
  if (k === 'autoRetry') $('retry-delay-row').hidden = !settings.autoRetry;
  if (k === 'showInfo') $('stream-info').classList.toggle('show', settings.showInfo);
  if (k === 'rememberVol' && settings.rememberVol) settings.vol = vid.volume;
  saveSett();
}));
$('retry-delay-sel').addEventListener('change', (e) => { settings.retryDelay = Number(e.target.value); saveSett(); });

function applyAccent(i) {
  const a = ACCENTS[i] || ACCENTS[0];
  document.documentElement.style.setProperty('--P', a.v);
  $('colorpicker').querySelectorAll('.swatch').forEach((s, j) => s.setAttribute('aria-checked', j === i));
}
$('colorpicker').innerHTML = ACCENTS.map((a, i) => `<button class="swatch" role="radio" aria-checked="false" aria-label="${a.n}" title="${a.n}" data-i="${i}" style="background:${a.v}"></button>`).join('');
$('colorpicker').addEventListener('click', (e) => { const s = e.target.closest('.swatch'); if (!s) return; settings.accent = Number(s.dataset.i); saveSett(); applyAccent(settings.accent); });

const FILTERS = [['f-bright', 'brightness'], ['f-contrast', 'contrast'], ['f-sat', 'saturation']];
function applyFilters() {
  const f = settings.filters;
  vid.style.filter = f.brightness === 100 && f.contrast === 100 && f.saturation === 100 ? '' : `brightness(${f.brightness}%) contrast(${f.contrast}%) saturate(${f.saturation}%)`;
  for (const [id, k] of FILTERS) { $(id).value = f[k]; $(`${id}-v`).textContent = `${f[k]}%`; }
}
for (const [id, k] of FILTERS) $(id).addEventListener('input', (e) => { settings.filters[k] = Number(e.target.value); applyFilters(); saveSett(); });
$('btn-filter-reset').addEventListener('click', () => { settings.filters = { brightness: 100, contrast: 100, saturation: 100 }; applyFilters(); saveSett(); });

function updateHiddenCount() {
  const n = hidden.size;
  $('hidden-count').textContent = n ? `${n} hidden channel${n === 1 ? '' : 's'}` : 'No hidden channels';
  $('btn-unhide-all').disabled = !n;
}
$('btn-unhide-all').addEventListener('click', () => { hidden.clear(); saveHidden(); buildCats(); renderChannels({ keepScroll: true }); updateHiddenCount(); toast('All channels are visible again'); });

$('sp-btn-new').addEventListener('click', goWelcome);
$('btn-new').addEventListener('click', goWelcome);
$('btn-back').addEventListener('click', backToApp);
$('sp-btn-reload').addEventListener('click', async () => {
  if (!st.srcUrl) return;
  const playing = st.current?.url;
  closeSP();
  await loadFromUrl(st.srcUrl, { name: st.srcName, silent: true });
  const ch = playing && st.all.find((c) => c.url === playing);
  if (ch) playChannel(ch);
});
$('sp-btn-clear').addEventListener('click', async () => {
  if (!confirm('Forget this playlist? Favorites and settings are kept.')) return;
  await idb.del('playlist');
  ls.del(K.lastCh);
  st.all = []; st.byId.clear(); st.filtered = []; st.srcUrl = null;
  goWelcome();
  $('btn-back').hidden = true;
});
$('sp-btn-export').addEventListener('click', () => {
  if (!st.filtered.length) { toast('Nothing to export in the current view.'); return; }
  const attr = (k, v) => (v ? ` ${k}="${String(v).replace(/"/g, "'")}"` : '');
  const lines = ['#EXTM3U'];
  for (const ch of st.filtered) {
    lines.push(`#EXTINF:${ch.duration > 0 ? ch.duration : -1}${attr('tvg-id', ch.tvgId)}${attr('tvg-logo', ch.logo)}${attr('group-title', ch.group)},${ch.name}`, ch.url);
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\n') + '\n'], { type: 'audio/x-mpegurl' }));
  a.download = `${(st.srcName || 'playlist').replace(/[^\p{L}\p{N}]+/gu, '_')}.m3u`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast(`Exported ${num(st.filtered.length)} channels`);
});

$('btn-share').addEventListener('click', () => {
  if (!st.srcUrl || hasCredentials(st.srcUrl)) return;
  const u = new URL(location.origin + location.pathname);
  u.searchParams.set('playlist', st.srcUrl);
  if (st.current) u.searchParams.set('ch', st.current.name);
  if (navigator.share && isTouch()) navigator.share({ title: st.srcName, url: u.toString() }).catch(() => {});
  else copyText(u.toString(), 'Share link copied');
});

/* ═══ Welcome screen ═════════════════════════════════════════ */

function selectTab(name) {
  document.querySelectorAll('.tbtn').forEach((b) => { const on = b.dataset.tab === name; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
  document.querySelectorAll('.tpanel').forEach((p) => p.classList.toggle('on', p.id === `tab-${name}`));
}
document.querySelectorAll('.tbtn').forEach((b) => b.addEventListener('click', () => { hideWErr(); selectTab(b.dataset.tab); }));

const dz = $('dz');
$('filein').addEventListener('change', (e) => { loadFile(e.target.files[0]); e.target.value = ''; });
dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('filein').click(); } });
dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
dz.addEventListener('dragleave', () => dz.classList.remove('over'));
dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('over'); loadFile(e.dataTransfer.files[0]); });
// allow dropping a playlist anywhere on the welcome screen
$('welcome').addEventListener('dragover', (e) => e.preventDefault());
$('welcome').addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); });

$('url-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const url = $('urlin').value.trim();
  if (!url) { showWErr('Please paste a playlist URL.'); return; }
  try { if (!/^https?:$/.test(new URL(url).protocol)) throw 0; } catch { showWErr('That doesn’t look like a valid http(s) URL.'); return; }
  loadFromUrl(url);
});

const xt = ls.get(K.xtream) || {};
$('xt-server').value = xt.server || '';
$('xt-user').value = xt.user || '';
$('xt-output').value = xt.output || 'm3u8';
const xtTog = (id, key) => {
  const t = $(id);
  t.setAttribute('aria-checked', !!xt[key]);
  t.addEventListener('click', () => t.setAttribute('aria-checked', t.getAttribute('aria-checked') !== 'true'));
};
xtTog('xt-tog-vod', 'vod'); xtTog('xt-tog-series', 'series');

$('xt-form').addEventListener('submit', (e) => {
  e.preventDefault();
  let server = $('xt-server').value.trim().replace(/\/+$/, '');
  const user = $('xt-user').value.trim(), pass = $('xt-pass').value.trim(), output = $('xt-output').value;
  const vod = $('xt-tog-vod').getAttribute('aria-checked') === 'true';
  const series = $('xt-tog-series').getAttribute('aria-checked') === 'true';
  if (!server || !user || !pass) { showWErr('Please fill in server, username and password.'); return; }
  if (!/^https?:\/\//i.test(server)) server = `http://${server}`;
  let base;
  try { base = new URL(server); } catch { showWErr('Invalid server URL — e.g. http://example.com:8080'); return; }
  ls.set(K.xtream, { server, user, output, vod, series });
  const url = `${base.origin}/get.php?username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}&type=m3u_plus&output=${output === 'ts' ? 'ts' : 'm3u8'}`;
  const filter = (c) => (vod || !/\/movie\//i.test(c.url)) && (series || !/\/series\//i.test(c.url));
  loadFromUrl(url, { name: `${base.hostname} (Xtream)`, filter });
});

$('btn-demo').addEventListener('click', () => loadFromUrl(DEMO_URL, { name: 'Free news channels (iptv-org)' }));
$('btn-load-cancel').addEventListener('click', () => { loadAbort?.abort(); hideLoad(); });

/* ═══ Global keyboard / clicks ═══════════════════════════════ */

document.addEventListener('click', (e) => {
  if (!e.target.closest('#ctx')) closeCtx();
  if (!e.target.closest('.sort-wrap')) { $('sortdd').classList.remove('open'); $('sortbtn').setAttribute('aria-expanded', 'false'); }
  if (!e.target.closest('.popwrap')) { $('speedmenu').classList.remove('open'); $('qualitymenu').classList.remove('open'); }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if ($('ctx').classList.contains('open')) { closeCtx(); return; }
    if ($('sp').classList.contains('open')) { closeSP(); return; }
    closeSidebar();
    $('sortdd').classList.remove('open'); $('speedmenu').classList.remove('open'); $('qualitymenu').classList.remove('open');
    return;
  }
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!$('app').classList.contains('visible')) return;
  const onRow = !!e.target.closest?.('.chi');
  if ((e.code === 'Space' || e.code === 'Enter') && e.target.closest?.('button, a, [role="switch"]')) return;
  if (e.target.closest?.('#sp')) return;
  switch (e.code) {
    case 'Space': case 'KeyK': if (onRow && e.code === 'Space') return; e.preventDefault(); togglePlay(); break;
    case 'KeyM': toggleMute(); break;
    case 'KeyF': if (st.current) toggleFS(); break;
    case 'KeyS': if (st.current) toggleFav(st.current); break;
    case 'KeyC': toggleCC(); break;
    case 'ArrowUp': if (onRow) return; e.preventDefault(); navCh(-1); break;
    case 'ArrowDown': if (onRow) return; e.preventDefault(); navCh(1); break;
    case 'ArrowLeft': e.preventDefault(); setVolume(vid.volume - 0.1); showUI(); break;
    case 'ArrowRight': e.preventDefault(); setVolume(vid.volume + 0.1); showUI(); break;
    case 'KeyJ': if (isFinite(vid.duration)) vid.currentTime = Math.max(0, vid.currentTime - 10); break;
    case 'KeyL': if (isFinite(vid.duration)) vid.currentTime = Math.min(vid.duration, vid.currentTime + 10); break;
    case 'Slash': e.preventDefault(); focusSearch(); break;
    default:
  }
});

/* ═══ PWA ════════════════════════════════════════════════════ */

let installPrompt = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; $('btn-install').hidden = false; });
addEventListener('appinstalled', () => { installPrompt = null; $('btn-install').hidden = true; toast('App installed'); });
$('btn-install').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => {});
  installPrompt = null; $('btn-install').hidden = true;
});
addEventListener('offline', () => toast('You are offline', { ms: 5000 }));
addEventListener('online', () => toast('Back online'));

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  addEventListener('load', () => navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {}));
}

/* ═══ Boot ═══════════════════════════════════════════════════ */

async function loadConfig() {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 2500);
    const r = await fetch('/api/config', { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(t);
    if (r.ok && (r.headers.get('Content-Type') || '').includes('json')) Object.assign(cfg, await r.json());
  } catch { /* static hosting without Functions */ }
}

(async function boot() {
  loadPrefs();
  $('app-ver').textContent = `v${VERSION}`;
  applyAccent(settings.accent);
  applyFilters();
  if (settings.grid) setView(true);
  if (settings.showInfo) $('stream-info').classList.add('show');
  if (settings.rememberVol && typeof settings.vol === 'number') { vid.volume = settings.vol; vid.muted = !!settings.muted; }
  syncVol();

  const [saved] = await Promise.all([loadSavedPlaylist(), loadConfig()]);
  document.documentElement.classList.remove('booting');

  const params = new URLSearchParams(location.search);
  const shared = params.get('playlist');
  if (shared) {
    const chName = params.get('ch');
    history.replaceState(null, '', location.pathname);
    await loadFromUrl(shared);
    const ch = chName && st.all.find((c) => c.name === chName);
    if (ch) playChannel(ch);
    return;
  }

  if (saved) {
    st.savedAt = saved.at || 0;
    initApp(saved.channels, saved.name || 'Saved playlist', saved.url || null, true);
    const last = ls.get(K.lastCh);
    const ch = last && st.all.find((c) => c.url === last);
    if (ch) {
      if (settings.autoPlay) playChannel(ch);
      else { st.current = ch; markCurrent(); }
    }
  }
})();
