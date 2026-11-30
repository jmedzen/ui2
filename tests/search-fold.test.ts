import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldForSearch } from '../src/lib/searchFold';
import { courseMatchesQuery, rankCourseMatches, suggestCourses } from '../src/lib/courseSearch';
import type { CourseItem } from '../src/types/course';

function course(id: number, name: string): CourseItem {
  return {
    id,
    name,
    main_menu_title: '',
    sub_menu_title: '',
    location: '',
    time: '',
    topic_title: '',
    comment: ''
  } as unknown as CourseItem;
}

test('folds Simplified, variants, case and separators', () => {
  assert.equal(foldForSearch('金剛經'), foldForSearch('金刚经'));
  assert.equal(foldForSearch('玅境'), foldForSearch('妙境'));
  assert.equal(foldForSearch('毘婆沙'), foldForSearch('毗婆沙'));
  assert.equal(foldForSearch('瑜伽 師地論．本地分'), foldForSearch('瑜伽师地论本地分'));
  assert.equal(foldForSearch('ABC'), 'abc');
});

test('a Simplified query finds the Traditional title', () => {
  const list = [course(1, '金剛般若波羅蜜經'), course(2, '大乘起信論')];
  assert.ok(courseMatchesQuery(list[0], '金刚经') || courseMatchesQuery(list[0], '金刚般若'));
  assert.ok(courseMatchesQuery(list[1], '大乘起信论'));
  assert.deepEqual(
    rankCourseMatches(list.filter((c) => courseMatchesQuery(c, '起信论')), '起信论').map((c) => c.id),
    [2]
  );
});

test('suggests near titles when nothing matches', () => {
  const list = [course(1, '金剛般若波羅蜜經'), course(2, '大乘起信論'), course(3, '妙法蓮華經')];
  assert.ok(!list.some((c) => courseMatchesQuery(c, '金剛般若經')));
  assert.deepEqual(suggestCourses(list, '金剛般若經').map((c) => c.id), [1]);
  assert.deepEqual(suggestCourses(list, '好'), []);
  assert.deepEqual(suggestCourses(list, '電腦程式'), []);
});
