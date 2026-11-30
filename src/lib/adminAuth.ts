import { isTrustedProxy } from './clientIp';

/**
 * Request checks shared by the administrative endpoints.
 *
 * Who the admin is comes from Cloudflare Access (see adminGate.ts and
 * accessAuth.ts); the password, TOTP and session-cookie login was removed when
 * the app became Cloudflare-only. What stays here is the request hygiene every
 * admin write still needs: same-origin/CSRF proof, HTTPS, and a bounded body.
 */

export type AdminAuthFailureCode =
  | 'ADMIN_LOGIN_REQUIRED'
  | 'ADMIN_CSRF_REJECTED'
  | 'INVALID_AUTOMATION_TOKEN';

export type AdminAuthOptions = {
  /** Access service tokens (automation) may call this endpoint. */
  allowToken?: boolean;
  /** State-changing requests must pass the CSRF checks. */
  requireCsrf?: boolean;
};

function firstHeaderValue(request: Request, name: string): string {
  const raw = request.headers.get(name);
  if (!raw) return '';
  return raw.split(',')[0]?.trim() || '';
}

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return `${url.protocol}//${url.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

function originFromReferer(referer: string): string | null {
  if (!referer) return null;
  try {
    const url = new URL(referer);
    return `${url.protocol}//${url.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

function configuredOrigins(): string[] {
  const raw = (process.env.ADMIN_ALLOWED_ORIGINS || '').trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map((value) => normalizeOrigin(value.trim()))
    .filter((value): value is string => Boolean(value));
}

/**
 * The host the browser believes it is talking to.
 *
 * X-Forwarded-Host is request-supplied, so it is honoured ONLY with
 * TRUST_PROXY=1 — the contract the README documents. The previous version had a
 * dead `isTrustedProxy()` branch followed by an unconditional read of the same
 * header, so the setting changed nothing and any direct caller could choose the
 * host its own Origin was compared against. Behind a proxy without
 * TRUST_PROXY, set ADMIN_ALLOWED_ORIGINS instead.
 */
function requestHostForOriginCheck(request: Request): string {
  if (isTrustedProxy()) {
    const forwarded = firstHeaderValue(request, 'x-forwarded-host');
    if (forwarded) return forwarded.toLowerCase();
  }
  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Checks that a state-changing admin request came from an allowed origin.
 *
 * Browsers cannot forge Origin/Referer on a cross-site form or fetch. If an
 * explicit allowlist is configured, it is compared exactly (scheme + host);
 * otherwise the host must match the request/proxy host. The latter mirrors the
 * historical preload check and works behind Caddy without extra configuration.
 */
export function isAdminOriginAllowed(request: Request): boolean {
  const given =
    normalizeOrigin(request.headers.get('origin') || '') ||
    originFromReferer(request.headers.get('referer') || '');
  if (!given) return false;

  const allowlist = configuredOrigins();
  if (allowlist.length > 0) return allowlist.includes(given);
  // An explicitly configured allowlist with no valid entries must fail closed,
  // not silently fall back to host matching.
  if ((process.env.ADMIN_ALLOWED_ORIGINS || '').trim()) return false;

  const expectedHost = requestHostForOriginCheck(request);
  if (!expectedHost) return false;
  try {
    return new URL(given).host.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

/** True for a browser-declared cross-site request. */
export function isCrossSiteRequest(request: Request): boolean {
  return (request.headers.get('sec-fetch-site') || '').toLowerCase() === 'cross-site';
}

/**
 * CSRF gate for cookie-authenticated state changes.
 *
 * SameSite=Strict already blocks most cases; the custom header additionally
 * forces a CORS preflight, which this app never authorizes.
 */
export function checkAdminCsrf(request: Request): boolean {
  if (isCrossSiteRequest(request)) return false;
  if (request.headers.get('x-admin-request') !== '1') return false;
  return isAdminOriginAllowed(request);
}


/** Whether the request reached the app over HTTPS (proxy header only when trusted). */
export function isHttpsRequest(request: Request): boolean {
  if (isTrustedProxy()) {
    const forwarded = (request.headers.get('x-forwarded-proto') || '').split(',')[0]?.trim().toLowerCase();
    if (forwarded === 'https') return true;
    if (forwarded === 'http') return false;
  }
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Transport policy for admin writes: production refuses cleartext HTTP unless
 * the operator explicitly opts in for a trusted, isolated network.
 */
export function checkAdminTransport(request: Request): { ok: true } | { ok: false; message: string } {
  if (isHttpsRequest(request)) return { ok: true };
  if (process.env.ADMIN_ALLOW_INSECURE_HTTP === '1') return { ok: true };
  if (process.env.NODE_ENV !== 'production') return { ok: true };
  return {
    ok: false,
    message:
      'Admin changes require HTTPS. Set ADMIN_ALLOW_INSECURE_HTTP=1 only for a trusted, isolated network.'
  };
}

/* ------------------------------------------------------------------ *
 * Small bounded JSON body reader
 * ------------------------------------------------------------------ */

export type JsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413; message: string };

/**
 * Reads a JSON request body with a hard byte cap.
 *
 * `request.json()` materialises the whole body first; an admin endpoint should
 * not be a memory primitive. The reader also stops an oversized chunked body
 * that has no Content-Length.
 */
export async function readJsonBodyLimited(
  request: Request,
  maxBytes = 4096
): Promise<JsonBodyResult> {
  const declared = Number(request.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await request.body?.cancel();
    } catch {}
    return { ok: false, status: 413, message: 'Request body too large' };
  }

  const reader = request.body?.getReader();
  if (!reader) return { ok: false, status: 400, message: 'Missing request body' };

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        return { ok: false, status: 413, message: 'Request body too large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, message: 'Failed to read request body' };
  }

  const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf-8');
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, message: 'Malformed JSON body' };
  }
}
