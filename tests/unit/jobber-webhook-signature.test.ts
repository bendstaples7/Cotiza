import { describe, expect, it } from 'vitest';
import webhooks from '../../worker/src/routes/webhooks.js';

const send = (secret: string | undefined, signature?: string) =>
  webhooks.request('https://worker.test/jobber', {
    method: 'POST',
    body: '{}',
    headers: signature ? { 'x-jobber-hmac-sha256': signature } : {},
  }, { JOBBER_CLIENT_SECRET: secret });

async function sign(secret: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('{}'));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

describe('Jobber webhook signature', () => {
  it('accepts nothing while the secret is missing', async () => {
    expect((await send(undefined)).status).toBe(503);
  });

  it('refuses a missing or wrong signature and reads a right one', async () => {
    expect((await send('test-secret')).status).toBe(401);
    expect((await send('test-secret', await sign('other'))).status).toBe(401);
    // The body is empty on purpose: it passes the signature and stops at the payload check.
    expect((await send('test-secret', await sign('test-secret'))).status).toBe(400);
  });
});
