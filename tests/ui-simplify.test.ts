import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  commonEpisodePrefix,
  episodePrefixLabel,
  episodeRowName,
  playerEpisodeTitle
} from '../src/lib/episodeName';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf-8');

test('episode lists say the shared beginning once (v3.1.0)', () => {
  const names = ['無量壽經第24-26章-法雲寺1996-1a', '無量壽經第24-26章-法雲寺1996-1b', '無量壽經第24-26章-法雲寺1996-3b'];
  const prefix = commonEpisodePrefix(names);
  assert.strictEqual(episodePrefixLabel(prefix), '無量壽經第24-26章-法雲寺1996');
  assert.deepStrictEqual(names.map((n, i) => episodeRowName(n, prefix, i)), ['1a', '1b', '3b']);
});

test('the shared beginning is cut only at a word boundary', () => {
  // 「…0」 shared by 01 / 02 must not leave 「1」「2」.
  assert.strictEqual(commonEpisodePrefix(['般若波羅蜜多心經01', '般若波羅蜜多心經02']), '般若波羅蜜多心經');
  // Too short, or a bare year, says nothing as a heading.
  assert.strictEqual(commonEpisodePrefix(['金剛經01', '金剛經02']), '');
  assert.strictEqual(commonEpisodePrefix(['2002-1', '2002-2']), '');
  // One episode, or names that share nothing: no heading.
  assert.strictEqual(commonEpisodePrefix(['無量壽經第24-26章-1a']), '');
  assert.strictEqual(commonEpisodePrefix(['甲乙丙丁-1', '戊己庚辛-2']), '');
  // A name that would be left empty keeps the whole list as it was.
  assert.strictEqual(commonEpisodePrefix(['阿彌陀經講記', '阿彌陀經講記-2']), '');
});

test('a bare number left over reads as 第 n 集', () => {
  const prefix = commonEpisodePrefix(['般若波羅蜜多心經01', '般若波羅蜜多心經02']);
  assert.strictEqual(episodeRowName('般若波羅蜜多心經02', prefix, 1), '第 2 集');
  assert.strictEqual(playerEpisodeTitle(1, '般若波羅蜜多心經02.m4a', '心經', prefix), '第 2 集');
  assert.strictEqual(
    playerEpisodeTitle(0, '無量壽經第24-26章-法雲寺1996-1a.m4a', '佛說大乘無量壽莊嚴清淨平等覺經', '無量壽經第24-26章-法雲寺1996-'),
    '第 1 集・1a'
  );
});

test('home page: no category cards, no intro, the counts live under 關於本站', () => {
  const home = read('src/components/HomePortal.tsx');
  assert.doesNotMatch(home, /本站彙整法雲資訊網|home-hero-stats|home-divisions-grid/);
  const settings = read('src/components/SettingsModal.tsx');
  assert.match(settings, /關於本站/);
  assert.match(settings, /about-stats/);
  assert.match(read('src/app/page.tsx'), /initialTab=\{settingsInitialTab\}\s*courses=\{courses\}/);
});

test('an empty 最近更新 takes no room', () => {
  assert.match(read('src/components/RecentUpdates.tsx'), /if \(rows\.length === 0\) return null;/);
});

test('course page: one line of facts, no 主講, no empty 講義 tab', () => {
  const detail = read('src/components/CourseDetail.tsx');
  assert.doesNotMatch(detail, /主講：/);
  assert.doesNotMatch(detail, /course-progress-percent/);
  assert.match(detail, /pdfTracks\.length > 0 \|\| isLoadingPdf \|\| pdfError !== null \|\| primaryTab === 'pdf'/);
  assert.match(detail, /<MoreMenu className="course-more"/);
});

test('footer: kept on every page, compact, with the three sister sites', () => {
  const footer = read('src/components/CourseFooter.tsx');
  assert.doesNotMatch(footer, /cf-columns|正在研讀|新上架與新增集數|瀏覽典藏/);
  assert.match(footer, /<SiteColophon/);
  assert.match(read('src/components/HomePortal.tsx'), /<SiteColophon/);
  const colophon = read('src/components/SiteColophon.tsx');
  assert.match(colophon, /RELATED_SITES\.map/);
  assert.match(colophon, /回到頂端/);
});

test('desktop player: low-use controls fold behind 「⋯」, phones keep the sheet', () => {
  const player = read('src/components/GlobalAudioPlayer.tsx');
  assert.match(player, /className="player-more-group"/);
  assert.match(player, /desk-more-btn/);
  const css = read('src/app/styles/simplify.css');
  // Phones: the wrappers vanish from layout so the sheet grid is unchanged.
  assert.match(css, /\.desk-more-widget,\n\.player-more-group \{\n  display: contents;/);
  assert.match(read('src/app/globals.css'), /@import '\.\/styles\/refine\.css';\n@import '\.\/styles\/simplify\.css';/);
});

test('episode search shows only for longer lists', async () => {
  const { EPISODE_SEARCH_MIN } = await import('../src/components/AudioTab');
  assert.strictEqual(EPISODE_SEARCH_MIN, 13);
});
