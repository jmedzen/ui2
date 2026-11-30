/**
 * Runtime detection for the Cloudflare Workers migration.
 *
 * The same build serves two deployments while the migration is in progress:
 * the Docker image (Node.js, local filesystem, Python scanner) and the Workers
 * build produced by OpenNext. Code that touches the filesystem, spawns
 * processes or keeps a disk cache must branch on `isWorkers()` until the Docker
 * deployment is retired.
 *
 * Detection uses `navigator.userAgent`, which workerd fixes to
 * "Cloudflare-Workers". Node reports "Node.js/<version>", so the check is
 * false under `next start`, `next dev` and the test runner.
 */

/** Minimal D1 surface used by this app, so no Workers type package is needed. */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
}

/** Bindings declared in wrangler.jsonc. */
export interface WorkersEnv {
  DB?: D1Database;
  SITE_URL?: string;
}

const CLOUDFLARE_CONTEXT = Symbol.for('__cloudflare-context__');

export function isWorkers(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}

/**
 * The bindings of the current request, or null outside Workers.
 *
 * OpenNext stores the request context on this global symbol; reading it
 * directly (rather than importing `getCloudflareContext`) keeps the adapter out
 * of the Docker image, where it is only a dev dependency.
 */
export function workersEnv(): WorkersEnv | null {
  const ctx = (globalThis as Record<symbol, { env?: WorkersEnv } | undefined>)[CLOUDFLARE_CONTEXT];
  return ctx?.env ?? null;
}

/** The D1 binding, or null when it is not configured. */
export function workersDb(): D1Database | null {
  return workersEnv()?.DB ?? null;
}

/** JSON body for features that are not yet available on the Workers build. */
export const WORKERS_UNAVAILABLE = {
  error: '此功能尚未在 Cloudflare 版本啟用，請使用原本的網站進行管理。',
  code: 'WORKERS_FEATURE_UNAVAILABLE'
} as const;
