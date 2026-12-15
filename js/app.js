import * as db from './db.js';
import * as sp from './spotify.js';
import * as S from './stats.js';
import { parseFiles } from './importer.js';
import { cloud } from './cloud.js';
import { $, $$, esc, num, dur, hours, mins, plays as playsTxt, date, ago, toast, debounce, hueOf, initials } from './util.js';

const app = $('#app');
const state = {
  plays: [],          // sorted by ts
  rules: [],
  credits: new Map(), // track uri → all credited artists
  R: S.compileRules([]),
  range: localStorage.getItem('spins.range') || '4w',
  topTab: 'tracks',
  aggCache: null,     // { range, rulesVer, playsVer, agg }
  ver: 0,
};

// ---------- data ----------
async function loadAll() {
  // The archive is authoritative for the period it covers: API-collected plays inside it are duplicates,
  // and the basic one-year export is superseded by the extended history.
  const archiveMax = await db.kvGet('archiveMax', 0);
  const hasExt = await db.kvGet('hasExtended', false);
  state.plays = (await db.getAll('plays'))
    .filter(p => !(p.s === 'api' && p.ts <= archiveMax) && !(p.s === 'b' && hasExt))
    .sort((a, b) => a.ts - b.ts);
  state.rules = await db.getAll('rules');
  state.credits = new Map((await db.getAll('tracks')).filter(t => t.artists?.length).map(t => [t.uri, t.artists]));
  state.R = S.compileRules(state.rules, state.credits);
  state.ver++;
}
async function reloadRules() {
  state.rules = await db.getAll('rules');
  state.R = S.compileRules(state.rules, state.credits);
  state.ver++;
}
function agg(range = state.range) {
  const c = state.aggCache;
  if (c && c.range === range && c.ver === state.ver) return c.agg;
  const [from, to] = S.rangeBounds(range, state.plays);
  const a = S.aggregate(state.plays, state.R, from, to);
  state.aggCache = { range, ver: state.ver, agg: a };
  return a;
}
const allAgg = () => agg('all');

// Original uploader names as they appear in history (for suggestions and search).
function uploaderNames() {
  const m = new Map();
  for (const p of state.plays) { const k = S.norm(p.a); m.set(k, (m.get(k) || 0) + p.ms); }
  return m;
}
function knownArtists() {
  const m = new Map();
  for (const p of state.plays) if (!m.has(S.norm(p.a))) m.set(S.norm(p.a), { name: p.a });
  for (const r of state.rules) for (const t of r.targets) m.set(S.norm(t.name), t);
  return m;
}

// ---------- images ----------
function cover(kind, attrs, name, cls = '') {
  const h = hueOf(name || '?');
  const data = Object.entries(attrs).filter(([, v]) => v).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ');
  return `<div class="cover ${kind} ${cls}" ${data} style="--h:${h}"><span>${esc(initials(name))}</span></div>`;
}
let hydrateRun = 0;
async function hydrate(root) {
  const run = ++hydrateRun;
  const els = $$('.cover', root);
  if (!els.length) return;
  // Artist images that rules already carry (chosen via Spotify search) need no network.
  const ruleImg = new Map();
  for (const r of state.rules) for (const t of r.targets) if (t.img) ruleImg.set(S.norm(t.name), t);
  const trackEls = els.filter(e => e.dataset.uri && e.classList.contains('track'));
  const artistEls = els.filter(e => e.classList.contains('artist') && e.dataset.name);

  const uris = [...new Set(trackEls.map(e => e.dataset.uri).concat(artistEls.map(e => e.dataset.sample).filter(Boolean)))];
  const metas = new Map((await db.getMany('meta', uris)).filter(Boolean).map(m => [m.key, m]));
  const aKeys = artistEls.map(e => 'artist:' + S.norm(e.dataset.name));
  const aMetas = new Map((await db.getMany('meta', aKeys)).filter(Boolean).map(m => [m.key, m]));

  const paint = () => {
    for (const e of trackEls) { const m = metas.get(e.dataset.uri); if (m?.img) setImg(e, m.img); }
    for (const e of artistEls) {
      const k = S.norm(e.dataset.name);
      const img = ruleImg.get(k)?.img || aMetas.get('artist:' + k)?.img;
      if (img) setImg(e, img);
    }
  };
  paint();
  if (!sp.isConnected() || !navigator.onLine) return;
  try {
    const missing = uris.filter(u => u.startsWith('spotify:track:') && !metas.has(u));
    if (missing.length) {
      const got = await sp.fetchTrackMeta(missing);
      for (const m of got) metas.set(m.key, m);
      cloud.saveTracks(got.filter(m => m.artists.length).map(m => ({ uri: m.key, artists: m.artists.map(a => a.name) }))).catch(() => {});
    }
    if (run !== hydrateRun) return;
    paint();
    for (const e of artistEls) {
      const k = S.norm(e.dataset.name);
      if (ruleImg.has(k) || aMetas.has('artist:' + k)) continue;
      if (run !== hydrateRun) return;
      let found = null;
      const sample = metas.get(e.dataset.sample);
      const id = e.dataset.id || sample?.artists?.find(a => S.norm(a.name) === k)?.id;
      if (id) found = await sp.fetchArtist(id);
      else found = (await sp.searchArtists(e.dataset.name)).find(a => S.norm(a.name) === k) || null;
      const m = { key: 'artist:' + k, img: found?.img || '', id: found?.id || '', at: Date.now() };
      aMetas.set(m.key, m);
      await db.put('meta', m);
      if (m.img) $$(`.cover.artist[data-name="${CSS.escape(e.dataset.name)}"]`).forEach(x => setImg(x, m.img));
    }
  } catch (err) { console.warn('covers', err); }
}
function setImg(el, src) {
  if (el.querySelector('img')) return;
  const i = new Image();
  i.alt = '';
  i.loading = 'lazy';
  i.onload = () => el.classList.add('has-img');
  i.src = src;
  el.appendChild(i);
}

