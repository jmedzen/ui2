import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { FayunNet } from '@/lib/maintenance/fayun';
import { assignMcpIds, parseMcpMedia, readCatalogSource, writeCatalogSource } from '@/lib/maintenance/fayunMcp';
import { clone, type Json, type JsonObject } from '@/lib/maintenance/py';
import { SCAN_TASK, startTask, stepTask } from '@/lib/maintenance/runner';
import { compareSources, measureSource } from '@/lib/maintenance/sourceBenchmark';
import type { D1Database, D1PreparedStatement } from '@/lib/platform';
import { readWorkersCatalog } from '@/lib/workersCatalog';
import { buildCatalogSql } from '../scripts/cf-import-catalog.mjs';

/**
 * fayun.org MCP as an alternative catalog source: Markdown parsing, ID
 * matching, the scanner switch and the admin comparison.
 */

const ROOT = process.cwd();
const CATALOG = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'data', 'courses_db.json'), 'utf-8')) as JsonObject;
const COURSES = CATALOG.courses as JsonObject[];

/** Verbatim shape of browse_by_section output (2026-12-13), trimmed to three rows. */
const MARKDOWN = `# 止觀開示 (Meditation Teachings)

Found 3 items in sub-section "zhiguan".

### 清涼寺禪七開示

🔗 **Watch Video**: https://www.fayun.org/ftpadmin/media/止觀坐禪/清涼寺禪七開示/video

🎵 [Audio](https://www.fayun.org/ftpadmin/media/止觀坐禪/清涼寺禪七開示/audio) &nbsp;|&nbsp; 📖 [Lecture Notes](https://www.fayun.org/ftpadmin/media/止觀坐禪/清涼寺禪七開示/bilu) &nbsp;|&nbsp; 📜 [Sutra Text](https://www.fayun.org/ftpadmin/media/止觀坐禪/清涼寺禪七開示/beizhu)

**Section**: zen &nbsp;|&nbsp; **Sub**: zhiguan &nbsp;|&nbsp; **Topic**: chan &nbsp;|&nbsp; **Location**: 台中清涼寺 &nbsp;|&nbsp; **Time**: 2002 &nbsp;|&nbsp; **Files**: 2

---

### [relevance: 1.0] 菩提道次第略論．奢摩他章

🔗 **Listen Audio**: https://www.fayun.org/ftpadmin/media/止觀坐禪/菩提道次第略論·奢摩他章/audio

**Section**: zen &nbsp;|&nbsp; **Sub**: zhiguan &nbsp;|&nbsp; **Topic**: chan &nbsp;|&nbsp; **Location**: 加州法王寺 &nbsp;|&nbsp; **Time**: 1974 &nbsp;|&nbsp; **Files**: 16

---

### 佛法問答-福嚴1998

🔗 **Listen Audio**: https://www.fayun.org/ftpadmin/media/audio/Q02. 佛法問答-福嚴1998

**Section**: teaching &nbsp;|&nbsp; **Sub**: kaishi &nbsp;|&nbsp; **Topic**: qa &nbsp;|&nbsp; **Files**: 1
`;

test('browse_by_section Markdown parses into dbaccess-shaped rows', () => {
  const rows = parseMcpMedia(MARKDOWN, 'zen', 'zhiguan');
  assert.strictEqual(rows.length, 3);
  assert.deepStrictEqual(rows[0], {
    name: '清涼寺禪七開示',
    main_menu: 'zen',
    sub_menu: 'zhiguan',
    topic: 'chan',
    location: '台中清涼寺',
    time: '2002',
    total: 2,
    audio_path: '/media/止觀坐禪/清涼寺禪七開示/audio',
    video_path: '/media/止觀坐禪/清涼寺禪七開示/video',
    lecture_path_audio: '/media/止觀坐禪/清涼寺禪七開示/bilu',
    sutra_path_audio: '/media/止觀坐禪/清涼寺禪七開示/beizhu'
  });
  // search results carry a relevance prefix; "Files" is upstream's `total`
  // (lecture sessions), not the 33 audio parts in the folder.
  assert.strictEqual(rows[1].name, '菩提道次第略論．奢摩他章');
  assert.strictEqual(rows[1].total, 16);
  assert.strictEqual(rows[1].video_path, null);
  // A folder name with a space survives; missing fields are null.
  assert.strictEqual(rows[2].audio_path, '/media/audio/Q02. 佛法問答-福嚴1998');
  assert.strictEqual(rows[2].location, null);
  assert.strictEqual(rows[2].main_menu, 'teaching');
  assert.deepStrictEqual(parseMcpMedia('nothing here', 'zen', 'zhiguan'), []);
});

