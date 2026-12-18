import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, Check, Download, RotateCcw } from 'lucide-react';
import type { DownloadSummary, VideoCard as VideoCardData } from '../../shared/ipc';
import { useTelemetryStore } from '../stores/telemetry-store';

interface VideoCardProps {
  item: VideoCardData;
  bookmarked: boolean;
  showPlatform?: boolean;
  download?: DownloadSummary;
  onToggleBookmark: (item: VideoCardData) => void;
  onOpen: (item: VideoCardData) => void;
  onDownload?: (item: VideoCardData) => void;
  onCancelDownload?: (download: DownloadSummary) => void;
}

const ESCAPE_REGEXP_CHARS = /[.*+?^${}()|[\]\\]/g;
const MULTI_SPACE_RE = /\s{2,}/g;
const CODE_PATTERN_CACHE = new Map<string, RegExp>();

function getCodePattern(code: string): RegExp {
  const key = code.toLowerCase();
  let pattern = CODE_PATTERN_CACHE.get(key);
  if (!pattern) {
    if (CODE_PATTERN_CACHE.size >= 500) {
      CODE_PATTERN_CACHE.clear();
    }
    const escaped = code.replace(ESCAPE_REGEXP_CHARS, '\\$&');
    pattern = new RegExp(`(?:^|\\s)[\\[\\(]?${escaped}[\\]\\)]?(?:\\s*[-:|]?\\s*|\\s+|$)`, 'gi');
    CODE_PATTERN_CACHE.set(key, pattern);
  }
  pattern.lastIndex = 0;
  return pattern;
}

function stripCodeFromTitle(title: string, code?: string): string {
  if (!code) return title;
  const cleaned = title.replace(getCodePattern(code), ' ').replace(MULTI_SPACE_RE, ' ').trim();
  return cleaned || title;
}

