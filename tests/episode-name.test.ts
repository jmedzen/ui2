import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanEpisodeName, episodeTitle } from '../src/lib/episodeName';

test('episode names drop the media extension and keep the rest', () => {
  assert.equal(cleanEpisodeName('尊者難陀為五百比丘尼說法2002-1.m4a'), '尊者難陀為五百比丘尼說法2002-1');
  assert.equal(cleanEpisodeName('U21.雜阿含經-1.M4V'), 'U21.雜阿含經-1');
  assert.equal(cleanEpisodeName('2. 講義.pdf'), '2. 講義');
  assert.equal(cleanEpisodeName('/media/x/第一講_上.mp3'), '第一講 上');
  assert.equal(cleanEpisodeName('.mp3'), '.mp3');
});

test('player titles lead with the episode number', () => {
  assert.equal(episodeTitle(1, 'a-2.m4a'), '第 2 集・a-2');
});

test('v3.0.7: names drop the course name they repeat', () => {
  const title = '雜阿含經．尊者難陀為五百比丘尼說法';
  assert.equal(cleanEpisodeName('尊者難陀為五百比丘尼說法2002-1.m4a', title), '2002-1');
  assert.equal(cleanEpisodeName('U21.雜阿含經-尊者難陀為五百比丘尼說法-1.mp4', title), '1');
  assert.equal(cleanEpisodeName('金剛經第一講.mp3', '金剛經'), '第一講');
  // Nothing left: keep the full name.
  assert.equal(cleanEpisodeName('金剛經.mp3', '金剛經'), '金剛經');
  // Unrelated names are untouched.
  assert.equal(cleanEpisodeName('第一講 上.mp3', '金剛經'), '第一講 上');
  assert.equal(cleanEpisodeName('2002-1.m4a', '雜阿含經'), '2002-1');
});

test('v3.0.7: player title skips a bare number equal to the episode', () => {
  assert.equal(episodeTitle(0, '金剛經01.mp3', '金剛經'), '第 1 集');
  assert.equal(episodeTitle(0, '金剛經07.mp3', '金剛經'), '第 1 集・07');
  assert.equal(episodeTitle(0, '金剛經-1.mp3', '金剛經'), '第 1 集');
  assert.equal(episodeTitle(1, '尊者難陀為五百比丘尼說法2002-2.m4a', '雜阿含經．尊者難陀為五百比丘尼說法'), '第 2 集・2002-2');
});
