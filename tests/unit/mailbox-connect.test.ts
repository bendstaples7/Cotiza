import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/src/index.js';
import app, { officeMailboxKey } from '../../worker/src/routes/mailbox-connect.js';

const KEY = 'ab'.repeat(32);
/** One-row stand-in for the mailbox_keys table. */
const table = () => {
  const rows = new Map<string, string>();
  return {
    rows,
    prepare: (sql: string) => ({
      bind: (mailbox: string, value: string) => ({
        run: async () => void rows.set(mailbox, value),
        first: async () => (sql.startsWith('SELECT') && rows.has(mailbox) ? { refresh_token_encrypted: rows.get(mailbox) } : null),
      }),
    }),
  };
};
let db: ReturnType<typeof table>;
const env = () => ({ DB: db, CHANNEL_ENCRYPTION_KEY: KEY, GMAIL_CLIENT_ID: 'client', GMAIL_CLIENT_SECRET: 'client-secret' }) as never;
const google = (mailbox: string, token: object = { access_token: 'access', refresh_token: 'office-refresh' }) =>
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    Response.json(String(url).includes('/token') ? token : { emailAddress: mailbox })));

const start = async () => {
  const res = await app.request('https://worker.test/connect', {}, env());
  return { url: new URL(res.headers.get('location')!), cookie: res.headers.get('set-cookie')!.split(';')[0] };
};
const finish = (query: string, cookie: string) =>
  app.request(`https://worker.test/callback?${query}`, { headers: { cookie } }, env());

beforeEach(() => {
  db = table();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('connecting the office mailbox', () => {
  it('opens Google from a plain link, without a Cotiza sign-in', async () => {
    const res = await worker.fetch(new Request('https://worker.test/api/mailbox/connect'), env(), {} as never);
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get('location')!);
    expect(url.host).toBe('accounts.google.com');
    expect(url.searchParams.get('redirect_uri')).toBe('https://worker.test/api/mailbox/callback');
  });

  it('asks Google for a lasting key that can read and label', async () => {
    const { url } = await start();
    expect(url.origin).toBe('https://accounts.google.com');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'client', access_type: 'offline', prompt: 'consent',
      redirect_uri: 'https://worker.test/api/mailbox/callback',
      scope: 'https://www.googleapis.com/auth/gmail.modify',
    });
  });

  it('stores the office key encrypted, and the poller reads it back', async () => {
    google('office@chicago-reno.com');
    const { url, cookie } = await start();
    const res = await finish(`code=c&state=${url.searchParams.get('state')}`, cookie);
    expect(res.status).toBe(200);
    expect([...db.rows.values()].join()).not.toContain('office-refresh');
    expect(await officeMailboxKey(env())).toBe('office-refresh');
  });

  it('refuses every other mailbox and stores nothing', async () => {
    google('someone@example.com');
    const { url, cookie } = await start();
    const res = await finish(`code=c&state=${url.searchParams.get('state')}`, cookie);
    expect(res.status).toBe(403);
    expect(db.rows.size).toBe(0);
  });

  it('refuses an answer this browser did not start, before asking Google', async () => {
    google('office@chicago-reno.com');
    const { url, cookie } = await start();
    expect((await finish('code=c&state=other', cookie)).status).toBe(400);
    expect((await finish(`code=c&state=${url.searchParams.get('state')}`, '')).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('says so when Google gives no lasting key, and keeps the old one', async () => {
    google('office@chicago-reno.com', { access_token: 'access' });
    db.rows.set('office@chicago-reno.com', 'old');
    const { url, cookie } = await start();
    expect((await finish(`code=c&state=${url.searchParams.get('state')}`, cookie)).status).toBe(502);
    expect(db.rows.get('office@chicago-reno.com')).toBe('old');
  });

  it('a key that cannot be read counts as not connected', async () => {
    expect(await officeMailboxKey(env())).toBeNull();
    db.rows.set('office@chicago-reno.com', 'broken');
    expect(await officeMailboxKey(env())).toBeNull();
  });
});
