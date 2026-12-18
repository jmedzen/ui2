'use client';

import React, { useRef, useState, useEffect, useMemo } from 'react';
import Icon from './Icon';
import { episodeTitle } from '../lib/episodeName';
import { RATE_PRESETS, formatRate } from '@/lib/playbackStore';
import { useAudio } from '@/context/AudioContext';
import { getOptimalMediaRoute, fetchCacheStatus, triggerBackgroundServerCache, watchServerCache } from '@/lib/speedTester';

/** The audio player's speeds, plus the faster ones people use for video. */
const VIDEO_RATES: readonly number[] = [...RATE_PRESETS, 1.5, 2];

export interface VideoTrackInfo {
  index: number;
  filename: string;
  url: string;
  proxyUrl: string;
  volume?: string;
  displayName?: string;
}

interface VideoPlayerProps {
  tracks: VideoTrackInfo[];
  currentTrackIndex: number;
  onTrackChange: (index: number) => void;
  courseTitle: string;
  /** Called when a video plays to its end (counts as heard for the course). */
  onTrackEnded?: (track: VideoTrackInfo) => void;
  /** Keys (display name or filename) of videos already watched to the end. */
  finishedKeys?: ReadonlySet<string>;
}

const PAGE_SIZE = 20;

/**
 * Writes the chosen speed to the video element from one place.
 *
 * `defaultPlaybackRate` is the durable half of the pair: the HTML media load
 * algorithm — which every `load()` and every `src` assignment runs — ends with
 * "Set the playbackRate attribute to the value of the defaultPlaybackRate
 * attribute". Writing only `playbackRate` is therefore lost on the next episode
 * change (the route effect assigns `src` and calls `load()`), leaving the
 * element at 1.0x while the speed button still highlighted the chosen rate.
 */
function applyElementPlaybackRate(el: HTMLMediaElement | null, rate: number) {
  if (!el) return;
  try {
    el.defaultPlaybackRate = rate;
    el.playbackRate = rate;
  } catch {}
}

/**
 * Where each video was left, so returning to a lecture video resumes it.
 * One small map (url -> seconds), newest 100 kept.
 */
const VIDEO_PROGRESS_KEY = 'fayun_video_progress_v1';
const MAX_VIDEO_PROGRESS = 100;

