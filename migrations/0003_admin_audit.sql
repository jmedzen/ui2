-- Admin audit trail for the Workers build (migration stage 3).
--
-- Replaces data/logs/admin.log and its numbered rotation. Each row is one
-- event; `fields` is a JSON object of the same key/value pairs the file log
-- writes (never passwords, tokens or cookies). Rows older than the retention
-- window are deleted as new ones arrive.
CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  fields TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS admin_audit_at ON admin_audit (at);
