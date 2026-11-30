-- Scan and repair as batch jobs on the Workers build (migration stage 4).
--
-- A run is advanced one bounded batch at a time (at most ~35 requests to
-- fayun.org per invocation, inside the Workers Free limits) and keeps all of
-- its progress here, so any invocation can pick up where the last one
-- stopped.

-- One row per run. `state` is the runner's JSON progress; `result` is the
-- outcome shown in the admin panel ({id, task, ok, finishedAt, ...}).
CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  status TEXT NOT NULL,
  actor TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  cursor INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  steps INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT '{}',
  result TEXT
);

CREATE INDEX IF NOT EXISTS task_runs_started ON task_runs (started_at);

-- The catalog lock (replaces data/scan.lock): at most one scan or repair at a
-- time. Taken with a conditional upsert; a holder that stops refreshing it
-- loses it when it expires.
CREATE TABLE IF NOT EXISTS task_lock (
  name TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Per-run scratch: fetched categories, repaired courses waiting to be
-- published, and the replay cache of a course that spans several batches.
CREATE TABLE IF NOT EXISTS task_staging (
  run_id TEXT NOT NULL,
  key TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
);

-- Scanner/repair log (replaces data/logs/scanner.log). Kept 30 days.
CREATE TABLE IF NOT EXISTS task_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  run_id TEXT,
  line TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS task_log_at ON task_log (at);

-- Rows of `courses` as they were before a run published over them (id with
-- NULL data = the row did not exist), plus the header under id -1, so a bad
-- publish can be undone. The last few runs are kept.
CREATE TABLE IF NOT EXISTS catalog_snapshots (
  run_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  position INTEGER,
  data TEXT,
  PRIMARY KEY (run_id, id)
);