// ---------- shell ----------
const NAV = [
  { href: '#/', label: 'Обзор', icon: 'M3 12h4l3-8 4 16 3-8h4' },
  { href: '#/top', label: 'Топ', icon: 'M4 6h16M4 12h10M4 18h6' },
  { href: '#/rules', label: 'Переназначения', icon: 'M7 7h11l-3-3M17 17H6l3 3' },
  { href: '#/settings', label: 'Настройки', icon: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z' },
];
function shell(title, body, { back = false, ranges = false } = {}) {
  const route = location.hash.split('/')[1] || '';
  return `
    <header class="top">
      ${back ? `<button class="icon-btn" data-act="back" aria-label="Назад"><svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg></button>` : ''}
      <h1>${esc(title)}</h1>
    </header>
    ${ranges ? rangeChips() : ''}
    <main>${body}</main>
    <nav class="tabbar">${NAV.map(n => {
      const on = (n.href.split('/')[1] || '') === route || (route === 'artist' || route === 'track') && n.href === '#/top';
      return `<a href="${n.href}" class="${on ? 'on' : ''}"><svg viewBox="0 0 24 24"><path d="${n.icon}"/></svg><span>${n.label}</span></a>`;
    }).join('')}</nav>`;
}
function rangeChips() {
  const ys = S.years(state.plays);
  const items = S.RANGES.map(r => [r.id, r.label]).concat(ys.map(y => [y, y]));
  return `<div class="chips" role="tablist">${items.map(([id, l]) =>
    `<button role="tab" class="chip ${state.range === id ? 'on' : ''}" data-range="${id}" aria-selected="${state.range === id}">${l}</button>`).join('')}</div>`;
}

// ---------- charts ----------
function barChart(points, { label, tip, axis }) {
  const max = Math.max(1, ...points.map(p => p.v));
  const cols = points.map((p, i) => `
    <div class="col" data-tip="${esc(tip(p))}" data-i="${i}">
      <div class="bar" style="height:${p.v ? Math.max(2, (p.v / max) * 100) : 0}%"></div>
    </div>`).join('');
  const ticks = axis(points).map(([i, t]) => `<span style="left:${((i + 0.5) / points.length) * 100}%">${esc(t)}</span>`).join('');
  return `<figure class="chart" aria-label="${esc(label)}">
      <div class="plot"><div class="gridline"><span>${esc(hours(max))}</span></div>${cols}</div>
      <div class="axis">${ticks}</div>
      <div class="tip" hidden></div>
    </figure>`;
}
function wireCharts(root) {
  for (const fig of $$('.chart', root)) {
    const tipEl = $('.tip', fig);
    const show = col => {
      $$('.col.hover', fig).forEach(c => c.classList.remove('hover'));
      if (!col) { tipEl.hidden = true; return; }
      col.classList.add('hover');
      tipEl.textContent = col.dataset.tip;
      tipEl.hidden = false;
      const fr = fig.getBoundingClientRect(), cr = col.getBoundingClientRect();
      const x = cr.left - fr.left + cr.width / 2;
      tipEl.style.left = Math.min(Math.max(x, tipEl.offsetWidth / 2 + 4), fr.width - tipEl.offsetWidth / 2 - 4) + 'px';
    };
    const pick = e => show(e.target.closest('.col'));
    fig.addEventListener('pointermove', pick);
    fig.addEventListener('pointerdown', pick);
    fig.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') show(null); });
  }
}
function timelineChart(a) {
  const tl = S.timeline(a);
  const pts = tl.points.map(p => ({ ...p, v: p.ms }));
  const fmt = k => {
    if (tl.unit === 'month') return date(k + '-15', { month: 'short', year: 'numeric' });
    return date(k + 'T12:00', { day: 'numeric', month: 'short' });
  };
  const head = { day: 'По дням', week: 'По неделям', month: 'По месяцам' }[tl.unit];
  return `<section class="card"><h2>${head}</h2>${barChart(pts, {
    label: `Время прослушивания ${head.toLowerCase()}`,
    tip: p => `${tl.unit === 'week' ? 'Неделя с ' : ''}${fmt(p.k)} · ${dur(p.v)}`,
    axis: P => P.length ? [[0, fmt(P[0].k)], [Math.floor(P.length / 2), fmt(P[Math.floor(P.length / 2)].k)], [P.length - 1, fmt(P[P.length - 1].k)]] : [],
  })}</section>`;
}
function hourChart(a) {
  const pts = a.byHour.map((v, h) => ({ v, h }));
  return `<section class="card"><h2>По времени суток</h2>${barChart(pts, {
    label: 'Время прослушивания по часам',
    tip: p => `${String(p.h).padStart(2, '0')}:00–${String(p.h).padStart(2, '0')}:59 · ${dur(p.v)}`,
    axis: () => [[0, '0:00'], [6, '6:00'], [12, '12:00'], [18, '18:00'], [23, '23:00']],
  })}</section>`;
}

// ---------- rows ----------
const enc = encodeURIComponent;
function trackRow(t, i) {
  return `<a class="row" href="#/track/${enc(t.key)}">
    ${i != null ? `<span class="rank">${i + 1}</span>` : ''}
    ${cover('track', { uri: t.u }, t.t)}
    <span class="main"><b>${esc(t.t)}</b><small>${t.remapped ? '<i class="remap" title="Переназначено">↪</i> ' : ''}${esc(t.artists.join(', '))}</small></span>
    <span class="val"><b>${mins(t.ms)}</b><small>${num(t.n)}×</small></span>
  </a>`;
}
function artistRow(a, i) {
  return `<a class="row" href="#/artist/${enc(a.key)}">
    ${i != null ? `<span class="rank">${i + 1}</span>` : ''}
    ${cover('artist', { name: a.name, sample: a.sampleUri }, a.name, 'round')}
    <span class="main"><b>${esc(a.name)}</b><small>${num(a.tracks.size)} ${a.tracks.size % 10 === 1 && a.tracks.size % 100 !== 11 ? 'трек' : 'треков'}${a.remappedMs ? ` · ↪ ${mins(a.remappedMs)}` : ''}</small></span>
    <span class="val"><b>${mins(a.ms)}</b><small>${num(a.n)}×</small></span>
  </a>`;
}
function albumRow(l, i) {
  return `<div class="row">
    <span class="rank">${i + 1}</span>
    ${cover('track', { uri: l.sampleUri }, l.name)}
    <span class="main"><b>${esc(l.name)}</b><small>${esc(l.artist)}</small></span>
    <span class="val"><b>${mins(l.ms)}</b><small>${num(l.n)}×</small></span>
  </div>`;
}

// ---------- views ----------
function emptyState() {
  return `<section class="card empty">
    <h2>Пока нет данных</h2>
    <p>Чтобы появилась статистика:</p>
    <ol>
      <li><b>Подключите Spotify</b> — приложение начнёт собирать свежие прослушивания.</li>
      <li><b>Загрузите архив истории</b> — вся история за все годы из выгрузки данных Spotify.</li>
    </ol>
    <a class="btn primary" href="#/settings">Открыть настройки</a>
  </section>`;
}

function viewOverview() {
  if (!state.plays.length) return shell('Обзор', emptyState());
  const a = agg();
  const body = `
    <section class="tiles">
      <div class="tile"><small>Время</small><b>${hours(a.ms)}</b><span>${mins(a.ms)}</span></div>
      <div class="tile"><small>Прослушиваний</small><b>${num(a.count)}</b></div>
      <div class="tile"><small>Треков</small><b>${num(a.tracks.length)}</b></div>
      <div class="tile"><small>Артистов</small><b>${num(a.artists.length)}</b></div>
    </section>
    ${a.ms ? timelineChart(a) + hourChart(a) : '<p class="muted pad">За этот период прослушиваний нет.</p>'}
    <section class="card list"><div class="card-head"><h2>Топ артистов</h2><a href="#/top/artists">Все →</a></div>
      ${a.artists.slice(0, 5).map(artistRow).join('')}</section>
    <section class="card list"><div class="card-head"><h2>Топ треков</h2><a href="#/top/tracks">Все →</a></div>
      ${a.tracks.slice(0, 5).map(trackRow).join('')}</section>`;
  return shell('Обзор', body, { ranges: true });
}

function viewTop(tab) {
  if (tab) state.topTab = tab;
  if (!state.plays.length) return shell('Топ', emptyState());
  const t = state.topTab;
  const tabs = [['tracks', 'Треки'], ['artists', 'Артисты'], ['albums', 'Альбомы']];
  const body = `
    <div class="seg">${tabs.map(([id, l]) => `<a href="#/top/${id}" class="${t === id ? 'on' : ''}">${l}</a>`).join('')}</div>
    <input class="search" type="search" placeholder="Поиск" id="topSearch" value="${esc(state.topQuery || '')}">
    <section class="card list" id="topList"></section>`;
  return shell('Топ', body, { ranges: true });
}
function fillTop() {
  const el = $('#topList');
  if (!el) return;
  const a = agg();
  const q = S.norm(state.topQuery);
  const t = state.topTab;
  let rows = t === 'tracks' ? a.tracks : t === 'artists' ? a.artists : a.albums;
  const withRank = rows.map((r, i) => [r, i]);
  const hit = r => !q || S.norm(r.t || r.name).includes(q) || S.norm((r.artists || [r.artist || '']).join(' ')).includes(q) || S.norm(r.orig).includes(q);
  const shown = withRank.filter(([r]) => hit(r)).slice(0, 200);
  const fn = t === 'tracks' ? trackRow : t === 'artists' ? artistRow : albumRow;
  el.innerHTML = shown.length ? shown.map(([r, i]) => fn(r, i)).join('') : '<p class="muted pad">Ничего не найдено</p>';
  hydrate(el);
}

function viewArtist(key) {
  const a = agg();
  const all = allAgg();
  const A = all.artists.find(x => x.key === key);
  const inRange = a.artists.find(x => x.key === key);
  const uploads = state.plays.filter(p => S.norm(p.a) === key);
  const name = A?.name || uploads[0]?.a || key;
  const tracks = a.tracks.filter(t => t.artists.some(n => S.norm(n) === key));
  const artistRule = state.R.artist.get(key);
  const asTarget = state.rules.filter(r => r.targets.some(t => S.norm(t.name) === key));
  const rank = inRange ? a.artists.indexOf(inRange) + 1 : 0;

  const body = `
    <section class="hero">
      ${cover('artist', { name, sample: A?.sampleUri }, name, 'round big')}
      <div><h2>${esc(name)}</h2>
      ${rank ? `<p class="muted">#${rank} за период</p>` : ''}</div>
    </section>
    <section class="tiles">
      <div class="tile"><small>За период</small><b>${hours(inRange?.ms || 0)}</b><span>${playsTxt(inRange?.n || 0)}</span></div>
      <div class="tile"><small>За всё время</small><b>${hours(A?.ms || 0)}</b><span>${playsTxt(A?.n || 0)}</span></div>
      ${A?.remappedMs ? `<div class="tile wide"><small>Из них переназначено</small><b>${hours(A.remappedMs)}</b><span>${mins(A.remappedMs)} с неофициальных аккаунтов</span></div>` : ''}
    </section>
    ${artistRule ? `<section class="card note">Все треки с этого аккаунта засчитываются: <b>${esc(artistRule.targets.map(t => t.name).join(', '))}</b>
        <button class="btn small" data-act="edit-rule" data-id="${esc(artistRule.id)}">Изменить</button></section>` : ''}
    ${asTarget.length ? `<section class="card"><h2>Переназначено сюда</h2>${asTarget.map(ruleRow).join('')}</section>` : ''}
    <section class="card list"><h2>Треки за период</h2>${tracks.length ? tracks.slice(0, 100).map(trackRow).join('') : '<p class="muted">Нет прослушиваний за этот период</p>'}</section>
    ${uploads.length && !artistRule ? `<button class="btn ghost" data-act="remap-artist" data-name="${esc(uploads[0].a)}">↪ Неофициальный аккаунт? Засчитать все его треки другому артисту</button>` : ''}`;
  return shell(name, body, { back: true, ranges: true });
}

function viewTrack(key) {
  const ps = state.plays.filter(p => S.trackKey(p) === key);
  if (!ps.length) return shell('Трек', '<p class="muted pad">Трек не найден</p>', { back: true });
  const p0 = ps[ps.length - 1];
  const res = S.resolve(p0, state.R);
  const ms = ps.reduce((s, p) => s + p.ms, 0);
  const n = ps.filter(p => p.ms >= S.MIN_PLAY_MS).length;
  const skipped = ps.filter(p => p.sk).length;
  const tr = state.R.track.get(key);
  const ar = state.R.artist.get(S.norm(p0.a));
  const body = `
    <section class="hero">
      ${cover('track', { uri: p0.u }, res.t, 'big')}
      <div><h2>${esc(res.t)}</h2>
        <p>${res.artists.map(n => `<a href="#/artist/${enc(S.norm(n))}">${esc(n)}</a>`).join(', ')}</p>
        ${res.rule ? `<p class="muted small">↪ загружено аккаунтом <a href="#/artist/${enc(S.norm(p0.a))}">${esc(p0.a)}</a>${tr?.rename ? ` как «${esc(p0.t)}»` : ''}</p>` : ''}
        ${p0.al ? `<p class="muted small">${esc(p0.al)}</p>` : ''}
      </div>
    </section>
    <section class="tiles">
      <div class="tile"><small>Всего</small><b>${hours(ms)}</b><span>${mins(ms)}</span></div>
      <div class="tile"><small>Прослушиваний</small><b>${num(n)}</b><span>${skipped ? `пропущено ${num(skipped)}` : '&nbsp;'}</span></div>
      <div class="tile"><small>Впервые</small><b class="sm">${date(ps[0].ts)}</b></div>
      <div class="tile"><small>Последний раз</small><b class="sm">${date(p0.ts)}</b></div>
    </section>
    <section class="card actions">
      <h2>Переназначение</h2>
      ${tr ? `<p>Этот трек засчитывается: <b>${esc(tr.targets.map(t => t.name).join(', '))}</b></p>` : ar ? `<p>Засчитывается по правилу для аккаунта «${esc(p0.a)}»: <b>${esc(ar.targets.map(t => t.name).join(', '))}</b></p>` : '<p class="muted">Трек засчитывается артисту, который его загрузил.</p>'}
      <button class="btn primary" data-act="remap-track" data-key="${esc(key)}">${tr ? 'Изменить для трека' : 'Переназначить трек'}</button>
      <button class="btn" data-act="${ar ? 'edit-rule' : 'remap-artist'}" data-id="${esc(ar?.id || '')}" data-name="${esc(p0.a)}">${ar ? 'Изменить правило аккаунта' : `Все треки «${esc(p0.a)}»`}</button>
    </section>`;
  return shell('Трек', body, { back: true });
}

function ruleRow(r) {
  const what = r.kind === 'track' ? `Трек «${esc(r.label)}»${r.from ? ` <span class="muted">(${esc(r.from)})</span>` : ''}` : `Аккаунт «${esc(r.label)}»`;
  return `<div class="rule">
    <div><small>${r.kind === 'track' ? 'Трек' : 'Все треки аккаунта'}</small><p>${what}${r.rename ? ` → «${esc(r.rename)}»` : ''}</p>
      <p class="to">↪ ${r.targets.map(t => `<a href="#/artist/${enc(S.norm(t.name))}">${esc(t.name)}</a>`).join(', ')}</p></div>
    <button class="btn small" data-act="edit-rule" data-id="${esc(r.id)}">Изменить</button>
  </div>`;
}

function viewRules() {
  const rules = [...state.rules].sort((a, b) => (b.at || 0) - (a.at || 0));
  const body = `
    <section class="card">
      <h2>Найти в истории</h2>
      <p class="muted small">Найдите слитый трек или аккаунт, который его залил, и засчитайте прослушивания настоящему артисту.</p>
      <input class="search" type="search" id="ruleSearch" placeholder="Название трека или аккаунта" value="${esc(state.ruleQuery || '')}">
      <div id="ruleResults" class="list"></div>
    </section>
    <section class="card">
      <h2>Правила · ${rules.length}</h2>
      ${rules.length ? rules.map(ruleRow).join('') : '<p class="muted">Правил пока нет. Откройте трек или аккаунт и нажмите «Переназначить».</p>'}
    </section>`;
  return shell('Переназначения', body);
}
function fillRuleSearch() {
  const el = $('#ruleResults');
  if (!el) return;
  const q = S.norm(state.ruleQuery);
  if (q.length < 2) { el.innerHTML = ''; return; }
  const all = allAgg();
  const tracks = all.tracks.filter(t => S.norm(t.t).includes(q) || S.norm(t.orig).includes(q)).slice(0, 15);
  const up = uploaderNames();
  const accounts = [...up.entries()].filter(([k]) => k.includes(q)).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const names = new Map(state.plays.map(p => [S.norm(p.a), p.a]));
  el.innerHTML = (accounts.length ? `<h3>Аккаунты</h3>` + accounts.map(([k, ms]) => `<a class="row" href="#/artist/${enc(k)}">
      ${cover('artist', { name: names.get(k) }, names.get(k), 'round')}
      <span class="main"><b>${esc(names.get(k))}</b><small>${state.R.artist.has(k) ? '↪ ' + esc(state.R.artist.get(k).targets.map(t => t.name).join(', ')) : 'загруженные треки'}</small></span>
      <span class="val"><b>${mins(ms)}</b></span></a>`).join('') : '')
    + (tracks.length ? `<h3>Треки</h3>` + tracks.map(t => trackRow({ ...t, artists: t.remapped ? t.artists : [t.orig] })).join('') : '')
    || '<p class="muted">Ничего не найдено</p>';
  hydrate(el);
}

async function viewSettings() {
  const link = cloud.spotify;
  const connected = sp.isConnected();
  const who = link?.display_name || '';
  const lastSync = await db.kvGet('lastSync', 0);
  const archiveMax = await db.kvGet('archiveMax', 0);
  const hasExt = await db.kvGet('hasExtended', false);
  const n = state.plays.length;
  const body = `
    <section class="card">
      <h2>Spotify</h2>
      ${connected ? `
        <p>Подключено${who ? `: <b>${esc(who)}</b>` : ''}. Сервер забирает прослушивания каждые 15 минут, даже когда приложение закрыто.</p>
        <p class="muted small">Сервер проверял Spotify: ${link?.last_poll_at ? ago(Date.parse(link.last_poll_at)) : 'ещё не было'} · синхронизация: ${lastSync ? ago(lastSync) : 'ещё не было'}</p>
        <div class="btns"><button class="btn primary" data-act="sync">Обновить сейчас</button><button class="btn" data-act="disconnect">Отключить</button></div>
      ` : `
        ${link?.error === 'reconnect' ? '<p class="warn">Spotify отозвал доступ, фоновый сбор остановлен. Подключите заново.</p>' : ''}
        <details ${sp.clientId() ? '' : 'open'}><summary>Как получить Client ID</summary>
          <ol class="small">
            <li>Откройте <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">developer.spotify.com/dashboard</a> и войдите своим аккаунтом Spotify.</li>
            <li>Нажмите <b>Create app</b>. Название и описание любые.</li>
            <li>В <b>Redirect URIs</b> вставьте адрес ниже и нажмите <b>Add</b>.</li>
            <li>В «Which API/SDKs are you planning to use?» отметьте <b>Web API</b>, сохраните.</li>
            <li>Скопируйте <b>Client ID</b> со страницы приложения и вставьте сюда.</li>
          </ol>
        </details>
        <label class="field"><span>Redirect URI</span>
          <div class="copy"><code id="redir">${esc(sp.redirectUri())}</code><button class="btn small" data-act="copy-redir">Копировать</button></div></label>
        ${/localhost/.test(location.hostname) ? '<p class="warn small">Spotify не принимает «localhost». Откройте приложение через 127.0.0.1.</p>' : ''}
        <label class="field"><span>Client ID</span><input id="clientId" autocomplete="off" spellcheck="false" value="${esc(sp.clientId())}" placeholder="32 символа"></label>
        <button class="btn primary" data-act="connect">Подключить Spotify</button>
      `}
    </section>
    <section class="card">
      <h2>Архив истории</h2>
      <p>${n ? `В базе <b>${playsTxt(n)}</b>${archiveMax ? `, архив до <b>${date(archiveMax)}</b>` : ''}.` : 'История пока не загружена.'}</p>
      <details ${hasExt ? '' : 'open'}><summary>Как получить архив</summary>
        <ol class="small">
          <li>Откройте <a href="https://www.spotify.com/account/privacy/" target="_blank" rel="noopener">spotify.com/account/privacy</a>.</li>
          <li>Внизу отметьте <b>Extended streaming history</b> (расширенная история) и запросите данные.</li>
          <li>Подтвердите запрос в письме. Архив придёт на почту, обычно за несколько дней (до 30).</li>
          <li>Загрузите сюда zip целиком или JSON-файлы <code>Streaming_History_Audio_*.json</code>.</li>
        </ol>
      </details>
      <label class="btn primary file">Загрузить архив<input type="file" id="archive" accept=".zip,.json,application/zip,application/json" multiple hidden></label>
      <p class="muted small" id="importStatus"></p>
    </section>
    <section class="card">
      <h2>Аккаунт</h2>
      <p>Вы вошли как <b>${esc(cloud.user?.email || '')}</b>. История и правила синхронизируются между всеми устройствами, где выполнен вход.</p>
      <div class="btns"><button class="btn" data-act="signout">Выйти</button></div>
    </section>
    <section class="card">
      <h2>Резервная копия</h2>
      <p class="muted small">Всё и так хранится в облаке. Копия в файле на всякий случай.</p>
      <div class="btns">
        <button class="btn" data-act="export-rules">Скачать правила</button>
        <button class="btn" data-act="export-all">Скачать всё</button>
        <label class="btn file">Восстановить<input type="file" id="backup" accept=".json,application/json" hidden></label>
      </div>
    </section>
    <section class="card">
      <h2>Данные</h2>
      <div class="btns"><button class="btn danger" data-act="wipe">Удалить историю</button></div>
      <p class="muted small">История удалится на всех устройствах. Правила сохранятся.</p>
    </section>`;
  return shell('Настройки', body);
}

// ---------- rule editor ----------
function openEditor({ kind, key, label, from, rule }) {
  const draft = rule ? structuredClone(rule) : { id: `${kind}:${key}`, kind, key, label, from, targets: [], rename: '' };
  const dlg = document.createElement('dialog');
  dlg.className = 'sheet';
  const known = knownArtists();
  const render = () => {
    dlg.innerHTML = `
      <form method="dialog">
        <header><h2>${draft.kind === 'track' ? 'Переназначить трек' : 'Переназначить аккаунт'}</h2>
          <button class="icon-btn" value="cancel" aria-label="Закрыть"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></header>
        <p class="muted">${draft.kind === 'track'
          ? `«${esc(draft.label)}» с аккаунта «${esc(draft.from)}»`
          : `Все треки, загруженные аккаунтом «${esc(draft.label)}»`}</p>
        ${draft.kind === 'track' ? `<label class="field"><span>Своё название (необязательно)</span>
          <input id="rename" value="${esc(draft.rename || '')}" placeholder="${esc(draft.label)}"></label>` : ''}
        <div class="field"><span>Засчитывать артистам</span>
          <div class="targets">${draft.targets.map((t, i) => `<span class="tchip">${cover('artist', { name: t.name }, t.name, 'round xs')}${esc(t.name)}<button type="button" data-rm="${i}" aria-label="Убрать">×</button></span>`).join('') || '<span class="muted small">Добавьте хотя бы одного</span>'}</div>
          <input id="artistQ" placeholder="Имя артиста" autocomplete="off">
          <div id="sugg" class="sugg"></div>
        </div>
        <div class="btns end">
          ${rule ? '<button type="button" class="btn danger" data-act="del">Удалить правило</button>' : ''}
          <button type="button" class="btn primary" data-act="save" ${draft.targets.length ? '' : 'disabled'}>Сохранить</button>
        </div>
      </form>`;
    for (const c of $$('.cover.artist', dlg)) {
      const t = draft.targets.find(x => x.name === c.dataset.name);
      if (t?.img) setImg(c, t.img);
    }
    const q = $('#artistQ', dlg);
    q.addEventListener('input', () => suggest(q.value));
    q.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('.srow', dlg)?.click(); } });
  };
  const addTarget = t => {
    if (!draft.targets.some(x => S.norm(x.name) === S.norm(t.name))) draft.targets.push(t);
    const rn = $('#rename', dlg)?.value;
    if (rn != null) draft.rename = rn;
    render();
    $('#artistQ', dlg).focus();
  };
  const suggest = debounce(async text => {
    const box = $('#sugg', dlg);
    const q = S.norm(text);
    if (!q) { box.innerHTML = ''; return; }
    const local = [...known.values()].filter(a => S.norm(a.name).includes(q)).slice(0, 5);
    let remote = [];
    if (sp.isConnected()) { try { remote = await sp.searchArtists(text); } catch { /* offline */ } }
    const seen = new Set();
    const items = [];
    for (const a of remote) { seen.add(S.norm(a.name)); items.push({ ...a, src: 'Spotify' }); }
    for (const a of local) if (!seen.has(S.norm(a.name))) items.push({ ...a, src: 'из истории' });
    if (!items.some(i => S.norm(i.name) === q)) items.push({ name: text.trim(), src: 'добавить как есть' });
    box.innerHTML = items.map((a, i) => `<button type="button" class="srow" data-i="${i}">${cover('artist', { name: a.name }, a.name, 'round xs')}<b>${esc(a.name)}</b><small>${a.src}</small></button>`).join('');
    $$('.srow', box).forEach(b => {
      const a = items[+b.dataset.i];
      if (a.img) setImg($('.cover', b), a.img);
      b.addEventListener('click', () => addTarget({ name: a.name, id: a.id || '', img: a.img || '' }));
    });
  }, 250);
  dlg.addEventListener('click', async e => {
    const rm = e.target.closest('[data-rm]');
    if (rm) { draft.targets.splice(+rm.dataset.rm, 1); render(); return; }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'save') {
      const rn = $('#rename', dlg);
      if (rn) draft.rename = rn.value.trim();
      draft.at = Date.now();
      await cloud.saveRule(draft);
      // A rule keyed differently (e.g. edited kind) is a new id; nothing else to clean up.
      await reloadRules();
      dlg.close();
      toast('Правило сохранено, статистика пересчитана');
      route();
    } else if (act === 'del') {
      await cloud.deleteRule(draft.id);
      await reloadRules();
      dlg.close();
      toast('Правило удалено');
      route();
    }
  });
  dlg.addEventListener('close', () => dlg.remove());
  render();
  document.body.appendChild(dlg);
  dlg.showModal();
}

// ---------- actions ----------
async function onAction(btn) {
  const act = btn.dataset.act;
  if (act === 'back') { history.length > 1 ? history.back() : (location.hash = '#/'); return; }
  if (act === 'copy-redir') { await navigator.clipboard.writeText(sp.redirectUri()); toast('Скопировано'); return; }
  if (act === 'connect') {
    const id = $('#clientId').value.trim();
    if (!/^[0-9a-f]{32}$/i.test(id)) { toast('Client ID — это 32 символа из цифр и букв a–f'); return; }
    sp.setClientId(id);
    await sp.login();
    return;
  }
  if (act === 'disconnect') {
    if (!confirm('Отключить Spotify? Фоновый сбор прослушиваний остановится.')) return;
    await cloud.unlinkSpotify(); toast('Spotify отключён'); route(); return;
  }
  if (act === 'signout-now') { await cloud.signOut(); route(); return; }
  if (act === 'signout') {
    if (!confirm('Выйти из аккаунта? Данные на этом устройстве удалятся, в облаке останутся.')) return;
    await cloud.signOut(); await loadAll(); route(); return;
  }
  if (act === 'sync') { await syncNow(true); route(); return; }
  if (act === 'remap-track') {
    const key = btn.dataset.key;
    const p = state.plays.find(x => S.trackKey(x) === key);
    openEditor({ kind: 'track', key, label: p.t, from: p.a, rule: state.R.track.get(key) });
    return;
  }
  if (act === 'remap-artist') {
    const name = btn.dataset.name;
    openEditor({ kind: 'artist', key: S.norm(name), label: name, rule: state.R.artist.get(S.norm(name)) });
    return;
  }
  if (act === 'edit-rule') {
    const r = state.rules.find(x => x.id === btn.dataset.id);
    if (r) openEditor({ rule: r, kind: r.kind, key: r.key, label: r.label, from: r.from });
    return;
  }
  if (act === 'export-rules' || act === 'export-all') {
    const data = { app: 'spins', v: 1, at: new Date().toISOString(), rules: state.rules };
    if (act === 'export-all') data.plays = state.plays;
    download(`spins-${act === 'export-all' ? 'backup' : 'rules'}-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data));
    return;
  }
  if (act === 'wipe') {
    if (!confirm('Удалить всю историю прослушиваний на всех устройствах? Правила останутся. Отменить нельзя.')) return;
    try { await cloud.wipe(); } catch (e) { toast('Не удалось: ' + e.message, 4000); return; }
    await cloud.pull();
    await loadAll();
    toast('История удалена');
    route();
  }
}
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function onFile(input) {
  const files = [...input.files];
  input.value = '';
  if (!files.length) return;
  if (input.id === 'archive') {
    const st = $('#importStatus');
    try {
      const hadExt = await db.kvGet('hasExtended', false);
      const r = await parseFiles(files, hadExt, m => { st.textContent = m; });
      const before = state.plays.length;
      await cloud.uploadPlays(r.plays, m => { st.textContent = m; });
      await cloud.setArchive(r.max, r.extended);
      st.textContent = 'Синхронизирую…';
      await cloud.pull(m => { st.textContent = m; });
      await loadAll();
      st.textContent = '';
      toast(`Готово: прочитано ${num(r.plays.length)}, в статистике ${num(state.plays.length)} (было ${num(before)})`, 4000);
      route();
    } catch (e) { st.textContent = e.message; toast(e.message, 4000); }
  } else if (input.id === 'backup') {
    try {
      const data = JSON.parse(await files[0].text());
      if (data.app !== 'spins') throw new Error('Это не резервная копия Spins');
      for (const r of data.rules || []) await cloud.saveRule(r);
      if (data.plays) await cloud.uploadPlays(data.plays, m => toast(m));
      await cloud.pull();
      await loadAll();
      toast(`Восстановлено: ${data.rules?.length || 0} правил${data.plays ? `, ${num(data.plays.length)} прослушиваний` : ''}`);
      route();
    } catch (e) { toast(e.message, 4000); }
  }
}

