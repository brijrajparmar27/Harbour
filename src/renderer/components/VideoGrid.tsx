import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { DownloadSummary, VideoCard as VideoCardData } from '../../shared/ipc';
import { VideoCard } from './VideoCard';
import { WindowsBootSpinner } from './WindowsBootSpinner';

interface VideoGridProps {
  items: VideoCardData[];
  bookmarkedUrls: Set<string>;
  showPlatform?: boolean;
  loading?: boolean;
  downloadsByUrl?: Map<string, DownloadSummary>;
  onToggleBookmark: (item: VideoCardData) => void;
  onOpen: (item: VideoCardData) => void;
  onDownload?: (item: VideoCardData) => void;
  onCancelDownload?: (download: DownloadSummary) => void;
  emptyMessage?: string;
  footer?: React.ReactNode;
  scrollResetKey?: string | number;
}

const GAP = 16;
const MIN_CARD_WIDTH = 248;
const ROW_ESTIMATE = 280;

export function VideoGrid({
  items,
  bookmarkedUrls,
  showPlatform = false,
  loading = false,
  downloadsByUrl,
  onToggleBookmark,
  onOpen,
  onDownload,
  onCancelDownload,
  emptyMessage = 'No videos found.',
  footer,
  scrollResetKey,
}: VideoGridProps): React.ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(960);

  useEffect(() => {
    if (scrollResetKey === undefined) return;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [scrollResetKey]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateWidth = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const columns = useMemo(() => {
    return Math.max(2, Math.floor((containerWidth + GAP) / (MIN_CARD_WIDTH + GAP)));
  }, [containerWidth]);

  const rowCount = Math.ceil(items.length / columns);

  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_ESTIMATE,
    overscan: 2,
  });

  if (loading && items.length === 0) {
    return (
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
        <span>{emptyMessage}</span>
      </div>
    );
  }

  if (items.length === 0) {
    return (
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
        <span>{emptyMessage}</span>
        {footer}
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      data-virtual-grid="true"
      style={{
        flex: 1,
        overflowY: 'auto',
        paddingRight: 6,
      }}
    >
      <div
        style={{
          height: rowVirtualizer.getTotalSize(),
          width: '100%',
          position: 'relative',
        }}
      >
        {rowVirtualizer.getVirtualItems().map((virtualRow) => {
          const startIdx = virtualRow.index * columns;
          const rowItems = items.slice(startIdx, startIdx + columns);
          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              ref={rowVirtualizer.measureElement}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualRow.start}px)`,
                display: 'grid',
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                gap: GAP,
                paddingBottom: GAP,
              }}
            >
              {rowItems.map((item) => (
                <VideoCard
                  key={item.url}
                  item={item}
                  bookmarked={bookmarkedUrls.has(item.url)}
                  showPlatform={showPlatform}
                  download={downloadsByUrl?.get(item.url)}
                  onToggleBookmark={onToggleBookmark}
                  onOpen={onOpen}
                  onDownload={onDownload}
                  onCancelDownload={onCancelDownload}
                />
              ))}
            </div>
          );
        })}
      </div>
      {footer}
    </div>
  );
}
