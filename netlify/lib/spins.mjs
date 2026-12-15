// Shared server code for the Netlify functions: talks to Supabase with the service role key
// (env SUPABASE_SERVICE_ROLE_KEY, set in Netlify → Site configuration → Environment variables)
// and to Spotify with each user's refresh token.
import { SUPABASE } from '../../js/config.js';

const SR = () => {
  const k = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!k) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set in Netlify');
  return k;
};
// Legacy keys are JWTs and go in both headers; new sb_secret_ keys only in apikey.
const srHeaders = (extra = {}) => {
  const k = SR();
  return { apikey: k, ...(k.startsWith('eyJ') ? { Authorization: `Bearer ${k}` } : {}), 'Content-Type': 'application/json', ...extra };
};

export async function rest(path, { method = 'GET', body, prefer } = {}) {
  const r = await fetch(`${SUPABASE.url}/rest/v1/${path}`, {
    method, headers: srHeaders(prefer ? { Prefer: prefer } : {}), body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
  return r.status === 204 || method !== 'GET' && !prefer?.includes('representation') ? null : r.json();
}

// The signed-in Spins user behind a request (Authorization: Bearer <supabase access token>).
export async function userFromRequest(req) {
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const r = await fetch(`${SUPABASE.url}/auth/v1/user`, { headers: { apikey: SUPABASE.key, Authorization: auth } });
  if (!r.ok) return null;
  return r.json();
}

export const getAccount = async userId =>
  (await rest(`spins_spotify?user_id=eq.${userId}&select=*`))[0] || null;
export const allAccounts = () => rest(`spins_spotify?select=*&or=(error.is.null,error.neq.reconnect)`);
const patchAccount = (userId, body) => rest(`spins_spotify?user_id=eq.${userId}`, { method: 'PATCH', body });

// Valid access token for an account, refreshing (and storing the rotated refresh token) when needed.
export async function accessToken(acc, force = false) {
  if (!force && acc.access_token && Date.parse(acc.expires_at) > Date.now() + 5 * 60000) return acc.access_token;
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: acc.refresh_token, client_id: acc.client_id }),
  });
  const j = await r.json();
  if (!r.ok) {
    // Another run may have just rotated the token: take what it stored before giving up.
    const fresh = await getAccount(acc.user_id);
    if (fresh && fresh.refresh_token !== acc.refresh_token && Date.parse(fresh.expires_at) > Date.now()) {
      Object.assign(acc, fresh);
      return fresh.access_token;
    }
    const error = j.error === 'invalid_grant' ? 'reconnect' : `refresh: ${j.error || r.status}`;
    await patchAccount(acc.user_id, { error });
    throw new Error(error);
  }
  const upd = {
    access_token: j.access_token, expires_at: new Date(Date.now() + j.expires_in * 1000).toISOString(),
    ...(j.refresh_token ? { refresh_token: j.refresh_token } : {}), error: null,
  };
  await patchAccount(acc.user_id, upd);
  Object.assign(acc, upd);
  return j.access_token;
}

async function spotify(acc, url) {
  for (let i = 0; i < 3; i++) {
    const tok = await accessToken(acc, i > 0);
    const r = await fetch(url, { headers: { Authorization: `Bearer ${tok}` } });
    if (r.status === 401) continue;
    if (r.status === 429) {
      const wait = (Number(r.headers.get('Retry-After')) || 2) * 1000;
      if (wait > 10000) throw new Error(`Spotify rate limited for ${Math.round(wait / 1000)}s`);
      await new Promise(s => setTimeout(s, wait));
      continue;
    }
    if (!r.ok) throw new Error(`Spotify ${r.status}`);
    return r.json();
  }
  throw new Error('Spotify: too many retries');
}

