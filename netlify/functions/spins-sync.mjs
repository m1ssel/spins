// Called by the app when it opens: poll this user's Spotify right now and hand back a fresh access token
// (for covers and artist search). The server owns the Spotify tokens, so the app never refreshes them itself.
import { userFromRequest, getAccount, accessToken, poll, json } from '../lib/spins.mjs';

export default async req => {
  try {
    const user = await userFromRequest(req);
    if (!user) return json({ error: 'unauthorized' }, 401);
    const acc = await getAccount(user.id);
    if (!acc) return json({ linked: false });
    if (acc.error === 'reconnect') return json({ linked: true, error: 'reconnect' });
    let added = 0, pollError = null;
    const tokenOnly = new URL(req.url).searchParams.has('token');
    if (!tokenOnly) { try { added = await poll(acc); } catch (e) { pollError = e.message; } }
    const token = await accessToken(acc);
    return json({ linked: true, added, pollError, access_token: token, expires_at: acc.expires_at });
  } catch (e) {
    return json({ error: e.message }, e.message === 'reconnect' ? 200 : 500);
  }
};

export const config = { path: '/api/sync' };
