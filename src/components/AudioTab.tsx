'use client';

import React from 'react';
import Icon from './Icon';
import { cleanEpisodeName, commonEpisodePrefix, episodePrefixLabel, episodeRowName } from '../lib/episodeName';

import type { AudioTrackInfo } from '@/lib/courseMedia';
import { isEpisodeFinished, type EpisodeProgress } from '@/lib/playbackStore';
import { isSavedOffline } from '@/lib/offlineMedia';
import ListErrorState from './ListErrorState';
import type { AutoRetryState } from '@/lib/useAutoRetry';

interface AudioTabProps {
  /** The course title; episode names drop it where they repeat it. */
  courseTitle?: string;
  tracks: AudioTrackInfo[];
  /** Tracks remaining after the volume filter and the search box. */
  filteredTracks: AudioTrackInfo[];
  /** The subset of `filteredTracks` currently in the DOM (batched). */
  visibleTracks: AudioTrackInfo[];
  availableVolumes: string[];
  selectedVolume: string;
  onSelectVolume: (volume: string) => void;
  episodeSearch: string;
  onSearchChange: (value: string) => void;
  isLoading: boolean;
  error: string | null;
  onRetry: () => void;
  /** Automatic retry loop for this list, shown on the error state. */
  autoRetry?: AutoRetryState;
  /** Filename of the episode currently loaded in the player, if any. */
  currentFilename: string | null;
  isPlaying: boolean;
  /** Partly heard episodes, keyed by the filename the player stores. */
  progress?: Readonly<Record<string, EpisodeProgress>>;
  /** Episodes heard to the end (filename -> when), keyed like `progress`. */
  completed?: Readonly<Record<string, number>>;
  /** Times each episode was heard to the end, keyed like `completed`. */
  playCounts?: Readonly<Record<string, number>>;
  /** Proxy URLs saved on this device for offline listening. */
  offlineSet?: ReadonlySet<string>;
  onPlay: (track: AudioTrackInfo) => void;
  /**
   * The episode the 「跳到」 button scrolls to: the one in the player when it
   * belongs to this course, else the last partly heard one. Null hides it.
   */
  jumpTarget?: { index: number; label: string } | null;
  onJump?: () => void;
  /** Clears the search box and the volume filter. */
  onClearFilters?: () => void;
  hasMore: boolean;
  onLoadMore: () => void;
  loadMoreRef: React.RefObject<HTMLLIElement | null>;
}

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** Lists this long or shorter get no search box: the whole list fits on a screen or two. */
export const EPISODE_SEARCH_MIN = 13;

/**
 * The 音訊錄音 tab: search, volume filter, and the batched episode list.
 *
 * Extracted from `CourseDetail`, which had grown to 1,500 lines covering every
 * tab plus all three discovery fetches.
 */
