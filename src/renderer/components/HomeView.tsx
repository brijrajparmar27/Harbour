import React, { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Search, Trash2, X } from 'lucide-react';
import type { DownloadSummary, VideoCard } from '../../shared/ipc';
import { VideoGrid } from './VideoGrid';

type HomeFilter = 'all' | 'bookmarked' | 'watched';

interface MergedHomeItem {
  card: VideoCard;
  activityAt: number;
  isBookmarked: boolean;
  isWatched: boolean;
}

interface HomeViewProps {
  bookmarkedUrls: Set<string>;
  downloadsByUrl: Map<string, DownloadSummary>;
  onToggleBookmark: (item: VideoCard) => void;
  onOpenVideo: (item: VideoCard) => void;
  onDownloadVideo: (item: VideoCard) => void;
  onCancelDownload: (download: DownloadSummary) => void;
  scrollResetNonce: number;
}

export function HomeView({
  bookmarkedUrls,
  downloadsByUrl,
  onToggleBookmark,
  onOpenVideo,
  onDownloadVideo,
  onCancelDownload,
  scrollResetNonce,
}: HomeViewProps): React.ReactElement {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<HomeFilter>('all');

  const trimmedQuery = query.trim();

  const bookmarksQuery = useQuery({
    queryKey: ['bookmarks', trimmedQuery],
    queryFn: () =>
      trimmedQuery
        ? window.api.searchBookmarks({ query: trimmedQuery, limit: 300 })
        : window.api.listBookmarks({ limit: 500 }),
  });

  const historyQuery = useQuery({
    queryKey: ['history'],
    queryFn: () => window.api.listHistory({ limit: 200 }),
  });

  const mergedItems = useMemo(() => {
    const map = new Map<string, MergedHomeItem>();
    const historyList = historyQuery.data ?? [];
    const historyByUrl = new Map(historyList.map((h) => [h.url, h]));

    for (const b of bookmarksQuery.data ?? []) {
      const hist = historyByUrl.get(b.url);
      const viewedAt = hist?.viewed_at ?? 0;
      const createdAt = b.created_at ?? 0;
      map.set(b.url, {
        card: {
          url: b.url,
          site_name: b.site_name,
          code: b.code,
          title: b.title,
          thumbnail: b.thumbnail,
          duration: b.duration,
          tags: b.tags,
        },
        activityAt: Math.max(viewedAt, createdAt),
        isBookmarked: true,
        isWatched: Boolean(hist),
      });
    }

    const qLower = trimmedQuery.toLowerCase();
    for (const h of historyList) {
      if (map.has(h.url)) continue;
      if (
        qLower &&
        !h.title.toLowerCase().includes(qLower) &&
        !h.site_name.toLowerCase().includes(qLower)
      ) {
        continue;
      }
      map.set(h.url, {
        card: {
          url: h.url,
          site_name: h.site_name,
          title: h.title,
          thumbnail: h.thumbnail,
          duration: h.duration,
        },
        activityAt: h.viewed_at ?? 0,
        isBookmarked: bookmarkedUrls.has(h.url),
        isWatched: true,
      });
    }

    const items = Array.from(map.values()).filter((entry) => {
      if (filter === 'bookmarked') return entry.isBookmarked;
      if (filter === 'watched') return entry.isWatched;
      return true;
    });

    items.sort((a, b) => b.activityAt - a.activityAt);
    return items.map((entry) => entry.card);
  }, [bookmarksQuery.data, historyQuery.data, trimmedQuery, filter, bookmarkedUrls]);

  const hasHistory = (historyQuery.data?.length ?? 0) > 0;
  const isLoading = bookmarksQuery.isLoading || historyQuery.isLoading;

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
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search saved bookmarks & watch history (title, code, actress, tag)…"
            className="input-theme"
            style={{ height: 40, padding: '0 36px 0 38px' }}
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery('')}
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

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'bookmarked', label: 'Bookmarked' },
              { id: 'watched', label: 'Watched' },
            ] as const
          ).map((pill) => {
            const active = filter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                onClick={() => setFilter(pill.id)}
                className={`tab-switcher-item ${active ? 'tab-switcher-active' : 'tab-switcher-inactive'}`}
                style={{
                  padding: '6px 14px',
                  fontSize: 12.5,
                  border: active ? 'none' : '1px solid var(--border-hairline)',
                }}
              >
                {pill.label}
              </button>
            );
          })}
        </div>

        <span className="pill-base pill-light font-metric" style={{ padding: '6px 12px' }}>
          {mergedItems.length} {mergedItems.length === 1 ? 'item' : 'items'}
        </span>

        {hasHistory && (
          <button
            type="button"
            onClick={async () => {
              await window.api.clearHistory();
              await queryClient.invalidateQueries({ queryKey: ['history'] });
            }}
            className="btn-base btn-outline"
            style={{ height: 36, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
          >
            <Trash2 size={13} />
            <span>Clear History</span>
          </button>
        )}
      </div>

      <VideoGrid
        items={mergedItems}
        bookmarkedUrls={bookmarkedUrls}
        showPlatform
        loading={isLoading}
        downloadsByUrl={downloadsByUrl}
        onToggleBookmark={onToggleBookmark}
        onOpen={onOpenVideo}
        onDownload={onDownloadVideo}
        onCancelDownload={onCancelDownload}
        scrollResetKey={`${filter}|${trimmedQuery}|${scrollResetNonce}`}
        emptyMessage={
          trimmedQuery
            ? 'No matching bookmarks or watch history.'
            : filter === 'bookmarked'
              ? 'No bookmarks saved yet.'
              : filter === 'watched'
                ? 'No watch history yet.'
                : 'No bookmarks or watch history yet.'
        }
      />
    </div>
  );
}
