import React, { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  FastForward,
  Loader2,
  Maximize,
  Maximize2,
  Minimize,
  Minimize2,
  Pause,
  PictureInPicture,
  Play,
  Rewind,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { PreviewSessionInfo } from '../../shared/ipc';

const SKIP_STEPS = [
  { seconds: -900, label: '-15m', shortLabel: '15m', direction: 'back' as const },
  { seconds: -300, label: '-5m', shortLabel: '5m', direction: 'back' as const },
  { seconds: -60, label: '-1m', shortLabel: '1m', direction: 'back' as const },
  { seconds: -10, label: '-10s', shortLabel: '10s', direction: 'back' as const },
  { seconds: 10, label: '+10s', shortLabel: '10s', direction: 'forward' as const },
  { seconds: 60, label: '+1m', shortLabel: '1m', direction: 'forward' as const },
  { seconds: 300, label: '+5m', shortLabel: '5m', direction: 'forward' as const },
  { seconds: 900, label: '+15m', shortLabel: '15m', direction: 'forward' as const },
];

const MAX_FRAME_CACHE_SIZE = 100;
const FRAME_PREVIEW_WIDTH = 176;

interface QualityLevel {
  index: number;
  label: string;
  height: number;
  bitrate: number;
}

interface BufferedRangePct {
  left: number;
  width: number;
}

interface SeekHudState {
  id: number;
  label: string;
  targetTime: number;
  direction: 'back' | 'forward';
}

export interface CustomVideoPlayerProps {
  session: PreviewSessionInfo | null;
  title: string;
  artist?: string;
  poster?: string;
  loading: boolean;
  error: string | null;
  theaterMode: boolean;
  onToggleTheater: () => void;
  minimized: boolean;
  onToggleMinimized: () => void;
  onCloseMiniPlayer?: () => void;
  onPausePlay?: (paused: boolean) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
  errorActions?: React.ReactNode;
  videoRefExternal?: React.MutableRefObject<HTMLVideoElement | null>;
}

function formatTime(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '0:00';
  const whole = Math.floor(totalSeconds);
  const hrs = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${mins}:${pad(secs)}`;
}

function getPreviewBucketSize(duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 2;
  if (duration <= 180) return 1;
  if (duration <= 600) return 2;
  if (duration <= 1800) return 4;
  return 6;
}

function quantizeTime(time: number, duration: number): number {
  const bucket = getPreviewBucketSize(duration);
  const snapped = Math.round(time / bucket) * bucket;
  return Math.max(0, Math.min(duration || 0, snapped));
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export function CustomVideoPlayer({
  session,
  title,
  artist,
  poster,
  loading,
  error,
  theaterMode,
  onToggleTheater,
  minimized,
  onToggleMinimized,
  onCloseMiniPlayer,
  onPausePlay,
  onEnded,
  onError,
  errorActions,
  videoRefExternal,
}: CustomVideoPlayerProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  // Offscreen preview video & canvas for timeline hover frame thumbnails
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewHlsRef = useRef<Hls | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewHlsStartedRef = useRef(false);
  const frameCacheRef = useRef<Map<number, string>>(new Map());
  const isExtractingRef = useRef(false);
  const pendingPreviewBucketRef = useRef<number | null>(null);
  const activePreviewBucketRef = useRef<number | null>(null);
  const previewDebounceTimerRef = useRef<number | null>(null);
  const previewSeekCleanupRef = useRef<(() => void) | null>(null);

  const timelineRef = useRef<HTMLDivElement | null>(null);
  const miniTimelineRef = useRef<HTMLDivElement | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const seekHudTimerRef = useRef<number | null>(null);
  const mediaRecoveryCountRef = useRef(0);
  const lastStallNudgeMsRef = useRef(0);
  const clickToggleTimerRef = useRef<number | null>(null);

  // Playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [hasMetadata, setHasMetadata] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedRanges, setBufferedRanges] = useState<BufferedRangePct[]>([]);
  const [showRemainingTime, setShowRemainingTime] = useState(false);

  // Quality levels (HLS)
  const [qualityLevels, setQualityLevels] = useState<QualityLevel[]>([]);
  const [currentQuality, setCurrentQuality] = useState<number>(-1); // -1 = Auto

  // UI state
  const [controlsVisible, setControlsVisible] = useState(true);
  const [controlsPinned, setControlsPinned] = useState(false);
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [seekHud, setSeekHud] = useState<SeekHudState | null>(null);

  // Timeline hover & scrub state
  const [hoverFrac, setHoverFrac] = useState<number | null>(null);
  const [hoverTime, setHoverTime] = useState<number>(0);
  const [hoverFrameUrl, setHoverFrameUrl] = useState<string | null>(null);
  const [hoverFrameLoading, setHoverFrameLoading] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubTime, setScrubTime] = useState<number>(0);
  const [timelineWidth, setTimelineWidth] = useState<number>(600);

  // Mini-player drag offset
  const [miniPos, setMiniPos] = useState<{ x: number; y: number } | null>(null);
  const miniDragRef = useRef<{
    startX: number;
    startY: number;
    origRight: number;
    origBottom: number;
    moved: boolean;
  } | null>(null);

  const setVideoElementRef = useCallback(
    (node: HTMLVideoElement | null) => {
      videoRef.current = node;
      if (videoRefExternal) {
        videoRefExternal.current = node;
      }
    },
    [videoRefExternal]
  );

  // Keep local refs up to date for callbacks
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  const scheduleHideControls = useCallback(() => {
    if (hideControlsTimerRef.current !== null) {
      window.clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = null;
    }
    setControlsVisible(true);
    if (isPlayingRef.current && !controlsPinned && !isScrubbing && !qualityMenuOpen) {
      hideControlsTimerRef.current = window.setTimeout(() => {
        setControlsVisible(false);
      }, 2400);
    }
  }, [controlsPinned, isScrubbing, qualityMenuOpen]);

  useEffect(() => {
    scheduleHideControls();
    return () => {
      if (hideControlsTimerRef.current !== null) {
        window.clearTimeout(hideControlsTimerRef.current);
      }
    };
  }, [isPlaying, controlsPinned, isScrubbing, qualityMenuOpen, scheduleHideControls]);

  // Cleanup preview frame extraction resources
  const resetPreviewFrameExtractor = useCallback(() => {
    if (previewDebounceTimerRef.current !== null) {
      window.clearTimeout(previewDebounceTimerRef.current);
      previewDebounceTimerRef.current = null;
    }
    if (previewSeekCleanupRef.current) {
      previewSeekCleanupRef.current();
      previewSeekCleanupRef.current = null;
    }
    isExtractingRef.current = false;
    pendingPreviewBucketRef.current = null;
    activePreviewBucketRef.current = null;
    previewHlsStartedRef.current = false;
    frameCacheRef.current.clear();
    setHoverFrameUrl(null);
    setHoverFrameLoading(false);

    if (previewHlsRef.current) {
      previewHlsRef.current.destroy();
      previewHlsRef.current = null;
    }
    const pv = previewVideoRef.current;
    if (pv) {
      pv.pause();
      pv.removeAttribute('src');
      pv.src = '';
      pv.load();
    }
  }, []);

  // Attach main video + offscreen preview video when session changes
  useEffect(() => {
    const el = videoRef.current;
    const pv = previewVideoRef.current;

    setIsPlaying(false);
    setIsBuffering(false);
    setHasMetadata(false);
    setCurrentTime(0);
    setDuration(0);
    setBufferedRanges([]);
    setQualityLevels([]);
    setCurrentQuality(-1);
    setQualityMenuOpen(false);
    mediaRecoveryCountRef.current = 0;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    resetPreviewFrameExtractor();

    if (!el || !session) return;

    if (!previewCanvasRef.current) {
      previewCanvasRef.current = document.createElement('canvas');
    }

    if (session.mode === 'direct') {
      el.src = session.url;
      void el.play().catch(() => {});

      if (pv) {
        pv.crossOrigin = 'anonymous';
        pv.muted = true;
        pv.preload = 'metadata';
        pv.src = session.url;
      }
      return () => {
        resetPreviewFrameExtractor();
      };
    }

    if (Hls.isSupported()) {
      const hls = new Hls({
        maxBufferLength: 20,
        maxMaxBufferLength: 30,
        backBufferLength: 15,
        enableWorker: true,
      });
      hlsRef.current = hls;
      hls.loadSource(session.url);
      hls.attachMedia(el);

      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        if (data.levels && data.levels.length > 1) {
          const levels: QualityLevel[] = data.levels.map((lvl, idx) => ({
            index: idx,
            height: lvl.height || 0,
            bitrate: lvl.bitrate || 0,
            label: lvl.height ? `${lvl.height}p` : `${Math.round((lvl.bitrate || 0) / 1000)}kbps`,
          }));
          setQualityLevels(levels.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate));
        }
        void el.play().catch(() => {});
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_evt, data) => {
        if (hls.autoLevelEnabled) {
          setCurrentQuality(-1);
        } else {
          setCurrentQuality(data.level);
        }
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR) {
          const now = Date.now();
          if (now - lastStallNudgeMsRef.current > 2500 && !el.paused) {
            lastStallNudgeMsRef.current = now;
            try {
              el.currentTime += 0.1;
            } catch {
              // Ignore seek errors
            }
          }
          return;
        }

        if (data.details === Hls.ErrorDetails.FRAG_PARSING_ERROR) {
          if (mediaRecoveryCountRef.current < 3) {
            mediaRecoveryCountRef.current += 1;
            hls.recoverMediaError();
          }
          return;
        }

        if (!data.fatal) return;

        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (mediaRecoveryCountRef.current < 3) {
            mediaRecoveryCountRef.current += 1;
            hls.recoverMediaError();
          } else {
            onError?.('Media decode error. Try opening in an external player.');
            hls.destroy();
          }
        } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          if (mediaRecoveryCountRef.current < 2) {
            mediaRecoveryCountRef.current += 1;
            hls.startLoad();
          } else {
            onError?.(`Network error (${data.details}). Try opening in an external player.`);
          }
        } else {
          onError?.(`Playback failed (${data.details}).`);
          hls.destroy();
        }
      });

      // Separate lightweight HLS instance for on-demand timeline frame previews
      if (pv) {
        pv.crossOrigin = 'anonymous';
        pv.muted = true;
        const pHls = new Hls({
          autoStartLoad: false,
          maxBufferLength: 1,
          maxMaxBufferLength: 2,
          backBufferLength: 0,
          maxBufferHole: 0.5,
          enableWorker: true,
        });
        previewHlsRef.current = pHls;
        pHls.loadSource(session.url);
        pHls.attachMedia(pv);
        pHls.on(Hls.Events.ERROR, (_evt, data) => {
          // Silently recover or ignore non-main preview errors
          if (data.fatal) {
            pHls.stopLoad();
          }
        });
      }

      return () => {
        hls.destroy();
        if (hlsRef.current === hls) {
          hlsRef.current = null;
        }
        resetPreviewFrameExtractor();
      };
    }

    if (el.canPlayType('application/vnd.apple.mpegurl')) {
      el.src = session.url;
      void el.play().catch(() => {});
      if (pv) {
        pv.crossOrigin = 'anonymous';
        pv.muted = true;
        pv.preload = 'metadata';
        pv.src = session.url;
      }
      return () => {
        resetPreviewFrameExtractor();
      };
    }

    onError?.('HLS playback is not supported in this renderer.');
    return undefined;
  }, [session, onError, resetPreviewFrameExtractor]);

  // Listen to fullscreen changes
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(document.fullscreenElement === containerRef.current);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Measure timeline width for clamping preview tooltip inside bounds
  useEffect(() => {
    const tl = timelineRef.current;
    if (!tl) return;
    const updateWidth = () => {
      const rect = tl.getBoundingClientRect();
      if (rect.width > 0) setTimelineWidth(rect.width);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(tl);
    return () => ro.disconnect();
  }, [minimized, theaterMode, isFullscreen]);

  const updateBuffered = useCallback(() => {
    const el = videoRef.current;
    if (!el || !Number.isFinite(el.duration) || el.duration <= 0) {
      setBufferedRanges([]);
      return;
    }
    const dur = el.duration;
    const ranges: BufferedRangePct[] = [];
    for (let i = 0; i < el.buffered.length; i += 1) {
      const start = Math.max(0, el.buffered.start(i));
      const end = Math.min(dur, el.buffered.end(i));
      if (end > start) {
        ranges.push({
          left: (start / dur) * 100,
          width: ((end - start) / dur) * 100,
        });
      }
    }
    setBufferedRanges(ranges);
  }, []);

  // Player actions
  const togglePlayPause = useCallback(() => {
    const el = videoRef.current;
    if (!el || !session) return;
    if (el.paused || el.ended) {
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
    scheduleHideControls();
  }, [session, scheduleHideControls]);

  const showSeekFeedback = useCallback(
    (label: string, targetTime: number, direction: 'back' | 'forward') => {
      if (seekHudTimerRef.current !== null) {
        window.clearTimeout(seekHudTimerRef.current);
      }
      setSeekHud({
        id: Date.now(),
        label,
        targetTime,
        direction,
      });
      seekHudTimerRef.current = window.setTimeout(() => {
        setSeekHud(null);
      }, 750);
    },
    []
  );

  const seekTo = useCallback(
    (targetSeconds: number) => {
      const el = videoRef.current;
      if (!el || !session) return;
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationRef.current;
      const maxTime = dur > 0 ? dur : Number.MAX_SAFE_INTEGER;
      const clamped = Math.max(0, Math.min(maxTime, targetSeconds));
      try {
        el.currentTime = clamped;
        setCurrentTime(clamped);
      } catch {
        // Ignore seek errors before metadata
      }
      scheduleHideControls();
    },
    [session, scheduleHideControls]
  );

  const seekBy = useCallback(
    (deltaSeconds: number, label?: string) => {
      const el = videoRef.current;
      if (!el || !session) return;
      const base = Number.isFinite(el.currentTime) ? el.currentTime : currentTimeRef.current;
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationRef.current;
      const maxTime = dur > 0 ? dur : Number.MAX_SAFE_INTEGER;
      const target = Math.max(0, Math.min(maxTime, base + deltaSeconds));
      try {
        el.currentTime = target;
        setCurrentTime(target);
      } catch {
        // Ignore seek errors
      }
      const fallbackLabel =
        label ??
        (deltaSeconds < 0
          ? `-${Math.abs(deltaSeconds) >= 60 ? `${Math.abs(deltaSeconds) / 60}m` : `${Math.abs(deltaSeconds)}s`}`
          : `+${deltaSeconds >= 60 ? `${deltaSeconds / 60}m` : `${deltaSeconds}s`}`);
      showSeekFeedback(fallbackLabel, target, deltaSeconds < 0 ? 'back' : 'forward');
      scheduleHideControls();
    },
    [session, showSeekFeedback, scheduleHideControls]
  );

  const toggleFullscreen = useCallback(async () => {
    const container = containerRef.current;
    if (!container) return;
    try {
      if (document.fullscreenElement === container) {
        await document.exitFullscreen();
      } else {
        if (minimized) {
          onToggleMinimized();
        }
        await container.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen errors
    }
    scheduleHideControls();
  }, [minimized, onToggleMinimized, scheduleHideControls]);

  const handleSelectQuality = useCallback((levelIndex: number) => {
    const hls = hlsRef.current;
    if (hls) {
      hls.currentLevel = levelIndex;
    }
    setCurrentQuality(levelIndex);
    setQualityMenuOpen(false);
  }, []);

  // MediaSession integration for OS PiP & media keys
  useEffect(() => {
    if (!('mediaSession' in navigator) || !session) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist: artist || '',
        artwork: poster ? [{ src: poster }] : [],
      });
      navigator.mediaSession.setActionHandler('play', () => {
        void videoRef.current?.play().catch(() => {});
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        videoRef.current?.pause();
      });
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        seekBy(-(details.seekOffset || 10));
      });
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        seekBy(details.seekOffset || 10);
      });
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (typeof details.seekTime === 'number') {
          seekTo(details.seekTime);
        }
      });
    } catch {
      // Ignore MediaSession errors
    }
    return () => {
      try {
        navigator.mediaSession.setActionHandler('play', null);
        navigator.mediaSession.setActionHandler('pause', null);
        navigator.mediaSession.setActionHandler('seekbackward', null);
        navigator.mediaSession.setActionHandler('seekforward', null);
        navigator.mediaSession.setActionHandler('seekto', null);
      } catch {
        // Ignore cleanup errors
      }
    };
  }, [session, title, artist, poster, seekBy, seekTo]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) return;
      if (e.metaKey && !e.shiftKey) return;

      if (e.key === 'Escape' && qualityMenuOpen) {
        e.preventDefault();
        e.stopPropagation();
        setQualityMenuOpen(false);
        return;
      }

      if (minimized) return;

      switch (e.key) {
        case ' ':
        case 'k':
        case 'K':
          e.preventDefault();
          togglePlayPause();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          if (e.shiftKey && (e.ctrlKey || e.metaKey)) {
            seekBy(-900, '-15m');
          } else if (e.altKey) {
            seekBy(-300, '-5m');
          } else if (e.shiftKey) {
            seekBy(-60, '-1m');
          } else {
            seekBy(-10, '-10s');
          }
          break;
        case 'ArrowRight':
          e.preventDefault();
          if (e.shiftKey && (e.ctrlKey || e.metaKey)) {
            seekBy(900, '+15m');
          } else if (e.altKey) {
            seekBy(300, '+5m');
          } else if (e.shiftKey) {
            seekBy(60, '+1m');
          } else {
            seekBy(10, '+10s');
          }
          break;
        case 'j':
        case 'J':
          e.preventDefault();
          seekBy(-10, '-10s');
          break;
        case 'l':
        case 'L':
          e.preventDefault();
          seekBy(10, '+10s');
          break;
        case 'f':
        case 'F':
          e.preventDefault();
          void toggleFullscreen();
          break;
        case 't':
        case 'T':
          e.preventDefault();
          onToggleTheater();
          break;
        case 'i':
        case 'I':
          e.preventDefault();
          onToggleMinimized();
          break;
        case ',':
          if (videoRef.current?.paused) {
            e.preventDefault();
            seekTo(Math.max(0, (videoRef.current.currentTime || 0) - 1 / 30));
          }
          break;
        case '.':
          if (videoRef.current?.paused) {
            e.preventDefault();
            seekTo((videoRef.current.currentTime || 0) + 1 / 30);
          }
          break;
        default:
          if (/^[0-9]$/.test(e.key) && durationRef.current > 0) {
            e.preventDefault();
            const pct = Number(e.key) / 10;
            seekTo(durationRef.current * pct);
          }
          break;
      }
    };

    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [
    minimized,
    qualityMenuOpen,
    onToggleMinimized,
    onToggleTheater,
    seekBy,
    seekTo,
    toggleFullscreen,
    togglePlayPause,
  ]);

  // Offscreen preview frame extraction engine
  const extractFrameAt = useCallback((bucketTime: number) => {
    const pv = previewVideoRef.current;
    const canvas = previewCanvasRef.current;
    if (!pv || !canvas || !session) return;

    if (frameCacheRef.current.has(bucketTime)) {
      setHoverFrameUrl(frameCacheRef.current.get(bucketTime) ?? null);
      setHoverFrameLoading(false);
      return;
    }

    if (isExtractingRef.current) {
      pendingPreviewBucketRef.current = bucketTime;
      return;
    }

    isExtractingRef.current = true;
    activePreviewBucketRef.current = bucketTime;
    pendingPreviewBucketRef.current = null;
    setHoverFrameLoading(true);

    let finished = false;
    let timeoutId: number | null = null;

    const cleanupListeners = () => {
      pv.removeEventListener('seeked', handleDecoded);
      pv.removeEventListener('loadeddata', handleLoadedData);
      pv.removeEventListener('loadedmetadata', handleMetadata);
      pv.removeEventListener('error', handleFail);
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (previewSeekCleanupRef.current === cleanupListeners) {
        previewSeekCleanupRef.current = null;
      }
    };
    previewSeekCleanupRef.current = cleanupListeners;

    const finishExtraction = (capturedUrl: string | null) => {
      if (finished) return;
      finished = true;
      cleanupListeners();

      if (previewHlsRef.current) {
        previewHlsRef.current.stopLoad();
      }

      isExtractingRef.current = false;

      if (capturedUrl) {
        const cache = frameCacheRef.current;
        if (cache.size >= MAX_FRAME_CACHE_SIZE) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
        cache.set(bucketTime, capturedUrl);
        setHoverFrameUrl(capturedUrl);
      }
      setHoverFrameLoading(false);

      const nextBucket = pendingPreviewBucketRef.current;
      pendingPreviewBucketRef.current = null;
      if (nextBucket !== null && nextBucket !== bucketTime) {
        if (frameCacheRef.current.has(nextBucket)) {
          setHoverFrameUrl(frameCacheRef.current.get(nextBucket) ?? null);
        } else {
          extractFrameAt(nextBucket);
        }
      }
    };

    const captureCanvasFrame = (): string | null => {
      if (pv.readyState < 2 || pv.videoWidth <= 0 || pv.videoHeight <= 0) {
        return null;
      }
      const aspect = pv.videoHeight / pv.videoWidth;
      const w = FRAME_PREVIEW_WIDTH;
      const h = Math.max(72, Math.min(132, Math.round(w * aspect)));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      try {
        ctx.drawImage(pv, 0, 0, w, h);
        return canvas.toDataURL('image/jpeg', 0.72);
      } catch {
        return null;
      }
    };

    const handleDecoded = () => {
      if (finished || pv.readyState < 2) return;
      // Wait one animation frame so decoded video texture is ready for drawImage
      window.requestAnimationFrame(() => {
        if (finished) return;
        const url = captureCanvasFrame();
        finishExtraction(url);
      });
    };

    const handleLoadedData = () => {
      if (finished) return;
      if (Math.abs(pv.currentTime - bucketTime) <= 2.5 && pv.readyState >= 2) {
        handleDecoded();
      } else if (pv.readyState >= 1) {
        try {
          pv.currentTime = bucketTime;
        } catch {
          finishExtraction(null);
        }
      }
    };

    const handleMetadata = () => {
      if (finished) return;
      try {
        pv.currentTime = bucketTime;
      } catch {
        finishExtraction(null);
      }
    };

    const handleFail = () => {
      finishExtraction(null);
    };

    timeoutId = window.setTimeout(() => {
      finishExtraction(captureCanvasFrame());
    }, 3200);

    pv.addEventListener('seeked', handleDecoded);
    pv.addEventListener('loadeddata', handleLoadedData);
    pv.addEventListener('error', handleFail);

    if (session.mode === 'hls' && previewHlsRef.current) {
      previewHlsStartedRef.current = true;
      previewHlsRef.current.startLoad(bucketTime);
      if (pv.readyState >= 1) {
        try {
          if (Math.abs(pv.currentTime - bucketTime) < 0.08 && pv.readyState >= 2) {
            handleDecoded();
          } else {
            pv.currentTime = bucketTime;
          }
        } catch {
          // Wait for loadeddata from startLoad
        }
      }
    } else {
      if (pv.readyState >= 1) {
        try {
          if (Math.abs(pv.currentTime - bucketTime) < 0.08 && pv.readyState >= 2) {
            handleDecoded();
          } else {
            pv.currentTime = bucketTime;
          }
        } catch {
          finishExtraction(null);
        }
      } else {
        pv.addEventListener('loadedmetadata', handleMetadata);
        pv.load();
      }
    }
  }, [session]);

  const requestHoverPreview = useCallback(
    (timeSeconds: number) => {
      const dur = durationRef.current;
      if (!session || !Number.isFinite(dur) || dur <= 0) return;

      const bucket = quantizeTime(timeSeconds, dur);
      const cached = frameCacheRef.current.get(bucket);
      if (cached) {
        if (previewDebounceTimerRef.current !== null) {
          window.clearTimeout(previewDebounceTimerRef.current);
          previewDebounceTimerRef.current = null;
        }
        pendingPreviewBucketRef.current = null;
        setHoverFrameUrl(cached);
        setHoverFrameLoading(false);
        return;
      }

      setHoverFrameLoading(true);
      if (isExtractingRef.current) {
        pendingPreviewBucketRef.current = bucket;
        return;
      }

      if (previewDebounceTimerRef.current !== null) {
        window.clearTimeout(previewDebounceTimerRef.current);
      }
      previewDebounceTimerRef.current = window.setTimeout(() => {
        previewDebounceTimerRef.current = null;
        extractFrameAt(bucket);
      }, 85);
    },
    [session, extractFrameAt]
  );

  // Timeline pointer interactions
  const computeTimelinePosition = useCallback((clientX: number, el: HTMLDivElement | null) => {
    if (!el) return { frac: 0, time: 0 };
    const rect = el.getBoundingClientRect();
    const frac = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
    const dur = durationRef.current;
    const time = dur > 0 ? frac * dur : 0;
    return { frac, time };
  }, []);

  const handleTimelinePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const { frac, time } = computeTimelinePosition(e.clientX, timelineRef.current);
      setHoverFrac(frac);
      setHoverTime(time);
      if (isScrubbing) {
        setScrubTime(time);
      }
      requestHoverPreview(time);
      scheduleHideControls();
    },
    [computeTimelinePosition, isScrubbing, requestHoverPreview, scheduleHideControls]
  );

  const handleTimelinePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !session) return;
      e.preventDefault();
      e.stopPropagation();
      const target = e.currentTarget;
      target.setPointerCapture(e.pointerId);
      const { frac, time } = computeTimelinePosition(e.clientX, target);
      setIsScrubbing(true);
      setScrubTime(time);
      setHoverFrac(frac);
      setHoverTime(time);
      requestHoverPreview(time);
    },
    [session, computeTimelinePosition, requestHoverPreview]
  );

  const handleTimelinePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isScrubbing) return;
      e.stopPropagation();
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore capture release errors
      }
      const { time } = computeTimelinePosition(e.clientX, timelineRef.current);
      setIsScrubbing(false);
      seekTo(time);
    },
    [isScrubbing, computeTimelinePosition, seekTo]
  );

  const handleTimelinePointerLeave = useCallback(() => {
    if (isScrubbing) return;
    setHoverFrac(null);
    if (previewDebounceTimerRef.current !== null) {
      window.clearTimeout(previewDebounceTimerRef.current);
      previewDebounceTimerRef.current = null;
    }
    pendingPreviewBucketRef.current = null;
    if (previewHlsRef.current) {
      previewHlsRef.current.stopLoad();
    }
  }, [isScrubbing]);

  // Mini-player scrub bar click
  const handleMiniTimelineClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.stopPropagation();
      const { time } = computeTimelinePosition(e.clientX, miniTimelineRef.current);
      seekTo(time);
    },
    [computeTimelinePosition, seekTo]
  );

  // Mini-player drag positioning
  const handleMiniDragStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!minimized || e.button !== 0) return;
      if ((e.target as HTMLElement).closest('button')) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const currentRight = miniPos ? miniPos.x : 22;
      const currentBottom = miniPos ? miniPos.y : 22;
      miniDragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origRight: currentRight,
        origBottom: currentBottom,
        moved: false,
      };
    },
    [minimized, miniPos]
  );

  const handleMiniDragMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = miniDragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      drag.moved = true;
    }
    const maxRight = Math.max(12, window.innerWidth - 396);
    const maxBottom = Math.max(12, window.innerHeight - 240);
    const nextRight = Math.max(12, Math.min(maxRight, drag.origRight - dx));
    const nextBottom = Math.max(12, Math.min(maxBottom, drag.origBottom - dy));
    setMiniPos({ x: nextRight, y: nextBottom });
  }, []);

  const handleMiniDragEnd = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!miniDragRef.current) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }
    miniDragRef.current = null;
  }, []);

  const handleViewportClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (qualityMenuOpen) {
        setQualityMenuOpen(false);
        return;
      }
      if (minimized) return;
      if ((e.target as HTMLElement).closest('[data-player-controls="true"]')) return;

      if (clickToggleTimerRef.current !== null) {
        window.clearTimeout(clickToggleTimerRef.current);
        clickToggleTimerRef.current = null;
      }
      clickToggleTimerRef.current = window.setTimeout(() => {
        clickToggleTimerRef.current = null;
        togglePlayPause();
      }, 170);
    },
    [qualityMenuOpen, minimized, togglePlayPause]
  );

  const handleViewportDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (minimized) {
        onToggleMinimized();
        return;
      }
      if ((e.target as HTMLElement).closest('[data-player-controls="true"]')) return;
      if (clickToggleTimerRef.current !== null) {
        window.clearTimeout(clickToggleTimerRef.current);
        clickToggleTimerRef.current = null;
      }
      void toggleFullscreen();
    },
    [minimized, onToggleMinimized, toggleFullscreen]
  );

  const displayTime = isScrubbing ? scrubTime : currentTime;
  const progressPct = duration > 0 ? Math.max(0, Math.min(100, (displayTime / duration) * 100)) : 0;
  const hoverPct = hoverFrac !== null ? hoverFrac * 100 : null;

  // Clamp tooltip horizontally inside timeline bounds
  const tooltipHalfW = FRAME_PREVIEW_WIDTH / 2 + 8;
  const tooltipLeftPx =
    hoverFrac !== null
      ? Math.max(
          tooltipHalfW,
          Math.min(timelineWidth - tooltipHalfW, hoverFrac * timelineWidth)
        )
      : 0;

  const containerStyle: React.CSSProperties = minimized
    ? {
        position: 'fixed',
        right: miniPos ? miniPos.x : 22,
        bottom: miniPos ? miniPos.y : 22,
        width: 380,
        aspectRatio: '16 / 9',
        zIndex: 99920,
        borderRadius: 16,
        overflow: 'hidden',
        background: '#050608',
        boxShadow: '0 20px 50px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.14)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }
    : {
        position: 'relative',
        width: '100%',
        aspectRatio: '16 / 9',
        maxHeight: isFullscreen ? '100vh' : theaterMode ? '76vh' : 'calc(100vh - 230px)',
        borderRadius: isFullscreen ? 0 : theaterMode ? 18 : 16,
        overflow: 'hidden',
        background: '#050608',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        cursor: isPlaying && !controlsVisible && !isScrubbing ? 'none' : 'default',
        userSelect: 'none',
      };

  return (
    <div
      ref={containerRef}
      className={minimized ? 'harbour-mini-player smooth-corners' : 'harbour-video-player smooth-corners'}
      style={containerStyle}
      onMouseMove={scheduleHideControls}
      onMouseLeave={() => {
        if (isPlaying && !isScrubbing && !qualityMenuOpen) {
          setControlsVisible(false);
        }
      }}
      onClick={handleViewportClick}
      onDoubleClick={handleViewportDoubleClick}
    >
      {/* Hidden offscreen video for timeline frame preview extraction */}
      <video
        ref={previewVideoRef}
        muted
        playsInline
        crossOrigin="anonymous"
        preload="metadata"
        aria-hidden="true"
        tabIndex={-1}
        style={{
          position: 'absolute',
          width: 1,
          height: 1,
          opacity: 0,
          pointerEvents: 'none',
        }}
      />

      {/* Main Video Element */}
      <video
        ref={setVideoElementRef}
        playsInline
        poster={poster || undefined}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          setHasMetadata(true);
          if (Number.isFinite(v.duration) && v.duration > 0) {
            setDuration(v.duration);
          }
          updateBuffered();
        }}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onTimeUpdate={(e) => {
          if (!isScrubbing) {
            setCurrentTime(e.currentTarget.currentTime);
          }
          updateBuffered();
        }}
        onProgress={updateBuffered}
        onPlay={() => {
          setIsPlaying(true);
          setIsBuffering(false);
          onPausePlay?.(false);
        }}
        onPause={() => {
          setIsPlaying(false);
          onPausePlay?.(true);
        }}
        onWaiting={() => setIsBuffering(true)}
        onPlaying={() => setIsBuffering(false)}
        onCanPlay={() => setIsBuffering(false)}
        onEnded={() => {
          setIsPlaying(false);
          onEnded?.();
        }}
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'contain',
          display: 'block',
          background: '#000',
        }}
      />

      {/* Initial Stream Loading Overlay */}
      {loading && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            background: 'rgba(5, 6, 8, 0.72)',
            color: '#cbd5e1',
            fontSize: 13,
            zIndex: 4,
          }}
        >
          <Loader2 size={24} className="animate-spin" />
          <span>Pre-warming stream…</span>
        </div>
      )}

      {/* Buffering Spinner (during active playback/seek) */}
      {!loading && !error && isBuffering && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
            zIndex: 3,
          }}
        >
          <div
            style={{
              width: 48,
              height: 48,
              borderRadius: 9999,
              background: 'rgba(10, 12, 20, 0.65)',
              backdropFilter: 'blur(8px)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#ffffff',
            }}
          >
            <Loader2 size={22} className="animate-spin" />
          </div>
        </div>
      )}

      {/* Seek HUD Feedback Badge */}
      {seekHud && !minimized && !loading && !error && (
        <div
          key={seekHud.id}
          style={{
            position: 'absolute',
            top: '50%',
            left: seekHud.direction === 'back' ? '20%' : '80%',
            transform: 'translate(-50%, -50%)',
            padding: '10px 16px',
            borderRadius: 9999,
            background: 'rgba(10, 12, 20, 0.78)',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            backdropFilter: 'blur(10px)',
            color: '#ffffff',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontSize: 13.5,
            fontWeight: 700,
            fontVariantNumeric: 'tabular-nums',
            pointerEvents: 'none',
            zIndex: 5,
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
          }}
        >
          {seekHud.direction === 'back' ? <Rewind size={15} /> : <FastForward size={15} />}
          <span>{seekHud.label}</span>
          <span style={{ opacity: 0.7, fontWeight: 500 }}>• {formatTime(seekHud.targetTime)}</span>
        </div>
      )}

      {/* Error Overlay */}
      {error && (
        <div
          data-player-controls="true"
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 12,
            background: 'rgba(5, 6, 8, 0.88)',
            color: '#fda29b',
            fontSize: 13,
            padding: 20,
            textAlign: 'center',
            zIndex: 6,
          }}
        >
          <div>{error}</div>
          {errorActions}
          {minimized && onCloseMiniPlayer && (
            <button
              type="button"
              onClick={onCloseMiniPlayer}
              className="harbour-player-pill-btn"
              style={{ fontSize: 12, padding: '6px 12px' }}
            >
              Close
            </button>
          )}
        </div>
      )}

      {/* MINI-PLAYER (IN-APP PiP) OVERLAY */}
      {minimized && !loading && !error && (
        <div
          data-player-controls="true"
          className="harbour-mini-overlay"
          onPointerDown={handleMiniDragStart}
          onPointerMove={handleMiniDragMove}
          onPointerUp={handleMiniDragEnd}
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            zIndex: 5,
            cursor: 'grab',
          }}
        >
          {/* Mini Top Bar */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 4,
              padding: '8px 10px',
              background: 'linear-gradient(180deg, rgba(0,0,0,0.72) 0%, rgba(0,0,0,0) 100%)',
            }}
          >
            <button
              type="button"
              title="Expand to full player"
              aria-label="Expand to full player"
              onClick={(e) => {
                e.stopPropagation();
                onToggleMinimized();
              }}
              className="harbour-player-icon-btn"
              style={{ width: 26, height: 26 }}
            >
              <Maximize2 size={14} />
            </button>
            {onCloseMiniPlayer && (
              <button
                type="button"
                title="Close mini player"
                aria-label="Close mini player"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseMiniPlayer();
                }}
                className="harbour-player-icon-btn"
                style={{ width: 26, height: 26 }}
              >
                <X size={14} />
              </button>
            )}
          </div>

          {/* Mini Center Controls */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 14,
            }}
          >
            <button
              type="button"
              title="Back 10s"
              onClick={(e) => {
                e.stopPropagation();
                seekBy(-10, '-10s');
              }}
              className="harbour-player-pill-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
            >
              -10s
            </button>
            <button
              type="button"
              title={isPlaying ? 'Pause' : 'Play'}
              onClick={(e) => {
                e.stopPropagation();
                togglePlayPause();
              }}
              className="harbour-player-icon-btn"
              style={{
                width: 40,
                height: 40,
                background: 'rgba(255, 255, 255, 0.22)',
                backdropFilter: 'blur(8px)',
              }}
            >
              {isPlaying ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
            </button>
            <button
              type="button"
              title="Forward 10s"
              onClick={(e) => {
                e.stopPropagation();
                seekBy(10, '+10s');
              }}
              className="harbour-player-pill-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
            >
              +10s
            </button>
          </div>

          {/* Mini Bottom Time & Thin Progress Bar */}
          <div
            style={{
              padding: '6px 10px 8px',
              background: 'linear-gradient(0deg, rgba(0,0,0,0.8) 0%, rgba(0,0,0,0) 100%)',
              display: 'flex',
              flexDirection: 'column',
              gap: 5,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-start',
                fontSize: 11,
                color: 'rgba(255,255,255,0.88)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              <span>
                {formatTime(displayTime)} / {formatTime(duration)}
              </span>
            </div>
            <div
              ref={miniTimelineRef}
              onClick={handleMiniTimelineClick}
              style={{
                position: 'relative',
                height: 6,
                borderRadius: 9999,
                background: 'rgba(255,255,255,0.25)',
                cursor: 'pointer',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  bottom: 0,
                  width: `${progressPct}%`,
                  background: '#60a5fa',
                  borderRadius: 9999,
                }}
              />
            </div>
          </div>
        </div>
      )}

      {/* FULL PLAYER CONTROLS OVERLAY */}
      {!minimized && !loading && !error && (
        <div
          data-player-controls="true"
          className={`harbour-player-chrome ${controlsVisible || isScrubbing || qualityMenuOpen ? 'is-visible' : ''}`}
          onMouseEnter={() => setControlsPinned(true)}
          onMouseLeave={() => setControlsPinned(false)}
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'flex-end',
            pointerEvents: 'none',
            zIndex: 5,
          }}
        >
          {/* Bottom Control Deck */}
          <div
            style={{
              padding: '28px 14px 12px',
              background:
                'linear-gradient(0deg, rgba(4, 6, 12, 0.92) 0%, rgba(4, 6, 12, 0.62) 55%, rgba(4, 6, 12, 0) 100%)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              pointerEvents: controlsVisible || isScrubbing || qualityMenuOpen ? 'auto' : 'none',
            }}
          >
            {/* Interactive Timeline with Hover Frame Preview Tooltip */}
            <div
              ref={timelineRef}
              role="slider"
              aria-label="Seek timeline"
              aria-valuemin={0}
              aria-valuemax={Math.round(duration)}
              aria-valuenow={Math.round(displayTime)}
              tabIndex={0}
              onPointerMove={handleTimelinePointerMove}
              onPointerDown={handleTimelinePointerDown}
              onPointerUp={handleTimelinePointerUp}
              onPointerCancel={handleTimelinePointerUp}
              onPointerLeave={handleTimelinePointerLeave}
              className={`harbour-timeline ${isScrubbing ? 'is-scrubbing' : ''}`}
            >
              {/* Frame Preview Tooltip */}
              {(hoverFrac !== null || isScrubbing) && duration > 0 && (
                <div
                  className="harbour-timeline-tooltip"
                  style={{
                    left: `${tooltipLeftPx}px`,
                    transform: 'translateX(-50%)',
                  }}
                >
                  <div className="harbour-timeline-thumb-box">
                    {hoverFrameUrl ? (
                      <img
                        src={hoverFrameUrl}
                        alt={`Preview at ${formatTime(isScrubbing ? scrubTime : hoverTime)}`}
                        draggable={false}
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'cover',
                          display: 'block',
                        }}
                      />
                    ) : (
                      <div
                        style={{
                          width: '100%',
                          height: '100%',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: 'rgba(255,255,255,0.72)',
                          fontSize: 11,
                          gap: 6,
                        }}
                      >
                        {hoverFrameLoading && <Loader2 size={14} className="animate-spin" />}
                      </div>
                    )}
                    {hoverFrameLoading && hoverFrameUrl && (
                      <div
                        style={{
                          position: 'absolute',
                          top: 5,
                          right: 5,
                          width: 18,
                          height: 18,
                          borderRadius: 9999,
                          background: 'rgba(0,0,0,0.65)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: '#ffffff',
                        }}
                      >
                        <Loader2 size={10} className="animate-spin" />
                      </div>
                    )}
                  </div>
                  <div className="harbour-timeline-timecode">
                    {formatTime(isScrubbing ? scrubTime : hoverTime)}
                  </div>
                </div>
              )}

              {/* Track */}
              <div className="harbour-timeline-track">
                {bufferedRanges.map((b, idx) => (
                  <div
                    key={idx}
                    style={{
                      position: 'absolute',
                      top: 0,
                      bottom: 0,
                      left: `${b.left}%`,
                      width: `${b.width}%`,
                      background: 'rgba(255, 255, 255, 0.28)',
                    }}
                  />
                ))}

                {hoverPct !== null && (
                  <div
                    style={{
                      position: 'absolute',
                      top: 0,
                      bottom: 0,
                      left: 0,
                      width: `${hoverPct}%`,
                      background: 'rgba(255, 255, 255, 0.24)',
                    }}
                  />
                )}

                <div
                  style={{
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    left: 0,
                    width: `${progressPct}%`,
                    background: 'linear-gradient(90deg, #5b7cfa 0%, #93c5fd 100%)',
                    borderRadius: 9999,
                  }}
                />
              </div>

              {/* Thumb Knob */}
              <div
                className="harbour-timeline-knob"
                style={{
                  left: `${progressPct}%`,
                }}
              />
            </div>

            {/* Main Transport, Centered Seeker & Mode Controls Row */}
            <div className="harbour-controls-row">
              {/* Left Cluster: Play/Pause, Time */}
              <div className="harbour-controls-left">
                <button
                  type="button"
                  title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
                  aria-label={isPlaying ? 'Pause' : 'Play'}
                  onClick={togglePlayPause}
                  className="harbour-player-icon-btn"
                >
                  {isPlaying ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
                </button>

                {/* Timecode */}
                <button
                  type="button"
                  title="Click to toggle remaining time"
                  onClick={() => setShowRemainingTime((v) => !v)}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'rgba(255, 255, 255, 0.92)',
                    fontSize: 12.5,
                    fontWeight: 500,
                    fontVariantNumeric: 'tabular-nums',
                    padding: '4px 6px',
                    borderRadius: 6,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {formatTime(displayTime)}
                  <span style={{ opacity: 0.55 }}> / </span>
                  <span style={{ opacity: 0.85 }}>
                    {showRemainingTime && duration > 0
                      ? `-${formatTime(Math.max(0, duration - displayTime))}`
                      : formatTime(duration)}
                  </span>
                </button>
              </div>

              {/* Center Cluster: Quick Scrub Step Strip (-15m -5m -1m -10s | +10s +1m +5m +15m) */}
              <div className="harbour-scrub-strip harbour-controls-center">
                <div className="harbour-scrub-group">
                  {SKIP_STEPS.filter((s) => s.direction === 'back').map((step) => (
                    <button
                      key={step.label}
                      type="button"
                      disabled={!session || (!hasMetadata && duration === 0)}
                      title={`Rewind ${step.shortLabel}`}
                      aria-label={`Rewind ${step.shortLabel}`}
                      onClick={() => seekBy(step.seconds, step.label)}
                      className="harbour-scrub-btn"
                    >
                      {step.label}
                    </button>
                  ))}
                </div>

                <div className="harbour-scrub-divider" aria-hidden="true" />

                <div className="harbour-scrub-group">
                  {SKIP_STEPS.filter((s) => s.direction === 'forward').map((step) => (
                    <button
                      key={step.label}
                      type="button"
                      disabled={!session || (!hasMetadata && duration === 0)}
                      title={`Forward ${step.shortLabel}`}
                      aria-label={`Forward ${step.shortLabel}`}
                      onClick={() => seekBy(step.seconds, step.label)}
                      className="harbour-scrub-btn"
                    >
                      {step.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Right Cluster: Quality, Mini Player, Theater, Fullscreen */}
              <div className="harbour-controls-right">
                {/* Quality Selector (when multi-level HLS) */}
                {qualityLevels.length > 0 && (
                  <div style={{ position: 'relative' }}>
                    <button
                      type="button"
                      title="Video quality"
                      aria-label="Video quality"
                      onClick={() => setQualityMenuOpen((v) => !v)}
                      className={`harbour-player-pill-btn ${currentQuality !== -1 ? 'is-active' : ''}`}
                      style={{ fontSize: 12, padding: '4px 9px', gap: 4 }}
                    >
                      <SlidersHorizontal size={13} />
                      <span>
                        {currentQuality === -1
                          ? 'Auto'
                          : qualityLevels.find((q) => q.index === currentQuality)?.label ?? 'Auto'}
                      </span>
                    </button>
                    {qualityMenuOpen && (
                      <div className="harbour-player-popover" style={{ right: 0 }}>
                        <div className="harbour-player-popover-title">Quality</div>
                        <button
                          type="button"
                          onClick={() => handleSelectQuality(-1)}
                          className={`harbour-player-popover-item ${currentQuality === -1 ? 'is-selected' : ''}`}
                        >
                          <span>Auto</span>
                        </button>
                        {qualityLevels.map((lvl) => (
                          <button
                            key={lvl.index}
                            type="button"
                            onClick={() => handleSelectQuality(lvl.index)}
                            className={`harbour-player-popover-item ${currentQuality === lvl.index ? 'is-selected' : ''}`}
                          >
                            <span>{lvl.label}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* In-App Mini Player */}
                <button
                  type="button"
                  title="Mini player (I)"
                  aria-label="Mini player"
                  onClick={onToggleMinimized}
                  className="harbour-player-icon-btn"
                >
                  <PictureInPicture size={17} />
                </button>

                {/* Theater Mode */}
                {!isFullscreen && (
                  <button
                    type="button"
                    title={theaterMode ? 'Default view (T)' : 'Theater mode (T)'}
                    aria-label={theaterMode ? 'Default view' : 'Theater mode'}
                    onClick={onToggleTheater}
                    className={`harbour-player-icon-btn ${theaterMode ? 'is-active' : ''}`}
                  >
                    {theaterMode ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
                  </button>
                )}

                {/* Fullscreen */}
                <button
                  type="button"
                  title={isFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
                  aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                  onClick={() => void toggleFullscreen()}
                  className="harbour-player-icon-btn"
                >
                  {isFullscreen ? <Minimize size={17} /> : <Maximize size={17} />}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
