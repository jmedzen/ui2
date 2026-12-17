import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';

import {
  AUTO_RETRY_BUDGET_S,
  AUTO_RETRY_DELAYS_S,
  AUTO_RETRY_FAST_COUNT,
  AUTO_RETRY_FIRST_DELAY_S,
  AUTO_RETRY_MAX_ATTEMPTS,
  AUTO_RETRY_STEP_S,
  AutoRetryLoop,
  buildRetryDelays,
  crossTabWaitMs,
  delayForAttempt,
  parseAttemptStamp,
  retryCountdownText
} from '@/lib/autoRetry';

const read = (p: string) => fs.readFileSync(p, 'utf8');

test('schedule: ten 1 s retries, then 2 s growing by 1 s, within 30 minutes', () => {
  assert.strictEqual(AUTO_RETRY_FAST_COUNT, 10);
  assert.deepStrictEqual(AUTO_RETRY_DELAYS_S.slice(0, 10), Array(10).fill(1));
  assert.strictEqual(AUTO_RETRY_DELAYS_S[10], AUTO_RETRY_FIRST_DELAY_S);
  assert.strictEqual(AUTO_RETRY_FIRST_DELAY_S, 2);
  for (let i = 11; i < AUTO_RETRY_DELAYS_S.length; i++) {
    assert.strictEqual(AUTO_RETRY_DELAYS_S[i] - AUTO_RETRY_DELAYS_S[i - 1], AUTO_RETRY_STEP_S);
  }
  assert.strictEqual(AUTO_RETRY_STEP_S, 1);
  const total = AUTO_RETRY_DELAYS_S.reduce((a, b) => a + b, 0);
  assert.ok(total <= AUTO_RETRY_BUDGET_S, `total ${total}s exceeds budget`);
  // One more step would overshoot, so the schedule really runs ~30 minutes.
  const next = AUTO_RETRY_DELAYS_S[AUTO_RETRY_DELAYS_S.length - 1] + AUTO_RETRY_STEP_S;
  assert.ok(total + next > AUTO_RETRY_BUDGET_S);
  assert.ok(total >= 29 * 60, `total ${total}s is well short of 30 minutes`);
});

test('schedule numbers quoted in the PR: 68 attempts, last wait 59 s, 1,779 s total', () => {
  assert.strictEqual(AUTO_RETRY_MAX_ATTEMPTS, 68);
  assert.strictEqual(AUTO_RETRY_DELAYS_S[67], 59);
  assert.strictEqual(AUTO_RETRY_DELAYS_S.reduce((a, b) => a + b, 0), 1779);
});

test('buildRetryDelays handles small budgets and is frozen in the module', () => {
  assert.deepStrictEqual(buildRetryDelays(10, 1, 2, 1, 0), []);
  assert.deepStrictEqual(buildRetryDelays(3, 1, 2, 1, 10), [1, 1, 1, 2, 3]);
  assert.deepStrictEqual(buildRetryDelays(0, 1, 2, 3, 10), [2, 5]);
  assert.ok(Object.isFrozen(AUTO_RETRY_DELAYS_S));
});

test('delayForAttempt returns null once the schedule is spent', () => {
  assert.strictEqual(delayForAttempt(0), 1);
  assert.strictEqual(delayForAttempt(9), 1);
  assert.strictEqual(delayForAttempt(10), 2);
  assert.strictEqual(delayForAttempt(11), 3);
  assert.strictEqual(delayForAttempt(-1), null);
  assert.strictEqual(delayForAttempt(AUTO_RETRY_MAX_ATTEMPTS), null);
});

test('cross-tab guard postpones only when another tab tried within one wait', () => {
  assert.strictEqual(crossTabWaitMs(null, 10_000, 5_000), 0);
  assert.strictEqual(crossTabWaitMs(9_000, 10_000, 5_000), 4_000);
  assert.strictEqual(crossTabWaitMs(4_000, 10_000, 5_000), 0);
  // A stamp from the future (clock change) never stalls the loop.
  assert.strictEqual(crossTabWaitMs(20_000, 10_000, 5_000), 0);
  assert.strictEqual(parseAttemptStamp(null), null);
  assert.strictEqual(parseAttemptStamp('abc'), null);
  assert.strictEqual(parseAttemptStamp('-5'), null);
  assert.strictEqual(parseAttemptStamp('1700000000000'), 1700000000000);
});

