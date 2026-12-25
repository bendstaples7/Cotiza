import { vi } from 'vitest';
import { GOOGLE_SIGN_IN_CLIENT_ID } from 'shared';

const base64url = (data: string | ArrayBuffer) => Buffer.from(data as string).toString('base64url');

/** Makes sign-in tokens signed with a test key. Asking Google for its keys answers with that key. */
export async function googleTokens() {
  const rsa = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const pair = await crypto.subtle.generateKey(rsa, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = { ...await crypto.subtle.exportKey('jwk', pair.publicKey), kid: 'test' };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ keys: [jwk] }))));
  return async (claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) => {
    const signed = [
      { alg: 'RS256', kid: 'test', ...header },
      {
        iss: 'https://accounts.google.com', aud: GOOGLE_SIGN_IN_CLIENT_ID, exp: Date.now() / 1000 + 600,
        email: 'office@chicago-reno.com', email_verified: true, hd: 'chicago-reno.com', ...claims,
      },
    ].map((part) => base64url(JSON.stringify(part))).join('.');
    const signature = await crypto.subtle.sign(rsa.name, pair.privateKey, new TextEncoder().encode(signed));
    return `${signed}.${base64url(signature)}`;
  };
}
