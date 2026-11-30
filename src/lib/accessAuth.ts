import { workersEnv } from './platform';

/**
 * Cloudflare Access verification for the Workers build (migration stage 3).
 *
 * Access replaces the password, TOTP and session code on Workers: Cloudflare
 * signs the user in at the edge and hands the Worker a JWT, either in the
 * `Cf-Access-Jwt-Assertion` header (on paths an Access application covers) or
 * in the `CF_Authorization` cookie the browser carries to every path of the
 * host. Both hold the same token, and the Worker verifies it either way:
 * RS256 signature against the team's published keys, issuer, audience (the
 * application's AUD tag) and expiry. A header or cookie that merely exists
 * proves nothing.
 *
 * Only WebCrypto is used, so verification costs well under a millisecond of
 * CPU once the keys are cached; fetching the keys is one subrequest per
 * isolate per hour.
 */

export const ACCESS_JWT_HEADER = 'cf-access-jwt-assertion';
export const ACCESS_COOKIE = 'CF_Authorization';

/** Path the Access application protects; visiting it starts the sign-in. */
export const ACCESS_LOGIN_PATH = '/admin/access';
/** Ends the Access session for this host. */
export const ACCESS_LOGOUT_PATH = '/cdn-cgi/access/logout';

const KEYS_TTL_MS = 60 * 60 * 1000;
/** A token signed with an unknown key may refetch the keys this often. */
const KEYS_REFRESH_FLOOR_MS = 60 * 1000;
const CLOCK_SKEW_S = 60;
const MAX_TOKEN_LENGTH = 16 * 1024;

export interface AccessConfig {
  /** e.g. "example.cloudflareaccess.com" (no scheme). */
  teamDomain: string;
  /**
   * Accepted Audience (AUD) tags. One per Access application in front of the
   * Worker: the workers.dev one and, after the cutover, the production
   * domain's. ACCESS_AUD lists them separated by commas.
   */
  audiences: string[];
}

export interface AccessIdentity {
  /** Signed-in user's email, or the service token's client id. */
  identity: string;
  /** True for a service token (automation), false for a person. */
  service: boolean;
  /** Token expiry, in milliseconds since the epoch. */
  expiresAt: number;
}

export type AccessVerifyResult =
  | ({ ok: true } & AccessIdentity)
  | { ok: false; reason: 'malformed' | 'algorithm' | 'key' | 'signature' | 'issuer' | 'audience' | 'expired' | 'identity' };

/** Normalises "https://team.cloudflareaccess.com/" or a bare host to a host. */
export function normalizeTeamDomain(raw: string): string {
  const trimmed = raw.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  return trimmed.toLowerCase();
}

