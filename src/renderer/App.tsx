import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  DEFAULT_DISABLED_CATEGORIES,
  type BrowseResult,
  type DownloadEnqueueItem,
  type DownloadSummary,
  type SidecarStatus,
  type SiteCategory,
  type SiteInfo,
  type SiteProbeResult,
  type UpdateCheckResult,
  type VideoCard,
  type VpnState,
} from '../shared/ipc';
import type { HarbourApi } from '../preload/index';
import {
  AlbumsBrowseView,
  createDefaultAlbumTabState,
  type AlbumTabState,
} from './components/AlbumsBrowseView';
import {
  CategoryBrowseView,
  createDefaultCategoryTabState,
  type CategoryTabState,
  type VideoCategoryTab,
} from './components/CategoryBrowseView';
import { HomeView } from './components/HomeView';
import type { CfBatchProgress } from './components/PlatformAvailabilityCard';
import { Sidebar, type NavTab } from './components/Sidebar';
import { SplashScreen } from './components/SplashScreen';
import { StarRepoModal } from './components/StarRepoModal';
import { UpdateBanner } from './components/UpdateBanner';
import { TitleBar } from './components/ui/TitleBar';
import { VpnPromptModal } from './components/VpnPromptModal';
import { isVpnEligibleProbe, type VpnPromptRequest } from './utils/vpn';
import { DownloadsPage } from './pages/DownloadsPage';
import { SettingsPage } from './pages/SettingsPage';
import { VideoPlayerPage } from './pages/VideoPlayerPage';
import { useTelemetryStore } from './stores/telemetry-store';

declare global {
  interface Window {
    api: HarbourApi;
  }
}

const PROBE_CONCURRENCY = 4;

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
  extreme: 'Extreme',
};

