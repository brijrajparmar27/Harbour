import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Film,
  Globe,
  Image as ImageIcon,
  Link2,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  X,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type {
  CoomerPostDetail,
  CoomerPostSummary,
  DownloadEnqueueItem,
  DownloadSummary,
  EromeAlbum,
  SidecarStatus,
  SiteInfo,
  SiteProbeResult,
} from '../../shared/ipc';
import type { JobTelemetry } from '../../shared/ws-protocol';
import { CoomerPage } from '../pages/CoomerPage';
import { EromePage } from '../pages/EromePage';
import { Iss3AlbumsPage } from '../pages/Iss3AlbumsPage';
import { useTelemetryStore } from '../stores/telemetry-store';
import {
  isVpnBlockError,
  isVpnEligibleProbe,
  useAutoVpnPrompt,
  type VpnPromptRequest,
} from '../utils/vpn';
import {
  TabAvailabilityCenterCard,
  TabCloudflareBanner,
  TabPendingSitesBanner,
  type CfBatchProgress,
} from './PlatformAvailabilityCard';
import { Select } from './ui/Select';
import { WindowsBootSpinner } from './WindowsBootSpinner';

export type AlbumSiteKey = 'erome' | 'coomer' | 'indiansexstories3_albums';
export type AlbumSiteSelection = 'all' | AlbumSiteKey;

export interface AlbumTabState {
  site: AlbumSiteSelection;
  page: number;
  searchInput: string;
  debouncedSearch: string;
  resetNonce: number;
}

export function createDefaultAlbumTabState(): AlbumTabState {
  return {
    site: 'all',
    page: 1,
    searchInput: '',
    debouncedSearch: '',
    resetNonce: 0,
  };
}

const EROME_DEFAULT_URL = 'https://www.erome.com/explore';
const ISS3_DEFAULT_URL = 'https://www.indiansexstories3.com/category/indian-sex-photos/';

const EROME_ALBUM_URL_RE = /^https?:\/\/(?:www\.)?erome\.com\/a\/([A-Za-z0-9_-]+)/i;
const EROME_PROFILE_URL_RE =
  /^https?:\/\/(?:www\.)?erome\.com\/(?!a\/|explore(?:\/|$)|search(?:\/|\?|$))[A-Za-z0-9._-]+/i;
