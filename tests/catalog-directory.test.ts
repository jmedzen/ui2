import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildDirPath,
  parseDirPath,
  dirFromPathname,
  MISSING_DIR,
  buildDirectoryListing,
  courseMatchesMedia
} from '../src/lib/catalogDirectory';
import { parseCatalogPath } from '../src/lib/catalogUrl';
import type { CourseItem } from '../src/types/course';

const courses = (
  JSON.parse(fs.readFileSync(path.join(__dirname, '../src/data/courses_db.json'), 'utf8')) as {
    courses: CourseItem[];
  }
).courses;

test('Directory pages', async (t) => {
  await t.test('paths round-trip at every level, including 通用主題', () => {
    for (const key of [
      { main: 'dharma' },
      { main: 'dharma', sub: 'jing' },
      { main: 'dharma', sub: 'jing', topic: 'jinggangjing' },
      { main: 'teaching', sub: 'kaishi', topic: '' }
    ]) {
      const p = buildDirPath(key);
      assert.deepStrictEqual(parseDirPath(p), key, p);
      assert.deepStrictEqual(parseDirPath(`${p}/`), key, `${p}/`);
    }
    assert.strictEqual(buildDirPath({ main: 'teaching', sub: 'kaishi', topic: '' }), '/dir/teaching/kaishi/_');
  });

  await t.test('other paths are not directories, and directories select no course', () => {
    for (const p of ['/', '/dir', '/dir/', '/course/97', '/dir/a/b/c/d', '/dir/%E4%B8%AD', '/dir/a%2Fb', '/dir/<x>']) {
      assert.strictEqual(parseDirPath(p), null, p);
    }
    assert.strictEqual(parseCatalogPath('/dir/dharma/jing').courseId, null);
  });

  await t.test('every tree branch has a listing whose size matches the tree count', () => {
    const counts = new Map<string, number>();
    for (const c of courses) {
      for (const key of [
        { main: c.main_menu },
        { main: c.main_menu, sub: c.sub_menu },
        { main: c.main_menu, sub: c.sub_menu, topic: c.topic || '' }
      ]) {
        const p = buildDirPath(key);
        counts.set(p, (counts.get(p) || 0) + 1);
      }
    }
    for (const [p, n] of counts) {
      const key = parseDirPath(p);
      assert.ok(key, `catalog key must survive the URL: ${p}`);
      const listing = buildDirectoryListing(courses, key!);
      assert.ok(listing, p);
      assert.strictEqual(listing!.courses.length, n, p);
      const grouped = listing!.groups.reduce((sum, g) => sum + g.courses.length, 0);
      assert.strictEqual(grouped, n, `groups must hold every course: ${p}`);
    }
  });

  await t.test('a 主分類 page groups by 子分類 and names its crumbs', () => {
    const listing = buildDirectoryListing(courses, { main: 'dharma' })!;
    assert.strictEqual(listing.title, '佛法經論');
    assert.deepStrictEqual(
      listing.groups.map((g) => g.key.sub).sort(),
      ['jing', 'lun', 'yoga']
    );
    const leaf = buildDirectoryListing(courses, { main: 'dharma', sub: 'jing', topic: 'jinggangjing' })!;
    assert.strictEqual(leaf.crumbs.length, 3);
    assert.strictEqual(leaf.groups.length, 1);
  });

  await t.test('an unknown directory yields no listing', () => {
    assert.strictEqual(buildDirectoryListing(courses, { main: 'nope' }), null);
  });

  await t.test('media counts use the sidebar filter rules', () => {
    const listing = buildDirectoryListing(courses, { main: 'teaching' })!;
    assert.strictEqual(listing.counts.audio, listing.courses.filter((c) => courseMatchesMedia(c, 'audio')).length);
    assert.strictEqual(listing.counts.video, listing.courses.filter((c) => courseMatchesMedia(c, 'video')).length);
    assert.strictEqual(listing.counts.pdf, listing.courses.filter((c) => courseMatchesMedia(c, 'pdf')).length);
  });

  await t.test('the rewrite serves /dir/… from the single page', () => {
    const config = fs.readFileSync(path.join(__dirname, '../next.config.ts'), 'utf8');
    for (const src of ["'/dir/:main'", "'/dir/:main/:sub'", "'/dir/:main/:sub/:topic'"]) {
      assert.ok(config.includes(src), src);
    }
  });
});

test('v3.0.7: a malformed /dir address shows 找不到, other paths stay null', () => {
  assert.deepStrictEqual(dirFromPathname('/dir/%E4%BD%9B%E6%B3%95'), MISSING_DIR);
  assert.deepStrictEqual(dirFromPathname('/dir'), MISSING_DIR);
  assert.strictEqual(dirFromPathname('/course/31'), null);
  assert.strictEqual(dirFromPathname('/'), null);
  assert.deepStrictEqual(dirFromPathname('/dir/abc'), { main: 'abc' });
  assert.strictEqual(buildDirectoryListing([], MISSING_DIR), null);
});
