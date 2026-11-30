#!/usr/bin/env node
/**
 * Exports the catalog served by the Cloudflare Workers build back into a
 * courses_db.json file, for falling back to the Docker deployment after the
 * cutover (migration stage 6).
 *
 *   node scripts/cf-export-catalog.mjs [url] [output]
 *
 * Defaults: https://ui2.mahabodhi.co/api/courses → data/courses_db.json.
 * /api/courses is public and returns the catalog exactly as stored in D1, so
 * no Cloudflare credentials are needed. The file is checked (object with a
 * non-empty "courses" array of courses with integer ids and names) and written
 * atomically; an existing file is kept as <output>.bak.
 */
import fs from 'node:fs';
import path from 'node:path';

export function validateCatalog(catalog) {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) || !Array.isArray(catalog.courses)) {
    throw new Error('Response is not a catalog object with a "courses" array.');
  }
  if (catalog.courses.length === 0) throw new Error('Catalog has no courses.');
  const seen = new Set();
  catalog.courses.forEach((course, position) => {
    if (!course || typeof course !== 'object' || !Number.isInteger(course.id) || typeof course.name !== 'string') {
      throw new Error(`Course at position ${position} has no integer id or name.`);
    }
    if (seen.has(course.id)) throw new Error(`Duplicate course id ${course.id}.`);
    seen.add(course.id);
  });
  return catalog.courses.length;
}

export async function exportCatalog(url, output, fetchImpl = fetch) {
  const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}.`);
  const text = await response.text();
  const count = validateCatalog(JSON.parse(text));

  fs.mkdirSync(path.dirname(output), { recursive: true });
  const temp = `${output}.tmp-${process.pid}`;
  fs.writeFileSync(temp, text);
  if (fs.existsSync(output)) fs.copyFileSync(output, `${output}.bak`);
  fs.renameSync(temp, output);
  return count;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const url = process.argv[2] || 'https://ui2.mahabodhi.co/api/courses';
  const output = process.argv[3] || path.join(process.cwd(), 'data', 'courses_db.json');
  exportCatalog(url, output)
    .then((count) => console.log(`Wrote ${count} courses from ${url} to ${output}.`))
    .catch((error) => {
      console.error(`Export failed: ${error.message}`);
      process.exit(1);
    });
}
