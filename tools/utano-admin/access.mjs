import { createPublicKey, verify } from 'node:crypto';

const tokenPart = /^[A-Za-z0-9_-]+$/;
function json(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

// Only fetch the configured team's public keys. Never use URLs or certificates
// supplied by an incoming token. A short cache permits regular key rotation.
export function createKeyProvider(issuer, fetcher = fetch, clock = Date.now) {
  let keys = new Map(), expires = 0, lastRefresh = -Infinity, pending;
  async function refresh() {
    if (!pending) {
      lastRefresh = clock();
      pending = (async () => {
        const response = await fetcher(issuer + '/cdn-cgi/access/certs', {
          signal: AbortSignal.timeout(5000), redirect: 'error'
        });
        if (!response.ok) throw new Error('Access keys unavailable');
        const body = await response.json();
        if (!Array.isArray(body.keys) || body.keys.length > 30) throw new Error('Invalid key set');
        const next = new Map();
        for (const jwk of body.keys) {
          if (jwk.kty !== 'RSA' || (jwk.alg && jwk.alg !== 'RS256') ||
              (jwk.use && jwk.use !== 'sig') || typeof jwk.kid !== 'string' || next.has(jwk.kid)) continue;
          const key = createPublicKey({ key: jwk, format: 'jwk' });
          if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) continue;
          next.set(jwk.kid, key);
        }
        if (!next.size) throw new Error('No usable Access keys');
        keys = next;
        expires = clock() + 10 * 60_000;
      })().finally(() => { pending = undefined; });
    }
    return pending;
  }
  return async kid => {
    const now = clock();
    if (now >= expires || (!keys.has(kid) && now - lastRefresh >= 30_000)) {
      if (now - lastRefresh < 30_000 && !pending) return undefined;
      await refresh();
    }
    return clock() < expires ? keys.get(kid) : undefined;
  };
}

export function createAccessVerifier({ issuer, audience, allowedEmails, keyProvider, clock = Date.now }) {
  const permitted = new Set(allowedEmails.map(email => email.toLowerCase()));
  return async token => {
    try {
      if (typeof token !== 'string' || token.length > 12000) return null;
      const pieces = token.split('.');
      if (pieces.length !== 3 || pieces.some(part => !tokenPart.test(part))) return null;
      const [head, payload, signature] = pieces;
      const header = json(head);
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' ||
          header.kid.length > 200 || header.crit !== undefined) return null;
      const claims = json(payload);
      const now = Math.floor(clock() / 1000);
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (claims.iss !== issuer || claims.type !== 'app' || !audiences.includes(audience) ||
          !Number.isSafeInteger(claims.exp) || claims.exp <= now ||
          !Number.isSafeInteger(claims.nbf) || claims.nbf > now + 30 ||
          !Number.isSafeInteger(claims.iat) || claims.iat > now + 30 ||
          claims.exp <= claims.nbf || typeof claims.sub !== 'string' || !claims.sub ||
          typeof claims.email !== 'string' || !permitted.has(claims.email.toLowerCase())) return null;
      const key = await keyProvider(header.kid);
      if (!key || !verify('RSA-SHA256', Buffer.from(head + '.' + payload), key, Buffer.from(signature, 'base64url'))) return null;
      return { email: claims.email.toLowerCase() };
    } catch {
      return null;
    }
  };
}
