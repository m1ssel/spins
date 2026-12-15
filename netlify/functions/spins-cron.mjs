// Every 15 minutes: collect recent Spotify plays for every linked account, so the history has no gaps
// even when the app is not opened (Spotify only remembers the last 50 plays).
// After polling, the remaining time goes to looking up feat artists of tracks in the history.
import { allAccounts, poll, enrich } from '../lib/spins.mjs';

const BUDGET_MS = 20000; // scheduled functions get 30 s

export default async () => {
  const start = Date.now();
  const accounts = await allAccounts();
  for (const acc of accounts) {
    try {
      const n = await poll(acc);
      console.log(`spins: ${acc.user_id.slice(0, 8)} +${n}`);
    } catch (e) {
      console.error(`spins: ${acc.user_id.slice(0, 8)} ${e.message}`);
    }
  }
  for (const [k, acc] of accounts.entries()) {
    const left = BUDGET_MS - (Date.now() - start);
    if (left < 2000) break;
    try {
      const r = await enrich(acc, left / (accounts.length - k));
      if (r.done || r.left) console.log(`spins: ${acc.user_id.slice(0, 8)} artists ${r.done} looked up, ${r.left} left${r.batch ? '' : ' (one by one)'}${r.stopped ? `, stopped: ${r.stopped}` : ''}`);
    } catch (e) {
      console.error(`spins: ${acc.user_id.slice(0, 8)} artists: ${e.message}`);
    }
  }
};

export const config = { schedule: '*/15 * * * *' };
