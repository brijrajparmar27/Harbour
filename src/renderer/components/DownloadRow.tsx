import React from 'react';
import { FolderOpen, Pause, Play, RotateCcw, X } from 'lucide-react';
import type { DownloadSummary } from '../../shared/ipc';
import { useTelemetryStore } from '../stores/telemetry-store';

interface DownloadRowProps {
  job: DownloadSummary;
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

function formatEta(sec: number): string {
  if (sec < 0 || !Number.isFinite(sec)) return '--:--';
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}:${String(m % 60).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${m}:${String(rem).padStart(2, '0')}`;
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

export const DownloadRow = React.memo(function DownloadRow({
  job,
  onPause,
  onResume,
  onCancel,
  onOpenFolder,
}: DownloadRowProps): React.ReactElement {
  // Per-jobId selector ensures 10 Hz updates only re-render active rows.
  const telemetry = useTelemetryStore((s) => s.jobs[job.id]);

  const isActive = job.state === 'downloading' || job.state === 'remuxing' || job.state === 'resolving';
  const totalSegs = telemetry?.total_segments ?? job.total_segments;
  const doneSegs = telemetry?.done_segments ?? job.commit_seq;
  const bytesDown = telemetry?.bytes_downloaded ?? job.commit_byte_offset;

  let percent = 0;
  if (job.state === 'completed') {
    percent = 100;
  } else if (telemetry !== undefined) {
    percent = telemetry.percent;
  } else if (totalSegs > 0) {
    percent = (doneSegs / totalSegs) * 100;
  } else if (job.total_bytes > 0) {
    percent = (bytesDown / job.total_bytes) * 100;
  }

  const indeterminate = percent < 0;
  const clampedPct = indeterminate ? 0 : Math.max(0, Math.min(100, percent));

  const statePillClass =
    job.state === 'completed'
      ? 'pill-success'
      : job.state === 'failed'
        ? 'pill-error'
        : job.state === 'paused' || job.state === 'resolving'
          ? 'pill-warning'
          : job.state === 'downloading' || job.state === 'remuxing'
            ? 'pill-info'
            : 'pill-light';

  return (
    <div
      data-download-row={job.id}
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
          <span className="pill-base pill-info" style={{ fontSize: 11, fontWeight: 600 }}>
            {job.site_name}
          </span>
          <span className="pill-base pill-light" style={{ fontSize: 10.5 }}>
            {job.mode}
          </span>
          <span
            title={job.title}
            style={{
              fontSize: 13.5,
              fontWeight: 600,
              color: 'var(--text-primary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {job.title}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <span className={`pill-base ${statePillClass}`} style={{ textTransform: 'capitalize', fontWeight: 600 }}>
            {job.state}
          </span>

          {(isActive || job.state === 'queued') && (
            <button type="button" title="Pause" onClick={() => onPause(job.id)} className="btn-base btn-outline" style={iconBtnStyle}>
              <Pause size={13} />
            </button>
          )}
          {job.state === 'paused' && (
            <button type="button" title="Resume" onClick={() => onResume(job.id)} className="btn-base btn-outline" style={iconBtnStyle}>
              <Play size={13} />
            </button>
          )}
          {job.state === 'failed' && (
            <button type="button" title="Retry" onClick={() => onResume(job.id)} className="btn-base btn-outline" style={iconBtnStyle}>
              <RotateCcw size={13} />
            </button>
          )}
          {job.state === 'completed' && job.output_path && (
            <button
              type="button"
              title="Open in Folder"
              onClick={() => onOpenFolder(job.output_path)}
              className="btn-base btn-outline"
              style={iconBtnStyle}
            >
              <FolderOpen size={13} />
            </button>
          )}
          {job.state !== 'completed' && job.state !== 'cancelled' && (
            <button type="button" title="Cancel" onClick={() => onCancel(job.id)} className="btn-base btn-outline" style={iconBtnStyle}>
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
            background: STATE_COLORS[job.state] ?? 'var(--accent-cobalt)',
            transform: `scaleX(${indeterminate ? 0.35 : clampedPct / 100})`,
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
          {indeterminate
            ? 'Streaming (unknown size)'
            : `${clampedPct.toFixed(1)}%`}
          {totalSegs > 0 ? ` • ${doneSegs}/${totalSegs} segs` : ''}
          {bytesDown > 0 ? ` • ${formatBytes(bytesDown)}` : ''}
          {job.total_bytes > 0 ? ` / ${formatBytes(job.total_bytes)}` : ''}
        </span>

        <span>
          {isActive && telemetry
            ? `${formatBytes(telemetry.speed_bps)}/s • ETA ${formatEta(telemetry.eta_sec)}`
            : job.state === 'failed' && job.error_message
              ? `${job.error_code ? `${job.error_code}: ` : ''}${job.error_message}`
              : ''}
        </span>
      </div>
    </div>
  );
});

const iconBtnStyle: React.CSSProperties = {
  width: 30,
  height: 30,
  padding: 0,
  borderRadius: 9999,
};
