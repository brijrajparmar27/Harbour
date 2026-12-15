import React, { useCallback } from 'react';
import { Pause, Play, Trash2 } from 'lucide-react';
import type { DownloadSummary } from '../../shared/ipc';
import { DownloadRow } from '../components/DownloadRow';

interface DownloadsPageProps {
  downloads: DownloadSummary[];
  onRefreshList: () => Promise<void>;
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

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ fontSize: 13, color: '#9ca3af' }}>
          {downloads.length} job(s) in queue
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            onClick={() => void window.api.pauseAllDownloads()}
            style={toolbarBtnStyle}
          >
            <Pause size={13} />
            <span>Pause All</span>
          </button>
          <button
            type="button"
            onClick={() => void window.api.resumeAllDownloads()}
            style={toolbarBtnStyle}
          >
            <Play size={13} />
            <span>Resume All</span>
          </button>
          <button
            type="button"
            onClick={() => void window.api.clearCompletedDownloads().then(onRefreshList)}
            style={toolbarBtnStyle}
          >
            <Trash2 size={13} />
            <span>Clear Completed</span>
          </button>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, paddingRight: 4 }}>
        {downloads.length === 0 ? (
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
            No downloads yet. Click Download on any video card.
          </div>
        ) : (
          downloads.map((job) => (
            <DownloadRow
              key={job.id}
              job={job}
              onPause={handlePause}
              onResume={handleResume}
              onCancel={handleCancel}
              onOpenFolder={handleOpenFolder}
            />
          ))
        )}
      </div>
    </div>
  );
}

const toolbarBtnStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 5,
  padding: '6px 10px',
  borderRadius: 7,
  border: '1px solid #262c3d',
  background: '#161922',
  color: '#cbd5e1',
  fontSize: 12,
  cursor: 'pointer',
};
