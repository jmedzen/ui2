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
