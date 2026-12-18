import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Compass,
  Download,
  Film,
  Home,
  Images,
  Settings,
  Sparkles,
  Tv,
} from 'lucide-react';
import type {
  DownloadEnqueueItem,
  DownloadSummary,
  SidecarStatus,
  SiteInfo,
  SiteProbeResult,
  VideoCard,
} from '../shared/ipc';
import type { HarbourApi } from '../preload/index';
import {
  CategoryBrowseView,
  createDefaultCategoryTabState,
  type CategoryTabState,
  type VideoCategoryTab,
} from './components/CategoryBrowseView';
import { HomeView } from './components/HomeView';
import type { CfBatchProgress } from './components/PlatformAvailabilityCard';
import { SplashScreen } from './components/SplashScreen';
import { StarRepoModal } from './components/StarRepoModal';
import { TitleBar } from './components/ui/TitleBar';
import { CoomerPage } from './pages/CoomerPage';
import { DownloadsPage } from './pages/DownloadsPage';
import { EromePage } from './pages/EromePage';
import { Iss3AlbumsPage } from './pages/Iss3AlbumsPage';
import { SettingsPage } from './pages/SettingsPage';
import { VideoPlayerPage } from './pages/VideoPlayerPage';
import { useTelemetryStore } from './stores/telemetry-store';

declare global {
  interface Window {
    api: HarbourApi;
  }
}

type NavTab =
  | 'home'
  | 'jav'
  | 'hentai'
  | 'albums'
  | 'desi'
  | 'classic'
  | 'downloads'
  | 'settings';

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

const VIDEO_CATEGORY_LABELS: Record<VideoCategoryTab, string> = {
  jav: 'Jav',
  hentai: 'Hentai',
  classic: 'Classic',
  desi: 'Desi',
};

