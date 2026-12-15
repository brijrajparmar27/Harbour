import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bookmark,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Compass,
  Download,
  History,
  Images,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BrowseResult,
  DownloadEnqueueItem,
  DownloadSummary,
  SearchResult,
  SidecarStatus,
  SiteInfo,
  VideoCard,
} from '../shared/ipc';
import type { SurferApi } from '../preload/index';
import { PreviewModal } from './components/PreviewModal';
import { VideoGrid } from './components/VideoGrid';
import { DownloadsPage } from './pages/DownloadsPage';
import { EromePage } from './pages/EromePage';
import { SettingsPage } from './pages/SettingsPage';
import { useTelemetryStore } from './stores/telemetry-store';

declare global {
  interface Window {
    api: SurferApi;
  }
}

type NavTab = 'browse' | 'erome' | 'bookmarks' | 'history' | 'downloads' | 'settings';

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

async function fetchAllSitesBrowse(
  sites: SiteInfo[],
  page: number,
  sidecarReady: boolean,
  forceRefresh = false
): Promise<BrowseResult> {
  const settled = await Promise.allSettled(
    sites.map(async (s) => {
      if (!forceRefresh) {
        const cached = await window.api.getCachedBrowse({ site: s.key, url: '', page });
        if (cached && !sidecarReady) {
          return cached;
        }
      }
      return window.api.fetchBrowse({ site: s.key, url: '', page, forceRefresh });
    })
  );

  const fulfilled: BrowseResult[] = [];
  let firstError: unknown = null;
  for (const res of settled) {
    if (res.status === 'fulfilled') {
      fulfilled.push(res.value);
    } else if (firstError === null) {
      firstError = res.reason;
    }
  }

  if (fulfilled.length === 0 && firstError !== null) {
    throw firstError instanceof Error ? firstError : new Error(String(firstError));
  }

  return {
    site: 'all',
    site_name: 'All',
    url: '',
    page,
    items: interleaveLists(fulfilled.map((r) => r.items)),
    has_more: fulfilled.some((r) => r.has_more),
  };
}

async function fetchAllSitesSearch(
  sites: SiteInfo[],
  query: string,
  page: number
): Promise<SearchResult> {
  const settled = await Promise.allSettled(
    sites.map((s) => window.api.searchVideos({ site: s.key, query, page }))
  );

  const fulfilled: SearchResult[] = [];
  let firstError: unknown = null;
  for (const res of settled) {
    if (res.status === 'fulfilled') {
      fulfilled.push(res.value);
    } else if (firstError === null) {
      firstError = res.reason;
    }
  }

  if (fulfilled.length === 0 && firstError !== null) {
    throw firstError instanceof Error ? firstError : new Error(String(firstError));
  }

  return {
    site: 'all',
    site_name: 'All',
    query,
    page,
    items: interleaveLists(fulfilled.map((r) => r.items)),
    has_more: fulfilled.some((r) => r.has_more),
  };
}

