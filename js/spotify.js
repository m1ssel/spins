// Spotify Web API: PKCE login (no client secret needed) and API calls for covers / artist search.
// After login the tokens are handed to the cloud (spins_spotify); from then on the server owns them:
// it polls recently-played every 15 minutes and gives the app fresh access tokens (cloud.accessToken).
import * as db from './db.js';
import { cloud } from './cloud.js';

const AUTH_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';
const SCOPES = 'user-read-recently-played user-top-read user-read-currently-playing';
const LS = { client: 'spins.clientId', verifier: 'spins.pkce', state: 'spins.state' };

export const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
export const clientId = () => localStorage.getItem(LS.client) || cloud.spotify?.client_id || '';
export const setClientId = id => localStorage.setItem(LS.client, id.trim());
export const isConnected = () => !!cloud.spotify && cloud.spotify.error !== 'reconnect';

const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function randomString(n) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const a = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(a, x => chars[x % chars.length]).join('');
}

export async function login() {
  if (!clientId()) throw new Error('Сначала вставьте Client ID');
  const verifier = randomString(64);
  const state = randomString(16);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  localStorage.setItem(LS.verifier, verifier);
  localStorage.setItem(LS.state, state);
  const p = new URLSearchParams({
    client_id: clientId(), response_type: 'code', redirect_uri: redirectUri(), scope: SCOPES,
    code_challenge_method: 'S256', code_challenge: challenge, state,
  });
  location.href = `${AUTH_URL}?${p}`;
}

// Called on startup: finishes the login if Spotify redirected back with ?code=, and links the account in the cloud.
export async function handleCallback() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return null;
  history.replaceState(null, '', redirectUri() + location.hash);
  if (q.get('error')) return { error: q.get('error') };
  if (q.get('state') !== localStorage.getItem(LS.state)) return { error: 'state mismatch' };
  const body = new URLSearchParams({
    client_id: clientId(), grant_type: 'authorization_code', code: q.get('code'),
    redirect_uri: redirectUri(), code_verifier: localStorage.getItem(LS.verifier) || '',
  });
  const r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const j = await r.json();
  if (!r.ok) return { error: j.error_description || j.error || r.status };
  localStorage.removeItem(LS.verifier);
  let displayName = '';
  try {
    const me = await fetch(API + '/me', { headers: { Authorization: `Bearer ${j.access_token}` } });
    if (me.ok) displayName = (await me.json()).display_name || '';
    else if (me.status === 403) return { error: 'Spotify не пускает этот аккаунт в приложение. Добавьте его в User Management на странице приложения в Spotify Dashboard.' };
  } catch { /* name is optional */ }
  await cloud.linkSpotify({ clientId: clientId(), refreshToken: j.refresh_token, accessToken: j.access_token, expiresIn: j.expires_in, displayName });
  return { ok: true };
}

export async function api(path, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const tok = await cloud.accessToken();
    const r = await fetch(path.startsWith('http') ? path : API + path, { headers: { Authorization: `Bearer ${tok}` } });
    if (r.status === 401) { cloud.token = null; continue; }
    if (r.status === 429) {
      const wait = (Number(r.headers.get('Retry-After')) || 2) * 1000;
      if (wait > 10000) { const e = new Error('Spotify временно ограничил запросы'); e.status = 429; throw e; }
      await new Promise(s => setTimeout(s, wait));
      continue;
    }
    if (!r.ok) { const e = new Error(`Spotify ${r.status}`); e.status = r.status; throw e; }
    return r.status === 204 ? null : r.json();
  }
  throw new Error('Spotify: слишком много попыток');
}

const trackMeta = t => ({
  key: t.uri, img: pickImg(t.album?.images), artists: t.artists.map(a => ({ id: a.id, name: a.name })), dur: t.duration_ms, at: Date.now(),
});
const pickImg = imgs => (imgs && imgs.length ? (imgs.find(i => i.width && i.width <= 320) || imgs[0]).url : '');

// Covers for track URIs. Batch endpoint first; some app tiers lose it, so fall back to one-by-one.
export async function fetchTrackMeta(uris) {
  const ids = uris.map(u => u.split(':')[2]).filter(Boolean);
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    try {
      const j = await api(`/tracks?ids=${chunk.join(',')}`);
      for (const t of j.tracks || []) if (t) out.push(trackMeta(t));
    } catch (e) {
      if (e.status !== 403 && e.status !== 404 && e.status !== 400) throw e;
      for (const id of chunk) {
        try { out.push(trackMeta(await api(`/tracks/${id}`))); } catch { out.push({ key: `spotify:track:${id}`, img: '', artists: [], at: Date.now() }); }
      }
    }
  }
  if (out.length) await db.putMany('meta', out);
  return out;
}

export async function fetchArtist(id) {
  const a = await api(`/artists/${id}`);
  return { id: a.id, name: a.name, img: pickImg(a.images) };
}

export async function searchArtists(q) {
  const j = await api(`/search?type=artist&limit=8&q=${encodeURIComponent(q)}`);
  return (j.artists?.items || []).map(a => ({ id: a.id, name: a.name, img: pickImg(a.images) }));
}
