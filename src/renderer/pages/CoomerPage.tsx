import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Film,
  Image as ImageIcon,
  LayoutGrid,
  Link2,
  List,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  User,
  X,
} from 'lucide-react';
import type {
  CoomerAttachment,
  CoomerCreator,
  CoomerPostDetail,
  CoomerPostSummary,
  DownloadEnqueueItem,
  DownloadSummary,
  PreviewSessionInfo,
} from '../../shared/ipc';
import { Select } from '../components/ui/Select';
import { WindowsBootSpinner } from '../components/WindowsBootSpinner';
import { useShallow } from 'zustand/react/shallow';
import type { JobTelemetry } from '../../shared/ws-protocol';
import { useTelemetryStore } from '../stores/telemetry-store';
import { useAutoVpnPrompt, type VpnPromptRequest } from '../utils/vpn';

type CoomerViewMode = 'landing' | 'creator' | 'post';
type LandingSectionMode = 'all' | 'creators' | 'posts';
type MediaFilter = 'all' | 'image' | 'video';
type LayoutMode = 'grid' | 'list';

const COOMER_POST_URL_RE =
  /^https?:\/\/(?:www\.)?coomer\.(?:st|su)\/([^/]+)\/user\/([^/]+)\/post\/([^/?#]+)/i;
const COOMER_CREATOR_URL_RE =
  /^https?:\/\/(?:www\.)?coomer\.(?:st|su)\/([^/]+)\/user\/([^/?#]+)/i;

const SERVICE_OPTIONS = [
  { value: '', label: 'All Services' },
  { value: 'onlyfans', label: 'OnlyFans' },
  { value: 'fansly', label: 'Fansly' },
  { value: 'candfans', label: 'CandFans' },
  { value: 'patreon', label: 'Patreon' },
  { value: 'gumroad', label: 'Gumroad' },
  { value: 'subscribestar', label: 'SubscribeStar' },
];

const SORT_OPTIONS = [
  { value: 'favorited', label: 'Popular' },
  { value: 'updated', label: 'Recently Updated' },
];

interface CoomerPageProps {
  isActive: boolean;
  sidecarReady: boolean;
  downloadsByUrl: Map<string, DownloadSummary>;
  onEnqueueItems: (items: DownloadEnqueueItem[]) => Promise<void>;
  onCancelDownload: (download: DownloadSummary) => Promise<void>;
  homeResetNonce?: number;
  isVerifying?: boolean;
  platformSelect?: React.ReactNode;
  availabilityButton?: React.ReactNode;
  statusBanner?: React.ReactNode;
  externalTarget?: {
    kind: 'post' | 'creator';
    service: string;
    user: string;
    postId?: string;
    nonce: number;
  } | null;
  onExternalBack?: () => void;
  vpnSites?: string[];
  onPromptVpn?: (req: VpnPromptRequest) => void;
}

const MEDIA_TIMEOUT_MS = 22_000;

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function MediaLoadErrorState({
  message,
  onRetry,
  compact = false,
  onDarkBackdrop = false,
}: {
  message: string;
  onRetry: () => void;
  compact?: boolean;
  onDarkBackdrop?: boolean;
}): React.ReactElement {
  return (
    <div
      onClick={(e) => e.stopPropagation()}
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        gap: compact ? 8 : 10,
        padding: compact ? '28px 16px' : '32px 24px',
        color: onDarkBackdrop ? '#fca5a5' : 'var(--text-primary)',
      }}
    >
      <AlertCircle size={compact ? 22 : 28} color={onDarkBackdrop ? '#f87171' : '#e5484d'} />
      <div
        style={{
          fontSize: 13,
          fontWeight: 600,
          color: onDarkBackdrop ? '#fecaca' : 'var(--text-primary)',
        }}
      >
        {message}
      </div>
      <div
        style={{
          fontSize: 11.5,
          color: onDarkBackdrop ? '#9ca3af' : 'var(--text-secondary)',
          maxWidth: 340,
          lineHeight: 1.45,
        }}
      >
        If the media server is unreachable, check your proxy or network settings in Settings.
      </div>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRetry();
        }}
        className="btn-base btn-outline"
        style={{
          marginTop: 2,
          height: 32,
          padding: '0 14px',
          fontSize: 12,
          borderRadius: 9999,
          ...(onDarkBackdrop
            ? { color: '#f3f4f6', borderColor: 'rgba(248, 113, 113, 0.45)' }
            : {}),
        }}
      >
        <RotateCcw size={13} />
        <span>Retry</span>
      </button>
    </div>
  );
}

function ResilientMediaImage({
  src,
  alt,
  mode,
  onClick,
  style,
}: {
  src: string;
  alt: string;
  mode: 'list' | 'lightbox';
  onClick?: () => void;
  style?: React.CSSProperties;
}): React.ReactElement {
  const [retryCount, setRetryCount] = useState(0);
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>(src ? 'loading' : 'error');
  const [errorMsg, setErrorMsg] = useState(src ? '' : 'Missing image source.');

  useEffect(() => {
    setRetryCount(0);
    setStatus(src ? 'loading' : 'error');
    setErrorMsg(src ? '' : 'Missing image source.');
  }, [src]);

  const shouldEnforceTimeout = mode === 'lightbox' || retryCount > 0;

  useEffect(() => {
    if (!shouldEnforceTimeout || status !== 'loading' || !src) return;
    const timer = window.setTimeout(() => {
      setStatus('error');
      setErrorMsg('Image load timed out.');
    }, MEDIA_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [shouldEnforceTimeout, status, src, retryCount]);

  const effectiveSrc = useMemo(() => {
    if (!src) return '';
    if (retryCount === 0) return src;
    const sep = src.includes('?') ? '&' : '?';
    return `${src}${sep}_retry=${retryCount}`;
  }, [src, retryCount]);

  if (status === 'error') {
    return (
      <div
        style={{
          width: '100%',
          minHeight: mode === 'list' ? 180 : 220,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: mode === 'list' ? 'var(--surface-inset)' : 'transparent',
        }}
      >
        <MediaLoadErrorState
          message={errorMsg || 'Failed to load full-resolution image.'}
          compact={mode === 'list'}
          onDarkBackdrop={mode === 'lightbox'}
          onRetry={() => {
            setErrorMsg('');
            setStatus('loading');
            setRetryCount((n) => n + 1);
          }}
        />
      </div>
    );
  }

  return (
    <>
      {status === 'loading' && shouldEnforceTimeout && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 12,
            padding: mode === 'list' ? 36 : 24,
            color: mode === 'lightbox' ? '#9ca3af' : 'var(--text-secondary)',
            fontSize: 13,
          }}
        >
          <WindowsBootSpinner size={30} dotSize={4} />
          <span>Loading full-resolution image…</span>
        </div>
      )}
      <img
        key={`${src}:${retryCount}`}
        src={effectiveSrc}
        alt={alt}
        loading={mode === 'list' && retryCount === 0 ? 'lazy' : undefined}
        decoding="async"
        onClick={onClick}
        onLoad={() => setStatus('loaded')}
        onError={() => {
          setStatus('error');
          setErrorMsg('Failed to load full-resolution image.');
        }}
        style={{
          ...style,
          display: status === 'loading' && shouldEnforceTimeout ? 'none' : style?.display ?? 'block',
        }}
      />
    </>
  );
}

