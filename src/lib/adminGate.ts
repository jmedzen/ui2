import {
  authorizeAdminRequest,
  checkAdminCsrf,
  getAdminAuthStatus,
  getOptionalAdminAuth,
  isCrossSiteRequest,
  type AdminAuthOptions,
  type AdminAuthResult,
  type AdminAuthStatus
} from './adminAuth';
import { ACCESS_LOGIN_PATH, ACCESS_LOGOUT_PATH, accessIdentityFor } from './accessAuth';
import { isWorkers } from './platform';
import { resolveSiteUrl } from './site';

/**
 * One entry point for admin authorization on both deployments.
 *
 * Docker keeps the password session and TASK_API_TOKEN (adminAuth.ts) until
 * the migration's last stage; the Workers build authorizes with Cloudflare
 * Access instead. Routes call these async helpers and stay unaware of which
 * one applies.
 */

export type AdminGateSuccess =
  | Extract<AdminAuthResult, { ok: true }>
  | { ok: true; via: 'access'; identity: string; service: boolean; expiresAt: number };

export type AdminGateResult =
  | AdminGateSuccess
  | Extract<AdminAuthResult, { ok: false }>
  | { ok: false; status: 401 | 403 | 503; code: 'ADMIN_ACCESS_NOT_CONFIGURED' | 'ADMIN_ACCESS_INVALID'; message: string };

/** Who performed an admin action, for the audit trail. */
export function adminActor(auth: AdminGateSuccess): string {
  return auth.via === 'access' ? auth.identity : auth.via;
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

/** Authorizes a state-changing admin endpoint. */
export async function authorizeAdmin(request: Request, options: AdminAuthOptions = {}): Promise<AdminGateResult> {
  if (isWorkers()) return authorizeWithAccess(request, options);
  return authorizeAdminRequest(request, options);
}

/** Admin identity for read-only endpoints, or null for an anonymous caller. */
export async function optionalAdmin(request: Request, options: AdminAuthOptions = {}): Promise<AdminGateSuccess | null> {
  if (!isWorkers()) return getOptionalAdminAuth(request, options);
  const result = await authorizeWithAccess(request, { ...options, requireCsrf: false });
  return result.ok ? result : null;
}

export interface WorkersAdminStatus extends AdminAuthStatus {
  authMode: 'access';
  identity: string | null;
  loginUrl: string;
  logoutUrl: string;
}

/** Session status for the settings panel. */
export async function adminStatus(request: Request): Promise<(AdminAuthStatus & { authMode: 'password' }) | WorkersAdminStatus> {
  if (!isWorkers()) return { ...getAdminAuthStatus(request), authMode: 'password' };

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
    tokenConfigured: false,
    passwordChangeable: false,
    totpEnabled: false,
    totpManageable: false,
    siteUrl: site.origin,
    siteUrlSource: site.source,
    siteUrlLocked: site.source === 'environment'
  };
}