// Collect everything played since the last poll (paged, oldest first) into spins_plays.
export async function poll(acc) {
  const rows = [], tracks = new Map();
  let after = acc.last_played_at || 0;
  let newest = after;
  for (let page = 0; page < 10; page++) {
    const j = await spotify(acc, `https://api.spotify.com/v1/me/player/recently-played?limit=50${after ? `&after=${after}` : ''}`);
    const items = j.items || [];
    for (const it of items) {
      const t = it.track;
      if (!t || t.type !== 'track') continue;
      const ts = Date.parse(it.played_at);
      if (ts <= (acc.last_played_at || 0)) continue;
      newest = Math.max(newest, ts);
      rows.push({
        user_id: acc.user_id, id: `${ts}|${t.uri}`, ts, ms: t.duration_ms, t: t.name, a: t.artists?.[0]?.name || '?',
        al: t.album?.name || '', u: t.uri, s: 'api', sk: 0,
      });
      if (t.artists?.length) tracks.set(t.uri, { uri: t.uri, artists: t.artists.map(a => a.name) });
    }
    const next = Number(j.cursors?.after);
    if (!after || items.length < 50 || !next || next <= after) break; // first ever poll: just the last 50
    after = next;
  }
  if (rows.length) await rest('spins_plays?on_conflict=user_id,id', { method: 'POST', body: rows, prefer: 'resolution=ignore-duplicates,return=minimal' });
  await saveTracks([...tracks.values()]);
  await patchAccount(acc.user_id, { last_played_at: newest, last_poll_at: new Date().toISOString() });
  acc.last_played_at = newest;
  return rows.length;
}

const saveTracks = rows => rows.length
  ? rest('spins_tracks?on_conflict=uri', { method: 'POST', body: rows, prefer: 'resolution=ignore-duplicates,return=minimal' })
  : null;

// The archive names one artist per play. Look up every credited artist of the tracks in a user's history,
// a slice per run within the time budget; stops early when Spotify rate-limits (the next run continues).
// Spotify's limits for apps in development mode are tight and a breach can block an endpoint for a day,
// so this goes slowly: a few requests per run, and nothing at all while a block is in force.
const ENRICH_REQUESTS = 3;
export async function enrich(acc, budgetMs) {
  if (acc.limited_until && Date.parse(acc.limited_until) > Date.now()) return { done: 0, left: -1, batch: true, stopped: `blocked until ${acc.limited_until}` };
  const deadline = Date.now() + budgetMs;
  let requests = 0;
  const missing = await rest('rpc/spins_missing_tracks', { method: 'POST', body: { p_user: acc.user_id, p_limit: 2000 }, prefer: 'return=representation' });
  const uris = missing.map(x => (typeof x === 'string' ? x : Object.values(x)[0]));
  let done = 0, batch = acc.noBatch ? false : true;
  let stopped = '';
  const get = async url => {
    requests++;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${await accessToken(acc)}` } });
    if (r.status !== 429) return r;
    // Stop at the first rate limit; a long one is remembered so no run touches Spotify until it ends.
    const wait = (Number(r.headers.get('Retry-After')) || 60) * 1000;
    if (wait > 60000) await patchAccount(acc.user_id, { limited_until: new Date(Date.now() + wait).toISOString() });
    const e = new Error(`rate limited for ${Math.round(wait / 1000)}s`); e.limited = true; throw e;
  };
  const toRow = t => ({ uri: t.uri, artists: (t.artists || []).map(a => a.name) });
  try {
    for (let i = 0; i < uris.length && Date.now() < deadline && requests < (batch ? ENRICH_REQUESTS : ENRICH_REQUESTS * 10); ) {
      if (batch) {
        const chunk = uris.slice(i, i + 50);
        const r = await get(`https://api.spotify.com/v1/tracks?ids=${chunk.map(u => u.split(':')[2]).join(',')}`);
        if (r.ok) {
          const j = await r.json();
          // Unknown tracks come back as null: remember them with no artists so they are not asked again.
          await saveTracks(chunk.map((u, k) => (j.tracks?.[k] ? toRow(j.tracks[k]) : { uri: u, artists: [] })));
          done += chunk.length; i += chunk.length;
          continue;
        }
        if (r.status === 400 || r.status === 403 || r.status === 404) { batch = false; acc.noBatch = true; continue; }
        throw new Error(`Spotify ${r.status}`);
      }
      // One by one, a few at a time (some app tiers have no batch endpoint).
      const chunk = uris.slice(i, i + 2);
      const rows = await Promise.all(chunk.map(async u => {
        const r = await get(`https://api.spotify.com/v1/tracks/${u.split(':')[2]}`);
        if (r.ok) return toRow(await r.json());
        if (r.status === 400 || r.status === 404) return { uri: u, artists: [] };
        throw new Error(`Spotify ${r.status}`);
      }));
      await saveTracks(rows);
      done += chunk.length; i += chunk.length;
    }
  } catch (e) {
    if (!e.limited) throw e;
    stopped = e.message;
  }
  return { done, left: uris.length - done, batch, stopped };
}

export const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});
