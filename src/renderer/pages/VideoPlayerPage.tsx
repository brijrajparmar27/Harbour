import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Download,
  ExternalLink,
  Globe,
  Maximize2,
  Minimize2,
  PictureInPicture,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import type {
  DownloadSummary,
  PreviewSessionInfo,
  SiteInfo,
  VideoCard,
  VideoWatchMetadata,
} from '../../shared/ipc';
import { CustomVideoPlayer } from '../components/CustomVideoPlayer';
import { useTelemetryStore } from '../stores/telemetry-store';
import {
  isVpnBlockError,
  resolveSiteInfo,
  useAutoVpnPrompt,
  type VpnPromptRequest,
} from '../utils/vpn';

interface VideoPlayerPageProps {
  video: VideoCard;
  bookmarked: boolean;
  bookmarkedUrls?: Set<string>;
  downloadsByUrl?: Map<string, DownloadSummary>;
  sites?: SiteInfo[];
  vpnSites?: string[];
  minimized?: boolean;
  onMinimizedChange?: (minimized: boolean) => void;
  onPromptVpn?: (req: VpnPromptRequest) => void;
  onToggleBookmark: (video: VideoCard) => void;
  onDownload: (video: VideoCard) => void;
  onCancelDownload?: (download: DownloadSummary) => void;
  onSelectVideo?: (video: VideoCard) => void;
  onClose: () => void;
}

const AUTOPLAY_STORAGE_KEY = 'harbour:player:autoplay';

