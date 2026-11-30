import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';

import { GET as getSession } from '@/app/api/admin/session/route';
import { POST as postScan } from '@/app/api/scan/route';
import { POST as postHeal } from '@/app/api/health-check/route';
import { readJsonBodyLimited } from '@/lib/adminAuth';

/**
 * Admin sign-in is Cloudflare Access only.
 *
 * The password/TOTP session login, its CLI and TASK_API_TOKEN as an admin
 * credential were removed when the app became Cloudflare-only. The Access
 * verifier itself, CSRF on Access-authenticated writes, service tokens and the
 * D1 audit trail are covered in workers-access.test.ts; this suite pins down
 * that nothing of the old login survives and that the gate fails closed
 * outside Workers when Access is not configured.
 */

const ROOT = process.cwd();
const HOST = 'http://localhost:8410';

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function withoutAccessEnv(t: { after: (fn: () => void) => void }): void {
  const saved = {
    ACCESS_TEAM_DOMAIN: process.env.ACCESS_TEAM_DOMAIN,
    ACCESS_AUD: process.env.ACCESS_AUD,
    TASK_API_TOKEN: process.env.TASK_API_TOKEN
  };
  delete process.env.ACCESS_TEAM_DOMAIN;
  delete process.env.ACCESS_AUD;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function adminPost(url: string, extra: Record<string, string> = {}): Request {
  return new Request(`${HOST}${url}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: HOST,
      'x-admin-request': '1',
      'sec-fetch-site': 'same-origin',
      ...extra
    },
    body: '{}'
  });
}

test('the password/TOTP login is gone: routes, libraries, CLI and UI', () => {
  for (const rel of [
    'src/app/api/admin/login/route.ts',
    'src/app/api/admin/logout/route.ts',
    'src/app/api/admin/password/route.ts',
    'src/app/api/admin/totp/route.ts',
    'src/lib/adminPassword.ts',
    'src/lib/adminSession.ts',
    'src/lib/adminRateLimit.ts',
    'src/lib/totp.ts',
    'src/lib/passwordPolicy.ts',
    'src/components/AdminSecurityPanel.tsx',
    'scripts/admin-password.mjs'
  ]) {
    assert.ok(!fs.existsSync(path.join(ROOT, rel)), `${rel} must be removed`);
  }

  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.scripts['admin:password'], undefined, 'the password CLI script must be removed');

  const modal = stripComments(read('src/components/SettingsModal.tsx'));
  assert.doesNotMatch(modal, /type="password"/, 'the settings panel must not ask for a password');
  assert.doesNotMatch(modal, /\/api\/admin\/(login|logout|password|totp)/, 'no calls to the removed endpoints');
  assert.match(modal, /使用 Cloudflare Access 登入/, 'anonymous visitors get the Access sign-in link');
});

test('outside Workers, admin actions fail closed until Access is configured', async (t) => {
  withoutAccessEnv(t);

  for (const res of [await postScan(adminPost('/api/scan')), await postHeal(adminPost('/api/health-check'))]) {
    assert.strictEqual(res.status, 503);
    assert.strictEqual((await res.json()).code, 'ADMIN_ACCESS_NOT_CONFIGURED');
  }

  const session = await getSession(new Request(`${HOST}/api/admin/session`));
  assert.strictEqual(session.status, 200);
  const data = await session.json();
  assert.strictEqual(data.authMode, 'access');
  assert.strictEqual(data.configured, false);
  assert.strictEqual(data.authenticated, false);
  for (const key of ['passwordChangeable', 'totpEnabled', 'totpManageable', 'tokenConfigured']) {
    assert.ok(!(key in data), `${key} belonged to the password login and must be gone`);
  }
});

test('TASK_API_TOKEN no longer authorizes admin actions', async (t) => {
  withoutAccessEnv(t);
  process.env.TASK_API_TOKEN = 'retired-automation-token';

  const tokenHeaders: Record<string, string>[] = [
    { 'x-task-token': 'retired-automation-token' },
    { authorization: 'Bearer retired-automation-token' }
  ];
  for (const headers of tokenHeaders) {
    const res = await postScan(adminPost('/api/scan', headers));
    assert.notStrictEqual(res.status, 200, 'the old token must not start a scan');
    assert.strictEqual((await res.json()).code, 'ADMIN_ACCESS_NOT_CONFIGURED');
  }
});

test('admin request bodies are bounded before they are buffered', async () => {
  const big = new Request(`${HOST}/api/admin/site-url`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ siteUrl: `https://example.org/${'x'.repeat(8192)}` })
  });
  const tooLarge = await readJsonBodyLimited(big);
  assert.deepStrictEqual(tooLarge, { ok: false, status: 413, message: 'Request body too large' });

  const malformed = await readJsonBodyLimited(
    new Request(`${HOST}/x`, { method: 'POST', body: '{not json' })
  );
  assert.strictEqual(malformed.ok, false);
  assert.strictEqual(!malformed.ok && malformed.status, 400);

  const fine = await readJsonBodyLimited(
    new Request(`${HOST}/x`, { method: 'POST', body: '{"siteUrl":"https://example.org"}' })
  );
  assert.deepStrictEqual(fine, { ok: true, value: { siteUrl: 'https://example.org' } });
});

test('admin-only UI — anonymous visitors are not shown management controls', () => {
  const modal = stripComments(read('src/components/SettingsModal.tsx'));

  assert.match(
    modal,
    /\{isAdminAuthenticated && \(\s*<div className="log-action-toolbar">/,
    'the action toolbar must be rendered only for an authenticated admin'
  );
  assert.doesNotMatch(
    modal,
    /disabled=\{!isAdminAuthenticated \|\|/,
    'a hidden control does not need an auth-based disabled flag'
  );
  assert.match(
    modal,
    /\{isAdminAuthenticated && \(\s*<div className="log-stats-bar">/,
    'the operational stat cards must be admin-only'
  );
  assert.match(
    modal,
    /\{isAdminAuthenticated && !logsRestricted && \(\s*<div className="log-window-wrapper">/,
    'the log window must be admin-only'
  );
  assert.match(
    modal,
    /\) : isAdminAuthenticated \? \(/,
    'the authenticated branch must gate the session row and the site URL panel'
  );
  assert.match(modal, /className="admin-login-form"/, 'the sign-in card must remain reachable');
});

test('admin-only UI — the log poll does not run for anonymous visitors', () => {
  const modal = stripComments(read('src/components/SettingsModal.tsx'));
  const pollStart = modal.indexOf("activeTab !== 'logs'");
  assert.ok(pollStart > 0);
  const pollEffect = modal.slice(pollStart, pollStart + 400);

  assert.match(pollEffect, /!isAdminAuthenticated\) return;/, 'the 3s poll must stop when there is no admin');
  assert.match(
    modal,
    /\}, \[isOpen, activeTab, isAdminAuthenticated, fetchLogs\]\);/,
    'the poll effect must depend on the sign-in state'
  );
});
