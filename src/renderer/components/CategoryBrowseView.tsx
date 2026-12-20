import React, { useCallback, useEffect, useMemo } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Globe,
  RefreshCw,
  Search,
  Settings,
  X,
} from 'lucide-react';
import type {
  BrowseResult,
  DownloadSummary,
  SearchResult,
  SidecarStatus,
  SiteInfo,
  SiteProbeResult,
  VideoCard,
} from '../../shared/ipc';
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
import { VideoGrid } from './VideoGrid';

export type VideoCategoryTab = 'jav' | 'hentai' | 'classic' | 'desi' | 'extreme';

export interface CategoryTabState {
  site: string;
  categoryUrl: string;
  page: number;
  searchInput: string;
  debouncedSearch: string;
  resetNonce: number;
}

export function createDefaultCategoryTabState(): CategoryTabState {
  return {
    site: 'all',
    categoryUrl: '',
    page: 1,
    searchInput: '',
    debouncedSearch: '',
    resetNonce: 0,
  };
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

interface CategoryBrowseViewProps {
  category: VideoCategoryTab;
  categoryLabel: string;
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
  state: CategoryTabState;
  onStateChange: (
    category: VideoCategoryTab,
    updater: (prev: CategoryTabState) => CategoryTabState
  ) => void;
  bookmarkedUrls: Set<string>;
  downloadsByUrl: Map<string, DownloadSummary>;
  onToggleBookmark: (item: VideoCard) => void;
  onOpenVideo: (item: VideoCard) => void;
  onDownloadVideo: (item: VideoCard) => void;
  onCancelDownload: (download: DownloadSummary) => void;
  onCheckAvailability: () => void;
  onOpenSettings: () => void;
  vpnSites?: string[];
  onPromptVpn?: (req: VpnPromptRequest) => void;
}

export function CategoryBrowseView({
  category,
  categoryLabel,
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
  bookmarkedUrls,
  downloadsByUrl,
  onToggleBookmark,
  onOpenVideo,
  onDownloadVideo,
  onCancelDownload,
  onCheckAvailability,
  onOpenSettings,
  vpnSites = [],
  onPromptVpn,
}: CategoryBrowseViewProps): React.ReactElement {
  const queryClient = useQueryClient();
  const { site, categoryUrl, page, searchInput, debouncedSearch, resetNonce } = state;
  const isSearching = debouncedSearch.length > 0;

  const updateState = useCallback(
    (updater: (prev: CategoryTabState) => CategoryTabState) => {
      onStateChange(category, updater);
    },
    [category, onStateChange]
  );

  // Debounce search input without resetting page on tab re-mounts.
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === debouncedSearch) return;
    if (!trimmed) {
      updateState((prev) => ({ ...prev, debouncedSearch: '', page: 1 }));
      return;
    }
    const timer = window.setTimeout(() => {
      updateState((prev) => ({ ...prev, debouncedSearch: trimmed, page: 1 }));
    }, 350);
    return () => window.clearTimeout(timer);
  }, [searchInput, debouncedSearch, updateState]);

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
    !isSearching &&
    availableSites.length === 0 &&
    (pendingProbeSites.length > 0 || sidecarFailed || hasVpnEligibleSite);

  const showPendingBanner =
    !showCenterAvailabilityCard && sites.length > 0 && pendingProbeSites.length > 0;

  const showCloudflareBanner =
    !showCenterAvailabilityCard &&
    pendingProbeSites.length === 0 &&
    site === 'all' &&
    cfRequiredSites.length > 0 &&
    (!cfBannerDismissed || cfBatchProgress !== null);

  // Fall back automatically if the selected site is disabled in Settings or fails probe.
  useEffect(() => {
    if (site === 'all') return;
    const stillEnabled = sites.some((s) => s.key === site);
    if (!stillEnabled) {
      const fallback = availableSites[0]?.key ?? sites[0]?.key ?? 'all';
      updateState((prev) => ({
        ...prev,
        site: fallback,
        categoryUrl: '',
        page: 1,
      }));
      return;
    }
    const probe = probeResults[site];
    if (verifyingSite !== site && probe && probe.status !== 'checking' && !probe.available) {
      updateState((prev) => ({
        ...prev,
        site: 'all',
        categoryUrl: '',
        page: 1,
      }));
    }
  }, [site, sites, availableSites, probeResults, verifyingSite, updateState]);

  const categoriesQuery = useQuery({
    queryKey: ['categories', site],
    queryFn: () => window.api.getCategories(site),
    enabled:
      isActive &&
      sidecarReady &&
      site !== 'all' &&
      verifyingSite !== site &&
      availableSites.some((s) => s.key === site),
  });

  const browseTargetSites = useMemo(() => {
    if (!isActive || isSearching) return [];
    if (site === 'all') return availableSites.map((s) => s.key);
    return availableSites.some((s) => s.key === site) ? [site] : [];
  }, [isActive, isSearching, site, availableSites]);

  const effectiveCategoryUrl = site === 'all' ? '' : categoryUrl;

  useEffect(() => {
    if (!isActive || isSearching || browseTargetSites.length === 0) return;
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
  }, [isActive, isSearching, browseTargetSites, effectiveCategoryUrl, page, queryClient]);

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
        isActive &&
        !isSearching &&
        verifyingSite !== siteKey &&
        (sidecarReady || Boolean(siteKey)),
    })),
  });

  const searchTargetSites = useMemo(() => {
    if (!isActive || !isSearching) return [];
    if (site === 'all') return availableSites.map((s) => s.key);
    return availableSites.some((s) => s.key === site) ? [site] : [];
  }, [isActive, isSearching, site, availableSites]);

  const searchQueries = useQueries({
    queries: searchTargetSites.map((siteKey) => ({
      queryKey: ['search', siteKey, debouncedSearch, page] as const,
      queryFn: (): Promise<SearchResult> =>
        window.api.searchVideos({ site: siteKey, query: debouncedSearch, page }),
      enabled: isActive && isSearching && sidecarReady && verifyingSite !== siteKey,
    })),
  });

  const categories = categoriesQuery.data ?? [];
  const activeQueries = isSearching ? searchQueries : browseQueries;
  const activeTargetSites = isSearching ? searchTargetSites : browseTargetSites;

  const activeQueriesSig = `${isSearching ? 's' : 'b'}|${activeQueries
    .map(
      (q, idx) =>
        `${activeTargetSites[idx] ?? ''}:${q.dataUpdatedAt}:${q.data ? q.data.items.length : -1}:${q.data?.items[0]?.url ?? ''}`
    )
    .join('|')}`;

  const activeBrowseItems = useMemo(() => {
    const lists = activeQueries
      .map((q) => q.data?.items)
      .filter((items): items is VideoCard[] => Array.isArray(items) && items.length > 0);
    return lists.length === 1 ? lists[0] : interleaveLists(lists);
    // activeQueries is a fresh array from useQueries each render; activeQueriesSig tracks actual data changes.
  }, [activeQueriesSig]);

  const isVerifyingCurrentSite = Boolean(verifyingSite && site === verifyingSite);
  const hasMore = activeQueries.some((q) => q.data?.has_more);
  const isInitialLoading =
    isVerifyingCurrentSite ||
    (activeTargetSites.length > 0 &&
      activeBrowseItems.length === 0 &&
      activeQueries.some((q) => q.isLoading));
  const pendingCount = activeQueries.filter((q) => q.isFetching).length;
  const allQueriesErrored =
    !isVerifyingCurrentSite &&
    activeTargetSites.length > 0 &&
    activeBrowseItems.length === 0 &&
    activeQueries.every((q) => q.isError);
  const firstErroredQuery = activeQueries.find((q) => q.isError);
  const firstQueryError = firstErroredQuery?.error;
  const blockedErrorSiteKey = site !== 'all' ? site : (activeTargetSites[0] ?? '');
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
    for (const q of activeQueries) {
      if (q.isError) {
        void q.refetch();
      }
    }
  }, [activeQueries]);

  useAutoVpnPrompt({
    enabled: isActive && allQueriesErrored,
    error: firstQueryError,
    errorSignature: `${category}|${site}|${effectiveCategoryUrl}|${debouncedSearch}|${page}|${firstErroredQuery?.errorUpdatedAt ?? 0}`,
    siteKey: blockedErrorSiteKey,
    siteName: blockedErrorSiteName,
    vpnSites,
    onPromptVpn,
    onRetry: retryErroredQueries,
  });

  const prefetchNextPage = useCallback(() => {
    if (!sidecarReady || !hasMore || !isActive) return;
    const nextPage = page + 1;
    if (isSearching) {
      for (let i = 0; i < searchTargetSites.length; i += 1) {
        if (!searchQueries[i]?.data?.has_more) continue;
        const sKey = searchTargetSites[i];
        void queryClient.prefetchQuery({
          queryKey: ['search', sKey, debouncedSearch, nextPage],
          queryFn: () =>
            window.api.searchVideos({ site: sKey, query: debouncedSearch, page: nextPage }),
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
    isActive,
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
            All {categoryLabel} sources are disabled
          </h2>
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55, color: 'var(--text-secondary)' }}>
            {totalCategorySites > 0
              ? `Enable one or more ${categoryLabel} platforms in Settings to browse videos here.`
              : `No ${categoryLabel} platforms are currently registered.`}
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

  return (
    <div
      style={{
        display: 'flex',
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
                  updateState((prev) => ({
                    ...prev,
                    site: nextSite,
                    categoryUrl: '',
                    page: 1,
                  }));
                },
              });
              return;
            }
            updateState((prev) => ({
              ...prev,
              site: nextSite,
              categoryUrl: '',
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
              label: `All ${categoryLabel}`,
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
              updateState((prev) => ({ ...prev, searchInput: e.target.value }))
            }
            placeholder={
              site === 'all'
                ? `Search across ${categoryLabel} platforms…`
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
              onClick={() => updateState((prev) => ({ ...prev, searchInput: '' }))}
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
          onClick={onCheckAvailability}
          className="btn-base btn-outline"
          style={{ width: 40, height: 40, padding: 0, borderRadius: 9999 }}
        >
          <Activity size={15} />
        </button>

        <button
          type="button"
          title="Refresh"
          disabled={pendingCount > 0}
          onClick={() => {
            if (activeTargetSites.length === 0) {
              if (pendingProbeSites.length === 0) {
                onCheckAvailability();
              }
              return;
            }
            if (isSearching) {
              for (const sKey of searchTargetSites) {
                void queryClient.invalidateQueries({
                  queryKey: ['search', sKey, debouncedSearch, page],
                });
              }
            } else {
              for (const sKey of browseTargetSites) {
                void queryClient
                  .fetchQuery({
                    queryKey: ['browse', sKey, effectiveCategoryUrl, page],
                    queryFn: () =>
                      window.api.fetchBrowse({
                        site: sKey,
                        url: effectiveCategoryUrl,
                        page,
                        forceRefresh: true,
                      }),
                    staleTime: 0,
                  })
                  .catch(() => {});
              }
            }
          }}
          className="btn-base btn-outline"
          style={{ width: 40, height: 40, padding: 0, borderRadius: 9999 }}
        >
          <RefreshCw size={15} className={pendingCount > 0 ? 'spin' : undefined} />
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
                onClick={() =>
                  updateState((prev) => ({ ...prev, categoryUrl: cat.url, page: 1 }))
                }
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

      {showPendingBanner && (
        <TabPendingSitesBanner pendingSites={pendingProbeSites} totalSites={sites.length} />
      )}

      {showCloudflareBanner && (
        <TabCloudflareBanner
          cfSites={cfRequiredSites}
          batchProgress={cfBatchProgress}
          verifyingAny={Boolean(verifyingSite)}
          onVerifyAll={() => onVerifyAllCf(cfRequiredSites.map((s) => s.key))}
        />
      )}

      {showCenterAvailabilityCard ? (
        <TabAvailabilityCenterCard
          categoryLabel={categoryLabel}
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
            {isSearching ? 'Search failed' : `Failed to load ${site}`}:{' '}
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
      ) : (
        <VideoGrid
          items={activeBrowseItems}
          bookmarkedUrls={bookmarkedUrls}
          showPlatform={site === 'all'}
          loading={isInitialLoading}
          downloadsByUrl={downloadsByUrl}
          onToggleBookmark={onToggleBookmark}
          onOpen={onOpenVideo}
          onDownload={onDownloadVideo}
          onCancelDownload={onCancelDownload}
          onNearEnd={prefetchNextPage}
          scrollResetKey={`${category}|${site}|${effectiveCategoryUrl}|${debouncedSearch}|${page}|${resetNonce}`}
          emptyMessage={
            isVerifyingCurrentSite
              ? 'Waiting for Cloudflare verification…'
              : isInitialLoading
                ? isSearching
                  ? 'Searching…'
                  : 'Loading videos…'
                : availableSites.length === 0
                  ? `No ${categoryLabel} platforms are currently available. Click the check button to retry.`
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
                  onClick={() =>
                    updateState((prev) => ({ ...prev, page: Math.max(1, prev.page - 1) }))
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
                  onMouseEnter={prefetchNextPage}
                  onFocus={prefetchNextPage}
                  onClick={() => updateState((prev) => ({ ...prev, page: prev.page + 1 }))}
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
  );
}
