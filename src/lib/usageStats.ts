/**
 * Sends anonymous usage counts to /api/stats (browser side).
 *
 * Fire-and-forget through `sendBeacon`, so it never delays a click or keeps a
 * page from unloading. The request carries only the event name. A device
 * counts once per day for `visit`, and at most MAX_PER_SESSION events are sent
 * per page load so a stuck loop cannot flood the counters.
 */
import { isUsageEvent, taipeiDay, type UsageEvent } from './usageEvents';

const MAX_PER_SESSION = 60;
/** Outside the `fayun_` prefix on purpose: not learning data, not backed up. */
const VISIT_DAY_KEY = 'ui2_stats_visit_day';

let sentThisSession = 0;

export function trackEvent(event: UsageEvent): void {
  if (typeof window === 'undefined' || !isUsageEvent(event)) return;
  if (sentThisSession >= MAX_PER_SESSION) return;
  // Local development and tests stay out of the production counts.
  if (/^(localhost|127\.|\[::1\])/.test(window.location.hostname)) return;
  sentThisSession += 1;
  const body = JSON.stringify({ e: event });
  try {
    if (navigator.sendBeacon?.('/api/stats', new Blob([body], { type: 'application/json' }))) return;
  } catch {}
  try {
    void fetch('/api/stats', {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/json' },
      keepalive: true
    }).catch(() => {});
  } catch {}
}

/** Counts this device once per Taipei day. */
export function trackDailyVisit(): void {
  if (typeof window === 'undefined') return;
  const today = taipeiDay();
  try {
    if (window.localStorage.getItem(VISIT_DAY_KEY) === today) return;
    window.localStorage.setItem(VISIT_DAY_KEY, today);
  } catch {
    return;
  }
  trackEvent('visit');
}
