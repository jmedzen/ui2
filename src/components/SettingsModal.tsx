'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  DARK_THEMES,
  LIGHT_THEMES,
  THEME_LABELS,
  type ThemePreference
} from '@/lib/themePreference';
import SiteUrlPanel from './SiteUrlPanel';
import LearningDataPanel from './LearningDataPanel';
import UsageStatsPanel from './UsageStatsPanel';
import SyncPanel from './SyncPanel';
import packageInfo from '../../package.json';

/** Bytes as GB with two decimals, for the cache usage card. */
function formatGb(bytes: number): string {
  return `${(Math.max(0, bytes) / 1024 ** 3).toFixed(2)} GB`;
}

/**
 * Banner text once the panel stops following a run. The panel follows for
 * about 150 seconds, but on Workers a scan runs in cron batches and often
 * takes longer; the banner used to stay at 「⏳ 已觸發…」 forever then.
 */
function finishNotice(label: string, finished: boolean): string {
  const time = new Date().toLocaleTimeString('zh-TW', { hour12: false });
  return finished
    ? `✅ ${label}已完成（${time}），結果見「最近維護結果」。`
    : `⏳ ${label}仍在背景執行，可以關閉這個視窗；完成後「最近維護結果」會更新。（${time}）`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  theme: ThemePreference;
  onSelectTheme: (theme: ThemePreference) => void;
  fontSizePx: number;
  onSelectFontSize: (sizePx: number) => void;
  onRefreshCourses?: () => Promise<void>;
  /** Tab shown when the dialog opens. 'logs' after returning from the Access sign-in. */
  initialTab?: 'preferences' | 'logs';
}

