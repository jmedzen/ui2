import type { D1Database } from './platform';
import { SYNC_RETENTION_DAYS, SYNC_UNUSED_NEW_DAYS } from './syncCode';
import { taipeiDay } from './usageEvents';

/**
 * Daily housekeeping for cross-device sync, run once a day by the maintenance
 * cron (audit S1): deletes vaults no device used for `retentionDays` (90 by
 * the owner's choice), vaults never written after their creation that no
 * device used for `unusedNewDays` (7; audit 2026-12-18, N1), and daily counters
 * older than a week. The `last_seen` index keeps each delete to the rows at
 * most that old, so an ordinary day costs a handful of D1 row reads.
 */
export async function pruneSyncVaults(
  db: D1Database,
  retentionDays = SYNC_RETENTION_DAYS,
  now = Date.now(),
  unusedNewDays = SYNC_UNUSED_NEW_DAYS
): Promise<void> {
  await db.prepare('DELETE FROM sync_vault WHERE last_seen < ?1').bind(now - retentionDays * 86_400_000).run();
  await db
    .prepare('DELETE FROM sync_vault WHERE last_seen < ?1 AND version = 1')
    .bind(now - unusedNewDays * 86_400_000)
    .run();
  await db.prepare('DELETE FROM sync_daily WHERE day < ?1').bind(taipeiDay(now - 7 * 86_400_000)).run();
}
