'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { taipeiDay } from '@/lib/usageEvents';

interface UsageRow {
  day: string;
  event: string;
  count: number;
}

type AdminFetch = (
  url: string,
  options?: RequestInit
) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>;

/**
 * Admin-only table of the anonymous usage counters: today, the last 7 days
 * and the last 30 days per event.
 */
export default function UsageStatsPanel({ fetcher }: { fetcher: AdminFetch }) {
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable' | 'error'>('loading');
  /** When the counts were read; the day columns are relative to it. */
  const [readAt, setReadAt] = useState<number>(0);

  useEffect(() => {
    let cancelled = false;
    void fetcher('/api/stats').then(({ ok, data }) => {
      if (cancelled) return;
      if (!ok) {
        setState('error');
        return;
      }
      setReadAt(Date.now());
      setLabels((data.labels as Record<string, string>) || {});
      setRows(Array.isArray(data.rows) ? (data.rows as UsageRow[]) : []);
      setState(data.available ? 'ready' : 'unavailable');
    });
    return () => {
      cancelled = true;
    };
  }, [fetcher]);

  const table = useMemo(() => {
    const today = taipeiDay(readAt);
    const weekStart = taipeiDay(readAt - 6 * 86_400_000);
    const totals = new Map<string, { today: number; week: number; month: number }>();
    for (const key of Object.keys(labels)) totals.set(key, { today: 0, week: 0, month: 0 });
    for (const row of rows) {
      const t = totals.get(row.event) ?? { today: 0, week: 0, month: 0 };
      if (row.day === today) t.today += row.count;
      if (row.day >= weekStart) t.week += row.count;
      t.month += row.count;
      totals.set(row.event, t);
    }
    return [...totals.entries()];
  }, [rows, labels, readAt]);

  return (
    <div className="settings-section usage-stats-section">
      <h4 className="settings-section-title">📊 匿名使用統計</h4>
      <p className="settings-section-desc">
        只記錄每天每種動作的次數，不含任何使用者、IP、課程或集數資料。
      </p>
      {state === 'loading' && <p className="settings-section-desc">讀取中…</p>}
      {state === 'error' && <p className="settings-section-desc">無法讀取統計。</p>}
      {state === 'unavailable' && <p className="settings-section-desc">這個部署沒有 D1 資料庫，統計未啟用。</p>}
      {state === 'ready' && (
        <table className="usage-stats-table">
          <thead>
            <tr>
              <th scope="col">動作</th>
              <th scope="col">今天</th>
              <th scope="col">近 7 天</th>
              <th scope="col">近 30 天</th>
            </tr>
          </thead>
          <tbody>
            {table.map(([event, t]) => (
              <tr key={event}>
                <th scope="row">{labels[event] || event}</th>
                <td>{t.today}</td>
                <td>{t.week}</td>
                <td>{t.month}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
