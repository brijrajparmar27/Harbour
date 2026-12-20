import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  List,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type {
  DownloadEnqueueItem,
  DownloadSummary,
  EromeAlbum,
  EromeAlbumCard,
  EromeMediaItem,
  PreviewSessionInfo,
} from '../../shared/ipc';
import { WindowsBootSpinner } from '../components/WindowsBootSpinner';
import { useShallow } from 'zustand/react/shallow';
import type { JobTelemetry } from '../../shared/ws-protocol';
import { useTelemetryStore } from '../stores/telemetry-store';
import { isVpnBlockError, useAutoVpnPrompt, type VpnPromptRequest } from '../utils/vpn';

type EromeViewMode = 'feed' | 'album' | 'bulk';
type AlbumLayoutMode = 'list' | 'grid';
type MediaFilter = 'all' | 'video' | 'image';

const DEFAULT_TRENDING_URL = 'https://www.erome.com/explore';
const ALBUM_URL_RE = /^https?:\/\/(?:www\.)?erome\.com\/a\/([A-Za-z0-9_-]+)/i;
const PROFILE_URL_RE = /^https?:\/\/(?:www\.)?erome\.com\/(?!a\/|explore(?:\/|$)|search(?:\/|\?|$))[A-Za-z0-9._-]+/i;

interface EromePageProps {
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
  externalTarget?: { kind: 'album' | 'profile'; url: string; nonce: number } | null;
  onExternalBack?: () => void;
  vpnSites?: string[];
  onPromptVpn?: (req: VpnPromptRequest) => void;
}

function parseAlbumUrlsInput(raw: string): { valid: string[]; invalid: string[] } {
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const line of raw.split(/[\r\n,\s]+/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(ALBUM_URL_RE);
    if (m) {
      const canonical = `https://www.erome.com/a/${m[1]}`;
      if (!seen.has(canonical)) {
        seen.add(canonical);
        valid.push(canonical);
      }
    } else {
      invalid.push(trimmed);
    }
  }
  return { valid, invalid };
}

function albumToEnqueueItems(album: EromeAlbum): DownloadEnqueueItem[] {
  return album.items.map((item) => ({
    url: item.url,
    title: item.filename,
    site_name: 'Erome',
    thumbnail_url: item.kind === 'video' ? item.thumbnail : '',
    bucket: 'albums',
    sub_dir: album.sub_dir || album.title || 'Erome Album',
    mode: item.kind === 'image' ? 'direct_file' : 'mp4_range',
    resolved_url: item.url,
    headers: { Referer: item.referer || album.url || 'https://www.erome.com/' },
    extension: item.ext,
  }));
}

function itemToEnqueueItem(item: EromeMediaItem, album: EromeAlbum): DownloadEnqueueItem {
  return {
    url: item.url,
    title: item.filename,
    site_name: 'Erome',
    thumbnail_url: item.kind === 'video' ? item.thumbnail : '',
    bucket: 'albums',
    sub_dir: album.sub_dir || album.title || 'Erome Album',
    mode: item.kind === 'image' ? 'direct_file' : 'mp4_range',
    resolved_url: item.url,
    headers: { Referer: item.referer || album.url || 'https://www.erome.com/' },
    extension: item.ext,
  };
}

