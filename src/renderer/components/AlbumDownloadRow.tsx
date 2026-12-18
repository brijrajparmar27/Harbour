import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FolderOpen, Pause, Play, RotateCcw, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { DownloadState, DownloadSummary } from '../../shared/ipc';
import type { JobTelemetry } from '../../shared/ws-protocol';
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

  const activeJobIds = useMemo(
    () =>
      jobs
        .filter((j) => j.state !== 'completed' && j.state !== 'cancelled')
        .map((j) => j.id),
    [jobs]
  );

  const telemetryMap = useTelemetryStore(
    useShallow((s) => {
      const subset: Record<string, JobTelemetry | undefined> = {};
      for (const id of activeJobIds) {
        subset[id] = s.jobs[id];
      }
      return subset;
    })
  );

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

  const siteName = useMemo(() => {
    const raw = jobs.find((j) => j.site_name && j.site_name.trim())?.site_name.trim() ?? '';
    return raw || 'Album';
  }, [jobs]);
  const albumBadgeLabel = siteName.toLowerCase() === 'album' ? 'Album' : `${siteName} Album`;

  const statePillClass =
    stats.overallState === 'completed'
      ? 'pill-success'
      : stats.overallState === 'failed'
        ? 'pill-error'
        : stats.overallState === 'paused'
          ? 'pill-warning'
          : stats.overallState === 'downloading'
            ? 'pill-info'
            : 'pill-light';

  return (
    <div
      className="card-theme smooth-corners"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: '14px 18px',
        borderRadius: 20,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          <button
            type="button"
            title={expanded ? 'Collapse files' : 'Expand files'}
            onClick={() => setExpanded((e) => !e)}
            className="btn-base btn-outline"
            style={{
              width: 28,
              height: 28,
              padding: 0,
              borderRadius: 9999,
              flexShrink: 0,
            }}
          >
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>

          <span className="pill-base pill-info" style={{ fontSize: 11, fontWeight: 600 }}>
            {albumBadgeLabel}
          </span>

          <span className="pill-base pill-light font-metric" style={{ fontSize: 11 }}>
            {jobs.length} files
          </span>

          <span
            title={albumTitle}
            onClick={() => setExpanded((e) => !e)}
            style={{
              fontSize: 13.5,
              fontWeight: 600,
              color: 'var(--text-primary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              cursor: 'pointer',
            }}
          >
            {albumTitle}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <span className={`pill-base ${statePillClass}`} style={{ textTransform: 'capitalize', fontWeight: 600 }}>
            {stats.overallState}
          </span>

          {canPause && (
            <button type="button" title="Pause Album" onClick={handlePauseAlbum} className="btn-base btn-outline" style={iconBtnStyle}>
              <Pause size={13} />
            </button>
          )}
          {canResume && (
            <button type="button" title="Resume Album" onClick={handleResumeAlbum} className="btn-base btn-outline" style={iconBtnStyle}>
              <Play size={13} />
            </button>
          )}
          {canRetry && (
            <button type="button" title="Retry Failed Files" onClick={handleResumeAlbum} className="btn-base btn-outline" style={iconBtnStyle}>
              <RotateCcw size={13} />
            </button>
          )}
          {(stats.firstCompletedOutput || destDir) && (
            <button
              type="button"
              title="Open Album Folder"
              onClick={() => onOpenFolder(stats.firstCompletedOutput || destDir)}
              className="btn-base btn-outline"
              style={iconBtnStyle}
            >
              <FolderOpen size={13} />
            </button>
          )}
          {canCancel && (
            <button type="button" title="Cancel Album" onClick={handleCancelAlbum} className="btn-base btn-outline" style={iconBtnStyle}>
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      <div
        style={{
          width: '100%',
          height: 6,
          borderRadius: 9999,
          background: 'var(--border-hairline)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            width: '100%',
            height: '100%',
            borderRadius: 9999,
            background: STATE_COLORS[stats.overallState] ?? 'var(--accent-cobalt)',
            transform: `scaleX(${stats.percent / 100})`,
            transformOrigin: 'left',
            transition: 'transform 120ms linear',
          }}
        />
      </div>

      <div
        className="font-metric"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          fontSize: 12,
          color: 'var(--text-secondary)',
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
            paddingTop: 4,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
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
  width: 30,
  height: 30,
  padding: 0,
  borderRadius: 9999,
};
