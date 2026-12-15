// IndexedDB wrapper. Stores: plays (listening history), rules (artist remaps), meta (Spotify covers/ids cache),
// tracks (all credited artists of a track, from the cloud), kv (settings).
const DB_NAME = 'spins';
const DB_VER = 2;
let dbp;

export function open() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = e => {
      const d = r.result;
      if (e.oldVersion < 1) {
        const p = d.createObjectStore('plays', { keyPath: 'id' });
        p.createIndex('ts', 'ts');
        d.createObjectStore('rules', { keyPath: 'id' });
        d.createObjectStore('meta', { keyPath: 'key' });
        d.createObjectStore('kv');
      }
      if (e.oldVersion < 2) d.createObjectStore('tracks', { keyPath: 'uri' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

function done(tx) {
  return new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
}
function req(r) {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}

export async function getAll(store) {
  const d = await open();
  return req(d.transaction(store).objectStore(store).getAll());
}
export async function get(store, key) {
  const d = await open();
  return req(d.transaction(store).objectStore(store).get(key));
}
export async function getMany(store, keys) {
  const d = await open();
  const os = d.transaction(store).objectStore(store);
  return Promise.all(keys.map(k => req(os.get(k))));
}
export async function putMany(store, items) {
  const d = await open();
  const CHUNK = 5000;
  for (let i = 0; i < items.length; i += CHUNK) {
    const tx = d.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    for (const it of items.slice(i, i + CHUNK)) os.put(it);
    await done(tx);
  }
}
export async function put(store, item) { return putMany(store, [item]); }
export async function del(store, key) {
  const d = await open();
  const tx = d.transaction(store, 'readwrite');
  tx.objectStore(store).delete(key);
  return done(tx);
}
export async function clear(store) {
  const d = await open();
  const tx = d.transaction(store, 'readwrite');
  tx.objectStore(store).clear();
  return done(tx);
}
export async function count(store) {
  const d = await open();
  return req(d.transaction(store).objectStore(store).count());
}
// Delete every play that matches pred (walks the whole store once).
export async function deletePlaysWhere(pred) {
  const d = await open();
  const tx = d.transaction('plays', 'readwrite');
  const c = tx.objectStore('plays').openCursor();
  let n = 0;
  c.onsuccess = () => {
    const cur = c.result;
    if (!cur) return;
    if (pred(cur.value)) { cur.delete(); n++; }
    cur.continue();
  };
  await done(tx);
  return n;
}

export async function kvGet(key, fallback = null) {
  const d = await open();
  const v = await req(d.transaction('kv').objectStore('kv').get(key));
  return v == null ? fallback : v;
}
export async function kvSet(key, value) {
  const d = await open();
  const tx = d.transaction('kv', 'readwrite');
  tx.objectStore('kv').put(value, key);
  return done(tx);
}
