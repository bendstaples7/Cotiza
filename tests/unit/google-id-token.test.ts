// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_SIGN_IN_CLIENT_ID } from 'shared';
import { verifyGoogleIdToken } from '../../worker/src/services/google-id-token.js';
import { googleTokens } from './helpers/google-token.js';

describe('verifyGoogleIdToken', () => {
  let token: Awaited<ReturnType<typeof googleTokens>>;
  const verify = (value: string) => verifyGoogleIdToken(value, GOOGLE_SIGN_IN_CLIENT_ID, 'chicago-reno.com');

  beforeEach(async () => { token = await googleTokens(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('gives the email of a company account', async () => {
    expect(await verify(await token({ email: 'Office@Chicago-Reno.com' }))).toBe('office@chicago-reno.com');
  });

  it.each([
    ['another app', { aud: 'other.apps.googleusercontent.com' }],
    ['another issuer', { iss: 'https://evil.example' }],
    ['expired', { exp: 1 }],
    ['no expiry', { exp: undefined }],
    ['email not proven', { email_verified: false }],
    ['a personal Google account with a company address', { hd: undefined }],
    ['another company', { hd: 'example.com' }],
    ['another address', { email: 'person@gmail.com' }],
  ])('refuses %s', async (_case, claims) => {
    expect(await verify(await token(claims))).toBeNull();
  });

  it('refuses a changed token, an unknown key, an unsigned token and text that is no token', async () => {
    const [head, , signature] = (await token({ email: 'person@gmail.com' })).split('.');
    const body = (await token()).split('.')[1];
    expect(await verify(`${head}.${body}.${signature}`)).toBeNull();
    expect(await verify(await token({}, { kid: 'other' }))).toBeNull();
    expect(await verify(await token({}, { alg: 'none' }))).toBeNull();
    expect(await verify('')).toBeNull();
    expect(await verify('a.b.c')).toBeNull();
    // Both parts are the JSON text `null`.
    expect(await verify('bnVsbA.bnVsbA.c2ln')).toBeNull();
  });

  it('fails, rather than refuses, when Google cannot be reached', async () => {
    const value = await token();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    await expect(verify(value)).rejects.toThrow('HTTP 503');
  });
});
