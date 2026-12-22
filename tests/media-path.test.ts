import test from 'node:test';
import assert from 'node:assert';
import { cleanMediaPath } from '@/lib/mediaPath';

test('Media path clean-up', async (t) => {
  await t.test('cleanMediaPath strips proxy wrappers cleanly', () => {
    const raw1 = '/audio/01.mp3';
    assert.strictEqual(cleanMediaPath(raw1), '/audio/01.mp3');

    const raw2 = '/api/proxy?path=%2Faudio%2F01.mp3&extra=1';
    assert.strictEqual(cleanMediaPath(raw2), '/audio/01.mp3');

    const raw3 = '/api/proxy?url=https%3A%2F%2Fwww.fayun.org%2Fftpadmin%2F01.mp4';
    assert.strictEqual(cleanMediaPath(raw3), 'https://www.fayun.org/ftpadmin/01.mp4');

    assert.strictEqual(cleanMediaPath(''), '');
  });

  await t.test('cleanMediaPath prevents nested encoding accumulation', () => {
    let nested = '/audio/test.mp3';
    for (let i = 0; i < 5; i++) {
      nested = `/api/proxy?path=${encodeURIComponent(nested)}`;
    }
    const cleaned = cleanMediaPath(nested);
    assert.strictEqual(cleaned, '/audio/test.mp3');
  });

  await t.test('cleanMediaPath tolerates malformed percent sequences without throwing', () => {
    // A bare "%" is invalid percent-encoding; decoding must not raise URIError.
    const malformed = '/api/proxy?path=%2Fmedia%2F100%25test.mp3';
    assert.doesNotThrow(() => cleanMediaPath(malformed));

    const rawPercent = '/media/100%講記/a.mp3';
    assert.strictEqual(cleanMediaPath(rawPercent), rawPercent);
  });
});