function readVideoProgress(): Record<string, { t: number; at: number }> {
  try {
    const raw = window.localStorage.getItem(VIDEO_PROGRESS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveVideoPosition(url: string, t: number): void {
  try {
    const map = readVideoProgress();
    if (t > 0) map[url] = { t, at: Date.now() };
    else delete map[url];
    const kept = Object.entries(map)
      .filter(([, v]) => v && Number.isFinite(v.t) && Number.isFinite(v.at))
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_VIDEO_PROGRESS);
    window.localStorage.setItem(VIDEO_PROGRESS_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {}
}

export default function VideoPlayer({
  tracks,
  currentTrackIndex,
  onTrackChange,
  courseTitle,
  onTrackEnded,
  finishedKeys,
}: VideoPlayerProps) {
  const { isPlaying: isAudioPlaying, togglePlay: toggleAudioPlay, setVideoPlaying } = useAudio();
  const videoRef = useRef<HTMLVideoElement | null>(null);

  // The bottom audio bar hides while this video plays. Leaving the video tab
  // (or the course) unmounts the player, which must bring the bar back.
  useEffect(() => () => setVideoPlaying(false), [setVideoPlaying]);

  // Only one voice at a time: if the audio is started while the video plays
  // (from a lock-screen control, say), the video yields, and its pause brings
  // the bar back.
  useEffect(() => {
    const video = videoRef.current;
    if (isAudioPlaying && video && !video.paused) video.pause();
  }, [isAudioPlaying]);
  const videoRequestIdRef = useRef<number>(0);
  const [playbackRate, setPlaybackRate] = useState<number>(1.0);
  /** Throttles the position saves to one every 5 seconds. */
  const lastVideoSaveRef = useRef<number>(0);
  const [autoPlayNext, setAutoPlayNext] = useState<boolean>(true);

  // Dual-path route & cache status state
  const [activeRoute, setActiveRoute] = useState<'proxy' | 'direct'>('proxy');
  const [isServerCached, setIsServerCached] = useState<boolean>(false);

  // Range page tab state (0 = 1..20, 1 = 21..40, etc.)
  /**
   * Manual range-tab choice, tagged with the track index it was made at.
   *
   * The page used to live in state and be re-synced by an effect on every
   * `currentTrackIndex` change. That is a derived value with one manual escape
   * hatch, so it is computed during render instead: the tag invalidates the
   * override automatically when the user picks a different episode, with no
   * second render and no way for the two to drift apart.
   */
  const [pageOverride, setPageOverride] = useState<{ page: number; atIndex: number } | null>(null);

  const currentTrack = tracks[currentTrackIndex];

  /**
   * The chosen speed, readable from the route effect. That effect cannot depend
   * on `playbackRate` without re-running its route probe on every speed change,
   * so it reads the current value through this ref, kept up to date here.
   */
  const playbackRateRef = useRef<number>(playbackRate);

  // Range tab follows the playing episode unless the reader picked one for
  // this episode.
  const selectedRangePage =
    pageOverride && pageOverride.atIndex === currentTrackIndex
      ? pageOverride.page
      : Math.floor(currentTrackIndex / PAGE_SIZE);

  useEffect(() => {
    playbackRateRef.current = playbackRate;
    applyElementPlaybackRate(videoRef.current, playbackRate);
  }, [playbackRate]);

  /**
   * The two fields the effects below read.
   *
   * Held as primitives so the dependency lists can name exactly what changes the
   * behaviour, instead of depending on the whole `currentTrack` object (which
   * gets a new identity on unrelated re-renders and would restart the route
   * probe).
   */
  const currentProxyUrl = currentTrack?.proxyUrl;
  const currentSourceUrl = currentTrack?.url;

  // Evaluate optimal media route & track server disk cache status
  useEffect(() => {
    let isMounted = true;
    if (!currentProxyUrl) return;
    const reqId = ++videoRequestIdRef.current;

    // Trigger background cache on server
    triggerBackgroundServerCache(currentProxyUrl);

    Promise.all([
      getOptimalMediaRoute(currentProxyUrl, currentSourceUrl || currentProxyUrl),
      fetchCacheStatus(currentProxyUrl)
    ]).then(([routeRes, isCached]) => {
      if (!isMounted || reqId !== videoRequestIdRef.current) return;
      setActiveRoute(routeRes.route);
      setIsServerCached(isCached);

      if (videoRef.current) {
        if (videoRef.current.getAttribute('src') !== routeRes.activeUrl) {
          videoRef.current.src = routeRes.activeUrl;
          // `load()` is what switches episodes, and it resets the rate to
          // `defaultPlaybackRate`. Without re-applying here the episode changed
          // while the element silently fell back to 1.0x; the dependency list
          // below deliberately omits `playbackRate` so a speed change does not
          // restart the route probe.
          applyElementPlaybackRate(videoRef.current, playbackRateRef.current);
          videoRef.current.load();
        }
      }
    });

    return () => {
      isMounted = false;
    };
  }, [currentTrackIndex, currentProxyUrl, currentSourceUrl]);

  // Server-cache status for the current video: a few spaced checks (audit
  // M1). Videos are usually above the 200 MB cache cap, so the old 3 s poll
  // ran for the whole lecture. Direct playback needs no check at all.
  useEffect(() => {
    if (!currentProxyUrl || isServerCached || activeRoute === 'direct') return;
    return watchServerCache(currentProxyUrl, () => setIsServerCached(true));
  }, [currentProxyUrl, isServerCached, activeRoute]);

  const handleVideoPlay = () => {
    // When video starts playing, pause background audio player if it is currently playing
    if (isAudioPlaying) {
      toggleAudioPlay();
    }
    setVideoPlaying(true);
  };

  const handleSelectTrack = (index: number) => {
    if (index < 0 || index >= tracks.length) return;
    if (isAudioPlaying) {
      toggleAudioPlay();
    }
    onTrackChange(index);
  };

  // Generate range tabs if total tracks > 20
  const rangePagesCount = Math.ceil(tracks.length / PAGE_SIZE);

  const currentRangeTracks = useMemo(() => {
    if (tracks.length <= PAGE_SIZE) return tracks;
    const start = selectedRangePage * PAGE_SIZE;
    return tracks.slice(start, start + PAGE_SIZE);
  }, [tracks, selectedRangePage]);

  if (!currentTrack) {
    // `tracks[outOfRangeIndex]` is undefined for an out-of-range index, and
    // returning null there removed the entire player (video, prev/next nav,
    // dropdown, auto-next toggle, range tabs) with no explanation. Fail
    // visibly instead, reusing the existing audio empty-state styling.
    return (
      <div className="video-player-card">
        <div className="no-audio-state">
          <span className="empty-icon"><Icon name="video" /></span>
          <p>此課程目前無影音講記檔案，或清單正在同步中。</p>
        </div>
      </div>
    );
  }

  const hasPrev = currentTrackIndex > 0;
  const hasNext = currentTrackIndex < tracks.length - 1;

  return (
    <div className="video-player-card">
      <div className="video-header-bar">
        <div className="video-title-info">
          <h4 className="video-name" title={currentTrack.filename}>
            {episodeTitle(currentTrackIndex, currentTrack.displayName || currentTrack.filename, courseTitle)}
          </h4>
          <span className="video-sub-info">
            {courseTitle} • 共 {tracks.length} 集
          </span>
        </div>
      </div>

      <div className="video-frame-container">
        <video
          ref={videoRef}
          controls
          playsInline
          preload="metadata"
          controlsList="nodownload"
          className="video-element"
          onPlay={handleVideoPlay}
          onPause={() => setVideoPlaying(false)}
          // An episode switch runs load(), which stops playback without a
          // pause event; `emptied` is what it fires.
          onEmptied={() => setVideoPlaying(false)}
          onLoadedMetadata={(e) => {
            // Resume where this video was left (not in the first 15 s or
            // the last 30 s, where starting over is what a reader expects).
            const video = e.currentTarget;
            const key = currentTrack?.proxyUrl;
            if (!key) return;
            const saved = readVideoProgress()[key]?.t ?? 0;
            const total = video.duration;
            if (saved >= 15 && (!Number.isFinite(total) || saved < total - 30)) {
              try {
                video.currentTime = saved;
              } catch {}
            }
          }}
          onTimeUpdate={(e) => {
            const key = currentTrack?.proxyUrl;
            const now = Date.now();
            if (!key || now - lastVideoSaveRef.current < 5000) return;
            lastVideoSaveRef.current = now;
            saveVideoPosition(key, e.currentTarget.currentTime);
          }}
          onEnded={() => {
            setVideoPlaying(false);
            if (currentTrack?.proxyUrl) saveVideoPosition(currentTrack.proxyUrl, 0);
            if (currentTrack) onTrackEnded?.(currentTrack);
            if (autoPlayNext && hasNext) {
              handleSelectTrack(currentTrackIndex + 1);
            }
          }}
        />
      </div>

      {/* Speed and download sit under the video, so the video itself is on
          the first screen of a phone (they used to push it below the fold).
          Same speeds and wording as the audio player. */}
      <div className="video-header-actions">
        {/* v3.0.7: one compact menu instead of a row of seven chips. */}
        <label className="video-speed-select">
          <Icon name="bolt" size={1} />
          <span>速度</span>
          <select
            value={String(playbackRate)}
            onChange={(e) => setPlaybackRate(Number(e.target.value))}
            aria-label="影片播放速度"
          >
            {!VIDEO_RATES.includes(playbackRate) && (
              <option value={String(playbackRate)}>{formatRate(playbackRate)}×</option>
            )}
            {VIDEO_RATES.map((rate) => (
              <option key={rate} value={String(rate)}>
                {formatRate(rate)}×
              </option>
            ))}
          </select>
        </label>
        <a
          href={currentTrack.proxyUrl}
          download={currentTrack.filename}
          target="_blank"
          rel="noopener noreferrer"
          className="download-btn"
          title="下載影片 MP4/M4V"
        >
          <Icon name="download" size={1} /> 下載影片
        </a>
      </div>

      {/* Episode Navigation & Selection Panel */}
      {tracks.length > 1 && (
        <div className="video-episodes-panel">
          {/* Top Quick Control Row */}
          <div className="video-nav-control-bar">
            <button
              onClick={() => handleSelectTrack(currentTrackIndex - 1)}
              disabled={!hasPrev}
              className="video-nav-btn"
              title="播放上一集"
            >
              ◀ 上一集
            </button>

            {/* Dropdown Selection Menu for Instant Jump */}
            <div className="video-dropdown-wrapper">
              <select
                value={currentTrackIndex}
                onChange={(e) => handleSelectTrack(Number(e.target.value))}
                className="video-dropdown-select"
                title="快速選集"
                aria-label="選擇集數"
              >
                {tracks.map((t, idx) => (
                  <option key={idx} value={idx}>
                    {episodeTitle(idx, t.displayName || t.filename, courseTitle)}
                  </option>
                ))}
              </select>
            </div>

            <button
              onClick={() => handleSelectTrack(currentTrackIndex + 1)}
              disabled={!hasNext}
              className="video-nav-btn"
              title="播放下一集"
            >
              下一集 ▶
            </button>

            <label className="auto-next-toggle" title="影片播放結束後自動播放下一集">
              <input
                type="checkbox"
                checked={autoPlayNext}
                onChange={(e) => setAutoPlayNext(e.target.checked)}
              />
              <span>自動連播</span>
            </label>
          </div>

          {/* Range Pagination Tabs if > 20 tracks */}
          {rangePagesCount > 1 && (
            <div className="video-range-tabs">
              <span className="range-tabs-label">分段快選：</span>
              {Array.from({ length: rangePagesCount }).map((_, pIdx) => {
                const startNum = pIdx * PAGE_SIZE + 1;
                const endNum = Math.min((pIdx + 1) * PAGE_SIZE, tracks.length);
                const isCurrentPage = selectedRangePage === pIdx;

                return (
                  <button
                    key={pIdx}
                    onClick={() => setPageOverride({ page: pIdx, atIndex: currentTrackIndex })}
                    className={`range-tab-btn ${isCurrentPage ? 'active' : ''}`}
                  >
                    {startNum} - {endNum} 集
                  </button>
                );
              })}
            </div>
          )}

          {/* Compact Multi-Column Grid Buttons */}
          <div className="video-grid-wrapper">
            <div className="video-grid-buttons">
              {currentRangeTracks.map((t) => {
                const idx = t.index;
                const isActive = idx === currentTrackIndex;
                const watched = Boolean(finishedKeys?.has(t.displayName || t.filename));

                return (
                  <button
                    key={idx}
                    onClick={() => handleSelectTrack(idx)}
                    className={`video-grid-btn ${isActive ? 'active' : ''} ${watched ? 'watched' : ''}`}
                    title={`${t.displayName || t.filename}${watched ? '（已看完）' : ''}`}
                  >
                    <span className="grid-ep-num">{watched ? '✓ ' : ''}第 {idx + 1} 集</span>
                    {t.volume && <span className="video-grid-vol-tag">{t.volume}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
