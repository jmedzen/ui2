'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAudio } from '@/context/AudioContext';
import BookmarkButton from './BookmarkButton';
import Icon from './Icon';
import { cleanEpisodeName, commonEpisodePrefix, playerEpisodeTitle } from '../lib/episodeName';
import { buildCoursePath } from '@/lib/catalogUrl';
import { useOverlayHistory } from '@/lib/useOverlayHistory';
import { canSetMediaVolume, useCompactLayout, useScrollLock } from '@/lib/useCompactLayout';
import {
  REPEAT_LABELS,
  RATE_PRESETS,
  RATE_MIN,
  RATE_MAX,
  RATE_STEP,
  formatRate,
  formatSleepRemaining,
  normalizeRate,
  sleepStopClock,
  stepRate
} from '@/lib/playbackStore';

/** Short words beside the repeat icon in the phone's Now Playing sheet. */
const REPEAT_SHORT = { off: '依序播放', one: '單集循環', all: '全部循環' } as const;

interface GlobalAudioPlayerProps {
  /**
   * Opens the course that owns the loaded episode and scrolls its list to it.
   * The course name in the bar becomes a link when this is given.
   */
  onOpenPlayingCourse?: (courseId: number) => void;
}

export default function GlobalAudioPlayer({ onOpenPlayingCourse }: GlobalAudioPlayerProps = {}) {
  const {
    currentTrack,
    playlist,
    isPlaying,
    currentTime,
    duration,
    playbackRate,
    volume,
    isMuted,
    isExpanded,
    isBuffering,
    playbackError,
    retryPlayback,
    resumeAt,
    clearResume,
    repeatMode,
    cycleRepeatMode,
    sleepTimer,
    setSleepMinutes,
    setSleepEndOfEpisode,
    cancelSleepTimer,
    togglePlay,
    playNext,
    playPrev,
    seekTo,
    seekRelative,
    setRate,
    setVol,
    toggleMute,
    toggleExpanded,
    isVideoPlaying
  } = useAudio();

  const [hoverTime, setHoverTime] = useState<number | null>(null);
  /**
   * Position under the finger while the progress slider is dragged. The seek
   * happens on release: seeking on every step made iPhones re-buffer over and
   * over during a drag.
   */
  const [dragTime, setDragTime] = useState<number | null>(null);
  const commitDrag = () => {
    if (dragTime === null) return;
    seekTo(dragTime);
    setDragTime(null);
  };
  const [hoverPos, setHoverPos] = useState<number>(0);
  const [isSleepMenuOpen, setIsSleepMenuOpen] = useState<boolean>(false);
  /** Desktop: the preset speeds open from the speed value instead of sitting in the bar. */
  const [isRateMenuOpen, setIsRateMenuOpen] = useState<boolean>(false);
  /** Desktop bar (v3.1.0): bookmark, repeat, sleep timer, download and link fold behind 「⋯」. */
  const [isDeskMoreOpen, setIsDeskMoreOpen] = useState<boolean>(false);
  /**
   * Whether the secondary controls (speed, repeat, sleep, volume, download) are
   * shown on a narrow screen. On a phone they used to be always visible, which
   * made the bar 219 px tall on an iPhone SE (39% of the screen) and pushed the
   * episode list out of view. Desktop CSS ignores this flag.
   */
  const [isToolsOpen, setIsToolsOpen] = useState<boolean>(false);
  /**
   * Phones: the bar is a one-line mini player (title, play/pause, next); the
   * full player opens as a sheet over the page (Apple Music's Now Playing).
   * `isToolsOpen` is that sheet. Back closes it, and the page behind it does
   * not scroll.
   */
  const isCompact = useCompactLayout();
  const isSheetOpen = isCompact && isToolsOpen;
  const closeSheet = React.useCallback(() => setIsToolsOpen(false), []);
  useOverlayHistory('now-playing', isSheetOpen, closeSheet);
  useScrollLock('now-playing', isSheetOpen);
  /** iOS ignores page-set volume, so its slider would do nothing there. */
  const [volumeAdjustable] = useState<boolean>(() => canSetMediaVolume());
  /** Swipe down on the sheet's grabber to close it (sheets.md). */
  const sheetDragRef = useRef<{ y0: number; dy: number } | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const onGrabberTouchStart = (e: React.TouchEvent) => {
    sheetDragRef.current = { y0: e.touches[0].clientY, dy: 0 };
  };
  const onGrabberTouchMove = (e: React.TouchEvent) => {
    const drag = sheetDragRef.current;
    if (!drag || !sheetRef.current) return;
    drag.dy = Math.max(0, e.touches[0].clientY - drag.y0);
    sheetRef.current.style.transform = `translateY(${drag.dy}px)`;
    sheetRef.current.style.transition = 'none';
  };
  const onGrabberTouchEnd = () => {
    const drag = sheetDragRef.current;
    sheetDragRef.current = null;
    if (sheetRef.current) {
      sheetRef.current.style.transform = '';
      sheetRef.current.style.transition = '';
    }
    if (drag && drag.dy > 80) setIsToolsOpen(false);
  };
  const sleepWidgetRef = useRef<HTMLDivElement | null>(null);
  const rateWidgetRef = useRef<HTMLDivElement | null>(null);
  const deskMoreRef = useRef<HTMLDivElement | null>(null);
  /** Result of the last 🔗 press, shown briefly on the button. */
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  /** Copies a link that opens this course at this episode (/course/<id>/ep/<n>). */
  const copyEpisodeLink = async () => {
    if (!currentTrack) return;
    const url = `${window.location.origin}${buildCoursePath(currentTrack.courseId, currentTrack.index + 1)}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
    setTimeout(() => setCopyState('idle'), 2000);
  };
  /** Ticks once a second so the countdown label stays live. */
  const [, forceTick] = useState<number>(0);

  useEffect(() => {
    if (!sleepTimer.endsAt) return;
    const interval = setInterval(() => forceTick((n) => n + 1), 1000);
    return () => clearInterval(interval);
  }, [sleepTimer.endsAt]);

  const handleSliderMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const percent = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setHoverTime(percent * duration);
    setHoverPos(percent * 100);
  };

  // The sleep menu closes on Escape or on a click outside it, like any menu.
  useEffect(() => {
    if (!isSleepMenuOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsSleepMenuOpen(false);
    };
    const handlePointer = (e: PointerEvent) => {
      if (sleepWidgetRef.current && !sleepWidgetRef.current.contains(e.target as Node)) {
        setIsSleepMenuOpen(false);
      }
    };
    window.addEventListener('keydown', handleKey);
    window.addEventListener('pointerdown', handlePointer);
    return () => {
      window.removeEventListener('keydown', handleKey);
      window.removeEventListener('pointerdown', handlePointer);
    };
  }, [isSleepMenuOpen]);

  // The speed menu closes the same way.
  useEffect(() => {
    if (!isRateMenuOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsRateMenuOpen(false);
    };
    const handlePointer = (e: PointerEvent) => {
      if (rateWidgetRef.current && !rateWidgetRef.current.contains(e.target as Node)) {
        setIsRateMenuOpen(false);
      }
    };
    window.addEventListener('keydown', handleKey);
    window.addEventListener('pointerdown', handlePointer);
    return () => {
      window.removeEventListener('keydown', handleKey);
      window.removeEventListener('pointerdown', handlePointer);
    };
  }, [isRateMenuOpen]);

  // 「⋯」 on the desktop bar closes on a click outside it or on Escape.
  useEffect(() => {
    if (!isDeskMoreOpen) return;
    const handlePointer = (e: PointerEvent) => {
      if (deskMoreRef.current && !deskMoreRef.current.contains(e.target as Node)) {
        setIsDeskMoreOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSleepMenuOpen && !document.querySelector('.bookmark-popover')) {
        setIsDeskMoreOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointer);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('pointerdown', handlePointer);
      window.removeEventListener('keydown', handleKey);
    };
  }, [isDeskMoreOpen, isSleepMenuOpen]);

  // Escape closes the phone's Now Playing sheet (unless a menu inside is open).
  useEffect(() => {
    if (!isSheetOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSleepMenuOpen && !document.querySelector('.bookmark-popover')) {
        setIsToolsOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isSheetOpen, isSleepMenuOpen]);

    // Keyboard Shortcuts (Space: play/pause, Left/Right: seek -5s/+5s, M: mute)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement | null;
      const activeTag = (active?.tagName || '').toLowerCase();
      if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') {
        return; // Ignore shortcuts when typing in inputs
      }
      // A focused iframe (the PDF viewer) makes activeElement the <iframe>
      // element itself, so the tag check above does not catch it and the player
      // would steal Space/arrows from PDF.js. Skip embedded documents and
      // contenteditable hosts too.
      // A focused <video> owns Space and the arrows (its own play/seek);
      // otherwise Space started the audio on top of the video.
      if (activeTag === 'iframe' || activeTag === 'video' || active?.isContentEditable) {
        return;
      }
      // Space and the arrow keys belong to the focused control when there is
      // one: Space presses a focused button or link (keyboard users could not
      // activate any button while a track was loaded), and the arrows move
      // between tabs and menu items.
      const role = active?.getAttribute('role') || '';
      const isInteractive =
        activeTag === 'button' ||
        activeTag === 'a' ||
        activeTag === 'summary' ||
        ['button', 'tab', 'menuitem', 'link', 'switch', 'checkbox', 'option'].includes(role);
      if (isInteractive && (e.code === 'Space' || e.code === 'ArrowLeft' || e.code === 'ArrowRight')) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        seekRelative(-5);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        seekRelative(5);
      } else if (e.code === 'KeyM') {
        e.preventDefault();
        toggleMute();
      } else if (e.code === 'KeyB') {
        // The visible 🔖 (desktop bar or phone row) opens the note box.
        const buttons = Array.from(document.querySelectorAll<HTMLElement>('[data-bookmark-button]'));
        const visible = buttons.find((b) => b.offsetParent !== null);
        if (visible) {
          e.preventDefault();
          visible.click();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [togglePlay, seekRelative, toggleMute]);

  /** Keyboard for the speed spinbutton (WAI-ARIA spinbutton pattern). */
  const handleRateKeyDown = (e: React.KeyboardEvent<HTMLSpanElement>) => {
    // Enter / Space open the preset speeds (v3.0.7).
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setIsRateMenuOpen((v) => !v);
      return;
    }
    let next: number | null = null;
    if (e.key === 'ArrowUp') next = stepRate(playbackRate, 1);
    else if (e.key === 'ArrowDown') next = stepRate(playbackRate, -1);
    else if (e.key === 'PageUp') next = normalizeRate(playbackRate + 0.25);
    else if (e.key === 'PageDown') next = normalizeRate(playbackRate - 0.25);
    else if (e.key === 'Home') next = RATE_MIN;
    else if (e.key === 'End') next = RATE_MAX;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    setRate(next);
  };

  // v3.1.0: the beginning every episode of the course shares is left out of
  // the bar's title, as in the episode list (「第 1 集・1a」).
  const playingCourseTitle = currentTrack?.courseTitle;
  const sharedPrefix = useMemo(
    () => commonEpisodePrefix(playlist.map((t) => cleanEpisodeName(t.filename, playingCourseTitle))),
    [playlist, playingCourseTitle]
  );

  // Hidden (bar and floating button) while a lecture video plays
  // (lib/audioBarVisibility); it returns once the video pauses or ends.
  if (!currentTrack || isVideoPlaying) return null;

  const formatTime = (sec: number) => {
    if (isNaN(sec) || sec === 0) return '00:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
  };

  return (
    <>
      {/* Compact Floating Restore Trigger when Minimized */}
      {!isExpanded && (
        <div className="player-floating-group">
        {/* Pause / resume without opening the bar again. */}
        <button
          type="button"
          className="player-floating-toggle-btn"
          onClick={togglePlay}
          aria-label={isPlaying ? '暫停播放' : '繼續播放'}
          title={isPlaying ? '暫停' : '繼續播放'}
        >
          <Icon name={isPlaying ? 'pause' : 'play'} />
        </button>
        <button
          className="player-floating-restore-btn"
          onClick={toggleExpanded}
          title={`展開音訊播放器：${currentTrack.filename}`}
        >
          <span className="fab-icon">
            <span className={`soundwave-bars mini ${isPlaying ? 'playing' : ''}`}>
              <span className="bar bar-1" />
              <span className="bar bar-2" />
              <span className="bar bar-3" />
            </span>
          </span>
          <span className="fab-label">{isPlaying ? '播放中' : '播放器'}</span>
          <span className="fab-arrow"><Icon name="chevron-up" size={1} /></span>
        </button>
        </div>
      )}

      {isSheetOpen && <div className="player-sheet-backdrop" onClick={closeSheet} aria-hidden="true" />}

      {/* Main Persistent Bottom Player Bar */}
      <div
        ref={sheetRef}
        className={`global-player-bar ${isExpanded ? 'expanded' : 'minimized'} ${isToolsOpen ? 'tools-open' : ''} ${isDeskMoreOpen ? 'desk-more-open' : ''}`}
        role={isSheetOpen ? 'dialog' : 'region'}
        aria-modal={isSheetOpen || undefined}
        aria-label={isSheetOpen ? '正在播放' : '音訊播放器'}
      >
        {/* Phones, sheet open: a grabber to swipe it down (sheets.md). */}
        <div
          className="player-sheet-grabber"
          onTouchStart={onGrabberTouchStart}
          onTouchMove={onGrabberTouchMove}
          onTouchEnd={onGrabberTouchEnd}
          onTouchCancel={onGrabberTouchEnd}
          aria-hidden="true"
        >
          <span />
        </div>
        {/* Phones, mini player: a thin progress line along the top edge. */}
        <div className="mini-progress" aria-hidden="true">
          <span style={{ width: `${duration ? Math.min(100, ((dragTime ?? currentTime) / duration) * 100) : 0}%` }} />
        </div>

        <div className="global-player-inner">
          {/* Course & Track Info */}
          <div className="global-player-info">
            {/* Phones, mini player: the whole title area opens the full player. */}
            <button
              type="button"
              className="mini-open-btn"
              onClick={() => setIsToolsOpen(true)}
              aria-label={`開啟播放器：${currentTrack.filename}`}
            />
            <div className="status-indicator">
              <div className={`soundwave-bars ${isPlaying ? 'playing' : ''}`} title={isPlaying ? '正在播放' : '已暫停'}>
                <span className="bar bar-1" />
                <span className="bar bar-2" />
                <span className="bar bar-3" />
                <span className="bar bar-4" />
              </div>
              {/* Announced to screen readers when playback state changes; the
                  visual status text alone is invisible to them. */}
              <span className="status-text" role="status" aria-live="polite">
                {playbackError ? '無法播放' : isBuffering && isPlaying ? '緩衝中…' : isPlaying ? '播放中' : '已暫停'}
              </span>
            </div>
            <div className="title-block">
              <h4 className="track-name-text" title={currentTrack.filename}>
                {playerEpisodeTitle(currentTrack.index, currentTrack.filename, currentTrack.courseTitle, sharedPrefix)}
              </h4>
              {onOpenPlayingCourse ? (
                <button
                  type="button"
                  className="course-name-text course-name-link"
                  onClick={() => {
                    setIsToolsOpen(false);
                    onOpenPlayingCourse(currentTrack.courseId);
                  }}
                  title="前往這門課程，並捲到正在播放的這一集"
                >
                  {currentTrack.courseTitle} • 共 {playlist.length} 集
                </button>
              ) : (
                <span className="course-name-text">
                  {currentTrack.courseTitle} • 共 {playlist.length} 集
                </span>
              )}
              {playbackError && (
                <span className="player-error-chip" role="alert">
                  <Icon name="alert" size={1} /> {playbackError}
                  <button type="button" className="resume-restart-btn" onClick={retryPlayback}>
                    重試
                  </button>
                </span>
              )}
              {resumeAt > 0 && currentTime < resumeAt - 2 && (
                <span className="resume-hint-chip" title="已從上次聽到的位置接續播放">
                  <Icon name="clock" size={1} /> 從 {formatTime(resumeAt)} 續聽
                  <button
                    className="resume-restart-btn"
                    onClick={() => {
                      clearResume();
                      seekTo(0);
                    }}
                    title="從頭開始播放並清除此集的續聽紀錄"
                  >
                    從頭
                  </button>
                </span>
              )}
              {/* The playback-route badge (globe / bolt / hourglass) was a
                  server detail with no words, so it is gone from the bar. */}
            </div>
            {/* Narrow screens only (hidden by CSS on desktop): the secondary
                controls fold away behind 更多, and 隱藏 lives here instead of
                the top-edge tab, which overlapped the page content. */}
            <div className="player-mobile-actions">
              {/* Mini player: play/pause and next stay one tap away. */}
              <button
                type="button"
                className="player-more-btn mini-only"
                onClick={togglePlay}
                aria-label={isPlaying ? '暫停播放' : '開始播放'}
              >
                <Icon name={isPlaying ? 'pause' : 'play'} />
              </button>
              <button
                type="button"
                className="player-more-btn mini-only"
                onClick={playNext}
                disabled={currentTrack.index === playlist.length - 1}
                aria-label="播放下一集"
              >
                <Icon name="skip-forward" />
              </button>
              <span className="sheet-only">
                <BookmarkButton />
              </span>
              <button
                type="button"
                className={`player-more-btn ${isToolsOpen ? 'active' : ''}`}
                onClick={() => setIsToolsOpen((open) => !open)}
                aria-expanded={isToolsOpen}
                aria-controls="global-player-tools"
                aria-label={isToolsOpen ? '收合播放器' : '開啟播放器（速度、睡眠定時、書籤）'}
              >
                <Icon name={isToolsOpen ? 'chevron-down' : 'chevron-up'} />
              </button>
            </div>
          </div>

          {/* Playback Controls & Progress Bar */}
          <div className="global-player-controls">
            <div className="main-buttons-row">
              <button
                onClick={() => seekRelative(-10)}
                className="ctrl-btn-sm"
                title="倒退 10 秒 (← 鍵 倒退5秒)"
                aria-label="倒退 10 秒"
              >
                <Icon name="rotate-ccw" />
                <span className="ctrl-num">10</span>
              </button>
              <button
                onClick={playPrev}
                disabled={currentTrack.index === 0}
                className="ctrl-btn-sm"
                title="上一集"
                aria-label="播放上一集"
              >
                <Icon name="skip-back" />
              </button>
              <button
                onClick={togglePlay}
                className="ctrl-btn-lg play-main-btn"
                title={isPlaying ? '暫停 (空白鍵)' : '播放 (空白鍵)'}
                aria-label={isPlaying ? '暫停播放' : '開始播放'}
              >
                <Icon name={isPlaying ? 'pause' : 'play'} size={1.35} />
              </button>
              <button
                onClick={playNext}
                disabled={currentTrack.index === playlist.length - 1}
                className="ctrl-btn-sm"
                title="下一集"
                aria-label="播放下一集"
              >
                <Icon name="skip-forward" />
              </button>
              <button
                onClick={() => seekRelative(10)}
                className="ctrl-btn-sm"
                title="快進 10 秒 (→ 鍵 快進5秒)"
                aria-label="快進 10 秒"
              >
                <span className="ctrl-num">10</span>
                <Icon name="rotate-cw" />
              </button>
            </div>

            <div className="progress-row">
              <span className="time-text">{formatTime(dragTime ?? currentTime)}</span>
              <div
                className="slider-wrapper"
                onMouseMove={handleSliderMouseMove}
                onMouseLeave={() => setHoverTime(null)}
              >
                {hoverTime !== null && (
                  <div
                    className="slider-hover-bubble"
                    style={{ left: `${hoverPos}%` }}
                  >
                    {formatTime(hoverTime)}
                  </div>
                )}
                <input
                  type="range"
                  min={0}
                  max={duration || 100}
                  value={dragTime ?? currentTime}
                  aria-label="播放進度"
                  aria-valuetext={`${formatTime(dragTime ?? currentTime)} / ${formatTime(duration)}`}
                  onChange={(e) => setDragTime(parseFloat(e.target.value))}
                  onPointerUp={commitDrag}
                  onTouchEnd={commitDrag}
                  onKeyUp={commitDrag}
                  onBlur={commitDrag}
                  className="progress-slider"
                />
              </div>
              <span className="time-text">{formatTime(duration)}</span>
            </div>
          </div>

          {/* Right Tools (Speed, Volume, Download, Toggle) */}
          <div className="global-player-tools" id="global-player-tools">
            <div className="speed-control">
              <div className="speed-buttons-sm" role="group" aria-label="常用播放速度">
                {RATE_PRESETS.map((rate) => (
                  <button
                    key={rate}
                    onClick={() => setRate(rate)}
                    className={`speed-btn-sm ${playbackRate === rate ? 'active' : ''}`}
                    aria-pressed={playbackRate === rate}
                    aria-label={`播放速度 ${formatRate(rate)} 倍`}
                  >
                    {formatRate(rate)}
                  </button>
                ))}
              </div>

              {/* Current speed between − and + buttons (0.05 per step). The
                  number is a spinbutton, so keyboard users can focus it and use
                  ↑/↓ (Page Up/Down for 0.25, Home/End for the range ends). The
                  buttons used to be stacked ▲▼ arrows 21×11 px, below Apple's
                  20 pt desktop minimum; they are now full-size controls. */}
              <div className="speed-stepper rate-widget" ref={rateWidgetRef}>
                <button
                  type="button"
                  className="speed-step-btn"
                  onClick={() => setRate(stepRate(playbackRate, -1))}
                  disabled={playbackRate <= RATE_MIN}
                  tabIndex={-1}
                  aria-label={`減慢 ${RATE_STEP}`}
                  title={`減慢 ${RATE_STEP}`}
                >
                  <Icon name="minus" size={1} />
                </button>
                <span
                  className="speed-value"
                  role="spinbutton"
                  tabIndex={0}
                  aria-label="播放速度"
                  aria-valuemin={RATE_MIN}
                  aria-valuemax={RATE_MAX}
                  aria-valuenow={playbackRate}
                  aria-valuetext={`${formatRate(playbackRate)} 倍`}
                  title="播放速度：點一下選常用速度，↑↓ 微調 0.05"
                  onKeyDown={handleRateKeyDown}
                  onClick={() => setIsRateMenuOpen((v) => !v)}
                >
                  {formatRate(playbackRate)}×
                </span>
                {isRateMenuOpen && (
                  <div className="sleep-timer-menu rate-menu" role="menu" aria-label="常用播放速度">
                    <div className="sleep-menu-title">播放速度</div>
                    {RATE_PRESETS.map((rate) => (
                      <button
                        key={rate}
                        type="button"
                        role="menuitemradio"
                        aria-checked={playbackRate === rate}
                        className={`sleep-menu-item ${playbackRate === rate ? 'active' : ''}`}
                        onClick={() => {
                          setRate(rate);
                          setIsRateMenuOpen(false);
                        }}
                      >
                        {formatRate(rate)}×{rate === 1 ? '（正常）' : ''}
                      </button>
                    ))}
                    {/* Desktop hides the − / + beside the value (v3.1.0); the fine steps live here. */}
                    <div className="rate-menu-steps">
                      <button
                        type="button"
                        role="menuitem"
                        className="sleep-menu-item"
                        onClick={() => setRate(stepRate(playbackRate, -1))}
                        disabled={playbackRate <= RATE_MIN}
                      >
                        <Icon name="minus" size={1} /> 慢 {RATE_STEP}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="sleep-menu-item"
                        onClick={() => setRate(stepRate(playbackRate, 1))}
                        disabled={playbackRate >= RATE_MAX}
                      >
                        <Icon name="plus" size={1} /> 快 {RATE_STEP}
                      </button>
                    </div>
                  </div>
                )}
                <button
                  type="button"
                  className="speed-step-btn"
                  onClick={() => setRate(stepRate(playbackRate, 1))}
                  disabled={playbackRate >= RATE_MAX}
                  tabIndex={-1}
                  aria-label={`加快 ${RATE_STEP}`}
                  title={`加快 ${RATE_STEP}`}
                >
                  <Icon name="plus" size={1} />
                </button>
              </div>
            </div>

            <div className={`volume-widget ${volumeAdjustable ? '' : 'mute-only'}`}>
              <button onClick={toggleMute} className="vol-btn" title="靜音 (M 鍵)" aria-label={isMuted ? '取消靜音' : '靜音'}>
                <Icon name={isMuted ? 'volume-x' : 'volume'} />
              </button>
              {volumeAdjustable && (
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={(e) => setVol(parseFloat(e.target.value))}
                className="volume-slider-sm"
                aria-label="音量"
                aria-valuetext={`${Math.round((isMuted ? 0 : volume) * 100)}%`}
              />
              )}
            </div>

            {/* Desktop: these fold behind 「⋯」 (simplify.css); phones keep
                them in the sheet as before (the wrapper is display: contents). */}
            <div className="desk-more-widget" ref={deskMoreRef}>
              <button
                type="button"
                className={`player-tool-btn desk-more-btn ${sleepTimer.endsAt || sleepTimer.endOfEpisode ? 'active' : ''}`}
                onClick={() => setIsDeskMoreOpen((open) => !open)}
                aria-expanded={isDeskMoreOpen}
                aria-controls="player-more-group"
                aria-label="更多：書籤、播放順序、睡眠定時、下載、複製連結"
                title="更多"
              >
                <Icon name="more" />
                {sleepTimer.endsAt && <span className="sleep-countdown">{formatSleepRemaining(sleepTimer.endsAt)}</span>}
                {sleepTimer.endOfEpisode && <span className="sleep-countdown">集末</span>}
              </button>
              <div className="player-more-group" id="player-more-group">
              <div className="player-extra-controls">
                <span className="desktop-only-inline">
                  <BookmarkButton />
                </span>
                <button
                  onClick={cycleRepeatMode}
                  className={`player-tool-btn repeat-${repeatMode} ${repeatMode !== 'off' ? 'active' : ''}`}
                  title={`循環模式：${REPEAT_LABELS[repeatMode]}（點擊切換）`}
                  aria-label={`循環模式：${REPEAT_LABELS[repeatMode]}`}
                >
                  {/* Three distinct glyphs: 'off' and 'all' used to share 🔁 and
                      differed only by colour. */}
                  <Icon name={repeatMode === 'one' ? 'repeat-one' : repeatMode === 'all' ? 'repeat' : 'arrow-right'} />
                  <span className="sheet-label">{REPEAT_SHORT[repeatMode]}</span>
                </button>

                <div className="sleep-timer-widget" ref={sleepWidgetRef}>
                  <button
                    onClick={() => setIsSleepMenuOpen((prev) => !prev)}
                    className={`player-tool-btn ${sleepTimer.endsAt || sleepTimer.endOfEpisode ? 'active' : ''}`}
                    title="睡眠定時器：時間到自動停止播放"
                    aria-label="睡眠定時器"
                    aria-expanded={isSleepMenuOpen}
                    aria-haspopup="menu"
                  >
                    <Icon name="moon" />
                    {!sleepTimer.endsAt && !sleepTimer.endOfEpisode && <span className="sheet-label">睡眠定時</span>}
                    {sleepTimer.endsAt && (
                      <span className="sleep-countdown">{formatSleepRemaining(sleepTimer.endsAt)}</span>
                    )}
                    {sleepTimer.endOfEpisode && <span className="sleep-countdown">集末</span>}
                  </button>

                  {isSleepMenuOpen && (
                    <div className="sleep-timer-menu" role="menu">
                      <div className="sleep-menu-title"><Icon name="moon" size={1} /> 睡眠定時器</div>
                      {[10, 15, 30, 45, 60, 90].map((minutes) => (
                        <button
                          key={minutes}
                          role="menuitem"
                          className="sleep-menu-item"
                          onClick={() => {
                            setSleepMinutes(minutes);
                            setIsSleepMenuOpen(false);
                          }}
                        >
                          {minutes} 分鐘後停止
                        </button>
                      ))}
                      <button
                        role="menuitem"
                        className="sleep-menu-item"
                        onClick={() => {
                          setSleepEndOfEpisode();
                          setIsSleepMenuOpen(false);
                        }}
                      >
                        本集播完即停
                      </button>
                      {(sleepTimer.endsAt || sleepTimer.endOfEpisode) && (
                        <button
                          role="menuitem"
                          className="sleep-menu-item cancel"
                          onClick={() => {
                            cancelSleepTimer();
                            setIsSleepMenuOpen(false);
                          }}
                        >
                          <Icon name="close" size={1} /> 取消定時
                        </button>
                      )}
                      {sleepTimer.endsAt && (
                        <div className="sleep-menu-hint">
                          將於 {sleepStopClock(sleepTimer.endsAt)} 停止播放
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <a
                href={currentTrack.proxyUrl}
                download={currentTrack.filename}
                target="_blank"
                rel="noopener noreferrer"
                className="download-btn-sm"
                title="下載音訊 MP3/M4A"
                aria-label={`下載本集音訊：${currentTrack.filename}`}
              >
                <Icon name="download" />
                <span className="sheet-label">下載本集</span>
              </a>

              <button
                type="button"
                onClick={copyEpisodeLink}
                className="download-btn-sm"
                title="複製這一集的連結，可分享給他人"
                aria-label="複製本集連結"
              >
                <Icon name={copyState === 'copied' ? 'check' : copyState === 'failed' ? 'alert' : 'link'} />
                <span className="sheet-label">{copyState === 'copied' ? '已複製' : '複製連結'}</span>
              </button>
              <span className="visually-hidden" role="status" aria-live="polite">
                {copyState === 'copied' ? '已複製本集連結' : copyState === 'failed' ? '無法複製連結' : ''}
              </span>

              </div>
            </div>

            <button
              onClick={() => {
                setIsToolsOpen(false);
                toggleExpanded();
              }}
              className="toggle-btn"
              title="隱藏播放列 (可在右下角隨時展開)"
              aria-label="隱藏播放列"
            >
              <Icon name="chevron-down" size={1} /> <span className="toggle-btn-label">隱藏<span className="mobile-only-text">播放列</span></span>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
