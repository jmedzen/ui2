-- Limits for cross-device sync (audit S1), sized for the Workers Free plan.
--
-- `last_seen` is when any device last pulled or pushed the vault. It is
-- refreshed at most once a day, so it costs no D1 writes on ordinary pulls,
-- and the daily maintenance deletes vaults nobody used for 90 days. The index
-- keeps that delete from reading every row.
ALTER TABLE sync_vault ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;
UPDATE sync_vault SET last_seen = updated_at;
CREATE INDEX IF NOT EXISTS sync_vault_last_seen ON sync_vault (last_seen);

-- New vaults created per Taipei day, so an anonymous caller cannot fill the
-- database by inventing codes. One row per day; old rows are pruned daily.
CREATE TABLE IF NOT EXISTS sync_daily (
  day TEXT PRIMARY KEY,
  created INTEGER NOT NULL DEFAULT 0
);