export default function AudioTab({
  tracks,
  filteredTracks,
  visibleTracks,
  availableVolumes,
  selectedVolume,
  onSelectVolume,
  episodeSearch,
  onSearchChange,
  isLoading,
  error,
  onRetry,
  autoRetry,
  currentFilename,
  isPlaying,
  progress,
  completed,
  playCounts,
  offlineSet,
  onPlay,
  jumpTarget,
  onJump,
  onClearFilters,
  hasMore,
  onLoadMore,
  loadMoreRef,
  courseTitle
}: AudioTabProps) {
  const jumpRowVisible = useRowOnScreen(jumpTarget ? `episode-${jumpTarget.index}` : null, visibleTracks.length);
  // v3.1.0: names cleaned once, and the beginning they all share said once
  // above the list instead of on every row.
  const cleanNames = React.useMemo(
    () => new Map(tracks.map((t) => [t.index, cleanEpisodeName(t.filename, courseTitle)])),
    [tracks, courseTitle]
  );
  const sharedPrefix = React.useMemo(() => commonEpisodePrefix([...cleanNames.values()]), [cleanNames]);
  const showSearch = tracks.length >= EPISODE_SEARCH_MIN || episodeSearch !== '';
  const isFiltered = episodeSearch.trim() !== '' || selectedVolume !== 'all';
  const showToolbar = showSearch || availableVolumes.length > 1 || Boolean(jumpTarget && onJump);
  return (
    <div className="audio-tab-content">
      {showToolbar && (
      <div className="track-list-toolbar">
        {showSearch && (
        <div className="toolbar-search-wrapper">
          <input
            type="text"
            placeholder="搜尋單集檔名、卷次或集數..."
            value={episodeSearch}
            onChange={(e) => onSearchChange(e.target.value)}
            className="episode-search-input"
            enterKeyHint="search"
            autoComplete="off"
            aria-label="搜尋單集"
          />
          {episodeSearch && (
            <button
              className="search-clear-btn"
              onClick={() => onSearchChange('')}
              title="清除搜尋"
              aria-label="清除搜尋"
            >
              <Icon name="close" size={1} />
            </button>
          )}
        </div>
        )}

        {availableVolumes.length > 1 && (
          <div className="toolbar-volume-selector">
            <span className="volume-select-label">卷次導覽：</span>
            <select
              value={selectedVolume}
              onChange={(e) => onSelectVolume(e.target.value)}
              className="volume-dropdown"
              aria-label="依卷次篩選"
            >
              <option value="all">全部卷次（共 {tracks.length} 講）</option>
              {availableVolumes.map((vol) => {
                const count = tracks.filter((t) => t.volume === vol).length;
                return (
                  <option key={vol} value={vol}>
                    {vol}（{count} 講）
                  </option>
                );
              })}
            </select>
          </div>
        )}

        {isFiltered && (
          <span className="track-count-info">
            顯示 {filteredTracks.length} / {tracks.length} 集
          </span>
        )}

        {/* 969 episodes load 100 at a time, so the one playing (or the one to
            continue) is often far below the first batch. */}
        {jumpTarget && onJump && (
          <button
            type="button"
            className={`episode-jump-btn ${jumpRowVisible ? 'target-visible' : ''}`}
            onClick={onJump}
            aria-hidden={jumpRowVisible || undefined}
            tabIndex={jumpRowVisible ? -1 : undefined}
          >
            <Icon name="chevron-down" size={1} /> {jumpTarget.label}（第 {jumpTarget.index + 1} 集）
          </button>
        )}
      </div>
      )}

      {sharedPrefix && !isLoading && !error && (
        <p className="episodes-common-prefix" title={sharedPrefix}>
          {episodePrefixLabel(sharedPrefix)}
        </p>
      )}

      {isLoading ? (
        <div className="loading-state">
          <span className="loading-spinner logo-seal" aria-hidden="true">玅</span>
          <p>正在載入音訊清單...</p>
        </div>
      ) : error ? (
        <ListErrorState message={error} onRetry={onRetry} autoRetry={autoRetry} />
      ) : tracks.length === 0 ? (
        <div className="no-audio-state">
          <p>尚無線上記錄之音訊檔案，或正在數據庫同步中</p>
        </div>
      ) : (
        <ul className="episodes-list">
          {filteredTracks.length === 0 && (
            <li className="episodes-empty-filter" role="status">
              找不到符合{episodeSearch.trim() ? `「${episodeSearch.trim()}」` : '這個卷次'}的單集。
              {onClearFilters && (
                <button type="button" className="load-more-btn" onClick={onClearFilters}>
                  清除搜尋與篩選
                </button>
              )}
            </li>
          )}
          {visibleTracks.map((track) => {
            const key = track.displayName || track.filename;
            const isCurrentlyPlayingTrack = currentFilename === key;
            // Where the reader stopped in this episode, so the next one to
            // listen to can be found in a 969-episode list.
            const finished = isEpisodeFinished(completed?.[key], progress?.[key]);
            const heard = finished ? undefined : progress?.[key];
            const heardPercent =
              heard && heard.d > 0 ? Math.min(100, Math.max(0, (heard.t / heard.d) * 100)) : null;

            return (
              <li
                key={track.index}
                id={`episode-${track.index}`}
                className={`episode-item ${isCurrentlyPlayingTrack ? 'playing' : ''} ${finished ? 'finished' : ''}`}
                onClick={() => onPlay(track)}
              >
                <span className="episode-index">{track.index + 1}</span>
                <div className="episode-info">
                  {track.volume && (
                    <span className="track-volume-pill">{track.volume}</span>
                  )}
                  <span className="episode-name" title={track.filename}>
                    {episodeRowName(cleanNames.get(track.index) ?? cleanEpisodeName(track.filename, courseTitle), sharedPrefix, track.index)}
                  </span>
                  {offlineSet && offlineSet.size > 0 && isSavedOffline(track.proxyUrl, offlineSet) && (
                    <span className="episode-offline" title="已存在這台裝置，沒有網路也能聽">
                      可離線
                    </span>
                  )}
                  {finished && !isCurrentlyPlayingTrack && (
                    <span className="episode-finished" title="這一集已聽完">
                      {(playCounts?.[key] ?? 0) >= 2 ? `✓ 已聽 ${playCounts?.[key]} 遍` : '✓ 已聽完'}
                    </span>
                  )}
                  {!finished && !isCurrentlyPlayingTrack && (playCounts?.[key] ?? 0) > 0 && (
                    <span className="episode-finished" title="重聽中，之前已聽完">
                      ✓ 已聽 {playCounts?.[key]} 遍
                    </span>
                  )}
                  {heard && !isCurrentlyPlayingTrack && (
                    <span className="episode-heard" title="上次聽到的位置，點擊播放會從這裡接續">
                      聽到 {formatClock(heard.t)}
                      {heard.d > 0 && ` / ${formatClock(heard.d)}`}
                      {heardPercent !== null && (
                        <span className="episode-heard-bar" aria-hidden="true">
                          <span style={{ width: `${heardPercent}%` }} />
                        </span>
                      )}
                    </span>
                  )}
                </div>
                <div className="episode-actions">
                  {isCurrentlyPlayingTrack ? (
                    // A button, not a label: pressing the playing row pauses
                    // or resumes it (the row's own click does the same).
                    <button
                      type="button"
                      className="now-playing-label"
                      aria-label={isPlaying ? `暫停第 ${track.index + 1} 集` : `繼續播放第 ${track.index + 1} 集`}
                    >
                      <Icon name={isPlaying ? 'pause' : 'play'} size={1} /> <span className="episode-btn-label">{isPlaying ? '播放中' : '已暫停'}</span>
                    </button>
                  ) : (
                    <button
                      className="play-track-btn"
                      aria-label={`播放第 ${track.index + 1} 集：${track.filename}`}
                    >
                      <Icon name="play" size={1} /> <span className="episode-btn-label">播放</span>
                    </button>
                  )}
                  <a
                    href={track.proxyUrl}
                    download={track.filename}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => e.stopPropagation()}
                    className="download-track-link"
                    title="下載 MP3/M4A 音訊"
                    aria-label={`下載第 ${track.index + 1} 集：${track.filename}`}
                  >
                    <Icon name="download" size={1} /> <span className="episode-btn-label">下載</span>
                  </a>
                </div>
              </li>
            );
          })}
          {hasMore && (
            <li className="episodes-load-more" ref={loadMoreRef}>
              <button
                type="button"
                className="load-more-btn"
                onClick={onLoadMore}
                aria-label={`載入更多集數，目前顯示 ${visibleTracks.length} / ${filteredTracks.length}`}
              >
                載入更多（已顯示 {visibleTracks.length} / {filteredTracks.length}）
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

/**
 * v3.0.7: whether the episode row the 「跳到」 button points at is on screen
 * (between the sticky top bars and the bottom player). While it is, the
 * button has nothing to do and steps aside. `listSize` re-checks once more
 * rows are rendered.
 */
function useRowOnScreen(rowId: string | null, listSize: number): boolean {
  // Tagged with the row it describes, so a new target starts as off screen.
  const [state, setState] = React.useState<{ id: string | null; on: boolean }>({ id: null, on: false });
  React.useEffect(() => {
    if (!rowId || typeof IntersectionObserver === 'undefined') return;
    const row = document.getElementById(rowId);
    if (!row) return;
    const observer = new IntersectionObserver(
      ([entry]) => setState({ id: rowId, on: entry.isIntersecting }),
      { rootMargin: '-140px 0px -160px 0px', threshold: 0.6 }
    );
    observer.observe(row);
    return () => observer.disconnect();
  }, [rowId, listSize]);
  return rowId !== null && state.id === rowId && state.on;
}
