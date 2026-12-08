import { clone, compareStrings, isObject, or, pyEqual, pyStr, strip, truthy, type Json, type JsonObject } from './py';

/**
 * Port of scripts/scan_fayun.py's merge (run_scan), split from its network
 * fetches so the batch runner can fetch categories in one invocation and merge
 * in another. Same rules, same log texts.
 */

export const MENU_TARGETS: ReadonlyArray<readonly [string, string]> = [
  ['dharma', 'jing'],
  ['dharma', 'lun'],
  ['dharma', 'yoga'],
  ['zen', 'zhiguan'],
  ['teaching', 'kaishi'],
  ['teaching', 'story'],
  ['teaching', 'fayuzhuji'],
  ['teaching', 'shengjing']
];

export const MENU_MAP: JsonObject = {
  dharma: { title: '佛法經論', subs: { jing: '解經（經藏）', lun: '釋論（論藏）', yoga: '瑜伽師地論（本地分）' } },
  zen: { title: '禪修止觀', subs: { zhiguan: '止觀導覽與實修' } },
  teaching: {
    title: '開示與法語',
    subs: { kaishi: '專題講座與開示', story: '佛典故事', fayuzhuji: '法語珠璣', shengjing: '玅演勝境' }
  }
};

export const TOPIC_MAP: Record<string, string> = {
  ahanjing: '阿含經',
  bashiguijusong: '八識規矩頌',
  bendifen: '瑜伽師地論 本地分',
  borejing: '般若經藏',
  chan: '禪修止觀',
  dabei: '大悲心陀羅尼',
  daniepanjing: '大般涅槃經',
  experience: '玅演勝境',
  fahuajing: '法華經',
  fajujing: '法句經',
  foyijiaojing: '佛遺教經',
  jieshenmijing: '解深密經',
  jinggangjing: '金剛般若波羅蜜經',
  jingtu: '淨土法門',
  jingtushiyilun: '淨土十疑論',
  kaishi: '佛學專題講座',
  kaishi_jielv: '戒律與修持專題',
  kaishi_jingtu: '淨土思想專題',
  kaishi_others: '法會與專題開示',
  motto: '法語珠璣',
  others: '其他開示資料',
  qa: '佛學問答',
  ruzhonglun: '入中論',
  shedachenglun: '攝大乘論',
  story_teller: '佛典與高僧故事',
  weimojiejing: '維摩詰所說經',
  xinjing: '般若波羅蜜多心經',
  yoga: '瑜伽師地論'
};

const PATH_OVERRIDES: Record<string, Record<string, string>> = {
  '14': { audio_path: '/media/止觀坐禪/靜坐漫談/audio', lecture_path: '/media/止觀坐禪/靜坐漫談/bilu' },
  '97': {
    audio_path: '/media/釋論/瑜伽師地論・本地分',
    lecture_path: '/media/釋論/瑜伽師地論・本地分',
    video_path: '/media/釋論/瑜伽師地論・本地分'
  }
};

/** One category's fetch outcome: the item list, or the error message. */
export type CategoryFetch = { items: Json } | { error: string };