function formatDate(raw: string): string {
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function attachmentToEnqueueItem(
  item: CoomerAttachment,
  post: CoomerPostDetail
): DownloadEnqueueItem {
  return {
    url: item.url,
    title: item.filename,
    site_name: 'Coomer',
    thumbnail_url: item.kind === 'image' ? item.thumbnail : '',
    bucket: 'albums',
    sub_dir: post.sub_dir || `${post.creator_name || post.user} - ${post.title || post.id}`,
    mode: item.kind === 'image' ? 'direct_file' : 'mp4_range',
    resolved_url: item.url,
    headers: { Referer: item.referer || post.url || 'https://coomer.st/' },
    extension: item.ext,
  };
}

function postToEnqueueItems(post: CoomerPostDetail): DownloadEnqueueItem[] {
  return post.items.map((item) => attachmentToEnqueueItem(item, post));
}

const AttachmentDownloadButton = React.memo(function AttachmentDownloadButton({
  item,
  download,
  onDownload,
  onCancel,
  compact = false,
}: {
  item: CoomerAttachment;
  download?: DownloadSummary;
  onDownload: (item: CoomerAttachment) => void;
  onCancel: (download: DownloadSummary) => void;
  compact?: boolean;
}): React.ReactElement {
  const telemetry = useTelemetryStore((s) => (download ? s.jobs[download.id] : undefined));

  if (!download || download.state === 'cancelled') {
    return (
      <button
        type="button"
        aria-label={`Download ${item.filename}`}
        title={`Download ${item.filename}`}
        onClick={(e) => {
          e.stopPropagation();
          onDownload(item);
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 5,
          height: compact ? 28 : 32,
          padding: compact ? '0 8px' : '0 10px',
          borderRadius: 7,
          border: '1px solid rgba(59, 130, 246, 0.45)',
          background: 'rgba(15, 17, 21, 0.9)',
          color: '#93c5fd',
          fontSize: 12,
          fontWeight: 600,
          cursor: 'pointer',
        }}
      >
        <Download size={13} />
        {!compact && <span>Download</span>}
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
          padding: '4px 9px',
          borderRadius: 999,
          background: 'rgba(11, 32, 25, 0.88)',
          border: '1px solid rgba(16, 185, 129, 0.5)',
          color: '#34d399',
          fontSize: 11,
          fontWeight: 600,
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
          padding: '4px 9px',
          borderRadius: 999,
          background: 'rgba(36, 14, 18, 0.88)',
          border: '1px solid rgba(239, 68, 68, 0.5)',
          color: '#f87171',
          fontSize: 11,
          fontWeight: 600,
          cursor: 'pointer',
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
  let pct = 0;
  if (telemetry !== undefined) {
    pct = telemetry.percent;
  } else if (totalSegs > 0) {
    pct = (doneSegs / totalSegs) * 100;
  } else if (download.total_bytes > 0) {
    pct = (bytesDown / download.total_bytes) * 100;
  }
  const indeterminate = pct < 0;
  const clamped = indeterminate ? 0 : Math.max(0, Math.min(100, pct));
  const label =
    download.state === 'paused'
      ? `Paused ${Math.round(clamped)}%`
      : download.state === 'queued'
        ? 'Queued'
        : download.state === 'resolving'
          ? 'Resolving'
          : download.state === 'remuxing'
            ? 'Remuxing'
            : indeterminate
              ? 'Downloading'
              : `${Math.round(clamped)}%`;

  return (
    <button
      type="button"
      title={`Download: ${label} — click to cancel`}
      onClick={(e) => {
        e.stopPropagation();
        onCancel(download);
      }}
      style={{
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        padding: '4px 9px',
        borderRadius: 999,
        background: 'rgba(15, 17, 21, 0.9)',
        border: '1px solid rgba(59, 130, 246, 0.55)',
        color: '#93c5fd',
        fontSize: 11,
        fontWeight: 600,
        fontVariantNumeric: 'tabular-nums',
        overflow: 'hidden',
        cursor: 'pointer',
      }}
    >
      {!indeterminate && clamped > 0 && (
        <span
          style={{
            position: 'absolute',
            inset: 0,
            transform: `scaleX(${clamped / 100})`,
            transformOrigin: 'left',
            transition: 'transform 150ms linear',
            background: 'rgba(59, 130, 246, 0.35)',
            pointerEvents: 'none',
          }}
        />
      )}
      <Download size={11} style={{ position: 'relative', zIndex: 1 }} />
      <span style={{ position: 'relative', zIndex: 1 }}>{label}</span>
    </button>
  );
});

const PostDownloadAllControl = React.memo(function PostDownloadAllControl({
  post,
  downloadsByUrl,
  onDownloadAll,
  onCancelDownloads,
}: {
  post: CoomerPostDetail;
  downloadsByUrl: Map<string, DownloadSummary>;
  onDownloadAll: () => void;
  onCancelDownloads: (downloads: DownloadSummary[]) => void;
}): React.ReactElement {
  const postDownloads = useMemo(() => {
    const list: DownloadSummary[] = [];
    for (const item of post.items) {
      const d = downloadsByUrl.get(item.url);
      if (d) list.push(d);
    }
    return list;
  }, [post.items, downloadsByUrl]);

  const activeJobIds = useMemo(
    () =>
      postDownloads
        .filter((d) => d.state !== 'completed' && d.state !== 'cancelled')
        .map((d) => d.id),
    [postDownloads]
  );

  const telemetryMap = useTelemetryStore(
    useShallow((s) => {
      const subset: Record<string, JobTelemetry | undefined> = {};
      for (const id of activeJobIds) {
        subset[id] = s.jobs[id];
      }
      return subset;
    })
  );

  const stats = useMemo(() => {
    const active = postDownloads.filter(
      (d) =>
        d.state === 'queued' ||
        d.state === 'resolving' ||
        d.state === 'downloading' ||
        d.state === 'remuxing' ||
        d.state === 'paused'
    );
    const completed = postDownloads.filter((d) => d.state === 'completed').length;
    const failed = postDownloads.filter((d) => d.state === 'failed').length;
    const total = post.items.length;

    let pctSum = 0;
    for (const d of postDownloads) {
      if (d.state === 'completed') {
        pctSum += 100;
      } else if (d.state !== 'cancelled') {
        const tel = telemetryMap[d.id];
        if (tel !== undefined && tel.percent >= 0) {
          pctSum += Math.max(0, Math.min(100, tel.percent));
        } else if (d.total_segments > 0) {
          pctSum += Math.max(0, Math.min(100, (d.commit_seq / d.total_segments) * 100));
        } else if (d.total_bytes > 0) {
          pctSum += Math.max(0, Math.min(100, (d.commit_byte_offset / d.total_bytes) * 100));
        }
      }
    }
    const percent = total > 0 ? Math.max(0, Math.min(100, pctSum / total)) : 0;
    return { active, completed, failed, total, percent };
  }, [post.items.length, postDownloads, telemetryMap]);

  if (stats.total > 0 && stats.completed === stats.total && stats.active.length === 0) {
    return (
      <span
        className="status-pill-success"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          height: 34,
          padding: '0 12px',
          borderRadius: 999,
          fontSize: 12.5,
          fontWeight: 600,
          flexShrink: 0,
        }}
      >
        <Check size={13} />
        <span>All Media Downloaded</span>
      </span>
    );
  }

  if (stats.active.length > 0) {
    const allQueued = stats.active.every((d) => d.state === 'queued');
    const label = allQueued
      ? `Queued (${stats.total})`
      : `${stats.completed}/${stats.total} · ${Math.round(stats.percent)}%`;
    return (
      <button
        type="button"
        title="Click to cancel queued/active downloads"
        onClick={() => onCancelDownloads(stats.active)}
        className="status-pill-info"
        style={{
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 34,
          padding: '0 12px',
          borderRadius: 999,
          fontSize: 12.5,
          fontWeight: 600,
          overflow: 'hidden',
          cursor: 'pointer',
          flexShrink: 0,
        }}
      >
        {stats.percent > 0 && (
          <span
            style={{
              position: 'absolute',
              inset: 0,
              transform: `scaleX(${stats.percent / 100})`,
              transformOrigin: 'left',
              transition: 'transform 150ms linear',
              background: 'var(--status-fill)',
              pointerEvents: 'none',
            }}
          />
        )}
        <WindowsBootSpinner size={13} dotSize={2.2} color="currentColor" label="Downloading media" />
        <span style={{ position: 'relative', zIndex: 1 }}>{label}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      disabled={post.items.length === 0}
      onClick={onDownloadAll}
      className="btn-base btn-primary"
      style={{
        height: 36,
        padding: '0 16px',
        borderRadius: 9999,
        fontSize: 13,
        fontWeight: 600,
        flexShrink: 0,
      }}
    >
      <Download size={14} />
      <span>
        {stats.failed > 0 ? 'Retry Native Media' : `Download All Native Media (${post.items.length})`}
      </span>
    </button>
  );
});

const CreatorTile = React.memo(function CreatorTile({
  creator,
  onOpen,
}: {
  creator: CoomerCreator;
  onOpen: (creator: CoomerCreator) => void;
}): React.ReactElement {
  const [imgFailed, setImgFailed] = useState(false);

  return (
    <button
      type="button"
      onClick={() => onOpen(creator)}
      className="card-theme smooth-corners"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '12px 14px',
        borderRadius: 18,
        cursor: 'pointer',
        textAlign: 'left',
        width: '100%',
      }}
    >
      <div
        style={{
          width: 44,
          height: 44,
          borderRadius: 14,
          overflow: 'hidden',
          background: 'rgba(63, 91, 221, 0.14)',
          color: 'var(--accent-cobalt)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        {creator.avatar && !imgFailed ? (
          <img
            src={creator.avatar}
            alt={creator.name}
            loading="lazy"
            decoding="async"
            onError={() => setImgFailed(true)}
            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          />
        ) : (
          <User size={20} />
        )}
      </div>

      <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div
          style={{
            fontSize: 13.5,
            fontWeight: 600,
            color: 'var(--text-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {creator.name}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span
            className="pill-base pill-info"
            style={{ fontSize: 10.5, padding: '1px 7px', textTransform: 'capitalize' }}
          >
            {creator.service}
          </span>
          {creator.favorited > 0 && (
            <span className="font-metric" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              ★ {creator.favorited.toLocaleString()}
            </span>
          )}
        </div>
      </div>
    </button>
  );
});

const PostSummaryCard = React.memo(function PostSummaryCard({
  post,
  showCreator = true,
  onOpenPost,
  onOpenCreator,
}: {
  post: CoomerPostSummary;
  showCreator?: boolean;
  onOpenPost: (post: CoomerPostSummary) => void;
  onOpenCreator?: (service: string, user: string, name: string) => void;
}): React.ReactElement {
  const titleText = post.title || post.excerpt || `Post #${post.id}`;
  return (
    <div
      onClick={() => onOpenPost(post)}
      className="card-theme smooth-corners"
      style={{
        display: 'flex',
        flexDirection: 'column',
        padding: 10,
        borderRadius: 22,
        cursor: 'pointer',
      }}
    >
      <div
        style={{
          position: 'relative',
          width: '100%',
          aspectRatio: '16 / 10',
          borderRadius: 14,
          background: 'var(--surface-media)',
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {post.thumbnail ? (
          <img
            src={post.thumbnail}
            alt={titleText}
            loading="lazy"
            decoding="async"
            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          />
        ) : post.video_count > 0 ? (
          <Film size={28} color="#6b7280" />
        ) : (
          <ImageIcon size={26} color="#6b7280" />
        )}

        {(post.video_count > 0 || post.image_count > 0 || post.external_links.length > 0) && (
          <div
            style={{
              position: 'absolute',
              right: 8,
              bottom: 8,
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '3px 7px',
              borderRadius: 6,
              background: 'rgba(11, 13, 18, 0.84)',
              color: '#e5e7eb',
              fontSize: 11,
              fontWeight: 600,
            }}
          >
            {post.video_count > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <Film size={11} color="#93c5fd" />
                {post.video_count}
              </span>
            )}
            {post.image_count > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <ImageIcon size={11} color="#d8b4fe" />
                {post.image_count}
              </span>
            )}
            {post.external_links.length > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <Link2 size={11} color="#fcd34d" />
                {post.external_links.length}
              </span>
            )}
          </div>
        )}
      </div>

      <div
        style={{
          padding: '10px 8px 4px',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          flex: 1,
          justifyContent: 'space-between',
        }}
      >
        <div
          title={titleText}
          style={{
            fontSize: 13.5,
            fontWeight: 600,
            color: 'var(--text-primary)',
            lineHeight: 1.38,
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {titleText}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
          {showCreator ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenCreator?.(post.service, post.user, post.creator_name);
              }}
              style={{
                border: 'none',
                background: 'transparent',
                padding: 0,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                minWidth: 0,
                cursor: 'pointer',
                color: 'var(--text-secondary)',
                fontSize: 12,
              }}
            >
              <span
                className="pill-base pill-info"
                style={{ fontSize: 10, padding: '1px 6px', textTransform: 'capitalize' }}
              >
                {post.service}
              </span>
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {post.creator_name || post.user}
              </span>
            </button>
          ) : (
            <span className="font-metric" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {formatDate(post.published)}
            </span>
          )}
          {showCreator && post.published && (
            <span className="font-metric" style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>
              {formatDate(post.published)}
            </span>
          )}
        </div>
      </div>
    </div>
  );
});

