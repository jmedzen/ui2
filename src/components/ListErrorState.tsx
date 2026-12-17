'use client';

import React from 'react';
import Icon from './Icon';
import { retryCountdownText } from '@/lib/autoRetry';
import type { AutoRetryState } from '@/lib/useAutoRetry';

/**
 * Shown in place of a list whose discovery request failed.
 *
 * Deliberately distinct from the "no files" empty state: one means "reload may
 * fix this", the other means "there is nothing here". `role="alert"` so the
 * message is announced when it replaces a spinner.
 */
export default function ListErrorState({
  message,
  onRetry,
  autoRetry
}: {
  message: string;
  onRetry: () => void;
  /** When given, the automatic retry loop's status and controls are shown. */
  autoRetry?: AutoRetryState;
}) {
  const phase = autoRetry?.phase;
  const status =
    phase === 'waiting'
      ? retryCountdownText(autoRetry!.secondsLeft, autoRetry!.nextAttempt)
      : phase === 'paused'
        ? '自動重試已暫停，回到此頁時會立即重試。'
        : phase === 'stopped'
          ? '已自動重試約 30 分鐘仍未成功，已停止自動重試。'
          : phase === 'cancelled'
            ? '已取消自動重試。'
            : null;
  return (
    <div className="list-error-state" role="alert">
      <span className="list-error-icon" aria-hidden="true"><Icon name="alert" /></span>
      <p className="list-error-message">{message}</p>
      <p className="list-error-hint">請確認網路連線後重試；若持續失敗，可能是伺服器暫時無法存取典藏目錄。</p>
      {status && (
        // Not a live region: a per-second countdown must not be read out.
        <p className="list-error-auto">{status}</p>
      )}
      <div className="list-error-actions">
        <button type="button" className="list-error-retry" onClick={autoRetry ? autoRetry.retryNow : onRetry}>
          {phase === 'waiting' || phase === 'paused' ? '立即重試' : '重新載入'}
        </button>
        {(phase === 'waiting' || phase === 'paused') && (
          <button type="button" className="list-error-cancel" onClick={autoRetry!.cancel}>
            取消自動重試
          </button>
        )}
      </div>
    </div>
  );
}