const COOMER_POST_URL_RE =
  /^https?:\/\/(?:www\.)?coomer\.(?:st|su)\/([^/]+)\/user\/([^/]+)\/post\/([^/?#]+)/i;
const COOMER_CREATOR_URL_RE =
  /^https?:\/\/(?:www\.)?coomer\.(?:st|su)\/([^/]+)\/user\/([^/?#]+)/i;
const ISS3_ALBUM_URL_RE =
  /^https?:\/\/(?:www\.)?indiansexstories3\.com\/indian-sex-photos\/[^/?#]+/i;

function isAlbumSiteKey(key: string): key is AlbumSiteKey {
  return key === 'erome' || key === 'coomer' || key === 'indiansexstories3_albums';
}

function interleaveLists<T>(lists: T[][]): T[] {
  const result: T[] = [];
  const maxLen = lists.reduce((max, list) => Math.max(max, list.length), 0);
  for (let i = 0; i < maxLen; i += 1) {
    for (const list of lists) {
      if (i < list.length) {
        result.push(list[i]);
      }
    }
  }
  return result;
}

interface UnifiedAlbumCardItem {
  key: string;
  siteKey: AlbumSiteKey;
  siteName: string;
  url: string;
  title: string;
  thumbnail: string;
  author: string;
  videoCount: number;
  imageCount: number;
  externalLinksCount: number;
  coomerPost?: CoomerPostSummary;
}

type ExternalAlbumDetail =
  | { site: 'erome'; kind: 'album' | 'profile'; url: string; nonce: number }
  | {
      site: 'coomer';
      kind: 'post' | 'creator';
      service: string;
      user: string;
      postId?: string;
      nonce: number;
    }
  | { site: 'indiansexstories3_albums'; url: string; nonce: number };

type DetectedAlbumUrl =
  | { site: 'erome'; kind: 'album' | 'profile'; url: string; buttonLabel: string }
  | {
      site: 'coomer';
      kind: 'post' | 'creator';
      service: string;
      user: string;
      postId?: string;
      buttonLabel: string;
    }
  | { site: 'indiansexstories3_albums'; url: string; buttonLabel: string };

function detectAlbumUrl(raw: string): DetectedAlbumUrl | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (EROME_ALBUM_URL_RE.test(trimmed)) {
    return { site: 'erome', kind: 'album', url: trimmed, buttonLabel: 'Open Album' };
  }
  if (EROME_PROFILE_URL_RE.test(trimmed)) {
    return { site: 'erome', kind: 'profile', url: trimmed, buttonLabel: 'Open Profile' };
  }
  const coomerPostMatch = trimmed.match(COOMER_POST_URL_RE);
  if (coomerPostMatch) {
    return {
      site: 'coomer',
      kind: 'post',
      service: coomerPostMatch[1],
      user: coomerPostMatch[2],
      postId: coomerPostMatch[3],
      buttonLabel: 'Open Post',
    };
  }
  const coomerCreatorMatch = trimmed.match(COOMER_CREATOR_URL_RE);
  if (coomerCreatorMatch) {
    return {
      site: 'coomer',
      kind: 'creator',
      service: coomerCreatorMatch[1],
      user: coomerCreatorMatch[2],
      buttonLabel: 'Open Profile',
    };
  }
  if (ISS3_ALBUM_URL_RE.test(trimmed)) {
    return { site: 'indiansexstories3_albums', url: trimmed, buttonLabel: 'Open Gallery' };
  }
  return null;
}

function albumToEnqueueItems(album: EromeAlbum): DownloadEnqueueItem[] {
  const isIss3 = album.site_key === 'indiansexstories3_albums';
  const defaultReferer = isIss3 ? ISS3_DEFAULT_URL : 'https://www.erome.com/';
  return album.items.map((item) => ({
    url: item.url,
    title: item.filename,
    site_name: album.site_name || (isIss3 ? 'IndianSexStories3 Photos' : 'Erome'),
    thumbnail_url: item.kind === 'video' ? item.thumbnail : '',
    bucket: 'albums',
    sub_dir: album.sub_dir || album.title || (isIss3 ? 'IndianSexStories3 Photos' : 'Erome Album'),
    mode: item.kind === 'image' ? 'direct_file' : 'mp4_range',
    resolved_url: item.url,
    headers: { Referer: item.referer || album.url || defaultReferer },
    extension: item.ext,
  }));
}

function coomerPostToEnqueueItems(post: CoomerPostDetail): DownloadEnqueueItem[] {
  return post.items.map((item) => ({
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
  }));
}

const UnifiedCardDownloadButton = React.memo(function UnifiedCardDownloadButton({
  item,
  itemUrls,
  resolving,
  downloadsByUrl,
  onDownload,
  onCancelDownloads,
}: {
  item: UnifiedAlbumCardItem;
  itemUrls?: string[];
  resolving: boolean;
  downloadsByUrl: Map<string, DownloadSummary>;
  onDownload: (item: UnifiedAlbumCardItem) => void;
  onCancelDownloads: (downloads: DownloadSummary[]) => void;
}): React.ReactElement | null {
  const canDownload =
    item.siteKey !== 'coomer' || (item.coomerPost?.attachment_count ?? 0) > 0;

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
  }, [albumDownloads, itemUrls, telemetryMap]);

  if (!canDownload) return null;

  if (resolving) {
    return (
      <span
        className="pill-base pill-info"
        style={{ padding: '4px 10px', gap: 5, fontSize: 11, fontWeight: 600, flexShrink: 0 }}
      >
        <WindowsBootSpinner size={11} dotSize={1.8} color="currentColor" label="Resolving" />
        <span>Loading…</span>
      </span>
    );
  }

  if (stats.total > 0 && stats.completed === stats.total && stats.active.length === 0) {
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

  if (stats.active.length > 0) {
    const allQueued = stats.active.every((d) => d.state === 'queued');
    const label = allQueued
      ? `Queued (${stats.total})`
      : `${stats.completed}/${stats.total} · ${Math.round(stats.percent)}%`;
    return (
      <button
        type="button"
        title="Click to cancel active downloads"
        onClick={(e) => {
          e.stopPropagation();
          onCancelDownloads(stats.active);
        }}
        className="pill-base pill-info"
        style={{
          position: 'relative',
          padding: '4px 10px',
          border: 'none',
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
              background: 'rgba(63, 91, 221, 0.22)',
              transition: 'transform 150ms linear',
              pointerEvents: 'none',
            }}
          />
        )}
        <Download size={11} style={{ position: 'relative', zIndex: 1 }} />
        <span style={{ position: 'relative', zIndex: 1 }}>{label}</span>
      </button>
    );
  }

  if (stats.failed > 0 && stats.active.length === 0) {
    return (
      <button
        type="button"
        title="Retry failed downloads"
        onClick={(e) => {
          e.stopPropagation();
          onDownload(item);
        }}
        className="pill-base pill-error"
        style={{ padding: '4px 10px', border: 'none', fontWeight: 600, cursor: 'pointer', flexShrink: 0 }}
      >
        <RotateCcw size={11} />
        <span>Retry</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      aria-label={`Download ${item.title}`}
      title="Download album"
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
});

const UnifiedAlbumCard = React.memo(function UnifiedAlbumCard({
  item,
  itemUrls,
  resolving,
  downloadsByUrl,
  onOpen,
  onOpenCoomerCreator,
  onDownload,
  onCancelDownloads,
}: {
  item: UnifiedAlbumCardItem;
  itemUrls?: string[];
  resolving: boolean;
  downloadsByUrl: Map<string, DownloadSummary>;
  onOpen: (item: UnifiedAlbumCardItem) => void;
  onOpenCoomerCreator: (service: string, user: string) => void;
  onDownload: (item: UnifiedAlbumCardItem) => void;
  onCancelDownloads: (downloads: DownloadSummary[]) => void;
}): React.ReactElement {
  return (
    <article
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
          aspectRatio: '16 / 10',
          borderRadius: 14,
          background: 'var(--surface-media)',
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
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
        ) : item.videoCount > 0 ? (
          <Film size={26} color="#6b7280" />
        ) : (
          <ImageIcon size={24} color="#6b7280" />
        )}

        {(item.videoCount > 0 || item.imageCount > 0 || item.externalLinksCount > 0) && (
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
            {item.videoCount > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <Film size={11} color="#93c5fd" />
                {item.videoCount}
              </span>
            )}
            {item.imageCount > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <ImageIcon size={11} color="#d8b4fe" />
                {item.imageCount}
              </span>
            )}
            {item.externalLinksCount > 0 && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <Link2 size={11} color="#fcd34d" />
                {item.externalLinksCount}
              </span>
            )}
          </div>
        )}
      </div>

      <div
        style={{
          padding: '10px 6px 4px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          flex: 1,
          justifyContent: 'space-between',
        }}
      >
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
          }}
        >
          {item.title}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            minHeight: 30,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span
              className="pill-base pill-light"
              style={{
                fontSize: 11,
                flexShrink: 0,
              }}
            >
              {item.siteName}
            </span>
            {item.author &&
              (item.coomerPost ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenCoomerCreator(item.coomerPost!.service, item.coomerPost!.user);
                  }}
                  title={`Open ${item.author} on Coomer`}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    padding: 0,
                    color: 'var(--text-secondary)',
                    fontSize: 12,
                    cursor: 'pointer',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    minWidth: 0,
                  }}
                >
                  {item.author}
                </button>
              ) : (
                <span
                  style={{
                    fontSize: 12,
                    color: 'var(--text-secondary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    minWidth: 0,
                  }}
                >
                  {item.author}
                </span>
              ))}
          </div>

          <UnifiedCardDownloadButton
            item={item}
            itemUrls={itemUrls}
            resolving={resolving}
            downloadsByUrl={downloadsByUrl}
            onDownload={onDownload}
            onCancelDownloads={onCancelDownloads}
          />
        </div>
      </div>
    </article>
  );
});