export function CoomerPage({
  isActive,
  sidecarReady,
  downloadsByUrl,
  onEnqueueItems,
  onCancelDownload,
  homeResetNonce = 0,
  isVerifying = false,
  platformSelect,
  availabilityButton,
  statusBanner,
  externalTarget,
  onExternalBack,
  vpnSites = [],
  onPromptVpn,
}: CoomerPageProps): React.ReactElement {
  const queryClient = useQueryClient();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastResetNonceRef = useRef(homeResetNonce);
  const openedExternallyRef = useRef(false);
  const lastExternalNonceRef = useRef(0);

  const [viewMode, setViewMode] = useState<CoomerViewMode>('landing');
  const [returnView, setReturnView] = useState<'landing' | 'creator'>('landing');
  const [landingSection, setLandingSection] = useState<LandingSectionMode>('all');

  // Landing search & filters
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [serviceFilter, setServiceFilter] = useState('');
  const [creatorSort, setCreatorSort] = useState('favorited');
  const [creatorsPage, setCreatorsPage] = useState(1);
  const [postsPage, setPostsPage] = useState(1);

  // Creator profile state
  const [selectedCreator, setSelectedCreator] = useState<{
    service: string;
    user: string;
    name: string;
  } | null>(null);
  const [creatorSearchInput, setCreatorSearchInput] = useState('');
  const [creatorDebouncedSearch, setCreatorDebouncedSearch] = useState('');
  const [creatorPostsPage, setCreatorPostsPage] = useState(1);

  // Post detail state
  const [activePost, setActivePost] = useState<CoomerPostDetail | null>(null);
  const [loadingPost, setLoadingPost] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>('all');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('grid');

  // Video preview & Lightbox state (zero-leak lifecycle)
  const [playingVideoItem, setPlayingVideoItem] = useState<CoomerAttachment | null>(null);
  const [lightboxItemId, setLightboxItemId] = useState<string | null>(null);
  const [previewSession, setPreviewSession] = useState<PreviewSessionInfo | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [videoBuffering, setVideoBuffering] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewRetryNonce, setPreviewRetryNonce] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const activeSessionRef = useRef<PreviewSessionInfo | null>(null);
  const handedOffTokensRef = useRef<Set<string>>(new Set());
  const previewReqIdRef = useRef(0);

  const trimmedInput = searchInput.trim();
  const inputIsPostUrl = COOMER_POST_URL_RE.test(trimmedInput);
  const inputIsCreatorUrl = !inputIsPostUrl && COOMER_CREATOR_URL_RE.test(trimmedInput);
  const inputIsUrl = inputIsPostUrl || inputIsCreatorUrl;

  useEffect(() => {
    if (!trimmedInput || inputIsUrl) {
      setDebouncedQuery('');
      setCreatorsPage(1);
      setPostsPage(1);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmedInput);
      setCreatorsPage(1);
      setPostsPage(1);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [trimmedInput, inputIsUrl]);

  useEffect(() => {
    const trimmed = creatorSearchInput.trim();
    if (!trimmed) {
      setCreatorDebouncedSearch('');
      setCreatorPostsPage(1);
      return;
    }
    const timer = window.setTimeout(() => {
      setCreatorDebouncedSearch(trimmed);
      setCreatorPostsPage(1);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [creatorSearchInput]);

  const creatorsLimit = landingSection === 'all' ? 12 : 40;
  const creatorsQuery = useQuery({
    queryKey: ['coomer-creators', debouncedQuery, serviceFilter, creatorSort, creatorsPage, creatorsLimit],
    queryFn: () =>
      window.api.coomerCreators({
        query: debouncedQuery,
        service: serviceFilter,
        sort: creatorSort,
        page: creatorsPage,
        limit: creatorsLimit,
      }),
    enabled:
      isActive &&
      sidecarReady &&
      !isVerifying &&
      viewMode === 'landing' &&
      landingSection !== 'posts',
    staleTime: 10 * 60 * 1000,
  });

  const recentPostsQuery = useQuery({
    queryKey: ['coomer-recent-posts', debouncedQuery, postsPage],
    queryFn: () =>
      window.api.coomerPosts({
        query: debouncedQuery,
        page: postsPage,
      }),
    enabled:
      isActive &&
      sidecarReady &&
      !isVerifying &&
      viewMode === 'landing' &&
      landingSection !== 'creators',
  });

  const creatorPostsQuery = useQuery({
    queryKey: [
      'coomer-creator-posts',
      selectedCreator?.service ?? '',
      selectedCreator?.user ?? '',
      creatorDebouncedSearch,
      creatorPostsPage,
    ],
    queryFn: () =>
      window.api.coomerPosts({
        service: selectedCreator!.service,
        user: selectedCreator!.user,
        query: creatorDebouncedSearch,
        page: creatorPostsPage,
      }),
    enabled:
      isActive &&
      sidecarReady &&
      !isVerifying &&
      viewMode === 'creator' &&
      Boolean(selectedCreator),
  });

  useAutoVpnPrompt({
    enabled: isActive && !isVerifying && viewMode === 'landing' && recentPostsQuery.isError,
    error: recentPostsQuery.error,
    errorSignature: `coomer-posts|${debouncedQuery}|${postsPage}|${recentPostsQuery.errorUpdatedAt}`,
    siteKey: 'coomer',
    siteName: 'Coomer',
    vpnSites,
    onPromptVpn,
    onRetry: () => {
      void creatorsQuery.refetch();
      void recentPostsQuery.refetch();
    },
  });

  useAutoVpnPrompt({
    enabled: isActive && !isVerifying && viewMode === 'creator' && creatorPostsQuery.isError,
    error: creatorPostsQuery.error,
    errorSignature: `coomer-creator|${selectedCreator?.service ?? ''}|${selectedCreator?.user ?? ''}|${creatorDebouncedSearch}|${creatorPostsPage}|${creatorPostsQuery.errorUpdatedAt}`,
    siteKey: 'coomer',
    siteName: 'Coomer',
    vpnSites,
    onPromptVpn,
    onRetry: () => {
      void creatorPostsQuery.refetch();
    },
  });

  const teardownVideoElement = useCallback(() => {
    const el = videoRef.current;
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
  }, []);

  const stopActivePreviewSession = useCallback(() => {
    const current = activeSessionRef.current;
    activeSessionRef.current = null;
    if (current && !handedOffTokensRef.current.has(current.token)) {
      void window.api.stopPreview(current.token);
    }
  }, []);

  // Reset when active Albums sidebar button is clicked again
  useEffect(() => {
    if (homeResetNonce === lastResetNonceRef.current) return;
    lastResetNonceRef.current = homeResetNonce;
    openedExternallyRef.current = false;
    setPlayingVideoItem(null);
    setLightboxItemId(null);
    setActivePost(null);
    setPostError(null);
    setSelectedCreator(null);
    setViewMode('landing');
    setSearchInput('');
    setDebouncedQuery('');
    setCreatorsPage(1);
    setPostsPage(1);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [homeResetNonce]);

  // Cleanly tear down active video previews whenever Coomer loses active visibility (e.g. switching Erome | Coomer)
  useEffect(() => {
    if (!isActive) {
      setPlayingVideoItem(null);
      setLightboxItemId(null);
    }
  }, [isActive]);

  useEffect(() => {
    const reqId = ++previewReqIdRef.current;
    stopActivePreviewSession();
    teardownVideoElement();
    setPreviewSession(null);
    setPreviewError(null);
    setVideoBuffering(false);

    if (!playingVideoItem || !activePost || viewMode !== 'post' || !isActive) {
      setPreviewLoading(false);
      return;
    }

    setPreviewLoading(true);
    void window.api
      .startPreview({
        url: playingVideoItem.url,
        directUrl: playingVideoItem.url,
        referer: playingVideoItem.referer || activePost.url,
      })
      .then((info) => {
        if (reqId !== previewReqIdRef.current) {
          void window.api.stopPreview(info.token);
          return;
        }
        activeSessionRef.current = info;
        setPreviewSession(info);
        setPreviewLoading(false);
        setVideoBuffering(true);
      })
      .catch((err) => {
        if (reqId !== previewReqIdRef.current) return;
        setPreviewError(err instanceof Error ? err.message : String(err));
        setPreviewLoading(false);
        setVideoBuffering(false);
      });

    return () => {
      previewReqIdRef.current += 1;
      stopActivePreviewSession();
      teardownVideoElement();
    };
  }, [
    playingVideoItem?.id,
    playingVideoItem?.url,
    activePost?.url,
    viewMode,
    isActive,
    previewRetryNonce,
    stopActivePreviewSession,
    teardownVideoElement,
  ]);

  useEffect(() => {
    if (!playingVideoItem || previewError || (!previewLoading && !videoBuffering)) {
      return;
    }
    const timer = window.setTimeout(() => {
      setPreviewLoading(false);
      setVideoBuffering(false);
      setPreviewError('Video stream timed out.');
      stopActivePreviewSession();
      teardownVideoElement();
    }, MEDIA_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [
    playingVideoItem,
    previewLoading,
    videoBuffering,
    previewError,
    stopActivePreviewSession,
    teardownVideoElement,
  ]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !previewSession) return;
    el.src = previewSession.url;
    void el.play().catch(() => {});
  }, [previewSession]);

  const openCreatorProfile = useCallback((service: string, user: string, name?: string) => {
    setPlayingVideoItem(null);
    setLightboxItemId(null);
    setActivePost(null);
    setPostError(null);
    setSelectedCreator({ service, user, name: name || user });
    setCreatorSearchInput('');
    setCreatorDebouncedSearch('');
    setCreatorPostsPage(1);
    setViewMode('creator');
  }, []);

  const openPostDetail = useCallback(
    async (service: string, user: string, postId: string, from: 'landing' | 'creator') => {
      setReturnView(from);
      setPlayingVideoItem(null);
      setLightboxItemId(null);
      setActivePost(null);
      setPostError(null);
      setMediaFilter('all');
      setLoadingPost(true);
      setViewMode('post');
      try {
        const detail = await window.api.coomerPost({ service, user, postId });
        setActivePost(detail);
      } catch (err) {
        setPostError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingPost(false);
      }
    },
    []
  );

  useEffect(() => {
    if (!externalTarget || externalTarget.nonce === lastExternalNonceRef.current) return;
    lastExternalNonceRef.current = externalTarget.nonce;
    openedExternallyRef.current = true;
    if (externalTarget.kind === 'post' && externalTarget.postId) {
      void openPostDetail(
        externalTarget.service,
        externalTarget.user,
        externalTarget.postId,
        'landing'
      );
    } else {
      openCreatorProfile(externalTarget.service, externalTarget.user);
    }
  }, [externalTarget, openPostDetail, openCreatorProfile]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedInput) return;
    const postMatch = trimmedInput.match(COOMER_POST_URL_RE);
    if (postMatch) {
      void openPostDetail(postMatch[1], postMatch[2], postMatch[3], 'landing');
      return;
    }
    const creatorMatch = trimmedInput.match(COOMER_CREATOR_URL_RE);
    if (creatorMatch) {
      openCreatorProfile(creatorMatch[1], creatorMatch[2]);
      return;
    }
    setDebouncedQuery(trimmedInput);
    setCreatorsPage(1);
    setPostsPage(1);
  };

  const handleRefresh = () => {
    if (viewMode === 'landing') {
      void queryClient.invalidateQueries({ queryKey: ['coomer-creators'] });
      void queryClient.invalidateQueries({ queryKey: ['coomer-recent-posts'] });
    } else if (viewMode === 'creator') {
      void queryClient.invalidateQueries({ queryKey: ['coomer-creator-posts'] });
    } else if (viewMode === 'post' && activePost) {
      void openPostDetail(activePost.service, activePost.user, activePost.id, returnView);
    }
  };

  const safeExternalLinks = useMemo(
    () => (activePost?.external_links ?? []).filter((extLink) => isSafeHttpUrl(extLink.url)),
    [activePost]
  );

  const filteredItems = useMemo(() => {
    if (!activePost) return [];
    if (mediaFilter === 'all') return activePost.items;
    return activePost.items.filter((it) => it.kind === mediaFilter);
  }, [activePost, mediaFilter]);

  const lightboxIndex = useMemo(() => {
    if (!lightboxItemId) return -1;
    return filteredItems.findIndex((it) => it.id === lightboxItemId);
  }, [filteredItems, lightboxItemId]);

  const lightboxItem = lightboxIndex >= 0 ? filteredItems[lightboxIndex] : null;

  useEffect(() => {
    if (!lightboxItem) {
      if (layoutMode === 'grid') setPlayingVideoItem(null);
      return;
    }
    if (lightboxItem.kind === 'video') {
      setPlayingVideoItem(lightboxItem);
    } else {
      setPlayingVideoItem(null);
    }
  }, [lightboxItem, layoutMode]);

  useEffect(() => {
    if (viewMode !== 'post' || !lightboxItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxItemId(null);
        setPlayingVideoItem(null);
      } else if (e.key === 'ArrowLeft' && filteredItems.length > 1) {
        const prev = filteredItems[(lightboxIndex - 1 + filteredItems.length) % filteredItems.length];
        setLightboxItemId(prev.id);
      } else if (e.key === 'ArrowRight' && filteredItems.length > 1) {
        const next = filteredItems[(lightboxIndex + 1) % filteredItems.length];
        setLightboxItemId(next.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [viewMode, lightboxItem, lightboxIndex, filteredItems]);

  const handleOpenExternal = async () => {
    if (!previewSession) return;
    handedOffTokensRef.current.add(previewSession.token);
    const el = videoRef.current;
    if (el) el.pause();
    const res = await window.api.openExternalPlayer(previewSession.url);
    if (!res.ok) {
      handedOffTokensRef.current.delete(previewSession.token);
    }
  };

  const handleDownloadAllNative = async () => {
    if (!activePost || activePost.items.length === 0) return;
    const pending = postToEnqueueItems(activePost).filter(
      (it) => downloadsByUrl.get(it.url)?.state !== 'completed'
    );
    if (pending.length > 0) {
      await onEnqueueItems(pending);
    }
  };

  const renderDownloadOverlay = (item: CoomerAttachment, compact = false) => {
    const dl = downloadsByUrl.get(item.url);
    const hasStatus = Boolean(dl && dl.state !== 'cancelled');
    return (
      <div
        className={`media-hover-overlay${hasStatus ? ' is-visible' : ''}`}
        style={{ position: 'absolute', top: 10, right: 10, zIndex: 10 }}
      >
        <AttachmentDownloadButton
          item={item}
          download={dl}
          compact={compact}
          onDownload={(it) =>
            activePost && void onEnqueueItems([attachmentToEnqueueItem(it, activePost)])
          }
          onCancel={(d) => void onCancelDownload(d)}
        />
      </div>
    );
  };

  const creatorProfile = creatorPostsQuery.data?.creator;
  const creatorDisplayName = creatorProfile?.name || selectedCreator?.name || selectedCreator?.user || '';

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0 }}>
      {/* VIEW 1: LANDING (Creator search + Popular/Recent creators + Recent Posts feed) */}
      {viewMode === 'landing' && (
        <>
          <form
            onSubmit={handleSearchSubmit}
            style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', flexShrink: 0 }}
          >
            {platformSelect}

            <div style={{ position: 'relative', flex: '1 1 220px', display: 'flex', alignItems: 'center' }}>
              <Search
                size={15}
                style={{ position: 'absolute', left: 14, color: 'var(--text-muted)', pointerEvents: 'none' }}
              />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search Coomer creators/posts, or paste a creator / post URL…"
                className="input-theme"
                style={{ height: 40, padding: '0 36px 0 38px' }}
              />
              {searchInput && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setSearchInput('');
                    setDebouncedQuery('');
                  }}
                  style={{
                    position: 'absolute',
                    right: 10,
                    width: 24,
                    height: 24,
                    borderRadius: 9999,
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>

            {inputIsUrl && (
              <button
                type="submit"
                className="btn-base btn-primary"
                style={{ height: 40, padding: '0 16px', borderRadius: 9999, fontSize: 13, flexShrink: 0 }}
              >
                {inputIsPostUrl ? 'Open Post' : 'Open Profile'}
              </button>
            )}

            <Select
              value={serviceFilter}
              onChange={(val) => {
                setServiceFilter(val);
                setCreatorsPage(1);
              }}
              options={SERVICE_OPTIONS}
            />

            <Select
              value={creatorSort}
              onChange={(val) => {
                setCreatorSort(val);
                setCreatorsPage(1);
              }}
              options={SORT_OPTIONS}
            />

            {availabilityButton}

            <button
              type="button"
              title="Refresh"
              disabled={creatorsQuery.isFetching || recentPostsQuery.isFetching}
              onClick={handleRefresh}
              className="btn-base btn-outline"
              style={{ width: 40, height: 40, padding: 0, borderRadius: 9999, flexShrink: 0 }}
            >
              <RefreshCw
                size={15}
                className={
                  creatorsQuery.isFetching || recentPostsQuery.isFetching ? 'spin' : undefined
                }
              />
            </button>
          </form>

          {statusBanner}

          {/* Section Switcher */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexShrink: 0 }}>
            <div style={{ display: 'flex', gap: 6 }}>
              {(
                [
                  { id: 'all', label: 'Overview' },
                  { id: 'creators', label: 'Creators Directory' },
                  { id: 'posts', label: 'Recent Posts' },
                ] as const
              ).map((tabItem) => {
                const active = landingSection === tabItem.id;
                return (
                  <button
                    key={tabItem.id}
                    type="button"
                    onClick={() => setLandingSection(tabItem.id)}
                    className={`tab-switcher-item ${active ? 'tab-switcher-active' : 'tab-switcher-inactive'}`}
                    style={{
                      padding: '6px 14px',
                      fontSize: 12.5,
                      border: active ? 'none' : '1px solid var(--border-hairline)',
                    }}
                  >
                    {tabItem.label}
                  </button>
                );
              })}
            </div>

            {creatorsQuery.data && (
              <span className="font-metric" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {creatorsQuery.data.total.toLocaleString()} creators
              </span>
            )}
          </div>

          {isVerifying ? (
            <div style={centeredStateStyle}>
              <WindowsBootSpinner />
              <span>Waiting for Cloudflare verification…</span>
            </div>
          ) : (
          <div ref={scrollRef} style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 20, paddingRight: 4 }}>
            {/* Creators section */}
            {landingSection !== 'posts' && (
              <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' }}>
                    {debouncedQuery
                      ? 'Matching Creators'
                      : creatorSort === 'updated'
                        ? 'Recently Updated Creators'
                        : 'Popular Creators'}
                  </span>
                  {landingSection === 'all' && creatorsQuery.data?.has_more && (
                    <button
                      type="button"
                      onClick={() => setLandingSection('creators')}
                      className="btn-base btn-ghost"
                      style={{ height: 28, padding: '0 10px', fontSize: 12, borderRadius: 9999 }}
                    >
                      View all
                    </button>
                  )}
                </div>

                {creatorsQuery.isError ? (
                  <div className="pill-base pill-error" style={{ alignSelf: 'flex-start', padding: '8px 14px' }}>
                    Failed to load creators:{' '}
                    {creatorsQuery.error instanceof Error ? creatorsQuery.error.message : 'Unknown error'}
                  </div>
                ) : creatorsQuery.isLoading ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 4px', color: 'var(--text-secondary)', fontSize: 13 }}>
                    <WindowsBootSpinner size={18} dotSize={2.8} />
                    <span>Loading creator directory…</span>
                  </div>
                ) : (creatorsQuery.data?.items.length ?? 0) === 0 ? (
                  <div style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '6px 2px' }}>
                    No matching creators found.
                  </div>
                ) : (
                  <>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))',
                        gap: 10,
                      }}
                    >
                      {creatorsQuery.data!.items.map((creator) => (
                        <CreatorTile
                          key={`${creator.service}:${creator.id}`}
                          creator={creator}
                          onOpen={(c) => openCreatorProfile(c.service, c.id, c.name)}
                        />
                      ))}
                    </div>

                    {landingSection === 'creators' && (
                      <PaginationBar
                        page={creatorsPage}
                        hasMore={creatorsQuery.data?.has_more ?? false}
                        onPrev={() => setCreatorsPage((p) => Math.max(1, p - 1))}
                        onNext={() => setCreatorsPage((p) => p + 1)}
                      />
                    )}
                  </>
                )}
              </section>
            )}

            {/* Recent Posts section */}
            {landingSection !== 'creators' && (
              <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' }}>
                  {debouncedQuery ? `Posts matching “${debouncedQuery}”` : 'Recent Posts'}
                </span>

                {recentPostsQuery.isError ? (
                  <div className="pill-base pill-error" style={{ alignSelf: 'flex-start', padding: '8px 14px' }}>
                    Failed to load posts:{' '}
                    {recentPostsQuery.error instanceof Error ? recentPostsQuery.error.message : 'Unknown error'}
                  </div>
                ) : recentPostsQuery.isLoading ? (
                  <div style={centeredStateStyle}>
                    <WindowsBootSpinner />
                    <span>Loading recent posts…</span>
                  </div>
                ) : (recentPostsQuery.data?.items.length ?? 0) === 0 ? (
                  <div style={centeredStateStyle}>No posts found.</div>
                ) : (
                  <>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
                        gap: 14,
                      }}
                    >
                      {recentPostsQuery.data!.items.map((post) => (
                        <PostSummaryCard
                          key={`${post.service}:${post.user}:${post.id}`}
                          post={post}
                          onOpenPost={(p) => void openPostDetail(p.service, p.user, p.id, 'landing')}
                          onOpenCreator={(svc, usr, nm) => openCreatorProfile(svc, usr, nm)}
                        />
                      ))}
                    </div>

                    <PaginationBar
                      page={postsPage}
                      hasMore={recentPostsQuery.data?.has_more ?? false}
                      onPrev={() => setPostsPage((p) => Math.max(1, p - 1))}
                      onNext={() => setPostsPage((p) => p + 1)}
                    />
                  </>
                )}
              </section>
            )}
          </div>
          )}
        </>
      )}

      {/* VIEW 2: CREATOR PROFILE */}
      {viewMode === 'creator' && selectedCreator && (
        <>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
              <button
                type="button"
                onClick={() => {
                  setSelectedCreator(null);
                  setViewMode('landing');
                  if (openedExternallyRef.current && onExternalBack) {
                    openedExternallyRef.current = false;
                    onExternalBack();
                  }
                }}
                className="btn-base btn-outline"
                style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
              >
                <ArrowLeft size={14} />
                <span>Back</span>
              </button>

              {creatorProfile?.avatar && (
                <img
                  src={creatorProfile.avatar}
                  alt={creatorDisplayName}
                  decoding="async"
                  style={{ width: 38, height: 38, borderRadius: 12, objectFit: 'cover', flexShrink: 0 }}
                />
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)' }}>
                    {creatorDisplayName}
                  </span>
                  <span
                    className="pill-base pill-info"
                    style={{ fontSize: 11, textTransform: 'capitalize' }}
                  >
                    {selectedCreator.service}
                  </span>
                  {Boolean(creatorProfile?.post_count) && (
                    <span className="pill-base pill-light font-metric" style={{ fontSize: 11 }}>
                      {creatorProfile!.post_count} posts
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ position: 'relative', width: 220 }}>
                <Search
                  size={14}
                  style={{ position: 'absolute', left: 12, top: 10, color: 'var(--text-muted)', pointerEvents: 'none' }}
                />
                <input
                  type="text"
                  value={creatorSearchInput}
                  onChange={(e) => setCreatorSearchInput(e.target.value)}
                  placeholder="Filter posts…"
                  className="input-theme"
                  style={{ height: 34, padding: '0 12px 0 32px', fontSize: 12.5 }}
                />
              </div>
              <button
                type="button"
                title="Refresh profile"
                disabled={creatorPostsQuery.isFetching}
                onClick={handleRefresh}
                className="btn-base btn-outline"
                style={{ width: 34, height: 34, padding: 0, borderRadius: 9999 }}
              >
                <RefreshCw
                  size={14}
                  className={creatorPostsQuery.isFetching ? 'spin' : undefined}
                />
              </button>
            </div>
          </div>

          {creatorPostsQuery.isError ? (
            <div className="pill-base pill-error" style={{ alignSelf: 'flex-start', padding: '8px 14px' }}>
              Failed to load creator posts:{' '}
              {creatorPostsQuery.error instanceof Error ? creatorPostsQuery.error.message : 'Unknown error'}
            </div>
          ) : creatorPostsQuery.isLoading ? (
            <div style={centeredStateStyle}>
              <WindowsBootSpinner />
              <span>Loading creator posts…</span>
            </div>
          ) : (creatorPostsQuery.data?.items.length ?? 0) === 0 ? (
            <div style={centeredStateStyle}>No posts found for this creator.</div>
          ) : (
            <div style={{ flex: 1, overflowY: 'auto', paddingRight: 4 }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
                  gap: 14,
                }}
              >
                {creatorPostsQuery.data!.items.map((post) => (
                  <PostSummaryCard
                    key={post.id}
                    post={post}
                    showCreator={false}
                    onOpenPost={(p) => void openPostDetail(p.service, p.user, p.id, 'creator')}
                  />
                ))}
              </div>
              <PaginationBar
                page={creatorPostsPage}
                hasMore={creatorPostsQuery.data?.has_more ?? false}
                onPrev={() => setCreatorPostsPage((p) => Math.max(1, p - 1))}
                onNext={() => setCreatorPostsPage((p) => p + 1)}
              />
            </div>
          )}
        </>
      )}

      {/* VIEW 3: POST DETAIL */}
      {viewMode === 'post' && (
        <>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
              <button
                type="button"
                onClick={() => {
                  setPlayingVideoItem(null);
                  setLightboxItemId(null);
                  setActivePost(null);
                  setPostError(null);
                  if (returnView === 'landing' && openedExternallyRef.current && onExternalBack) {
                    openedExternallyRef.current = false;
                    setViewMode('landing');
                    onExternalBack();
                  } else {
                    setViewMode(returnView);
                  }
                }}
                className="btn-base btn-outline"
                style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
              >
                <ArrowLeft size={14} />
                <span>Back</span>
              </button>

              {activePost && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>
                    {activePost.title || `Post #${activePost.id}`}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, color: 'var(--text-secondary)' }}>
                    <button
                      type="button"
                      onClick={() =>
                        openCreatorProfile(activePost.service, activePost.user, activePost.creator_name)
                      }
                      style={{
                        border: 'none',
                        background: 'transparent',
                        padding: 0,
                        color: 'var(--accent-cobalt)',
                        fontWeight: 600,
                        fontSize: 12,
                        cursor: 'pointer',
                      }}
                    >
                      {activePost.creator_name}
                    </button>
                    <span className="pill-base pill-info" style={{ fontSize: 10.5, padding: '1px 7px', textTransform: 'capitalize' }}>
                      {activePost.service}
                    </span>
                    {activePost.published && (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <Calendar size={11} />
                        {formatDate(activePost.published)}
                      </span>
                    )}
                    <span>
                      {activePost.video_count} video{activePost.video_count === 1 ? '' : 's'} ·{' '}
                      {activePost.image_count} image{activePost.image_count === 1 ? '' : 's'}
                    </span>
                  </div>
                </div>
              )}
            </div>

            {activePost && (
              <PostDownloadAllControl
                post={activePost}
                downloadsByUrl={downloadsByUrl}
                onDownloadAll={() => void handleDownloadAllNative()}
                onCancelDownloads={(dls) => void Promise.all(dls.map((d) => onCancelDownload(d)))}
              />
            )}
          </div>

          {loadingPost ? (
            <div style={centeredStateStyle}>
              <WindowsBootSpinner />
              <span>Loading post attachments…</span>
            </div>
          ) : postError ? (
            <div style={errorBannerStyle}>{postError}</div>
          ) : activePost && (
            <>
              {/* Filter + Layout bar */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                  flexShrink: 0,
                }}
              >
                <div style={{ display: 'flex', gap: 6 }}>
                  {(
                    [
                      { id: 'all', label: `All (${activePost.items.length})` },
                      { id: 'image', label: `Images (${activePost.image_count})` },
                      { id: 'video', label: `Videos (${activePost.video_count})` },
                    ] as const
                  ).map((f) => {
                    const active = mediaFilter === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setMediaFilter(f.id)}
                        className={`tab-switcher-item ${active ? 'tab-switcher-active' : 'tab-switcher-inactive'}`}
                        style={{
                          padding: '6px 14px',
                          fontSize: 12.5,
                          border: active ? 'none' : '1px solid var(--border-hairline)',
                        }}
                      >
                        {f.label}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setLightboxItemId(null);
                    setLayoutMode((m) => (m === 'grid' ? 'list' : 'grid'));
                  }}
                  className="btn-base btn-outline"
                  style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
                >
                  {layoutMode === 'grid' ? <List size={14} /> : <LayoutGrid size={14} />}
                  <span>{layoutMode === 'grid' ? 'List Layout' : 'Grid Layout'}</span>
                </button>
              </div>

              <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14, paddingRight: 4, paddingBottom: 20 }}>
                {activePost.body_text && (
                  <div
                    className="card-theme"
                    style={{
                      padding: '12px 16px',
                      borderRadius: 16,
                      fontSize: 13,
                      lineHeight: 1.55,
                      color: 'var(--text-secondary)',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {activePost.body_text}
                  </div>
                )}

                {safeExternalLinks.length > 0 && (
                  <div
                    className="card-theme"
                    style={{
                      padding: '12px 16px',
                      borderRadius: 16,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                      <Link2 size={13} />
                      <span>External Links (Informational Only — Not Queued)</span>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      {safeExternalLinks.map((extLink) => (
                        <a
                          key={extLink.url}
                          href={extLink.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={extLink.url}
                          className="pill-base pill-warning"
                          style={{
                            textDecoration: 'none',
                            padding: '5px 11px',
                            fontSize: 12,
                            cursor: 'pointer',
                          }}
                        >
                          <ExternalLink size={11} />
                          <span>{extLink.label}</span>
                        </a>
                      ))}
                    </div>
                  </div>
                )}

                {filteredItems.length === 0 ? (
                  <div style={centeredStateStyle}>
                    {activePost.items.length === 0
                      ? 'This post has no native media attachments.'
                      : 'No attachments match this filter.'}
                  </div>
                ) : layoutMode === 'grid' ? (
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
                      gap: 12,
                    }}
                  >
                    {filteredItems.map((item) => (
                      <div
                        key={item.id}
                        onClick={() => setLightboxItemId(item.id)}
                        className="media-hover-container media-grid-tile"
                        style={{
                          position: 'relative',
                          aspectRatio: '16 / 10',
                          borderRadius: 12,
                          overflow: 'hidden',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        {renderDownloadOverlay(item, true)}
                        {item.kind === 'image' ? (
                          <img
                            src={item.thumbnail || item.media_src}
                            alt={item.filename}
                            loading="lazy"
                            decoding="async"
                            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                          />
                        ) : (
                          <>
                            <Film size={28} color="#4b5563" />
                            <div
                              style={{
                                position: 'absolute',
                                width: 38,
                                height: 38,
                                borderRadius: '50%',
                                background: 'rgba(15, 17, 21, 0.78)',
                                color: '#fff',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                              }}
                            >
                              <Play size={16} fill="#fff" />
                            </div>
                            <div
                              style={{
                                position: 'absolute',
                                left: 8,
                                bottom: 6,
                                right: 8,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                fontSize: 11,
                                color: 'var(--media-tile-label, #cbd5e1)',
                              }}
                            >
                              {item.filename}
                            </div>
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ width: '80%', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
                    {filteredItems.map((item) => {
                      const isPlaying = playingVideoItem?.id === item.id;
                      return (
                        <div
                          key={item.id}
                          className="card-theme smooth-corners media-hover-container"
                          style={{ position: 'relative', width: '100%', borderRadius: 18, overflow: 'hidden' }}
                        >
                          {renderDownloadOverlay(item)}
                          {item.kind === 'image' ? (
                            <ResilientMediaImage
                              src={item.media_src}
                              alt={item.filename}
                              mode="list"
                              onClick={() => setLightboxItemId(item.id)}
                              style={{
                                width: '100%',
                                height: 'auto',
                                maxHeight: '85vh',
                                objectFit: 'contain',
                                display: 'block',
                                margin: '0 auto',
                                cursor: 'pointer',
                              }}
                            />
                          ) : isPlaying && !lightboxItem ? (
                            <div style={{ display: 'flex', flexDirection: 'column', background: '#080a0e' }}>
                              {(previewLoading || (previewSession && videoBuffering && !previewError)) && (
                                <div style={{ padding: 48, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, color: '#9ca3af', fontSize: 13 }}>
                                  <WindowsBootSpinner size={30} dotSize={4} />
                                  <span>Starting stream…</span>
                                </div>
                              )}
                              {previewError && (
                                <MediaLoadErrorState
                                  message={previewError}
                                  compact
                                  onDarkBackdrop
                                  onRetry={() => setPreviewRetryNonce((n) => n + 1)}
                                />
                              )}
                              <video
                                ref={videoRef}
                                controls
                                playsInline
                                onLoadedData={() => setVideoBuffering(false)}
                                onCanPlay={() => setVideoBuffering(false)}
                                onError={() => {
                                  if (!activeSessionRef.current) return;
                                  setVideoBuffering(false);
                                  setPreviewLoading(false);
                                  setPreviewError('Failed to stream video from media server.');
                                  stopActivePreviewSession();
                                }}
                                style={{
                                  width: '100%',
                                  maxHeight: '78vh',
                                  display: previewSession && !videoBuffering && !previewError ? 'block' : 'none',
                                }}
                              />
                              {previewSession && !previewError && (
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    padding: '8px 14px',
                                    background: 'rgba(15, 17, 25, 0.72)',
                                    fontSize: 12,
                                    color: '#cbd5e1',
                                  }}
                                >
                                  <span>{item.filename}</span>
                                  <button
                                    type="button"
                                    onClick={() => void handleOpenExternal()}
                                    className="btn-base btn-outline"
                                    style={{ height: 30, padding: '0 10px', fontSize: 12, borderRadius: 9999 }}
                                  >
                                    <ExternalLink size={12} />
                                    <span>External</span>
                                  </button>
                                </div>
                              )}
                            </div>
                          ) : (
                            <div
                              onClick={() => setPlayingVideoItem(item)}
                              style={{
                                position: 'relative',
                                width: '100%',
                                aspectRatio: '16 / 9',
                                maxHeight: '72vh',
                                background: '#0b0d12',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                cursor: 'pointer',
                              }}
                            >
                              <Film size={40} color="#4b5563" />
                              <div
                                style={{
                                  position: 'absolute',
                                  width: 56,
                                  height: 56,
                                  borderRadius: '50%',
                                  background: 'rgba(15, 17, 21, 0.8)',
                                  border: '1px solid rgba(255, 255, 255, 0.25)',
                                  color: '#fff',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <Play size={24} fill="#fff" />
                              </div>
                              <div
                                style={{
                                  position: 'absolute',
                                  left: 12,
                                  bottom: 10,
                                  padding: '3px 8px',
                                  borderRadius: 6,
                                  background: 'rgba(11, 13, 18, 0.82)',
                                  color: '#e5e7eb',
                                  fontSize: 12,
                                }}
                              >
                                {item.filename}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}

          {/* Keyboard-navigable Lightbox */}
          {lightboxItem &&
            activePost &&
            createPortal(
              <div
                onClick={() => {
                  setLightboxItemId(null);
                  setPlayingVideoItem(null);
                }}
                style={{
                  position: 'fixed',
                  inset: 0,
                  zIndex: 80,
                  background: 'rgba(8, 10, 18, 0.82)',
                  backdropFilter: 'url(#vibrancy-safe-blur) saturate(130%)',
                  WebkitBackdropFilter: 'url(#vibrancy-safe-blur) saturate(130%)',
                  display: 'flex',
                  flexDirection: 'column',
                  padding: window.api.platform === 'darwin' ? '48px 20px 20px' : '20px',
                  gap: 12,
                }}
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span style={{ fontSize: 13.5, fontWeight: 600, color: '#f3f4f6' }}>
                      {lightboxItem.filename}
                    </span>
                    <span style={{ fontSize: 12, color: '#9ca3af' }}>
                      {lightboxIndex + 1} / {filteredItems.length}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {lightboxItem.kind === 'video' && previewSession && !previewError && (
                      <button
                        type="button"
                        onClick={() => void handleOpenExternal()}
                        className="btn-base btn-outline"
                        style={{ height: 32, padding: '0 12px', fontSize: 12, borderRadius: 9999 }}
                      >
                        <ExternalLink size={13} />
                        <span>External</span>
                      </button>
                    )}
                    <AttachmentDownloadButton
                      item={lightboxItem}
                      download={downloadsByUrl.get(lightboxItem.url)}
                      onDownload={(it) =>
                        void onEnqueueItems([attachmentToEnqueueItem(it, activePost)])
                      }
                      onCancel={(d) => void onCancelDownload(d)}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setLightboxItemId(null);
                        setPlayingVideoItem(null);
                      }}
                      className="btn-base btn-outline"
                      style={{ width: 32, height: 32, padding: 0, borderRadius: 9999 }}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>

                <div
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    flex: 1,
                    minHeight: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    position: 'relative',
                  }}
                >
                  {filteredItems.length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        const prev =
                          filteredItems[(lightboxIndex - 1 + filteredItems.length) % filteredItems.length];
                        setLightboxItemId(prev.id);
                      }}
                      className="btn-base btn-outline"
                      style={{ position: 'absolute', left: 10, zIndex: 10, width: 36, height: 36, padding: 0, borderRadius: 9999 }}
                    >
                      <ChevronLeft size={18} />
                    </button>
                  )}

                  {lightboxItem.kind === 'image' ? (
                    <ResilientMediaImage
                      src={lightboxItem.media_src}
                      alt={lightboxItem.filename}
                      mode="lightbox"
                      style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
                    />
                  ) : (
                    <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      {(previewLoading || (previewSession && videoBuffering && !previewError)) && (
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, color: '#9ca3af' }}>
                          <WindowsBootSpinner size={32} dotSize={4} />
                          <span>Starting stream…</span>
                        </div>
                      )}
                      {previewError && (
                        <MediaLoadErrorState
                          message={previewError}
                          onDarkBackdrop
                          onRetry={() => setPreviewRetryNonce((n) => n + 1)}
                        />
                      )}
                      <video
                        ref={videoRef}
                        controls
                        playsInline
                        onLoadedData={() => setVideoBuffering(false)}
                        onCanPlay={() => setVideoBuffering(false)}
                        onError={() => {
                          if (!activeSessionRef.current) return;
                          setVideoBuffering(false);
                          setPreviewLoading(false);
                          setPreviewError('Failed to stream video from media server.');
                          stopActivePreviewSession();
                        }}
                        style={{
                          maxWidth: '100%',
                          maxHeight: '100%',
                          display: previewSession && !videoBuffering && !previewError ? 'block' : 'none',
                        }}
                      />
                    </div>
                  )}

                  {filteredItems.length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        const next = filteredItems[(lightboxIndex + 1) % filteredItems.length];
                        setLightboxItemId(next.id);
                      }}
                      className="btn-base btn-outline"
                      style={{ position: 'absolute', right: 10, zIndex: 10, width: 36, height: 36, padding: 0, borderRadius: 9999 }}
                    >
                      <ChevronRight size={18} />
                    </button>
                  )}
                </div>
              </div>,
              document.body
            )}
        </>
      )}
    </div>
  );
}

function PaginationBar({
  page,
  hasMore,
  onPrev,
  onNext,
}: {
  page: number;
  hasMore: boolean;
  onPrev: () => void;
  onNext: () => void;
}): React.ReactElement {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        padding: '16px 0 12px',
      }}
    >
      <button
        type="button"
        disabled={page <= 1}
        onClick={onPrev}
        className="btn-base btn-outline"
        style={{ width: 34, height: 34, padding: 0, borderRadius: 9999 }}
      >
        <ChevronLeft size={15} />
      </button>
      <span
        className="font-metric"
        style={{
          fontSize: 13,
          fontWeight: 600,
          color: 'var(--text-secondary)',
          minWidth: 64,
          textAlign: 'center',
        }}
      >
        Page {page}
      </span>
      <button
        type="button"
        disabled={!hasMore}
        onClick={onNext}
        className="btn-base btn-outline"
        style={{ width: 34, height: 34, padding: 0, borderRadius: 9999 }}
      >
        <ChevronRight size={15} />
      </button>
    </div>
  );
}

const centeredStateStyle: React.CSSProperties = {
  flex: 1,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 14,
  padding: '32px 0',
  color: 'var(--text-secondary)',
  fontSize: 13.5,
};

const errorBannerStyle: React.CSSProperties = {
  padding: '10px 14px',
  borderRadius: 12,
  background: 'rgba(239, 68, 68, 0.14)',
  color: '#e5484d',
  fontSize: 12.5,
};
