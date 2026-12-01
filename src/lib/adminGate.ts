import {
  checkAdminCsrf,
  isCrossSiteRequest,
  type AdminAuthFailureCode,
  type AdminAuthOptions
} from './adminAuth';
import { ACCESS_LOGIN_PATH, ACCESS_LOGOUT_PATH, accessIdentityFor } from './accessAuth';
import { resolveSiteUrl } from './site';
import { appendAdminAudit } from './adminAudit';
import { clientKeyFor } from './clientIp';

/**
 * Admin authorization: Cloudflare Access only.
 *
 * The password/TOTP session login and TASK_API_TOKEN were removed when the app
 * became Cloudflare-only. A person signs in through Access; automation uses an
 * Access service token. Outside Workers (local `next dev`, tests) the same
 * check runs against ACCESS_TEAM_DOMAIN / ACCESS_AUD from process.env, and
 * without them every admin action answers 503 ADMIN_ACCESS_NOT_CONFIGURED.
 */

export type AdminGateSuccess = {
  ok: true;
  via: 'access';
  identity: string;
  service: boolean;
  expiresAt: number;
};

export type AdminGateResult =
  | AdminGateSuccess
  | { ok: false; status: 401 | 403 | 503; code: AdminAuthFailureCode | 'ADMIN_ACCESS_NOT_CONFIGURED' | 'ADMIN_ACCESS_INVALID'; message: string };

/** Who performed an admin action, for the audit trail. */
export function adminActor(auth: AdminGateSuccess): string {
  return auth.identity;
}

async function authorizeWithAccess(request: Request, options: AdminAuthOptions): Promise<AdminGateResult> {
  if (isCrossSiteRequest(request)) {
    return { ok: false, status: 403, code: 'ADMIN_CSRF_REJECTED', message: 'Cross-site admin request rejected' };
  }

  const access = await accessIdentityFor(request);
  if (access.status === 'unconfigured') {
    return {
      ok: false,
      status: 503,
      code: 'ADMIN_ACCESS_NOT_CONFIGURED',
      message: 'Cloudflare Access is not configured for this deployment (ACCESS_TEAM_DOMAIN, ACCESS_AUD).'
    };
  }
  if (access.status === 'anonymous') {
    return { ok: false, status: 401, code: 'ADMIN_LOGIN_REQUIRED', message: 'Admin login required' };
  }
  if (access.status === 'invalid') {
    return { ok: false, status: 401, code: 'ADMIN_ACCESS_INVALID', message: 'Cloudflare Access token rejected' };
  }

  if (access.service) {
    // Service tokens are the Workers counterpart of TASK_API_TOKEN, so the
    // same allowToken switch governs them. They carry no browser cookie, so
    // the CSRF checks do not apply.
    if (options.allowToken === false) {
      return { ok: false, status: 403, code: 'INVALID_AUTOMATION_TOKEN', message: 'Automation tokens cannot perform this action' };
    }
  } else if (options.requireCsrf !== false && !checkAdminCsrf(request)) {
    // A browser's Access cookie rides along on any request to this host, so a
    // state change must prove it came from this site's own pages.
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_CSRF_REJECTED',
      message: 'Request rejected: missing or invalid CSRF/origin headers'
    };
  }

  return { ok: true, via: 'access', identity: access.identity, service: access.service, expiresAt: access.expiresAt };
}

/**
 * Refused admin requests worth an audit row (audit S9), bounded per isolate so
 * a flood of refused requests cannot turn into a flood of D1 writes against
 * the Free plan's daily budget.
 */
const DENIAL_AUDIT_WINDOW_MS = 60_000;
const DENIAL_AUDIT_MAX_PER_WINDOW = 10;
let denialWindowStart = 0;
let denialsInWindow = 0;

function recordDenial(request: Request, result: Exclude<AdminGateResult, AdminGateSuccess>): void {
  // A missing configuration is an operator problem, not an attempt.
  if (result.code === 'ADMIN_ACCESS_NOT_CONFIGURED') return;
  const now = Date.now();
  if (now - denialWindowStart >= DENIAL_AUDIT_WINDOW_MS) {
    denialWindowStart = now;
    denialsInWindow = 0;
  }
  if (denialsInWindow >= DENIAL_AUDIT_MAX_PER_WINDOW) return;
  denialsInWindow += 1;
  let pathname = '';
  try {
    pathname = new URL(request.url).pathname;
  } catch {}
  appendAdminAudit('admin_denied', {
    code: result.code,
    method: request.method,
    path: pathname,
    ip: clientKeyFor(request)
  });
}

/** Authorizes a state-changing admin endpoint. */
export async function authorizeAdmin(request: Request, options: AdminAuthOptions = {}): Promise<AdminGateResult> {
  const result = await authorizeWithAccess(request, options);
  if (!result.ok) recordDenial(request, result);
  return result;
}

/**
 * The admin behind a read request, or null.
 *
 * Read endpoints stay public and only add operational detail (logs, lock
 * holder) for a signed-in admin, so no CSRF proof is required here.
 */
export async function optionalAdmin(request: Request, options: AdminAuthOptions = {}): Promise<AdminGateSuccess | null> {
  const result = await authorizeWithAccess(request, { ...options, requireCsrf: false });
  return result.ok ? result : null;
}

/** What the settings panel shows about the admin sign-in. */
export interface AdminStatus {
  authMode: 'access';
  authenticated: boolean;
  /** False when ACCESS_TEAM_DOMAIN / ACCESS_AUD are missing. */
  configured: boolean;
  expiresAt: number | null;
  identity: string | null;
  loginUrl: string;
  logoutUrl: string;
  /** Canonical origin behind og:url and <link rel="canonical">. */
  siteUrl: string;
  siteUrlSource: 'environment' | 'settings' | 'default';
  /** True when SITE_URL pins the origin and the panel must be read-only. */
  siteUrlLocked: boolean;
}

/** Session status for the settings panel. */
export async function adminStatus(request: Request): Promise<AdminStatus> {
  const site = resolveSiteUrl();
  const access = await accessIdentityFor(request);
  const authenticated = access.status === 'ok' && !access.service;
  return {
    authMode: 'access',
    authenticated,
    configured: access.status !== 'unconfigured',
    expiresAt: authenticated ? access.expiresAt : null,
    identity: authenticated ? access.identity : null,
    loginUrl: ACCESS_LOGIN_PATH,
    logoutUrl: ACCESS_LOGOUT_PATH,
    siteUrl: site.origin,
    siteUrlSource: site.source,
    siteUrlLocked: site.source === 'environment'
  };
}
