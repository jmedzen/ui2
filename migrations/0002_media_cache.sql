-- R2 media cache index (migration stage 2).
--
-- One row per object stored in the R2 bucket bound as MEDIA. R2 has no
-- "last accessed" time and no cheap way to sum sizes, so this table carries
-- both: eviction deletes the least recently used rows (and their objects)
-- until the total is under MEDIA_CACHE_MAX_BYTES. A row is inserted only after
-- the object has been stored completely, so a row never points at a partial
-- upload.
CREATE TABLE IF NOT EXISTS media_cache (
  key TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT,
  created_at INTEGER NOT NULL,
  last_access INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS media_cache_last_access ON media_cache (last_access);