test('countdown text names seconds and attempt number', () => {
  assert.strictEqual(retryCountdownText(4.2, 2), `5 秒後自動重試（第 2 次，共 ${AUTO_RETRY_MAX_ATTEMPTS} 次）`);
  assert.match(retryCountdownText(-1, 1), /^0 秒後/);
});

/** A loop on a fake clock: timers run only when `advance` passes them. */
function harness(opts: { hidden?: boolean; otherTabStamp?: number | null } = {}) {
  let t = 1_000_000;
  let hidden = opts.hidden ?? false;
  let stamp: number | null = opts.otherTabStamp ?? null;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  let retries = 0;
  const loop = new AutoRetryLoop({
    now: () => t,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.push({ at: t + ms, fn, id });
      return id;
    },
    clearTimer: (id) => {
      timers = timers.filter((x) => x.id !== id);
    },
    isHidden: () => hidden,
    readStamp: () => stamp,
    writeStamp: (at) => {
      stamp = at;
    }
  });
  loop.setRetry(() => {
    retries += 1;
  });
  loop.activate();
  const advance = (ms: number) => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const due = timers[0];
      if (!due || due.at > end) break;
      timers.shift();
      t = due.at;
      due.fn();
    }
    t = end;
  };
  /** A retry ran and failed again. */
  const failAgain = () => {
    loop.report(true, true);
    loop.report(true, false);
  };
  return {
    loop,
    advance,
    failAgain,
    get retries() {
      return retries;
    },
    get pending() {
      return timers.length;
    },
    setHidden: (h: boolean) => {
      hidden = h;
      loop.visibilityChanged(h);
    },
    setStamp: (s: number) => {
      stamp = s;
    },
    get now() {
      return t;
    }
  };
}

test('loop: ten retries 1 s apart, then 2 s, 3 s ...', () => {
  const h = harness();
  h.loop.report(true, false);
  assert.strictEqual(h.loop.getSnapshot().phase, 'waiting');
  for (let i = 1; i <= 10; i++) {
    assert.strictEqual(h.loop.getSnapshot().delayS, 1);
    h.advance(999);
    assert.strictEqual(h.retries, i - 1);
    h.advance(1);
    assert.strictEqual(h.retries, i);
    h.failAgain();
  }
  assert.strictEqual(h.loop.getSnapshot().delayS, 2);
  assert.strictEqual(h.loop.getSnapshot().nextAttempt, 11);
  h.advance(2_000);
  assert.strictEqual(h.retries, 11);
  h.failAgain();
  assert.strictEqual(h.loop.getSnapshot().delayS, 3);
});

test('loop: stops after 68 attempts and about 30 minutes; manual retry restarts it', () => {
  const h = harness();
  const start = h.now;
  h.loop.report(true, false);
  for (let i = 0; i < 80; i++) {
    h.advance(200_000);
    if (h.loop.getSnapshot().phase === 'stopped') break;
    h.failAgain();
  }
  assert.strictEqual(h.retries, AUTO_RETRY_MAX_ATTEMPTS);
  assert.strictEqual(h.loop.getSnapshot().phase, 'stopped');
  assert.strictEqual(h.pending, 0);
  assert.ok(h.now - start <= 80 * 200_000);
  // Manual 重新載入 still works and gives a fresh schedule.
  h.loop.retryNow();
  assert.strictEqual(h.retries, AUTO_RETRY_MAX_ATTEMPTS + 1);
  h.failAgain();
  assert.strictEqual(h.loop.getSnapshot().phase, 'waiting');
  assert.strictEqual(h.loop.getSnapshot().delayS, 1);
});

test('loop: success clears the error and resets the schedule', () => {
  const h = harness();
  h.loop.report(true, false);
  h.advance(1_000);
  h.failAgain();
  h.advance(1_000);
  h.loop.report(false, true);
  h.loop.report(false, false);
  assert.strictEqual(h.loop.getSnapshot().phase, 'idle');
  assert.strictEqual(h.pending, 0);
  h.loop.report(true, false);
  assert.strictEqual(h.loop.getSnapshot().nextAttempt, 1);
});

