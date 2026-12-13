'use client';

import React, { useEffect, useState } from 'react';

type AdminFetch = (
  url: string,
  options?: RequestInit
) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> }>;

type Source = 'crawler' | 'mcp';

interface Measure {
  source: Source;
  subrequests: number;
  waitMs: number;
  bytes: number;
  rows: number;
  rowsWithFolder: number;
  categories: Array<{ category: string; ms: number; bytes: number; rows: number; error?: string }>;
}

interface Comparison {
  onlyCrawler: string[];
  onlyMcp: string[];
  fieldDiffs: Record<string, number>;
  fieldDiffExamples: string[];
  crawlerOnlyFields: string[];
  ids: { catalogRows: number; correct: number; wrong: number; unmatched: number; examples: string[] };
  course: {
    id: number;
    name: string | null;
    crawlerTotal: number | null;
    mcpFiles: number | null;
    catalogEpisodes: number | null;
    listPhpFiles: number | null;
  } | null;
}

const LABEL: Record<Source, string> = { crawler: '爬蟲（dbaccess.php）', mcp: 'MCP（browse_by_section）' };
/** Rounds per source; alternated so both see the same network conditions. */
const ROUNDS = 3;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`;
const show = (n: number | null | undefined) => (n === null || n === undefined ? '—' : String(n));

/**
 * Admin card: which source the scanner reads the course list from, and a
 * button that measures both on this deployment.
 */
export default function CatalogSourcePanel({ fetcher, onNotice }: { fetcher: AdminFetch; onNotice: (m: string) => void }) {
  const [source, setSource] = useState<Source | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [runs, setRuns] = useState<Record<Source, Measure[]>>({ crawler: [], mcp: [] });
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    void fetcher('/api/admin/catalog-source').then(({ ok, data }) => {
      if (!cancelled && ok && (data.source === 'crawler' || data.source === 'mcp')) setSource(data.source);
    });
    return () => {
      cancelled = true;
    };
  }, [fetcher]);

  const save = async (next: Source) => {
    if (next === source) return;
    setBusy(true);
    const { ok, data } = await fetcher('/api/admin/catalog-source', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: next })
    });
    setBusy(false);
    if (ok) {
      setSource(next);
      onNotice(`✅ 目錄來源已改為${LABEL[next]}，下一次同步開始生效。`);
    } else {
      setError(typeof data.error === 'string' ? data.error : '儲存失敗。');
    }
  };

  const benchmark = async () => {
    setBusy(true);
    setError('');
    setComparison(null);
    const collected: Record<Source, Measure[]> = { crawler: [], mcp: [] };
    try {
      for (let round = 1; round <= ROUNDS; round += 1) {
        for (const s of ['crawler', 'mcp'] as const) {
          setProgress(`量測 ${LABEL[s]}（第 ${round} / ${ROUNDS} 輪）…`);
          const { ok, data } = await fetcher(`/api/admin/catalog-source?measure=${s}`);
          if (!ok) throw new Error(typeof data.error === 'string' ? data.error : `HTTP 錯誤（${s}）`);
          collected[s].push(data as unknown as Measure);
          setRuns({ crawler: [...collected.crawler], mcp: [...collected.mcp] });
        }
      }
      setProgress('比對兩邊資料…');
      const { ok, data } = await fetcher('/api/admin/catalog-source?compare=1&course=5');
      if (!ok) throw new Error(typeof data.error === 'string' ? data.error : '比對失敗');
      setComparison(data as unknown as Comparison);
      setProgress('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setProgress('');
    } finally {
      setBusy(false);
    }
  };

  const summary = (s: Source) => {
    const list = runs[s];
    if (list.length === 0) return null;
    const last = list[list.length - 1];
    return {
      wait: median(list.map((m) => m.waitMs)),
      min: Math.min(...list.map((m) => m.waitMs)),
      max: Math.max(...list.map((m) => m.waitMs)),
      bytes: last.bytes,
      rows: last.rows,
      folders: last.rowsWithFolder,
      sub: last.subrequests,
      errors: last.categories.filter((c) => c.error).length
    };
  };
  const rows = (['crawler', 'mcp'] as const).map((s) => [s, summary(s)] as const);

  return (
    <div className="settings-section usage-stats-section">
      <h4 className="settings-section-title">📡 課程目錄來源</h4>
      <p className="settings-section-desc">
        同步時從哪裡讀取課程清單。兩種方式的集數與音訊網址都一樣來自 list.php；MCP 不提供課程 ID，只能更新已知課程，新課程仍需爬蟲。
      </p>
      <div className="admin-security-row">
        <div className="admin-site-url-actions" role="radiogroup" aria-label="課程目錄來源">
          {(['crawler', 'mcp'] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={source === s}
              className="admin-secondary-btn"
              style={source === s ? { fontWeight: 700, outline: '2px solid currentColor' } : undefined}
              onClick={() => void save(s)}
              disabled={busy || source === null}
            >
              {source === s ? '● ' : '○ '}
              {LABEL[s]}
            </button>
          ))}
        </div>
      </div>
      <div className="admin-security-row">
        <button type="button" className="admin-secondary-btn" onClick={() => void benchmark()} disabled={busy}>
          ⏱️ 實測比較兩種方式
        </button>
        <span className="admin-auth-note">{progress || `各跑 ${ROUNDS} 輪，約 20–40 秒`}</span>
      </div>
      {error && <p className="settings-section-desc" role="alert">⚠️ {error}</p>}

      {runs.crawler.length + runs.mcp.length > 0 && (
        <table className="usage-stats-table">
          <thead>
            <tr>
              <th scope="col">方式</th>
              <th scope="col">等待時間（中位數）</th>
              <th scope="col">下載量</th>
              <th scope="col">課程數</th>
              <th scope="col">subrequest</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([s, m]) => (
              <tr key={s}>
                <th scope="row">{LABEL[s]}</th>
                <td>{m ? `${m.wait} ms（${m.min}–${m.max}）` : '—'}</td>
                <td>{m ? kb(m.bytes) : '—'}</td>
                <td>{m ? `${m.rows}${m.errors ? `（${m.errors} 類失敗）` : ''}` : '—'}</td>
                <td>{m ? m.sub : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {comparison && (
        <div className="settings-section-desc">
          <p>
            <strong>資料完整度：</strong>
            只在爬蟲：{comparison.onlyCrawler.length} 門；只在 MCP：{comparison.onlyMcp.length} 門。
            {Object.keys(comparison.fieldDiffs).length > 0
              ? ` 欄位差異：${Object.entries(comparison.fieldDiffs).map(([k, v]) => `${k} ${v}`).join('、')}。`
              : ' 共同課程的集數、主題、地點、時間、講義路徑全部一致。'}
          </p>
          <p>
            <strong>MCP 缺少的欄位：</strong>
            {comparison.crawlerOnlyFields.join('、') || '無'}
          </p>
          <p>
            <strong>課程 ID 對應（MCP 模式）：</strong>
            正確 {comparison.ids.correct}、錯誤 {comparison.ids.wrong}、無法對應 {comparison.ids.unmatched}
          </p>
          {comparison.ids.examples.length > 0 && (
            <ul>
              {comparison.ids.examples.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          )}
          {comparison.course && (
            <p>
              <strong>
                {comparison.course.name}（ID {comparison.course.id}）：
              </strong>
              爬蟲 total {show(comparison.course.crawlerTotal)}、MCP Files {show(comparison.course.mcpFiles)}、網站目錄集數{' '}
              {show(comparison.course.catalogEpisodes)}、list.php 音訊檔 {show(comparison.course.listPhpFiles)}
            </p>
          )}
          <p>CPU 時間請到 Cloudflare 儀表板 → Workers → ui2 → Observability，篩選 /api/admin/catalog-source，比較 measure=crawler 與 measure=mcp 的 CPU Time。</p>
        </div>
      )}
    </div>
  );
}
