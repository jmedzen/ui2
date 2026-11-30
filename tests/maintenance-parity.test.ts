import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { quoteUrl, type FayunNet, type ListResult, type VerifyResult } from '@/lib/maintenance/fayun';
import { courseFilenameVerdict, verifyAndHealCourse } from '@/lib/maintenance/heal';
import { MENU_TARGETS, mergeScan, type CategoryFetch } from '@/lib/maintenance/scan';
import { clone, isObject, type Json, type JsonObject } from '@/lib/maintenance/py';

/**
 * Migration stage 4: the TypeScript scanner and healer must make the same
 * decisions as scripts/scan_fayun.py and scripts/auto_heal_catalog.py.
 *
 * Both implementations run on the real 684-course catalog against the same
 * scripted network: a deterministic function of the request (SHA-1 of the
 * path or URL) that produces every kind of answer the Python distinguishes --
 * failed probes, empty and 400 directories, file lists that do and do not name
 * the course, subdirectory dicts with and without `video`, dead PDFs. The
 * Python runs with its network functions monkeypatched to the same function,
 * so any divergence in the ported rules shows up as a different catalog,
 * different notes or a different log.
 */

const ROOT = process.cwd();
const CATALOG = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'data', 'courses_db.json'), 'utf-8')) as JsonObject;

const sha1 = (text: string) => crypto.createHash('sha1').update(text, 'utf-8').digest();

function scriptedList(src: string): ListResult {
  const h = sha1(src);
  const seg = src.split('/').filter(Boolean).pop() ?? 'x';
  switch (h[0] % 6) {
    case 0:
      return null;
    case 1:
      return [];
    case 2:
      return [
        ...Array.from({ length: h[1] % 5 }, (_, i) => ({ name: `${seg}-${i + 1}.mp3` })),
        `${seg}講義.pdf`
      ];
    case 3:
      return { bilu: [`${seg}.pdf`, { name: `${seg}-2.pdf` }], video: h[1] % 2 ? ['v.mp4'] : [] };
    case 4:
      return { audio: [] };
    default:
      return Array.from({ length: (h[1] % 3) + 1 }, (_, i) => `track${i}.m4a`);
  }
}

function scriptedVerify(url: string): VerifyResult {
  if (!url || !url.startsWith('http')) return [false, 'Empty or invalid URL scheme'];
  const h = sha1(quoteUrl(url));
  if (h[0] % 9 === 0) return [false, 'HTTP 404'];
  if (h[0] % 9 === 1) return [false, 'Returned HTML SPA fallback page'];
  return [true, 'Valid (application/pdf)'];
}

const net: FayunNet = {
  categoryMedia: async () => [],
  list: async (src) => scriptedList(src),
  verify: async (url) => scriptedVerify(url)
};

/** Python twin of the scripted network, injected by monkeypatching. */
const PY_NET = `
import hashlib
def _h(text):
    return hashlib.sha1(text.encode("utf-8")).digest()
def scripted_list(src):
    if not src:
        return None
    h = _h(src)
    seg = ([p for p in src.split("/") if p] or ["x"])[-1]
    k = h[0] % 6
    if k == 0: return None
    if k == 1: return []
    if k == 2: return [{"name": f"{seg}-{i + 1}.mp3"} for i in range(h[1] % 5)] + [f"{seg}講義.pdf"]
    if k == 3: return {"bilu": [f"{seg}.pdf", {"name": f"{seg}-2.pdf"}], "video": ["v.mp4"] if h[1] % 2 else []}
    if k == 4: return {"audio": []}
    return [f"track{i}.m4a" for i in range((h[1] % 3) + 1)]
def scripted_verify(url):
    if not url or not url.startswith("http"):
        return False, "Empty or invalid URL scheme"
    h = _h(heal.quote_url(url))
    if h[0] % 9 == 0: return False, "HTTP 404"
    if h[0] % 9 == 1: return False, "Returned HTML SPA fallback page"
    return True, "Valid (application/pdf)"
`;

