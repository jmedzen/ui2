-- R2 cache fills as a queue drained by the cron (audit M2, M3).
--
-- A cache miss used to start the whole-file download in `waitUntil`, which
-- Cloudflare cancels 30 seconds after the response: a large or slow file was
-- never stored and was downloaded again on every miss, and each isolate
-- started its own copy. A miss now records the file here (one row, written
-- once), and the every-minute cron downloads one queued file per tick, with
-- the scheduled handler's longer time limit. `started_at` claims a row across
-- isolates; `failures` stops retrying a file that cannot be stored.
CREATE TABLE IF NOT EXISTS media_fill (
  key TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_attempt INTEGER NOT NULL DEFAULT 0,
  reason TEXT
);

CREATE INDEX IF NOT EXISTS media_fill_queue ON media_fill (failures, queued_at);
