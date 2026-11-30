-- Course catalog for the Cloudflare Workers build (migration stage 1).
--
-- One row per course, holding the course object exactly as it appears in
-- courses_db.json. Storing the JSON text (instead of columns) lets
-- /api/courses assemble the response by concatenation, without parsing ~900 KB
-- of JSON inside the 10 ms CPU budget of the Workers Free plan, and keeps the
-- shape identical to what the client already consumes.
CREATE TABLE IF NOT EXISTS courses (
  id INTEGER PRIMARY KEY,
  position INTEGER NOT NULL,
  data TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS courses_position ON courses (position);

-- `header`: the catalog object without its `courses` array (generated_at,
-- total_courses, menu_schema, topic_schema), in its original key order.
-- `version`: changes on every import; used as the ETag of /api/courses.
CREATE TABLE IF NOT EXISTS catalog_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
