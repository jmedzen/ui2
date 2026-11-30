import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { exportCatalog, validateCatalog } from '../scripts/cf-export-catalog.mjs';

/**
 * Migration stage 6: the fallback path to Docker and the production config.
 */

const ROOT = process.cwd();
const CATALOG_TEXT = fs.readFileSync(path.join(ROOT, 'src', 'data', 'courses_db.json'), 'utf-8');

const serve = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;

test('the export writes the served catalog byte for byte and keeps the previous file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui2-export-'));
  const out = path.join(dir, 'data', 'courses_db.json');
  const count = await exportCatalog('https://ui2.example.org/api/courses', out, serve(CATALOG_TEXT));
  assert.strictEqual(count, JSON.parse(CATALOG_TEXT).courses.length);
  assert.strictEqual(fs.readFileSync(out, 'utf-8'), CATALOG_TEXT);

  await exportCatalog('https://ui2.example.org/api/courses', out, serve(CATALOG_TEXT));
  assert.strictEqual(fs.readFileSync(`${out}.bak`, 'utf-8'), CATALOG_TEXT);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(out)).sort(), ['courses_db.json', 'courses_db.json.bak']);
});

test('the export refuses an error page or a broken catalog and leaves the file alone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui2-export-'));
  const out = path.join(dir, 'courses_db.json');
  fs.writeFileSync(out, CATALOG_TEXT);
  const bad: Array<[string, typeof fetch]> = [
    ['HTTP 503', serve('{"error":"down"}', 503)],
    ['HTML', serve('<html>Access login</html>')],
    ['no courses', serve('{"courses":[]}')],
    ['duplicate id', serve('{"courses":[{"id":1,"name":"a"},{"id":1,"name":"b"}]}')]
  ];
  for (const [label, fetchImpl] of bad) {
    await assert.rejects(exportCatalog('https://ui2.example.org/api/courses', out, fetchImpl), label);
  }
  assert.strictEqual(fs.readFileSync(out, 'utf-8'), CATALOG_TEXT);
  assert.throws(() => validateCatalog({ courses: [{ id: '1', name: 'x' }] }));
});

test('production serves the Worker on the custom domain and keeps workers.dev', () => {
  const wrangler = fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf-8');
  assert.match(wrangler, /"pattern": "ui2\.mahabodhi\.co",\s*"custom_domain": true/);
  assert.match(wrangler, /"workers_dev": true/);
});
