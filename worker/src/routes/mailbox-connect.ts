/**
 * Connects the office mailbox to the invoice poller with one Google consent (card f9e131f8 T9).
 *
 * Public on purpose: a link opened in a browser carries no session. Only a person who can approve
 * for the office mailbox in Google can finish it, because every other mailbox is refused below, and
 * the state cookie ties the answer to the browser that started.
 */
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Bindings } from '../bindings.js';
import { decrypt, encrypt } from '../services/instagram-channel.js';

export const OFFICE_MAILBOX = 'office@chicago-reno.com';
const STATE_COOKIE = 'mailbox_state';
const COOKIE_PATH = '/api/mailbox';

const app = new Hono<{ Bindings: Bindings }>();

const redirectUri = (c: Context) => new URL('/api/mailbox/callback', c.req.url).toString();
const page = (c: Context, text: string, status: 200 | 400 | 403 | 502 | 503 = 200) =>
  c.html(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Cotiza</title><body style="font-family:system-ui;max-width:36rem;margin:3rem auto;padding:0 1rem"><p>${text}</p></body></html>`, status);

app.get('/connect', async (c) => {
  if (!c.env.GMAIL_CLIENT_ID || !c.env.GMAIL_CLIENT_SECRET || !c.env.CHANNEL_ENCRYPTION_KEY) {
    return page(c, 'Cotiza is missing its Google settings.', 503);
  }
  const state = crypto.randomUUID();
  setCookie(c, STATE_COOKIE, state, {
    path: COOKIE_PATH, httpOnly: true, secure: true, sameSite: 'Lax', maxAge: 15 * 60,
  });
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: c.env.GMAIL_CLIENT_ID,
    redirect_uri: redirectUri(c),
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/gmail.modify',
    access_type: 'offline',
    prompt: 'consent',
    login_hint: OFFICE_MAILBOX,
    state,
  }).toString();
  return c.redirect(url.toString());
});

app.get('/callback', async (c) => {
  const expected = getCookie(c, STATE_COOKIE);
  deleteCookie(c, STATE_COOKIE, { path: COOKIE_PATH });
  if (!expected || c.req.query('state') !== expected) return page(c, 'This link has expired. Open the connect link again.', 400);
  const code = c.req.query('code');
  if (!code) return page(c, 'Google access was not allowed. Nothing changed.', 400);

  const answer = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: c.env.GMAIL_CLIENT_ID,
      client_secret: c.env.GMAIL_CLIENT_SECRET,
      redirect_uri: redirectUri(c),
      grant_type: 'authorization_code',
      code,
    }),
  });
  const token = answer.ok ? ((await answer.json()) as { access_token?: string; refresh_token?: string }) : {};
  if (!token.access_token || !token.refresh_token) {
    console.error(`[mailbox-connect] token exchange failed http=${answer.status}`);
    return page(c, 'Google did not give Cotiza access. Open the connect link again.', 502);
  }
  const profile = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { Authorization: `Bearer ${token.access_token}` },
  });
  const mailbox = profile.ok ? ((await profile.json()) as { emailAddress?: string }).emailAddress?.toLowerCase() : undefined;
  if (!mailbox) {
    console.error(`[mailbox-connect] profile read failed http=${profile.status}`);
    return page(c, 'Cotiza could not read the mailbox. Open the connect link again and allow every box.', 502);
  }
  if (mailbox !== OFFICE_MAILBOX) return page(c, `That was a different account. Choose ${OFFICE_MAILBOX}.`, 403);

  await c.env.DB.prepare(
    `INSERT INTO mailbox_keys (mailbox, refresh_token_encrypted) VALUES (?, ?)
     ON CONFLICT (mailbox) DO UPDATE SET refresh_token_encrypted = excluded.refresh_token_encrypted, updated_at = datetime('now')`,
  ).bind(OFFICE_MAILBOX, await encrypt(token.refresh_token, c.env.CHANNEL_ENCRYPTION_KEY)).run();
  return page(c, `${OFFICE_MAILBOX} is connected to Cotiza.`);
});

/** The office mailbox's Gmail key, or null when it is not connected. A failed read is logged and never stops the other mailbox. */
export async function officeMailboxKey(env: Pick<Bindings, 'DB' | 'CHANNEL_ENCRYPTION_KEY'>): Promise<string | null> {
  try {
    const row = await env.DB.prepare('SELECT refresh_token_encrypted FROM mailbox_keys WHERE mailbox = ?')
      .bind(OFFICE_MAILBOX)
      .first<{ refresh_token_encrypted: string }>();
    return row ? await decrypt(row.refresh_token_encrypted, env.CHANNEL_ENCRYPTION_KEY) : null;
  } catch (err) {
    console.error('[mailbox-connect] the office mailbox key could not be read', err instanceof Error ? err.message : err);
    return null;
  }
}

export default app;
