-- Anonymous learning-usage counters (learning audit item 16).
--
-- One row per Taipei calendar day and event name, holding only a count. No
-- user id, IP, course or episode is stored, so the table cannot identify or
-- follow anyone; it only shows, for example, how many times 接續播放 was used.
CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT NOT NULL,
  event TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, event)
);