function readInitialAutoplay(): boolean {
  try {
    return window.localStorage.getItem(AUTOPLAY_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function getChannelInitial(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.charAt(0).toUpperCase() : 'H';
}

function useDownloadProgress(download?: DownloadSummary): {
  label: string;
  percent: number;
  indeterminate: boolean;
  isPaused: boolean;
} | null {
  const telemetry = useTelemetryStore((s) => (download ? s.jobs[download.id] : undefined));
  if (!download) return null;

  const totalSegs = telemetry?.total_segments ?? download.total_segments;
  const doneSegs = telemetry?.done_segments ?? download.commit_seq;
  const bytesDown = telemetry?.bytes_downloaded ?? download.commit_byte_offset;

  let percent = 0;
  if (telemetry !== undefined) {
    percent = telemetry.percent;
  } else if (totalSegs > 0) {
    percent = (doneSegs / totalSegs) * 100;
  } else if (download.total_bytes > 0) {
    percent = (bytesDown / download.total_bytes) * 100;
  }

  const indeterminate = percent < 0;
  const clampedPct = indeterminate ? 0 : Math.max(0, Math.min(100, percent));
  const isPaused = download.state === 'paused';

  const label = isPaused
    ? `Paused ${Math.round(clampedPct)}%`
    : download.state === 'queued'
      ? 'Queued'
      : download.state === 'resolving'
        ? 'Resolving'
        : download.state === 'remuxing'
          ? 'Remuxing'
          : indeterminate
            ? 'Downloading'
            : `${Math.round(clampedPct)}%`;

  return { label, percent: clampedPct, indeterminate, isPaused };
}

function MainDownloadButton({
  video,
  download,
  onDownload,
  onCancelDownload,
}: {
  video: VideoCard;
  download?: DownloadSummary;
  onDownload: (video: VideoCard) => void;
  onCancelDownload?: (download: DownloadSummary) => void;
}): React.ReactElement {
  const progress = useDownloadProgress(download);

  if (!download || download.state === 'cancelled') {
    return (
      <button
        type="button"
        onClick={() => onDownload(video)}
        className="btn-base btn-outline"
        style={{ height: 36, padding: '0 14px', fontSize: 13, borderRadius: 9999 }}
      >
        <Download size={14} />
        <span>Download</span>
      </button>
    );
  }

  if (download.state === 'completed') {
    return (
      <span
        title="Downloaded"
        className="pill-base pill-success"
        style={{ height: 36, padding: '0 14px', fontSize: 13, fontWeight: 600 }}
      >
        <Check size={14} />
        <span>Downloaded</span>
      </span>
    );
  }

  if (download.state === 'failed') {
    return (
      <button
        type="button"
        title={download.error_message || 'Download failed — click to retry'}
        onClick={() => onDownload(video)}
        className="pill-base pill-error"
        style={{
          height: 36,
          padding: '0 14px',
          fontSize: 13,
          fontWeight: 600,
          border: 'none',
          cursor: 'pointer',
        }}
      >
        <RotateCcw size={14} />
        <span>Retry Download</span>
      </button>
    );
  }

  const label = progress?.label ?? 'Downloading';
  const clampedPct = progress?.percent ?? 0;
  const indeterminate = progress?.indeterminate ?? true;
  const isPaused = progress?.isPaused ?? false;

  return (
    <button
      type="button"
      title={`Download: ${label} — click to cancel`}
      onClick={() => onCancelDownload?.(download)}
      className={`pill-base ${isPaused ? 'pill-warning' : 'pill-info'}`}
      style={{
        position: 'relative',
        height: 36,
        padding: '0 14px',
        fontSize: 13,
        fontWeight: 600,
        border: 'none',
        fontVariantNumeric: 'tabular-nums',
        overflow: 'hidden',
        cursor: onCancelDownload ? 'pointer' : 'default',
      }}
    >
      {!indeterminate && clampedPct > 0 && (
        <span
          style={{
            position: 'absolute',
            inset: 0,
            transform: `scaleX(${clampedPct / 100})`,
            transformOrigin: 'left',
            background: isPaused ? 'rgba(217, 119, 6, 0.22)' : 'rgba(63, 91, 221, 0.22)',
            transition: 'transform 150ms linear',
            pointerEvents: 'none',
          }}
        />
      )}
      <Download size={14} style={{ position: 'relative', zIndex: 1 }} />
      <span style={{ position: 'relative', zIndex: 1 }}>{label}</span>
    </button>
  );
}

const SuggestedVideoRow = React.memo(function SuggestedVideoRow({
  item,
  bookmarked,
  download,
  onSelect,
  onToggleBookmark,
  onDownload,
  onCancelDownload,
}: {
  item: VideoCard;
  bookmarked: boolean;
  download?: DownloadSummary;
  onSelect: (video: VideoCard) => void;
  onToggleBookmark: (video: VideoCard) => void;
  onDownload: (video: VideoCard) => void;
  onCancelDownload?: (download: DownloadSummary) => void;
}): React.ReactElement {
  const progress = useDownloadProgress(download);
  const subtitleLeft = item.author || item.site_name;
  const metaParts: string[] = [];
  if (item.views) metaParts.push(`${item.views} views`);
  if (item.date) metaParts.push(item.date);

  const hasActiveDownload =
    download && download.state !== 'cancelled' && download.state !== 'completed';

  return (
    <article
      data-suggested-card="true"
      onClick={() => onSelect(item)}
      className="yt-suggested-card"
    >
      <div
        style={{
          position: 'relative',
          width: 168,
          aspectRatio: '16 / 9',
          borderRadius: 10,
          overflow: 'hidden',
          background: 'var(--surface-media)',
          flexShrink: 0,
        }}
      >
        {item.thumbnail ? (
          <img
            src={item.thumbnail}
            alt={item.title}
            loading="lazy"
            decoding="async"
            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
          />
        ) : (
          <div
            style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--text-muted)',
              fontSize: 11,
            }}
          >
            No Preview
          </div>
        )}
        {item.duration && (
          <span
            style={{
              position: 'absolute',
              bottom: 5,
              right: 5,
              padding: '2px 6px',
              borderRadius: 6,
              background: 'rgba(11, 11, 15, 0.86)',
              color: '#ffffff',
              fontSize: 11,
              fontWeight: 600,
              lineHeight: 1.2,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {item.duration}
          </span>
        )}
      </div>

      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
          paddingRight: 4,
        }}
      >
        <div
          title={item.title}
          style={{
            fontSize: 13.5,
            fontWeight: 600,
            color: 'var(--text-primary)',
            lineHeight: 1.32,
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {item.title}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 12,
            color: 'var(--text-secondary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{subtitleLeft}</span>
          {item.code && (
            <span
              className="pill-base pill-info"
              style={{ padding: '1px 6px', fontSize: 10.5, fontWeight: 600 }}
            >
              {item.code}
            </span>
          )}
        </div>

        {metaParts.length > 0 && (
          <div
            style={{
              fontSize: 11.5,
              color: 'var(--text-muted)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {metaParts.join(' • ')}
          </div>
        )}

        <div
          className={`yt-suggested-actions ${bookmarked || hasActiveDownload || download?.state === 'completed' ? 'is-active' : ''}`}
          style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}
        >
          <button
            type="button"
            title={bookmarked ? 'Remove bookmark' : 'Bookmark'}
            aria-label={bookmarked ? 'Remove bookmark' : 'Bookmark'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleBookmark(item);
            }}
            className={bookmarked ? 'pill-base pill-warning' : 'btn-base btn-outline'}
            style={{
              height: 24,
              width: 24,
              padding: 0,
              borderRadius: 9999,
              border: bookmarked ? 'none' : undefined,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <Bookmark size={11} fill={bookmarked ? 'currentColor' : 'none'} />
          </button>

          {!download || download.state === 'cancelled' ? (
            <button
              type="button"
              title="Download"
              aria-label="Download"
              onClick={(e) => {
                e.stopPropagation();
                onDownload(item);
              }}
              className="btn-base btn-outline"
              style={{
                height: 24,
                width: 24,
                padding: 0,
                borderRadius: 9999,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Download size={11} />
            </button>
          ) : download.state === 'completed' ? (
            <span
              className="pill-base pill-success"
              style={{ padding: '2px 7px', fontSize: 10.5, fontWeight: 600 }}
            >
              <Check size={10} />
              <span>Done</span>
            </span>
          ) : download.state === 'failed' ? (
            <button
              type="button"
              title={download.error_message || 'Retry download'}
              onClick={(e) => {
                e.stopPropagation();
                onDownload(item);
              }}
              className="pill-base pill-error"
              style={{ padding: '2px 7px', fontSize: 10.5, fontWeight: 600, border: 'none', cursor: 'pointer' }}
            >
              <RotateCcw size={10} />
              <span>Retry</span>
            </button>
          ) : (
            <button
              type="button"
              title="Click to cancel download"
              onClick={(e) => {
                e.stopPropagation();
                onCancelDownload?.(download);
              }}
              className={`pill-base ${progress?.isPaused ? 'pill-warning' : 'pill-info'}`}
              style={{
                padding: '2px 7px',
                fontSize: 10.5,
                fontWeight: 600,
                border: 'none',
                cursor: onCancelDownload ? 'pointer' : 'default',
              }}
            >
              <span>{progress?.label ?? 'Downloading'}</span>
            </button>
          )}
        </div>
      </div>
    </article>
  );
});

function SuggestedSkeletonList(): React.ReactElement {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {Array.from({ length: 7 }).map((_, idx) => (
        <div key={idx} style={{ display: 'flex', gap: 10, padding: 6 }}>
          <div
            className="yt-skeleton"
            style={{ width: 168, aspectRatio: '16 / 9', borderRadius: 10, flexShrink: 0 }}
          />
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 2 }}>
            <div className="yt-skeleton" style={{ height: 14, width: '92%', borderRadius: 6 }} />
            <div className="yt-skeleton" style={{ height: 14, width: '68%', borderRadius: 6 }} />
            <div className="yt-skeleton" style={{ height: 11, width: '48%', borderRadius: 6 }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function WatchDescriptionBox({
  video,
  metadata,
}: {
  video: VideoCard;
  metadata?: VideoWatchMetadata;
}): React.ReactElement {
  const [expanded, setExpanded] = useState(false);

  const views = metadata?.views || video.views;
  const duration = metadata?.duration || video.duration;
  const dateStr = metadata?.release_date || video.date;
  const code = metadata?.code || video.code;
  const actresses = metadata?.actress ?? [];
  const tags = metadata?.tags?.length ? metadata.tags : video.tags ?? [];
  const studio = metadata?.studio;
  const director = metadata?.director;
  const series = metadata?.series;

  const summaryBits: string[] = [];
  if (views) summaryBits.push(`${views} views`);
  if (dateStr) summaryBits.push(dateStr);
  if (duration) summaryBits.push(duration);
  if (code) summaryBits.push(code);
  if (summaryBits.length === 0) summaryBits.push(video.site_name);

  const hasDetails =
    actresses.length > 0 ||
    tags.length > 0 ||
    Boolean(studio || director || series);

  const visibleTags = expanded ? tags : tags.slice(0, 8);
  const canExpand = tags.length > 8 || actresses.length > 6 || Boolean(studio || director || series);

  return (
    <div
      className="card-inset"
      style={{
        padding: '12px 14px',
        borderRadius: 14,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
        }}
      >
        <div
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: 'var(--text-primary)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <span>{summaryBits.join('  •  ')}</span>
        </div>

        {canExpand && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            style={{
              background: 'transparent',
              border: 'none',
              padding: '2px 6px',
              color: 'var(--text-secondary)',
              fontSize: 12.5,
              fontWeight: 600,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <span>{expanded ? 'Show less' : 'Show more'}</span>
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        )}
      </div>

      {actresses.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginRight: 2 }}>
            Cast:
          </span>
          {(expanded ? actresses : actresses.slice(0, 6)).map((name) => (
            <span
              key={name}
              className="pill-base pill-info"
              style={{ fontSize: 11.5, padding: '2px 9px' }}
            >
              {name}
            </span>
          ))}
        </div>
      )}

      {expanded && (studio || director || series) && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 14,
            fontSize: 12.5,
            color: 'var(--text-secondary)',
          }}
        >
          {studio && (
            <span>
              <strong style={{ color: 'var(--text-primary)' }}>Studio:</strong> {studio}
            </span>
          )}
          {director && (
            <span>
              <strong style={{ color: 'var(--text-primary)' }}>Director:</strong> {director}
            </span>
          )}
          {series && (
            <span>
              <strong style={{ color: 'var(--text-primary)' }}>Series:</strong> {series}
            </span>
          )}
        </div>
      )}

      {visibleTags.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {visibleTags.map((tag) => (
            <span
              key={tag}
              className="pill-base pill-light"
              style={{ fontSize: 11.5, padding: '2px 9px' }}
            >
              #{tag}
            </span>
          ))}
          {!expanded && tags.length > 8 && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="pill-base pill-light"
              style={{ fontSize: 11.5, padding: '2px 9px', border: 'none', cursor: 'pointer' }}
            >
              +{tags.length - 8} more
            </button>
          )}
        </div>
      )}

      {!hasDetails && (
        <div
          style={{
            fontSize: 12,
            color: 'var(--text-muted)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {video.url}
        </div>
      )}
    </div>
  );
}

export function VideoPlayerPage({
  video,
  bookmarked,
  bookmarkedUrls,
  downloadsByUrl,
  sites = [],
  vpnSites = [],
  minimized = false,
  onMinimizedChange,
  onPromptVpn,
  onToggleBookmark,
  onDownload,
  onCancelDownload,
  onSelectVideo,
  onClose,
}: VideoPlayerPageProps): React.ReactElement {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<PreviewSessionInfo | null>(null);
  const handedOffRef = useRef(false);

  const [session, setSession] = useState<PreviewSessionInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [externalNotice, setExternalNotice] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const [suggestedItems, setSuggestedItems] = useState<VideoCard[]>([]);
  const [watchMeta, setWatchMeta] = useState<VideoWatchMetadata | undefined>(undefined);
  const [suggestedLoading, setSuggestedLoading] = useState(true);
  const [suggestedError, setSuggestedError] = useState<string | null>(null);
  const [suggestedRetryNonce, setSuggestedRetryNonce] = useState(0);
  const [suggestedForceRefresh, setSuggestedForceRefresh] = useState(false);

  const [theaterMode, setTheaterMode] = useState(false);
  const [autoplay, setAutoplay] = useState<boolean>(readInitialAutoplay);
  const [navHistory, setNavHistory] = useState<VideoCard[]>([]);

  const resolvedSite = useMemo(
    () => resolveSiteInfo(video.site_name || video.url, sites),
    [video.site_name, video.url, sites]
  );

  useAutoVpnPrompt({
    enabled: Boolean(error),
    error,
    errorSignature: `${video.url}:${retryNonce}`,
    siteKey: resolvedSite.siteKey,
    siteName: resolvedSite.siteName,
    vpnSites,
    onPromptVpn,
    onRetry: () => {
      setRetryNonce((n) => n + 1);
      setSuggestedRetryNonce((n) => n + 1);
    },
  });

  // Reset scroll to top when switching videos
  useEffect(() => {
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [video.url]);

  // Start stream preview session
  useEffect(() => {
    let cancelled = false;
    handedOffRef.current = false;
    setSession(null);
    setLoading(true);
    setError(null);
    setExternalNotice(null);

    void window.api
      .startPreview({ url: video.url })
      .then((info) => {
        if (cancelled) {
          if (!handedOffRef.current) {
            void window.api.stopPreview(info.token);
          }
          return;
        }
        sessionRef.current = info;
        setSession(info);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      const current = sessionRef.current;
      sessionRef.current = null;

      const el = videoRef.current;
      if (el) {
        el.pause();
        el.removeAttribute('src');
        el.src = '';
        el.load();
      }

      // Critical: if handed off to external player, leave proxy alive for 180s sliding TTL
      if (current && !handedOffRef.current) {
        void window.api.stopPreview(current.token);
      }
    };
  }, [video.url, retryNonce]);

  // Fetch suggested videos and watch metadata
  useEffect(() => {
    let cancelled = false;
    setSuggestedItems([]);
    setWatchMeta(undefined);
    setSuggestedLoading(true);
    setSuggestedError(null);

    void window.api
      .getSuggestedVideos({ url: video.url, forceRefresh: suggestedForceRefresh })
      .then((res) => {
        if (cancelled) return;
        setSuggestedItems(res.items ?? []);
        setWatchMeta(res.metadata);
        setSuggestedLoading(false);
        setSuggestedForceRefresh(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setSuggestedError(err instanceof Error ? err.message : String(err));
        setSuggestedLoading(false);
        setSuggestedForceRefresh(false);
      });

    return () => {
      cancelled = true;
    };
  }, [video.url, suggestedRetryNonce, suggestedForceRefresh]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented || document.fullscreenElement || minimized) return;
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, minimized]);

  const handleOpenExternal = async () => {
    if (!session) return;
    handedOffRef.current = true;
    const el = videoRef.current;
    if (el) el.pause();

    const res = await window.api.openExternalPlayer(session.url);
    if (res.ok) {
      setExternalNotice(`Opened in ${res.player ?? 'external player'}`);
    } else {
      handedOffRef.current = false;
      setExternalNotice(res.error ?? 'Failed to launch external player.');
    }
  };

  const handlePausePlay = useCallback((paused: boolean) => {
    const token = sessionRef.current?.token;
    if (token) {
      void window.api.setPreviewQos({ token, paused });
    }
  }, []);

  const handleSelectSuggested = useCallback(
    (nextVideo: VideoCard) => {
      if (!onSelectVideo || nextVideo.url === video.url) return;
      setNavHistory((prev) => [...prev.slice(-19), video]);
      onSelectVideo(nextVideo);
    },
    [onSelectVideo, video]
  );

  const handleGoPreviousVideo = useCallback(() => {
    if (!onSelectVideo || navHistory.length === 0) return;
    const prevVideo = navHistory[navHistory.length - 1];
    setNavHistory((prev) => prev.slice(0, -1));
    onSelectVideo(prevVideo);
  }, [navHistory, onSelectVideo]);

  const handleToggleAutoplay = useCallback(() => {
    setAutoplay((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(AUTOPLAY_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  }, []);

  const handleVideoEnded = useCallback(() => {
    if (autoplay && suggestedItems.length > 0 && onSelectVideo) {
      handleSelectSuggested(suggestedItems[0]);
    }
  }, [autoplay, handleSelectSuggested, onSelectVideo, suggestedItems]);

  const mainDownload = downloadsByUrl?.get(video.url);
  const displayTitle = watchMeta?.title || video.title;
  const channelName = watchMeta?.author || video.author || video.site_name;
  const channelInitial = getChannelInitial(channelName);
  const displayCode = watchMeta?.code || video.code;

  const errorActionsNode = (
    <>
      {isVpnBlockError(error) &&
        onPromptVpn &&
        resolvedSite.siteKey &&
        !vpnSites.includes(resolvedSite.siteKey) && (
          <button
            type="button"
            onClick={() =>
              onPromptVpn({
                siteKey: resolvedSite.siteKey,
                siteName: resolvedSite.siteName,
                onRetry: () => setRetryNonce((n) => n + 1),
              })
            }
            className="btn-base btn-primary"
            style={{ height: 38, padding: '0 16px', fontSize: 13 }}
          >
            <Globe size={14} />
            <span>Connect VPN &amp; Retry</span>
          </button>
        )}
      {session && (
        <button
          type="button"
          onClick={() => void handleOpenExternal()}
          className="btn-base btn-primary"
          style={{ height: 38, padding: '0 16px', fontSize: 13 }}
        >
          <ExternalLink size={14} />
          <span>Open in External Player</span>
        </button>
      )}
    </>
  );

  const renderPlayerBox = () => (
    <CustomVideoPlayer
      session={session}
      title={displayTitle}
      artist={channelName}
      poster={watchMeta?.thumbnail || video.thumbnail}
      loading={loading}
      error={error}
      theaterMode={theaterMode}
      onToggleTheater={() => setTheaterMode((v) => !v)}
      minimized={minimized}
      onToggleMinimized={() => onMinimizedChange?.(!minimized)}
      onCloseMiniPlayer={onClose}
      onPausePlay={handlePausePlay}
      onEnded={handleVideoEnded}
      onError={setError}
      errorActions={errorActionsNode}
      videoRefExternal={videoRef}
    />
  );

  const renderPrimaryInfo = () => (
    <>
      <div>
        <h1
          style={{
            margin: 0,
            fontSize: 19,
            fontWeight: 700,
            lineHeight: 1.32,
            color: 'var(--text-primary)',
          }}
        >
          {displayCode && (
            <span
              className="pill-base pill-info"
              style={{
                padding: '2px 8px',
                marginRight: 8,
                fontSize: 12,
                fontWeight: 700,
                verticalAlign: 'middle',
              }}
            >
              {displayCode}
            </span>
          )}
          <span>{displayTitle}</span>
        </h1>
      </div>

      {/* YouTube Channel & Pill Action Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <div
            style={{
              width: 38,
              height: 38,
              borderRadius: 9999,
              background: 'var(--accent-cobalt)',
              color: '#ffffff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 15,
              fontWeight: 700,
              flexShrink: 0,
            }}
          >
            {channelInitial}
          </div>
          <div style={{ minWidth: 0 }}>
            <div
              style={{
                fontSize: 14.5,
                fontWeight: 600,
                color: 'var(--text-primary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {channelName}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              {video.site_name}
              {watchMeta?.views || video.views ? ` • ${watchMeta?.views || video.views} views` : ''}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {externalNotice && (
            <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{externalNotice}</span>
          )}

          <button
            type="button"
            onClick={() => onToggleBookmark(video)}
            className={bookmarked ? 'pill-base pill-warning' : 'btn-base btn-outline'}
            style={{
              height: 36,
              padding: '0 14px',
              fontSize: 13,
              borderRadius: 9999,
              border: bookmarked ? 'none' : undefined,
              cursor: 'pointer',
            }}
          >
            <Bookmark size={14} fill={bookmarked ? 'currentColor' : 'none'} />
            <span>{bookmarked ? 'Bookmarked' : 'Bookmark'}</span>
          </button>

          <MainDownloadButton
            video={video}
            download={mainDownload}
            onDownload={onDownload}
            onCancelDownload={onCancelDownload}
          />

          <button
            type="button"
            disabled={!session}
            onClick={() => void handleOpenExternal()}
            className="btn-base btn-primary"
            style={{ height: 36, padding: '0 16px', fontSize: 13, borderRadius: 9999 }}
          >
            <ExternalLink size={14} />
            <span>External</span>
          </button>
        </div>
      </div>

      <WatchDescriptionBox video={video} metadata={watchMeta} />
    </>
  );

  const renderSuggestedRail = () => (
    <aside className="yt-secondary-col" aria-label="Suggested videos">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '2px 6px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span
            className="font-heading"
            style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}
          >
            Up next
          </span>
          {!suggestedLoading && suggestedItems.length > 0 && (
            <span className="pill-base pill-light" style={{ fontSize: 11.5, padding: '2px 8px' }}>
              {suggestedItems.length}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {onSelectVideo && (
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                fontWeight: 600,
                color: 'var(--text-secondary)',
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              <span>Autoplay</span>
              <button
                type="button"
                role="switch"
                aria-checked={autoplay}
                aria-label="Toggle autoplay"
                onClick={handleToggleAutoplay}
                className={autoplay ? 'switch-track-on' : 'switch-track-off'}
                style={{
                  position: 'relative',
                  width: 34,
                  height: 20,
                  borderRadius: 9999,
                  border: 'none',
                  padding: 2,
                  cursor: 'pointer',
                  backgroundColor: autoplay ? 'var(--switch-on-bg)' : 'var(--switch-off-bg)',
                  transition: 'background-color 150ms ease-out',
                }}
              >
                <span
                  style={{
                    display: 'block',
                    width: 16,
                    height: 16,
                    borderRadius: 9999,
                    backgroundColor: autoplay ? 'var(--switch-thumb-on)' : '#ffffff',
                    transform: autoplay ? 'translateX(14px)' : 'translateX(0)',
                    transition: 'transform 150ms ease-out',
                  }}
                />
              </button>
            </label>
          )}

          <button
            type="button"
            title="Refresh suggested videos"
            aria-label="Refresh suggested videos"
            disabled={suggestedLoading}
            onClick={() => {
              setSuggestedForceRefresh(true);
              setSuggestedRetryNonce((n) => n + 1);
            }}
            className="btn-base btn-ghost"
            style={{ width: 28, height: 28, padding: 0, borderRadius: 9999 }}
          >
            <RefreshCw size={13} className={suggestedLoading ? 'animate-spin' : undefined} />
          </button>
        </div>
      </div>

      {suggestedLoading ? (
        <SuggestedSkeletonList />
      ) : suggestedError ? (
        <div
          className="card-inset"
          style={{
            padding: 16,
            borderRadius: 14,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: 10,
            fontSize: 12.5,
            color: 'var(--text-secondary)',
          }}
        >
          <div style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
            Couldn&apos;t load suggested videos
          </div>
          <div style={{ wordBreak: 'break-word' }}>{suggestedError}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {isVpnBlockError(suggestedError) &&
              onPromptVpn &&
              resolvedSite.siteKey &&
              !vpnSites.includes(resolvedSite.siteKey) && (
                <button
                  type="button"
                  onClick={() =>
                    onPromptVpn({
                      siteKey: resolvedSite.siteKey,
                      siteName: resolvedSite.siteName,
                      onRetry: () => setSuggestedRetryNonce((n) => n + 1),
                    })
                  }
                  className="btn-base btn-primary"
                  style={{ height: 32, padding: '0 12px', fontSize: 12, borderRadius: 9999 }}
                >
                  <Globe size={13} />
                  <span>Connect VPN &amp; Retry</span>
                </button>
              )}
            <button
              type="button"
              onClick={() => {
                setSuggestedForceRefresh(true);
                setSuggestedRetryNonce((n) => n + 1);
              }}
              className="btn-base btn-outline"
              style={{ height: 32, padding: '0 12px', fontSize: 12, borderRadius: 9999 }}
            >
              <RefreshCw size={12} />
              <span>Retry</span>
            </button>
          </div>
        </div>
      ) : suggestedItems.length === 0 ? (
        <div
          className="card-inset"
          style={{
            padding: 16,
            borderRadius: 14,
            fontSize: 12.5,
            color: 'var(--text-muted)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <span>No suggested videos found.</span>
          <button
            type="button"
            onClick={() => {
              setSuggestedForceRefresh(true);
              setSuggestedRetryNonce((n) => n + 1);
            }}
            className="btn-base btn-outline"
            style={{ height: 28, padding: '0 10px', fontSize: 12, borderRadius: 9999 }}
          >
            Retry
          </button>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {suggestedItems.map((item) => (
            <SuggestedVideoRow
              key={item.url}
              item={item}
              bookmarked={Boolean(bookmarkedUrls?.has(item.url))}
              download={downloadsByUrl?.get(item.url)}
              onSelect={handleSelectSuggested}
              onToggleBookmark={onToggleBookmark}
              onDownload={onDownload}
              onCancelDownload={onCancelDownload}
            />
          ))}
        </div>
      )}
    </aside>
  );

  return (
    <div
      style={
        minimized
          ? undefined
          : {
              flex: 1,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }
      }
    >
      {/* Top Bar */}
      {!minimized && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <button
              type="button"
              onClick={onClose}
              className="btn-base btn-outline"
              style={{ height: 34, padding: '0 14px', fontSize: 13, borderRadius: 9999, flexShrink: 0 }}
            >
              <ArrowLeft size={15} />
              <span>Back</span>
            </button>

            {navHistory.length > 0 && onSelectVideo && (
              <button
                type="button"
                onClick={handleGoPreviousVideo}
                className="btn-base btn-ghost"
                style={{ height: 34, padding: '0 12px', fontSize: 12.5, borderRadius: 9999, flexShrink: 0 }}
                title="Previous video"
              >
                <ChevronLeft size={14} />
                <span>Previous</span>
              </button>
            )}

            <span className="pill-base pill-light" style={{ fontSize: 12, flexShrink: 0 }}>
              {video.site_name}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            {onMinimizedChange && (
              <button
                type="button"
                onClick={() => onMinimizedChange(true)}
                className="btn-base btn-ghost"
                style={{ height: 34, padding: '0 12px', fontSize: 12.5, borderRadius: 9999, flexShrink: 0 }}
                title="Minimize to mini player (I)"
              >
                <PictureInPicture size={14} />
                <span>Mini player</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setTheaterMode((v) => !v)}
              className="btn-base btn-ghost"
              style={{ height: 34, padding: '0 12px', fontSize: 12.5, borderRadius: 9999, flexShrink: 0 }}
              title={theaterMode ? 'Default view (T)' : 'Theater mode (T)'}
            >
              {theaterMode ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              <span>{theaterMode ? 'Default view' : 'Theater'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Scrollable YouTube Watch Layout (stable grid preserves player instance across Theater/Mini modes) */}
      <div ref={scrollContainerRef} className={minimized ? undefined : 'yt-watch-scroll'}>
        <div className={minimized ? undefined : theaterMode ? 'yt-watch-grid is-theater' : 'yt-watch-grid'}>
          <div className={minimized ? undefined : 'yt-player-slot'}>
            {renderPlayerBox()}
          </div>
          {!minimized && (
            <div className="yt-primary-info-slot">
              {renderPrimaryInfo()}
            </div>
          )}
          {!minimized && (
            <div className="yt-suggested-slot">
              {renderSuggestedRail()}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
