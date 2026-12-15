import React from 'react';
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

function stripCodeFromTitle(title: string, code?: string): string {
  if (!code) return title;
  const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|\\s)[\\[\\(]?${escaped}[\\]\\)]?(?:\\s*[-:|]?\\s*|\\s+|$)`, 'gi');
  const cleaned = title.replace(pattern, ' ').replace(/\s{2,}/g, ' ').trim();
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
  const displayTitle = stripCodeFromTitle(item.title, item.code);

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
          style={{
            width: 26,
            height: 26,
            borderRadius: 6,
            border: '1px solid #2a3142',
            background: '#1b2232',
            color: '#93c5fd',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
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
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            padding: '3px 8px',
            borderRadius: 999,
            background: 'rgba(16, 185, 129, 0.16)',
            border: '1px solid rgba(16, 185, 129, 0.4)',
            color: '#34d399',
            fontSize: 11,
            fontWeight: 600,
            flexShrink: 0,
          }}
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
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            padding: '3px 8px',
            borderRadius: 999,
            background: 'rgba(239, 68, 68, 0.16)',
            border: '1px solid rgba(239, 68, 68, 0.4)',
            color: '#f87171',
            fontSize: 11,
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
        style={{
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          padding: '3px 8px',
          borderRadius: 999,
          background: isPaused ? 'rgba(234, 179, 8, 0.14)' : 'rgba(37, 99, 235, 0.16)',
          border: isPaused ? '1px solid rgba(234, 179, 8, 0.4)' : '1px solid rgba(59, 130, 246, 0.45)',
          color: isPaused ? '#fde047' : '#93c5fd',
          fontSize: 11,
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
              top: 0,
              left: 0,
              bottom: 0,
              width: `${clampedPct}%`,
              background: isPaused ? 'rgba(234, 179, 8, 0.22)' : 'rgba(59, 130, 246, 0.28)',
              transition: 'width 150ms linear',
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
      style={{
        display: 'flex',
        flexDirection: 'column',
        background: '#161922',
        border: '1px solid #232836',
        borderRadius: 10,
        overflow: 'hidden',
        cursor: 'pointer',
        transition: 'border-color 120ms ease',
      }}
    >
      <div
        style={{
          position: 'relative',
          width: '100%',
          aspectRatio: '16 / 9',
          background: '#0b0d12',
          overflow: 'hidden',
        }}
      >
        {item.thumbnail ? (
          <img
            src={item.thumbnail}
            alt={item.title}
            loading="lazy"
            decoding="async"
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
              color: '#4b5563',
              fontSize: 12,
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
              padding: '2px 6px',
              borderRadius: 4,
              background: 'rgba(0, 0, 0, 0.78)',
              color: '#f3f4f6',
              fontSize: 11,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {item.duration}
          </span>
        )}
      </div>

      <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div
          title={item.title}
          style={{
            fontSize: 13,
            fontWeight: 500,
            color: '#e5e7eb',
            lineHeight: 1.35,
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            minHeight: 35,
          }}
        >
          {item.code && (
            <span
              style={{
                display: 'inline-block',
                padding: '1px 6px',
                marginRight: 6,
                borderRadius: 4,
                background: 'rgba(37, 99, 235, 0.25)',
                border: '1px solid rgba(59, 130, 246, 0.45)',
                color: '#93c5fd',
                fontSize: 11,
                fontWeight: 600,
                lineHeight: 1.3,
                verticalAlign: 'middle',
              }}
            >
              {item.code}
            </span>
          )}
          <span>{displayTitle}</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {showPlatform && item.site_name && (
              <span
                style={{
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: '#1f2637',
                  border: '1px solid #2c354b',
                  color: '#cbd5e1',
                  fontSize: 11,
                  fontWeight: 500,
                  whiteSpace: 'nowrap',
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
              style={{
                width: 26,
                height: 26,
                borderRadius: 6,
                border: bookmarked ? '1px solid rgba(234, 179, 8, 0.5)' : '1px solid #2a3142',
                background: bookmarked ? 'rgba(234, 179, 8, 0.2)' : '#1b2232',
                color: bookmarked ? '#facc15' : '#9ca3af',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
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
