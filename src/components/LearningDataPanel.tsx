'use client';

import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  backupFileName,
  buildBackup,
  isStandaloneApp,
  isStoragePersisted,
  mergeLearningData,
  parseBackup,
  requestPersistentStorage
} from '@/lib/learningBackup';
import { trackEvent } from '@/lib/usageStats';
import { getNotesSnapshot, notesToMarkdown } from '@/lib/studyNotes';
import { downloadText } from './NotesTab';
import { clearOfflineMedia, offlineUsage, type OfflineUsage } from '@/lib/offlineMedia';
import { getRhythmHiddenSnapshot, setRhythmHidden, subscribeListening } from '@/lib/listeningStats';

/**
 * 「學習紀錄」 in the settings dialog: download a backup file, restore one,
 * and see whether the browser may clear the records.
 */
export default function LearningDataPanel({ children }: { children?: React.ReactNode }) {
  const [notice, setNotice] = useState<string>('');
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [standalone, setStandalone] = useState<boolean>(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [usage, setUsage] = useState<OfflineUsage | null>(null);
  const rhythmHidden = useSyncExternalStore(subscribeListening, getRhythmHiddenSnapshot, () => false);

  useEffect(() => {
    let cancelled = false;
    void isStoragePersisted().then((value) => {
      if (!cancelled) setPersisted(value);
    });
    void offlineUsage().then((value) => {
      if (!cancelled) setUsage(value);
    });
    const timer = setTimeout(() => {
      if (!cancelled) setStandalone(isStandaloneApp());
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  const handleExport = () => {
    const backup = buildBackup();
    const count = Object.keys(backup.data).length;
    if (count === 0) {
      setNotice('這台裝置目前還沒有學習紀錄可以備份。');
      return;
    }
    const blob = new Blob([JSON.stringify(backup, null, 1)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = backupFileName();
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice('✅ 已下載學習紀錄檔，請存到雲端硬碟或寄給自己保存。');
    trackEvent('backup_export');
  };

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      setNotice('❌ 檔案太大，不像是學習紀錄檔。');
      return;
    }
    const text = await file.text();
    const parsed = parseBackup(text);
    if (!parsed.ok) {
      setNotice(`❌ ${parsed.error}`);
      return;
    }
    const changed = mergeLearningData(parsed.data);
    setNotice(
      changed > 0
        ? '✅ 已合併匯入的紀錄。兩邊都有的紀錄以較新的為準，不會蓋掉這台裝置較新的進度。'
        : '這個檔案的紀錄都已經在這台裝置上，沒有需要更新的。'
    );
    trackEvent('backup_import');
    void requestPersistentStorage();
  };

  return (
    <div className="settings-section learning-data-section">
      <h4 className="settings-section-title">📿 學習紀錄（進度、已聽完、收藏、筆記）</h4>
      <p className="settings-section-desc">
        紀錄只存在這台裝置的瀏覽器裡。換手機、清除瀏覽資料，或在 Safari 超過 7 天沒開本站，紀錄都可能消失，建議定期備份。
      </p>

      <div className="learning-data-actions">
        <button type="button" className="home-action-btn primary" onClick={handleExport}>
          ⬇️ 下載備份
        </button>
        <button
          type="button"
          className="home-action-btn secondary"
          onClick={() => fileRef.current?.click()}
        >
          ⬆️ 從備份檔還原
        </button>
        <button
          type="button"
          className="home-action-btn secondary"
          onClick={() => {
            const notes = getNotesSnapshot();
            if (notes.length === 0) {
              setNotice('還沒有任何筆記。聽講時按播放列的 🔖 就能記下時間點與心得。');
              return;
            }
            downloadText(notesToMarkdown(notes), '玅境法軒-學習筆記.md');
          }}
        >
          📝 匯出全部筆記
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(e) => {
            void handleImportFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>

      <p className="learning-data-status">
        {standalone
          ? '✓ 已從主畫面開啟，瀏覽器不會自動清除紀錄。'
          : persisted
            ? '✓ 瀏覽器已同意保留本站紀錄。'
            : '💡 在 iPhone / iPad 的 Safari 按「分享 → 加入主畫面」，從主畫面開啟本站，紀錄就不會因 7 天未造訪而被清除。'}
      </p>

      {usage && usage.episodes > 0 && (
        <p className="learning-data-status">
          📥 已存 {usage.episodes} 個音檔／講義供離線使用
          {usage.bytes !== null && `（本站共用約 ${Math.max(1, Math.round(usage.bytes / 1048576))} MB）`}
          <button
            type="button"
            className="listening-rhythm-hide"
            onClick={async () => {
              await clearOfflineMedia();
              setUsage(await offlineUsage());
              setNotice('已清除離線音檔。學習紀錄不受影響。');
            }}
          >
            清除離線音檔
          </button>
        </p>
      )}

      <label className="learning-data-toggle">
        <input
          type="checkbox"
          checked={!rhythmHidden}
          onChange={(e) => setRhythmHidden(!e.target.checked)}
        />
        <span>在首頁「我的學習」顯示每週聽法節奏</span>
      </label>

      {notice && (
        <p className="learning-data-notice" role="status">
          {notice}
        </p>
      )}

      {children}
    </div>
  );
}
