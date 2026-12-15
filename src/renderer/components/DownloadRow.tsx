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

  return (
    <div
      data-download-row={job.id}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '12px 14px',
        background: '#161922',
        border: '1px solid #232836',
        borderRadius: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          <span
            style={{
              padding: '2px 7px',
              borderRadius: 5,
              background: '#1f2637',
              color: '#93c5fd',
              fontSize: 11,
              fontWeight: 600,
              flexShrink: 0,
            }}
          >
            {job.site_name}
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
            {job.mode}
          </span>
          <span
            title={job.title}
            style={{
              fontSize: 13.5,
              fontWeight: 500,
              color: '#f3f4f6',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {job.title}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <span
            style={{
              padding: '2px 8px',
              borderRadius: 999,
              background: `${STATE_COLORS[job.state] ?? '#64748b'}22`,
              color: STATE_COLORS[job.state] ?? '#cbd5e1',
              fontSize: 11.5,
              fontWeight: 600,
              textTransform: 'capitalize',
            }}
          >
            {job.state}
          </span>

          {(isActive || job.state === 'queued') && (
            <button type="button" title="Pause" onClick={() => onPause(job.id)} style={iconBtnStyle}>
              <Pause size={14} />
            </button>
          )}
          {job.state === 'paused' && (
            <button type="button" title="Resume" onClick={() => onResume(job.id)} style={iconBtnStyle}>
              <Play size={14} />
            </button>
          )}
          {job.state === 'failed' && (
            <button type="button" title="Retry" onClick={() => onResume(job.id)} style={iconBtnStyle}>
              <RotateCcw size={14} />
            </button>
          )}
          {job.state === 'completed' && job.output_path && (
            <button
              type="button"
              title="Open in Folder"
              onClick={() => onOpenFolder(job.output_path)}
              style={iconBtnStyle}
            >
              <FolderOpen size={14} />
            </button>
          )}
          {job.state !== 'completed' && job.state !== 'cancelled' && (
            <button type="button" title="Cancel" onClick={() => onCancel(job.id)} style={iconBtnStyle}>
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
            width: indeterminate ? '35%' : `${clampedPct}%`,
            height: '100%',
            background: STATE_COLORS[job.state] ?? '#3b82f6',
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
