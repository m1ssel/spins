// Every 15 minutes: collect recent Spotify plays for every linked account, so the history has no gaps
// even when the app is not opened (Spotify only remembers the last 50 plays).
import { allAccounts, poll } from '../lib/spins.mjs';

export default async () => {
  const accounts = await allAccounts();
  for (const acc of accounts) {
    try {
      const n = await poll(acc);
      console.log(`spins: ${acc.user_id.slice(0, 8)} +${n}`);
    } catch (e) {
      console.error(`spins: ${acc.user_id.slice(0, 8)} ${e.message}`);
    }
  }
};

export const config = { schedule: '*/15 * * * *' };