export function App(): React.ReactElement {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<NavTab>('home');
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
    void window.api.setWindowTheme(theme);
  }, [theme]);

  const [tabStates, setTabStates] = useState<Record<VideoCategoryTab, CategoryTabState>>({
    jav: createDefaultCategoryTabState(),
    hentai: createDefaultCategoryTabState(),
    classic: createDefaultCategoryTabState(),
    desi: createDefaultCategoryTabState(),
    extreme: createDefaultCategoryTabState(),
  });
  const [albumTabState, setAlbumTabState] = useState<AlbumTabState>(() =>
    createDefaultAlbumTabState()
  );

  const [downloads, setDownloads] = useState<DownloadSummary[]>([]);
  const [previewVideo, setPreviewVideo] = useState<VideoCard | null>(null);
  const [playerMinimized, setPlayerMinimized] = useState(false);
  const [homeResetNonce, setHomeResetNonce] = useState(0);

  const [showSplash, setShowSplash] = useState(true);
  const [showStarPrompt, setShowStarPrompt] = useState(false);
  const [availableUpdate, setAvailableUpdate] = useState<UpdateCheckResult | null>(null);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [pendingNavTab, setPendingNavTab] = useState<NavTab | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, SiteProbeResult>>({});
  const [verifyingSite, setVerifyingSite] = useState<string | null>(null);
  const [cfBatchState, setCfBatchState] = useState<{
    category: VideoCategoryTab | 'albums';
    progress: CfBatchProgress;
  } | null>(null);
  const [cfBannerDismissedTabs, setCfBannerDismissedTabs] = useState<
    Partial<Record<VideoCategoryTab | 'albums', boolean>>
  >({});
  const [vpnState, setVpnState] = useState<VpnState | null>(null);
  const [vpnPrompt, setVpnPrompt] = useState<VpnPromptRequest | null>(null);
  const vpnSitesRef = useRef<string[]>([]);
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
    void window.api
      .getVpnState()
      .then(setVpnState)
      .catch(() => {
        // Ignore initial VPN state error
      });
    const unsubStatus = window.api.onSidecarStatus((status) => {
      setSidecar(status);
    });
    const unsubVpn = window.api.onVpnStateChanged((next) => {
      setVpnState(next);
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
      unsubVpn();
      unsubTelemetry();
      unsubJobState();
      unsubBatch();
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void window.api
        .checkForUpdates()
        .then((res) => {
          if (res.status === 'update-available' && res.latestVersion) {
            const dismissedVersion = localStorage.getItem('harbour-dismissed-update');
            if (dismissedVersion !== res.latestVersion) {
              setAvailableUpdate(res);
            }
          }
        })
        .catch(() => {
          // Ignore background update check failures
        });
    }, 3500);
    return () => window.clearTimeout(timer);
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
  const disabledCategoriesSet = useMemo(
    () =>
      new Set<SiteCategory>(
        (settingsQuery.data?.disabledCategories ?? DEFAULT_DISABLED_CATEGORIES).map(
          (c) => c.toLowerCase() as SiteCategory
        )
      ),
    [settingsQuery.data?.disabledCategories]
  );

  const enabledSites = useMemo(
    () =>
      allSites.filter(
        (s) =>
          !disabledSitesSet.has(s.key.toLowerCase()) &&
          !disabledCategoriesSet.has((s.category ?? 'classic') as SiteCategory)
      ),
    [allSites, disabledSitesSet, disabledCategoriesSet]
  );

  useEffect(() => {
    if (
      (tab === 'jav' ||
        tab === 'hentai' ||
        tab === 'albums' ||
        tab === 'desi' ||
        tab === 'classic' ||
        tab === 'extreme') &&
      disabledCategoriesSet.has(tab)
    ) {
      setTab('home');
    }
  }, [tab, disabledCategoriesSet]);

  const enabledVideoSites = useMemo(
    () => enabledSites.filter((s) => (s.kind ?? 'video') === 'video'),
    [enabledSites]
  );

  const enabledAlbumSites = useMemo(
    () => enabledSites.filter((s) => (s.kind ?? 'video') === 'album'),
    [enabledSites]
  );

  const probeSiteList = useCallback(
    (
      sitesToProbe: SiteInfo[],
      options?: { clearBrowseCache?: boolean; autoPromptOnBlocked?: boolean }
    ) => {
      if (sitesToProbe.length === 0) return;
      const runIds: Record<string, number> = {};
      const runResults: Record<string, SiteProbeResult> = {};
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

      let pendingUpdates: Record<string, SiteProbeResult> = {};
      let pendingBrowseCache: Array<{ siteKey: string; result: BrowseResult }> = [];
      let flushTimer: number | null = null;

      const flushPending = () => {
        if (flushTimer !== null) {
          window.clearTimeout(flushTimer);
          flushTimer = null;
        }
        const updates = pendingUpdates;
        const browseItems = pendingBrowseCache;
        pendingUpdates = {};
        pendingBrowseCache = [];
        if (browseItems.length > 0) {
          for (const item of browseItems) {
            queryClient.setQueryData(['browse', item.siteKey, '', 1], item.result);
          }
        }
        if (Object.keys(updates).length > 0) {
          setProbeResults((prev) => ({ ...prev, ...updates }));
        }
      };

      const scheduleFlush = () => {
        if (flushTimer !== null) return;
        flushTimer = window.setTimeout(flushPending, 100);
      };

      let cursor = 0;
      const worker = async () => {
        while (cursor < sitesToProbe.length) {
          const s = sitesToProbe[cursor++];
          try {
            const res = await window.api.probeSite(s.key);
            if (siteProbeRunRef.current[s.key] !== runIds[s.key]) continue;
            runResults[s.key] = res;
            pendingUpdates[s.key] = res;
            if (res.available && res.browseResult) {
              pendingBrowseCache.push({ siteKey: s.key, result: res.browseResult });
            }
            scheduleFlush();
          } catch {
            // Individual probe errors are surfaced via SiteProbeResult
          }
        }
      };

      const workerCount = Math.min(PROBE_CONCURRENCY, sitesToProbe.length);
      void Promise.allSettled(Array.from({ length: workerCount }, () => worker())).then(() => {
        flushPending();
        if (!options?.autoPromptOnBlocked) return;
        const blockedSites = sitesToProbe
          .filter((s) => {
            if (siteProbeRunRef.current[s.key] !== runIds[s.key]) return false;
            if (vpnSitesRef.current.includes(s.key)) return false;
            return isVpnEligibleProbe(runResults[s.key]);
          })
          .map((s) => ({ siteKey: s.key, siteName: s.name }));
        if (blockedSites.length > 0) {
          setVpnPrompt((prev) =>
            prev ?? {
              sites: blockedSites,
              source: 'checker',
            }
          );
        }
      });
    },
    [queryClient]
  );

  // Run parallel platform availability probes in the background once sidecar, sites, and settings are ready.
  useEffect(() => {
    if (!sidecarReady) {
      probedOnReadyRef.current.clear();
      return;
    }
    if (!settingsQuery.isSuccess || !sitesQuery.isSuccess) {
      return;
    }
    const enabledKeys = new Set(enabledSites.map((s) => s.key));
    for (const s of allSites) {
      if (!enabledKeys.has(s.key)) {
        probedOnReadyRef.current.delete(s.key);
        siteProbeRunRef.current[s.key] = (siteProbeRunRef.current[s.key] ?? 0) + 1;
      }
    }
    const unprobed = enabledSites.filter((s) => !probedOnReadyRef.current.has(s.key));
    if (unprobed.length === 0) return;
    for (const s of unprobed) {
      probedOnReadyRef.current.add(s.key);
    }
    probeSiteList(unprobed, { autoPromptOnBlocked: true });
  }, [sidecarReady, settingsQuery.isSuccess, sitesQuery.isSuccess, allSites, enabledSites, probeSiteList]);

  const verifySingleSiteOnce = useCallback(
    async (siteKey: string): Promise<boolean> => {
      if (siteKey === 'erome') {
        const res = await window.api.eromeBrowse({
          url: 'https://www.erome.com/explore',
          page: 1,
          forceRefresh: true,
        });
        const recheck = await window.api.probeSite(siteKey);
        setProbeResults((prev) => ({ ...prev, [siteKey]: recheck }));
        queryClient.setQueryData(['erome-browse', 'https://www.erome.com/explore', 1], res);
        return recheck.available;
      }
      if (siteKey === 'coomer') {
        await window.api.coomerPosts({ page: 1 });
        const recheck = await window.api.probeSite(siteKey);
        setProbeResults((prev) => ({ ...prev, [siteKey]: recheck }));
        void queryClient.invalidateQueries({ queryKey: ['coomer-recent-posts'] });
        void queryClient.invalidateQueries({ queryKey: ['coomer-creators'] });
        return recheck.available;
      }
      if (siteKey === 'indiansexstories3_albums') {
        const feedUrl = 'https://www.indiansexstories3.com/category/indian-sex-photos/';
        const res = await window.api.iss3AlbumsBrowse({
          url: feedUrl,
          page: 1,
          forceRefresh: true,
        });
        const recheck = await window.api.probeSite(siteKey);
        setProbeResults((prev) => ({ ...prev, [siteKey]: recheck }));
        queryClient.setQueryData(['iss3-albums-browse', feedUrl, 1], res);
        return recheck.available;
      }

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
      return recheck.available;
    },
    [queryClient]
  );

  const handleVerifyCfSite = useCallback(
    async (siteKey: string) => {
      setVerifyingSite(siteKey);
      try {
        await verifySingleSiteOnce(siteKey);
      } catch {
        // Ignore user-cancelled CF window
      } finally {
        setVerifyingSite(null);
      }
    },
    [verifySingleSiteOnce]
  );

  const handleVerifyCategoryCf = useCallback(
    async (category: VideoCategoryTab | 'albums', siteKeys: string[]) => {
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
            const ok = await verifySingleSiteOnce(siteKey);
            if (ok) {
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
    [allSites, verifySingleSiteOnce]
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
      setPlayerMinimized(false);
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
    (category: VideoCategoryTab | 'albums') => {
      if (category === 'albums') {
        setCfBannerDismissedTabs((prev) => ({ ...prev, albums: false }));
        void queryClient.invalidateQueries({ queryKey: ['erome-browse'] });
        void queryClient.invalidateQueries({ queryKey: ['coomer-recent-posts'] });
        void queryClient.invalidateQueries({ queryKey: ['iss3-albums-browse'] });
        probeSiteList(enabledAlbumSites, { autoPromptOnBlocked: true });
        return;
      }
      const tabSites = enabledVideoSites.filter(
        (s) => (s.category ?? 'classic') === category
      );
      setCfBannerDismissedTabs((prev) => ({ ...prev, [category]: false }));
      probeSiteList(tabSites, { clearBrowseCache: true, autoPromptOnBlocked: true });
    },
    [enabledAlbumSites, enabledVideoSites, probeSiteList, queryClient]
  );

  const vpnSites = useMemo(() => vpnState?.sites ?? [], [vpnState?.sites]);
  vpnSitesRef.current = vpnSites;

  const invalidateSiteQueriesAndReprobe = useCallback(
    (siteKeys: string[]) => {
      const keySet = new Set(siteKeys.map((k) => k.toLowerCase()).filter(Boolean));
      if (keySet.size === 0) return;
      for (const sKey of keySet) {
        queryClient.removeQueries({ queryKey: ['browse', sKey] });
        queryClient.removeQueries({ queryKey: ['search', sKey] });
        queryClient.removeQueries({ queryKey: ['categories', sKey] });
        if (sKey === 'erome') {
          void queryClient.invalidateQueries({ queryKey: ['erome-browse'] });
          void queryClient.invalidateQueries({ queryKey: ['erome-search'] });
        } else if (sKey === 'coomer') {
          void queryClient.invalidateQueries({ queryKey: ['coomer-creators'] });
          void queryClient.invalidateQueries({ queryKey: ['coomer-recent-posts'] });
          void queryClient.invalidateQueries({ queryKey: ['coomer-creator-posts'] });
        } else if (sKey === 'indiansexstories3_albums') {
          void queryClient.invalidateQueries({ queryKey: ['iss3-albums-browse'] });
          void queryClient.invalidateQueries({ queryKey: ['iss3-albums-search'] });
        }
      }
      if (sidecarReady) {
        const targets = enabledSites.filter((s) => keySet.has(s.key.toLowerCase()));
        if (targets.length > 0) {
          probeSiteList(targets, { clearBrowseCache: true, autoPromptOnBlocked: false });
        }
      }
    },
    [enabledSites, probeSiteList, queryClient, sidecarReady]
  );

  const handleVpnConnected = useCallback(
    (siteKeys: string[], nextState: VpnState) => {
      setVpnState(nextState);
      invalidateSiteQueriesAndReprobe(siteKeys);
    },
    [invalidateSiteQueriesAndReprobe]
  );

  const handleDisconnectVpnSite = useCallback(
    async (siteKey: string) => {
      const nextState = await window.api.disconnectVpnSite({ siteKey });
      setVpnState(nextState);
      invalidateSiteQueriesAndReprobe([siteKey]);
    },
    [invalidateSiteQueriesAndReprobe]
  );

  const handleDisconnectAllVpn = useCallback(async () => {
    const previousSites = vpnState?.sites ?? [];
    const nextState = await window.api.disconnectAllVpn();
    setVpnState(nextState);
    if (previousSites.length > 0) {
      invalidateSiteQueriesAndReprobe(previousSites);
    }
  }, [invalidateSiteQueriesAndReprobe, vpnState?.sites]);

  const handleSwitchVpnRegion = useCallback(
    async (region: string) => {
      const activeSites = vpnState?.sites ?? [];
      if (activeSites.length === 0) return;
      const nextState = await window.api.connectVpnSites({ siteKeys: activeSites, region });
      setVpnState(nextState);
      invalidateSiteQueriesAndReprobe(nextState.sites);
    },
    [invalidateSiteQueriesAndReprobe, vpnState?.sites]
  );

  const tabRef = useRef(tab);
  tabRef.current = tab;
  const settingsDirtyRef = useRef(settingsDirty);
  settingsDirtyRef.current = settingsDirty;
  const playerMinimizedRef = useRef(playerMinimized);
  playerMinimizedRef.current = playerMinimized;

  const handleSidebarNav = useCallback((id: NavTab) => {
    if (tabRef.current === 'settings' && id !== 'settings' && settingsDirtyRef.current) {
      setPendingNavTab(id);
      return;
    }
    if (!playerMinimizedRef.current) {
      setPreviewVideo(null);
    }
    if (tabRef.current === id) {
      if (id === 'jav' || id === 'hentai' || id === 'classic' || id === 'desi' || id === 'extreme') {
        setTabStates((prev) => ({
          ...prev,
          [id]: {
            ...createDefaultCategoryTabState(),
            resetNonce: prev[id].resetNonce + 1,
          },
        }));
      } else if (id === 'albums') {
        setAlbumTabState((prev) => ({
          ...createDefaultAlbumTabState(),
          resetNonce: prev.resetNonce + 1,
        }));
      } else if (id === 'home') {
        setHomeResetNonce((n) => n + 1);
      }
      return;
    }
    setTab(id);
  }, []);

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
    extreme: { title: 'Extreme', subtitle: 'Extreme & fetish platforms' },
    downloads: { title: 'Downloads', subtitle: 'Queue & transfers' },
    settings: { title: 'Settings', subtitle: 'Engine, sources & preferences' },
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

      <Sidebar
        activeTab={tab}
        isMac={isMac}
        disabledCategories={disabledCategoriesSet}
        onSelectTab={handleSidebarNav}
      />

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, isolation: 'isolate' }}>
        <TitleBar
          title={tabTitles[tab].title}
          subtitle={tabTitles[tab].subtitle}
          sidecar={sidecar}
          vpnState={vpnState}
          onDisconnectVpn={() => void handleDisconnectAllVpn()}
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
              bookmarkedUrls={bookmarkedUrls}
              downloadsByUrl={downloadsByUrl}
              sites={allSites}
              vpnSites={vpnSites}
              minimized={playerMinimized}
              onMinimizedChange={setPlayerMinimized}
              onPromptVpn={setVpnPrompt}
              onToggleBookmark={(item) => void handleToggleBookmark(item)}
              onDownload={(item) => void handleDownloadVideo(item)}
              onCancelDownload={(d) => void handleCancelDownload(d)}
              onSelectVideo={(item) => void handleOpenVideo(item)}
              onClose={() => {
                setPreviewVideo(null);
                setPlayerMinimized(false);
              }}
            />
          )}

          {tab === 'home' && (!previewVideo || playerMinimized) && (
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

          {(tab === 'jav' || tab === 'hentai' || tab === 'classic' || tab === 'desi' || tab === 'extreme') && (
            <div
              style={{
                display: previewVideo && !playerMinimized ? 'none' : 'flex',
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
                isActive={!previewVideo || playerMinimized}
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
                vpnSites={vpnSites}
                onPromptVpn={setVpnPrompt}
              />
            </div>
          )}

          {!disabledCategoriesSet.has('albums') && (
            <div
              style={{
                display: tab === 'albums' && (!previewVideo || playerMinimized) ? 'flex' : 'none',
                flex: 1,
                flexDirection: 'column',
                minHeight: 0,
              }}
            >
              <AlbumsBrowseView
                sites={enabledAlbumSites}
                totalCategorySites={
                  allSites.filter((s) => (s.kind ?? 'video') === 'album').length
                }
                sidecar={sidecar}
                probeResults={probeResults}
                verifyingSite={verifyingSite}
                cfBatchProgress={cfBatchState?.category === 'albums' ? cfBatchState.progress : null}
                cfBannerDismissed={Boolean(cfBannerDismissedTabs.albums)}
                onVerifyCf={(sKey) => void handleVerifyCfSite(sKey)}
                onVerifyAllCf={(sKeys) => void handleVerifyCategoryCf('albums', sKeys)}
                sidecarReady={sidecarReady}
                isActive={tab === 'albums' && (!previewVideo || playerMinimized)}
                state={albumTabState}
                onStateChange={setAlbumTabState}
                downloadsByUrl={downloadsByUrl}
                onEnqueueItems={handleEnqueueItems}
                onCancelDownload={handleCancelDownload}
                onCheckAvailability={() => handleCheckTabAvailability('albums')}
                onOpenSettings={() => handleSidebarNav('settings')}
                vpnSites={vpnSites}
                onPromptVpn={setVpnPrompt}
              />
            </div>
          )}

          {tab === 'downloads' && (!previewVideo || playerMinimized) && (
            <DownloadsPage
              downloads={downloads}
              sites={allSites}
              onRefreshList={async () => {
                const list = await window.api.listDownloads();
                setDownloads(list);
              }}
            />
          )}

          {tab === 'settings' && (!previewVideo || playerMinimized) && (
            <SettingsPage
              onDirtyChange={setSettingsDirty}
              pendingNavTab={pendingNavTab}
              onCancelPendingNav={() => setPendingNavTab(null)}
              onConfirmLeave={(targetTab) => {
                setPendingNavTab(null);
                setSettingsDirty(false);
                if (!playerMinimized) {
                  setPreviewVideo(null);
                }
                setTab(targetTab);
              }}
              vpnState={vpnState}
              onDisconnectVpnSite={handleDisconnectVpnSite}
              onDisconnectAllVpn={handleDisconnectAllVpn}
              onSwitchVpnRegion={handleSwitchVpnRegion}
            />
          )}
        </main>
      </div>

      <VpnPromptModal
        request={!showSplash && !showStarPrompt ? vpnPrompt : null}
        vpnState={vpnState}
        onClose={() => setVpnPrompt(null)}
        onConnected={handleVpnConnected}
      />

      {showSplash && <SplashScreen onFinish={() => setShowSplash(false)} />}
      {!showSplash && showStarPrompt && (
        <StarRepoModal onClose={() => setShowStarPrompt(false)} />
      )}
      {!showSplash && !showStarPrompt && availableUpdate && (
        <UpdateBanner
          update={availableUpdate}
          onDismiss={() => {
            if (availableUpdate.latestVersion) {
              localStorage.setItem('harbour-dismissed-update', availableUpdate.latestVersion);
            }
            setAvailableUpdate(null);
          }}
        />
      )}
    </div>
  );
}
