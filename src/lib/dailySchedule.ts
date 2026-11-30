/**
 * Daily maintenance schedule: configuration and time-zone math shared by the
 * Docker in-process scheduler (dailyMaintenance.ts) and the Workers cron
 * trigger (maintenance/daily.ts). No Node APIs, so the Worker can import it.
 *
 *  - DAILY_MAINTENANCE=0       disable the schedule (buttons keep working)
 *  - DAILY_MAINTENANCE_TIME    "HH:MM", default 04:00
 *  - DAILY_MAINTENANCE_TZ      IANA zone, default Asia/Taipei
 */

export interface DailyConfig {
  enabled: boolean;
  hour: number;
  minute: number;
  timeZone: string;
}

const DEFAULT_TIME = '04:00';
const DEFAULT_TZ = 'Asia/Taipei';

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function readDailyConfig(env: Record<string, string | undefined> = process.env): DailyConfig {
  const flag = (env.DAILY_MAINTENANCE || '').trim().toLowerCase();
  const enabled = !['0', 'false', 'off', 'no', 'disabled'].includes(flag);

  let hour = 4;
  let minute = 0;
  const raw = (env.DAILY_MAINTENANCE_TIME || DEFAULT_TIME).trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (m && Number(m[1]) < 24 && Number(m[2]) < 60) {
    hour = Number(m[1]);
    minute = Number(m[2]);
  } else if (env.DAILY_MAINTENANCE_TIME) {
    console.warn(`[Daily] Invalid DAILY_MAINTENANCE_TIME "${raw}"; using ${DEFAULT_TIME}.`);
  }

  let timeZone = (env.DAILY_MAINTENANCE_TZ || DEFAULT_TZ).trim();
  if (!isValidTimeZone(timeZone)) {
    console.warn(`[Daily] Invalid DAILY_MAINTENANCE_TZ "${timeZone}"; using ${DEFAULT_TZ}.`);
    timeZone = DEFAULT_TZ;
  }

  return { enabled, hour, minute, timeZone };
}

/** Wall-clock date and minute-of-day of `date` in `timeZone`. */
export function zonedParts(date: Date, timeZone: string): { dateKey: string; minuteOfDay: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  return {
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    minuteOfDay: Number(get('hour')) * 60 + Number(get('minute'))
  };
}

export function describeSchedule(config: DailyConfig = readDailyConfig()): string {
  if (!config.enabled) return '手動觸發（每日自動排程已停用）';
  const hh = String(config.hour).padStart(2, '0');
  const mm = String(config.minute).padStart(2, '0');
  return `每日 ${hh}:${mm}（${config.timeZone}）自動執行，亦可手動觸發`;
}
