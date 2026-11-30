#!/usr/bin/env node
/**
 * Generates SQL that loads a courses_db.json catalog into the D1 database used
 * by the Cloudflare Workers build.
 *
 *   node scripts/cf-import-catalog.mjs [catalog.json] > catalog.sql
 *   npx wrangler d1 execute ui2 --remote --file catalog.sql
 *
 * Defaults to src/data/courses_db.json. The output replaces the whole catalog:
 * every course row is deleted and re-inserted, and `version` is bumped so
 * clients holding the previous ETag download the new catalog.
 */
import fs from 'node:fs';
import path from 'node:path';

const input = process.argv[2] || path.join(process.cwd(), 'src', 'data', 'courses_db.json');

/** SQL string literal; D1 is SQLite, where only the quote needs doubling. */
function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function buildCatalogSql(catalog, version) {
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.courses)) {
    throw new Error('Catalog must be an object with a "courses" array.');
  }

  const { courses, ...header } = catalog;
  const seen = new Set();
  const lines = ['DELETE FROM courses;'];

  courses.forEach((course, position) => {
    const id = course && typeof course === 'object' ? course.id : undefined;
    if (typeof id !== 'number' || !Number.isInteger(id) || typeof course.name !== 'string') {
      throw new Error(`Course at position ${position} has no integer id or name.`);
    }
    if (seen.has(id)) throw new Error(`Duplicate course id ${id}.`);
    seen.add(id);
    lines.push(
      `INSERT INTO courses (id, position, data) VALUES (${id}, ${position}, ${sqlString(JSON.stringify(course))});`
    );
  });

  lines.push(
    `INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('header', ${sqlString(JSON.stringify(header))});`,
    `INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('version', ${sqlString(version)});`
  );
  return `${lines.join('\n')}\n`;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  try {
    const catalog = JSON.parse(fs.readFileSync(input, 'utf-8'));
    const version = `${Date.now().toString(36)}-${catalog.courses?.length ?? 0}`;
    process.stdout.write(buildCatalogSql(catalog, version));
    process.stderr.write(`Generated SQL for ${catalog.courses.length} courses from ${input} (version ${version}).\n`);
  } catch (error) {
    process.stderr.write(`cf-import-catalog: ${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  }
}