/** Per-item download button matching VideoCard pill styling. */
const MediaDownloadButton = React.memo(function MediaDownloadButton({
  item,
  download,
  onDownload,
  onCancel,
  compact = false,
}: {
  item: EromeMediaItem;
  download?: DownloadSummary;
  onDownload: (item: EromeMediaItem) => void;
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

const AlbumDownloadControl = React.memo(function AlbumDownloadControl({
  albumUrl,
  itemUrls,
  resolving,
  disabled = false,
  variant = 'card',
  downloadsByUrl,
  onDownloadAlbum,
  onCancelDownloads,
}: {
  albumUrl: string;
  itemUrls?: string[];
  resolving: boolean;
  disabled?: boolean;
  variant?: 'card' | 'header';
  downloadsByUrl: Map<string, DownloadSummary>;
  onDownloadAlbum: (url: string) => void;
  onCancelDownloads: (downloads: DownloadSummary[]) => void;
}): React.ReactElement {
  const albumDownloads = useMemo(() => {
    const urls = itemUrls ?? [];
    const list: DownloadSummary[] = [];
    for (const u of urls) {
      const d = downloadsByUrl.get(u);
      if (d) list.push(d);
    }
    return list;
  }, [itemUrls, downloadsByUrl]);

  const activeJobIds = useMemo(
    () =>
      albumDownloads
        .filter((d) => d.state !== 'completed' && d.state !== 'cancelled')
        .map((d) => d.id),
    [albumDownloads]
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
    const active = albumDownloads.filter(
      (d) =>
        d.state === 'queued' ||
        d.state === 'resolving' ||
        d.state === 'downloading' ||
        d.state === 'remuxing' ||
        d.state === 'paused'
    );
    const completed = albumDownloads.filter((d) => d.state === 'completed').length;
    const failed = albumDownloads.filter((d) => d.state === 'failed').length;
    const total = itemUrls?.length ?? 0;

    let pctSum = 0;
    for (const d of albumDownloads) {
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
  }, [itemUrls, albumDownloads, telemetryMap]);

  if (resolving) {
    return (
      <span
        className="status-pill-warning"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: variant === 'header' ? 34 : undefined,
          padding: variant === 'header' ? '0 12px' : '3px 8px',
          borderRadius: 999,
          fontSize: variant === 'header' ? 12.5 : 11,
          fontWeight: 600,
          flexShrink: 0,
        }}
      >
        <WindowsBootSpinner size={13} dotSize={2.5} color="currentColor" label="Resolving album" />
        <span>Resolving…</span>
      </span>
    );
  }

  if (stats.total > 0 && stats.completed === stats.total && stats.active.length === 0) {
    return (
      <span
        title="Album downloaded"
        className="status-pill-success"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          height: variant === 'header' ? 34 : undefined,
          padding: variant === 'header' ? '0 12px' : '3px 8px',
          borderRadius: 999,
          fontSize: variant === 'header' ? 12.5 : 11,
          fontWeight: 600,
          flexShrink: 0,
        }}
      >
        <Check size={variant === 'header' ? 13 : 11} />
        <span>{variant === 'header' ? 'Album Downloaded' : 'Done'}</span>
      </span>
    );
  }

  if (stats.active.length > 0) {
    const allQueued = stats.active.every((d) => d.state === 'queued');
    const anyPaused = stats.active.some((d) => d.state === 'paused') && stats.active.every((d) => d.state === 'paused' || d.state === 'queued');
    const label = allQueued
      ? `Queued (${stats.total})`
      : anyPaused
        ? `Paused ${Math.round(stats.percent)}%`
        : `${stats.completed}/${stats.total} · ${Math.round(stats.percent)}%`;

    return (
      <button
        type="button"
        title={`Downloading album (${label}) — click to cancel`}
        onClick={(e) => {
          e.stopPropagation();
          onCancelDownloads(stats.active);
        }}
        className={anyPaused ? 'status-pill-paused' : 'status-pill-info'}
        style={{
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: variant === 'header' ? 34 : undefined,
          padding: variant === 'header' ? '0 12px' : '3px 8px',
          borderRadius: 999,
          fontSize: variant === 'header' ? 12.5 : 11,
          fontWeight: 600,
          fontVariantNumeric: 'tabular-nums',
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
              background: 'var(--status-fill)',
              transition: 'transform 150ms linear',
              pointerEvents: 'none',
            }}
          />
        )}
        <WindowsBootSpinner
          size={variant === 'header' ? 13 : 11}
          dotSize={2.2}
          color="currentColor"
          label="Downloading album"
        />
        <span style={{ position: 'relative', zIndex: 1 }}>{label}</span>
      </button>
    );
  }

  if (stats.failed > 0 && stats.total > 0) {
    return (
      <button
        type="button"
        title="Some album items failed — click to retry"
        onClick={(e) => {
          e.stopPropagation();
          onDownloadAlbum(albumUrl);
        }}
        className="status-pill-error"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          height: variant === 'header' ? 34 : undefined,
          padding: variant === 'header' ? '0 12px' : '3px 8px',
          borderRadius: 999,
          fontSize: variant === 'header' ? 12.5 : 11,
          fontWeight: 600,
          cursor: 'pointer',
          flexShrink: 0,
        }}
      >
        <RotateCcw size={variant === 'header' ? 13 : 11} />
        <span>{variant === 'header' ? 'Retry Album' : 'Retry'}</span>
      </button>
    );
  }

  if (variant === 'header') {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={() => onDownloadAlbum(albumUrl)}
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
        <span>Download Album</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      aria-label="Download album"
      title="Download album"
      onClick={(e) => {
        e.stopPropagation();
        onDownloadAlbum(albumUrl);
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
});

/** Album card matching JAV VideoCard footer download button + aggregate album progress. */
const AlbumFeedCard = React.memo(function AlbumFeedCard({
  card,
  itemUrls,
  resolving,
  downloadsByUrl,
  onOpen,
  onDownloadAlbum,
  onCancelDownloads,
}: {
  card: EromeAlbumCard;
  itemUrls?: string[];
  resolving: boolean;
  downloadsByUrl: Map<string, DownloadSummary>;
  onOpen: (url: string) => void;
  onDownloadAlbum: (url: string) => void;
  onCancelDownloads: (downloads: DownloadSummary[]) => void;
}): React.ReactElement {

  return (
    <div
      onClick={() => onOpen(card.url)}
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
          aspectRatio: '16 / 10',
          borderRadius: 14,
          background: 'var(--surface-media)',
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {card.thumbnail ? (
          <img
            src={card.thumbnail}
            alt={card.title}
            loading="lazy"
            decoding="async"
            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          />
        ) : (
          <ImageIcon size={24} color="#4b5563" />
        )}

        {(card.video_count > 0 || card.image_count > 0) && (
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
            {card.video_count > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <Film size={11} color="#93c5fd" />
                {card.video_count}
              </span>
            )}
            {card.image_count > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <ImageIcon size={11} color="#d8b4fe" />
                {card.image_count}
              </span>
            )}
          </div>
        )}
      </div>

      <div
        style={{
          padding: '10px 11px',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          flex: 1,
          justifyContent: 'space-between',
        }}
      >
        <div
          title={card.title}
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
          {card.title}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span
            style={{
              fontSize: 12,
              color: 'var(--text-secondary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {card.author || 'Erome'}
          </span>
          <AlbumDownloadControl
            albumUrl={card.url}
            itemUrls={itemUrls}
            resolving={resolving}
            variant="card"
            downloadsByUrl={downloadsByUrl}
            onDownloadAlbum={onDownloadAlbum}
            onCancelDownloads={onCancelDownloads}
          />
        </div>
      </div>
    </div>
  );
});

export function EromePage({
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
}: EromePageProps): React.ReactElement {
  const queryClient = useQueryClient();
  const feedScrollRef = useRef<HTMLDivElement | null>(null);
  const lastResetNonceRef = useRef(homeResetNonce);
  const openedExternallyRef = useRef(false);
  const lastExternalNonceRef = useRef(0);

  // Navigation & view state
  const [viewMode, setViewMode] = useState<EromeViewMode>('feed');
  const [returnViewOnBack, setReturnViewOnBack] = useState<'feed' | 'bulk'>('feed');

  // Feed & search state (Trending albums by default)
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [feedUrl, setFeedUrl] = useState(DEFAULT_TRENDING_URL);
  const [page, setPage] = useState(1);

  // Album detail state
  const [activeAlbum, setActiveAlbum] = useState<EromeAlbum | null>(null);
  const [loadingAlbum, setLoadingAlbum] = useState(false);
  const [albumError, setAlbumError] = useState<string | null>(null);
  const [albumLayout, setAlbumLayout] = useState<AlbumLayoutMode>('list');
  const [filter, setFilter] = useState<MediaFilter>('all');

  // Inline video playback & Grid lightbox state (zero-leak preview lifecycle)
  const [playingVideoItem, setPlayingVideoItem] = useState<EromeMediaItem | null>(null);
  const [lightboxItemId, setLightboxItemId] = useState<string | null>(null);
  const [previewSession, setPreviewSession] = useState<PreviewSessionInfo | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [externalNotice, setExternalNotice] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const activeSessionRef = useRef<PreviewSessionInfo | null>(null);
  const handedOffTokensRef = useRef<Set<string>>(new Set());
  const previewReqIdRef = useRef(0);

  // Cache of fetched album URLs -> item URLs so feed cards show aggregate progress
  const [albumItemUrlsByAlbum, setAlbumItemUrlsByAlbum] = useState<Record<string, string[]>>({});
  const [resolvingAlbumUrls, setResolvingAlbumUrls] = useState<Set<string>>(() => new Set());

  // 2-step Bulk Download state
  const [bulkStep, setBulkStep] = useState<1 | 2>(1);
  const [bulkUrlsText, setBulkUrlsText] = useState('');
  const [bulkFetching, setBulkFetching] = useState(false);
  const [bulkProgress, setBulkProgress] = useState({ done: 0, total: 0 });
  const [bulkAlbums, setBulkAlbums] = useState<EromeAlbum[]>([]);
  const [bulkErrors, setBulkErrors] = useState<Array<{ url: string; error: string }>>([]);

  const trimmedInput = searchInput.trim();
  const inputIsUrl = ALBUM_URL_RE.test(trimmedInput) || PROFILE_URL_RE.test(trimmedInput);

  useEffect(() => {
    if (!trimmedInput || inputIsUrl) {
      setDebouncedQuery('');
      setPage(1);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmedInput);
      setPage(1);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [trimmedInput, inputIsUrl]);

  const isSearching = debouncedQuery.length > 0;

  const feedQuery = useQuery({
    queryKey: ['erome-browse', feedUrl, page],
    queryFn: () => window.api.eromeBrowse({ url: feedUrl, page }),
    enabled: isActive && sidecarReady && !isVerifying && viewMode === 'feed' && !isSearching,
  });

  const searchQuery = useQuery({
    queryKey: ['erome-search', debouncedQuery, page],
    queryFn: () => window.api.eromeSearch({ query: debouncedQuery, page }),
    enabled: isActive && sidecarReady && !isVerifying && viewMode === 'feed' && isSearching,
  });

  const activeFeedQuery = isSearching ? searchQuery : feedQuery;
  const feedItems = activeFeedQuery.data?.items ?? [];
  const hasMore = activeFeedQuery.data?.has_more ?? false;

  useAutoVpnPrompt({
    enabled: isActive && !isVerifying && viewMode === 'feed' && activeFeedQuery.isError,
    error: activeFeedQuery.error,
    errorSignature: `erome|${feedUrl}|${debouncedQuery}|${page}|${activeFeedQuery.errorUpdatedAt}`,
    siteKey: 'erome',
    siteName: 'Erome',
    vpnSites,
    onPromptVpn,
    onRetry: () => {
      void activeFeedQuery.refetch();
    },
  });

  const teardownVideoElement = useCallback(() => {
    const el = videoRef.current;
    if (el) {
      el.pause();
      el.removeAttribute('src');
      el.src = '';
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

  // Reset to Erome home feed when active sidebar item is clicked again
  useEffect(() => {
    if (homeResetNonce === lastResetNonceRef.current) return;
    lastResetNonceRef.current = homeResetNonce;
    openedExternallyRef.current = false;
    setPlayingVideoItem(null);
    setLightboxItemId(null);
    setActiveAlbum(null);
    setAlbumError(null);
    setViewMode('feed');
    setSearchInput('');
    setDebouncedQuery('');
    setFeedUrl(DEFAULT_TRENDING_URL);
    setPage(1);
    if (feedScrollRef.current) {
      feedScrollRef.current.scrollTop = 0;
    }
  }, [homeResetNonce]);

  useEffect(() => {
    if (feedScrollRef.current) {
      feedScrollRef.current.scrollTop = 0;
    }
  }, [page, feedUrl, debouncedQuery]);

  // Stop any playing video preview when switching away from Erome tab
  useEffect(() => {
    if (!isActive) {
      setPlayingVideoItem(null);
      setLightboxItemId(null);
    }
  }, [isActive]);

  // Direct preview fast-path lifecycle with monotonic request ID guard & zero-leak cleanup
  useEffect(() => {
    const reqId = ++previewReqIdRef.current;
    stopActivePreviewSession();
    teardownVideoElement();
    setPreviewSession(null);
    setPreviewError(null);
    setExternalNotice(null);

    if (!playingVideoItem || !activeAlbum || viewMode !== 'album' || !isActive) {
      setPreviewLoading(false);
      return;
    }

    setPreviewLoading(true);
    void window.api
      .startPreview({
        url: playingVideoItem.url,
        directUrl: playingVideoItem.url,
        referer: playingVideoItem.referer || activeAlbum.url,
      })
      .then((info) => {
        if (reqId !== previewReqIdRef.current) {
          void window.api.stopPreview(info.token);
          return;
        }
        activeSessionRef.current = info;
        setPreviewSession(info);
        setPreviewLoading(false);
      })
      .catch((err) => {
        if (reqId !== previewReqIdRef.current) return;
        setPreviewError(err instanceof Error ? err.message : String(err));
        setPreviewLoading(false);
      });

    return () => {
      previewReqIdRef.current += 1;
      stopActivePreviewSession();
      teardownVideoElement();
    };
  }, [
    playingVideoItem?.id,
    playingVideoItem?.url,
    activeAlbum?.url,
    viewMode,
    isActive,
    stopActivePreviewSession,
    teardownVideoElement,
  ]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !previewSession) return;
    el.src = previewSession.url;
    void el.play().catch(() => {});
  }, [previewSession]);

  const recordAlbumUrls = useCallback((album: EromeAlbum) => {
    setAlbumItemUrlsByAlbum((prev) => ({
      ...prev,
      [album.url]: album.items.map((it) => it.url),
    }));
  }, []);

  const openAlbum = useCallback(
    async (rawUrl: string, fromView: 'feed' | 'bulk' = 'feed', preloaded?: EromeAlbum) => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return;
      setReturnViewOnBack(fromView);
      setPlayingVideoItem(null);
      setLightboxItemId(null);
      setAlbumError(null);

      if (preloaded) {
        recordAlbumUrls(preloaded);
        setActiveAlbum(preloaded);
        setFilter('all');
        setViewMode('album');
        return;
      }

      setLoadingAlbum(true);
      setViewMode('album');
      try {
        const fetched = await window.api.eromeFetchAlbum(trimmed);
        recordAlbumUrls(fetched);
        setActiveAlbum(fetched);
        setFilter('all');
      } catch (err) {
        if (isVpnBlockError(err) && onPromptVpn && !vpnSites.includes('erome')) {
          onPromptVpn({
            siteKey: 'erome',
            siteName: 'Erome',
            onRetry: () => openAlbum(trimmed, fromView),
          });
        }
        setAlbumError(err instanceof Error ? err.message : String(err));
        setActiveAlbum(null);
      } finally {
        setLoadingAlbum(false);
      }
    },
    [recordAlbumUrls]
  );

  useEffect(() => {
    if (!externalTarget || externalTarget.nonce === lastExternalNonceRef.current) return;
    lastExternalNonceRef.current = externalTarget.nonce;
    if (externalTarget.kind === 'album') {
      openedExternallyRef.current = true;
      void openAlbum(externalTarget.url, 'feed');
    } else {
      openedExternallyRef.current = false;
      setPlayingVideoItem(null);
      setLightboxItemId(null);
      setActiveAlbum(null);
      setAlbumError(null);
      setDebouncedQuery('');
      setSearchInput('');
      setFeedUrl(externalTarget.url);
      setPage(1);
      setViewMode('feed');
      onExternalBack?.();
    }
  }, [externalTarget, openAlbum, onExternalBack]);

  const handleDownloadAlbumFromCard = useCallback(
    async (albumUrl: string, preloaded?: EromeAlbum) => {
      if (preloaded) {
        recordAlbumUrls(preloaded);
        const pendingItems = albumToEnqueueItems(preloaded).filter(
          (it) => downloadsByUrl.get(it.url)?.state !== 'completed'
        );
        if (pendingItems.length > 0) {
          await onEnqueueItems(pendingItems);
        }
        return;
      }
      setResolvingAlbumUrls((prev) => new Set(prev).add(albumUrl));
      try {
        const fetched = await window.api.eromeFetchAlbum(albumUrl);
        recordAlbumUrls(fetched);
        const pendingItems = albumToEnqueueItems(fetched).filter(
          (it) => downloadsByUrl.get(it.url)?.state !== 'completed'
        );
        if (pendingItems.length > 0) {
          await onEnqueueItems(pendingItems);
        }
      } catch (err) {
        setAlbumError(err instanceof Error ? err.message : String(err));
      } finally {
        setResolvingAlbumUrls((prev) => {
          const next = new Set(prev);
          next.delete(albumUrl);
          return next;
        });
      }
    },
    [downloadsByUrl, onEnqueueItems, recordAlbumUrls]
  );

  const handleCancelAlbumDownloads = useCallback(
    async (downloads: DownloadSummary[]) => {
      await Promise.all(downloads.map((d) => onCancelDownload(d)));
    },
    [onCancelDownload]
  );

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedInput) return;
    if (ALBUM_URL_RE.test(trimmedInput)) {
      void openAlbum(trimmedInput, 'feed');
    } else if (PROFILE_URL_RE.test(trimmedInput)) {
      setDebouncedQuery('');
      setFeedUrl(trimmedInput);
      setPage(1);
      setViewMode('feed');
    } else {
      setDebouncedQuery(trimmedInput);
      setPage(1);
      setViewMode('feed');
    }
  };

  const handleRefreshFeed = () => {
    if (isSearching) {
      void queryClient.invalidateQueries({ queryKey: ['erome-search'] });
    } else {
      void queryClient
        .fetchQuery({
          queryKey: ['erome-browse', feedUrl, page],
          queryFn: () => window.api.eromeBrowse({ url: feedUrl, page, forceRefresh: true }),
          staleTime: 0,
        })
        .catch(() => {});
    }
  };

  const filteredItems = useMemo(() => {
    if (!activeAlbum) return [];
    if (filter === 'all') return activeAlbum.items;
    return activeAlbum.items.filter((it) => it.kind === filter);
  }, [activeAlbum, filter]);

  const lightboxIndex = useMemo(() => {
    if (!lightboxItemId) return -1;
    return filteredItems.findIndex((it) => it.id === lightboxItemId);
  }, [filteredItems, lightboxItemId]);

  const lightboxItem = lightboxIndex >= 0 ? filteredItems[lightboxIndex] : null;

  useEffect(() => {
    if (!lightboxItem) {
      if (albumLayout === 'grid') setPlayingVideoItem(null);
      return;
    }
    if (lightboxItem.kind === 'video') {
      setPlayingVideoItem(lightboxItem);
    } else {
      setPlayingVideoItem(null);
    }
  }, [lightboxItem, albumLayout]);

  useEffect(() => {
    if (viewMode !== 'album' || !lightboxItem) return;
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
    if (res.ok) {
      setExternalNotice(`Opened in ${res.player ?? 'external player'}.`);
    } else {
      handedOffTokensRef.current.delete(previewSession.token);
      setExternalNotice(res.error ?? 'Failed to open external player.');
    }
  };

  // Bulk Step 1 -> Step 2 handler
  const parsedBulk = useMemo(() => parseAlbumUrlsInput(bulkUrlsText), [bulkUrlsText]);

  const handleBulkProceed = async () => {
    if (parsedBulk.valid.length === 0) return;
    setBulkFetching(true);
    setBulkProgress({ done: 0, total: parsedBulk.valid.length });
    setBulkAlbums([]);
    setBulkErrors([]);

    const urls = parsedBulk.valid;
    const results: Array<EromeAlbum | null> = new Array(urls.length).fill(null);
    const errs: Array<{ url: string; error: string }> = [];
    let cursor = 0;
    let completed = 0;

    const worker = async () => {
      while (cursor < urls.length) {
        const idx = cursor++;
        const targetUrl = urls[idx];
        try {
          const alb = await window.api.eromeFetchAlbum(targetUrl);
          results[idx] = alb;
          recordAlbumUrls(alb);
        } catch (err) {
          errs.push({
            url: targetUrl,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          completed += 1;
          setBulkProgress({ done: completed, total: urls.length });
        }
      }
    };

    const workerCount = Math.min(4, urls.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const loaded = results.filter((a): a is EromeAlbum => a !== null);
    setBulkAlbums(loaded);
    setBulkErrors(errs);
    setBulkFetching(false);
    setBulkStep(2);
  };

  const handleBulkDownloadAll = async () => {
    const allItems = bulkAlbums.flatMap((alb) => albumToEnqueueItems(alb));
    if (allItems.length === 0) return;
    await onEnqueueItems(allItems);
  };

  const renderHoverDownloadOverlay = (item: EromeMediaItem, compact = false) => {
    const dl = downloadsByUrl.get(item.url);
    const hasStatus = Boolean(dl && dl.state !== 'cancelled');
    return (
      <div
        className={`media-hover-overlay${hasStatus ? ' is-visible' : ''}`}
        style={{
          position: 'absolute',
          top: 10,
          right: 10,
          zIndex: 10,
        }}
      >
        <MediaDownloadButton
          item={item}
          download={dl}
          compact={compact}
          onDownload={(it) => activeAlbum && void onEnqueueItems([itemToEnqueueItem(it, activeAlbum)])}
          onCancel={(d) => void onCancelDownload(d)}
        />
      </div>
    );
  };

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0 }}>
      {/* VIEW 1: FEED (Trending albums by default + Search + Bulk Download button) */}
      {viewMode === 'feed' && (
        <>
          <form
            onSubmit={handleSearchSubmit}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            {platformSelect}

            <div style={{ position: 'relative', flex: 1, minWidth: 220, display: 'flex', alignItems: 'center' }}>
              <Search
                size={15}
                style={{ position: 'absolute', left: 14, color: 'var(--text-muted)', pointerEvents: 'none' }}
              />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search trending Erome albums, or paste an album / profile URL…"
                className="input-theme"
                style={{
                  height: 40,
                  padding: '0 36px 0 38px',
                }}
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
                style={{
                  height: 40,
                  padding: '0 16px',
                  borderRadius: 9999,
                  fontSize: 13,
                  flexShrink: 0,
                }}
              >
                {ALBUM_URL_RE.test(trimmedInput) ? 'Open Album' : 'Open Profile'}
              </button>
            )}

            <button
              type="button"
              title="Bulk Download Albums"
              onClick={() => {
                setBulkStep(1);
                setViewMode('bulk');
              }}
              className="btn-base btn-outline"
              style={{
                height: 40,
                padding: '0 14px',
                borderRadius: 9999,
                fontSize: 13,
                flexShrink: 0,
              }}
            >
              <Layers size={14} />
              <span>Bulk Download</span>
            </button>

            {availabilityButton}

            <button
              type="button"
              title="Refresh"
              disabled={activeFeedQuery.isFetching}
              onClick={handleRefreshFeed}
              className="btn-base btn-outline"
              style={{ width: 40, height: 40, padding: 0, borderRadius: 9999, flexShrink: 0 }}
            >
              <RefreshCw
                size={15}
                className={activeFeedQuery.isFetching ? 'spin' : undefined}
              />
            </button>
          </form>

          {statusBanner}

          {albumError && (
            <div style={errorBannerStyle}>{albumError}</div>
          )}

          {PROFILE_URL_RE.test(feedUrl) && !isSearching && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="pill-base pill-info" style={{ padding: '5px 12px', fontSize: 12 }}>
                <span>Profile: {feedUrl.replace(/^https?:\/\/(?:www\.)?erome\.com\//i, '')}</span>
                <button
                  type="button"
                  onClick={() => {
                    setFeedUrl(DEFAULT_TRENDING_URL);
                    setPage(1);
                  }}
                  style={{ border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0, display: 'inline-flex' }}
                >
                  <X size={12} />
                </button>
              </span>
            </div>
          )}

          {isVerifying ? (
            <div style={centeredStateStyle}>
              <WindowsBootSpinner />
              <span>Waiting for Cloudflare verification…</span>
            </div>
          ) : activeFeedQuery.isError ? (
            <div className="pill-base pill-error" style={{ alignSelf: 'flex-start', padding: '8px 14px', fontSize: 13 }}>
              {isSearching ? 'Search failed' : 'Failed to load trending albums'}:{' '}
              {activeFeedQuery.error instanceof Error ? activeFeedQuery.error.message : 'Unknown error'}
            </div>
          ) : activeFeedQuery.isLoading ? (
            <div style={centeredStateStyle}>
              <WindowsBootSpinner />
              <span>{isSearching ? 'Searching Erome…' : 'Loading trending albums…'}</span>
            </div>
          ) : feedItems.length === 0 ? (
            <div style={centeredStateStyle}>
              {isSearching ? 'No matching albums found.' : 'No albums returned.'}
            </div>
          ) : (
            <div ref={feedScrollRef} style={{ flex: 1, overflowY: 'auto', paddingRight: 4 }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
                  gap: 16,
                }}
              >
                {feedItems.map((card) => (
                  <AlbumFeedCard
                    key={card.url}
                    card={card}
                    itemUrls={albumItemUrlsByAlbum[card.url]}
                    resolving={resolvingAlbumUrls.has(card.url)}
                    downloadsByUrl={downloadsByUrl}
                    onOpen={(u) => void openAlbum(u, 'feed')}
                    onDownloadAlbum={(u) => void handleDownloadAlbumFromCard(u)}
                    onCancelDownloads={(dls) => void handleCancelAlbumDownloads(dls)}
                  />
                ))}
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 10,
                  padding: '22px 0 18px',
                }}
              >
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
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
                  onClick={() => setPage((p) => p + 1)}
                  className="btn-base btn-outline"
                  style={{ width: 34, height: 34, padding: 0, borderRadius: 9999 }}
                >
                  <ChevronRight size={15} />
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* VIEW 2: ALBUM DETAIL (Download Album at top, layout switch, 80% list / grid with hover download overlay) */}
      {viewMode === 'album' && (
        <>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
              padding: '2px 0',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
              <button
                type="button"
                onClick={() => {
                  setPlayingVideoItem(null);
                  setLightboxItemId(null);
                  setActiveAlbum(null);
                  setAlbumError(null);
                  if (openedExternallyRef.current && onExternalBack) {
                    openedExternallyRef.current = false;
                    setViewMode('feed');
                    onExternalBack();
                  } else {
                    setViewMode(returnViewOnBack);
                  }
                }}
                className="btn-base btn-outline"
                style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
              >
                <ArrowLeft size={14} />
                <span>Back</span>
              </button>

              {activeAlbum && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                  <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>
                    {activeAlbum.title}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {activeAlbum.author ? `${activeAlbum.author} · ` : ''}
                    {activeAlbum.video_count} video{activeAlbum.video_count === 1 ? '' : 's'} ·{' '}
                    {activeAlbum.image_count} image{activeAlbum.image_count === 1 ? '' : 's'}
                  </div>
                </div>
              )}
            </div>

            {activeAlbum && (
              <AlbumDownloadControl
                albumUrl={activeAlbum.url}
                itemUrls={albumItemUrlsByAlbum[activeAlbum.url] ?? activeAlbum.items.map((it) => it.url)}
                resolving={resolvingAlbumUrls.has(activeAlbum.url)}
                disabled={activeAlbum.items.length === 0}
                variant="header"
                downloadsByUrl={downloadsByUrl}
                onDownloadAlbum={() => void handleDownloadAlbumFromCard(activeAlbum.url, activeAlbum)}
                onCancelDownloads={(dls) => void handleCancelAlbumDownloads(dls)}
              />
            )}
          </div>

          {loadingAlbum ? (
            <div style={centeredStateStyle}>
              <WindowsBootSpinner />
              <span>Loading album…</span>
            </div>
          ) : albumError ? (
            <div style={errorBannerStyle}>{albumError}</div>
          ) : activeAlbum && (
            <>
              {/* Controls row above album contents: Filter pills + Layout switch */}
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
                      { id: 'all', label: `All (${activeAlbum.items.length})` },
                      { id: 'video', label: `Videos (${activeAlbum.video_count})` },
                      { id: 'image', label: `Images (${activeAlbum.image_count})` },
                    ] as const
                  ).map((f) => {
                    const active = filter === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setFilter(f.id)}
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
                  title={albumLayout === 'list' ? 'Switch to Grid Layout' : 'Switch to 80% List Layout'}
                  onClick={() => {
                    setLightboxItemId(null);
                    setAlbumLayout((prev) => (prev === 'list' ? 'grid' : 'list'));
                  }}
                  className="btn-base btn-outline"
                  style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
                >
                  {albumLayout === 'list' ? <LayoutGrid size={14} /> : <List size={14} />}
                  <span>{albumLayout === 'list' ? 'Switch to Grid' : 'Switch to List'}</span>
                </button>
              </div>

              <div style={{ flex: 1, overflowY: 'auto', paddingRight: 4 }}>
                {filteredItems.length === 0 ? (
                  <div style={centeredStateStyle}>No items match this filter.</div>
                ) : albumLayout === 'list' ? (
                  /* 80% width vertical list of album contents with hover download overlay */
                  <div
                    style={{
                      width: '80%',
                      margin: '0 auto',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 16,
                      paddingBottom: 24,
                    }}
                  >
                    {filteredItems.map((item) => {
                      const isPlaying = playingVideoItem?.id === item.id;
                      return (
                        <div
                          key={item.id}
                          className="card-theme smooth-corners media-hover-container"
                          style={{
                            position: 'relative',
                            width: '100%',
                            borderRadius: 18,
                            overflow: 'hidden',
                          }}
                        >
                          {renderHoverDownloadOverlay(item)}

                          {item.kind === 'image' ? (
                            <img
                              src={item.media_src}
                              alt={item.filename}
                              loading="lazy"
                              decoding="async"
                              style={{
                                width: '100%',
                                height: 'auto',
                                maxHeight: '85vh',
                                objectFit: 'contain',
                                display: 'block',
                                margin: '0 auto',
                              }}
                            />
                          ) : isPlaying ? (
                            <div style={{ display: 'flex', flexDirection: 'column', background: '#080a0e' }}>
                              {previewLoading && (
                                <div style={{ padding: 48, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, color: '#9ca3af', fontSize: 13 }}>
                                  <WindowsBootSpinner size={30} dotSize={4} />
                                  <span>Starting stream…</span>
                                </div>
                              )}
                              {previewError && (
                                <div style={{ padding: 24, textAlign: 'center', color: '#f87171', fontSize: 13 }}>
                                  {previewError}
                                </div>
                              )}
                              <video
                                ref={videoRef}
                                controls
                                playsInline
                                style={{
                                  width: '100%',
                                  maxHeight: '78vh',
                                  display: previewSession && !previewError ? 'block' : 'none',
                                }}
                              />
                              {previewSession && (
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
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                    {externalNotice && (
                                      <span style={{ color: '#93c5fd' }}>{externalNotice}</span>
                                    )}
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
                              {item.thumbnail ? (
                                <img
                                  src={item.thumbnail}
                                  alt={item.filename}
                                  loading="lazy"
                                  decoding="async"
                                  style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                                />
                              ) : (
                                <Film size={40} color="#4b5563" />
                              )}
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
                ) : (
                  /* Grid layout of album contents with hover download overlay */
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
                      gap: 12,
                      paddingBottom: 20,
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
                          borderRadius: 10,
                          overflow: 'hidden',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        {renderHoverDownloadOverlay(item, true)}

                        {item.kind === 'image' ? (
                          <img
                            src={item.media_src}
                            alt={item.filename}
                            loading="lazy"
                            decoding="async"
                            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                          />
                        ) : (
                          <>
                            {item.thumbnail ? (
                              <img
                                src={item.thumbnail}
                                alt={item.filename}
                                loading="lazy"
                                decoding="async"
                                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                              />
                            ) : (
                              <Film size={28} color="#4b5563" />
                            )}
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
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {/* Grid Lightbox / Video Modal */}
          {lightboxItem &&
            activeAlbum &&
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
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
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
                  {lightboxItem.kind === 'video' && previewSession && (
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
                  <MediaDownloadButton
                    item={lightboxItem}
                    download={downloadsByUrl.get(lightboxItem.url)}
                    onDownload={(it) => void onEnqueueItems([itemToEnqueueItem(it, activeAlbum)])}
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
                  <img
                    src={lightboxItem.media_src}
                    alt={lightboxItem.filename}
                    decoding="async"
                    style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
                  />
                ) : (
                  <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    {previewLoading && (
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, color: '#9ca3af' }}>
                        <WindowsBootSpinner size={32} dotSize={4} />
                        <span>Starting stream…</span>
                      </div>
                    )}
                    {previewError && <span style={{ color: '#f87171' }}>{previewError}</span>}
                    <video
                      ref={videoRef}
                      controls
                      playsInline
                      style={{
                        maxWidth: '100%',
                        maxHeight: '100%',
                        display: previewSession && !previewError ? 'block' : 'none',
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

      {/* VIEW 3: 2-STEP BULK DOWNLOAD */}
      {viewMode === 'bulk' && (
        <>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              padding: '2px 0',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <button
                type="button"
                onClick={() => {
                  if (bulkStep === 2) {
                    setBulkStep(1);
                  } else {
                    setViewMode('feed');
                  }
                }}
                className="btn-base btn-outline"
                style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
              >
                <ArrowLeft size={14} />
                <span>{bulkStep === 2 ? 'Edit URLs' : 'Back to Feed'}</span>
              </button>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>
                  Bulk Album Download — Step {bulkStep} of 2
                </span>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {bulkStep === 1
                    ? 'Paste multiple Erome album URLs (one per line), then proceed.'
                    : `${bulkAlbums.length} album${bulkAlbums.length === 1 ? '' : 's'} fetched · ${bulkAlbums.reduce((sum, a) => sum + a.items.length, 0)} total media files`}
                </span>
              </div>
            </div>

            {bulkStep === 2 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button
                  type="button"
                  onClick={() => setViewMode('feed')}
                  className="btn-base btn-outline"
                  style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
                >
                  Back to Feed
                </button>
                <button
                  type="button"
                  disabled={bulkAlbums.length === 0}
                  onClick={() => void handleBulkDownloadAll()}
                  className="btn-base btn-primary"
                  style={{
                    height: 34,
                    padding: '0 16px',
                    borderRadius: 9999,
                    fontSize: 13,
                    fontWeight: 600,
                  }}
                >
                  <Download size={14} />
                  <span>Download All</span>
                </button>
              </div>
            )}
          </div>

          {bulkStep === 1 && (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0 }}>
              <textarea
                value={bulkUrlsText}
                onChange={(e) => setBulkUrlsText(e.target.value)}
                placeholder={
                  'Paste N Erome album URLs (one per line):\nhttps://www.erome.com/a/abc123\nhttps://www.erome.com/a/xyz789'
                }
                className="input-theme"
                style={{
                  flex: 1,
                  minHeight: 220,
                  padding: 16,
                  borderRadius: 18,
                  fontSize: 13,
                  lineHeight: 1.55,
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  resize: 'none',
                }}
              />

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{parsedBulk.valid.length}</span>{' '}
                  valid album URL{parsedBulk.valid.length === 1 ? '' : 's'} detected
                  {parsedBulk.invalid.length > 0 && (
                    <span style={{ color: '#d97706', marginLeft: 10 }}>
                      ({parsedBulk.invalid.length} non-album line{parsedBulk.invalid.length === 1 ? '' : 's'} ignored)
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  disabled={bulkFetching || parsedBulk.valid.length === 0}
                  onClick={() => void handleBulkProceed()}
                  className="btn-base btn-primary"
                  style={{
                    height: 38,
                    padding: '0 20px',
                    borderRadius: 9999,
                    fontSize: 13,
                    fontWeight: 600,
                  }}
                >
                  {bulkFetching && <WindowsBootSpinner size={15} dotSize={2.6} color="currentColor" label="Fetching albums" />}
                  <span>
                    {bulkFetching
                      ? `Fetching ${bulkProgress.done} / ${bulkProgress.total}…`
                      : 'Proceed'}
                  </span>
                </button>
              </div>
            </div>
          )}

          {bulkStep === 2 && (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0 }}>
              {bulkErrors.length > 0 && (
                <div style={errorBannerStyle}>
                  Failed to fetch {bulkErrors.length} URL{bulkErrors.length === 1 ? '' : 's'}:{' '}
                  {bulkErrors.map((e) => `${e.url} (${e.error})`).join('; ')}
                </div>
              )}

              {bulkAlbums.length === 0 ? (
                <div style={centeredStateStyle}>No albums could be loaded from those URLs.</div>
              ) : (
                <div style={{ flex: 1, overflowY: 'auto', paddingRight: 4 }}>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
                      gap: 14,
                    }}
                  >
                    {bulkAlbums.map((alb) => (
                      <AlbumFeedCard
                        key={alb.url}
                        card={{
                          id: alb.url.split('/').pop() || alb.url,
                          url: alb.url,
                          title: alb.title,
                          thumbnail: alb.cover,
                          author: alb.author,
                          video_count: alb.video_count,
                          image_count: alb.image_count,
                        }}
                        itemUrls={albumItemUrlsByAlbum[alb.url]}
                        resolving={false}
                        downloadsByUrl={downloadsByUrl}
                        onOpen={(u) => void openAlbum(u, 'bulk', alb)}
                        onDownloadAlbum={(u) => void handleDownloadAlbumFromCard(u, alb)}
                        onCancelDownloads={(dls) => void handleCancelAlbumDownloads(dls)}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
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
