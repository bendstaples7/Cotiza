const GOOGLE_KEYS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };

interface Claims {
  iss?: string;
  aud?: string;
  exp?: number;
  email?: string;
  email_verified?: boolean;
  hd?: string;
}

function decode(part: string): Uint8Array {
  return Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));
}

function parse(token: string) {
  try {
    const [head, body, signature] = token.split('.');
    const text = new TextDecoder();
    return {
      header: JSON.parse(text.decode(decode(head))) as { alg?: string; kid?: string },
      claims: JSON.parse(text.decode(decode(body))) as Claims,
      signature: decode(signature),
      signed: new TextEncoder().encode(`${head}.${body}`),
    };
  } catch {
    return null;
  }
}

/** The email in a Google sign-in token, or null unless Google signed it for this client and a `domain` account. */
export async function verifyGoogleIdToken(token: string, clientId: string, domain: string): Promise<string | null> {
  const parsed = parse(token);
  if (!parsed?.claims || parsed.header?.alg !== 'RS256') return null;

  // Google changes its keys; the cache follows the time Google puts on the answer.
  const response = await fetch(GOOGLE_KEYS_URL, { cf: { cacheEverything: true } });
  if (!response.ok) throw new Error(`Google sign-in keys: HTTP ${response.status}`);
  const { keys } = await response.json() as { keys: (JsonWebKey & { kid?: string })[] };
  const jwk = keys.find((key) => key.kid === parsed.header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, RS256, false, ['verify']);
  if (!await crypto.subtle.verify(RS256.name, key, parsed.signature, parsed.signed)) return null;

  const { iss, aud, exp, email, email_verified, hd } = parsed.claims;
  const address = (email ?? '').toLowerCase();
  // `hd` is Google's word that the company owns the account; the ending of the address alone is not proof.
  const valid = ISSUERS.includes(iss ?? '') && aud === clientId && (exp ?? 0) * 1000 > Date.now()
    && email_verified === true && hd === domain && address.endsWith(`@${domain}`);
  return valid ? address : null;
}
