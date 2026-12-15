// Import of Spotify's privacy-data export: the zip itself or the JSON files from it.
// Extended history (Streaming_History_Audio_*.json): ts, ms_played, master_metadata_*, spotify_track_uri.
// Basic account data (StreamingHistory_music_*.json): endTime, artistName, trackName, msPlayed (only ~1 year, no URIs).

const FFLATE = 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js';

async function readFiles(fileList, onProgress) {
  const out = []; // { name, text }
  for (const f of fileList) {
    if (/\.zip$/i.test(f.name)) {
      onProgress?.(`Распаковываю ${f.name}…`);
      const { unzipSync, strFromU8 } = await import(FFLATE);
      const files = unzipSync(new Uint8Array(await f.arrayBuffer()), {
        filter: e => /\.json$/i.test(e.name) && /streaming_?history/i.test(e.name.split('/').pop()),
      });
      for (const [name, data] of Object.entries(files)) out.push({ name, text: strFromU8(data) });
    } else if (/\.json$/i.test(f.name)) {
      out.push({ name: f.name, text: await f.text() });
    }
  }
  return out;
}

function parseExtended(arr) {
  const plays = [];
  for (const r of arr) {
    const t = r.master_metadata_track_name;
    if (!t) continue; // podcasts, audiobooks, local-file gaps
    const ts = Date.parse(r.ts);
    const u = r.spotify_track_uri || '';
    plays.push({
      id: `${ts}|${u || t}`, ts, ms: r.ms_played | 0, t, a: r.master_metadata_album_artist_name || '?',
      al: r.master_metadata_album_album_name || '', u, s: 'x', sk: r.skipped ? 1 : 0,
    });
  }
  return plays;
}

function parseBasic(arr) {
  const plays = [];
  for (const r of arr) {
    if (!r.trackName || r.artistName === 'Unknown Artist') continue;
    const ts = Date.parse(r.endTime.replace(' ', 'T') + ':00Z');
    plays.push({ id: `${ts}|${r.trackName}::${r.artistName}`, ts, ms: r.msPlayed | 0, t: r.trackName, a: r.artistName, al: '', u: '', s: 'b' });
  }
  return plays;
}

// Parse the selected files. Writing goes through the cloud (app.js), so this only reads.
export async function parseFiles(fileList, hadExtended, onProgress) {
  const files = await readFiles(fileList, onProgress);
  if (!files.length) throw new Error('В выбранных файлах нет истории прослушиваний (ищу Streaming_History*.json)');
  const ext = [], basic = [];
  for (const f of files) {
    let arr;
    try { arr = JSON.parse(f.text); } catch { continue; }
    if (!Array.isArray(arr) || !arr.length) continue;
    if ('ms_played' in arr[0]) ext.push(arr);
    else if ('msPlayed' in arr[0]) basic.push(arr);
  }
  let plays = ext.flatMap(parseExtended);
  // Basic history duplicates extended history with different ids, so it is used only when no extended history exists.
  if (!ext.length && !hadExtended) plays = basic.flatMap(parseBasic);
  if (!plays.length) throw new Error(basic.length ? 'Уже есть расширенная история — короткую загружать не нужно' : 'Не нашёл прослушиваний в файлах');
  const max = plays.reduce((m, p) => Math.max(m, p.ts), 0);
  return { plays, max, extended: ext.length > 0, files: files.length };
}
