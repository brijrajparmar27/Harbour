import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { DownloadSummary, VideoCard as VideoCardData } from '../../shared/ipc';
import { VideoCard } from './VideoCard';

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
}

const BOOT_DOT_DELAYS = [0, 0.24, 0.48, 0.72, 0.96];

function WindowsBootSpinner(): React.ReactElement {
  return (
    <div
      role="status"
      aria-label="Loading"
      style={{
        position: 'relative',
        width: 38,
        height: 38,
      }}
    >
      {BOOT_DOT_DELAYS.map((delay, idx) => (
        <div
          key={idx}
          style={{
            position: 'absolute',
            inset: 0,
            opacity: 0,
            transform: 'rotate(225deg)',
            animation: 'win-boot-orbit 4.4s infinite',
            animationDelay: `${delay}s`,
          }}
        >
          <span
            style={{
              position: 'absolute',
              top: 0,
              left: '50%',
              width: 5,
              height: 5,
              marginLeft: -2.5,
              borderRadius: '50%',
              background: '#60a5fa',
            }}
          />
        </div>
      ))}
    </div>
  );
}

const GAP = 14;
const MIN_CARD_WIDTH = 240;
const ROW_ESTIMATE = 260;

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
}: VideoGridProps): React.ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(960);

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
          color: '#9ca3af',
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
          alignItems: 'center',
          justifyContent: 'center',
          color: '#6b7280',
          fontSize: 14,
        }}
      >
        {emptyMessage}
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
    </div>
  );
}
