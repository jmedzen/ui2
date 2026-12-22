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

/** Minimal R2 surface used by the media cache. */
export interface R2ObjectInfo {
  key: string;
  size: number;
  httpMetadata?: { contentType?: string };
}

export interface R2ObjectBody extends R2ObjectInfo {
  body: ReadableStream<Uint8Array>;
}

export interface R2Bucket {
  head(key: string): Promise<R2ObjectInfo | null>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectBody | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | string,
    options?: { httpMetadata?: { contentType?: string } }
  ): Promise<R2ObjectInfo | null>;
  delete(keys: string | string[]): Promise<void>;
  /** Lists objects (one Class A operation per page of up to 1,000). */
  list?(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: Array<R2ObjectInfo & { uploaded?: Date }>;
    truncated: boolean;
    cursor?: string;
  }>;
}

/** Bindings and vars declared in wrangler.jsonc. */
export interface WorkersEnv {
  DB?: D1Database;
  MEDIA?: R2Bucket;
  /** Workers Static Assets. */
  ASSETS?: { fetch(request: Request): Promise<Response> };
  SITE_URL?: string;
  /** "off" disables the R2 media cache (pure pass-through). */
  MEDIA_CACHE?: string;
  /** Total R2 cache budget in bytes. */
  MEDIA_CACHE_MAX_BYTES?: string;
  /** Largest single object that is cached, in bytes. */
  MEDIA_CACHE_MAX_FILE_BYTES?: string;
  /** Cloudflare Access team domain, e.g. "example.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN?: string;
  /** Audience (AUD) tag of the Access application guarding the admin. */
  ACCESS_AUD?: string;
  /** Cross-device sync limits (audit S1); see syncCode.ts. */
  SYNC_MAX_VAULTS?: string;
  SYNC_MAX_NEW_PER_DAY?: string;
  SYNC_MAX_NEW_PER_IP?: string;
  /** Daily scan + repair schedule (stage 5); see dailySchedule.ts. */
  DAILY_MAINTENANCE?: string;
  DAILY_MAINTENANCE_TIME?: string;
  DAILY_MAINTENANCE_TZ?: string;
}

interface WorkersContext {
  env?: WorkersEnv;
  ctx?: { waitUntil(promise: Promise<unknown>): void };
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
function workersContext(): WorkersContext | undefined {
  return (globalThis as Record<symbol, WorkersContext | undefined>)[CLOUDFLARE_CONTEXT];
}

export function workersEnv(): WorkersEnv | null {
  return workersContext()?.env ?? null;
}

/**
 * Keeps background work alive after the response is sent. Outside Workers (or
 * without a request context) the promise simply runs unawaited, as before.
 */
export function runInBackground(promise: Promise<unknown>): void {
  const guarded = promise.catch((error: unknown) => console.error('[Background] Task failed:', error));
  workersContext()?.ctx?.waitUntil(guarded);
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