// Pull from the cloud (and, with Spotify linked, ask the server to poll Spotify first).
let syncing = false;
const rulesSig = () => state.rules.map(r => r.id + (r.at || '')).sort().join();
async function syncNow(loud = false) {
  if (!cloud.user || !cloud.approved || syncing || !navigator.onLine) return 0;
  syncing = true;
  try {
    if (cloud.spotify) {
      const j = await cloud.serverSync();
      if (j.error && loud) toast(j.error === 'reconnect' ? 'Spotify отозвал доступ — переподключите в настройках' : 'Сервер: ' + j.error, 4000);
    }
    const sig = rulesSig(), before = state.plays.length, credits = state.credits.size;
    await cloud.pull();
    await loadAll();
    const added = state.plays.length - before;
    if (loud) toast(added ? `Добавлено ${num(added)} прослушиваний` : 'Новых прослушиваний нет');
    return added || (sig !== rulesSig() || credits !== state.credits.size ? 1 : 0);
  } catch (e) {
    if (loud) toast('Не удалось обновить: ' + e.message, 4000);
    console.warn(e);
    return 0;
  } finally { syncing = false; }
}

function viewLogin(err = '') {
  return `<div class="gate">
    <img src="icons/icon.svg" alt="" width="72" height="72">
    <h1>Spins</h1>
    <p class="muted">Войдите аккаунтом Woody: история и правила будут на всех ваших устройствах.</p>
    <form id="login" class="card">
      <label class="field"><span>Почта</span><input name="email" type="email" autocomplete="username" required></label>
      <label class="field"><span>Пароль</span><input name="password" type="password" autocomplete="current-password" required></label>
      ${err ? `<p class="warn small">${esc(err)}</p>` : ''}
      <button class="btn primary">Войти</button>
    </form>
    <p class="muted small">Нет аккаунта? Зарегистрируйтесь в Woody (mywoody.netlify.app) — после одобрения он подойдёт и здесь.</p>
  </div>`;
}
function viewPending() {
  return `<div class="gate"><h1>Нет доступа</h1>
    <p class="muted">Аккаунт <b>${esc(cloud.user.email)}</b> ещё не одобрен в Woody.</p>
    <button class="btn" data-act="signout-now">Выйти</button></div>`;
}

