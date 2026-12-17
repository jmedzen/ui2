/**
 * Automatic retry schedule for the course page's list loaders (audio, video,
 * handouts) when the directory listing service cannot be reached.
 *
 * The person asked for: the first 10 retries 1 s apart, then waits starting
 * at 2 s and growing slowly in an arithmetic progression, giving up once
 * about 30 minutes have gone by. The manual "重新載入" button always stays.
 *
 * Waits: 1 s × 10, then 2, 3, 4, ... 59 s (step 1 s). Attempts are added
 * while the total wait stays within 30 minutes: 68 attempts, 1,779 s (about
 * 29 min 39 s) in all.
 *
 * Kept free of React and the DOM so the numbers can be tested directly.
 */

export const AUTO_RETRY_FAST_COUNT = 10;
export const AUTO_RETRY_FAST_DELAY_S = 1;
export const AUTO_RETRY_FIRST_DELAY_S = 2;
export const AUTO_RETRY_STEP_S = 1;
export const AUTO_RETRY_BUDGET_S = 30 * 60;

/** Waits in seconds, one per automatic attempt, in order. */
export function buildRetryDelays(
  fastCount = AUTO_RETRY_FAST_COUNT,
  fastDelay = AUTO_RETRY_FAST_DELAY_S,
  first = AUTO_RETRY_FIRST_DELAY_S,
  step = AUTO_RETRY_STEP_S,
  budget = AUTO_RETRY_BUDGET_S
): number[] {
  const delays: number[] = [];
  let total = 0;
  for (let i = 0; i < fastCount && total + fastDelay <= budget; i++) {
    delays.push(fastDelay);
    total += fastDelay;
  }
  for (let d = first; total + d <= budget; d += step) {
    delays.push(d);
    total += d;
  }
  return delays;
}

export const AUTO_RETRY_DELAYS_S: readonly number[] = Object.freeze(buildRetryDelays());
export const AUTO_RETRY_MAX_ATTEMPTS = AUTO_RETRY_DELAYS_S.length;

/** Wait before the given 0-based attempt, or null once the schedule is spent. */
export function delayForAttempt(attemptIndex: number): number | null {
  if (attemptIndex < 0 || attemptIndex >= AUTO_RETRY_DELAYS_S.length) return null;
  return AUTO_RETRY_DELAYS_S[attemptIndex];
}

/*
 * Cross-tab guard. Every open tab of the same course would otherwise run its
 * own loop against the same listing. Before an attempt, a tab writes the time
 * to localStorage under the list's key; a tab whose timer fires while another
 * tab attempted the same list less than one wait ago postpones instead of
 * firing. Hidden tabs never fire at all (see useAutoRetry), so in practice
 * only the tab being looked at retries.
 */

export const AUTO_RETRY_STORAGE_PREFIX = 'ui2:autoRetry:';

/** Milliseconds to postpone because another tab just tried, or 0 to go now. */
export function crossTabWaitMs(lastAttemptAt: number | null, now: number, delayMs: number): number {
  if (lastAttemptAt === null || !Number.isFinite(lastAttemptAt)) return 0;
  const since = now - lastAttemptAt;
  // A clock change or a stamp from the future: ignore rather than stall.
  if (since < 0 || since >= delayMs) return 0;
  return delayMs - since;
}

export function parseAttemptStamp(raw: string | null): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Text under the error message while a retry is pending. */
export function retryCountdownText(secondsLeft: number, attemptNumber: number): string {
  return `${Math.max(0, Math.ceil(secondsLeft))} 秒後自動重試（第 ${attemptNumber} 次，共 ${AUTO_RETRY_MAX_ATTEMPTS} 次）`;
}

/* ------------------------------------------------------------------ *
 * The retry loop itself, outside React so it can be driven by fake timers in
 * tests. `useAutoRetry` owns one per list per course and feeds it load results,
 * visibility changes and `online` events.
 * ------------------------------------------------------------------ */

export type AutoRetryPhase = 'idle' | 'waiting' | 'paused' | 'stopped' | 'cancelled';

export interface AutoRetrySnapshot {
  phase: AutoRetryPhase;
  /** Epoch ms of the next attempt while waiting. */
  dueAt: number;
  /** Length of the current wait in seconds while waiting. */
  delayS: number;
  /** 1-based number of the next automatic attempt. */
  nextAttempt: number;
}

