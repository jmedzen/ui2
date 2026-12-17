'use client';

import React, { useEffect, useState, useSyncExternalStore } from 'react';
import {
  deleteRemoteAndDisable,
  disableSync,
  enableSync,
  getSyncCode,
  readSyncState,
  subscribeSyncState,
  syncNow,
  type SyncResult
} from '@/lib/learningSync';
import { generateSyncCode } from '@/lib/syncCode';

const noCode = () => null;

function describe(result: SyncResult): string {
  if (!result.ok) return `❌ ${result.error}`;
  if (result.changedLocal > 0) return '✅ 已同步，並帶入其他裝置的紀錄。';
  return result.pushed ? '✅ 已同步到雲端。' : '✅ 已是最新。';
}

/**
 * 「跨裝置同步」 under 學習紀錄: a sync code instead of an account. The code is
 * shown once it exists so the reader can type it on the other device.
 */
export default function SyncPanel() {
  const code = useSyncExternalStore(subscribeSyncState, getSyncCode, noCode);
  const state = useSyncExternalStore(subscribeSyncState, readSyncState, noCode);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [lastLabel, setLastLabel] = useState('');

  useEffect(() => {
    const timer = setTimeout(
      () =>
        setLastLabel(
          state?.lastSync ? new Date(state.lastSync).toLocaleString('zh-TW', { hour12: false }) : ''
        ),
      0
    );
    return () => clearTimeout(timer);
  }, [state?.lastSync]);

  const run = async (task: () => Promise<SyncResult>) => {
    setBusy(true);
    setNotice('');
    const result = await task();
    setBusy(false);
    setNotice(describe(result));
  };

  if (!code) {
    return (
      <div className="sync-panel">
        <h5 className="sync-title">跨裝置同步（不需帳號）</h5>
        <p className="settings-section-desc">
          在一台裝置建立同步碼，到另一台輸入同一組碼，兩邊的進度、已聽完、收藏與筆記就會自動合併。同步碼就是鑰匙，請勿公開。
        </p>
        <div className="learning-data-actions">
          <button
            type="button"
            className="home-action-btn primary"
            disabled={busy}
            onClick={() => {
              setShowCode(true);
              void run(() => enableSync(generateSyncCode()));
            }}
          >
            ✨ 建立同步碼
          </button>
        </div>
        <form
          className="sync-join"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => enableSync(typed));
          }}
        >
          <label className="sync-join-label" htmlFor="sync-code-input">
            已在其他裝置建立過？輸入同步碼：
          </label>
          <div className="sync-join-row">
            <input
              id="sync-code-input"
              className="sync-code-input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder="XXXX-XXXX-XXXX-XXXX"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
            />
            <button type="submit" className="home-action-btn secondary" disabled={busy || typed.trim().length < 16}>
              連結
            </button>
          </div>
        </form>
        {notice && <p className="learning-data-notice" role="status">{notice}</p>}
      </div>
    );
  }

  return (
    <div className="sync-panel">
      <h5 className="sync-title">跨裝置同步：已開啟</h5>
      <p className="settings-section-desc">
        這台裝置會在開啟網站、離開網頁時，以及每隔幾分鐘自動同步。
        {lastLabel && ` 上次同步：${lastLabel}`}
      </p>
      <div className="sync-code-row">
        <span className="sync-code-label">同步碼：</span>
        <code className="sync-code-value">{showCode ? code : '••••-••••-••••-' + code.slice(-4)}</code>
        <button type="button" className="note-action" onClick={() => setShowCode((v) => !v)}>
          {showCode ? '隱藏' : '顯示'}
        </button>
        <button
          type="button"
          className="note-action"
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(
              () => setNotice('已複製同步碼，請到另一台裝置的「設定 → 學習紀錄」輸入。'),
              () => setNotice('無法複製，請手動抄下同步碼。')
            );
          }}
        >
          複製
        </button>
      </div>
      <div className="learning-data-actions">
        <button type="button" className="home-action-btn secondary" disabled={busy} onClick={() => void run(syncNow)}>
          {busy ? '同步中…' : '立即同步'}
        </button>
        {/* Stopping is undoable (the same code turns it back on), so it
            acts at once; only deleting the cloud copy, which cannot be
            undone, asks first, inline rather than in a browser alert
            (Apple HIG alerts.md). */}
        <button
          type="button"
          className="home-action-btn secondary"
          onClick={() => {
            disableSync();
            setNotice('已停止這台裝置的同步。紀錄仍在這台裝置與雲端，輸入同一組同步碼即可再開啟。');
          }}
        >
          停止在這台同步
        </button>
        {!confirmDelete && (
          <button type="button" className="note-action danger" onClick={() => setConfirmDelete(true)}>
            刪除雲端資料…
          </button>
        )}
      </div>
      {confirmDelete && (
        <div className="sync-confirm" role="alertdialog" aria-label="刪除雲端資料">
          <p>刪除雲端上的同步資料？各裝置上的紀錄不受影響，但之後無法再用這組碼同步。這個動作無法復原。</p>
          <div className="learning-data-actions">
            <button
              type="button"
              className="note-action danger"
              onClick={() => {
                setConfirmDelete(false);
                void deleteRemoteAndDisable().then((ok) =>
                  setNotice(ok ? '已刪除雲端資料並停止同步。' : '刪除失敗，請稍後再試。')
                );
              }}
            >
              刪除雲端資料
            </button>
            <button type="button" className="home-action-btn secondary" onClick={() => setConfirmDelete(false)}>
              取消
            </button>
          </div>
        </div>
      )}
      {notice && <p className="learning-data-notice" role="status">{notice}</p>}
    </div>
  );
}