export function App(): React.ReactElement {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<NavTab>('browse');
  const [sidebarHovered, setSidebarHovered] = useState(false);
  const [sidecar, setSidecar] = useState<SidecarStatus | null>(null);

  const [site, setSite] = useState('all');
  const [categoryUrl, setCategoryUrl] = useState('');
  const [page, setPage] = useState(1);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  const [bookmarkQuery, setBookmarkQuery] = useState('');
  const [downloads, setDownloads] = useState<DownloadSummary[]>([]);
  const [previewVideo, setPreviewVideo] = useState<VideoCard | null>(null);

  useEffect(() => {
    void window.api.getInitialState().then((data) => {
      setSidecar(data.sidecarStatus);
      setDownloads(data.downloads);
    });
    const unsubStatus = window.api.onSidecarStatus((status) => {
      setSidecar(status);
    });
    const unsubTelemetry = window.api.onTelemetryBatch((batch) => {
      useTelemetryStore.getState().applyBatch(batch);
    });
    const unsubJobState = window.api.onJobStateChanged((summary) => {
      setDownloads((prev) => {
        const idx = prev.findIndex((d) => d.id === summary.id);
        if (idx === -1) {
          const withoutOptimistic = prev.filter(
            (d) => !(d.id.startsWith('optimistic:') && d.page_url === summary.page_url)
          );
          return [summary, ...withoutOptimistic];
        }
        const next = prev.slice();
        next[idx] = summary;
        return next;
      });
    });
    const unsubBatch = window.api.onDownloadsBatchChanged((summaries) => {
      if (summaries.length === 0) return;
      setDownloads((prev) => {
        const byId = new Map(prev.map((d) => [d.id, d]));
        const incomingUrls = new Set(summaries.map((s) => s.page_url));
        const filtered = prev.filter(
          (d) => !(d.id.startsWith('optimistic:') && incomingUrls.has(d.page_url))
        );
        const result: DownloadSummary[] = [];
        const insertedIds = new Set<string>();
        for (const s of summaries) {
          if (!byId.has(s.id)) {
            result.push(s);
            insertedIds.add(s.id);
          }
        }
        for (const d of filtered) {
          const updated = summaries.find((s) => s.id === d.id);
          result.push(updated ?? d);
          insertedIds.add(d.id);
        }
        for (const s of summaries) {
          if (!insertedIds.has(s.id)) {
            result.push(s);
          }
        }
        return result;
      });
    });
    return () => {
      unsubStatus();
      unsubTelemetry();
      unsubJobState();
      unsubBatch();
    };
  }, []);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      setPage(1);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSearch(trimmed);
      setPage(1);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const sitesQuery = useQuery({
    queryKey: ['sites'],
    queryFn: () => window.api.listSites(),
  });

  const sites = sitesQuery.data ?? [];
  const isSearching = debouncedSearch.length > 0;

  const categoriesQuery = useQuery({
    queryKey: ['categories', site],
    queryFn: () => window.api.getCategories(site),
    enabled: sidecar?.state === 'ready' && site !== 'all',
  });

  const browseQuery = useQuery({
    queryKey: ['browse', site, categoryUrl, page, sites.map((s) => s.key).join(',')],
    queryFn: async () => {
      if (site === 'all') {
        return fetchAllSitesBrowse(sites, page, sidecar?.state === 'ready');
      }
      const cached = await window.api.getCachedBrowse({ site, url: categoryUrl, page });
      if (cached && sidecar?.state !== 'ready') {
        return cached;
      }
      return window.api.fetchBrowse({ site, url: categoryUrl, page });
    },
    enabled:
      tab === 'browse' &&
      !isSearching &&
      (sidecar?.state === 'ready' || Boolean(site)) &&
      (site !== 'all' || sites.length > 0),
  });

  const searchQuery = useQuery({
    queryKey: ['search', site, debouncedSearch, page, sites.map((s) => s.key).join(',')],
    queryFn: () => {
      if (site === 'all') {
        return fetchAllSitesSearch(sites, debouncedSearch, page);
      }
      return window.api.searchVideos({ site, query: debouncedSearch, page });
    },
    enabled:
      tab === 'browse' &&
      isSearching &&
      sidecar?.state === 'ready' &&
      (site !== 'all' || sites.length > 0),
  });

  const bookmarksQuery = useQuery({
    queryKey: ['bookmarks', bookmarkQuery],
    queryFn: () =>
      bookmarkQuery.trim()
        ? window.api.searchBookmarks({ query: bookmarkQuery.trim(), limit: 300 })
        : window.api.listBookmarks({ limit: 500 }),
  });

  const bookmarkedUrlsQuery = useQuery({
    queryKey: ['bookmarked-urls'],
    queryFn: () => window.api.listBookmarkedUrls(),
  });

  const historyQuery = useQuery({
    queryKey: ['history'],
    queryFn: () => window.api.listHistory({ limit: 200 }),
    enabled: tab === 'history',
  });

  const bookmarkedUrls = useMemo(
    () => new Set(bookmarkedUrlsQuery.data ?? []),
    [bookmarkedUrlsQuery.data]
  );

  const downloadsByUrl = useMemo(() => {
    const map = new Map<string, DownloadSummary>();
    for (const d of downloads) {
      const existing = map.get(d.page_url);
      if (!existing || d.updated_at >= existing.updated_at) {
        map.set(d.page_url, d);
      }
    }
    return map;
  }, [downloads]);

  const handleToggleBookmark = async (item: VideoCard) => {
    await window.api.toggleBookmark({
      url: item.url,
      site_name: item.site_name,
      code: item.code,
      title: item.title,
      thumbnail: item.thumbnail,
      duration: item.duration,
      tags: item.tags,
    });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['bookmarks'] }),
      queryClient.invalidateQueries({ queryKey: ['bookmarked-urls'] }),
    ]);
  };

  const handleOpenVideo = async (item: VideoCard) => {
    setPreviewVideo(item);
    await window.api.recordHistory({
      url: item.url,
      site_name: item.site_name,
      title: item.title,
      thumbnail: item.thumbnail,
      duration: item.duration,
    });
    void queryClient.invalidateQueries({ queryKey: ['history'] });
  };

  const handleDownloadVideo = async (item: VideoCard) => {
    const now = Date.now();
    const optimistic: DownloadSummary = {
      id: `optimistic:${item.url}`,
      page_url: item.url,
      site_name: item.site_name,
      title: item.title,
      thumbnail_url: item.thumbnail,
      dest_dir: '',
      output_path: '',
      part_path: '',
      mode: 'hls_ts',
      state: 'queued',
      priority: 0,
      total_segments: 0,
      commit_seq: 0,
      commit_byte_offset: 0,
      total_bytes: 0,
      error_code: '',
      error_message: '',
      created_at: now,
      updated_at: now,
    };

    setDownloads((prev) => {
      const filtered = prev.filter((d) => d.page_url !== item.url || d.state === 'completed');
      return [optimistic, ...filtered];
    });

    await window.api.enqueueDownloads([
      {
        url: item.url,
        title: item.title,
        site_name: item.site_name,
        thumbnail_url: item.thumbnail,
      },
    ]);
    const list = await window.api.listDownloads();
    setDownloads(list);
  };

  const handleEnqueueItems = async (items: DownloadEnqueueItem[]) => {
    if (items.length === 0) return;
    await window.api.enqueueDownloads(items);
    const list = await window.api.listDownloads();
    setDownloads(list);
  };

  const handleCancelDownload = async (download: DownloadSummary) => {
    if (download.id.startsWith('optimistic:')) {
      setDownloads((prev) => prev.filter((d) => d.id !== download.id));
      return;
    }
    await window.api.cancelDownload({ jobId: download.id, deletePart: true });
    const list = await window.api.listDownloads();
    setDownloads(list);
  };

  const handleSelectSite = (nextSite: string) => {
    setSite(nextSite);
    setCategoryUrl('');
    setPage(1);
  };

  const categories = categoriesQuery.data ?? [];
  const activeBrowseQuery = isSearching ? searchQuery : browseQuery;
  const activeBrowseItems = activeBrowseQuery.data?.items ?? [];
  const hasMore = activeBrowseQuery.data?.has_more ?? false;

  const statusColor =
    sidecar?.state === 'ready'
      ? '#10b981'
      : sidecar?.state === 'crashed' || sidecar?.state === 'failed'
        ? '#ef4444'
        : '#f59e0b';

  return (
    <div style={{ display: 'flex', width: '100%', height: '100vh', background: '#0f1115', color: '#e6e8ec' }}>
      <div style={{ width: 56, flexShrink: 0, position: 'relative', zIndex: 40 }}>
        <aside
          onMouseEnter={() => setSidebarHovered(true)}
          onMouseLeave={() => setSidebarHovered(false)}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            bottom: 0,
            width: sidebarHovered ? 200 : 56,
            background: '#13161e',
            borderRight: '1px solid #202534',
            display: 'flex',
            flexDirection: 'column',
            padding: sidebarHovered ? 14 : '14px 8px',
            gap: 6,
            overflow: 'hidden',
            transition: 'width 160ms ease, padding 160ms ease, box-shadow 160ms ease',
            boxShadow: sidebarHovered ? '8px 0 24px rgba(0, 0, 0, 0.45)' : 'none',
          }}
        >
          <div
            style={{
              height: 36,
              display: 'flex',
              alignItems: 'center',
              justifyContent: sidebarHovered ? 'flex-start' : 'center',
              padding: sidebarHovered ? '0 8px' : 0,
              marginBottom: 6,
              fontSize: 17,
              fontWeight: 700,
              letterSpacing: '-0.02em',
              whiteSpace: 'nowrap',
            }}
          >
            {sidebarHovered ? 'Surfer' : 'S'}
          </div>

          {(
            [
              { id: 'browse', label: 'Browse', icon: Compass },
              { id: 'erome', label: 'Erome', icon: Images },
              { id: 'bookmarks', label: 'Bookmarks', icon: Bookmark },
              { id: 'history', label: 'History', icon: History },
              { id: 'downloads', label: 'Downloads', icon: Download },
              { id: 'settings', label: 'Settings', icon: Settings },
            ] as const
          ).map(({ id, label, icon: Icon }) => {
            const active = tab === id;
            return (
              <button
                key={id}
                type="button"
                title={label}
                onClick={() => setTab(id)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: sidebarHovered ? 'flex-start' : 'center',
                  gap: 10,
                  height: 38,
                  padding: sidebarHovered ? '0 10px' : 0,
                  borderRadius: 8,
                  border: 'none',
                  background: active ? '#1f2637' : 'transparent',
                  color: active ? '#fff' : '#9ca3af',
                  fontSize: 13.5,
                  fontWeight: active ? 600 : 500,
                  cursor: 'pointer',
                  textAlign: 'left',
                  whiteSpace: 'nowrap',
                }}
              >
                <Icon size={17} style={{ flexShrink: 0 }} />
                {sidebarHovered && <span>{label}</span>}
              </button>
            );
          })}

          <div
            title={`Sidecar: ${sidecar?.state ?? 'starting'}`}
            style={{
              marginTop: 'auto',
              padding: sidebarHovered ? '10px 8px 2px' : '10px 0 2px',
              borderTop: '1px solid #202534',
              display: 'flex',
              alignItems: 'center',
              justifyContent: sidebarHovered ? 'flex-start' : 'center',
              gap: 8,
              fontSize: 12,
              color: '#9ca3af',
              whiteSpace: 'nowrap',
            }}
          >
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: statusColor,
                display: 'inline-block',
                flexShrink: 0,
              }}
            />
            {sidebarHovered && <span>Sidecar: {sidecar?.state ?? 'starting'}</span>}
          </div>
        </aside>
      </div>

      <main style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '18px 20px 18px 38px', gap: 14, minWidth: 0 }}>
        {tab === 'browse' && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                <select
                  aria-label="Platform"
                  value={site}
                  onChange={(e) => handleSelectSite(e.target.value)}
                  style={{
                    height: 36,
                    padding: '0 32px 0 12px',
                    borderRadius: 8,
                    border: '1px solid #262c3d',
                    background: '#161922',
                    color: '#e5e7eb',
                    fontSize: 13,
                    fontWeight: 500,
                    outline: 'none',
                    cursor: 'pointer',
                    appearance: 'none',
                    WebkitAppearance: 'none',
                  }}
                >
                  <option value="all">All</option>
                  {sites.map((s) => (
                    <option key={s.key} value={s.key}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <ChevronDown
                  size={14}
                  style={{
                    position: 'absolute',
                    right: 10,
                    color: '#9ca3af',
                    pointerEvents: 'none',
                  }}
                />
              </div>

              <div
                style={{
                  position: 'relative',
                  flex: 1,
                  minWidth: 200,
                  display: 'flex',
                  alignItems: 'center',
                }}
              >
                <Search
                  size={15}
                  style={{
                    position: 'absolute',
                    left: 11,
                    color: '#6b7280',
                    pointerEvents: 'none',
                  }}
                />
                <input
                  type="text"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder={
                    site === 'all'
                      ? 'Search across all platforms…'
                      : `Search ${sites.find((s) => s.key === site)?.name ?? site}…`
                  }
                  style={{
                    width: '100%',
                    height: 36,
                    padding: '0 32px 0 34px',
                    borderRadius: 8,
                    border: '1px solid #262c3d',
                    background: '#161922',
                    color: '#fff',
                    fontSize: 13,
                    outline: 'none',
                  }}
                />
                {searchInput && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchInput('')}
                    style={{
                      position: 'absolute',
                      right: 8,
                      width: 20,
                      height: 20,
                      borderRadius: 4,
                      border: 'none',
                      background: 'transparent',
                      color: '#9ca3af',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                    }}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  title="Refresh"
                  onClick={() => {
                    if (isSearching) {
                      void queryClient.invalidateQueries({ queryKey: ['search'] });
                    } else if (site === 'all') {
                      void queryClient.fetchQuery({
                        queryKey: ['browse', site, categoryUrl, page, sites.map((s) => s.key).join(',')],
                        queryFn: () =>
                          fetchAllSitesBrowse(sites, page, sidecar?.state === 'ready', true),
                      });
                    } else {
                      void queryClient.fetchQuery({
                        queryKey: ['browse', site, categoryUrl, page, sites.map((s) => s.key).join(',')],
                        queryFn: () =>
                          window.api.fetchBrowse({ site, url: categoryUrl, page, forceRefresh: true }),
                      });
                    }
                  }}
                  style={pagerBtnStyle(false)}
                >
                  <RefreshCw size={13} />
                </button>
              </div>
            </div>

            {site !== 'all' && !isSearching && categories.length > 0 && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {categories.map((cat) => {
                  const active = (categoryUrl || categories[0]?.url) === cat.url;
                  return (
                    <button
                      key={cat.url}
                      type="button"
                      onClick={() => {
                        setCategoryUrl(cat.url);
                        setPage(1);
                      }}
                      style={{
                        padding: '4px 10px',
                        borderRadius: 6,
                        border: 'none',
                        background: active ? '#2563eb' : '#1b202d',
                        color: active ? '#fff' : '#9ca3af',
                        fontSize: 12,
                        cursor: 'pointer',
                      }}
                    >
                      {cat.name}
                    </button>
                  );
                })}
              </div>
            )}

            {activeBrowseQuery.isError ? (
              <div style={{ color: '#f87171', fontSize: 13 }}>
                {isSearching ? 'Search failed' : `Failed to load ${site}`}:{' '}
                {activeBrowseQuery.error instanceof Error
                  ? activeBrowseQuery.error.message
                  : 'Unknown error'}
              </div>
            ) : (
              <>
                <VideoGrid
                  items={activeBrowseItems}
                  bookmarkedUrls={bookmarkedUrls}
                  showPlatform={site === 'all'}
                  loading={activeBrowseQuery.isLoading}
                  downloadsByUrl={downloadsByUrl}
                  onToggleBookmark={(item) => void handleToggleBookmark(item)}
                  onOpen={(item) => void handleOpenVideo(item)}
                  onDownload={(item) => void handleDownloadVideo(item)}
                  onCancelDownload={(d) => void handleCancelDownload(d)}
                  emptyMessage={
                    activeBrowseQuery.isLoading
                      ? isSearching
                        ? 'Searching…'
                        : 'Loading videos…'
                      : isSearching
                        ? 'No matching videos.'
                        : 'No videos returned.'
                  }
                />

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 8,
                    paddingTop: 4,
                    flexShrink: 0,
                  }}
                >
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    style={pagerBtnStyle(page <= 1)}
                  >
                    <ChevronLeft size={14} />
                  </button>
                  <span style={{ fontSize: 12.5, color: '#9ca3af', minWidth: 54, textAlign: 'center' }}>
                    Page {page}
                  </span>
                  <button
                    type="button"
                    disabled={!hasMore}
                    onClick={() => setPage((p) => p + 1)}
                    style={pagerBtnStyle(!hasMore)}
                  >
                    <ChevronRight size={14} />
                  </button>
                </div>
              </>
            )}
          </>
        )}

        <div style={{ display: tab === 'erome' ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
          <EromePage
            isActive={tab === 'erome'}
            sidecarReady={sidecar?.state === 'ready'}
            downloadsByUrl={downloadsByUrl}
            onEnqueueItems={handleEnqueueItems}
            onCancelDownload={handleCancelDownload}
          />
        </div>

        {tab === 'bookmarks' && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <input
                type="text"
                value={bookmarkQuery}
                onChange={(e) => setBookmarkQuery(e.target.value)}
                placeholder="Instant FTS5 search bookmarks (title, code, actress, tag)…"
                style={{
                  flex: 1,
                  padding: '9px 12px',
                  borderRadius: 8,
                  border: '1px solid #262c3d',
                  background: '#161922',
                  color: '#fff',
                  fontSize: 13.5,
                  outline: 'none',
                }}
              />
              <span style={{ fontSize: 12.5, color: '#9ca3af' }}>
                {bookmarksQuery.data?.length ?? 0} saved
              </span>
            </div>

            <VideoGrid
              items={(bookmarksQuery.data ?? []).map((b) => ({
                url: b.url,
                site_name: b.site_name,
                code: b.code,
                title: b.title,
                thumbnail: b.thumbnail,
                duration: b.duration,
                tags: b.tags,
              }))}
              bookmarkedUrls={bookmarkedUrls}
              showPlatform
              loading={bookmarksQuery.isLoading}
              downloadsByUrl={downloadsByUrl}
              onToggleBookmark={(item) => void handleToggleBookmark(item)}
              onOpen={(item) => void handleOpenVideo(item)}
              onDownload={(item) => void handleDownloadVideo(item)}
              onCancelDownload={(d) => void handleCancelDownload(d)}
              emptyMessage="No bookmarks saved yet."
            />
          </>
        )}

        {tab === 'history' && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 14, fontWeight: 600 }}>Recent History</span>
              <button
                type="button"
                onClick={async () => {
                  await window.api.clearHistory();
                  await queryClient.invalidateQueries({ queryKey: ['history'] });
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '6px 10px',
                  borderRadius: 6,
                  border: '1px solid #262c3d',
                  background: '#161922',
                  color: '#9ca3af',
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                <Trash2 size={13} />
                <span>Clear</span>
              </button>
            </div>

            <VideoGrid
              items={(historyQuery.data ?? []).map((h) => ({
                url: h.url,
                site_name: h.site_name,
                title: h.title,
                thumbnail: h.thumbnail,
                duration: h.duration,
              }))}
              bookmarkedUrls={bookmarkedUrls}
              showPlatform
              loading={historyQuery.isLoading}
              downloadsByUrl={downloadsByUrl}
              onToggleBookmark={(item) => void handleToggleBookmark(item)}
              onOpen={(item) => void handleOpenVideo(item)}
              onDownload={(item) => void handleDownloadVideo(item)}
              onCancelDownload={(d) => void handleCancelDownload(d)}
              emptyMessage="No watch history yet."
            />
          </>
        )}

        {tab === 'downloads' && (
          <DownloadsPage
            downloads={downloads}
            onRefreshList={async () => {
              const list = await window.api.listDownloads();
              setDownloads(list);
            }}
          />
        )}

        {tab === 'settings' && <SettingsPage />}
      </main>

      {previewVideo && (
        <PreviewModal
          video={previewVideo}
          bookmarked={bookmarkedUrls.has(previewVideo.url)}
          onToggleBookmark={(item) => void handleToggleBookmark(item)}
          onDownload={(item) => void handleDownloadVideo(item)}
          onClose={() => setPreviewVideo(null)}
        />
      )}
    </div>
  );
}

function pagerBtnStyle(disabled: boolean): React.CSSProperties {
  return {
    width: 28,
    height: 28,
    borderRadius: 6,
    border: '1px solid #262c3d',
    background: '#161922',
    color: disabled ? '#4b5563' : '#e5e7eb',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: disabled ? 'default' : 'pointer',
  };
}
