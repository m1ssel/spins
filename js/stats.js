// Aggregation over plays with artist remap rules applied.
// Rule: { id, kind: 'track'|'artist', key, label, from, targets: [{ name, id?, img? }], rename? }
//   track rule  — key = trackKey(play); credits that track to targets (optionally renames it)
//   artist rule — key = lowercased uploader name; credits everything from that account to targets
// Every target artist gets the full listening time (a feat counts for both).

export const MIN_PLAY_MS = 30000; // a "play" counts from 30 s, minutes count everything
export const norm = s => (s || '').trim().toLowerCase();
export const trackKey = p => p.u || `${norm(p.t)}::${norm(p.a)}`;
export const albumKey = (al, a) => `${norm(al)}::${norm(a)}`;

// credits: Map(track uri → every artist credited on it). The archive only names one artist per play,
// so feats come from this map (filled from Spotify track data); without an entry the play's own artist counts.
export function compileRules(rules, credits = new Map()) {
  const track = new Map(), artist = new Map();
  for (const r of rules) (r.kind === 'track' ? track : artist).set(r.key, r);
  return { track, artist, list: rules, credits };
}

// Effective title/artists of a play after rules.
export function resolve(p, R) {
  const tr = R.track.get(trackKey(p));
  if (tr) return { t: tr.rename || p.t, artists: tr.targets.map(x => x.name), rule: tr };
  const base = (p.u && R.credits.get(p.u)) || [p.a];
  let rule = null;
  const out = [];
  for (const n of base) {
    const ar = R.artist.get(norm(n));
    if (ar) { rule = rule || ar; out.push(...ar.targets.map(x => x.name)); } else out.push(n);
  }
  // The uploader account (album artist in the archive) may not be among the credited artists.
  if (!rule) {
    const up = R.artist.get(norm(p.a));
    if (up) return { t: p.t, artists: up.targets.map(x => x.name), rule: up };
  }
  const seen = new Set();
  return { t: p.t, artists: out.filter(n => !seen.has(norm(n)) && seen.add(norm(n))), rule };
}

const DAY = 86400000;
export const RANGES = [
  { id: '4w', label: '4 недели', days: 28 },
  { id: '6m', label: '6 месяцев', days: 182 },
  { id: '1y', label: 'Год', days: 365 },
  { id: 'all', label: 'Всё время' },
];

export function rangeBounds(id, plays) {
  const now = Date.now();
  if (/^\d{4}$/.test(id)) return [Date.UTC(+id, 0, 1), Date.UTC(+id + 1, 0, 1)];
  const r = RANGES.find(x => x.id === id) || RANGES[0];
  if (!r.days) return [plays.length ? plays[0].ts : 0, now + 1];
  return [now - r.days * DAY, now + 1];
}

export function years(plays) {
  const s = new Set(plays.map(p => new Date(p.ts).getFullYear()));
  return [...s].sort((a, b) => b - a).map(String);
}

// plays must be sorted by ts ascending.
export function aggregate(plays, R, from, to) {
  const tracks = new Map(), artists = new Map(), albums = new Map();
  const byDay = new Map(), byHour = new Array(24).fill(0);
  let ms = 0, count = 0;
  const cache = new Map();
  let lo = lowerBound(plays, from);
  for (let i = lo; i < plays.length && plays[i].ts < to; i++) {
    const p = plays[i];
    const tk = trackKey(p);
    let res = cache.get(tk);
    if (!res) { res = resolve(p, R); cache.set(tk, res); }
    const isPlay = p.ms >= MIN_PLAY_MS ? 1 : 0;
    ms += p.ms; count += isPlay;
    const d = new Date(p.ts);
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    byDay.set(day, (byDay.get(day) || 0) + p.ms);
    byHour[d.getHours()] += p.ms;

    let T = tracks.get(tk);
    if (!T) tracks.set(tk, T = { key: tk, t: res.t, artists: res.artists, orig: p.a, u: p.u, al: p.al, ms: 0, n: 0, first: p.ts, last: p.ts, remapped: !!res.rule });
    T.ms += p.ms; T.n += isPlay; T.last = p.ts;

    for (const name of res.artists) {
      const k = norm(name);
      let A = artists.get(k);
      if (!A) artists.set(k, A = { key: k, name, ms: 0, n: 0, tracks: new Set(), sampleUri: '', remappedMs: 0 });
      A.ms += p.ms; A.n += isPlay; A.tracks.add(tk);
      if (res.rule) A.remappedMs += p.ms;
      else if (!A.sampleUri && p.u) A.sampleUri = p.u;
    }
    if (p.al) {
      const ak = albumKey(p.al, p.a);
      let L = albums.get(ak);
      if (!L) albums.set(ak, L = { key: ak, name: p.al, artist: res.artists[0], ms: 0, n: 0, sampleUri: p.u });
      L.ms += p.ms; L.n += isPlay;
    }
  }
  const sort = m => [...m.values()].sort((a, b) => b.ms - a.ms);
  return { ms, count, tracks: sort(tracks), artists: sort(artists), albums: sort(albums), byDay, byHour, from, to };
}

export function lowerBound(plays, ts) {
  let lo = 0, hi = plays.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (plays[m].ts < ts) lo = m + 1; else hi = m; }
  return lo;
}

// Buckets for the timeline chart: days for short ranges, weeks for a year, months beyond.
export function timeline(agg) {
  const span = (agg.to - agg.from) / DAY;
  const unit = span <= 45 ? 'day' : span <= 400 ? 'week' : 'month';
  const buckets = new Map();
  const start = new Date(agg.from); start.setHours(0, 0, 0, 0);
  const end = Math.min(agg.to, Date.now());
  const keyOf = d => {
    if (unit === 'day') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (unit === 'month') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    const m = new Date(d); m.setDate(m.getDate() - ((m.getDay() + 6) % 7));
    return `${m.getFullYear()}-${pad(m.getMonth() + 1)}-${pad(m.getDate())}`;
  };
  for (let t = start.getTime(); t < end; t += DAY) buckets.set(keyOf(new Date(t)), 0);
  for (const [day, ms] of agg.byDay) {
    const k = keyOf(new Date(day + 'T12:00:00'));
    buckets.set(k, (buckets.get(k) || 0) + ms);
  }
  return { unit, points: [...buckets.entries()].sort().map(([k, ms]) => ({ k, ms })) };
}

const pad = n => String(n).padStart(2, '0');
