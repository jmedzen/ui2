import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { GET as getSession } from '@/app/api/admin/session/route';
import { GET as getSiteUrl, POST as postSiteUrl } from '@/app/api/admin/site-url/route';
import { POST as postPassword } from '@/app/api/admin/password/route';
import { POST as postTotp } from '@/app/api/admin/totp/route';
import { POST as postLogout } from '@/app/api/admin/logout/route';
import { GET as getScan, POST as postScan } from '@/app/api/scan/route';
import { POST as postHeal } from '@/app/api/health-check/route';
import { GET as getAccessEntry } from '@/app/admin/access/route';
import { accessConfig, resetAccessKeyCache, verifyAccessJwt, type AccessConfig } from '@/lib/accessAuth';
import { insertAuditRow, readRecentAuditLines } from '@/lib/adminAudit';
import type { D1Database, D1PreparedStatement } from '@/lib/platform';
import { buildCatalogSql } from '../scripts/cf-import-catalog.mjs';

/**
 * Cloudflare Workers migration, stage 3: admin sign-in through Cloudflare
 * Access. Tokens are signed here with a generated RSA key whose public half is
 * served as the team's JWKS by a stubbed fetch, so the verifier runs its real
 * WebCrypto path.
 */

const ROOT = process.cwd();
const CONTEXT = Symbol.for('__cloudflare-context__');
const TEAM = 'team.cloudflareaccess.com';
const AUD = 'aud-tag-123';
const CONFIG: AccessConfig = { teamDomain: TEAM, audiences: [AUD] };
const ORIGIN = 'https://ui2.example.org';

function fakeD1(db: DatabaseSync): D1Database {
  const prepare = (query: string, params: unknown[] = []): D1PreparedStatement => ({
    bind: (...values: unknown[]) => prepare(query, values),
    first: async <T>() => (db.prepare(query).get(...(params as never[])) as T | undefined) ?? null,
    all: async <T>() => ({ results: db.prepare(query).all(...(params as never[])) as T[] }),
    run: async () => db.prepare(query).run(...(params as never[]))
  });
  return { prepare: (q) => prepare(q), batch: async (stmts) => Promise.all(stmts.map((s) => s.run())) };
}

function migratedDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).sort()) {
    db.exec(fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf-8'));
  }
  const source = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'data', 'courses_db.json'), 'utf-8'));
  db.exec(buildCatalogSql(source, 'v-test'));
  return db;
}

/* ------------------------------------------------------------------ *
 * Token minting
 * ------------------------------------------------------------------ */

const rsa = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
let keyPair: CryptoKeyPair;
let otherPair: CryptoKeyPair;
let publicJwk: JsonWebKey;
test.before(async () => {
  keyPair = (await crypto.subtle.generateKey(rsa, true, ['sign', 'verify'])) as CryptoKeyPair;
  otherPair = (await crypto.subtle.generateKey(rsa, true, ['sign', 'verify'])) as CryptoKeyPair;
  publicJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
});
const KID = 'kid-1';

let certFetches = 0;
const realFetch = globalThis.fetch;
function certsFetch(url: string): Promise<Response> {
  assert.strictEqual(url, `https://${TEAM}/cdn-cgi/access/certs`);
  certFetches += 1;
  return Promise.resolve(Response.json({ keys: [{ ...publicJwk, kid: KID, alg: 'RS256' }] }));
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const b64json = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

async function mint(
  claims: Record<string, unknown> = {},
  options: { header?: Record<string, unknown>; key?: CryptoKey } = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = b64json({ alg: 'RS256', kid: KID, typ: 'JWT', ...options.header });
  const payload = b64json({
    iss: `https://${TEAM}`,
    aud: [AUD],
    email: 'admin@example.org',
    iat: now,
    nbf: now,
    exp: now + 3600,
    type: 'app',
    ...claims
  });
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    options.key ?? keyPair.privateKey,
    new TextEncoder().encode(`${header}.${payload}`)
  );
  return `${header}.${payload}.${b64url(new Uint8Array(signature))}`;
}