/** Access settings from Workers vars (or process.env), or null when unset. */
export function accessConfig(): AccessConfig | null {
  const env = workersEnv();
  const teamDomain = normalizeTeamDomain(env?.ACCESS_TEAM_DOMAIN ?? process.env.ACCESS_TEAM_DOMAIN ?? '');
  const audiences = (env?.ACCESS_AUD ?? process.env.ACCESS_AUD ?? '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
  if (!teamDomain || audiences.length === 0) return null;
  return { teamDomain, audiences };
}

function readCookieValue(request: Request, name: string): string {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}

/** The Access token presented with this request, header first. */
export function accessTokenFrom(request: Request): string {
  return (request.headers.get(ACCESS_JWT_HEADER) || '').trim() || readCookieValue(request, ACCESS_COOKIE);
}

function base64UrlDecode(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJson(segment: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(base64UrlDecode(segment)));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Signing keys
 * ------------------------------------------------------------------ */

type FetchLike = (url: string) => Promise<Response>;

interface KeySet {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

const keyCache = new Map<string, KeySet>();

/** Test hook: forget cached keys. */
export function resetAccessKeyCache(): void {
  keyCache.clear();
}

async function fetchKeys(teamDomain: string, fetchImpl: FetchLike, now: number): Promise<KeySet> {
  const res = await fetchImpl(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs HTTP ${res.status}`);
  const body = (await res.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (!jwk.kid || jwk.kty !== 'RSA') continue;
    try {
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      );
      keys.set(jwk.kid, key);
    } catch {
      /* Skip a key this runtime cannot import; others may still verify. */
    }
  }
  const set = { keys, fetchedAt: now };
  keyCache.set(teamDomain, set);
  return set;
}

async function signingKey(
  teamDomain: string,
  kid: string,
  fetchImpl: FetchLike,
  now: number
): Promise<CryptoKey | null> {
  let set = keyCache.get(teamDomain);
  if (!set || now - set.fetchedAt > KEYS_TTL_MS) {
    set = await fetchKeys(teamDomain, fetchImpl, now);
  }
  const key = set.keys.get(kid);
  if (key) return key;
  // Access rotates keys; a new kid may appear before our cache expires.
  if (now - set.fetchedAt < KEYS_REFRESH_FLOOR_MS) return null;
  set = await fetchKeys(teamDomain, fetchImpl, now);
  return set.keys.get(kid) ?? null;
}

/* ------------------------------------------------------------------ *
 * Verification
 * ------------------------------------------------------------------ */

export async function verifyAccessJwt(
  token: string,
  config: AccessConfig,
  options: { now?: number; fetchImpl?: FetchLike } = {}
): Promise<AccessVerifyResult> {
  const now = options.now ?? Date.now();
  const fetchImpl = options.fetchImpl ?? ((url: string) => fetch(url));

  if (!token || token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [headerPart, payloadPart, signaturePart] = parts;
  const header = decodeJson(headerPart);
  const payload = decodeJson(payloadPart);
  if (!header || !payload) return { ok: false, reason: 'malformed' };

  // Pin the algorithm: never let the token choose "none" or an HMAC.
  if (header.alg !== 'RS256') return { ok: false, reason: 'algorithm' };
  const kid = typeof header.kid === 'string' ? header.kid : '';
  if (!kid) return { ok: false, reason: 'key' };

  let key: CryptoKey | null;
  try {
    key = await signingKey(config.teamDomain, kid, fetchImpl, now);
  } catch (error) {
    console.error('[Access] Could not load signing keys:', error);
    return { ok: false, reason: 'key' };
  }
  if (!key) return { ok: false, reason: 'key' };

  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = base64UrlDecode(signaturePart);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signed);
  if (!valid) return { ok: false, reason: 'signature' };

  if (payload.iss !== `https://${config.teamDomain}`) return { ok: false, reason: 'issuer' };

  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!config.audiences.some((tag) => audiences.includes(tag))) return { ok: false, reason: 'audience' };

  const nowS = Math.floor(now / 1000);
  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  if (exp <= nowS - CLOCK_SKEW_S) return { ok: false, reason: 'expired' };
  if (typeof payload.nbf === 'number' && payload.nbf > nowS + CLOCK_SKEW_S) return { ok: false, reason: 'expired' };

  const email = typeof payload.email === 'string' ? payload.email.trim() : '';
  const commonName = typeof payload.common_name === 'string' ? payload.common_name.trim() : '';
  if (email) return { ok: true, identity: email, service: false, expiresAt: exp * 1000 };
  if (commonName) return { ok: true, identity: commonName, service: true, expiresAt: exp * 1000 };
  return { ok: false, reason: 'identity' };
}

/** Verifies the request's Access token, or reports why there is none. */
export async function accessIdentityFor(
  request: Request,
  options: { now?: number; fetchImpl?: FetchLike } = {}
): Promise<{ status: 'unconfigured' } | { status: 'anonymous' } | { status: 'invalid'; reason: string } | ({ status: 'ok' } & AccessIdentity)> {
  const config = accessConfig();
  if (!config) return { status: 'unconfigured' };
  const token = accessTokenFrom(request);
  if (!token) return { status: 'anonymous' };
  const result = await verifyAccessJwt(token, config, options);
  if (!result.ok) return { status: 'invalid', reason: result.reason };
  return { status: 'ok', identity: result.identity, service: result.service, expiresAt: result.expiresAt };
}