export interface ScanResult {
  total: number;
  new: number;
  updated: number;
  timestamp?: string;
  error?: string;
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

function normalizeMediaPath(p: unknown): string | null {
  if (!truthy(p)) return null;
  let s = strip(pyStr(p));
  if (s && !s.startsWith('/')) s = `/${s}`;
  return s;
}

export function coerceInt(value: unknown): number {
  if (typeof value === 'boolean') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (typeof value === 'string') {
    const text = strip(value);
    if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) return 0;
    const n = Number(text);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  return 0;
}

function keepNonEmpty(newValue: Json | undefined, oldValue: Json | undefined): Json | undefined {
  const blank = (v: Json | undefined) => v === null || v === undefined || (typeof v === 'string' && !strip(v));
  if (blank(newValue) && !blank(oldValue)) return oldValue;
  return newValue;
}

function normalizeId(raw: unknown): number | string {
  if (isInt(raw)) return raw;
  const text = strip(pyStr(raw));
  if (/^[+-]?\d+$/.test(text)) return Number.parseInt(text, 10);
  return text;
}

/** A course without the bookkeeping field, so adding it is not logged as an upstream change. */
function withoutUpstreamTotal(course: JsonObject): JsonObject {
  const rest = { ...course };
  delete rest.upstream_total;
  return rest;
}

/** Python `str(x)` for an already-normalised id or a stored one. */
const idKey = (id: unknown) => pyStr(id);

function getPath(obj: Json | undefined, ...keys: string[]): Json | undefined {
  let cur: Json | undefined = obj;
  for (const key of keys) {
    if (!isObject(cur) || !(key in cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/**
 * Merges fetched categories into the existing catalog.
 * Returns the catalog to publish, or null when publishing is refused.
 */
export function mergeScan(
  existingDb: JsonObject,
  fetched: CategoryFetch[],
  options: { allowEmpty?: boolean; now: string; log: (line: string) => void }
): { db: JsonObject | null; result: ScanResult } {
  const log = options.log;
  const existingRows = Array.isArray(existingDb.courses) ? existingDb.courses : [];
  const existingCourses = new Map<string, JsonObject>();
  for (const c of existingRows) {
    if (isObject(c) && 'id' in c) existingCourses.set(idKey(c.id), c);
  }

  let newCount = 0;
  let updatedCount = 0;
  let fetchedCount = 0;
  let categoriesOk = 0;
  const scanned: JsonObject[] = [];

  MENU_TARGETS.forEach(([mainMenu, subMenu], index) => {
    const outcome = fetched[index];
    if (!outcome || 'error' in outcome) {
      log(`❌ Error fetching ${mainMenu}/${subMenu}: ${outcome ? outcome.error : 'not fetched'}`);
      return;
    }
    const items = outcome.items;
    if (!Array.isArray(items)) {
      log(`⚠️ Unexpected response for ${mainMenu}/${subMenu}; skipping category.`);
      return;
    }
    categoriesOk += 1;

    for (const item of items) {
      try {
        if (!isObject(item)) {
          log(`⚠️ Skipped non-object item in ${mainMenu}/${subMenu}.`);
          continue;
        }
        const cId = normalizeId(item.id ?? null);
        if (typeof cId === 'string' && !cId) {
          log(`⚠️ Skipped item without id in ${mainMenu}/${subMenu}.`);
          continue;
        }
        const rawName = or(item.name, '');
        if (typeof rawName !== 'string') throw new TypeError(`'${typeof rawName}' object has no attribute 'strip'`);
        let cName: Json | undefined = strip(rawName);
        let topic: Json | undefined = or(item.topic, '');
        fetchedCount += 1;

        let mainTitle: Json | undefined = getPath(MENU_MAP, mainMenu, 'title') ?? mainMenu;
        let subTitle: Json | undefined = getPath(MENU_MAP, mainMenu, 'subs', subMenu) ?? subMenu;
        const topicTitleOf = (t: Json | undefined) =>
          or(typeof t === 'string' && Object.prototype.hasOwnProperty.call(TOPIC_MAP, t) ? TOPIC_MAP[t] : t, '通用主題');
        let topicTitle: Json | undefined = topicTitleOf(topic);

        const existing = existingCourses.get(idKey(cId));
        let cPdfs: Json = existing ? ('pdfs' in existing ? existing.pdfs : []) : [];

        if (existing) {
          cName = keepNonEmpty(cName, existing.name);
          topic = keepNonEmpty(topic, existing.topic);
          if (!truthy(mainTitle)) mainTitle = or(existing.main_menu_title, mainTitle);
          if (!truthy(subTitle)) subTitle = or(existing.sub_menu_title, subTitle);
          topicTitle = topicTitleOf(topic);
          if (!truthy(topic)) topicTitle = or(keepNonEmpty(existing.topic_title, topicTitle), topicTitle);
        }

        let audioP: Json | undefined = item.audio_path;
        let lectureP: Json | undefined = or(item.lecture_path_audio, item.lecture_path_video);
        let videoP: Json | undefined = item.video_path;

        const override = isInt(cId) ? PATH_OVERRIDES[String(cId)] : undefined;
        if (override) {
          if ('audio_path' in override) audioP = override.audio_path;
          if ('lecture_path' in override) lectureP = override.lecture_path;
          if ('video_path' in override) videoP = override.video_path;
        }

        const upstreamTotal = coerceInt(item.total);
        let totalEpisodes: number;
        if (existing) {
          const ov = override ?? {};
          if (truthy(existing.audio_path) && !('audio_path' in ov)) audioP = existing.audio_path;
          if (truthy(existing.lecture_path) && !('lecture_path' in ov)) lectureP = existing.lecture_path;
          if (existing.video_path !== null && existing.video_path !== undefined && !('video_path' in ov)) {
            videoP = existing.video_path;
          }
          if (truthy(existing.pdfs)) cPdfs = existing.pdfs!;
          // Upstream's `total` is only trusted when it grows past the figure
          // it reported last time (`upstream_total`). Comparing it with the
          // stored count instead undid every downward correction by the
          // repair pass (audio recount) each night, and the home page's
          // 「最近更新」 reported the same "new episode" every day.
          // A row from before this field existed compares with the stored
          // count, as before.
          const stored = coerceInt(existing.total_episodes);
          const baseline = 'upstream_total' in existing ? coerceInt(existing.upstream_total) : stored;
          totalEpisodes = upstreamTotal > baseline ? Math.max(stored, upstreamTotal) : stored;
        } else {
          totalEpisodes = upstreamTotal;
        }

        const courseObj: JsonObject = {
          id: cId,
          name: cName ?? null,
          main_menu: mainMenu,
          main_menu_title: mainTitle ?? null,
          sub_menu: subMenu,
          sub_menu_title: subTitle ?? null,
          topic: topic ?? null,
          topic_title: topicTitle ?? null,
          location: or(item.location, existing ? (existing.location ?? null) : '美國法雲寺禪學院'),
          time: or(item.time, existing ? (existing.time ?? null) : ''),
          total_episodes: totalEpisodes,
          upstream_total: upstreamTotal,
          audio_path: normalizeMediaPath(audioP),
          video_path: normalizeMediaPath(videoP),
          lecture_path: normalizeMediaPath(lectureP),
          poster_path: or(item.poster_path, existing ? (existing.poster_path ?? null) : null),
          comment: or(item.comment, existing ? (existing.comment ?? null) : null),
          pdfs: cPdfs
        };

        if (!existing) {
          newCount += 1;
          log(
            `🆕 [新增媒體] ID: ${pyStr(cId)} | 完整名稱: '${pyStr(cName)}' | 分類: ${pyStr(mainTitle)} ➔ ${pyStr(subTitle)} ➔ ${pyStr(topicTitle)} | 音訊路徑: ${pyStr(courseObj.audio_path)} | 影音路徑: ${pyStr(courseObj.video_path)} | 講義路徑: ${pyStr(courseObj.lecture_path)}`
          );
        } else if (!pyEqual(withoutUpstreamTotal(existing), withoutUpstreamTotal(courseObj))) {
          updatedCount += 1;
          log(
            `🔄 [更新同步] ID: ${pyStr(cId)} | 完整名稱: '${pyStr(cName)}' | 分類: ${pyStr(mainTitle)} ➔ ${pyStr(subTitle)} ➔ ${pyStr(topicTitle)} | 音訊路徑: ${pyStr(courseObj.audio_path)} | 集數: ${courseObj.total_episodes}`
          );
        }
        scanned.push(courseObj);
      } catch (error) {
        log(`⚠️ Skipped item in ${mainMenu}/${subMenu}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  });

  // Identity invariant (see scan_fayun.py, F7).
  const fetchedByKey = new Map<string, JsonObject>();
  const extraRows: JsonObject[] = [];
  for (const c of scanned) {
    const key = idKey(normalizeId(c.id));
    const prev = fetchedByKey.get(key);
    if (!prev) {
      fetchedByKey.set(key, c);
    } else if (pyEqual(prev.name ?? null, c.name ?? null)) {
      if (!truthy(c.pdfs) && truthy(prev.pdfs)) c.pdfs = prev.pdfs!;
      fetchedByKey.set(key, c);
    } else {
      log(
        `⚠️ 上游以相同 ID ${pyStr(c.id)} 回報兩門不同課程（'${pyStr(prev.name)}' / '${pyStr(c.name)}'）；將保留兩門並另編新 ID。`
      );
      extraRows.push(prev);
      fetchedByKey.set(key, c);
    }
  }

  let preserved = 0;
  for (const raw of existingRows) {
    if (!isObject(raw) || !('id' in raw)) {
      log('⚠️ Dropped malformed existing course row (missing id).');
      continue;
    }
    const old = { ...raw, id: normalizeId(raw.id) };
    const key = idKey(old.id);
    if (!fetchedByKey.has(key)) {
      fetchedByKey.set(key, old);
      preserved += 1;
    }
  }

  const used = new Set<number>();
  let nextFree = 1;
  const nextFreeId = () => {
    while (used.has(nextFree)) nextFree += 1;
    used.add(nextFree);
    return nextFree;
  };
  const finalCourses: JsonObject[] = [];
  for (const c of [...fetchedByKey.values(), ...extraRows]) {
    if (isInt(c.id) && !used.has(c.id)) used.add(c.id);
    else c.id = nextFreeId();
    finalCourses.push(c);
  }
  log(`ℹ️ 課程識別整理完成：保留既有 ${preserved} 筆、另編新 ID ${extraRows.length} 筆、共 ${finalCourses.length} 筆。`);

  const sortKey = (c: JsonObject) => [c.main_menu, c.sub_menu, c.topic, c.name].map((v) => pyStr(or(v, '')));
  const keyed = finalCourses.map((c) => ({ c, k: sortKey(c) }));
  keyed.sort((a, b) => {
    for (let i = 0; i < 4; i += 1) {
      const d = compareStrings(a.k[i], b.k[i]);
      if (d !== 0) return d;
    }
    return 0;
  });
  const sorted = keyed.map((x) => x.c);

  const newDb: JsonObject = { ...existingDb };
  Object.assign(newDb, {
    generated_at: options.now,
    total_courses: sorted.length,
    menu_schema: clone(MENU_MAP),
    topic_schema: clone(TOPIC_MAP) as JsonObject,
    courses: sorted
  });

  const existingCount = existingCourses.size;
  if (!options.allowEmpty) {
    if (fetchedCount === 0) {
      log(
        `❌ Scan fetched 0 items across ${MENU_TARGETS.length} categories (${categoriesOk} responded); keeping the existing catalog unchanged. （若確定要發佈空白目錄，請使用 --allow-empty）`
      );
      return {
        db: null,
        result: { total: existingCount, new: 0, updated: 0, error: 'scan fetched no items; catalog left unchanged' }
      };
    }
    if (sorted.length === 0 && existingCount > 0) {
      log(`❌ Scan produced 0 courses while the existing catalog holds ${existingCount}; refusing to publish an empty catalog.`);
      return {
        db: null,
        result: {
          total: existingCount,
          new: 0,
          updated: 0,
          error: 'scan produced an empty catalog; refusing to overwrite non-empty data'
        }
      };
    }
  }

  log(`✅ Scan finished. Total courses: ${sorted.length} | New: ${newCount} | Updated: ${updatedCount}`);
  return { db: newDb, result: { total: sorted.length, new: newCount, updated: updatedCount, timestamp: options.now } };
}
