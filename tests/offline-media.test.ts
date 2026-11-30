import test from 'node:test';
import assert from 'node:assert';
import { isSavedOffline, proxyMediaUrl } from '../src/lib/offlineMedia';

test('offline URLs match the proxy URL the player requests', () => {
  const direct = '/api/proxy?path=%E8%AC%9B%E8%A8%98%2F01.mp3';
  assert.equal(proxyMediaUrl(direct), direct);
  assert.equal(proxyMediaUrl('講記/01.mp3'), direct);
  assert.ok(isSavedOffline('講記/01.mp3', new Set([direct])));
  assert.ok(!isSavedOffline('講記/02.mp3', new Set([direct])));
});