export default function SettingsModal({
  isOpen,
  onClose,
  theme,
  onSelectTheme,
  fontSizePx,
  onSelectFontSize,
  onRefreshCourses,
  initialTab = 'preferences'
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<'preferences' | 'logs'>(initialTab);
  // Each time the dialog opens it starts on the requested tab (adjusting state
  // during render rather than in an effect, as elsewhere in this app).
  const [wasOpen, setWasOpen] = useState(isOpen);
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen);
    if (isOpen) setActiveTab(initialTab);
  }
  const [logs, setLogs] = useState<string>('讀取日誌中...');
  // Structured outcome of the most recent run. Completion is detected from this
  // (by matching the run id returned by POST) instead of by searching the log
  // tail for magic strings: those strings did not match what the Python scripts
  // actually emit, and both scripts share one log file, so a previous scan's
  // "Scan finished" line made a later heal run look finished immediately.
  const [lastRun, setLastRunState] = useState<{ id?: string; task?: string; ok?: boolean } | null>(null);
  // Mirror of `lastRun` that is readable synchronously inside the polling loop:
  // setState is asynchronous, so comparing against the state value would lag.
  const lastRunRef = useRef<{ id?: string; task?: string; ok?: boolean } | null>(null);
  const setLastRun = useCallback((value: { id?: string; task?: string; ok?: boolean } | null) => {
    lastRunRef.current = value;
    setLastRunState(value);
  }, []);
  const [lastScan, setLastScan] = useState<string>('未知');
  // Daily automatic scan/repair: schedule text and the most recent daily run.
  const [schedule, setSchedule] = useState<string>('');
  const [dailyRun, setDailyRun] = useState<{ date?: string; status?: string } | null>(null);
  const [totalCourses, setTotalCourses] = useState<number>(0);
  const [cacheStats, setCacheStats] = useState<{ currentBytes: number; maxBytes: number; fileCount: number; maxGb: number } | null>(null);
  const [isFetchingLogs, setIsFetchingLogs] = useState<boolean>(false);
  const [isTriggeringScan, setIsTriggeringScan] = useState<boolean>(false);
  /** True when the server reports a maintenance task holding the lock. */
  const [isTaskRunning, setIsTaskRunning] = useState<boolean>(false);
  const [isTriggeringHeal, setIsTriggeringHeal] = useState<boolean>(false);
  const [copyToast, setCopyToast] = useState<boolean>(false);
  // Transient "you triggered X" notice, rendered as a banner instead of being
  // spliced into `logs`. It used to be prepended to the log text, which the next
  // poll overwrote (the server tail does not contain it) -- and appending the
  // server tail to it instead made the same lines accumulate on every poll.
  const [localNotice, setLocalNotice] = useState<string>('');
  // Admin authentication. Password login is for humans; TASK_API_TOKEN remains
  // available for cron/CI but is never stored in the browser any more.
  const [isAdminAuthenticated, setIsAdminAuthenticated] = useState<boolean>(false);
  const [adminConfigured, setAdminConfigured] = useState<boolean | null>(null);
  const [adminExpiresAt, setAdminExpiresAt] = useState<number | null>(null);
  const [logsRestricted, setLogsRestricted] = useState<boolean>(true);
  const [siteUrl, setSiteUrl] = useState<string>('');
  const [siteUrlSource, setSiteUrlSource] = useState<'environment' | 'settings' | 'default'>('default');
  const [siteUrlLocked, setSiteUrlLocked] = useState<boolean>(false);
  // Workers build: Cloudflare Access signs the admin in, not a password form.
  const [accessIdentity, setAccessIdentity] = useState<string>('');
  const [accessLoginUrl, setAccessLoginUrl] = useState<string>('');
  const [accessLogoutUrl, setAccessLogoutUrl] = useState<string>('');

  // Resizable Width & Log Scroll References
  const [modalWidth, setModalWidth] = useState<number>(820);
  const [isResizing, setIsResizing] = useState<boolean>(false);
  const logBodyRef = useRef<HTMLPreElement>(null);
  const modalCardRef = useRef<HTMLDivElement>(null);

  // Restore saved custom modal width
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const savedWidth = localStorage.getItem('fayun_settings_modal_width');
        if (savedWidth) {
          const parsed = parseInt(savedWidth, 10);
          if (!isNaN(parsed) && parsed >= 500) {
            setModalWidth(parsed);
          }
        }
      } catch {}
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  // The old UI kept the boot-generated task token in localStorage. That flow is
  // gone (and the server no longer generates a token), so remove the stale key
  // instead of leaving a dead secret on the user's machine.
  useEffect(() => {
    try {
      localStorage.removeItem('fayun_task_token');
    } catch {}
  }, []);

  const scrollToBottom = useCallback(() => {
    if (logBodyRef.current) {
      logBodyRef.current.scrollTop = logBodyRef.current.scrollHeight;
    }
  }, []);

  // The log now refreshes every 3s. Auto-scrolling on every update would yank
  // the view back to the bottom while the user is reading earlier lines, so the
  // window only follows the tail when it is already near the bottom.
  const stickToBottomRef = useRef<boolean>(true);
  const handleLogScroll = useCallback(() => {
    const el = logBodyRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 40;
  }, []);

  const safeFetchJson = useCallback(async (url: string, options?: RequestInit) => {
    try {
      const opts: RequestInit = {
        credentials: 'same-origin',
        ...options,
        headers: {
          ...(options?.headers as Record<string, string> | undefined)
        }
      };
      const res = await fetch(url, opts);
      const text = await res.text();
      try {
        return { ok: res.ok, status: res.status, data: JSON.parse(text) };
      } catch {
        return { ok: false, status: res.status, data: { error: text ? text.slice(0, 200) : '伺服器未傳回 JSON 格式' } };
      }
    } catch (err: unknown) {
      return { ok: false, status: 0, data: { error: errorMessage(err) || '網路連線失敗' } };
    }
  }, []);

  /**
   * Same-origin helper for state-changing admin calls.
   *
   * The custom header is part of the CSRF defense: a cross-site form cannot set
   * it, and a cross-site fetch would need a CORS preflight this app never grants.
   */
  const adminFetchJson = useCallback(
    (url: string, options?: RequestInit) => {
      return safeFetchJson(url, {
        ...options,
        headers: {
          'X-Admin-Request': '1',
          ...(options?.headers as Record<string, string> | undefined)
        }
      });
    },
    [safeFetchJson]
  );

  const fetchAdminSession = useCallback(async () => {
    const { ok, data } = await safeFetchJson('/api/admin/session');
    if (!ok) return;
    setIsAdminAuthenticated(Boolean(data.authenticated));
    setAdminConfigured(Boolean(data.configured));
    setAdminExpiresAt(typeof data.expiresAt === 'number' ? data.expiresAt : null);
    if (typeof data.siteUrl === 'string') setSiteUrl(data.siteUrl);
    if (data.siteUrlSource === 'environment' || data.siteUrlSource === 'settings' || data.siteUrlSource === 'default') {
      setSiteUrlSource(data.siteUrlSource);
    }
    setSiteUrlLocked(Boolean(data.siteUrlLocked));
    setAccessIdentity(typeof data.identity === 'string' ? data.identity : '');
    setAccessLoginUrl(typeof data.loginUrl === 'string' ? data.loginUrl : '');
    setAccessLogoutUrl(typeof data.logoutUrl === 'string' ? data.logoutUrl : '');
  }, [safeFetchJson]);

  /**
   * Reads the status payload. Background polls pass `silent`: they used to
   * flip `isFetchingLogs`, which greys out every action button, so the
   * buttons flickered disabled every 3 seconds and a press often landed on
   * the disabled state. Only a manual refresh shows as busy now.
   */
  const fetchLogs = useCallback(async (options?: { silent?: boolean }): Promise<string | null> => {
    const silent = Boolean(options?.silent);
    try {
      if (!silent) setIsFetchingLogs(true);
      const { ok, data } = await safeFetchJson('/api/scan');
      if (ok) {
        const restricted = Boolean(data.logsRestricted);
        setLogsRestricted(restricted);
        if (restricted) {
          setIsAdminAuthenticated(false);
          setLogs('🔒 管理員登入後即可查看掃描與修復日誌。');
        } else {
          setLogs(data.recentLogs || '無系統紀錄');
        }
        setLastScan(data.lastScan || '未知');
        setTotalCourses(data.totalCourses || 0);
        if (typeof data.schedule === 'string') setSchedule(data.schedule);
        setDailyRun(data.dailyMaintenance || null);
        if (data.cacheStats) {
          setCacheStats(data.cacheStats);
        }
        if (data.lastRun) setLastRun(data.lastRun);
        // Carried by the same payload, so the poll below needs only one request.
        setIsTaskRunning(Boolean(data.isRunning));
        return restricted ? '' : (data.recentLogs || '');
      } else {
        setLogs(`⚠️ 無法讀取媒體同步日誌檔 (${data.error || 'HTTP Error'})`);
        return null;
      }
    } catch (e: unknown) {
      setLogs(`⚠️ 讀取日誌失敗: ${errorMessage(e)}`);
      return null;
    } finally {
      if (!silent) setIsFetchingLogs(false);
    }
    // setLastRun is a stable useCallback (ref mirror + setState), and
    // safeFetchJson is a stable useCallback with no deps, so neither can cause
    // this callback to be recreated on every render.
  }, [setLastRun, safeFetchJson]);

  const openAdminTab = useCallback(() => {
    setActiveTab('logs');
    void fetchAdminSession();
    void fetchLogs();
  }, [fetchAdminSession, fetchLogs]);

  useEffect(() => {
    if (!isOpen) return;
    // Defer the first status read out of the effect body; both helpers set
    // state, and synchronous setState in an effect causes a cascading render.
    const timer = setTimeout(() => {
      void fetchAdminSession();
      void fetchLogs();
    }, 0);
    return () => clearTimeout(timer);
  }, [isOpen, fetchAdminSession, fetchLogs]);

  /**
   * Dialog keyboard behaviour: Escape closes, Tab stays inside.
   *
   * The modal is `aria-modal` but nothing enforced it, so Tab walked straight
   * past the dialog into the 684-row sidebar behind the backdrop, and Escape did
   * nothing at all. Focus is returned to whatever opened the dialog on close,
   * otherwise it lands back on <body> and the reader loses their place.
   */
  useEffect(() => {
    if (!isOpen) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    const card = modalCardRef.current;
    card?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab' || !card) return;

      const focusable = card.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length === 0) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      // Wrap at both ends so Tab never leaves the dialog.
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (active === first || active === card)) {
        event.preventDefault();
        last.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      previouslyFocused?.focus?.();
    };
  }, [isOpen, onClose]);

  // Keep the log window and the running indicator fresh while the log tab is
  // open, no matter who started the task.
  //
  // Previously this effect refreshed ONLY `isRunning` and threw the `recentLogs`
  // payload away, and the separate 2s log poll below ran only while this browser
  // was inside a trigger call. So once a run finished -- or when it was started
  // from another browser, by the 24h daemon, or by curl -- the window kept
  // showing whatever it had loaded when the modal opened, forever.
  useEffect(() => {
    // Anonymous visitors have no log window and no stat cards to fill, so
    // polling would only hammer /api/scan for a payload the server has already
    // stripped. The login form is the only thing shown in that state.
    if (!isOpen || activeTab !== 'logs' || !isAdminAuthenticated) return;
    let cancelled = false;

    // One request per tick: fetchLogs writes the log text, the stat cards and
    // the running flag from the same /api/scan payload.
    const refresh = async () => {
      if (cancelled) return;
      await fetchLogs({ silent: true });
    };

    refresh();
    const timer = setInterval(refresh, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // fetchLogs is a stable useCallback, so this effect is not restarted by
    // unrelated re-renders and the interval survives while the tab stays open.
  }, [isOpen, activeTab, isAdminAuthenticated, fetchLogs]);

  // Auto scroll to bottom when logs update or the tab switches, unless the user
  // has scrolled up to read earlier output.
  useEffect(() => {
    if (activeTab !== 'logs') return;
    if (!stickToBottomRef.current) return;
    const timer = setTimeout(scrollToBottom, 60);
    return () => clearTimeout(timer);
  }, [logs, activeTab, scrollToBottom]);

  const handleTriggerScan = async () => {
    try {
      setIsTriggeringScan(true);
      setActiveTab('logs');
      const timestamp = new Date().toLocaleTimeString('zh-TW', { hour12: false });
      setLocalNotice(`⏳ 已觸發：連線 fayun.org 執行媒體同步與掃描中…（${timestamp}）`);

      const { ok, status, data } = await adminFetchJson('/api/scan', { method: 'POST' });
      if (ok) {
        // The trigger message lives in the banner above, so the log buffer is
        // simply the server tail. Appending it here (or prepending to it) either
        // dropped the message on the next poll or duplicated every line.
        if (data.recentLogs) setLogs(data.recentLogs);
        if (data.lastScan) setLastScan(data.lastScan);
        if (data.totalCourses) setTotalCourses(data.totalCourses);

        // Poll until THIS run reports an outcome. 60 iterations x 2.5s = ~150s of
        // progress streaming; the scan itself keeps running in the background
        // regardless, so leaving the loop is purely a UI concern.
        const finished = await pollUntilRunFinishes(data.runId, 60);
        if (!isMountedRef.current) return;
        setLocalNotice(finishNotice('媒體同步', finished));

        if (onRefreshCourses && isMountedRef.current) {
          await onRefreshCourses();
        }
      } else {
        if (status === 401) {
          setIsAdminAuthenticated(false);
          setLogsRestricted(true);
          setLocalNotice('🔒 需要管理員登入才能執行同步。');
          return;
        }
        if (data.code === 'ADMIN_ACCESS_NOT_CONFIGURED') {
          setAdminConfigured(false);
        }
        // Surface an actionable cause. The server distinguishes genuine
        // contention (409) from an unusable data directory (503); the latter
        // used to be reported as "already running", which sent users looking
        // for a task that did not exist.
        const hint =
          data.status === 'unavailable'
            ? '（伺服器暫時無法寫入維護紀錄，請稍後再試）'
            : data.status === 'busy'
              ? '（請稍候，或檢查是否有殘留的掃描程序）'
              : status === 403
                ? '（來源或 CSRF 驗證失敗，請重新整理頁面）'
                : '';
        setLocalNotice(`❌ 媒體同步失敗：${data.error || '未知錯誤'}${hint}`);
      }
    } catch (e: unknown) {
      const errorMsg = `[${new Date().toLocaleTimeString('zh-TW', { hour12: false })}] ❌ [系統錯誤] 執行同步出錯: ${errorMessage(e)}`;
      setLogs((prev) => `${prev}\n${errorMsg}`);
    } finally {
      if (isMountedRef.current) setIsTriggeringScan(false);
    }
  };

  const handleTriggerAutoHeal = async () => {
    try {
      setIsTriggeringHeal(true);
      setActiveTab('logs');
      const timestamp = new Date().toLocaleTimeString('zh-TW', { hour12: false });
      const countLabel = totalCourses || 684;
      setLocalNotice(`⏳ 已觸發：全站 ${countLabel} 門課程巡檢與自我修復中…（${timestamp}）`);

      const { ok, status, data } = await adminFetchJson('/api/health-check', { method: 'POST' });
      if (ok) {
        // See handleTriggerScan: the trigger message is shown in the banner.
        if (data.recentLogs) setLogs(data.recentLogs);

        // See handleTriggerScan: completion is read from the structured run
        // record, never from the shared log tail.
        const finished = await pollUntilRunFinishes(data.runId, 60);
        if (!isMountedRef.current) return;
        setLocalNotice(finishNotice('巡檢修復', finished));

        if (onRefreshCourses && isMountedRef.current) {
          await onRefreshCourses();
        }
      } else {
        if (status === 401) {
          setIsAdminAuthenticated(false);
          setLogsRestricted(true);
          setLocalNotice('🔒 需要管理員登入才能執行巡檢修復。');
          return;
        }
        if (data.code === 'ADMIN_ACCESS_NOT_CONFIGURED') {
          setAdminConfigured(false);
        }
        const hint =
          data.status === 'unavailable'
            ? '（伺服器暫時無法寫入維護紀錄，請稍後再試）'
            : data.status === 'busy'
              ? '（請稍候，或檢查是否有殘留的掃描程序）'
              : status === 403
                ? '（來源或 CSRF 驗證失敗，請重新整理頁面）'
                : '';
        const errorMsg = `[${timestamp}] ❌ [系統錯誤] 巡檢修復失敗: ${data.error || '未知錯誤'}${hint}`;
        setLocalNotice(errorMsg);
      }
    } catch (e: unknown) {
      const errorMsg = `[${new Date().toLocaleTimeString('zh-TW', { hour12: false })}] ❌ [系統錯誤] 執行巡檢修復出錯: ${errorMessage(e)}`;
      setLogs((prev) => `${prev}\n${errorMsg}`);
    } finally {
      if (isMountedRef.current) setIsTriggeringHeal(false);
    }
  };

  const handleCopyLogs = () => {
    if (navigator.clipboard && logs) {
      navigator.clipboard.writeText(logs);
      setCopyToast(true);
      setTimeout(() => setCopyToast(false), 2000);
    }
  };

  const justResizedRef = useRef<boolean>(false);

  // Tracks whether the modal is still mounted; the long-running scan/heal
  // polling loops below must not keep fetching and calling setState after the
  // user closes the dialog.
  //
  // This component is NEVER unmounted on close: page.tsx always renders it and
  // it early-returns `null` on `!isOpen`, so a `[]` effect left this flag true
  // forever and every guard below was a no-op. Closing mid-scan therefore kept
  // hitting /api/scan every 2.5s for up to 150s and refetching the whole 684-row
  // catalog. Folding `isOpen` into the same flag makes "closed" behave like
  // "unmounted", which is what the loops were always meant to stop on.
  const isMountedRef = useRef<boolean>(true);
  useEffect(() => {
    isMountedRef.current = isOpen;
    return () => {
      isMountedRef.current = false;
    };
  }, [isOpen]);

  /** Sleeps in short slices so an unmount can interrupt a long poll loop. */
  const interruptibleSleep = useCallback(async (ms: number) => {
    const step = 250;
    let elapsed = 0;
    while (elapsed < ms) {
      if (!isMountedRef.current) return false;
      await new Promise((r) => setTimeout(r, Math.min(step, ms - elapsed)));
      elapsed += step;
    }
    return isMountedRef.current;
  }, []);

  /**
   * Streams progress until the run identified by `runId` reports an outcome.
   *
   * Returns true when the run finished, false if it is still going when the
   * budget is exhausted.
   */
  const pollUntilRunFinishes = useCallback(
    async (runId: string | undefined, iterations: number): Promise<boolean> => {
      for (let i = 0; i < iterations; i++) {
        if (!(await interruptibleSleep(2500))) return false;
        const latestLogs = await fetchLogs({ silent: true });
        if (!isMountedRef.current) return false;
        if (
          runId &&
          lastRunRef.current &&
          lastRunRef.current.id === runId
        ) {
          return true;
        }
        // Fall back to completion by log line only when the server did not
        // provide an id (older server during a rolling deploy).
        if (!runId && latestLogs && /Finished|Complete/.test(latestLogs)) {
          return true;
        }
      }
      return false;
    },
    [fetchLogs, interruptibleSleep]
  );


  // Mouse Drag Resizing for Window Width
  const handleMouseDownResize = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsResizing(true);
    justResizedRef.current = true;
    const startX = e.clientX;
    const startWidth = modalWidth;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const deltaX = moveEvent.clientX - startX;
      const newWidth = Math.max(500, Math.min(window.innerWidth * 0.95, startWidth + deltaX));
      setModalWidth(newWidth);
      try {
        localStorage.setItem('fayun_settings_modal_width', String(Math.round(newWidth)));
      } catch {}
    };

    const handleMouseUp = () => {
      setIsResizing(false);
      setTimeout(() => {
        justResizedRef.current = false;
      }, 300);

      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  const handleBackdropClick = (e: React.MouseEvent) => {
    if (isResizing || justResizedRef.current) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.target === e.currentTarget) {
      onClose();
    }
  };

  if (!isOpen) return null;

  return (
    <div className="modal-backdrop" onClick={handleBackdropClick}>
      <div
        ref={modalCardRef}
        className={`settings-modal-card shadow-card ${isResizing ? 'resizing' : ''}`}
        style={{ width: `${modalWidth}px` }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="設定"
        tabIndex={-1}
      >
        {/* Mouse Drag Resize Handles */}
        <div
          className="modal-resize-handle-right"
          onMouseDown={handleMouseDownResize}
          title="↔️ 按住拖曳以改變彈窗寬度"
        />
        <div
          className="modal-resize-handle-corner"
          onMouseDown={handleMouseDownResize}
          title="↘️ 按住拖曳以改變彈窗寬度"
        />

        <div className="settings-modal-header">
          <div className="settings-modal-tabs">
            <button
              className={`settings-tab-btn ${activeTab === 'preferences' ? 'active' : ''}`}
              onClick={() => setActiveTab('preferences')}
            >
              🎨 系統偏好設定
            </button>
            {/* The sync log is a maintenance tool: readers do not see the tab.
                They reach the sign-in card through the small link at the
                bottom of the preferences tab instead. */}
            {(isAdminAuthenticated || activeTab === 'logs') && (
              <button
                className={`settings-tab-btn ${activeTab === 'logs' ? 'active' : ''}`}
                onClick={openAdminTab}
              >
                📜 媒體同步與掃描紀錄
              </button>
            )}
          </div>

          <div className="modal-header-actions">
            {/* The pixel width means nothing to readers; admins resizing the
                log window still see it. */}
            {isAdminAuthenticated && (
              <span className="window-width-badge" title="目前彈窗寬度 (可按住右邊緣拖曳)">
                {Math.round(modalWidth)}px ↔️
              </span>
            )}
            <button className="settings-modal-close" onClick={onClose} title="關閉">
              ✕
            </button>
          </div>
        </div>

        <div className="settings-modal-body">
          {activeTab === 'preferences' ? (
            <>
              {/* Theme Section */}
              <div className="settings-section">
                <h4 className="settings-section-title">🎨 視覺主題</h4>
                <p className="settings-section-desc">三款淺色、三款深色，皆依長時間閱讀與聆聽調校，文字對比符合 WCAG AA</p>

                {/* Each card carries `data-theme-preview`, so it is painted in
                    its own palette: the reader sees the theme before choosing it. */}
                <button
                  type="button"
                  className={`theme-system-btn ${theme === 'system' ? 'active' : ''}`}
                  onClick={() => onSelectTheme('system')}
                  title="跟隨作業系統的淺色／深色外觀，並隨系統切換即時更新"
                  aria-pressed={theme === 'system'}
                >
                  <span className="theme-system-split" aria-hidden="true">
                    <span data-theme-preview="light" />
                    <span data-theme-preview="dark" />
                  </span>
                  <span className="theme-system-text">
                    <span className="theme-name">{THEME_LABELS.system.name}</span>
                    <span className="theme-desc">{THEME_LABELS.system.desc}</span>
                  </span>
                </button>

                {([
                  ['淺色', LIGHT_THEMES],
                  ['深色', DARK_THEMES]
                ] as const).map(([groupLabel, group]) => (
                  <div key={groupLabel} className="theme-group" role="group" aria-label={`${groupLabel}主題`}>
                    <div className="theme-group-label">{groupLabel}</div>
                    <div className="theme-options-grid">
                      {group.map((preference) => {
                        const meta = THEME_LABELS[preference];
                        const active = theme === preference;
                        return (
                          <button
                            key={preference}
                            type="button"
                            data-theme-preview={preference}
                            className={`theme-option-btn ${active ? 'active' : ''}`}
                            onClick={() => onSelectTheme(preference)}
                            title={`套用「${meta.name}」主題：${meta.desc}`}
                            aria-pressed={active}
                          >
                            <span className="theme-preview" aria-hidden="true">
                              <span className="theme-preview-side" />
                              <span className="theme-preview-main">
                                <span className="theme-preview-line strong" />
                                <span className="theme-preview-line" />
                                <span className="theme-preview-pill" />
                              </span>
                              <span className="theme-preview-swatches">
                                <i style={{ background: 'var(--gold-accent)' }} />
                                <i style={{ background: 'var(--jade-accent)' }} />
                                <i style={{ background: 'var(--purple-accent)' }} />
                              </span>
                            </span>
                            <span className="theme-option-text">
                              <span className="theme-name">{meta.name}</span>
                              <span className="theme-latin">{meta.latin}</span>
                            </span>
                            <span className="theme-desc">{meta.desc}</span>
                            {active && <span className="theme-check" aria-hidden="true">✓</span>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}

                {theme === 'system' && (
                  <p className="theme-system-hint">
                    🖥️ 目前跟隨系統外觀設定；切換作業系統的深色模式時，本站會即時跟著變換。
                  </p>
                )}
              </div>

              {/* Font Size Section */}
              <div className="settings-section">
                <h4 className="settings-section-title">🔤 微調全站字體大小 (Font Size px)</h4>
                <p className="settings-section-desc">使用 ➖ 與 ➕ 按鈕精確調整全站字型像素大小 (12px ~ 28px)</p>

                <div className="font-size-stepper-control">
                  <button
                    className="stepper-btn"
                    onClick={() => onSelectFontSize(Math.max(12, fontSizePx - 1))}
                    disabled={fontSizePx <= 12}
                    title="縮小字型 (最小 12px)"
                  >
                    ➖
                  </button>

                  <div className="stepper-value-display">
                    <span className="stepper-num">{fontSizePx}</span>
                    <span className="stepper-unit">px</span>
                  </div>

                  <button
                    className="stepper-btn"
                    onClick={() => onSelectFontSize(Math.min(28, fontSizePx + 1))}
                    disabled={fontSizePx >= 28}
                    title="放大字型 (最大 28px)"
                  >
                    ➕
                  </button>

                  <button
                    className="stepper-reset-btn"
                    onClick={() => onSelectFontSize(16)}
                    title="重設為預設大小 (16px)"
                  >
                    🔄 重設 (16px)
                  </button>
                </div>

                {/* Live Text Preview Box */}
                <div className="font-size-preview-box">
                  <span className="preview-tag">即時預覽 ({fontSizePx}px)：</span>
                  <p className="preview-text" style={{ fontSize: `${fontSizePx}px` }}>
                    「極樂世界，無有眾苦，但受諸樂，故名極樂。彼佛光明無量，照十方國，無所障礙。」
                  </p>
                </div>
              </div>

              {/* Copyright & Dharma Source Section */}
              <LearningDataPanel>
                <SyncPanel />
              </LearningDataPanel>

              <div className="settings-section copyright-section">
                <h4 className="settings-section-title">📜 著作權與典藏法源申告 (Copyright)</h4>
                <p className="settings-section-desc">
                  本系統為佛教學人便利研讀玅境長老宣說經論講記所開發之非營利輔助學修工具
                </p>
                <div className="settings-copyright-box">
                  <div className="copyright-line">
                    <span className="c-tag">系統版本</span>
                    <span className="c-content">
                      <strong>v{packageInfo.version}</strong> (Zen Modern Edition 禪風現代版)
                    </span>
                  </div>
                  <div className="copyright-line">
                    <span className="c-tag">主機快取容量</span>
                    <span className="c-content">
                      <strong>20 GB</strong> 高速磁碟快取（已啟用 LRU 自動輪替與背景預載，支援 0ms 本地極速串流）
                    </span>
                  </div>
                  <div className="copyright-line">
                    <span className="c-tag">著作權歸屬</span>
                    <span className="c-content">
                      全站所有經論講記錄音、影音、文字講義及 PDF 筆記，其智慧財產權與著作權<strong>全權屬於 法雲資訊網 (<a href="https://www.fayun.org" target="_blank" rel="noopener noreferrer" className="copyright-link">fayun.org</a>) 及相關著作權人</strong>。
                    </span>
                  </div>
                  <div className="copyright-line">
                    <span className="c-tag">非營利宗旨</span>
                    <span className="c-content">
                      本平台完全免費、無償流通，供一切大眾研習正法。<strong>嚴禁任何未經原機構書面許可之商業轉售、營利授課或付費營銷用途</strong>。
                    </span>
                  </div>
                  <div className="copyright-line">
                    <span className="c-tag">官方原創網址</span>
                    <span className="c-content">
                      法雲資訊網原典藏出處：<a href="https://www.fayun.org" target="_blank" rel="noopener noreferrer" className="copyright-link">https://www.fayun.org</a>
                    </span>
                  </div>
                </div>
              </div>

              {!isAdminAuthenticated && (
                <p className="admin-entry-line">
                  <button type="button" className="admin-entry-link" onClick={openAdminTab}>
                    🔑 管理員登入
                  </button>
                </p>
              )}
            </>
          ) : (
            /* Log Tab Content */
            <div className="settings-section logs-section">
              {/* Stat Summary Header Cards — operational detail, admin only. */}
              {isAdminAuthenticated && (
                <div className="log-stats-bar">
                  <div className="stat-card">
                    <span className="stat-label">🕒 最近同步時間</span>
                    <span className="stat-value">{lastScan}</span>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">📚 收錄課程總數</span>
                    <span className="stat-value">{totalCourses ? `${totalCourses} 門` : '---'}</span>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">🧾 最近維護結果</span>
                    <span className="stat-value">
                      {isTaskRunning
                        ? '執行中…'
                        : lastRun
                          ? `${lastRun.ok ? '✅ 成功' : '❌ 失敗'}（${lastRun.task || '-'}）`
                          : '---'}
                    </span>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">💾 媒體快取容量</span>
                    <span className="stat-value">
                      {cacheStats
                        ? `已用 ${formatGb(cacheStats.currentBytes)} / ${cacheStats.maxGb} GB（${cacheStats.fileCount} 個檔）`
                        : '---'}
                    </span>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">⏰ 每日自動維護</span>
                    <span className="stat-value active" title={schedule || undefined}>
                      {dailyRun?.date
                        ? `${dailyRun.date} ${
                            dailyRun.status === 'running' ? '執行中…' : dailyRun.status === 'ok' ? '✅ 成功' : '❌ 失敗'
                          }`
                        : schedule
                          ? '已排程，尚未執行'
                          : '連線運作中'}
                    </span>
                  </div>
                </div>
              )}

              {/* Admin authentication: Cloudflare Access only. Automation
                  uses an Access service token, never stored here. */}
              <div className="admin-auth-card">
                {adminConfigured === false ? (
                  <div className="admin-auth-message" role="status">
                    <strong>🔒 尚未設定 Cloudflare Access</strong>
                    <span>
                      請在 <code>wrangler.jsonc</code> 設定 <code>ACCESS_TEAM_DOMAIN</code> 與 <code>ACCESS_AUD</code> 後重新部署。
                    </span>
                  </div>
                ) : isAdminAuthenticated ? (
                  <>
                    <div className="admin-session-row">
                      <span className="admin-session-label">✅ 管理員已登入{accessIdentity ? `（${accessIdentity}）` : ''}</span>
                      {adminExpiresAt && (
                        <span className="admin-session-expiry">
                          有效至 {new Date(adminExpiresAt).toLocaleString('zh-TW', { hour12: false })}
                        </span>
                      )}
                      <a className="admin-logout-btn" href={accessLogoutUrl || '/cdn-cgi/access/logout'}>
                        登出
                      </a>
                    </div>
                    <SiteUrlPanel
                      siteUrl={siteUrl}
                      source={siteUrlSource}
                      locked={siteUrlLocked}
                      fetcher={adminFetchJson}
                      onSaved={(nextUrl, nextSource) => {
                        setSiteUrl(nextUrl);
                        setSiteUrlSource(nextSource);
                        setSiteUrlLocked(nextSource === 'environment');
                      }}
                      onNotice={setLocalNotice}
                    />
                    <UsageStatsPanel fetcher={adminFetchJson} />
                  </>
                ) : (
                  <div className="admin-login-form">
                    <span className="admin-login-label">🔑 管理員登入</span>
                    <a className="admin-login-btn" href={accessLoginUrl || '/admin/access'}>
                      使用 Cloudflare Access 登入
                    </a>
                    <span className="admin-auth-note">
                      登入由 Cloudflare 處理，完成後會回到這個設定面板。
                    </span>
                  </div>
                )}
              </div>

              {/* Admin-only action toolbar.
                  Rendered only for an authenticated admin: a greyed-out button
                  still advertises the feature and its tooltip, and invites
                  clicking. Anonymous visitors get the login card instead. */}
              {isAdminAuthenticated && (
                <div className="log-action-toolbar">
                  <div className="tooltip-action-wrapper" data-tooltip="連線 fayun.org 掃描新上架之佛法經論、禪修開示與音訊影音媒體資源">
                    <button
                      className="log-sync-btn"
                      onClick={handleTriggerScan}
                      disabled={isTriggeringScan || isTriggeringHeal || isFetchingLogs || isTaskRunning}
                      title="連線 fayun.org 掃描新上架之佛法經論、禪修開示與音訊影音媒體資源"
                    >
                      {isTriggeringScan ? '⏳ 正在掃描同步中...' : '🔄 同步新媒體'}
                    </button>
                  </div>

                  <div className="tooltip-action-wrapper" data-tooltip="自動檢測全站所有課程之音訊、影音與 PDF 講義鏈結，發現無效網址自動校正修復">
                    <button
                      className="log-heal-btn"
                      onClick={handleTriggerAutoHeal}
                      disabled={isTriggeringHeal || isTriggeringScan || isFetchingLogs || isTaskRunning}
                      title="自動檢測全站所有課程之音訊、影音與 PDF 講義鏈結，發現無效網址自動校正修復"
                    >
                      {isTriggeringHeal ? '🚑 正在巡檢修復中...' : '🚑 自我巡檢自動修復'}
                    </button>
                  </div>

                  <div className="tooltip-action-wrapper" data-tooltip="將當前呈現的媒體掃描與修復日誌複製到系統剪貼簿">
                    <button
                      className="log-copy-btn"
                      onClick={handleCopyLogs}
                      disabled={logsRestricted || !logs}
                      title="將當前呈現的媒體掃描與修復日誌複製到系統剪貼簿"
                    >
                      {copyToast ? '✅ 已複製紀錄！' : '📋 複製日誌紀錄'}
                    </button>
                  </div>

                  <div className="tooltip-action-wrapper" data-tooltip="重新讀取最新的維護紀錄">
                    <button
                      className="log-refresh-btn"
                      onClick={() => void fetchLogs()}
                      disabled={isFetchingLogs || isTriggeringScan || isTriggeringHeal || isTaskRunning}
                      title="重新讀取最新的維護紀錄"
                    >
                      🔄 重新整理日誌
                    </button>
                  </div>
                </div>
              )}

              {/* Transient trigger/error notice: kept out of the log text so a
                  poll cannot erase it and repeated polls cannot duplicate it. */}
              {localNotice && (
                <div className="log-notice-bar" role="status">
                  <span>{localNotice}</span>
                  <button
                    type="button"
                    className="log-notice-dismiss"
                    onClick={() => setLocalNotice('')}
                    aria-label="關閉通知"
                  >
                    ✕
                  </button>
                </div>
              )}

              {/* Log Display Window — only for an authenticated admin. The
                  server already withholds recentLogs from anonymous callers, so
                  rendering an empty pane would just show a placeholder frame. */}
              {isAdminAuthenticated && !logsRestricted && (
                <div className="log-window-wrapper">
                  <div className="log-window-header">
                    <span className="log-file-tag">📄 維護紀錄</span>
                    <span className="log-hint">
                      紀錄 fayun.org 媒體掃描、新上架與路徑自我修復歷史資訊（每 3 秒自動更新，自動跳至最新）
                    </span>
                  </div>
                  <pre className="log-window-body" ref={logBodyRef} onScroll={handleLogScroll}>
                    {logs}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="settings-modal-footer">
          <div className="settings-version-tag">
            <span className="settings-version-label">妙境法軒典藏系統</span>
            <span className="settings-version-badge">v{packageInfo.version}</span>
          </div>
          <button className="settings-save-btn" onClick={onClose}>
            完成設定
          </button>
        </div>
      </div>
    </div>
  );
}