export function App(): React.ReactElement {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<NavTab>('home');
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

  const [tabStates, setTabStates] = useState<Record<VideoCategoryTab, CategoryTabState>>({
    jav: createDefaultCategoryTabState(),
    hentai: createDefaultCategoryTabState(),
    classic: createDefaultCategoryTabState(),
    desi: createDefaultCategoryTabState(),
  });
  const [albumSite, setAlbumSite] = useState<'erome' | 'coomer' | 'indiansexstories3_albums'>('erome');

  const [downloads, setDownloads] = useState<DownloadSummary[]>([]);
  const [previewVideo, setPreviewVideo] = useState<VideoCard | null>(null);
  const [eromeResetNonce, setEromeResetNonce] = useState(0);
  const [coomerResetNonce, setCoomerResetNonce] = useState(0);
  const [homeResetNonce, setHomeResetNonce] = useState(0);

  const [showSplash, setShowSplash] = useState(true);
  const [showStarPrompt, setShowStarPrompt] = useState(false);
  const [probeResults, setProbeResults] = useState<Record<string, SiteProbeResult>>({});
  const [verifyingSite, setVerifyingSite] = useState<string | null>(null);
  const [cfBatchState, setCfBatchState] = useState<{
    category: VideoCategoryTab;
    progress: CfBatchProgress;
  } | null>(null);
  const [cfBannerDismissedTabs, setCfBannerDismissedTabs] = useState<
    Partial<Record<VideoCategoryTab, boolean>>
  >({});
  const siteProbeRunRef = useRef<Record<string, number>>({});
  const probedOnReadyRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    void window.api.getInitialState().then((data) => {
      setSidecar(data.sidecarStatus);
      setDownloads(data.downloads);
      if (data.shouldShowStarPrompt) {
        setShowStarPrompt(true);
      }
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

  const sitesQuery = useQuery({
    queryKey: ['sites'],
    queryFn: () => window.api.listSites(),
  });

  const settingsQuery = useQuery({
    queryKey: ['settings'],
    queryFn: () => window.api.getSettings(),
  });

  const sidecarReady = sidecar?.state === 'ready';

  useEffect(() => {
    if (sidecarReady) {
      void queryClient.invalidateQueries({ queryKey: ['sites'] });
    }
  }, [sidecarReady, queryClient]);

  const allSites = sitesQuery.data ?? [];
  const disabledSitesSet = useMemo(
    () => new Set((settingsQuery.data?.disabledSites ?? []).map((s) => s.toLowerCase())),
    [settingsQuery.data?.disabledSites]
  );

  const enabledVideoSites = useMemo(
    () =>
      allSites.filter(
        (s) => (s.kind ?? 'video') === 'video' && !disabledSitesSet.has(s.key.toLowerCase())
      ),
    [allSites, disabledSitesSet]
  );

  const enabledAlbumSites = useMemo(
    () =>
      allSites.filter(
        (s) => (s.kind ?? 'video') === 'album' && !disabledSitesSet.has(s.key.toLowerCase())
      ),
    [allSites, disabledSitesSet]
  );

  const probeSiteList = useCallback(
    (sitesToProbe: SiteInfo[], options?: { clearBrowseCache?: boolean }) => {
      if (sitesToProbe.length === 0) return;
      const runIds: Record<string, number> = {};
      for (const s of sitesToProbe) {
        const nextRunId = (siteProbeRunRef.current[s.key] ?? 0) + 1;
        siteProbeRunRef.current[s.key] = nextRunId;
        runIds[s.key] = nextRunId;
        if (options?.clearBrowseCache) {
          queryClient.removeQueries({ queryKey: ['browse', s.key] });
        }
      }

      setProbeResults((prev) => {
        const next = { ...prev };
        for (const s of sitesToProbe) {
          next[s.key] = {
            site: s.key,
            name: s.name,
            available: false,
            status: 'checking',
          };
        }
        return next;
      });

      void Promise.allSettled(
        sitesToProbe.map(async (s) => {
          const res = await window.api.probeSite(s.key);
          if (siteProbeRunRef.current[s.key] !== runIds[s.key]) return;
          setProbeResults((prev) => ({ ...prev, [s.key]: res }));
          if (res.available && res.browseResult) {
            queryClient.setQueryData(['browse', s.key, '', 1], res.browseResult);
          }
        })
      );
    },
    [queryClient]
  );

  // Run parallel platform availability probes in the background as soon as the sidecar is ready.
  useEffect(() => {
    if (!sidecarReady) {
      probedOnReadyRef.current.clear();
      return;
    }
    const unprobed = enabledVideoSites.filter((s) => !probedOnReadyRef.current.has(s.key));
    if (unprobed.length === 0) return;
    for (const s of unprobed) {
      probedOnReadyRef.current.add(s.key);
    }
    probeSiteList(unprobed);
  }, [sidecarReady, enabledVideoSites, probeSiteList]);

  // Keep active album switcher valid if the selected album site is disabled in Settings.
  useEffect(() => {
    if (enabledAlbumSites.length === 0) return;
    if (!enabledAlbumSites.some((s) => s.key === albumSite)) {
      const firstKey = enabledAlbumSites[0].key;
      if (firstKey === 'erome' || firstKey === 'coomer' || firstKey === 'indiansexstories3_albums') {
        setAlbumSite(firstKey);
      }
    }
  }, [albumSite, enabledAlbumSites]);

  const handleVerifyCfSite = useCallback(
    async (siteKey: string) => {
      setVerifyingSite(siteKey);
      try {
        const browseRes = await window.api.fetchBrowse({
          site: siteKey,
          url: '',
          page: 1,
          forceRefresh: true,
        });
        const recheck = await window.api.probeSite(siteKey);
        setProbeResults((prev) => ({ ...prev, [siteKey]: recheck }));
        const resultToCache =
          recheck.available && recheck.browseResult ? recheck.browseResult : browseRes;
        if (resultToCache) {
          queryClient.setQueryData(['browse', siteKey, '', 1], resultToCache);
        }
      } catch {
        // Ignore user-cancelled CF window
      } finally {
        setVerifyingSite(null);
      }
    },
    [queryClient]
  );

  const handleVerifyCategoryCf = useCallback(
    async (category: VideoCategoryTab, siteKeys: string[]) => {
      if (siteKeys.length === 0) return;
      const MAX_ATTEMPTS = 3;

      for (let idx = 0; idx < siteKeys.length; idx += 1) {
        const siteKey = siteKeys[idx];
        const siteName = allSites.find((s) => s.key === siteKey)?.name ?? siteKey;
        setVerifyingSite(siteKey);

        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
          setCfBatchState({
            category,
            progress: {
              siteKey,
              siteName,
              index: idx + 1,
              total: siteKeys.length,
              attempt,
              maxAttempts: MAX_ATTEMPTS,
            },
          });

          try {
            const browseRes = await window.api.fetchBrowse({
              site: siteKey,
              url: '',
              page: 1,
              forceRefresh: true,
            });
            const recheck = await window.api.probeSite(siteKey);
            setProbeResults((prev) => ({ ...prev, [siteKey]: recheck }));
            if (recheck.available) {
              const resultToCache = recheck.browseResult ?? browseRes;
              if (resultToCache) {
                queryClient.setQueryData(['browse', siteKey, '', 1], resultToCache);
              }
              break;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/closed by user/i.test(msg)) {
              break;
            }
          }
        }
      }

      setVerifyingSite(null);
      setCfBatchState(null);
      setCfBannerDismissedTabs((prev) => ({ ...prev, [category]: true }));
    },
    [allSites, queryClient]
  );

  const bookmarkedUrlsQuery = useQuery({
    queryKey: ['bookmarked-urls'],
    queryFn: () => window.api.listBookmarkedUrls(),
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

  const handleToggleBookmark = useCallback(
    async (item: VideoCard) => {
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
    },
    [queryClient]
  );

  const handleOpenVideo = useCallback(
    async (item: VideoCard) => {
      setPreviewVideo(item);
      await window.api.recordHistory({
        url: item.url,
        site_name: item.site_name,
        title: item.title,
        thumbnail: item.thumbnail,
        duration: item.duration,
      });
      void queryClient.invalidateQueries({ queryKey: ['history'] });
    },
    [queryClient]
  );

  const handleDownloadVideo = useCallback(async (item: VideoCard) => {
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
  }, []);

  const handleEnqueueItems = useCallback(async (items: DownloadEnqueueItem[]) => {
    if (items.length === 0) return;
    const res = await window.api.enqueueDownloads(items);
    if (res.enqueued.length > 0 || res.duplicates.length > 0) {
      setDownloads((prev) => mergeDownloads(prev, [...res.enqueued, ...res.duplicates]));
    }
  }, []);

  const handleCancelDownload = useCallback(async (download: DownloadSummary) => {
    if (download.id.startsWith('optimistic:')) {
      setDownloads((prev) => prev.filter((d) => d.id !== download.id));
      return;
    }
    const updated = await window.api.cancelDownload({ jobId: download.id, deletePart: true });
    if (updated) {
      setDownloads((prev) => mergeDownloads(prev, [updated]));
    }
  }, []);

  const handleCategoryStateChange = useCallback(
    (category: VideoCategoryTab, updater: (prev: CategoryTabState) => CategoryTabState) => {
      setTabStates((prev) => ({
        ...prev,
        [category]: updater(prev[category]),
      }));
    },
    []
  );

  const handleCheckTabAvailability = useCallback(
    (category: VideoCategoryTab) => {
      const tabSites = enabledVideoSites.filter(
        (s) => (s.category ?? 'classic') === category
      );
      setCfBannerDismissedTabs((prev) => ({ ...prev, [category]: false }));
      probeSiteList(tabSites, { clearBrowseCache: true });
    },
    [enabledVideoSites, probeSiteList]
  );

  const handleSidebarNav = (id: NavTab) => {
    setPreviewVideo(null);
    if (tab === id) {
      if (id === 'jav' || id === 'hentai' || id === 'classic') {
        setTabStates((prev) => ({
          ...prev,
          [id]: {
            ...createDefaultCategoryTabState(),
            resetNonce: prev[id].resetNonce + 1,
          },
        }));
      } else if (id === 'albums') {
        if (albumSite === 'coomer') {
          setCoomerResetNonce((n) => n + 1);
        } else {
          setEromeResetNonce((n) => n + 1);
        }
      } else if (id === 'home') {
        setHomeResetNonce((n) => n + 1);
      }
      return;
    }
    setTab(id);
  };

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
    home: { title: 'Home', subtitle: 'Saved bookmarks & recently watched' },
    jav: { title: 'Jav', subtitle: 'Japanese adult video platforms' },
    hentai: { title: 'Hentai', subtitle: 'Anime & 3D hentai platforms' },
    albums: { title: 'Albums', subtitle: 'Galleries & creator media collections' },
    desi: { title: 'Desi', subtitle: 'Regional platforms' },
    classic: { title: 'Classic', subtitle: 'General video platforms' },
    downloads: { title: 'Downloads', subtitle: 'Queue & transfers' },
    settings: { title: 'Settings', subtitle: 'Engine, sources & preferences' },
  };

  const isMac = window.api.platform === 'darwin';

  const navSections: Array<Array<{ id: NavTab; label: string; icon: React.ComponentType<{ size?: number; style?: React.CSSProperties }> }>> = [
    [{ id: 'home', label: 'Home', icon: Home }],
    [
      { id: 'jav', label: 'Jav', icon: Compass },
      { id: 'hentai', label: 'Hentai', icon: Sparkles },
      { id: 'albums', label: 'Albums', icon: Images },
      { id: 'desi', label: 'Desi', icon: Tv },
      { id: 'classic', label: 'Classic', icon: Film },
    ],
    [
      { id: 'downloads', label: 'Downloads', icon: Download },
      { id: 'settings', label: 'Settings', icon: Settings },
    ],
  ];

  const activeAlbumSite = enabledAlbumSites.some((s) => s.key === albumSite)
    ? albumSite
    : enabledAlbumSites[0]?.key ?? null;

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

          {navSections.map((group, groupIdx) => (
            <React.Fragment key={groupIdx}>
              {groupIdx > 0 && (
                <div
                  style={{
                    height: 1,
                    margin: '4px 8px',
                    backgroundColor: 'var(--border-hairline)',
                    flexShrink: 0,
                  }}
                />
              )}
              {group.map(({ id, label, icon: Icon }) => {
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
            </React.Fragment>
          ))}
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

          {tab === 'home' && !previewVideo && (
            <HomeView
              bookmarkedUrls={bookmarkedUrls}
              downloadsByUrl={downloadsByUrl}
              onToggleBookmark={(item) => void handleToggleBookmark(item)}
              onOpenVideo={(item) => void handleOpenVideo(item)}
              onDownloadVideo={(item) => void handleDownloadVideo(item)}
              onCancelDownload={(d) => void handleCancelDownload(d)}
              scrollResetNonce={homeResetNonce}
            />
          )}

          {(tab === 'jav' || tab === 'hentai' || tab === 'classic' || tab === 'desi') && (
            <div
              style={{
                display: previewVideo ? 'none' : 'flex',
                flex: 1,
                flexDirection: 'column',
                minHeight: 0,
              }}
            >
              <CategoryBrowseView
                key={tab}
                category={tab}
                categoryLabel={VIDEO_CATEGORY_LABELS[tab]}
                sites={enabledVideoSites.filter((s) => (s.category ?? 'classic') === tab)}
                totalCategorySites={
                  allSites.filter(
                    (s) => (s.kind ?? 'video') === 'video' && (s.category ?? 'classic') === tab
                  ).length
                }
                sidecar={sidecar}
                probeResults={probeResults}
                verifyingSite={verifyingSite}
                cfBatchProgress={cfBatchState?.category === tab ? cfBatchState.progress : null}
                cfBannerDismissed={Boolean(cfBannerDismissedTabs[tab])}
                onVerifyCf={(sKey) => void handleVerifyCfSite(sKey)}
                onVerifyAllCf={(sKeys) => void handleVerifyCategoryCf(tab, sKeys)}
                sidecarReady={sidecarReady}
                isActive={!previewVideo}
                state={tabStates[tab]}
                onStateChange={handleCategoryStateChange}
                bookmarkedUrls={bookmarkedUrls}
                downloadsByUrl={downloadsByUrl}
                onToggleBookmark={(item) => void handleToggleBookmark(item)}
                onOpenVideo={(item) => void handleOpenVideo(item)}
                onDownloadVideo={(item) => void handleDownloadVideo(item)}
                onCancelDownload={(d) => void handleCancelDownload(d)}
                onCheckAvailability={() => handleCheckTabAvailability(tab)}
                onOpenSettings={() => handleSidebarNav('settings')}
              />
            </div>
          )}

          <div
            style={{
              display: tab === 'albums' && !previewVideo ? 'flex' : 'none',
              flex: 1,
              flexDirection: 'column',
              gap: 14,
              minHeight: 0,
            }}
          >
            {enabledAlbumSites.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                {enabledAlbumSites.map((s) => {
                  const active = activeAlbumSite === s.key;
                  return (
                    <button
                      key={s.key}
                      type="button"
                      onClick={() => {
                        if (
                          s.key === 'erome' ||
                          s.key === 'coomer' ||
                          s.key === 'indiansexstories3_albums'
                        ) {
                          setAlbumSite(s.key);
                        }
                      }}
                      className={`tab-switcher-item ${active ? 'tab-switcher-active' : 'tab-switcher-inactive'}`}
                      style={{
                        padding: '7px 16px',
                        fontSize: 13,
                        fontWeight: active ? 600 : 500,
                        border: active ? 'none' : '1px solid var(--border-hairline)',
                      }}
                    >
                      {s.name}
                    </button>
                  );
                })}
              </div>
            )}

            {enabledAlbumSites.length === 0 && (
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
                    All Album sources are disabled
                  </h2>
                  <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55, color: 'var(--text-secondary)' }}>
                    Enable Erome or Coomer in Settings to browse albums here.
                  </p>
                  <button
                    type="button"
                    onClick={() => handleSidebarNav('settings')}
                    className="btn-base btn-primary"
                    style={{ height: 36, padding: '0 18px', fontSize: 13, borderRadius: 9999 }}
                  >
                    <Settings size={14} />
                    <span>Open Settings</span>
                  </button>
                </div>
              </div>
            )}

            <div
              style={{
                display: activeAlbumSite === 'erome' ? 'flex' : 'none',
                flex: 1,
                minHeight: 0,
              }}
            >
              <EromePage
                isActive={tab === 'albums' && activeAlbumSite === 'erome' && !previewVideo}
                sidecarReady={sidecarReady}
                downloadsByUrl={downloadsByUrl}
                onEnqueueItems={handleEnqueueItems}
                onCancelDownload={handleCancelDownload}
                homeResetNonce={coomerResetNonce}
              />
            </div>

            <div
              style={{
                display: activeAlbumSite === 'coomer' ? 'flex' : 'none',
                flex: 1,
                minHeight: 0,
              }}
            >
              <CoomerPage
                isActive={tab === 'albums' && activeAlbumSite === 'coomer' && !previewVideo}
                sidecarReady={sidecarReady}
                downloadsByUrl={downloadsByUrl}
                onEnqueueItems={handleEnqueueItems}
                onCancelDownload={handleCancelDownload}
                homeResetNonce={coomerResetNonce}
              />
            </div>

            <div
              style={{
                display: activeAlbumSite === 'indiansexstories3_albums' ? 'flex' : 'none',
                flex: 1,
                minHeight: 0,
              }}
            >
              <Iss3AlbumsPage
                isActive={
                  tab === 'albums' &&
                  activeAlbumSite === 'indiansexstories3_albums' &&
                  !previewVideo
                }
                sidecarReady={sidecarReady}
                downloadsByUrl={downloadsByUrl}
                onEnqueueItems={handleEnqueueItems}
                onCancelDownload={handleCancelDownload}
                homeResetNonce={coomerResetNonce}
              />
            </div>
          </div>

          {tab === 'downloads' && !previewVideo && (
            <DownloadsPage
              downloads={downloads}
              sites={allSites}
              onRefreshList={async () => {
                const list = await window.api.listDownloads();
                setDownloads(list);
              }}
            />
          )}

          {tab === 'settings' && !previewVideo && <SettingsPage />}
        </main>
      </div>

      {showSplash && <SplashScreen onFinish={() => setShowSplash(false)} />}
      {!showSplash && showStarPrompt && (
        <StarRepoModal onClose={() => setShowStarPrompt(false)} />
      )}
    </div>
  );
}
