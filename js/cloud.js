// Sync through Supabase (see supabase.sql). The local IndexedDB is a cache of the cloud:
// plays and rules are pulled incrementally by seq; rule edits go to an outbox and are pushed;
// the background poller (Netlify function) adds Spotify plays even when the app is closed.
import * as db from './db.js';
import { SUPABASE } from './config.js';

const SUPABASE_JS = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js';
const PAGE = 1000;

function loadScript(src) {
  return new Promise((res, rej) => {
    if (window.supabase) return res();
    const s = document.createElement('script');
    s.src = src; s.async = true; s.crossOrigin = 'anonymous';
    s.onload = res; s.onerror = () => rej(new Error('Не удалось загрузить Supabase (нет сети?)'));
    document.head.append(s);
  });
}

export const cloud = {
  client: null, user: null, approved: null, spotify: null, token: null,

  async init() {
    await loadScript(SUPABASE_JS);
    this.client = window.supabase.createClient(SUPABASE.url, SUPABASE.key, {
      auth: { persistSession: true, autoRefreshToken: true, storageKey: 'spins.auth' },
    });
    const { data } = await this.client.auth.getSession();
    this.user = data.session?.user || null;
    if (this.user) await this.afterLogin();
    return this.user;
  },

  async signIn(email, password) {
    const { data, error } = await this.client.auth.signInWithPassword({ email, password });
    if (error) throw new Error(error.message === 'Invalid login credentials' ? 'Неверная почта или пароль' : error.message);
    this.user = data.user;
    await this.afterLogin();
  },

  async signOut() {
    await this.client.auth.signOut();
    this.user = null; this.approved = null; this.spotify = null; this.token = null;
    await clearLocal();
    await db.kvSet('cloud.user', null);
  },

  async afterLogin() {
    // Another account was used on this device before: its cache must go.
    const prev = await db.kvGet('cloud.user', null);
    if (prev && prev !== this.user.id) await clearLocal();
    await db.kvSet('cloud.user', this.user.id);
    try {
      const { data, error } = await this.client.rpc('woody_is_approved');
      if (error) throw error;
      this.approved = !!data;
      await db.kvSet('cloud.approved', this.approved);
    } catch {
      this.approved = await db.kvGet('cloud.approved', null); // offline: remember the last answer
    }
  },

  // Pull everything new. Returns how many plays arrived.
  async pull(onProgress) {
    await this.pushRules();
    // state: archive range + wipe epoch
    const { data: st } = await this.client.from('spins_state').select('*').maybeSingle();
    const epoch = st?.epoch || 0;
    if (epoch !== await db.kvGet('cloud.epoch', 0)) {
      await db.clear('plays');
      await db.kvSet('cloud.playSeq', 0);
      await db.kvSet('cloud.epoch', epoch);
    }
    await db.kvSet('archiveMax', st?.archive_max || 0);
    await db.kvSet('hasExtended', !!st?.has_extended);

    let seq = await db.kvGet('cloud.playSeq', 0), added = 0;
    for (;;) {
      const { data, error } = await this.client.from('spins_plays').select('id,ts,ms,t,a,al,u,s,sk,seq')
        .gt('seq', seq).order('seq').limit(PAGE);
      if (error) throw error;
      if (!data.length) break;
      seq = data[data.length - 1].seq;
      await db.putMany('plays', data.map(({ seq: _, ...p }) => p));
      await db.kvSet('cloud.playSeq', seq);
      added += data.length;
      if (added > PAGE) onProgress?.(`Загружаю историю… ${added.toLocaleString('ru')}`);
      if (data.length < PAGE) break;
    }

    let rseq = await db.kvGet('cloud.ruleSeq', 0);
    for (;;) {
      const { data, error } = await this.client.from('spins_rules').select('id,data,deleted,seq').gt('seq', rseq).order('seq').limit(PAGE);
      if (error) throw error;
      if (!data.length) break;
      const outbox = await db.kvGet('cloud.outbox', {});
      for (const r of data) {
        if (outbox[r.id]) continue; // local edit not pushed yet wins
        if (r.deleted) await db.del('rules', r.id); else await db.put('rules', r.data);
      }
      rseq = data[data.length - 1].seq;
      await db.kvSet('cloud.ruleSeq', rseq);
      if (data.length < PAGE) break;
    }
    // Credited artists of tracks (shared by everyone, filled by the server from Spotify).
    let tseq = await db.kvGet('cloud.trackSeq', 0);
    for (;;) {
      const { data, error } = await this.client.from('spins_tracks').select('uri,artists,seq').gt('seq', tseq).order('seq').limit(PAGE);
      if (error) throw error;
      if (!data.length) break;
      await db.putMany('tracks', data.map(({ seq: _, ...t }) => t));
      tseq = data[data.length - 1].seq;
      await db.kvSet('cloud.trackSeq', tseq);
      if (data.length < PAGE) break;
    }
    await this.loadSpotify();
    await db.kvSet('lastSync', Date.now());
    return added;
  },

  async saveRule(rule) {
    await db.put('rules', rule);
    await queue(rule.id, { data: rule, deleted: false });
    this.pushRules().catch(() => {});
  },
  async deleteRule(id) {
    await db.del('rules', id);
    await queue(id, { data: null, deleted: true });
    this.pushRules().catch(() => {});
  },
  async pushRules() {
    const outbox = await db.kvGet('cloud.outbox', {});
    const ids = Object.keys(outbox);
    if (!ids.length) return;
    const rows = ids.map(id => ({ user_id: this.user.id, id, data: outbox[id].data, deleted: outbox[id].deleted }));
    const { error } = await this.client.from('spins_rules').upsert(rows, { onConflict: 'user_id,id' });
    if (error) throw error;
    const now = await db.kvGet('cloud.outbox', {});
    for (const id of ids) if (now[id] === outbox[id] || JSON.stringify(now[id]) === JSON.stringify(outbox[id])) delete now[id];
    await db.kvSet('cloud.outbox', now);
  },

  // Track artists the app looked up itself (for covers): share them so nobody fetches them again.
  async saveTracks(rows) {
    if (!rows.length) return;
    await db.putMany('tracks', rows);
    const { error } = await this.client.from('spins_tracks').upsert(rows, { onConflict: 'uri', ignoreDuplicates: true });
    if (error) throw error;
  },

  // Archive import goes straight to the cloud; the following pull brings it into the local cache.
  async uploadPlays(plays, onProgress) {
    const uid = this.user.id;
    let done = 0;
    const chunks = [];
    for (let i = 0; i < plays.length; i += PAGE) chunks.push(plays.slice(i, i + PAGE));
    const worker = async () => {
      while (chunks.length) {
        const chunk = chunks.shift();
        const rows = chunk.map(p => ({ user_id: uid, id: p.id, ts: p.ts, ms: p.ms, t: p.t, a: p.a, al: p.al || '', u: p.u || '', s: p.s, sk: p.sk || 0 }));
        for (let attempt = 0; ; attempt++) {
          const { error } = await this.client.from('spins_plays').upsert(rows, { onConflict: 'user_id,id', ignoreDuplicates: true });
          if (!error) break;
          if (attempt >= 2) throw new Error('Не удалось загрузить в облако: ' + error.message);
          await new Promise(r => setTimeout(r, 1500));
        }
        done += chunk.length;
        onProgress?.(`Загружаю в облако… ${Math.round((done / plays.length) * 100)}%`);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  },
  async setArchive(max, extended) {
    const { error } = await this.client.rpc('spins_set_archive', { p_max: max, p_extended: extended });
    if (error) throw error;
  },
  async wipe() {
    const { error } = await this.client.rpc('spins_wipe');
    if (error) throw error;
  },

  // ----- Spotify link (tokens live in the cloud; the server refreshes them) -----
  async loadSpotify() {
    const { data } = await this.client.from('spins_spotify').select('client_id,display_name,last_poll_at,error').maybeSingle();
    this.spotify = data || null;
    await db.kvSet('cloud.spotify', this.spotify);
    return this.spotify;
  },
  async linkSpotify({ clientId, refreshToken, accessToken, expiresIn, displayName }) {
    const { error } = await this.client.from('spins_spotify').upsert({
      user_id: this.user.id, client_id: clientId, refresh_token: refreshToken, access_token: accessToken,
      expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(), display_name: displayName, error: null,
    }, { onConflict: 'user_id' });
    if (error) throw error;
    this.token = { access: accessToken, exp: Date.now() + (expiresIn - 60) * 1000 };
    await this.loadSpotify();
  },
  async unlinkSpotify() {
    await this.client.from('spins_spotify').delete().eq('user_id', this.user.id);
    this.spotify = null; this.token = null;
    await db.kvSet('cloud.spotify', null);
  },
  // Ask the server to poll Spotify now (tokenOnly: just get a fresh access token).
  async serverSync(tokenOnly = false) {
    const { data } = await this.client.auth.getSession();
    const r = await fetch('/api/sync' + (tokenOnly ? '?token=1' : ''), { headers: { Authorization: `Bearer ${data.session?.access_token}` } });
    const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
    if (j.access_token) this.token = { access: j.access_token, exp: Date.parse(j.expires_at) - 60000 };
    if (j.error === 'reconnect' && this.spotify) this.spotify.error = 'reconnect';
    return j;
  },
  async accessToken() {
    if (this.token && Date.now() < this.token.exp) return this.token.access;
    const j = await this.serverSync(true);
    if (!j.access_token) throw new Error(j.error === 'reconnect' ? 'Переподключите Spotify в настройках' : (j.error || 'Spotify не подключён'));
    return j.access_token;
  },
};

async function queue(id, change) {
  const outbox = await db.kvGet('cloud.outbox', {});
  outbox[id] = change;
  await db.kvSet('cloud.outbox', outbox);
}
async function clearLocal() {
  await db.clear('plays');
  await db.clear('rules');
  await db.clear('tracks');
  for (const k of ['cloud.trackSeq', 'cloud.playSeq', 'cloud.ruleSeq', 'cloud.epoch', 'cloud.outbox', 'archiveMax', 'hasExtended', 'lastSync', 'cloud.approved', 'cloud.spotify']) await db.kvSet(k, null);
}
