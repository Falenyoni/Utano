import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createAccessVerifier, createKeyProvider } from './access.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const staticFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8']
};

function origin(value, suffix) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/' || (suffix && !url.hostname.endsWith(suffix))) {
    throw new Error('Expected a trusted HTTPS origin');
  }
  return url.origin;
}

export function readConfig(env = process.env) {
  const port = Number(env.PORT || 8080);
  const emails = (env.ADMIN_ALLOWED_EMAILS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      !env.PLATFORM_API_KEY || env.PLATFORM_API_KEY.length < 32 ||
      !env.CF_ACCESS_AUD || !emails.length || emails.some(e => e.length > 254 || !EMAIL.test(e))) {
    throw new Error('Missing or invalid platform administrative configuration');
  }
  return {
    port, apiOrigin: origin(env.UTANO_API_ORIGIN),
    adminOrigin: origin(env.ADMIN_ORIGIN),
    issuer: origin(env.CF_ACCESS_TEAM_ORIGIN, '.cloudflareaccess.com'),
    audience: env.CF_ACCESS_AUD, allowedEmails: emails, apiKey: env.PLATFORM_API_KEY
  };
}

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
};
function respond(res, status, content, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { ...headers, 'Content-Type': type });
  res.end(status === 204 ? undefined : (type.startsWith('application/json') ? JSON.stringify(content) : content));
}
function problem(res, status, message) { return respond(res, status, { message }); }

async function readBody(req) {
  const parts = [];
  let total = 0;
  for await (const part of req) {
    total += part.length;
    if (total > 8000) throw new Error('Request too large');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

export function validAction(body) {
  if (!body || typeof body !== 'object' || typeof body.reason !== 'string' ||
      body.reason.trim().length < 5 || body.reason.length > 500 ||
      typeof body.expectedUpdatedAt !== 'string' ||
      !Number.isFinite(Date.parse(body.expectedUpdatedAt))) return false;
  if (body.action === 'extend-trial' || body.action === 'restart-trial')
    return Number.isInteger(body.days) && body.days >= 1 && body.days <= 365;
  if (body.action === 'set-plan') {
    return (body.tier === 'Starter' && body.expiresAt == null) ||
      (body.tier === 'Professional' && typeof body.expiresAt === 'string' && Date.parse(body.expiresAt) > Date.now());
  }
  return false;
}

// Every route except a non-informative health probe requires a cryptographically
// verified Cloudflare identity. The dedicated API credential never reaches HTML/JS.
export function createApp(config, { verifier, fetcher = fetch } = {}) {
  const authenticate = verifier || createAccessVerifier({
    ...config, keyProvider: createKeyProvider(config.issuer, fetcher)
  });
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, config.adminOrigin);
      const path = url.pathname;
      if (path === '/healthz' && req.method === 'GET') return respond(res, 200, 'ok', 'text/plain; charset=utf-8');
      const identity = await authenticate(req.headers['cf-access-jwt-assertion']);
      if (!identity) return problem(res, 403, 'Platform access is restricted. Sign in through the approved Access domain.');
      if (req.method === 'GET' && Object.hasOwn(staticFiles, path)) {
        const [file, type] = staticFiles[path];
        return respond(res, 200, await readFile(new URL('./public/' + file, import.meta.url)), type);
      }
      if (req.method === 'GET' && path === '/api/me') return respond(res, 200, { email: identity.email });
      let upstreamPath, body;
      if (req.method === 'GET' && path === '/api/practices') {
        const params = new URLSearchParams();
        for (const key of ['page', 'pageSize', 'search']) {
          if (url.searchParams.has(key)) params.set(key, url.searchParams.get(key));
        }
        upstreamPath = '/api/admin/platform/practices?' + params;
      } else {
        const match = /^\/api\/practices\/([^/]+)\/(audit|subscription)$/.exec(path);
        if (!match || !UUID.test(match[1])) return problem(res, 404, 'Not found.');
        const [, id, action] = match;
        if (action === 'audit' && req.method === 'GET') upstreamPath = '/api/admin/platform/practices/' + id + '/audit';
        else if (action === 'subscription' && req.method === 'POST') {
          if (req.headers.origin !== config.adminOrigin ||
              req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
            return problem(res, 403, 'Only same-origin JSON requests are permitted.');
          try { body = await readBody(req); }
          catch { return problem(res, 400, 'Invalid request.'); }
          if (!validAction(body)) return problem(res, 400, 'Check the action, reason, dates and trial duration.');
          // Send only the fields the endpoint accepts; never forward client headers.
          body = {
            action: body.action, reason: body.reason.trim(), expectedUpdatedAt: body.expectedUpdatedAt,
            days: body.action === 'set-plan' ? null : body.days,
            tier: body.action === 'set-plan' ? body.tier : null,
            expiresAt: body.action === 'set-plan' && body.tier === 'Professional' ? new Date(body.expiresAt).toISOString() : null
          };
          upstreamPath = '/api/admin/platform/practices/' + id + '/subscription';
        } else return problem(res, 405, 'Method not allowed.');
      }
      const response = await fetcher(config.apiOrigin + upstreamPath, {
        method: req.method, redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: { 'X-Platform-Api-Key': config.apiKey, 'X-Platform-Actor': identity.email, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      if (response.status === 204) return respond(res, 204, null);
      if (!response.ok) {
        const exposed = [400, 404, 409, 429].includes(response.status);
        const status = exposed ? response.status : 502;
        const detail = status === 409 ? 'Practice changed. Reload before trying again.'
          : status === 400 ? 'The action is not allowed for the practice or its current subscription.'
          : status === 404 ? 'Practice or action not found.'
          : status === 429 ? 'Too many requests. Try again shortly.'
          : 'Utano administration API unavailable or not configured.';
        return problem(res, status, detail);
      }
      return respond(res, 200, await response.json());
    } catch {
      if (!res.headersSent) problem(res, 502, 'The request could not be completed. Reload before retrying a subscription change.');
      else res.end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = readConfig();
    const app = createApp(config);
    app.listen(config.port, '0.0.0.0', () => console.log('Restricted Utano administration service listening'));
    app.headersTimeout = 10_000;
    app.requestTimeout = 20_000;
  } catch {
    console.error('Admin portal configuration is incomplete or invalid; refusing to start.');
    process.exitCode = 1;
  }
}