function runPython(body: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fayun-parity-'));
  fs.mkdirSync(path.join(dir, 'data', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'data'), { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  const program = [
    'import os, sys, json',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'scripts'))})`,
    'import auto_heal_catalog as heal',
    'import scan_fayun as scan',
    PY_NET,
    body
  ].join('\n');
  const res = spawnSync('python3', ['-c', program], {
    cwd: dir,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, FAYUN_PROJECT_DIR: dir, TASK_LOG_DIR: path.join(dir, 'data', 'logs') }
  });
  try {
    if (res.status !== 0) throw new Error(`python failed: ${res.stderr}`);
    return fs.readFileSync(path.join(dir, 'out.json'), 'utf-8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ *
 * Healer
 * ------------------------------------------------------------------ */

test('parity — healing the whole catalog matches auto_heal_catalog.py', async () => {
  const courses = clone(CATALOG.courses as Json[]);
  const names = courses.filter(isObject).map((c) => c.name).filter((n) => typeof n === 'string');
  const ts: Array<{ modified: boolean; notes: string; course: Json }> = [];
  for (const course of courses) {
    const [modified, notes] = await verifyAndHealCourse(course, names, net);
    ts.push({ modified, notes, course });
  }

  const py = JSON.parse(
    runPython(
      `
heal.query_remote_list = scripted_list
heal.verify_media_url = scripted_verify
db = json.load(open("catalog.json", encoding="utf-8"))
courses = db["courses"]
names = [c.get("name") for c in courses if isinstance(c, dict) and isinstance(c.get("name"), str)]
out = []
for c in courses:
    modified, notes = heal.verify_and_heal_course(c, names)
    out.append({"modified": modified, "notes": notes, "course": c})
json.dump(out, open("out.json", "w", encoding="utf-8"), ensure_ascii=False)
`,
      { 'catalog.json': JSON.stringify(CATALOG) }
    )
  ) as typeof ts;

  assert.strictEqual(ts.length, py.length);
  let modified = 0;
  const kinds = new Set<string>();
  for (let i = 0; i < ts.length; i += 1) {
    assert.deepStrictEqual(ts[i], py[i], `course #${i} (${(py[i].course as JsonObject).id}) diverges`);
    if (ts[i].modified) modified += 1;
    for (const note of ts[i].notes.split('; ')) kinds.add(note.replace(/[\d/].*$/, ''));
  }
  // The scripted network must exercise the interesting branches, or the
  // comparison proves little.
  assert.ok(modified > 100, `only ${modified} courses modified`);
  for (const expected of [
    'PDF link invalid (HTTP ',
    'Repaired PDFs: kept ',
    'Repaired mismatched audio_path to ',
    'Updated audio total_episodes: ',
    'Audio directory probe failed (network)',
    'Cleared invalid video_path (verified absent on server)',
    'video listing empty but absence not confirmed'
  ]) {
    assert.ok([...kinds].some((k) => k.startsWith(expected.replace(/[\d/].*$/, ''))), `branch not exercised: ${expected}`);
  }
});

test('parity — quote_url and filename verdicts match the Python', () => {
  const urls = [
    'https://www.fayun.org/ftpadmin/media/解經/a b/講義 1.pdf',
    'https://www.fayun.org/ftpadmin/media/x%20y/z.pdf',
    'https://www.fayun.org/a/(b)/c!d*e\'f.pdf?x=1#frag',
    'http://host/path/with~tilde/and+plus;semi'
  ];
  const cases: Array<[string, string, string[]]> = [
    ['解深密經．一切法相品第四', '解深密經 一切法相品第四.pdf', []],
    ['金剛經', '卷上.pdf', []],
    ['法華經．序品', '法華經講義.pdf', ['法華經．方便品']],
    ['', 'a.pdf', []],
    ['阿含', '雜阿含經-1.mp3', ['雜阿含經']]
  ];
  const ts = {
    urls: urls.map((u) => [quoteUrl(u), quoteUrl(quoteUrl(u))]),
    verdicts: cases.map(([n, f, o]) => courseFilenameVerdict(n, f, o))
  };
  const py = JSON.parse(
    runPython(
      `
urls = ${JSON.stringify(urls)}
cases = ${JSON.stringify(cases)}
out = {
  "urls": [[heal.quote_url(u), heal.quote_url(heal.quote_url(u))] for u in urls],
  "verdicts": [heal.course_filename_verdict(n, f, o) for n, f, o in cases],
}
json.dump(out, open("out.json", "w", encoding="utf-8"), ensure_ascii=False)
`,
      {}
    )
  );
  assert.deepStrictEqual(ts, py);
});

/* ------------------------------------------------------------------ *
 * Scanner
 * ------------------------------------------------------------------ */