test('loop: hidden tab pauses, returning retries at once', () => {
  const h = harness();
  h.loop.report(true, false);
  h.setHidden(true);
  assert.strictEqual(h.loop.getSnapshot().phase, 'paused');
  assert.strictEqual(h.pending, 0);
  h.advance(60 * 60_000);
  assert.strictEqual(h.retries, 0);
  h.setHidden(false);
  assert.strictEqual(h.retries, 1);
  // A failure that comes back while hidden waits for the tab to return.
  h.setHidden(true);
  h.failAgain();
  assert.strictEqual(h.loop.getSnapshot().phase, 'paused');
});

test('loop: starts paused in a background tab', () => {
  const h = harness({ hidden: true });
  h.loop.report(true, false);
  assert.strictEqual(h.loop.getSnapshot().phase, 'paused');
  assert.strictEqual(h.pending, 0);
});

test('loop: cancel stops it; immediate retry and online fire at once', () => {
  const h = harness();
  h.loop.report(true, false);
  h.loop.retryNow();
  assert.strictEqual(h.retries, 1);
  h.failAgain();
  h.loop.online();
  assert.strictEqual(h.retries, 2);
  h.failAgain();
  h.loop.cancel();
  assert.strictEqual(h.loop.getSnapshot().phase, 'cancelled');
  h.advance(60 * 60_000);
  h.failAgain();
  assert.strictEqual(h.retries, 2);
  assert.strictEqual(h.pending, 0);
});

test('loop: another tab that just tried postpones this tab', () => {
  const h = harness();
  h.loop.report(true, false);
  h.setStamp(h.now + 600); // the other tab fires 0.4 s before us
  h.advance(1_000);
  assert.strictEqual(h.retries, 0);
  h.advance(599);
  assert.strictEqual(h.retries, 0);
  h.advance(1);
  assert.strictEqual(h.retries, 1);
});

test('loop: dispose clears its timer (leaving the course or unmounting)', () => {
  const h = harness();
  h.loop.report(true, false);
  assert.strictEqual(h.pending, 1);
  h.loop.dispose();
  assert.strictEqual(h.pending, 0);
  h.advance(60_000);
  assert.strictEqual(h.retries, 0);
});

test('hook wires visibility, online and cleanup to the loop', () => {
  const src = read('src/lib/useAutoRetry.ts');
  assert.match(src, /addEventListener\('visibilitychange'/);
  assert.match(src, /removeEventListener\('visibilitychange'/);
  assert.match(src, /addEventListener\('online'/);
  assert.match(src, /removeEventListener\('online'/);
  assert.match(src, /return \(\) => loop\.dispose\(\)/);
  assert.match(src, /clearInterval/);
});

test('course page runs one loop per list and retries only the failed list', () => {
  const src = read('src/components/CourseDetail.tsx');
  for (const list of ['audio', 'video', 'pdf']) {
    assert.match(src, new RegExp(`key: \`${list}:\\$\\{course\\.id\\}\``));
  }
  assert.match(src, /useAudioTracks\(course, reloadToken \+ audioAutoToken\)/);
  assert.match(src, /useVideoTracks\(course, reloadToken \+ videoAutoToken\)/);
  assert.match(src, /usePdfTracks\(course, reloadToken \+ pdfAutoToken\)/);
  assert.match(src, /autoRetry=\{videoAutoRetry\}/);
  assert.match(src, /autoRetry=\{pdfAutoRetry\}/);
  assert.match(src, /autoRetry=\{audioAutoRetry\}/);
  assert.match(read('src/components/AudioTab.tsx'), /autoRetry=\{autoRetry\}/);
});

test('error state keeps the manual button and offers cancel while waiting', () => {
  const src = read('src/components/ListErrorState.tsx');
  assert.match(src, /重新載入/);
  assert.match(src, /立即重試/);
  assert.match(src, /取消自動重試/);
  assert.match(src, /已停止自動重試/);
});
