import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import {
  RATE_PRESETS,
  RATE_MIN,
  RATE_MAX,
  RATE_STEP,
  normalizeRate,
  stepRate,
  formatRate,
  readPlayerPrefs,
  savePlayerPrefs,
  DEFAULT_PLAYER_PREFS
} from '@/lib/playbackStore';

/** In-memory storage matching the SafeStorage shape used by playbackStore. */
function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => (data.has(k) ? (data.get(k) as string) : null),
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
    data
  };
}

test('speed presets are 0.8 / 0.9 / 1.0 / 1.1 / 1.25', () => {
  assert.deepStrictEqual([...RATE_PRESETS], [0.8, 0.9, 1, 1.1, 1.25]);
  assert.strictEqual(RATE_STEP, 0.05);
  assert.strictEqual(RATE_MIN, 0.5);
  assert.strictEqual(RATE_MAX, 2);
});

test('normalizeRate snaps to the 0.05 grid, clamps, and rejects junk', () => {
  assert.strictEqual(normalizeRate(1.1 + 0.05), 1.15); // no float noise
  assert.strictEqual(normalizeRate(1.03), 1.05);
  assert.strictEqual(normalizeRate(0.1), RATE_MIN);
  assert.strictEqual(normalizeRate(9), RATE_MAX);
  assert.strictEqual(normalizeRate('1.25'), 1.25);
  assert.strictEqual(normalizeRate(NaN), null);
  assert.strictEqual(normalizeRate(''), null);
  assert.strictEqual(normalizeRate(undefined), null);
  assert.strictEqual(normalizeRate({}), null);
});

test('stepRate moves one 0.05 step and stops at the range ends', () => {
  assert.strictEqual(stepRate(1, 1), 1.05);
  assert.strictEqual(stepRate(1, -1), 0.95);
  assert.strictEqual(stepRate(1.1, 1), 1.15);
  assert.strictEqual(stepRate(RATE_MAX, 1), RATE_MAX);
  assert.strictEqual(stepRate(RATE_MIN, -1), RATE_MIN);

  // Repeated steps never accumulate float error.
  let r = 1;
  for (let i = 0; i < 7; i++) r = stepRate(r, 1);
  assert.strictEqual(r, 1.35);
  for (let i = 0; i < 7; i++) r = stepRate(r, -1);
  assert.strictEqual(r, 1);
});

test('formatRate shows 1.0 for whole numbers and trims the rest', () => {
  assert.strictEqual(formatRate(1), '1.0');
  assert.strictEqual(formatRate(2), '2.0');
  assert.strictEqual(formatRate(0.8), '0.8');
  assert.strictEqual(formatRate(1.25), '1.25');
  assert.strictEqual(formatRate(1.1 + 0.05), '1.15');
});

test('a speed saved by an older build is restored unchanged', () => {
  // The old presets were 0.75 / 1 / 1.25 / 1.5 / 2.
  for (const old of [0.75, 1, 1.25, 1.5, 2]) {
    const storage = memoryStorage();
    savePlayerPrefs({ ...DEFAULT_PLAYER_PREFS, rate: old }, storage);
    assert.strictEqual(readPlayerPrefs(storage).rate, old, `old rate ${old} must survive`);
  }
});

test('stepper values round-trip through storage', () => {
  for (const rate of [0.55, 0.95, 1.05, 1.15, 1.85]) {
    const storage = memoryStorage();
    savePlayerPrefs({ ...DEFAULT_PLAYER_PREFS, rate }, storage);
    assert.strictEqual(readPlayerPrefs(storage).rate, rate);
  }
});

test('a corrupt or out-of-range stored speed falls back to 1.0', () => {
  const key = (() => {
    const s = memoryStorage();
    savePlayerPrefs(DEFAULT_PLAYER_PREFS, s);
    return [...s.data.keys()][0];
  })();
  for (const bad of [3, 0.1, 0, -1, 'fast', null, '']) {
    const storage = memoryStorage({ [key]: JSON.stringify({ ...DEFAULT_PLAYER_PREFS, rate: bad }) });
    assert.strictEqual(readPlayerPrefs(storage).rate, 1, `stored ${JSON.stringify(bad)} must reset`);
  }
});

test('the audio player renders presets from RATE_PRESETS and an accessible stepper', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/components/GlobalAudioPlayer.tsx'), 'utf-8');
  assert.match(src, /RATE_PRESETS\.map\(/, 'presets must come from the shared list');
  assert.doesNotMatch(src, /\[0\.75, 1\.0, 1\.25, 1\.5, 2\.0\]/, 'the old hard-coded list must be gone');

  // The current value is a keyboard-operable spinbutton announcing its value.
  assert.match(src, /role="spinbutton"/);
  assert.match(src, /tabIndex=\{0\}/);
  assert.match(src, /aria-valuenow=\{playbackRate\}/);
  assert.match(src, /aria-valuemin=\{RATE_MIN\}/);
  assert.match(src, /aria-valuemax=\{RATE_MAX\}/);
  assert.match(src, /onKeyDown=\{handleRateKeyDown\}/);
  assert.match(src, /e\.key === 'ArrowUp'\) next = stepRate\(playbackRate, 1\)/);
  assert.match(src, /e\.key === 'ArrowDown'\) next = stepRate\(playbackRate, -1\)/);

  // Up/down buttons step by one and disable at the range ends.
  assert.match(src, /setRate\(stepRate\(playbackRate, 1\)\)/);
  assert.match(src, /setRate\(stepRate\(playbackRate, -1\)\)/);
  assert.match(src, /disabled=\{playbackRate >= RATE_MAX\}/);
  assert.match(src, /disabled=\{playbackRate <= RATE_MIN\}/);
});

test('setRate snaps whatever it is given before it reaches the element', () => {
  const ctx = fs.readFileSync(path.join(process.cwd(), 'src/context/AudioContext.tsx'), 'utf-8');
  assert.match(
    ctx,
    /const setRate = useCallback\(\(requested: number\) => \{[\s\S]{0,300}?const rate = normalizeRate\(requested\) \?\? DEFAULT_PLAYER_PREFS\.rate;/
  );
});
