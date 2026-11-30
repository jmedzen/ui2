import { isWorkers } from '@/lib/platform';

/**
 * Server-startup maintenance.
 *
 * `register` runs once when a Next.js server instance boots, which is the only
 * reliable place to fix up state left behind by a previous process. Two things
 * are done here:
 *
 * 1. Orphaned locks are cleared. A scan interrupted by `docker compose restart`
 *    left `data/logs/scan.lock` on the mounted volume; because the lock was
 *    judged purely by age, every trigger for the next 30 minutes answered
 *    "A scan or repair task is already running" with nothing actually running.
 *
 * 2. The data directory is probed for writability. Running as the unprivileged
 *    `node` user against a root-owned bind mount is the other way the lock path
 *    fails, and it is better reported once at boot than as a mysterious error
 *    the first time someone presses a maintenance button.
 */
export async function register(): Promise<void> {
  // Only meaningful on the Node.js server; the Edge runtime has no filesystem.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  // The Workers build also reports the nodejs runtime, but has no writable data
  // directory, no Python and no long-lived process for timers. Its catalog is
  // in D1 and its maintenance moves to Cron Triggers (migration stages 4-5).
  if (isWorkers()) return;

  const { reclaimOrphanedLock, checkLogDirWritable, isTaskTokenExplicit } = await import('@/lib/serverTasks');
  const { readAdminCredential } = await import('@/lib/adminPassword');

  // Report the admin authentication state without printing any secret. Human
  // admin actions (scan/repair) use a password-backed session; TASK_API_TOKEN is
  // only an optional credential for cron/CI/scripts.
  const credential = readAdminCredential();
  if (credential.ok) {
    console.log(`[Boot] Admin password authentication is enabled (source: ${credential.source}).`);
    if (credential.updatedAt) {
      console.log(`[Boot] Admin credential updated at ${credential.updatedAt}.`);
    }
    if (credential.warning) {
      console.warn(`[Boot] ${credential.warning}`);
    }
  } else if (credential.reason === 'missing') {
    console.warn(
      '[Boot] No admin password is configured. Scan/repair actions are disabled until you run ' +
        '"node scripts/admin-password.mjs" (inside Docker: docker compose exec -it -u node ui2 node scripts/admin-password.mjs) ' +
        'or set ADMIN_PASSWORD_HASH. Viewing the catalog is unaffected.'
    );
  } else {
    console.error(`[Boot] Admin credentials are unavailable or invalid (${credential.reason}): ${credential.message}`);
  }

  if (isTaskTokenExplicit()) {
    console.log('[Boot] Automation token is enabled for scripted scan/repair calls (TASK_API_TOKEN).');
  } else {
    console.log('[Boot] No automation token configured (TASK_API_TOKEN unset). The admin UI uses password login.');
  }

  const { isTrustedProxy } = await import('@/lib/clientIp');
  if (!isTrustedProxy() && process.env.NODE_ENV === 'production') {
    console.warn(
      '[Boot] TRUST_PROXY is not set: client addresses are not trusted, so every caller shares ONE ' +
        'login and rate-limit budget. Behind Caddy (compose) set TRUST_PROXY=1. Browsers that have ' +
        'logged in before keep their own login budget via the trusted-device cookie.'
    );
  }

  const probe = checkLogDirWritable();
  if (probe.writable) {
    console.log(`[Boot] Task log directory is writable: ${probe.dir}`);
    if (probe.logFileWarning) {
      console.warn(`[Boot] ${probe.logFileWarning}`);
    }
  } else {
    console.error(
      `[Boot] Task log directory is NOT writable: ${probe.dir} (${probe.error}). ` +
        'Scan and repair triggers will fail until this is fixed. When running under ' +
        'Docker, ensure the ./data bind mount is writable by the container user ' +
        '(see docker-entrypoint.sh).'
    );
  }

  // Reconcile the live catalog with the image's bundled copy exactly once, at
  // boot, by generated_at. This used to run inside GET /api/courses and decided
  // by course count, so the healthcheck could overwrite a newer scan result.
  const { reconcileCatalogFiles } = await import('@/lib/catalogReconcile');
  reconcileCatalogFiles();

  const reclaimed = reclaimOrphanedLock();
  if (reclaimed) {
    console.warn(
      `[Boot] Cleared orphaned maintenance lock from pid ${reclaimed.pid} ` +
        `(started ${reclaimed.startedAt}); no task is running.`
    );
  }

  // Start the periodic cache sweep, and run one immediately.
  //
  // Eviction used to be reachable only after a download completed successfully.
  // Once the volume filled, writes failed, so no download completed, so no
  // eviction ever ran — the cache stayed pinned over budget with no way out.
  // A boot pass plus a timer breaks that cycle, and also clears `.tmp` files
  // orphaned by a restart without waiting for the same media to be requested.
  const { startCacheMaintenance, enforceLRULimit, cleanAllTempFiles } = await import('@/lib/serverMediaCache');

  // At startup no download can be in flight, so every .tmp is an orphan; the
  // age-based sweeper would skip all of them for 3 minutes.
  await cleanAllTempFiles();

  startCacheMaintenance();
  void enforceLRULimit().catch((e: unknown) => {
    console.warn('[Boot] Initial cache maintenance pass failed:', e);
  });

  // Run the admin panel's 「掃描」 and 「維護」 tasks automatically once a day.
  // Uses the same lock as the buttons, so a scheduled run and a manual one can
  // never overlap; the buttons keep working as before.
  const { startDailyMaintenance } = await import('@/lib/dailyMaintenance');
  startDailyMaintenance();
}
