import { test } from 'node:test';
import assert from 'node:assert';
import { collectRecentUpdates, plainComment, RECENT_UPDATES_MAX } from '@/lib/maintenance/updates';
import { parseCatalogNews, summarizeUpdate, updateDate, scanLabel } from '@/lib/recentUpdates';
import type { JsonObject } from '@/lib/maintenance/py';

const course = (id: number, name: string, extra: JsonObject = {}): JsonObject => ({
  id,
  name,
  sub_menu_title: '解經（經藏）',
  topic_title: '阿含經',
  location: '美國法雲寺禪學院',
  time: '2002',
  total_episodes: 4,
  audio_path: '/media/a/audio',
  video_path: null,
  ...extra
});

test('a scan records new courses, added episodes and a new video version', () => {
  const before = [course(1, '甲'), course(2, '乙'), course(3, '丙')];
  const after = [course(1, '甲', { total_episodes: 7 }), course(2, '乙', { video_path: '/media/b/video' }), course(3, '丙'), course(4, '丁')];
  const list = collectRecentUpdates(before, after, '2026-12-06 04:00:00', []);
  assert.deepStrictEqual(
    list.map((u) => [u.kind, u.name, u.added]),
    [
      ['episodes', '甲', 3],
      ['video', '乙', undefined],
      ['new', '丁', undefined]
    ]
  );
  assert.strictEqual(list[2].at, '2026-12-06 04:00:00');
});

test('nothing is recorded for a first import, a rename, or an unchanged catalog', () => {
  assert.deepStrictEqual(collectRecentUpdates([], [course(1, '甲')], '2026-12-06 04:00:00', []), []);
  assert.deepStrictEqual(collectRecentUpdates([course(1, '甲')], [course(1, '甲（新名）')], '2026-12-06 04:00:00', []), []);
  assert.deepStrictEqual(collectRecentUpdates([course(1, '甲')], [course(1, '甲')], '2026-12-06 04:00:00', []), []);
});

test('earlier entries are kept newest first, capped by count and age, and malformed ones dropped', () => {
  const old = collectRecentUpdates([course(1, '甲')], [course(1, '甲'), course(2, '乙')], '2026-01-01 04:00:00', []);
  const recent = collectRecentUpdates([course(1, '甲')], [course(1, '甲'), course(3, '丙')], '2026-12-01 04:00:00', []);
  const list = collectRecentUpdates([course(1, '甲')], [course(1, '甲'), course(4, '丁')], '2026-12-06 04:00:00', [
    ...recent,
    ...old,
    { junk: true }
  ]);
  assert.deepStrictEqual(list.map((u) => u.name), ['丁', '丙'], 'the January entry is over 180 days old');

  const many = Array.from({ length: 40 }, (_, i) => course(100 + i, `課${i}`));
  const capped = collectRecentUpdates([course(1, '甲')], [course(1, '甲'), ...many], '2026-12-06 04:00:00', list);
  assert.strictEqual(capped.length, RECENT_UPDATES_MAX);
});

test('upstream comments are reduced to short plain text', () => {
  assert.strictEqual(plainComment('<p>第一&nbsp;段</p><br>第二段'), '第一 段 第二段');
  assert.strictEqual(plainComment('字'.repeat(200)).length, 120);
  assert.strictEqual(plainComment(null), '');
});

test('the home page reads and summarizes the header list', () => {
  const [update] = collectRecentUpdates([course(1, '甲')], [course(1, '甲'), course(2, '乙')], '2026-12-06 04:00:15', []);
  const news = parseCatalogNews({ generated_at: '2026-12-06 04:00:15', recent_updates: [update, { name: 1 }], courses: [] });
  assert.strictEqual(news.updates.length, 1);
  assert.strictEqual(updateDate(update.at), '2026-12-06');
  assert.strictEqual(scanLabel(news.scannedAt), '12/06 04:00');
  assert.strictEqual(summarizeUpdate(update, null), '2002 年於美國法雲寺禪學院講述，共 4 講，含音訊。');
  const more = { ...update, kind: 'episodes' as const, added: 2, total: 6 };
  assert.match(summarizeUpdate(more, null), /^新增 2 講，目前共 6 講。/);
  assert.deepStrictEqual(parseCatalogNews(null), { scannedAt: '', updates: [] });
});

test('a finding already listed is not reported again, and one the repair pass undid is dropped', () => {
  // 2026-12-07 and -08 on the live site: upstream says 2 episodes, the audio folder holds 1.
  const day1 = collectRecentUpdates([course(23, '學禪者應具五法', { total_episodes: 1 })], [course(23, '學禪者應具五法', { total_episodes: 2 })], '2026-12-07 04:01:12', []);
  assert.strictEqual(day1.length, 1);
  const day2 = collectRecentUpdates([course(23, '學禪者應具五法', { total_episodes: 1 })], [course(23, '學禪者應具五法', { total_episodes: 2 })], '2026-12-08 04:01:12', day1);
  assert.deepStrictEqual(day2.map((u) => u.at), ['2026-12-07 04:01:12'], 'the same total is not news twice');
  const fixed = collectRecentUpdates([course(23, '學禪者應具五法', { total_episodes: 1 })], [course(23, '學禪者應具五法', { total_episodes: 1 })], '2026-12-09 04:01:12', [...day1, ...day1]);
  assert.deepStrictEqual(fixed, [], 'entries claiming more episodes than the course has are dropped');

  const vid = collectRecentUpdates([course(2, '乙')], [course(2, '乙', { video_path: '/v' })], '2026-12-07 04:00:00', []);
  assert.deepStrictEqual(collectRecentUpdates([course(2, '乙')], [course(2, '乙', { video_path: '/v' })], '2026-12-08 04:00:00', vid), vid);
});

test('the scan no longer undoes the repair pass\'s episode recount every night', async () => {
  const { MENU_TARGETS, mergeScan } = await import('@/lib/maintenance/scan');
  const [main, sub] = MENU_TARGETS[0];
  const row = (extra: JsonObject): JsonObject => ({
    id: 23, name: '學禪者應具五法', main_menu: main, sub_menu: sub, topic: 'chan', total_episodes: 1,
    audio_path: '/media/a/audio', video_path: null, pdfs: [], ...extra
  });
  const fetchedWith = (total: number) =>
    MENU_TARGETS.map((_, i) => (i === 0 ? { items: [{ id: 23, name: '學禪者應具五法', topic: 'chan', total }] } : { items: [] }));
  const scan = (existing: JsonObject, total: number) =>
    (mergeScan({ courses: [existing] }, fetchedWith(total), { now: 'NOW', log: () => {} }).db!.courses as JsonObject[])[0];

  // A row from before `upstream_total` existed compares with the stored count, as before.
  const first = scan(row({}), 2);
  assert.strictEqual(first.total_episodes, 2);
  assert.strictEqual(first.upstream_total, 2);
  // The repair pass recounts 1 audio file; the next night's scan keeps that.
  assert.strictEqual(scan({ ...first, total_episodes: 1 }, 2).total_episodes, 1);
  // Upstream unchanged: the stored (recounted) figure stands.
  assert.strictEqual(scan(row({ upstream_total: 2 }), 2).total_episodes, 1);
  // Upstream really grows: it is taken.
  assert.strictEqual(scan(row({ upstream_total: 2 }), 3).total_episodes, 3);
});
