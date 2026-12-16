import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Bookmark,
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
  SiteProbeResult,
  VideoCard,
} from '../shared/ipc';
import type { HarbourApi } from '../preload/index';
import { SplashScreen } from './components/SplashScreen';
import { VideoGrid } from './components/VideoGrid';
import { Select } from './components/ui/Select';
import { TitleBar } from './components/ui/TitleBar';
import { DownloadsPage } from './pages/DownloadsPage';
import { EromePage } from './pages/EromePage';
import { SettingsPage } from './pages/SettingsPage';
import { VideoPlayerPage } from './pages/VideoPlayerPage';
import { useTelemetryStore } from './stores/telemetry-store';

declare global {
  interface Window {
    api: HarbourApi;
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

function mergeDownloads(
  prev: DownloadSummary[],
  incoming: DownloadSummary[],
  clearOptimisticUrls?: Set<string>
): DownloadSummary[] {
  if (incoming.length === 0 && (!clearOptimisticUrls || clearOptimisticUrls.size === 0)) {
    return prev;
  }
  const incomingById = new Map(incoming.map((s) => [s.id, s]));
  const incomingUrls = new Set<string>(incoming.map((s) => s.page_url));
  if (clearOptimisticUrls) {
    for (const u of clearOptimisticUrls) incomingUrls.add(u);
  }

  const prevIds = new Set(prev.map((d) => d.id));
  const prepended: DownloadSummary[] = [];
  for (const s of incoming) {
    if (!prevIds.has(s.id)) {
      prepended.push(s);
    }
  }

  const updatedExisting: DownloadSummary[] = [];
  for (const d of prev) {
    if (d.id.startsWith('optimistic:') && incomingUrls.has(d.page_url)) {
      continue;
    }
    const next = incomingById.get(d.id);
    if (
      next &&
      (next.updated_at > d.updated_at ||
        (next.updated_at === d.updated_at && (d.state === 'queued' || next.state !== 'queued')))
    ) {
      updatedExisting.push(next);
    } else {
      updatedExisting.push(d);
    }
  }

  return [...prepended, ...updatedExisting];
}

export function App(): React.ReactElement {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<NavTab>('browse');
  const [sidebarHovered, setSidebarHovered] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved =
      localStorage.getItem('harbour-theme') ??
      localStorage.getItem('harbor-theme') ??
      localStorage.getItem('surfer-theme');
    return saved === 'light' ? 'light' : 'dark';
  });
  const [sidecar, setSidecar] = useState<SidecarStatus | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    localStorage.setItem('harbour-theme', theme);
  }, [theme]);

  const [site, setSite] = useState('all');
  const [categoryUrl, setCategoryUrl] = useState('');
  const [page, setPage] = useState(1);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  const [bookmarkQuery, setBookmarkQuery] = useState('');
  const [downloads, setDownloads] = useState<DownloadSummary[]>([]);
  const [previewVideo, setPreviewVideo] = useState<VideoCard | null>(null);
  const [browseResetNonce, setBrowseResetNonce] = useState(0);
  const [eromeResetNonce, setEromeResetNonce] = useState(0);
  const [bookmarksResetNonce, setBookmarksResetNonce] = useState(0);
  const [historyResetNonce, setHistoryResetNonce] = useState(0);

  const [showSplash, setShowSplash] = useState(true);
  const [probeResults, setProbeResults] = useState<Record<string, SiteProbeResult>>({});
  const [probingSites, setProbingSites] = useState(false);
  const [verifyingSite, setVerifyingSite] = useState<string | null>(null);
  const [probeRunId, setProbeRunId] = useState(0);
  const lastAutoDismissRunRef = useRef(-1);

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
      setDownloads((prev) => mergeDownloads(prev, [summary]));
    });
    const unsubBatch = window.api.onDownloadsBatchChanged((summaries) => {
      if (summaries.length === 0) return;
      setDownloads((prev) => mergeDownloads(prev, summaries));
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
  const sidecarReady = sidecar?.state === 'ready';

  // Run parallel platform availability probes as soon as the sidecar is ready.
  useEffect(() => {
    if (!sidecarReady || sites.length === 0) return;
    let cancelled = false;
    setProbingSites(true);
    setProbeResults((prev) => {
      const next: Record<string, SiteProbeResult> = {};
      for (const s of sites) {
        next[s.key] = {
          site: s.key,
          name: s.name,
          available: prev[s.key]?.available ?? true,
          status: 'checking',
        };
      }
      return next;
    });

    void Promise.allSettled(
      sites.map(async (s) => {
        const res = await window.api.probeSite(s.key);
        if (cancelled) return;
        setProbeResults((prev) => ({ ...prev, [s.key]: res }));
        if (res.available && res.browseResult) {
          queryClient.setQueryData(['browse', s.key, '', 1], res.browseResult);
        }
      })
    ).finally(() => {
      if (!cancelled) {
        setProbingSites(false);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [sidecarReady, sites, probeRunId, queryClient]);

  // Auto-dismiss splash shortly after all platform checks finish.
  useEffect(() => {
    if (!showSplash || !sidecarReady || probingSites || verifyingSite || sites.length === 0) {
      return;
    }
    if (lastAutoDismissRunRef.current === probeRunId) {
      return;
    }
    const allChecked = sites.every((s) => {
      const r = probeResults[s.key];
      return r && r.status !== 'checking';
    });
    if (!allChecked) return;

    const timer = window.setTimeout(() => {
      lastAutoDismissRunRef.current = probeRunId;
      setShowSplash(false);
    }, 550);
    return () => window.clearTimeout(timer);
  }, [showSplash, sidecarReady, probingSites, verifyingSite, sites, probeResults, probeRunId]);

  const availableSites = useMemo(
    () =>
      sites.filter((s) => {
        const probe = probeResults[s.key];
        return !probe || probe.status === 'checking' || probe.available;
      }),
    [sites, probeResults]
  );

  // If the currently selected single platform turns out unavailable, switch back to 'all'.
  useEffect(() => {
    if (site === 'all') return;
    const probe = probeResults[site];
    if (probe && probe.status !== 'checking' && !probe.available) {
      setSite('all');
      setCategoryUrl('');
      setPage(1);
    }
  }, [site, probeResults]);

  const handleVerifyCfSite = useCallback(
    async (siteKey: string) => {
      setVerifyingSite(siteKey);
      try {
        await window.api.fetchBrowse({ site: siteKey, url: '', page: 1, forceRefresh: true });
        const recheck = await window.api.probeSite(siteKey);
        setProbeResults((prev) => ({ ...prev, [siteKey]: recheck }));
        if (recheck.available && recheck.browseResult) {
          queryClient.setQueryData(['browse', siteKey, '', 1], recheck.browseResult);
        }
      } catch {
        // Ignore user-cancelled CF window
      } finally {
        setVerifyingSite(null);
      }
    },
    [queryClient]
  );

  const categoriesQuery = useQuery({
    queryKey: ['categories', site],
    queryFn: () => window.api.getCategories(site),
    enabled: sidecarReady && site !== 'all',
  });

  const browseTargetSites = useMemo(() => {
    if (tab !== 'browse' || isSearching) return [];
    if (site === 'all') return availableSites.map((s) => s.key);
    return [site];
  }, [tab, isSearching, site, availableSites]);

  const effectiveCategoryUrl = site === 'all' ? '' : categoryUrl;

  // Stale-while-revalidate: hydrate React Query cache from SQLite before/alongside network fetch.
  useEffect(() => {
    if (tab !== 'browse' || isSearching || browseTargetSites.length === 0) return;
    let cancelled = false;
    for (const siteKey of browseTargetSites) {
      const qKey = ['browse', siteKey, effectiveCategoryUrl, page] as const;
      if (queryClient.getQueryData(qKey)) continue;
      void window.api
        .getCachedBrowse({ site: siteKey, url: effectiveCategoryUrl, page })
        .then((cached) => {
          if (cancelled || !cached) return;
          if (!queryClient.getQueryData(qKey)) {
            queryClient.setQueryData(qKey, cached, {
              updatedAt: cached.isStale ? 0 : Date.now(),
            });
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [tab, isSearching, browseTargetSites, effectiveCategoryUrl, page, queryClient]);

  const browseQueries = useQueries({
    queries: browseTargetSites.map((siteKey) => ({
      queryKey: ['browse', siteKey, effectiveCategoryUrl, page] as const,
      queryFn: async (): Promise<BrowseResult> => {
        if (!sidecarReady) {
          const cached = await window.api.getCachedBrowse({
            site: siteKey,
            url: effectiveCategoryUrl,
            page,
          });
          if (cached) return cached;
          throw new Error('Engine is still starting');
        }
        return window.api.fetchBrowse({
          site: siteKey,
          url: effectiveCategoryUrl,
          page,
        });
      },
      enabled:
        tab === 'browse' &&
        !isSearching &&
        !showSplash &&
        (sidecarReady || Boolean(siteKey)),
    })),
  });

  const searchTargetSites = useMemo(() => {
    if (tab !== 'browse' || !isSearching) return [];
    if (site === 'all') return availableSites.map((s) => s.key);
    return [site];
  }, [tab, isSearching, site, availableSites]);

  const searchQueries = useQueries({
    queries: searchTargetSites.map((siteKey) => ({
      queryKey: ['search', siteKey, debouncedSearch, page] as const,
      queryFn: (): Promise<SearchResult> =>
        window.api.searchVideos({ site: siteKey, query: debouncedSearch, page }),
      enabled: tab === 'browse' && isSearching && !showSplash && sidecarReady,
    })),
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

    const res = await window.api.enqueueDownloads([
      {
        url: item.url,
        title: item.title,
        site_name: item.site_name,
        thumbnail_url: item.thumbnail,
      },
    ]);
    setDownloads((prev) =>
      mergeDownloads(prev, [...res.enqueued, ...res.duplicates], new Set([item.url]))
    );
  };

  const handleEnqueueItems = async (items: DownloadEnqueueItem[]) => {
    if (items.length === 0) return;
    const res = await window.api.enqueueDownloads(items);
    if (res.enqueued.length > 0 || res.duplicates.length > 0) {
      setDownloads((prev) => mergeDownloads(prev, [...res.enqueued, ...res.duplicates]));
    }
  };

  const handleCancelDownload = async (download: DownloadSummary) => {
    if (download.id.startsWith('optimistic:')) {
      setDownloads((prev) => prev.filter((d) => d.id !== download.id));
      return;
    }
    const updated = await window.api.cancelDownload({ jobId: download.id, deletePart: true });
    if (updated) {
      setDownloads((prev) => mergeDownloads(prev, [updated]));
    }
  };

  const handleSelectSite = (nextSite: string) => {
    setSite(nextSite);
    setCategoryUrl('');
    setPage(1);
  };

  const handleSidebarNav = (id: NavTab) => {
    setPreviewVideo(null);
    if (tab === id) {
      if (id === 'browse') {
        setSite('all');
        setCategoryUrl('');
        setPage(1);
        setSearchInput('');
        setDebouncedSearch('');
        setBrowseResetNonce((n) => n + 1);
      } else if (id === 'erome') {
        setEromeResetNonce((n) => n + 1);
      } else if (id === 'bookmarks') {
        setBookmarkQuery('');
        setBookmarksResetNonce((n) => n + 1);
      } else if (id === 'history') {
        setHistoryResetNonce((n) => n + 1);
      }
      return;
    }
    setTab(id);
  };

  const categories = categoriesQuery.data ?? [];
  const activeQueries = isSearching ? searchQueries : browseQueries;
  const activeTargetSites = isSearching ? searchTargetSites : browseTargetSites;

  const activeBrowseItems = useMemo(() => {
    const lists = activeQueries
      .map((q) => q.data?.items)
      .filter((items): items is VideoCard[] => Array.isArray(items) && items.length > 0);
    return lists.length === 1 ? lists[0] : interleaveLists(lists);
  }, [activeQueries]);

  const hasMore = activeQueries.some((q) => q.data?.has_more);
  const isInitialLoading =
    activeTargetSites.length > 0 &&
    activeBrowseItems.length === 0 &&
    activeQueries.some((q) => q.isLoading);
  const pendingCount = activeQueries.filter((q) => q.isFetching).length;
  const allQueriesErrored =
    activeTargetSites.length > 0 &&
    activeBrowseItems.length === 0 &&
    activeQueries.every((q) => q.isError);
  const firstQueryError = activeQueries.find((q) => q.error)?.error;

  const prefetchNextPage = useCallback(() => {
    if (!sidecarReady || !hasMore || tab !== 'browse') return;
    const nextPage = page + 1;
    if (isSearching) {
      for (let i = 0; i < searchTargetSites.length; i += 1) {
        if (!searchQueries[i]?.data?.has_more) continue;
        const sKey = searchTargetSites[i];
        void queryClient.prefetchQuery({
          queryKey: ['search', sKey, debouncedSearch, nextPage],
          queryFn: () => window.api.searchVideos({ site: sKey, query: debouncedSearch, page: nextPage }),
        });
      }
      return;
    }

    for (let i = 0; i < browseTargetSites.length; i += 1) {
      if (!browseQueries[i]?.data?.has_more) continue;
      const sKey = browseTargetSites[i];
      void queryClient.prefetchQuery({
        queryKey: ['browse', sKey, effectiveCategoryUrl, nextPage],
        queryFn: () =>
          window.api.fetchBrowse({ site: sKey, url: effectiveCategoryUrl, page: nextPage }),
      });
    }
  }, [
    sidecarReady,
    hasMore,
    tab,
    page,
    isSearching,
    searchTargetSites,
    searchQueries,
    debouncedSearch,
    browseTargetSites,
    browseQueries,
    effectiveCategoryUrl,
    queryClient,
  ]);

  // Automatically prefetch page + 1 in the background once current browse page settles.
  useEffect(() => {
    if (showSplash || tab !== 'browse' || isSearching || !sidecarReady || !hasMore || isInitialLoading) {
      return;
    }
    const timer = window.setTimeout(() => {
      prefetchNextPage();
    }, 350);
    return () => window.clearTimeout(timer);
  }, [showSplash, tab, isSearching, sidecarReady, hasMore, isInitialLoading, prefetchNextPage]);

  const activeDownloadsCount = useMemo(
    () =>
      downloads.filter(
        (d) =>
          d.state === 'downloading' ||
          d.state === 'queued' ||
          d.state === 'resolving' ||
          d.state === 'remuxing'
      ).length,
    [downloads]
  );

  const tabTitles: Record<NavTab, { title: string; subtitle: string }> = {
    browse: { title: 'Harbour', subtitle: 'Discover & stream across platforms' },
    erome: { title: 'Erome', subtitle: 'Albums & media collections' },
    bookmarks: { title: 'Bookmarks', subtitle: 'Saved library' },
    history: { title: 'History', subtitle: 'Recently watched' },
    downloads: { title: 'Downloads', subtitle: 'Queue & transfers' },
    settings: { title: 'Settings', subtitle: 'Engine, paths & preferences' },
  };

  const isMac = window.api.platform === 'darwin';

  return (
    <div
      className="app-canvas"
      style={{
        display: 'flex',
        flexDirection: 'row',
        width: '100%',
        height: '100vh',
        overflow: 'hidden',
        position: 'relative',
      }}
    >
      <svg
        width="0"
        height="0"
        aria-hidden="true"
        style={{ position: 'absolute', pointerEvents: 'none' }}
      >
        <defs>
          <filter
            id="vibrancy-safe-blur"
            x="0%"
            y="0%"
            width="100%"
            height="100%"
            colorInterpolationFilters="sRGB"
          >
            <feComponentTransfer>
              <feFuncA type="linear" slope="100" intercept="0" />
            </feComponentTransfer>
            <feGaussianBlur stdDeviation="16" />
            <feComponentTransfer>
              <feFuncA type="linear" slope="100" intercept="0" />
            </feComponentTransfer>
          </filter>
        </defs>
      </svg>
      <div style={{ width: 74, flexShrink: 0, height: '100%', position: 'relative', zIndex: 60 }}>
        <aside
          onMouseEnter={() => setSidebarHovered(true)}
          onMouseLeave={() => setSidebarHovered(false)}
          className={sidebarHovered ? 'sidebar-expanded' : 'sidebar-collapsed'}
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            bottom: 0,
            width: sidebarHovered ? 280 : 74,
            borderRadius: 0,
            display: 'flex',
            flexDirection: 'column',
            padding: '0 16px 16px',
            gap: 6,
            overflow: 'hidden',
            transition:
              'width 420ms cubic-bezier(0.22, 1, 0.36, 1), background-color 420ms cubic-bezier(0.22, 1, 0.36, 1), border-color 420ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        >
          <div
            className="app-drag"
            style={{
              height: isMac ? 54 : 18,
              flexShrink: 0,
            }}
          />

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
                onClick={() => handleSidebarNav(id)}
                className={`tab-switcher-item app-no-drag ${active ? 'tab-switcher-active' : 'tab-switcher-inactive'}`}
                style={{
                  justifyContent: 'flex-start',
                  gap: 12,
                  height: 42,
                  padding: '0 12px',
                  fontSize: 13.5,
                  fontWeight: active ? 600 : 500,
                  textAlign: 'left',
                  flexShrink: 0,
                  overflow: 'hidden',
                }}
              >
                <Icon size={18} style={{ flexShrink: 0 }} />
                <span
                  style={{
                    opacity: sidebarHovered ? 1 : 0,
                    transform: sidebarHovered ? 'translateX(0)' : 'translateX(-8px)',
                    transition: sidebarHovered
                      ? 'opacity 340ms cubic-bezier(0.22, 1, 0.36, 1) 60ms, transform 420ms cubic-bezier(0.22, 1, 0.36, 1)'
                      : 'opacity 180ms ease, transform 260ms ease',
                    pointerEvents: 'none',
                  }}
                >
                  {label}
                </span>
              </button>
            );
          })}
        </aside>
      </div>

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, isolation: 'isolate' }}>
        <TitleBar
          title={tabTitles[tab].title}
          subtitle={tabTitles[tab].subtitle}
          sidecar={sidecar}
          theme={theme}
          onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
          activeDownloadsCount={activeDownloadsCount}
          onOpenDownloads={() => handleSidebarNav('downloads')}
        />

        <main
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            padding: '8px 20px 16px 16px',
            gap: 14,
            minWidth: 0,
            minHeight: 0,
          }}
        >
          {previewVideo && (
            <VideoPlayerPage
              video={previewVideo}
              bookmarked={bookmarkedUrls.has(previewVideo.url)}
              onToggleBookmark={(item) => void handleToggleBookmark(item)}
              onDownload={(item) => void handleDownloadVideo(item)}
              onClose={() => setPreviewVideo(null)}
            />
          )}

          {tab === 'browse' && (
            <div
              style={{
                display: previewVideo ? 'none' : 'flex',
                flex: 1,
                flexDirection: 'column',
                gap: 14,
                minHeight: 0,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  flexWrap: 'wrap',
                  flexShrink: 0,
                }}
              >
                <Select
                  ariaLabel="Platform"
                  value={site}
                  onChange={handleSelectSite}
                  height={40}
                  options={[
                    {
                      value: 'all',
                      label: 'All Platforms',
                      disabled: availableSites.length === 0,
                    },
                    ...sites.map((s) => {
                      const probe = probeResults[s.key];
                      const unavailable = Boolean(
                        probe && probe.status !== 'checking' && !probe.available
                      );
                      return {
                        value: s.key,
                        label: s.name,
                        disabled: unavailable,
                        badge: unavailable
                          ? probe?.status === 'cf_required'
                            ? 'CF'
                            : 'Offline'
                          : undefined,
                      };
                    }),
                  ]}
                />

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
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder={
                      site === 'all'
                        ? 'Search across all platforms…'
                        : `Search ${sites.find((s) => s.key === site)?.name ?? site}…`
                    }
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
                      onClick={() => setSearchInput('')}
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

                {site === 'all' && pendingCount > 0 && activeBrowseItems.length > 0 && (
                  <span
                    className="pill-base pill-light font-metric"
                    style={{ padding: '5px 10px', fontSize: 11.5 }}
                    title="Streaming remaining platforms"
                  >
                    +{pendingCount} loading
                  </span>
                )}

                <button
                  type="button"
                  title="Check platform availability"
                  onClick={() => {
                    lastAutoDismissRunRef.current = -1;
                    setShowSplash(true);
                    setProbeRunId((n) => n + 1);
                  }}
                  className="btn-base btn-outline"
                  style={{ width: 40, height: 40, padding: 0, borderRadius: 9999 }}
                >
                  <Activity size={15} />
                </button>

                <button
                  type="button"
                  title="Refresh"
                  onClick={() => {
                    if (isSearching) {
                      for (const sKey of searchTargetSites) {
                        void queryClient.invalidateQueries({
                          queryKey: ['search', sKey, debouncedSearch, page],
                        });
                      }
                    } else {
                      for (const sKey of browseTargetSites) {
                        void queryClient.fetchQuery({
                          queryKey: ['browse', sKey, effectiveCategoryUrl, page],
                          queryFn: () =>
                            window.api.fetchBrowse({
                              site: sKey,
                              url: effectiveCategoryUrl,
                              page,
                              forceRefresh: true,
                            }),
                        });
                      }
                    }
                  }}
                  className="btn-base btn-outline"
                  style={{ width: 40, height: 40, padding: 0, borderRadius: 9999 }}
                >
                  <RefreshCw size={15} />
                </button>
              </div>

              {site !== 'all' && !isSearching && categories.length > 0 && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', padding: '0 2px' }}>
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
                        className={`tab-switcher-item ${active ? 'tab-switcher-active' : 'tab-switcher-inactive'}`}
                        style={{
                          padding: '6px 14px',
                          fontSize: 12.5,
                          border: active ? 'none' : '1px solid var(--border-hairline)',
                        }}
                      >
                        {cat.name}
                      </button>
                    );
                  })}
                </div>
              )}

              {allQueriesErrored ? (
                <div className="pill-base pill-error" style={{ alignSelf: 'flex-start', padding: '8px 14px', fontSize: 13 }}>
                  {isSearching ? 'Search failed' : `Failed to load ${site}`}:{' '}
                  {firstQueryError instanceof Error
                    ? firstQueryError.message
                    : 'Unknown error'}
                </div>
              ) : (
                <VideoGrid
                  items={activeBrowseItems}
                  bookmarkedUrls={bookmarkedUrls}
                  showPlatform={site === 'all'}
                  loading={isInitialLoading}
                  downloadsByUrl={downloadsByUrl}
                  onToggleBookmark={(item) => void handleToggleBookmark(item)}
                  onOpen={(item) => void handleOpenVideo(item)}
                  onDownload={(item) => void handleDownloadVideo(item)}
                  onCancelDownload={(d) => void handleCancelDownload(d)}
                  scrollResetKey={`${site}|${effectiveCategoryUrl}|${debouncedSearch}|${page}|${browseResetNonce}`}
                  emptyMessage={
                    isInitialLoading
                      ? isSearching
                        ? 'Searching…'
                        : 'Loading videos…'
                      : availableSites.length === 0
                        ? 'No platforms are currently available. Click the check button to retry.'
                        : isSearching
                          ? 'No matching videos.'
                          : 'No videos returned.'
                  }
                  footer={
                    (activeBrowseItems.length > 0 || page > 1) && (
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
                          onMouseEnter={prefetchNextPage}
                          onFocus={prefetchNextPage}
                          onClick={() => setPage((p) => p + 1)}
                          className="btn-base btn-outline"
                          style={{ width: 34, height: 34, padding: 0, borderRadius: 9999 }}
                        >
                          <ChevronRight size={15} />
                        </button>
                      </div>
                    )
                  }
                />
              )}
            </div>
          )}

          <div style={{ display: tab === 'erome' && !previewVideo ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
            <EromePage
              isActive={tab === 'erome' && !previewVideo}
              sidecarReady={sidecar?.state === 'ready'}
              downloadsByUrl={downloadsByUrl}
              onEnqueueItems={handleEnqueueItems}
              onCancelDownload={handleCancelDownload}
              homeResetNonce={eromeResetNonce}
            />
          </div>

          {tab === 'bookmarks' && (
            <div
              style={{
                display: previewVideo ? 'none' : 'flex',
                flex: 1,
                flexDirection: 'column',
                gap: 14,
                minHeight: 0,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  flexShrink: 0,
                }}
              >
                <div style={{ position: 'relative', flex: 1, display: 'flex', alignItems: 'center' }}>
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
                    value={bookmarkQuery}
                    onChange={(e) => setBookmarkQuery(e.target.value)}
                    placeholder="Instant FTS5 search bookmarks (title, code, actress, tag)…"
                    className="input-theme"
                    style={{ height: 40, padding: '0 14px 0 38px' }}
                  />
                </div>
                <span className="pill-base pill-light font-metric" style={{ padding: '6px 12px' }}>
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
                scrollResetKey={bookmarksResetNonce}
                emptyMessage="No bookmarks saved yet."
              />
            </div>
          )}

          {tab === 'history' && (
            <div
              style={{
                display: previewVideo ? 'none' : 'flex',
                flex: 1,
                flexDirection: 'column',
                gap: 14,
                minHeight: 0,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexShrink: 0,
                }}
              >
                <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>
                  Recent Watch History
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    await window.api.clearHistory();
                    await queryClient.invalidateQueries({ queryKey: ['history'] });
                  }}
                  className="btn-base btn-outline"
                  style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
                >
                  <Trash2 size={13} />
                  <span>Clear History</span>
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
                scrollResetKey={historyResetNonce}
                emptyMessage="No watch history yet."
              />
            </div>
          )}

          {tab === 'downloads' && !previewVideo && (
            <DownloadsPage
              downloads={downloads}
              onRefreshList={async () => {
                const list = await window.api.listDownloads();
                setDownloads(list);
              }}
            />
          )}

          {tab === 'settings' && !previewVideo && <SettingsPage />}
        </main>
      </div>

      {showSplash && (
        <SplashScreen
          sites={sites}
          sidecar={sidecar}
          results={probeResults}
          checking={probingSites}
          verifyingSite={verifyingSite}
          onVerifyCf={(sKey) => void handleVerifyCfSite(sKey)}
          onRetryAll={() => {
            lastAutoDismissRunRef.current = -1;
            setProbeRunId((n) => n + 1);
          }}
          onContinue={() => {
            lastAutoDismissRunRef.current = probeRunId;
            setShowSplash(false);
          }}
        />
      )}
    </div>
  );
}
