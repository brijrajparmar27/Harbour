import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FolderOpen, Pause, Play, RotateCcw, X } from 'lucide-react';
import type { DownloadState, DownloadSummary } from '../../shared/ipc';
import { useTelemetryStore } from '../stores/telemetry-store';
import { DownloadRow } from './DownloadRow';

interface AlbumDownloadRowProps {
  albumTitle: string;
  destDir: string;
  jobs: DownloadSummary[];
  onPause: (jobId: string) => void;
  onResume: (jobId: string) => void;
  onCancel: (jobId: string) => void;
  onOpenFolder: (outputPath: string) => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

const STATE_COLORS: Record<string, string> = {
  queued: '#64748b',
  resolving: '#f59e0b',
  downloading: '#3b82f6',
  remuxing: '#8b5cf6',
  paused: '#eab308',
  completed: '#10b981',
  failed: '#ef4444',
  cancelled: '#6b7280',
};

export const AlbumDownloadRow = React.memo(function AlbumDownloadRow({
  albumTitle,
  destDir,
  jobs,
  onPause,
  onResume,
  onCancel,
  onOpenFolder,
}: AlbumDownloadRowProps): React.ReactElement {
  const [expanded, setExpanded] = useState(false);
  const telemetryMap = useTelemetryStore((s) => s.jobs);

  const stats = useMemo(() => {
    let completed = 0;
    let failed = 0;
    let cancelled = 0;
    let paused = 0;
    let active = 0;
    let queued = 0;
    let totalBytes = 0;
    let bytesDown = 0;
    let pctSum = 0;
    let speedBps = 0;
    let firstCompletedOutput = '';

    for (const job of jobs) {
      const tel = telemetryMap[job.id];
      const jobTotal = job.total_bytes || 0;
      const jobDown = tel?.bytes_downloaded ?? job.commit_byte_offset ?? 0;

      if (job.state === 'completed') {
        completed += 1;
        pctSum += 100;
        const size = jobTotal || jobDown;
        totalBytes += size;
        bytesDown += size;
        if (!firstCompletedOutput && job.output_path) {
          firstCompletedOutput = job.output_path;
        }
      } else if (job.state === 'cancelled') {
        cancelled += 1;
      } else {
        totalBytes += jobTotal;
        bytesDown += jobDown;
        if (job.state === 'failed') {
          failed += 1;
        } else if (job.state === 'paused') {
          paused += 1;
        } else if (job.state === 'queued') {
          queued += 1;
        } else {
          active += 1;
          if (tel) speedBps += tel.speed_bps || 0;
        }

        if (tel !== undefined && tel.percent >= 0) {
          pctSum += Math.max(0, Math.min(100, tel.percent));
        } else if (job.total_segments > 0) {
          pctSum += Math.max(0, Math.min(100, (job.commit_seq / job.total_segments) * 100));
        } else if (jobTotal > 0) {
          pctSum += Math.max(0, Math.min(100, (jobDown / jobTotal) * 100));
        }
      }
    }

    const effectiveTotal = Math.max(1, jobs.length - cancelled);
    let overallState: DownloadState = 'queued';
    if (active > 0) {
      overallState = 'downloading';
    } else if (queued > 0) {
      overallState = 'queued';
    } else if (paused > 0) {
      overallState = 'paused';
    } else if (completed === effectiveTotal && completed > 0) {
      overallState = 'completed';
    } else if (failed > 0) {
      overallState = 'failed';
    } else if (cancelled === jobs.length) {
      overallState = 'cancelled';
    }

    const percent =
      overallState === 'completed'
        ? 100
        : Math.max(0, Math.min(100, pctSum / effectiveTotal));

    return {
      completed,
      failed,
      cancelled,
      paused,
      active,
      queued,
      effectiveTotal,
      totalBytes,
      bytesDown,
      percent,
      speedBps,
      overallState,
      firstCompletedOutput,
    };
  }, [jobs, telemetryMap]);

  const canPause = stats.active > 0 || stats.queued > 0;
  const canResume = stats.paused > 0;
  const canRetry = stats.failed > 0 && !canPause;
  const canCancel = stats.overallState !== 'completed' && stats.overallState !== 'cancelled';

  const handlePauseAlbum = () => {
    for (const j of jobs) {
      if (
        j.state === 'queued' ||
        j.state === 'resolving' ||
        j.state === 'downloading' ||
        j.state === 'remuxing'
      ) {
        onPause(j.id);
      }
    }
  };

  const handleResumeAlbum = () => {
    for (const j of jobs) {
      if (j.state === 'paused' || j.state === 'failed') {
        onResume(j.id);
      }
    }
  };

  const handleCancelAlbum = () => {
    for (const j of jobs) {
      if (j.state !== 'completed' && j.state !== 'cancelled') {
        onCancel(j.id);
      }
    }
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '12px 14px',
        background: '#161922',
        border: '1px solid #262e42',
        borderRadius: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          <button
            type="button"
            title={expanded ? 'Collapse files' : 'Expand files'}
            onClick={() => setExpanded((e) => !e)}
            style={{
              width: 24,
              height: 24,
              borderRadius: 6,
              border: '1px solid #2a3144',
              background: '#1b202d',
              color: '#cbd5e1',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>

          <span
            style={{
              padding: '2px 7px',
              borderRadius: 5,
              background: '#2a1f3d',
              color: '#d8b4fe',
              fontSize: 11,
              fontWeight: 600,
              flexShrink: 0,
            }}
          >
            Erome Album
          </span>

          <span
            style={{
              padding: '2px 7px',
              borderRadius: 5,
              background: '#1e293b',
              color: '#cbd5e1',
              fontSize: 10.5,
              flexShrink: 0,
            }}
          >
            {jobs.length} files
          </span>

          <span
            title={albumTitle}
            onClick={() => setExpanded((e) => !e)}
            style={{
              fontSize: 13.5,
              fontWeight: 600,
              color: '#f3f4f6',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              cursor: 'pointer',
            }}
          >
            {albumTitle}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <span
            style={{
              padding: '2px 8px',
              borderRadius: 999,
              background: `${STATE_COLORS[stats.overallState] ?? '#64748b'}22`,
              color: STATE_COLORS[stats.overallState] ?? '#cbd5e1',
              fontSize: 11.5,
              fontWeight: 600,
              textTransform: 'capitalize',
            }}
          >
            {stats.overallState}
          </span>

          {canPause && (
            <button type="button" title="Pause Album" onClick={handlePauseAlbum} style={iconBtnStyle}>
              <Pause size={14} />
            </button>
          )}
          {canResume && (
            <button type="button" title="Resume Album" onClick={handleResumeAlbum} style={iconBtnStyle}>
              <Play size={14} />
            </button>
          )}
          {canRetry && (
            <button type="button" title="Retry Failed Files" onClick={handleResumeAlbum} style={iconBtnStyle}>
              <RotateCcw size={14} />
            </button>
          )}
          {(stats.firstCompletedOutput || destDir) && (
            <button
              type="button"
              title="Open Album Folder"
              onClick={() => onOpenFolder(stats.firstCompletedOutput || destDir)}
              style={iconBtnStyle}
            >
              <FolderOpen size={14} />
            </button>
          )}
          {canCancel && (
            <button type="button" title="Cancel Album" onClick={handleCancelAlbum} style={iconBtnStyle}>
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      <div
        style={{
          width: '100%',
          height: 6,
          borderRadius: 999,
          background: '#0b0d12',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            width: `${stats.percent}%`,
            height: '100%',
            background: STATE_COLORS[stats.overallState] ?? '#3b82f6',
            transition: 'width 90ms linear',
          }}
        />
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          fontSize: 11.5,
          color: '#9ca3af',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        <span>
          {stats.percent.toFixed(1)}% • {stats.completed}/{stats.effectiveTotal} files
          {stats.bytesDown > 0 ? ` • ${formatBytes(stats.bytesDown)}` : ''}
          {stats.totalBytes > 0 ? ` / ${formatBytes(stats.totalBytes)}` : ''}
        </span>

        <span>
          {stats.speedBps > 0
            ? `${formatBytes(stats.speedBps)}/s`
            : stats.failed > 0
              ? `${stats.failed} failed`
              : ''}
        </span>
      </div>

      {expanded && (
        <div
          style={{
            marginTop: 4,
            paddingTop: 8,
            borderTop: '1px solid #202534',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {jobs.map((job) => (
            <DownloadRow
              key={job.id}
              job={job}
              onPause={onPause}
              onResume={onResume}
              onCancel={onCancel}
              onOpenFolder={onOpenFolder}
            />
          ))}
        </div>
      )}
    </div>
  );
});

const iconBtnStyle: React.CSSProperties = {
  width: 28,
  height: 28,
  borderRadius: 6,
  border: '1px solid #2a3144',
  background: '#1b202d',
  color: '#e5e7eb',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  cursor: 'pointer',
};
