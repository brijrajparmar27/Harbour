import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  onNearEnd?: () => void;
  emptyMessage?: string;
  footer?: React.ReactNode;
  scrollResetKey?: string | number;
}

const GAP = 16;
const MIN_CARD_WIDTH = 248;
const SCROLLBAR_GUTTER_PADDING = 6;
// 2px border + 20px outer padding + 14px body padding + 38px 2-line title + 10px gap + 30px action row
const CARD_CHROME_HEIGHT = 114;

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
  onNearEnd,
  emptyMessage = 'No videos found.',
  footer,
  scrollResetKey,
}: VideoGridProps): React.ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const nearEndFiredRef = useRef(false);
  const [containerWidth, setContainerWidth] = useState(960);

  useEffect(() => {
    nearEndFiredRef.current = false;
  }, [scrollResetKey, items.length]);

  useEffect(() => {
    if (scrollResetKey === undefined) return;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [scrollResetKey]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let rafId: number | null = null;
    const updateWidth = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    updateWidth();
    const observer = new ResizeObserver(() => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updateWidth();
      });
    });
    observer.observe(el);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, []);

  const gridWidth = Math.max(0, containerWidth - SCROLLBAR_GUTTER_PADDING);

  const columns = useMemo(() => {
    return Math.max(2, Math.floor((gridWidth + GAP) / (MIN_CARD_WIDTH + GAP)));
  }, [gridWidth]);

  const rowHeight = useMemo(() => {
    const cardWidth = Math.max(0, (gridWidth - GAP * (columns - 1)) / columns);
    const thumbWidth = Math.max(0, cardWidth - 22);
    const thumbHeight = thumbWidth * (9 / 16);
    return Math.ceil(thumbHeight + CARD_CHROME_HEIGHT + GAP);
  }, [gridWidth, columns]);

  const rowCount = Math.ceil(items.length / columns);

  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 4,
  });

  useEffect(() => {
    rowVirtualizer.measure();
  }, [rowHeight, rowVirtualizer]);

  const handleScroll = useCallback(() => {
    if (!onNearEnd || nearEndFiredRef.current) return;
    const el = scrollRef.current;
    if (!el || el.scrollHeight <= el.clientHeight) return;
    const remaining = el.scrollHeight - (el.scrollTop + el.clientHeight);
    if (remaining <= rowHeight * 2.5) {
      nearEndFiredRef.current = true;
      onNearEnd();
    }
  }, [onNearEnd, rowHeight]);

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
      onScroll={handleScroll}
      data-virtual-grid="true"
      style={{
        flex: 1,
        overflowY: 'auto',
        paddingRight: SCROLLBAR_GUTTER_PADDING,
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
