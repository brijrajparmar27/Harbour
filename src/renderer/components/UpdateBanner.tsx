import React from 'react';
import { Download, ExternalLink, Sparkles, X } from 'lucide-react';
import type { UpdateCheckResult } from '../../shared/ipc';

interface UpdateBannerProps {
  update: UpdateCheckResult;
  onDismiss: () => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

function getDownloadLabel(assetName: string | undefined): string {
  if (!assetName) return 'View Release';
  const lower = assetName.toLowerCase();
  if (lower.endsWith('.dmg')) return 'Download DMG';
  if (lower.endsWith('.exe')) return 'Download Installer';
  if (lower.endsWith('.appimage')) return 'Download AppImage';
  if (lower.endsWith('.deb')) return 'Download .deb';
  if (lower.endsWith('.zip')) return 'Download ZIP';
  return 'Download Update';
}

export function UpdateBanner({ update, onDismiss }: UpdateBannerProps): React.ReactElement | null {
  if (update.status !== 'update-available' || !update.latestVersion) {
    return null;
  }

  const downloadTarget = update.asset?.downloadUrl ?? update.releaseUrl;
  const releaseTarget = update.releaseUrl;
  const downloadLabel = getDownloadLabel(update.asset?.name);
  const sizeLabel = update.asset?.size ? formatBytes(update.asset.size) : '';

  return (
    <div
      role="status"
      aria-live="polite"
      className="card-glass smooth-corners app-no-drag"
      style={{
        position: 'fixed',
        right: 20,
        bottom: 20,
        zIndex: 55,
        width: 340,
        maxWidth: 'calc(100vw - 40px)',
        padding: '14px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        boxShadow: '0 16px 40px rgba(0, 0, 0, 0.28)',
        animation: 'harbour-modal-in 260ms cubic-bezier(0.16, 1, 0.3, 1) both',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <div
            style={{
              width: 28,
              height: 28,
              borderRadius: 8,
              backgroundColor: 'var(--accent-soft, rgba(59, 130, 246, 0.14))',
              color: 'var(--accent-primary, #3b82f6)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Sparkles size={15} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text-primary)' }}>
              Harbour {update.tagName ?? `v${update.latestVersion}`} available
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              Current version: v{update.currentVersion}
              {sizeLabel ? ` · ${sizeLabel}` : ''}
            </div>
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss update notification"
          onClick={onDismiss}
          style={{
            width: 24,
            height: 24,
            borderRadius: 9999,
            border: 'none',
            background: 'transparent',
            color: 'var(--text-muted)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
            flexShrink: 0,
          }}
        >
          <X size={14} />
        </button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {downloadTarget && (
          <button
            type="button"
            className="btn-base btn-primary"
            style={{ flex: 1, height: 34, padding: '0 12px', fontSize: 12.5, borderRadius: 9999 }}
            onClick={() => void window.api.openExternalUrl(downloadTarget)}
          >
            <Download size={13.5} />
            <span>{downloadLabel}</span>
          </button>
        )}
        {releaseTarget && downloadTarget !== releaseTarget && (
          <button
            type="button"
            className="btn-base btn-outline"
            style={{ height: 34, padding: '0 12px', fontSize: 12.5, borderRadius: 9999 }}
            onClick={() => void window.api.openExternalUrl(releaseTarget)}
          >
            <ExternalLink size={13} />
            <span>Notes</span>
          </button>
        )}
      </div>
    </div>
  );
}