interface AlbumsBrowseViewProps {
  sites: SiteInfo[];
  totalCategorySites: number;
  sidecar: SidecarStatus | null;
  probeResults: Record<string, SiteProbeResult>;
  verifyingSite: string | null;
  cfBatchProgress: CfBatchProgress | null;
  cfBannerDismissed: boolean;
  onVerifyCf: (siteKey: string) => void;
  onVerifyAllCf: (siteKeys: string[]) => void;
  sidecarReady: boolean;
  isActive: boolean;
  state: AlbumTabState;
  onStateChange: (updater: (prev: AlbumTabState) => AlbumTabState) => void;
  downloadsByUrl: Map<string, DownloadSummary>;
  onEnqueueItems: (items: DownloadEnqueueItem[]) => Promise<void>;
  onCancelDownload: (download: DownloadSummary) => Promise<void>;
  onCheckAvailability: () => void;
  onOpenSettings: () => void;
  vpnSites?: string[];
  onPromptVpn?: (req: VpnPromptRequest) => void;
}

export function AlbumsBrowseView({
  sites,
  totalCategorySites,
  sidecar,
  probeResults,
  verifyingSite,
  cfBatchProgress,
  cfBannerDismissed,
  onVerifyCf,
  onVerifyAllCf,
  sidecarReady,
  isActive,
  state,
  onStateChange,
  downloadsByUrl,
  onEnqueueItems,
  onCancelDownload,
  onCheckAvailability,
  onOpenSettings,
  vpnSites = [],
  onPromptVpn,
}: AlbumsBrowseViewProps): React.ReactElement {
  const queryClient = useQueryClient();
  const feedScrollRef = useRef<HTMLDivElement | null>(null);
  const externalNonceRef = useRef(0);
  const lastResetNonceRef = useRef(state.resetNonce);

  const [externalDetail, setExternalDetail] = useState<ExternalAlbumDetail | null>(null);
  const [albumItemUrlsByKey, setAlbumItemUrlsByKey] = useState<Record<string, string[]>>({});
  const [resolvingKeys, setResolvingKeys] = useState<Set<string>>(() => new Set());
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const { site, page, searchInput, debouncedSearch, resetNonce } = state;
  const detectedUrl = useMemo(() => detectAlbumUrl(searchInput), [searchInput]);
  const isSearching = debouncedSearch.length > 0;

  useEffect(() => {
    if (resetNonce === lastResetNonceRef.current) return;
    lastResetNonceRef.current = resetNonce;
    setExternalDetail(null);
    setDownloadError(null);
  }, [resetNonce]);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (detectedUrl) {
      if (debouncedSearch) {
        onStateChange((prev) => ({ ...prev, debouncedSearch: '', page: 1 }));
      }
      return;
    }
    if (trimmed === debouncedSearch) return;
    if (!trimmed) {
      onStateChange((prev) => ({ ...prev, debouncedSearch: '', page: 1 }));
      return;
    }
    const timer = window.setTimeout(() => {
      onStateChange((prev) => ({ ...prev, debouncedSearch: trimmed, page: 1 }));
    }, 350);
    return () => window.clearTimeout(timer);
  }, [searchInput, debouncedSearch, detectedUrl, onStateChange]);

  useEffect(() => {
    if (feedScrollRef.current) {
      feedScrollRef.current.scrollTop = 0;
    }
  }, [page, debouncedSearch, resetNonce]);

  const sidecarFailed = sidecar?.state === 'failed' || sidecar?.state === 'crashed';

  const pendingProbeSites = useMemo(
    () =>
      sites.filter((s) => {
        if (sidecarFailed) return false;
        const probe = probeResults[s.key];
        return !sidecarReady || !probe || probe.status === 'checking';
      }),
    [sites, probeResults, sidecarReady, sidecarFailed]
  );

  const availableSites = useMemo(
    () => sites.filter((s) => Boolean(probeResults[s.key]?.available)),
    [sites, probeResults]
  );

  const cfRequiredSites = useMemo(
    () => sites.filter((s) => probeResults[s.key]?.status === 'cf_required'),
    [sites, probeResults]
  );

  const hasVpnEligibleSite = useMemo(
    () => sites.some((s) => isVpnEligibleProbe(probeResults[s.key])),
    [sites, probeResults]
  );

  const showCenterAvailabilityCard =
    sites.length > 0 &&
    site === 'all' &&
    !externalDetail &&
    !isSearching &&
    availableSites.length === 0 &&
    (pendingProbeSites.length > 0 || sidecarFailed || hasVpnEligibleSite);

  const showPendingBanner =
    !showCenterAvailabilityCard &&
    !externalDetail &&
    sites.length > 0 &&
    pendingProbeSites.length > 0;

  const showCloudflareBanner =
    !showCenterAvailabilityCard &&
    !externalDetail &&
    pendingProbeSites.length === 0 &&
    site === 'all' &&
    cfRequiredSites.length > 0 &&
    (!cfBannerDismissed || cfBatchProgress !== null);

  // Fall back automatically if the selected site is disabled in Settings or fails probe.
  useEffect(() => {
    if (site === 'all') return;
    const stillEnabled = sites.some((s) => s.key === site);
    if (!stillEnabled) {
      const firstAvail = availableSites[0]?.key ?? sites[0]?.key;
      const fallback: AlbumSiteSelection =
        firstAvail && isAlbumSiteKey(firstAvail) ? firstAvail : 'all';
      setExternalDetail(null);
      onStateChange((prev) => ({ ...prev, site: fallback, page: 1 }));
      return;
    }
    const probe = probeResults[site];
    if (verifyingSite !== site && probe && probe.status !== 'checking' && !probe.available) {
      setExternalDetail(null);
      onStateChange((prev) => ({ ...prev, site: 'all', page: 1 }));
    }
  }, [site, sites, availableSites, probeResults, verifyingSite, onStateChange]);

  const allViewActive = isActive && site === 'all' && !externalDetail;
  const eromeEnabled = sites.some((s) => s.key === 'erome');
  const coomerEnabled = sites.some((s) => s.key === 'coomer');
  const iss3Enabled = sites.some((s) => s.key === 'indiansexstories3_albums');

  const eromeAvailable = availableSites.some((s) => s.key === 'erome');
  const coomerAvailable = availableSites.some((s) => s.key === 'coomer');
  const iss3Available = availableSites.some((s) => s.key === 'indiansexstories3_albums');

  const eromeBrowseQuery = useQuery({
    queryKey: ['erome-browse', EROME_DEFAULT_URL, page],
    queryFn: () => window.api.eromeBrowse({ url: EROME_DEFAULT_URL, page }),
    enabled:
      allViewActive &&
      sidecarReady &&
      eromeAvailable &&
      !isSearching &&
      verifyingSite !== 'erome',
  });

  const eromeSearchQuery = useQuery({
    queryKey: ['erome-search', debouncedSearch, page],
    queryFn: () => window.api.eromeSearch({ query: debouncedSearch, page }),
    enabled:
      allViewActive &&
      sidecarReady &&
      eromeAvailable &&
      isSearching &&
      verifyingSite !== 'erome',
  });

  const coomerPostsQuery = useQuery({
    queryKey: ['coomer-recent-posts', debouncedSearch, page],
    queryFn: () => window.api.coomerPosts({ query: debouncedSearch, page }),
    enabled:
      allViewActive &&
      sidecarReady &&
      coomerAvailable &&
      verifyingSite !== 'coomer',
  });

  const iss3BrowseQuery = useQuery({
    queryKey: ['iss3-albums-browse', ISS3_DEFAULT_URL, page],
    queryFn: () => window.api.iss3AlbumsBrowse({ url: ISS3_DEFAULT_URL, page }),
    enabled:
      allViewActive &&
      sidecarReady &&
      iss3Available &&
      !isSearching &&
      verifyingSite !== 'indiansexstories3_albums',
    staleTime: 3 * 60 * 1000,
    placeholderData: (prev) => prev,
  });

  const iss3SearchQuery = useQuery({
    queryKey: ['iss3-albums-search', debouncedSearch, page],
    queryFn: () => window.api.iss3AlbumsSearch({ query: debouncedSearch, page }),
    enabled:
      allViewActive &&
      sidecarReady &&
      iss3Available &&
      isSearching &&
      verifyingSite !== 'indiansexstories3_albums',
    staleTime: 3 * 60 * 1000,
    placeholderData: (prev) => prev,
  });

  const eromeQuery = isSearching ? eromeSearchQuery : eromeBrowseQuery;
  const iss3Query = isSearching ? iss3SearchQuery : iss3BrowseQuery;

  const activeAllQueries = useMemo(() => {
    const list = [];
    if (eromeAvailable) list.push({ key: 'erome' as const, query: eromeQuery });
    if (coomerAvailable) list.push({ key: 'coomer' as const, query: coomerPostsQuery });
    if (iss3Available) list.push({ key: 'indiansexstories3_albums' as const, query: iss3Query });
    return list;
  }, [eromeAvailable, coomerAvailable, iss3Available, eromeQuery, coomerPostsQuery, iss3Query]);

  const eromeItemsSig = `${eromeQuery.dataUpdatedAt}:${eromeQuery.data?.items.length ?? -1}:${eromeQuery.data?.items[0]?.url ?? ''}`;
  const coomerItemsSig = `${coomerPostsQuery.dataUpdatedAt}:${coomerPostsQuery.data?.items.length ?? -1}:${coomerPostsQuery.data?.items[0]?.url ?? ''}`;
  const iss3ItemsSig = `${iss3Query.dataUpdatedAt}:${iss3Query.data?.items.length ?? -1}:${iss3Query.data?.items[0]?.url ?? ''}`;

  const interleavedItems = useMemo((): UnifiedAlbumCardItem[] => {
    const lists: UnifiedAlbumCardItem[][] = [];

    if (eromeAvailable && eromeQuery.data?.items?.length) {
      lists.push(
        eromeQuery.data.items.map((card) => ({
          key: `erome:${card.url}`,
          siteKey: 'erome',
          siteName: 'Erome',
          url: card.url,
          title: card.title,
          thumbnail: card.thumbnail,
          author: card.author || 'Erome',
          videoCount: card.video_count,
          imageCount: card.image_count,
          externalLinksCount: 0,
        }))
      );
    }

    if (coomerAvailable && coomerPostsQuery.data?.items?.length) {
      lists.push(
        coomerPostsQuery.data.items.map((post) => ({
          key: `coomer:${post.service}:${post.user}:${post.id}`,
          siteKey: 'coomer',
          siteName: 'Coomer',
          url: post.url,
          title: post.title || post.excerpt || `Post #${post.id}`,
          thumbnail: post.thumbnail,
          author: post.creator_name || post.user,
          videoCount: post.video_count,
          imageCount: post.image_count,
          externalLinksCount: post.external_links.length,
          coomerPost: post,
        }))
      );
    }

    if (iss3Available && iss3Query.data?.items?.length) {
      lists.push(
        iss3Query.data.items.map((card) => ({
          key: `iss3:${card.url}`,
          siteKey: 'indiansexstories3_albums',
          siteName: 'IndianSexStories3 Photos',
          url: card.url,
          title: card.title,
          thumbnail: card.thumbnail,
          author: card.author || '',
          videoCount: card.video_count,
          imageCount: card.image_count,
          externalLinksCount: 0,
        }))
      );
    }

    return lists.length === 1 ? lists[0] : interleaveLists(lists);
    // Query objects are fresh each render; explicit signatures capture actual data changes.
  }, [
    eromeAvailable,
    coomerAvailable,
    iss3Available,
    eromeItemsSig,
    coomerItemsSig,
    iss3ItemsSig,
  ]);

  const hasMore = activeAllQueries.some((entry) => entry.query.data?.has_more);
  const isInitialLoading =
    activeAllQueries.length > 0 &&
    interleavedItems.length === 0 &&
    activeAllQueries.some((entry) => entry.query.isLoading);
  const pendingCount = activeAllQueries.filter((entry) => entry.query.isFetching).length;
  const allQueriesErrored =
    activeAllQueries.length > 0 &&
    interleavedItems.length === 0 &&
    activeAllQueries.every((entry) => entry.query.isError);
  const firstErroredEntry = activeAllQueries.find((entry) => entry.query.isError);
  const firstQueryError = firstErroredEntry?.query.error;
  const blockedErrorSiteKey = firstErroredEntry?.key ?? '';
  const blockedErrorSiteName =
    sites.find((s) => s.key === blockedErrorSiteKey)?.name ?? blockedErrorSiteKey;
  const canPromptVpnOnError = Boolean(
    allQueriesErrored &&
      blockedErrorSiteKey &&
      isVpnBlockError(firstQueryError) &&
      !vpnSites.includes(blockedErrorSiteKey) &&
      onPromptVpn
  );

  const retryErroredQueries = useCallback(() => {
    for (const entry of activeAllQueries) {
      if (entry.query.isError) {
        void entry.query.refetch();
      }
    }
  }, [activeAllQueries]);

  useAutoVpnPrompt({
    enabled: allViewActive && allQueriesErrored,
    error: firstQueryError,
    errorSignature: `albums|${debouncedSearch}|${page}|${firstErroredEntry?.query.errorUpdatedAt ?? 0}`,
    siteKey: blockedErrorSiteKey,
    siteName: blockedErrorSiteName,
    vpnSites,
    onPromptVpn,
    onRetry: retryErroredQueries,
  });

  const openUnifiedItem = useCallback((item: UnifiedAlbumCardItem) => {
    const nonce = ++externalNonceRef.current;
    if (item.siteKey === 'erome') {
      setExternalDetail({ site: 'erome', kind: 'album', url: item.url, nonce });
    } else if (item.siteKey === 'indiansexstories3_albums') {
      setExternalDetail({ site: 'indiansexstories3_albums', url: item.url, nonce });
    } else if (item.coomerPost) {
      setExternalDetail({
        site: 'coomer',
        kind: 'post',
        service: item.coomerPost.service,
        user: item.coomerPost.user,
        postId: item.coomerPost.id,
        nonce,
      });
    }
  }, []);

  const openCoomerCreator = useCallback((service: string, user: string) => {
    const nonce = ++externalNonceRef.current;
    setExternalDetail({
      site: 'coomer',
      kind: 'creator',
      service,
      user,
      nonce,
    });
  }, []);

  const handleOpenDetectedUrl = useCallback(
    (target: DetectedAlbumUrl) => {
      const nonce = ++externalNonceRef.current;
      if (target.site === 'erome') {
        if (target.kind === 'profile') {
          setExternalDetail(null);
          onStateChange((prev) => ({ ...prev, site: 'erome', searchInput: '', debouncedSearch: '' }));
          setExternalDetail({ site: 'erome', kind: 'profile', url: target.url, nonce });
        } else {
          setExternalDetail({ site: 'erome', kind: 'album', url: target.url, nonce });
        }
        return;
      }
      if (target.site === 'coomer') {
        setExternalDetail({
          site: 'coomer',
          kind: target.kind,
          service: target.service,
          user: target.user,
          postId: target.postId,
          nonce,
        });
        return;
      }
      setExternalDetail({ site: 'indiansexstories3_albums', url: target.url, nonce });
    },
    [onStateChange]
  );

  const handleDownloadCard = useCallback(
    async (item: UnifiedAlbumCardItem) => {
      setDownloadError(null);
      setResolvingKeys((prev) => new Set(prev).add(item.key));
      try {
        let enqueueList: DownloadEnqueueItem[] = [];
        if (item.siteKey === 'erome') {
          const alb = await window.api.eromeFetchAlbum(item.url);
          enqueueList = albumToEnqueueItems(alb);
        } else if (item.siteKey === 'indiansexstories3_albums') {
          const alb = await window.api.iss3AlbumsFetchAlbum(item.url);
          enqueueList = albumToEnqueueItems(alb);
        } else if (item.coomerPost) {
          const post = await window.api.coomerPost({
            service: item.coomerPost.service,
            user: item.coomerPost.user,
            postId: item.coomerPost.id,
          });
          enqueueList = coomerPostToEnqueueItems(post);
        }

        setAlbumItemUrlsByKey((prev) => ({
          ...prev,
          [item.key]: enqueueList.map((it) => it.url),
        }));

        const pending = enqueueList.filter(
          (it) => downloadsByUrl.get(it.url)?.state !== 'completed'
        );
        if (pending.length > 0) {
          await onEnqueueItems(pending);
        }
      } catch (err) {
        if (isVpnBlockError(err) && onPromptVpn && !vpnSites.includes(item.siteKey)) {
          onPromptVpn({
            siteKey: item.siteKey,
            siteName: item.siteName,
            onRetry: () => handleDownloadCard(item),
          });
        }
        setDownloadError(err instanceof Error ? err.message : String(err));
      } finally {
        setResolvingKeys((prev) => {
          const next = new Set(prev);
          next.delete(item.key);
          return next;
        });
      }
    },
    [downloadsByUrl, onEnqueueItems]
  );

  const handleCancelCardDownloads = useCallback(
    async (downloads: DownloadSummary[]) => {
      await Promise.all(downloads.map((d) => onCancelDownload(d)));
    },
    [onCancelDownload]
  );

  const handleRefreshAll = () => {
    if (activeAllQueries.length === 0) {
      if (pendingProbeSites.length === 0) {
        onCheckAvailability();
      }
      return;
    }
    if (eromeAvailable) {
      if (isSearching) {
        void queryClient.invalidateQueries({ queryKey: ['erome-search', debouncedSearch, page] });
      } else {
        void queryClient
          .fetchQuery({
            queryKey: ['erome-browse', EROME_DEFAULT_URL, page],
            queryFn: () =>
              window.api.eromeBrowse({ url: EROME_DEFAULT_URL, page, forceRefresh: true }),
            staleTime: 0,
          })
          .catch(() => {});
      }
    }
    if (coomerAvailable) {
      void queryClient.invalidateQueries({
        queryKey: ['coomer-recent-posts', debouncedSearch, page],
      });
    }
    if (iss3Available) {
      if (isSearching) {
        void queryClient.invalidateQueries({
          queryKey: ['iss3-albums-search', debouncedSearch, page],
        });
      } else {
        void queryClient
          .fetchQuery({
            queryKey: ['iss3-albums-browse', ISS3_DEFAULT_URL, page],
            queryFn: () =>
              window.api.iss3AlbumsBrowse({ url: ISS3_DEFAULT_URL, page, forceRefresh: true }),
            staleTime: 0,
          })
          .catch(() => {});
      }
    }
  };

  if (sites.length === 0) {
    return (
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
        }}
      >
        <div
          className="card-theme smooth-corners"
          style={{
            maxWidth: 440,
            width: '100%',
            padding: '28px 24px',
            borderRadius: 24,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            textAlign: 'center',
            gap: 14,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: 'var(--text-primary)' }}>
            All Albums sources are disabled
          </h2>
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55, color: 'var(--text-secondary)' }}>
            {totalCategorySites > 0
              ? 'Enable one or more Albums platforms in Settings to browse albums here.'
              : 'No Albums platforms are currently registered.'}
          </p>
          <button
            type="button"
            onClick={onOpenSettings}
            className="btn-base btn-primary"
            style={{ height: 36, padding: '0 18px', fontSize: 13, borderRadius: 9999 }}
          >
            <Settings size={14} />
            <span>Open Settings</span>
          </button>
        </div>
      </div>
    );
  }

  const platformSelect = (
    <Select
      ariaLabel="Platform"
      value={site}
      onChange={(nextSite) => {
        if (
          nextSite !== 'all' &&
          isVpnEligibleProbe(probeResults[nextSite]) &&
          onPromptVpn
        ) {
          const targetName = sites.find((s) => s.key === nextSite)?.name ?? nextSite;
          onPromptVpn({
            siteKey: nextSite,
            siteName: targetName,
            onRetry: () => {
              setExternalDetail(null);
              setDownloadError(null);
              onStateChange((prev) => ({
                ...prev,
                site: isAlbumSiteKey(nextSite) ? nextSite : 'all',
                page: 1,
              }));
            },
          });
          return;
        }
        setExternalDetail(null);
        setDownloadError(null);
        onStateChange((prev) => ({
          ...prev,
          site: nextSite === 'all' || isAlbumSiteKey(nextSite) ? nextSite : 'all',
          page: 1,
        }));
        if (
          nextSite !== 'all' &&
          probeResults[nextSite]?.status === 'cf_required' &&
          verifyingSite !== nextSite
        ) {
          onVerifyCf(nextSite);
        }
      }}
      height={40}
      options={[
        {
          value: 'all',
          label: 'All Albums',
          disabled: availableSites.length === 0,
        },
        ...sites.map((s) => {
          const probe = probeResults[s.key];
          const isCf = probe?.status === 'cf_required';
          const isVpnEligible = isVpnEligibleProbe(probe);
          const unavailable = Boolean(probe && probe.status !== 'checking' && !probe.available);
          return {
            value: s.key,
            label: s.name,
            disabled: unavailable && !isCf && !isVpnEligible,
            badge:
              verifyingSite === s.key
                ? 'Verifying'
                : unavailable
                  ? isCf
                    ? 'CF'
                    : isVpnEligible
                      ? 'VPN'
                      : 'Offline'
                  : undefined,
          };
        }),
      ]}
    />
  );

  const availabilityButton = (
    <button
      type="button"
      title="Check platform availability"
      onClick={onCheckAvailability}
      className="btn-base btn-outline"
      style={{ width: 40, height: 40, padding: 0, borderRadius: 9999, flexShrink: 0 }}
    >
      <Activity size={15} />
    </button>
  );

  const statusBanner = showPendingBanner ? (
    <TabPendingSitesBanner pendingSites={pendingProbeSites} totalSites={sites.length} />
  ) : null;

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0 }}>
      {site === 'all' && !externalDetail && (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (detectedUrl) {
                handleOpenDetectedUrl(detectedUrl);
                return;
              }
              const trimmed = searchInput.trim();
              onStateChange((prev) => ({ ...prev, debouncedSearch: trimmed, page: 1 }));
            }}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            {platformSelect}

            <div
              style={{
                position: 'relative',
                flex: 1,
                minWidth: 220,
                display: 'flex',
                alignItems: 'center',
              }}
            >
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
                onChange={(e) =>
                  onStateChange((prev) => ({ ...prev, searchInput: e.target.value }))
                }
                placeholder="Search across Albums platforms, or paste an album / creator URL…"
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
                  onClick={() =>
                    onStateChange((prev) => ({
                      ...prev,
                      searchInput: '',
                      debouncedSearch: '',
                      page: 1,
                    }))
                  }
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

            {detectedUrl && (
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
                {detectedUrl.buttonLabel}
              </button>
            )}

            {pendingCount > 0 && interleavedItems.length > 0 && (
              <span
                className="pill-base pill-light font-metric"
                style={{ padding: '5px 10px', fontSize: 11.5 }}
                title="Streaming remaining platforms"
              >
                +{pendingCount} loading
              </span>
            )}

            {availabilityButton}

            <button
              type="button"
              title="Refresh"
              disabled={pendingCount > 0}
              onClick={handleRefreshAll}
              className="btn-base btn-outline"
              style={{ width: 40, height: 40, padding: 0, borderRadius: 9999, flexShrink: 0 }}
            >
              <RefreshCw size={15} className={pendingCount > 0 ? 'spin' : undefined} />
            </button>
          </form>

          {statusBanner}

          {showCloudflareBanner && (
            <TabCloudflareBanner
              cfSites={cfRequiredSites}
              batchProgress={cfBatchProgress}
              verifyingAny={Boolean(verifyingSite)}
              onVerifyAll={() => onVerifyAllCf(cfRequiredSites.map((s) => s.key))}
            />
          )}

          {downloadError && (
            <div
              className="pill-base pill-error"
              style={{ alignSelf: 'flex-start', padding: '8px 14px', fontSize: 13 }}
            >
              {downloadError}
            </div>
          )}

          {showCenterAvailabilityCard ? (
            <TabAvailabilityCenterCard
              categoryLabel="Albums"
              sites={sites}
              sidecar={sidecar}
              results={probeResults}
              verifyingSite={verifyingSite}
              onVerifyCf={onVerifyCf}
              onUseVpn={
                onPromptVpn
                  ? (siteKey, siteName) => onPromptVpn({ siteKey, siteName, source: 'manual' })
                  : undefined
              }
              onUseVpnAll={
                onPromptVpn
                  ? (blockedSites) => onPromptVpn({ sites: blockedSites, source: 'manual' })
                  : undefined
              }
              onRetryTab={onCheckAvailability}
            />
          ) : allQueriesErrored ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div
                className="pill-base pill-error"
                style={{ alignSelf: 'flex-start', padding: '8px 14px', fontSize: 13 }}
              >
                {isSearching ? 'Search failed' : 'Failed to load Albums'}:{' '}
                {firstQueryError instanceof Error ? firstQueryError.message : 'Unknown error'}
              </div>
              {canPromptVpnOnError && (
                <button
                  type="button"
                  onClick={() =>
                    onPromptVpn?.({
                      siteKey: blockedErrorSiteKey,
                      siteName: blockedErrorSiteName,
                      onRetry: retryErroredQueries,
                    })
                  }
                  className="btn-base btn-primary"
                  style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
                >
                  <Globe size={13} />
                  <span>Connect VPN &amp; Retry</span>
                </button>
              )}
            </div>
          ) : isInitialLoading ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 14,
                color: 'var(--text-secondary)',
                fontSize: 13.5,
              }}
            >
              <WindowsBootSpinner />
              <span>{isSearching ? 'Searching…' : 'Loading albums…'}</span>
            </div>
          ) : interleavedItems.length === 0 ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 16,
                color: 'var(--text-secondary)',
                fontSize: 14,
              }}
            >
              <span>
                {availableSites.length === 0
                  ? 'No Albums platforms are currently available. Click the check button to retry.'
                  : isSearching
                    ? 'No matching albums.'
                    : 'No albums returned.'}
              </span>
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
                {interleavedItems.map((item) => (
                  <UnifiedAlbumCard
                    key={item.key}
                    item={item}
                    itemUrls={albumItemUrlsByKey[item.key]}
                    resolving={resolvingKeys.has(item.key)}
                    downloadsByUrl={downloadsByUrl}
                    onOpen={openUnifiedItem}
                    onOpenCoomerCreator={openCoomerCreator}
                    onDownload={(it) => void handleDownloadCard(it)}
                    onCancelDownloads={(dls) => void handleCancelCardDownloads(dls)}
                  />
                ))}
              </div>

              {(interleavedItems.length > 0 || page > 1) && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 10,
                    padding: '20px 0 18px',
                  }}
                >
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() =>
                      onStateChange((prev) => ({ ...prev, page: Math.max(1, prev.page - 1) }))
                    }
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
                    onClick={() => onStateChange((prev) => ({ ...prev, page: prev.page + 1 }))}
                    className="btn-base btn-outline"
                    style={{ width: 34, height: 34, padding: 0, borderRadius: 9999 }}
                  >
                    <ChevronRight size={15} />
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {eromeEnabled && (
        <div
          style={{
            display:
              (externalDetail?.site === 'erome') || (!externalDetail && site === 'erome')
                ? 'flex'
                : 'none',
            flex: 1,
            minHeight: 0,
          }}
        >
          <EromePage
            isActive={
              isActive &&
              ((externalDetail?.site === 'erome') || (!externalDetail && site === 'erome'))
            }
            sidecarReady={sidecarReady}
            downloadsByUrl={downloadsByUrl}
            onEnqueueItems={onEnqueueItems}
            onCancelDownload={onCancelDownload}
            homeResetNonce={resetNonce}
            isVerifying={verifyingSite === 'erome'}
            platformSelect={!externalDetail ? platformSelect : undefined}
            availabilityButton={!externalDetail ? availabilityButton : undefined}
            statusBanner={!externalDetail ? statusBanner : undefined}
            externalTarget={
              externalDetail?.site === 'erome'
                ? { kind: externalDetail.kind, url: externalDetail.url, nonce: externalDetail.nonce }
                : null
            }
            onExternalBack={() => setExternalDetail(null)}
            vpnSites={vpnSites}
            onPromptVpn={onPromptVpn}
          />
        </div>
      )}

      {coomerEnabled && (
        <div
          style={{
            display:
              (externalDetail?.site === 'coomer') || (!externalDetail && site === 'coomer')
                ? 'flex'
                : 'none',
            flex: 1,
            minHeight: 0,
          }}
        >
          <CoomerPage
            isActive={
              isActive &&
              ((externalDetail?.site === 'coomer') || (!externalDetail && site === 'coomer'))
            }
            sidecarReady={sidecarReady}
            downloadsByUrl={downloadsByUrl}
            onEnqueueItems={onEnqueueItems}
            onCancelDownload={onCancelDownload}
            homeResetNonce={resetNonce}
            isVerifying={verifyingSite === 'coomer'}
            platformSelect={!externalDetail ? platformSelect : undefined}
            availabilityButton={!externalDetail ? availabilityButton : undefined}
            statusBanner={!externalDetail ? statusBanner : undefined}
            externalTarget={
              externalDetail?.site === 'coomer'
                ? {
                    kind: externalDetail.kind,
                    service: externalDetail.service,
                    user: externalDetail.user,
                    postId: externalDetail.postId,
                    nonce: externalDetail.nonce,
                  }
                : null
            }
            onExternalBack={() => setExternalDetail(null)}
            vpnSites={vpnSites}
            onPromptVpn={onPromptVpn}
          />
        </div>
      )}

      {iss3Enabled && (
        <div
          style={{
            display:
              (externalDetail?.site === 'indiansexstories3_albums') ||
              (!externalDetail && site === 'indiansexstories3_albums')
                ? 'flex'
                : 'none',
            flex: 1,
            minHeight: 0,
          }}
        >
          <Iss3AlbumsPage
            isActive={
              isActive &&
              ((externalDetail?.site === 'indiansexstories3_albums') ||
                (!externalDetail && site === 'indiansexstories3_albums'))
            }
            sidecarReady={sidecarReady}
            downloadsByUrl={downloadsByUrl}
            onEnqueueItems={onEnqueueItems}
            onCancelDownload={onCancelDownload}
            homeResetNonce={resetNonce}
            isVerifying={verifyingSite === 'indiansexstories3_albums'}
            platformSelect={!externalDetail ? platformSelect : undefined}
            availabilityButton={!externalDetail ? availabilityButton : undefined}
            statusBanner={!externalDetail ? statusBanner : undefined}
            externalTarget={
              externalDetail?.site === 'indiansexstories3_albums'
                ? { url: externalDetail.url, nonce: externalDetail.nonce }
                : null
            }
            onExternalBack={() => setExternalDetail(null)}
            vpnSites={vpnSites}
            onPromptVpn={onPromptVpn}
          />
        </div>
      )}
    </div>
  );
}