export const VideoCard = React.memo(function VideoCard({
  item,
  bookmarked,
  showPlatform = false,
  download,
  onToggleBookmark,
  onOpen,
  onDownload,
  onCancelDownload,
}: VideoCardProps): React.ReactElement {
  const telemetry = useTelemetryStore((s) => (download ? s.jobs[download.id] : undefined));
  const displayTitle = useMemo(
    () => stripCodeFromTitle(item.title, item.code),
    [item.title, item.code]
  );
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [imgState, setImgState] = useState<{ loaded: boolean; animate: boolean }>({
    loaded: true,
    animate: false,
  });

  useLayoutEffect(() => {
    const el = imgRef.current;
    if (!item.thumbnail) {
      setImgState((prev) => (!prev.loaded || prev.animate ? { loaded: true, animate: false } : prev));
      return;
    }
    if (el && el.complete && el.naturalWidth > 0) {
      setImgState((prev) => (!prev.loaded || prev.animate ? { loaded: true, animate: false } : prev));
    } else {
      setImgState((prev) => (prev.loaded || !prev.animate ? { loaded: false, animate: true } : prev));
    }
  }, [item.thumbnail]);

  const renderDownloadControl = () => {
    if (!onDownload) return null;

    if (!download || download.state === 'cancelled') {
      return (
        <button
          type="button"
          aria-label="Download video"
          title="Download"
          onClick={(e) => {
            e.stopPropagation();
            onDownload(item);
          }}
          className="btn-base btn-outline"
          style={{
            width: 30,
            height: 30,
            padding: 0,
            borderRadius: 9999,
            flexShrink: 0,
          }}
        >
          <Download size={13} />
        </button>
      );
    }

    if (download.state === 'completed') {
      return (
        <span
          title="Downloaded"
          className="pill-base pill-success"
          style={{ padding: '4px 10px', fontWeight: 600, flexShrink: 0 }}
        >
          <Check size={11} />
          <span>Done</span>
        </span>
      );
    }

    if (download.state === 'failed') {
      return (
        <button
          type="button"
          title={download.error_message || 'Download failed — click to retry'}
          onClick={(e) => {
            e.stopPropagation();
            onDownload(item);
          }}
          className="pill-base pill-error"
          style={{
            padding: '4px 10px',
            border: 'none',
            fontWeight: 600,
            cursor: 'pointer',
            flexShrink: 0,
          }}
        >
          <RotateCcw size={11} />
          <span>Retry</span>
        </button>
      );
    }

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

    const label =
      download.state === 'paused'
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

    const isPaused = download.state === 'paused';

    return (
      <button
        type="button"
        title={`Download: ${label} — click to cancel`}
        onClick={(e) => {
          e.stopPropagation();
          onCancelDownload?.(download);
        }}
        className={`pill-base ${isPaused ? 'pill-warning' : 'pill-info'}`}
        style={{
          position: 'relative',
          padding: '4px 10px',
          border: 'none',
          fontWeight: 600,
          fontVariantNumeric: 'tabular-nums',
          overflow: 'hidden',
          cursor: onCancelDownload ? 'pointer' : 'default',
          flexShrink: 0,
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
        <Download size={11} style={{ position: 'relative', zIndex: 1 }} />
        <span style={{ position: 'relative', zIndex: 1 }}>{label}</span>
      </button>
    );
  };

  return (
    <article
      data-video-card="true"
      onClick={() => onOpen(item)}
      className="card-theme smooth-corners"
      style={{
        display: 'flex',
        flexDirection: 'column',
        padding: 10,
        borderRadius: 24,
        cursor: 'pointer',
        transition: 'border-color 150ms ease-out',
      }}
    >
      <div
        style={{
          position: 'relative',
          width: '100%',
          aspectRatio: '16 / 9',
          borderRadius: 14,
          background: 'rgba(11, 11, 15, 0.14)',
          overflow: 'hidden',
        }}
      >
        {item.thumbnail ? (
          <img
            ref={imgRef}
            src={item.thumbnail}
            alt={item.title}
            loading="lazy"
            decoding="async"
            onLoad={() => setImgState((prev) => (prev.loaded ? prev : { ...prev, loaded: true }))}
            onError={() => setImgState((prev) => (prev.loaded ? prev : { ...prev, loaded: true }))}
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              display: 'block',
              opacity: imgState.loaded ? 1 : 0,
              transition: imgState.animate ? 'opacity 180ms ease-out' : 'none',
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
              color: 'var(--text-muted)',
              fontSize: 12,
              fontWeight: 500,
            }}
          >
            No Preview
          </div>
        )}

        {item.duration && (
          <span
            style={{
              position: 'absolute',
              bottom: 8,
              right: 8,
              padding: '3px 8px',
              borderRadius: 9999,
              background: 'rgba(11, 11, 15, 0.84)',
              color: '#ffffff',
              fontSize: 11,
              fontWeight: 600,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {item.duration}
          </span>
        )}
      </div>

      <div style={{ padding: '10px 6px 4px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div
          title={item.title}
          style={{
            fontSize: 13.5,
            fontWeight: 600,
            color: 'var(--text-primary)',
            lineHeight: 1.38,
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            height: 38,
          }}
        >
          {item.code && (
            <span
              className="pill-base pill-info"
              style={{
                padding: '1px 7px',
                marginRight: 6,
                fontSize: 11,
                fontWeight: 600,
                verticalAlign: 'middle',
              }}
            >
              {item.code}
            </span>
          )}
          <span>{displayTitle}</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 30 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {showPlatform && item.site_name && (
              <span
                className="pill-base pill-light"
                style={{
                  fontSize: 11,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {item.site_name}
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {renderDownloadControl()}
            <button
              type="button"
              aria-label={bookmarked ? 'Remove bookmark' : 'Add bookmark'}
              title={bookmarked ? 'Remove bookmark' : 'Add bookmark'}
              onClick={(e) => {
                e.stopPropagation();
                onToggleBookmark(item);
              }}
              className={bookmarked ? 'pill-base pill-warning' : 'btn-base btn-outline'}
              style={{
                width: 30,
                height: 30,
                padding: 0,
                borderRadius: 9999,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                border: bookmarked ? 'none' : undefined,
              }}
            >
              <Bookmark size={13} fill={bookmarked ? 'currentColor' : 'none'} />
            </button>
          </div>
        </div>
      </div>
    </article>
  );
});