/** Upstream answers built from the catalog, with every awkward case mixed in. */
function scriptedCategories(): CategoryFetch[] {
  const courses = CATALOG.courses as JsonObject[];
  return MENU_TARGETS.map(([main, sub], index): CategoryFetch => {
    if (index === 6) return { error: 'HTTP Error 502: Bad Gateway' };
    const items: Json[] = courses
      .filter((c) => c.main_menu === main && c.sub_menu === sub)
      .map((c, i): Json => {
        const h = sha1(String(c.id));
        const item: JsonObject = {
          id: h[0] % 7 === 0 ? String(c.id) : (c.id as number),
          name: h[0] % 11 === 0 ? null : h[0] % 13 === 0 ? `${c.name}（新版）` : (c.name as string),
          topic: h[1] % 10 === 0 ? '' : (c.topic as string),
          audio_path: h[1] % 3 === 0 ? `media/new/${i}/audio` : (c.audio_path as string),
          video_path: h[2] % 4 === 0 ? null : (c.video_path as Json),
          lecture_path_audio: h[2] % 5 === 0 ? '/media/lect' : null,
          total: h[3] % 3 === 0 ? String((c.total_episodes as number) + 2) : h[3] % 3 === 1 ? 'n/a' : (c.total_episodes as number),
          location: h[4] % 2 ? null : '台灣',
          time: c.time as string,
          poster_path: null,
          comment: h[4] % 5 === 0 ? '更新' : null
        };
        return item;
      });
    if (index === 0) {
      items.push(
        { id: 9001, name: '全新課程', topic: 'xinjing', audio_path: '/media/new/audio', total: 3 },
        { id: '9002', name: '另一門新課', topic: 'unknown_topic', total: '5' },
        { id: 9001, name: '撞號的課', topic: 'qa' },
        { id: 'abc', name: '非數字編號' },
        'not an object',
        { name: '沒有編號' },
        { id: 14, name: '靜坐漫談（覆寫）', topic: 'chan' },
        { id: 9003, name: 42 }
      );
    }
    if (index === 3) return { items: { unexpected: true } };
    return { items };
  });
}

test('parity — a scan merge matches scan_fayun.py, including its log', () => {
  const fetched = scriptedCategories();
  const tsLog: string[] = [];
  const ts = mergeScan(clone(CATALOG), fetched, { now: 'NOW', log: (line) => tsLog.push(line) });

  const py = JSON.parse(
    runPython(
      `
import media_common as mc
fetched = json.load(open("fetched.json", encoding="utf-8"))
def fake_fetch(main_menu, sub_menu):
    i = [list(t) for t in scan.MENU_TARGETS].index([main_menu, sub_menu])
    f = fetched[i]
    if "error" in f:
        raise RuntimeError(f["error"])
    return f["items"]
scan.fetch_category_media = fake_fetch
lines = []
scan.log_message = lambda m: lines.append(m)
result = scan.run_scan()
db = json.load(open(scan.DB_PATH, encoding="utf-8"))
db["generated_at"] = "NOW"
result["timestamp"] = "NOW"
json.dump({"db": db, "result": result, "log": lines}, open("out.json", "w", encoding="utf-8"), ensure_ascii=False)
`,
      {
        'fetched.json': JSON.stringify(fetched),
        'data/courses_db.json': JSON.stringify(CATALOG),
        'src/data/courses_db.json': JSON.stringify(CATALOG)
      }
    )
  );

  // The Python's first two lines are its own start/load messages.
  const pyLog = (py.log as string[]).filter((l) => !l.startsWith('🔄 === ') && !l.startsWith('ℹ️ 已載入'));
  const normalize = (lines: string[]) =>
    lines.map((l) => l.replace(/^(⚠️ Skipped item in [^:]+): .*$/, '$1: <error>').replace(/^(❌ Error fetching [^:]+): .*$/, '$1: <error>'));
  assert.deepStrictEqual(normalize(tsLog), normalize(pyLog));
  assert.deepStrictEqual(ts.result, py.result);
  assert.deepStrictEqual(ts.db, py.db);
  assert.deepStrictEqual(Object.keys(ts.db!), Object.keys(py.db), 'top-level key order');
  assert.ok(ts.result.new >= 3 && ts.result.updated > 50, JSON.stringify(ts.result));
});

test('parity — a total upstream outage keeps the catalog, like the Python', () => {
  const fetched: CategoryFetch[] = MENU_TARGETS.map(() => ({ error: 'timed out' }));
  const lines: string[] = [];
  const ts = mergeScan(clone(CATALOG), fetched, { now: 'NOW', log: (l) => lines.push(l) });
  assert.strictEqual(ts.db, null);
  assert.deepStrictEqual(ts.result, {
    total: 684,
    new: 0,
    updated: 0,
    error: 'scan fetched no items; catalog left unchanged'
  });
});