/** Runs `fn` as the Workers build with Access configured (or not). */
async function asWorkers<T>(
  db: DatabaseSync,
  fn: () => Promise<T>,
  vars: Record<string, string> = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }
): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Cloudflare-Workers' }, configurable: true, writable: true });
  const pending: Promise<unknown>[] = [];
  (globalThis as Record<symbol, unknown>)[CONTEXT] = {
    env: { DB: fakeD1(db), SITE_URL: 'https://ui2.mahabodhi.co', ...vars },
    ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p) }
  };
  globalThis.fetch = ((input: RequestInfo | URL) =>
    String(input).startsWith(`https://${TEAM}/`)
      ? certsFetch(String(input))
      : Promise.resolve(new Response('offline', { status: 503 }))) as typeof fetch;
  try {
    const result = await fn();
    await Promise.all(pending);
    return result;
  } finally {
    globalThis.fetch = realFetch;
    delete (globalThis as Record<symbol, unknown>)[CONTEXT];
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete (globalThis as Record<string, unknown>).navigator;
  }
}

function adminRequest(
  url: string,
  init: { method?: string; token?: string; via?: 'header' | 'cookie'; csrf?: boolean; body?: unknown } = {}
): Request {
  const headers: Record<string, string> = {};
  if (init.token) {
    if (init.via === 'header') headers['cf-access-jwt-assertion'] = init.token;
    else headers.cookie = `theme=dark; CF_Authorization=${init.token}`;
  }
  if (init.csrf === true || (init.csrf !== false && init.method === 'POST')) {
    headers['x-admin-request'] = '1';
    headers.origin = ORIGIN;
    headers['sec-fetch-site'] = 'same-origin';
  }
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`${ORIGIN}${url}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body)
  });
}

/* ------------------------------------------------------------------ *
 * Verifier
 * ------------------------------------------------------------------ */

test('verifyAccessJwt accepts a valid user token and caches the keys', async () => {
  resetAccessKeyCache();
  certFetches = 0;
  const token = await mint();
  for (let i = 0; i < 3; i += 1) {
    const result = await verifyAccessJwt(token, CONFIG, { fetchImpl: certsFetch });
    assert.ok(result.ok);
    assert.strictEqual(result.identity, 'admin@example.org');
    assert.strictEqual(result.service, false);
  }
  assert.strictEqual(certFetches, 1, 'keys are fetched once per isolate');
});

test('verifyAccessJwt identifies service tokens by common_name', async () => {
  resetAccessKeyCache();
  const token = await mint({ email: '', common_name: 'client-id.access' });
  const result = await verifyAccessJwt(token, CONFIG, { fetchImpl: certsFetch });
  assert.ok(result.ok);
  assert.strictEqual(result.identity, 'client-id.access');
  assert.strictEqual(result.service, true);
});

test('verifyAccessJwt rejects forged, foreign and stale tokens', async () => {
  resetAccessKeyCache();
  const now = Math.floor(Date.now() / 1000);
  const cases: Array<[string, Promise<string> | string, string]> = [
    ['wrong key', mint({}, { key: otherPair.privateKey }), 'signature'],
    ['other audience', mint({ aud: ['someone-else'] }), 'audience'],
    ['other team', mint({ iss: 'https://evil.cloudflareaccess.com' }), 'issuer'],
    ['expired', mint({ exp: now - 600 }), 'expired'],
    ['not yet valid', mint({ nbf: now + 600 }), 'expired'],
    ['no identity', mint({ email: '' }), 'identity'],
    ['alg none', mint({}, { header: { alg: 'none' } }), 'algorithm'],
    ['HS256', mint({}, { header: { alg: 'HS256' } }), 'algorithm'],
    ['unknown kid', mint({}, { header: { kid: 'nope' } }), 'key'],
    ['garbage', 'a.b', 'malformed'],
    ['bad json', 'e30.!!!.x', 'malformed']
  ];
  for (const [label, token, reason] of cases) {
    const result = await verifyAccessJwt(await token, CONFIG, { fetchImpl: certsFetch });
    assert.deepStrictEqual(result, { ok: false, reason }, label);
  }

  // A tampered payload breaks the signature.
  const [h, , s] = (await mint()).split('.');
  const tampered = `${h}.${b64json({ iss: `https://${TEAM}`, aud: [AUD], email: 'attacker@example.org', exp: now + 3600 })}.${s}`;
  assert.deepStrictEqual(await verifyAccessJwt(tampered, CONFIG, { fetchImpl: certsFetch }), { ok: false, reason: 'signature' });
});

test('ACCESS_AUD can list the AUD tags of several Access applications', async () => {
  resetAccessKeyCache();
  const both: AccessConfig = { teamDomain: TEAM, audiences: ['workers-dev-app', AUD] };
  assert.ok((await verifyAccessJwt(await mint(), both, { fetchImpl: certsFetch })).ok);
  assert.ok((await verifyAccessJwt(await mint({ aud: ['workers-dev-app'] }), both, { fetchImpl: certsFetch })).ok);
  assert.deepStrictEqual(await verifyAccessJwt(await mint({ aud: ['third-app'] }), both, { fetchImpl: certsFetch }), {
    ok: false,
    reason: 'audience'
  });

  const db = migratedDb();
  const config = await asWorkers(db, async () => accessConfig(), { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: ' workers-dev-app , aud-tag-123 ,' });
  assert.deepStrictEqual(config, { teamDomain: TEAM, audiences: ['workers-dev-app', AUD] });
});

test('verifyAccessJwt fails closed when the keys cannot be fetched', async () => {
  resetAccessKeyCache();
  const result = await verifyAccessJwt(await mint(), CONFIG, {
    fetchImpl: () => Promise.resolve(new Response('down', { status: 502 }))
  });
  assert.deepStrictEqual(result, { ok: false, reason: 'key' });
});

/* ------------------------------------------------------------------ *
 * Routes on the Workers build
 * ------------------------------------------------------------------ */

test('session reports Access sign-in state', async () => {
  resetAccessKeyCache();
  const token = await mint();
  await asWorkers(migratedDb(), async () => {
    const anon = await (await getSession(adminRequest('/api/admin/session'))).json();
    assert.strictEqual(anon.authMode, 'access');
    assert.strictEqual(anon.configured, true);
    assert.strictEqual(anon.authenticated, false);
    assert.strictEqual(anon.loginUrl, '/admin/access');
    assert.strictEqual(anon.siteUrlLocked, true);

    const signedIn = await (await getSession(adminRequest('/api/admin/session', { token }))).json();
    assert.strictEqual(signedIn.authenticated, true);
    assert.strictEqual(signedIn.identity, 'admin@example.org');
    assert.strictEqual(signedIn.passwordChangeable, false);
    assert.ok(signedIn.expiresAt > Date.now());

    const forged = await mint({}, { key: otherPair.privateKey });
    const rejected = await (await getSession(adminRequest('/api/admin/session', { token: forged }))).json();
    assert.strictEqual(rejected.authenticated, false);
  });

  await asWorkers(migratedDb(), async () => {
    const res = await (await getSession(adminRequest('/api/admin/session'))).json();
    assert.strictEqual(res.configured, false);
  }, {});
});

test('admin writes require a verified token and same-origin proof', async () => {
  resetAccessKeyCache();
  const token = await mint();
  await asWorkers(migratedDb(), async () => {
    const anon = await postSiteUrl(adminRequest('/api/admin/site-url', { method: 'POST', body: { siteUrl: 'https://x.org' } }));
    assert.strictEqual(anon.status, 401);

    const noCsrf = await postSiteUrl(
      adminRequest('/api/admin/site-url', { method: 'POST', token, csrf: false, body: { siteUrl: 'https://x.org' } })
    );
    assert.strictEqual(noCsrf.status, 403, 'the Access cookie alone cannot change state');

    const crossSite = adminRequest('/api/admin/site-url', { method: 'POST', token, body: { siteUrl: 'https://x.org' } });
    crossSite.headers.set('sec-fetch-site', 'cross-site');
    assert.strictEqual((await postSiteUrl(crossSite)).status, 403);

    // Signed in: SITE_URL is a Workers var, so the panel is read-only.
    const signedIn = await postSiteUrl(
      adminRequest('/api/admin/site-url', { method: 'POST', token, body: { siteUrl: 'https://x.org' } })
    );
    assert.strictEqual(signedIn.status, 409);
    assert.strictEqual((await signedIn.json()).code, 'SITE_URL_MANAGED_EXTERNALLY');

    const read = await getSiteUrl(adminRequest('/api/admin/site-url', { token, csrf: true }));
    assert.strictEqual(read.status, 200);
    assert.strictEqual((await read.json()).siteUrl, 'https://ui2.mahabodhi.co');
  });
});

test('service tokens may run maintenance but not change the site identity', async () => {
  resetAccessKeyCache();
  const service = await mint({ email: '', common_name: 'cron.access' });
  await asWorkers(migratedDb(), async () => {
    const site = await postSiteUrl(
      adminRequest('/api/admin/site-url', { method: 'POST', token: service, via: 'header', csrf: false, body: { reset: true } })
    );
    assert.strictEqual(site.status, 403);

    const scan = await postScan(adminRequest('/api/scan', { method: 'POST', token: service, via: 'header', csrf: false }));
    assert.strictEqual(scan.status, 200);
    assert.strictEqual((await scan.json()).status, 'started');
  });
});

test('password, TOTP and logout endpoints are retired on Workers', async () => {
  await asWorkers(migratedDb(), async () => {
    for (const handler of [postPassword, postTotp, postLogout]) {
      const res = await handler(adminRequest('/api/admin/x', { method: 'POST', body: {} }));
      assert.strictEqual(res.status, 410);
      assert.strictEqual((await res.json()).code, 'ADMIN_MANAGED_BY_ACCESS');
    }
  });
});

test('admin actions are audited in D1 and shown only to a signed-in admin', async () => {
  resetAccessKeyCache();
  const token = await mint();
  const db = migratedDb();
  await asWorkers(db, async () => {
    const scan = adminRequest('/api/scan', { method: 'POST', token });
    scan.headers.set('cf-connecting-ip', '203.0.113.7');
    await postScan(scan);
    await postHeal(adminRequest('/api/health-check', { method: 'POST', token }));
  });

  const rows = db.prepare('SELECT event, fields FROM admin_audit ORDER BY id').all() as { event: string; fields: string }[];
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(
    rows.map((r) => JSON.parse(r.fields).action),
    ['scan', 'heal']
  );
  assert.strictEqual(JSON.parse(rows[0].fields).actor, 'admin@example.org');
  assert.strictEqual(JSON.parse(rows[0].fields).ip, '203.0.113.7', 'Workers audits the edge-supplied client IP');

  await asWorkers(db, async () => {
    const anon = await (await getScan(adminRequest('/api/scan'))).json();
    assert.strictEqual(anon.logsRestricted, true);
    assert.strictEqual(anon.recentLogs, undefined);
    assert.strictEqual(anon.totalCourses, 684);
    assert.strictEqual(anon.lastScan, '2026-10-21 07:13:42');

    const admin = await (await getScan(adminRequest('/api/scan', { token }))).json();
    assert.strictEqual(admin.logsRestricted, false);
    assert.match(admin.recentLogs, /event=admin_action action=scan .*actor=admin@example\.org/);
  });
});

test('audit retention drops rows older than 180 days', async () => {
  const db = migratedDb();
  const d1 = fakeD1(db);
  const now = 2_000_000_000;
  await insertAuditRow(d1, 'old', { a: 1 }, now - 181 * 86400);
  await insertAuditRow(d1, 'new', { note: 'line\nbreak' }, now);
  const lines = await readRecentAuditLines(d1);
  assert.doesNotMatch(lines, /event=old/);
  assert.match(lines, /event=new note=line break$/);
});

test('the Access entry path redirects a signed-in admin back to the panel', async () => {
  resetAccessKeyCache();
  const token = await mint();
  await asWorkers(migratedDb(), async () => {
    const ok = await getAccessEntry(adminRequest('/admin/access', { token, via: 'header' }));
    assert.strictEqual(ok.status, 303);
    assert.strictEqual(ok.headers.get('location'), `${ORIGIN}/#admin`);

    const anon = await getAccessEntry(adminRequest('/admin/access'));
    assert.strictEqual(anon.status, 401);
  });
  // Docker build: the path does not exist.
  assert.strictEqual((await getAccessEntry(adminRequest('/admin/access'))).status, 404);
});