test('MCP rows get the IDs of the catalog rows with the same folder, never twice', () => {
  const existing: JsonObject[] = [
    { id: 1, name: '如何消除煩惱', main_menu: 'teaching', sub_menu: 'kaishi', audio_path: '/media/a/如何消除煩惱/audio', video_path: null },
    { id: 2, name: '如何消除煩惱', main_menu: 'teaching', sub_menu: 'kaishi', audio_path: '/media/a/如何消除煩惱LA/audio', video_path: null },
    { id: 3, name: '舊名', main_menu: 'teaching', sub_menu: 'kaishi', audio_path: '/media/a/改名/audio', video_path: null },
    { id: 4, name: '只有名字', main_menu: 'teaching', sub_menu: 'kaishi', audio_path: null, video_path: null, poster_path: '/p.png', comment: 'c' }
  ];
  const items: Json = [
    { name: '如何消除煩惱', main_menu: 'teaching', sub_menu: 'kaishi', audio_path: '/media/a/如何消除煩惱LA/audio', video_path: null },
    { name: '如何消除煩惱', main_menu: 'teaching', sub_menu: 'kaishi', audio_path: '/media/a/如何消除煩惱/audio', video_path: null },
    { name: '新名', main_menu: 'teaching', sub_menu: 'kaishi', audio_path: '/media/a/改名/audio', video_path: null },
    { name: '只有名字', main_menu: 'teaching', sub_menu: 'kaishi', audio_path: null, video_path: null },
    { name: '全新課程', main_menu: 'teaching', sub_menu: 'kaishi', audio_path: '/media/a/新/audio', video_path: null },
    // Same folder in another category is a different course.
    { name: '如何消除煩惱', main_menu: 'zen', sub_menu: 'zhiguan', audio_path: '/media/a/如何消除煩惱/audio', video_path: null }
  ];
  const { items: out, unmatched } = assignMcpIds(items, existing);
  assert.deepStrictEqual(
    out.map((r) => [r.name, r.id]),
    [
      ['如何消除煩惱', 2],
      ['如何消除煩惱', 1],
      ['新名', 3],
      ['只有名字', 4]
    ]
  );
  // Fields the MCP lacks come from the catalog row.
  assert.strictEqual(out[3].poster_path, '/p.png');
  assert.strictEqual(out[3].comment, 'c');
  assert.deepStrictEqual(unmatched, ['全新課程', '如何消除煩惱']);
});

/* ------------------------------------------------------------------ *
 * Scanner switch
 * ------------------------------------------------------------------ */