export interface AutoRetryDeps {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  isHidden: () => boolean;
  readStamp: () => number | null;
  writeStamp: (at: number) => void;
}

export class AutoRetryLoop {
  private attempts = 0;
  private timer: unknown = null;
  private failed = false;
  private listeners = new Set<() => void>();
  private snapshot: AutoRetrySnapshot = { phase: 'idle', dueAt: 0, delayS: 0, nextAttempt: 1 };
  private disposed = false;
  private retry: () => void = () => {};

  constructor(private readonly deps: AutoRetryDeps) {}

  /** What an attempt runs (the list loader's reload). */
  setRetry(fn: () => void): void {
    this.retry = fn;
  }

  /** (Re)attach after `dispose`, e.g. React StrictMode's effect re-run. */
  activate(): void {
    this.disposed = false;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): AutoRetrySnapshot => this.snapshot;

  /** Latest load result: call whenever `failed` or `loading` changes. */
  report(failed: boolean, loading: boolean): void {
    if (this.disposed || loading) return;
    this.failed = failed;
    if (!failed) {
      // Success, or nothing to load: forget the loop.
      this.stopTimer();
      this.attempts = 0;
      this.set({ phase: 'idle', dueAt: 0, delayS: 0, nextAttempt: 1 });
      return;
    }
    const p = this.snapshot.phase;
    if (p === 'cancelled' || p === 'stopped') return;
    this.schedule();
  }

  /** Hidden tabs pause; a tab coming back retries at once. */
  visibilityChanged(hidden: boolean): void {
    if (this.disposed) return;
    if (hidden) {
      if (this.snapshot.phase === 'waiting') {
        this.stopTimer();
        this.set({ phase: 'paused', dueAt: 0, delayS: 0 });
      }
    } else if (this.snapshot.phase === 'paused' && this.failed) {
      this.fire(true);
    }
  }

  /** The network came back: retry at once. */
  online(): void {
    const p = this.snapshot.phase;
    if (!this.disposed && this.failed && (p === 'waiting' || p === 'paused')) this.fire(false);
  }

  /** The reader's button. Restarts a stopped or cancelled loop from scratch. */
  retryNow(): void {
    if (this.disposed) return;
    const p = this.snapshot.phase;
    if (p === 'stopped' || p === 'cancelled') {
      this.stopTimer();
      this.attempts = 0;
      this.set({ phase: 'idle', dueAt: 0, delayS: 0, nextAttempt: 1 });
      this.deps.writeStamp(this.deps.now());
      this.retry();
      return;
    }
    this.fire(false);
  }

  cancel(): void {
    if (this.disposed) return;
    this.stopTimer();
    this.set({ phase: 'cancelled', dueAt: 0, delayS: 0 });
  }

  /** No timer may outlive the page or the course. */
  dispose(): void {
    this.disposed = true;
    this.stopTimer();
  }

  private schedule(): void {
    this.stopTimer();
    const delay = delayForAttempt(this.attempts);
    if (delay === null) {
      this.set({ phase: 'stopped', dueAt: 0, delayS: 0 });
      return;
    }
    if (this.deps.isHidden()) {
      this.set({ phase: 'paused', dueAt: 0, delayS: 0 });
      return;
    }
    this.set({ phase: 'waiting', dueAt: this.deps.now() + delay * 1000, delayS: delay });
    this.timer = this.deps.setTimer(() => this.fire(true), delay * 1000);
  }

  private fire(checkOtherTabs: boolean): void {
    this.stopTimer();
    if (this.attempts >= AUTO_RETRY_MAX_ATTEMPTS) {
      this.set({ phase: 'stopped', dueAt: 0, delayS: 0 });
      return;
    }
    const t = this.deps.now();
    if (checkOtherTabs) {
      const delayMs = (delayForAttempt(this.attempts) ?? 0) * 1000;
      const wait = crossTabWaitMs(this.deps.readStamp(), t, delayMs);
      if (wait > 0) {
        this.set({ phase: 'waiting', dueAt: t + wait, delayS: Math.ceil(wait / 1000) });
        this.timer = this.deps.setTimer(() => this.fire(true), wait);
        return;
      }
    }
    this.deps.writeStamp(t);
    this.attempts += 1;
    this.set({ phase: 'idle', dueAt: 0, delayS: 0, nextAttempt: this.attempts + 1 });
    this.retry();
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
  }

  private set(patch: Partial<AutoRetrySnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of this.listeners) fn();
  }
}
