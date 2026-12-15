import React, { useCallback, useMemo } from 'react';
import { Pause, Play, Trash2 } from 'lucide-react';
import type { DownloadSummary } from '../../shared/ipc';
import { AlbumDownloadRow } from '../components/AlbumDownloadRow';
import { DownloadRow } from '../components/DownloadRow';

interface DownloadsPageProps {
  downloads: DownloadSummary[];
  onRefreshList: () => Promise<void>;
}

type DownloadDisplayEntry =
  | { kind: 'single'; key: string; job: DownloadSummary }
  | { kind: 'album'; key: string; albumTitle: string; destDir: string; jobs: DownloadSummary[] };

function extractEromeAlbumFolder(destDir: string): string | null {
  const match = (destDir || '').match(/[/\\]albums[/\\]([^/\\]+)$/);
  return match ? match[1] : null;
}

function buildDisplayEntries(downloads: DownloadSummary[]): DownloadDisplayEntry[] {
  const albumGroups = new Map<string, { albumTitle: string; destDir: string; jobs: DownloadSummary[] }>();
  for (const job of downloads) {
    if (job.site_name.toLowerCase() !== 'erome') continue;
    const folder = extractEromeAlbumFolder(job.dest_dir);
    if (!folder) continue;
    let grp = albumGroups.get(job.dest_dir);
    if (!grp) {
      grp = { albumTitle: folder, destDir: job.dest_dir, jobs: [] };
      albumGroups.set(job.dest_dir, grp);
    }
    grp.jobs.push(job);
  }

  const emittedAlbumKeys = new Set<string>();
  const entries: DownloadDisplayEntry[] = [];

  for (const job of downloads) {
    if (job.site_name.toLowerCase() === 'erome') {
      const grp = albumGroups.get(job.dest_dir);
      if (grp && grp.jobs.length > 1) {
        if (!emittedAlbumKeys.has(job.dest_dir)) {
          emittedAlbumKeys.add(job.dest_dir);
          entries.push({
            kind: 'album',
            key: `album:${job.dest_dir}`,
            albumTitle: grp.albumTitle,
            destDir: grp.destDir,
            jobs: grp.jobs,
          });
        }
        continue;
      }
    }
    entries.push({ kind: 'single', key: job.id, job });
  }

  return entries;
}

export function DownloadsPage({ downloads, onRefreshList }: DownloadsPageProps): React.ReactElement {
  const handlePause = useCallback((jobId: string) => {
    void window.api.pauseDownload(jobId);
  }, []);

  const handleResume = useCallback((jobId: string) => {
    void window.api.resumeDownload(jobId);
  }, []);

  const handleCancel = useCallback((jobId: string) => {
    void window.api.cancelDownload({ jobId, deletePart: true });
  }, []);

  const handleOpenFolder = useCallback((outputPath: string) => {
    void window.api.openDownloadFolder(outputPath);
  }, []);

  const entries = useMemo(() => buildDisplayEntries(downloads), [downloads]);

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0 }}>
      <div
        className="card-theme smooth-corners"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '10px 16px',
          borderRadius: 20,
        }}
      >
        <div className="font-metric" style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--text-secondary)' }}>
          {entries.length === downloads.length
            ? `${downloads.length} job(s) in queue`
            : `${entries.length} item(s) in queue (${downloads.length} total files)`}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            onClick={() => void window.api.pauseAllDownloads()}
            className="btn-base btn-outline"
            style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
          >
            <Pause size={13} />
            <span>Pause All</span>
          </button>
          <button
            type="button"
            onClick={() => void window.api.resumeAllDownloads()}
            className="btn-base btn-outline"
            style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
          >
            <Play size={13} />
            <span>Resume All</span>
          </button>
          <button
            type="button"
            onClick={() => void window.api.clearCompletedDownloads().then(onRefreshList)}
            className="btn-base btn-ghost"
            style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
          >
            <Trash2 size={13} />
            <span>Clear Completed</span>
          </button>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10, paddingRight: 4 }}>
        {entries.length === 0 ? (
          <div
            className="card-theme smooth-corners"
            style={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--text-secondary)',
              fontSize: 14,
              borderRadius: 28,
            }}
          >
            No downloads yet. Click Download on any video or album card.
          </div>
        ) : (
          entries.map((entry) =>
            entry.kind === 'album' ? (
              <AlbumDownloadRow
                key={entry.key}
                albumTitle={entry.albumTitle}
                destDir={entry.destDir}
                jobs={entry.jobs}
                onPause={handlePause}
                onResume={handleResume}
                onCancel={handleCancel}
                onOpenFolder={handleOpenFolder}
              />
            ) : (
              <DownloadRow
                key={entry.key}
                job={entry.job}
                onPause={handlePause}
                onResume={handleResume}
                onCancel={handleCancel}
                onOpenFolder={handleOpenFolder}
              />
            )
          )
        )}
      </div>
    </div>
  );
}
