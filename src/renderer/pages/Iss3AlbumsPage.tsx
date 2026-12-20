import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Image as ImageIcon,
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
} from '../../shared/ipc';
import { WindowsBootSpinner } from '../components/WindowsBootSpinner';
import { useShallow } from 'zustand/react/shallow';
import type { JobTelemetry } from '../../shared/ws-protocol';
import { useTelemetryStore } from '../stores/telemetry-store';
import { isVpnBlockError, useAutoVpnPrompt, type VpnPromptRequest } from '../utils/vpn';

type ViewMode = 'feed' | 'album';

const DEFAULT_FEED_URL = 'https://www.indiansexstories3.com/category/indian-sex-photos/';
const ALBUM_URL_RE = /^https?:\/\/(?:www\.)?indiansexstories3\.com\/indian-sex-photos\/[^/?#]+/i;

interface Iss3AlbumsPageProps {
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
  externalTarget?: { url: string; nonce: number } | null;
  onExternalBack?: () => void;
  vpnSites?: string[];
  onPromptVpn?: (req: VpnPromptRequest) => void;
}

function itemToEnqueueItem(item: EromeMediaItem, album: EromeAlbum): DownloadEnqueueItem {
  return {
    url: item.url,
    title: item.filename,
    site_name: album.site_name || 'IndianSexStories3 Photos',
    thumbnail_url: '',
    bucket: 'albums',
    sub_dir: album.sub_dir || album.title || 'IndianSexStories3 Photos',
    mode: 'direct_file',
    resolved_url: item.url,
    headers: { Referer: item.referer || album.url || DEFAULT_FEED_URL },
    extension: item.ext,
  };
}

function albumToEnqueueItems(album: EromeAlbum): DownloadEnqueueItem[] {
  return album.items.map((item) => itemToEnqueueItem(item, album));
}

const PhotoDownloadButton = React.memo(function PhotoDownloadButton({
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

  const bytesDown = telemetry?.bytes_downloaded ?? download.commit_byte_offset;
  let pct = 0;
  if (telemetry !== undefined) {
    pct = telemetry.percent;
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
  variant = 'card',
  downloadsByUrl,
  onDownloadAlbum,
  onCancelDownloads,
}: {
  albumUrl: string;
  itemUrls?: string[];
  resolving: boolean;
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
    const total = itemUrls?.length ?? 0;

    let pctSum = 0;
    for (const d of albumDownloads) {
      if (d.state === 'completed') {
        pctSum += 100;
      } else if (d.state !== 'cancelled') {
        const t = telemetryMap[d.id];
        if (t && t.percent >= 0) {
          pctSum += Math.min(100, t.percent);
        } else if (d.total_bytes > 0) {
          pctSum += Math.min(100, (d.commit_byte_offset / d.total_bytes) * 100);
        }
      }
    }
    const avgPct = total > 0 ? Math.round(pctSum / total) : 0;

    return { active, completed, total, avgPct };
  }, [itemUrls, albumDownloads, telemetryMap]);

  const isHeader = variant === 'header';

  if (resolving) {
    return (
      <span
        className={isHeader ? 'status-pill-info' : undefined}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: isHeader ? 34 : 28,
          padding: isHeader ? '0 14px' : '0 10px',
          borderRadius: 999,
          ...(isHeader
            ? {}
            : {
                background: 'rgba(15, 17, 21, 0.88)',
                border: '1px solid rgba(59, 130, 246, 0.45)',
                color: '#93c5fd',
              }),
          fontSize: 12,
          fontWeight: 600,
        }}
      >
        <WindowsBootSpinner size={12} dotSize={2.2} color="currentColor" label="Resolving album" />
        <span>Fetching…</span>
      </span>
    );
  }

  if (stats.active.length > 0) {
    return (
      <button
        type="button"
        title="Click to cancel active downloads"
        onClick={(e) => {
          e.stopPropagation();
          onCancelDownloads(stats.active);
        }}
        className={isHeader ? 'status-pill-info' : undefined}
        style={{
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: isHeader ? 34 : 28,
          padding: isHeader ? '0 14px' : '0 10px',
          borderRadius: 999,
          ...(isHeader
            ? {}
            : {
                background: 'rgba(15, 17, 21, 0.88)',
                border: '1px solid rgba(59, 130, 246, 0.55)',
                color: '#93c5fd',
              }),
          fontSize: 12,
          fontWeight: 600,
          overflow: 'hidden',
          cursor: 'pointer',
        }}
      >
        <span
          style={{
            position: 'absolute',
            inset: 0,
            transform: `scaleX(${stats.avgPct / 100})`,
            transformOrigin: 'left',
            transition: 'transform 150ms linear',
            background: isHeader ? 'var(--status-fill)' : 'rgba(59, 130, 246, 0.35)',
            pointerEvents: 'none',
          }}
        />
        <Download size={12} style={{ position: 'relative', zIndex: 1 }} />
        <span style={{ position: 'relative', zIndex: 1 }}>
          {stats.completed}/{stats.total} · {stats.avgPct}%
        </span>
      </button>
    );
  }

  if (stats.total > 0 && stats.completed === stats.total) {
    return (
      <span
        className={isHeader ? 'status-pill-success' : undefined}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          height: isHeader ? 34 : 28,
          padding: isHeader ? '0 14px' : '0 10px',
          borderRadius: 999,
          ...(isHeader
            ? {}
            : {
                background: 'rgba(11, 32, 25, 0.88)',
                border: '1px solid rgba(16, 185, 129, 0.5)',
                color: '#34d399',
              }),
          fontSize: 12,
          fontWeight: 600,
        }}
      >
        <Check size={13} />
        <span>All Saved ({stats.total})</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onDownloadAlbum(albumUrl);
      }}
      className={isHeader ? 'btn-base btn-primary' : undefined}
      style={
        isHeader
          ? { height: 34, padding: '0 16px', borderRadius: 9999, fontSize: 13, fontWeight: 600 }
          : {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              height: 28,
              padding: '0 10px',
              borderRadius: 999,
              border: '1px solid rgba(59, 130, 246, 0.45)',
              background: 'rgba(15, 17, 21, 0.85)',
              color: '#93c5fd',
              fontSize: 11.5,
              fontWeight: 600,
              cursor: 'pointer',
            }
      }
    >
      <Download size={13} />
      <span>{isHeader ? 'Download All' : 'Download'}</span>
    </button>
  );
});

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
      role="button"
      tabIndex={0}
      onClick={() => onOpen(card.url)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(card.url);
        }
      }}
      className="card-theme smooth-corners"
      style={{
        display: 'flex',
        flexDirection: 'column',
        borderRadius: 16,
        overflow: 'hidden',
        cursor: 'pointer',
        border: '1px solid var(--border-hairline)',
      }}
    >
      <div
        style={{
          position: 'relative',
          aspectRatio: '4 / 3',
          background: 'var(--surface-media-deep)',
          overflow: 'hidden',
        }}
      >
        {card.thumbnail ? (
          <img
            src={card.thumbnail}
            alt={card.title}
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
              color: 'var(--text-tertiary)',
            }}
          >
            <ImageIcon size={28} />
          </div>
        )}
        <div style={{ position: 'absolute', right: 8, bottom: 8 }}>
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

      <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div
          title={card.title}
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: 'var(--text-primary)',
            lineHeight: 1.35,
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {card.title}
        </div>
      </div>
    </div>
  );
});