// ---------- router ----------
async function route() {
  if (!cloud.user) { app.innerHTML = viewLogin(state.loginError); return; }
  if (cloud.approved === false) { app.innerHTML = viewPending(); return; }
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  const [r, arg] = [parts[0], decodeURIComponent(parts.slice(1).join('/'))];
  let html;
  if (r === 'top') html = viewTop(arg || null);
  else if (r === 'artist') html = viewArtist(arg);
  else if (r === 'track') html = viewTrack(arg);
  else if (r === 'rules') html = viewRules();
  else if (r === 'settings') html = await viewSettings();
  else html = viewOverview();
  app.innerHTML = html;
  if (r === 'top') {
    fillTop();
    $('#topSearch')?.addEventListener('input', debounce(e => { state.topQuery = e.target.value; fillTop(); }, 150));
  }
  if (r === 'rules') {
    fillRuleSearch();
    $('#ruleSearch').addEventListener('input', debounce(e => { state.ruleQuery = e.target.value; fillRuleSearch(); }, 150));
  }
  wireCharts(app);
  hydrate(app);
}

// The period row scrolls sideways with the mouse too: plain wheel and click-and-drag (touch scrolls natively).
let chipDrag = null, chipDragged = false;
addEventListener('wheel', e => {
  const row = e.target.closest?.('.chips');
  if (!row || e.shiftKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
  const max = row.scrollWidth - row.clientWidth;
  if (max <= 0 || (e.deltaY < 0 && row.scrollLeft <= 0) || (e.deltaY > 0 && row.scrollLeft >= max - 1)) return;
  row.scrollLeft += e.deltaY;
  e.preventDefault();
}, { passive: false });
app.addEventListener('pointerdown', e => {
  const row = e.target.closest('.chips');
  if (!row || e.pointerType !== 'mouse' || e.button !== 0) return;
  chipDrag = { row, x: e.clientX, left: row.scrollLeft };
  chipDragged = false;
});
addEventListener('pointermove', e => {
  if (!chipDrag) return;
  const dx = e.clientX - chipDrag.x;
  if (!chipDragged && Math.abs(dx) < 5) return;
  chipDragged = true;
  chipDrag.row.classList.add('dragging');
  chipDrag.row.scrollLeft = chipDrag.left - dx;
});
addEventListener('pointerup', () => {
  if (!chipDrag) return;
  chipDrag.row.classList.remove('dragging');
  chipDrag = null;
});
// A drag must not also pick the period under the mouse.
app.addEventListener('click', e => {
  if (chipDragged && e.target.closest('.chips')) { e.stopPropagation(); e.preventDefault(); }
  chipDragged = false;
}, true);

app.addEventListener('click', e => {
  const chip = e.target.closest('[data-range]');
  if (chip) {
    state.range = chip.dataset.range;
    localStorage.setItem('spins.range', state.range);
    const y = scrollY, left = chip.parentElement.scrollLeft;
    route().then(() => { scrollTo(0, y); const row = $('.chips', app); if (row) row.scrollLeft = left; });
    return;
  }
  const btn = e.target.closest('[data-act]');
  if (btn) { e.preventDefault(); onAction(btn); }
});
app.addEventListener('change', e => { if (e.target.type === 'file') onFile(e.target); });
addEventListener('hashchange', () => { route(); scrollTo(0, 0); });

async function maybeSync(force = false) {
  if (document.visibilityState !== 'visible' || document.querySelector('dialog[open]')) return;
  const last = await db.kvGet('lastSync', 0);
  if (!force && Date.now() - last < 60000) return;
  const changed = await syncNow();
  const typing = document.activeElement?.matches('input');
  if (changed && !typing) { const y = scrollY; await route(); scrollTo(0, y); }
}
document.addEventListener('visibilitychange', () => maybeSync());
setInterval(() => maybeSync(), 60000);
addEventListener('online', () => maybeSync(true));

app.addEventListener('submit', async e => {
  if (e.target.id !== 'login') return;
  e.preventDefault();
  const f = new FormData(e.target);
  const btn = e.target.querySelector('button');
  btn.disabled = true; btn.textContent = 'Вхожу…';
  try {
    await cloud.signIn(String(f.get('email')).trim(), String(f.get('password')));
    state.loginError = '';
    await route();
    if (cloud.approved) { toast('Загружаю данные…'); await syncNow(); await route(); }
  } catch (err) {
    state.loginError = err.message;
    await route();
  }
});

(async function start() {
  app.innerHTML = '<p class="muted pad">Загрузка…</p>';
  await loadAll();
  try { await cloud.init(); } catch (e) { toast(e.message, 4000); }
  cloud.spotify = cloud.spotify || await db.kvGet('cloud.spotify', null);
  if (cloud.user && cloud.approved) {
    const cb = await sp.handleCallback().catch(e => ({ error: e.message }));
    if (cb?.ok) { toast('Spotify подключён'); location.hash = '#/settings'; }
    else if (cb?.error) { toast('Не удалось подключить Spotify: ' + cb.error, 6000); location.hash = '#/settings'; }
  }
  await route();
  maybeSync(true);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
})();