function fakeD1(db: DatabaseSync): D1Database {
  const prepare = (query: string, params: unknown[] = []): D1PreparedStatement => ({
    bind: (...values: unknown[]) => prepare(query, values),
    first: async <T>() => (db.prepare(query).get(...(params as never[])) as T | undefined) ?? null,
    all: async <T>() => ({ results: db.prepare(query).all(...(params as never[])) as T[] }),
    run: async () => db.prepare(query).run(...(params as never[]))
  });
  return {
    prepare: (q) => prepare(q),
    batch: async (stmts) => {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

function freshDb(): { sqlite: DatabaseSync; d1: D1Database } {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf-8'));
  }
  sqlite.exec(buildCatalogSql(CATALOG, 'v0'));
  return { sqlite, d1: fakeD1(sqlite) };
}

/** Upstream as the crawler sees it; `mcp` drops the IDs, as browse_by_section does. */
function upstreamRows(main: string, sub: string, withIds: boolean): JsonObject[] {
  return COURSES.filter((c) => c.main_menu === main && c.sub_menu === sub).map((c) => ({
    ...(withIds ? { id: c.id! } : {}),
    name: c.name ?? null,
    main_menu: main,
    sub_menu: sub,
    topic: c.topic ?? null,
    location: c.location ?? null,
    time: c.time ?? null,
    total: c.upstream_total ?? c.total_episodes ?? 0,
    audio_path: c.audio_path ?? null,
    video_path: c.video_path ?? null,
    lecture_path_audio: c.lecture_path ?? null,
    ...(withIds ? { poster_path: c.poster_path ?? null, comment: c.comment ?? null } : {})
  }));
}

function switchingNet(calls: string[]): FayunNet {
  return {
    categoryMedia: async (main, sub, source) => {
      calls.push(source ?? 'crawler');
      return upstreamRows(main, sub, source !== 'mcp');
    },
    list: async () => null,
    verify: async () => [false, 'x']
  };
}

async function publishedCourses(d1: D1Database): Promise<JsonObject[]> {
  const result = await readWorkersCatalog(d1);
  assert.ok(result.ok);
  return (JSON.parse(result.catalog.json) as JsonObject).courses as JsonObject[];
}

async function scan(d1: D1Database, net: FayunNet): Promise<void> {
  assert.ok((await startTask(d1, SCAN_TASK, null)).ok);
  for (let i = 0; i < 10; i += 1) {
    const step = await stepTask(d1, { net });
    if (step.ran && step.done) return;
  }
  throw new Error('scan did not finish');
}

test('the source defaults to the crawler and is stored in D1', async () => {
  const { d1 } = freshDb();
  assert.strictEqual(await readCatalogSource(d1), 'crawler');
  await writeCatalogSource(d1, 'mcp');
  assert.strictEqual(await readCatalogSource(d1), 'mcp');
});

test('an MCP scan publishes what a crawler scan publishes for the courses it can match', async () => {
  const crawler = freshDb();
  const crawlerCalls: string[] = [];
  await scan(crawler.d1, switchingNet(crawlerCalls));
  assert.ok(crawlerCalls.every((s) => s === 'crawler'));

  const mcp = freshDb();
  await writeCatalogSource(mcp.d1, 'mcp');
  const mcpCalls: string[] = [];
  await scan(mcp.d1, switchingNet(mcpCalls));
  assert.ok(mcpCalls.length === 8 && mcpCalls.every((s) => s === 'mcp'));

  const byId = (rows: JsonObject[]) => new Map(rows.map((r) => [String(r.id), r]));
  const a = byId(await publishedCourses(crawler.d1));
  const b = byId(await publishedCourses(mcp.d1));
  assert.strictEqual(b.size, a.size, 'no course is lost or duplicated');
  let same = 0;
  for (const [id, row] of a) if (JSON.stringify(row) === JSON.stringify(b.get(id))) same += 1;
  // The repo catalog holds a few rows that share a folder and name (healed
  // duplicates); those cannot be told apart without IDs and stay unchanged.
  assert.ok(same >= a.size - 10, `${same} of ${a.size} identical`);

  const log = mcp.sqlite.prepare('SELECT line FROM task_log ORDER BY id').all() as { line: string }[];
  assert.ok(log.some((l) => l.line.includes('目錄來源：fayun.org MCP')));
});

test('a run keeps the source it started with', async () => {
  const { d1 } = freshDb();
  await writeCatalogSource(d1, 'mcp');
  assert.ok((await startTask(d1, SCAN_TASK, null)).ok);
  const calls: string[] = [];
  const net = switchingNet(calls);
  await stepTask(d1, { net, budget: 3 });
  await writeCatalogSource(d1, 'crawler');
  for (let i = 0; i < 10; i += 1) {
    const step = await stepTask(d1, { net, budget: 3 });
    if (step.ran && step.done) break;
  }
  assert.deepStrictEqual([...new Set(calls)], ['mcp']);
});

/* ------------------------------------------------------------------ *
 * Admin comparison
 * ------------------------------------------------------------------ */

/** A scripted fayun.org answering dbaccess.php, the MCP and list.php. */
function scriptedFetch(): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push(url);
    if (url.endsWith('/dbaccess.php')) {
      const { main_menu, sub_menu } = body.params;
      return new Response(JSON.stringify({ status: true, data: upstreamRows(main_menu, sub_menu, true) }));
    }
    if (url.endsWith('/mcp-server.php')) {
      const { section, subSection } = body.params.arguments;
      const md = upstreamRows(section, subSection, false)
        .map(
          (r) =>
            `### ${r.name}\n\n` +
            (r.audio_path ? `🔗 **Listen Audio**: https://www.fayun.org/ftpadmin${r.audio_path}\n\n` : '') +
            (r.video_path ? `🔗 **Watch Video**: https://www.fayun.org/ftpadmin${r.video_path}\n\n` : '') +
            `**Section**: ${section} &nbsp;|&nbsp; **Sub**: ${subSection}` +
            (r.topic ? ` &nbsp;|&nbsp; **Topic**: ${r.topic}` : '') +
            ` &nbsp;|&nbsp; **Files**: ${r.total}\n\n---\n`
        )
        .join('\n');
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: md }] } }));
    }
    if (url.endsWith('/list.php')) {
      return new Response(JSON.stringify({ status: true, data: Array.from({ length: 33 }, (_, i) => `奢摩他章1974-${i}.m4a`) }));
    }
    return new Response('not found', { status: 404 });
  };
  return Object.assign(impl as typeof fetch, { calls });
}

test('measuring a source sends one request per category and counts rows', async () => {
  const f = scriptedFetch();
  const m = await measureSource('mcp', f);
  assert.strictEqual(f.calls.length, 8);
  assert.strictEqual(m.subrequests, 8);
  assert.strictEqual(m.rows, COURSES.length);
  assert.ok(m.bytes > 0);
});

test('the comparison reports differences, ID matches and the 奢摩他章 counts', async () => {
  const f = scriptedFetch();
  const result = await compareSources(clone(COURSES as Json[]) as JsonObject[], 5, f);
  assert.ok(f.calls.length <= 17, `${f.calls.length} subrequests`);
  assert.strictEqual(result.crawler.rows, result.mcp.rows);
  assert.ok(result.ids.correct > 600);
  assert.ok(result.crawlerOnlyFields.includes('id'));
  assert.strictEqual(result.course?.listPhpFiles, 33);
  assert.strictEqual(result.course?.name, '菩提道次第略論．奢摩他章');
});