export function Iss3AlbumsPage({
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
}: Iss3AlbumsPageProps): React.ReactElement {
  const queryClient = useQueryClient();
  const lastResetNonceRef = useRef(homeResetNonce);
  const openedExternallyRef = useRef(false);
  const lastExternalNonceRef = useRef(0);

  const [viewMode, setViewMode] = useState<ViewMode>('feed');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [page, setPage] = useState(1);

  const [activeAlbum, setActiveAlbum] = useState<EromeAlbum | null>(null);
  const [loadingAlbum, setLoadingAlbum] = useState(false);
  const [albumError, setAlbumError] = useState<string | null>(null);
  const [lightboxItemId, setLightboxItemId] = useState<string | null>(null);
  const [resolvingAlbumUrls, setResolvingAlbumUrls] = useState<Set<string>>(new Set());
  const [albumItemUrlsByAlbum, setAlbumItemUrlsByAlbum] = useState<Record<string, string[]>>({});

  useEffect(() => {
    if (homeResetNonce === lastResetNonceRef.current) return;
    lastResetNonceRef.current = homeResetNonce;
    openedExternallyRef.current = false;
    setViewMode('feed');
    setSearchInput('');
    setDebouncedQuery('');
    setPage(1);
    setActiveAlbum(null);
    setAlbumError(null);
    setLightboxItemId(null);
  }, [homeResetNonce]);

  const trimmedInput = searchInput.trim();
  const isAlbumUrlInput = ALBUM_URL_RE.test(trimmedInput);

  useEffect(() => {
    if (isAlbumUrlInput) return;
    const timer = window.setTimeout(() => {
      setDebouncedQuery((prev) => {
        if (prev !== trimmedInput) {
          setPage(1);
        }
        return trimmedInput;
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [trimmedInput, isAlbumUrlInput]);

  const isSearching = debouncedQuery.length > 0;

  const browseQuery = useQuery({
    queryKey: ['iss3-albums-browse', DEFAULT_FEED_URL, page],
    queryFn: () => window.api.iss3AlbumsBrowse({ url: DEFAULT_FEED_URL, page }),
    enabled: isActive && sidecarReady && !isVerifying && !isSearching && viewMode === 'feed',
    staleTime: 3 * 60 * 1000,
    placeholderData: (prev) => prev,
  });

  const searchQuery = useQuery({
    queryKey: ['iss3-albums-search', debouncedQuery, page],
    queryFn: () => window.api.iss3AlbumsSearch({ query: debouncedQuery, page }),
    enabled: isActive && sidecarReady && !isVerifying && isSearching && viewMode === 'feed',
    staleTime: 3 * 60 * 1000,
    placeholderData: (prev) => prev,
  });

  const activeFeedQuery = isSearching ? searchQuery : browseQuery;
  const feedData = activeFeedQuery.data;

  useAutoVpnPrompt({
    enabled: isActive && !isVerifying && viewMode === 'feed' && activeFeedQuery.isError,
    error: activeFeedQuery.error,
    errorSignature: `iss3_albums|${debouncedQuery}|${page}|${activeFeedQuery.errorUpdatedAt}`,
    siteKey: 'indiansexstories3_albums',
    siteName: 'IndianSexStories3 Photos',
    vpnSites,
    onPromptVpn,
    onRetry: () => {
      void activeFeedQuery.refetch();
    },
  });

  const recordAlbumUrls = useCallback((album: EromeAlbum) => {
    setAlbumItemUrlsByAlbum((prev) => ({
      ...prev,
      [album.url]: album.items.map((it) => it.url),
    }));
  }, []);

  const openAlbum = useCallback(
    async (rawUrl: string) => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return;
      setLightboxItemId(null);
      setAlbumError(null);
      setLoadingAlbum(true);
      setViewMode('album');
      try {
        const fetched = await window.api.iss3AlbumsFetchAlbum(trimmed);
        recordAlbumUrls(fetched);
        setActiveAlbum(fetched);
      } catch (err) {
        if (
          isVpnBlockError(err) &&
          onPromptVpn &&
          !vpnSites.includes('indiansexstories3_albums')
        ) {
          onPromptVpn({
            siteKey: 'indiansexstories3_albums',
            siteName: 'IndianSexStories3 Photos',
            onRetry: () => openAlbum(trimmed),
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
    openedExternallyRef.current = true;
    void openAlbum(externalTarget.url);
  }, [externalTarget, openAlbum]);

  const handleDownloadAlbum = useCallback(
    async (albumUrl: string, preloaded?: EromeAlbum) => {
      if (preloaded) {
        recordAlbumUrls(preloaded);
        const pending = albumToEnqueueItems(preloaded).filter(
          (it) => downloadsByUrl.get(it.url)?.state !== 'completed'
        );
        if (pending.length > 0) {
          await onEnqueueItems(pending);
        }
        return;
      }
      setResolvingAlbumUrls((prev) => new Set(prev).add(albumUrl));
      try {
        const fetched = await window.api.iss3AlbumsFetchAlbum(albumUrl);
        recordAlbumUrls(fetched);
        const pending = albumToEnqueueItems(fetched).filter(
          (it) => downloadsByUrl.get(it.url)?.state !== 'completed'
        );
        if (pending.length > 0) {
          await onEnqueueItems(pending);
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
      void openAlbum(trimmedInput);
    } else {
      setDebouncedQuery(trimmedInput);
      setPage(1);
      setViewMode('feed');
    }
  };

  const handleRefreshFeed = () => {
    if (isSearching) {
      void queryClient.invalidateQueries({ queryKey: ['iss3-albums-search'] });
    } else {
      void queryClient
        .fetchQuery({
          queryKey: ['iss3-albums-browse', DEFAULT_FEED_URL, page],
          queryFn: () =>
            window.api.iss3AlbumsBrowse({ url: DEFAULT_FEED_URL, page, forceRefresh: true }),
          staleTime: 0,
        })
        .catch(() => {});
    }
  };

  const items = activeAlbum?.items ?? [];
  const lightboxIndex = useMemo(() => {
    if (!lightboxItemId) return -1;
    return items.findIndex((it) => it.id === lightboxItemId);
  }, [items, lightboxItemId]);
  const lightboxItem = lightboxIndex >= 0 ? items[lightboxIndex] : null;

  useEffect(() => {
    if (viewMode !== 'album' || !lightboxItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxItemId(null);
      } else if (e.key === 'ArrowLeft' && lightboxIndex > 0) {
        setLightboxItemId(items[lightboxIndex - 1].id);
      } else if (e.key === 'ArrowRight' && lightboxIndex < items.length - 1) {
        setLightboxItemId(items[lightboxIndex + 1].id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [viewMode, lightboxItem, lightboxIndex, items]);

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0 }}>
      {viewMode === 'feed' && (
        <>
          <form
            onSubmit={handleSearchSubmit}
            style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', flexShrink: 0 }}
          >
            {platformSelect}

            <div style={{ position: 'relative', flex: 1, minWidth: 220, display: 'flex', alignItems: 'center' }}>
              <Search
                size={15}
                style={{
                  position: 'absolute',
                  left: 14,
                  color: 'var(--text-muted)',
                  pointerEvents: 'none',
                }}
              />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search photo galleries or paste an indiansexstories3.com/indian-sex-photos/… URL"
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
                    setPage(1);
                  }}
                  style={{
                    position: 'absolute',
                    right: 10,
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--text-tertiary)',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    padding: 4,
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>

            {isAlbumUrlInput && (
              <button
                type="submit"
                className="btn-base btn-primary"
                style={{ height: 40, padding: '0 16px', borderRadius: 9999, fontSize: 13, flexShrink: 0 }}
              >
                Open Gallery
              </button>
            )}

            {availabilityButton}

            <button
              type="button"
              title="Refresh"
              onClick={handleRefreshFeed}
              disabled={activeFeedQuery.isFetching}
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

          {isVerifying ? (
            <div style={centeredStateStyle}>
              <WindowsBootSpinner size={28} dotSize={4.5} label="Waiting for verification" />
              <span>Waiting for Cloudflare verification…</span>
            </div>
          ) : activeFeedQuery.isLoading && !feedData ? (
            <div style={centeredStateStyle}>
              <WindowsBootSpinner size={28} dotSize={4.5} label="Loading photo galleries" />
              <span>Loading photo galleries…</span>
            </div>
          ) : activeFeedQuery.isError ? (
            <div style={centeredStateStyle}>
              <div style={errorBannerStyle}>
                {activeFeedQuery.error instanceof Error
                  ? activeFeedQuery.error.message
                  : 'Failed to load photo galleries'}
              </div>
              <button
                type="button"
                onClick={handleRefreshFeed}
                className="btn-base btn-outline"
                style={{ height: 34, padding: '0 16px', borderRadius: 9999, fontSize: 13 }}
              >
                Retry
              </button>
            </div>
          ) : !feedData || feedData.items.length === 0 ? (
            <div style={centeredStateStyle}>
              <span>
                {isSearching
                  ? `No photo galleries found for "${debouncedQuery}".`
                  : 'No photo galleries available.'}
              </span>
            </div>
          ) : (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0 }}>
              <div style={{ flex: 1, overflowY: 'auto', paddingRight: 4 }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
                    gap: 14,
                  }}
                >
                  {feedData.items.map((card) => (
                    <AlbumFeedCard
                      key={card.url}
                      card={card}
                      itemUrls={albumItemUrlsByAlbum[card.url]}
                      resolving={resolvingAlbumUrls.has(card.url)}
                      downloadsByUrl={downloadsByUrl}
                      onOpen={(u) => void openAlbum(u)}
                      onDownloadAlbum={(u) => void handleDownloadAlbum(u)}
                      onCancelDownloads={(dls) => void handleCancelAlbumDownloads(dls)}
                    />
                  ))}
                </div>
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 10,
                  flexShrink: 0,
                }}
              >
                <button
                  type="button"
                  disabled={page <= 1 || activeFeedQuery.isFetching}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="btn-base btn-outline"
                  style={{ height: 32, padding: '0 12px', borderRadius: 9999, fontSize: 12.5 }}
                >
                  <ChevronLeft size={14} />
                  <span>Previous</span>
                </button>
                <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  Page {page}
                </span>
                <button
                  type="button"
                  disabled={!feedData.has_more || activeFeedQuery.isFetching}
                  onClick={() => setPage((p) => p + 1)}
                  className="btn-base btn-outline"
                  style={{ height: 32, padding: '0 12px', borderRadius: 9999, fontSize: 12.5 }}
                >
                  <span>Next</span>
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {viewMode === 'album' && (
        <>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
              <button
                type="button"
                onClick={() => {
                  setViewMode('feed');
                  setLightboxItemId(null);
                  setActiveAlbum(null);
                  setAlbumError(null);
                  if (openedExternallyRef.current && onExternalBack) {
                    openedExternallyRef.current = false;
                    onExternalBack();
                  }
                }}
                className="btn-base btn-outline"
                style={{ height: 34, padding: '0 12px', borderRadius: 9999, fontSize: 12.5 }}
              >
                <ArrowLeft size={14} />
                <span>Back</span>
              </button>
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 15,
                    fontWeight: 700,
                    color: 'var(--text-primary)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {activeAlbum?.title || 'Loading gallery…'}
                </div>
                {activeAlbum && (
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {activeAlbum.image_count} photo{activeAlbum.image_count === 1 ? '' : 's'}
                  </div>
                )}
              </div>
            </div>

            {activeAlbum && (
              <AlbumDownloadControl
                albumUrl={activeAlbum.url}
                itemUrls={activeAlbum.items.map((it) => it.url)}
                resolving={false}
                variant="header"
                downloadsByUrl={downloadsByUrl}
                onDownloadAlbum={(u) => void handleDownloadAlbum(u, activeAlbum)}
                onCancelDownloads={(dls) => void handleCancelAlbumDownloads(dls)}
              />
            )}
          </div>

          {loadingAlbum ? (
            <div style={centeredStateStyle}>
              <WindowsBootSpinner size={28} dotSize={4.5} label="Loading gallery" />
              <span>Loading gallery photos…</span>
            </div>
          ) : albumError || !activeAlbum ? (
            <div style={centeredStateStyle}>
              <div style={errorBannerStyle}>{albumError || 'Failed to load gallery'}</div>
            </div>
          ) : activeAlbum.items.length === 0 ? (
            <div style={centeredStateStyle}>No photos found in this gallery.</div>
          ) : (
            <div style={{ flex: 1, overflowY: 'auto', paddingRight: 4 }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
                  gap: 12,
                }}
              >
                {activeAlbum.items.map((item) => (
                  <div
                    key={item.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => setLightboxItemId(item.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setLightboxItemId(item.id);
                      }
                    }}
                    style={{
                      position: 'relative',
                      aspectRatio: '3 / 4',
                      borderRadius: 12,
                      overflow: 'hidden',
                      background: 'var(--surface-media-deep)',
                      border: '1px solid var(--border-hairline)',
                      cursor: 'pointer',
                    }}
                  >
                    <img
                      src={item.media_src}
                      alt={item.filename}
                      loading="lazy"
                      decoding="async"
                      style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                    />
                    <div style={{ position: 'absolute', right: 8, bottom: 8 }}>
                      <PhotoDownloadButton
                        item={item}
                        download={downloadsByUrl.get(item.url)}
                        compact
                        onDownload={(it) => void onEnqueueItems([itemToEnqueueItem(it, activeAlbum)])}
                        onCancel={(dl) => void onCancelDownload(dl)}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {lightboxItem &&
        activeAlbum &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            onClick={() => setLightboxItemId(null)}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 9999,
              background: 'rgba(0, 0, 0, 0.9)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 24,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                position: 'absolute',
                top: 16,
                left: 20,
                right: 20,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                color: '#f4f4f5',
                fontSize: 13,
              }}
            >
              <span>
                {lightboxIndex + 1} / {items.length} · {lightboxItem.filename}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <PhotoDownloadButton
                  item={lightboxItem}
                  download={downloadsByUrl.get(lightboxItem.url)}
                  onDownload={(it) => void onEnqueueItems([itemToEnqueueItem(it, activeAlbum)])}
                  onCancel={(dl) => void onCancelDownload(dl)}
                />
                <button
                  type="button"
                  aria-label="Close lightbox"
                  onClick={() => setLightboxItemId(null)}
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 999,
                    border: '1px solid rgba(255,255,255,0.2)',
                    background: 'rgba(24,24,27,0.8)',
                    color: '#fff',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                  }}
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {lightboxIndex > 0 && (
              <button
                type="button"
                aria-label="Previous photo"
                onClick={(e) => {
                  e.stopPropagation();
                  setLightboxItemId(items[lightboxIndex - 1].id);
                }}
                style={lightboxNavBtnStyle('left')}
              >
                <ChevronLeft size={22} />
              </button>
            )}

            <img
              src={lightboxItem.media_src}
              alt={lightboxItem.filename}
              decoding="async"
              onClick={(e) => e.stopPropagation()}
              style={{
                maxWidth: '90vw',
                maxHeight: '84vh',
                objectFit: 'contain',
                borderRadius: 8,
              }}
            />

            {lightboxIndex < items.length - 1 && (
              <button
                type="button"
                aria-label="Next photo"
                onClick={(e) => {
                  e.stopPropagation();
                  setLightboxItemId(items[lightboxIndex + 1].id);
                }}
                style={lightboxNavBtnStyle('right')}
              >
                <ChevronRight size={22} />
              </button>
            )}
          </div>,
          document.body
        )}
    </div>
  );
}

function lightboxNavBtnStyle(side: 'left' | 'right'): React.CSSProperties {
  return {
    position: 'absolute',
    top: '50%',
    [side]: 20,
    transform: 'translateY(-50%)',
    width: 42,
    height: 42,
    borderRadius: 999,
    border: '1px solid rgba(255,255,255,0.2)',
    background: 'rgba(24,24,27,0.78)',
    color: '#fff',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
  };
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
