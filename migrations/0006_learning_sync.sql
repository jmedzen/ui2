-- Cross-device sync of learning records without accounts (learning audit item 7).
--
-- A reader creates a random sync code on one device and types it on another.
-- The row is keyed by the SHA-256 of that code, never the code itself, and
-- holds the merged learning data (progress, finished episodes, favourites,
-- notes) as one JSON object. `version` makes writes compare-and-swap, so two
-- devices pushing at once cannot silently overwrite each other.
CREATE TABLE IF NOT EXISTS sync_vault (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
