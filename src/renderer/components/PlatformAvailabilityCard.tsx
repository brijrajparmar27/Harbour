import React from 'react';
import { Check, Globe, RefreshCw, ShieldAlert, X } from 'lucide-react';
import type { SidecarStatus, SiteInfo, SiteProbeResult } from '../../shared/ipc';
import { isVpnEligibleProbe } from '../utils/vpn';
import { WindowsBootSpinner } from './WindowsBootSpinner';

export interface CfBatchProgress {
  siteKey: string;
  siteName: string;
  index: number;
  total: number;
  attempt: number;
  maxAttempts: number;
}

interface TabAvailabilityCenterCardProps {
  categoryLabel: string;
  sites: SiteInfo[];
  sidecar: SidecarStatus | null;
  results: Record<string, SiteProbeResult>;
  verifyingSite: string | null;
  onVerifyCf: (siteKey: string) => void;
  onUseVpn?: (siteKey: string, siteName: string) => void;
  onUseVpnAll?: (sites: Array<{ siteKey: string; siteName: string }>) => void;
  onRetryTab: () => void;
}

export function TabAvailabilityCenterCard({
  categoryLabel,
  sites,
  sidecar,
  results,
  verifyingSite,
  onVerifyCf,
  onUseVpn,
  onUseVpnAll,
  onRetryTab,
}: TabAvailabilityCenterCardProps): React.ReactElement {
  const sidecarReady = sidecar?.state === 'ready';
  const sidecarFailed = sidecar?.state === 'failed' || sidecar?.state === 'crashed';
  const checkedCount = sites.filter((s) => {
    const r = results[s.key];
    return sidecarReady && r && r.status !== 'checking';
  }).length;
  const allDone = sites.length > 0 && checkedCount === sites.length;
  const progressPct = sites.length > 0 ? Math.round((checkedCount / sites.length) * 100) : 0;
  const vpnBlockedSites = sites
    .filter((s) => {
      const r = results[s.key];
      return sidecarReady && !sidecarFailed && r && r.status !== 'checking' && isVpnEligibleProbe(r);
    })
    .map((s) => ({ siteKey: s.key, siteName: s.name }));

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <div
        className="card-theme smooth-corners"
        style={{
          width: 'min(460px, 100%)',
          padding: '28px 24px',
          borderRadius: 24,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 22,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontSize: 13.5,
            fontWeight: 600,
            color: 'var(--text-primary)',
            minHeight: 20,
          }}
        >
          {!allDone && !sidecarFailed && <WindowsBootSpinner size={16} dotSize={2.4} />}
          <span>
            {sidecarFailed
              ? 'Engine offline'
              : !sidecarReady
                ? 'Starting engine…'
                : allDone
                  ? `${categoryLabel} check complete`
                  : `Checking ${categoryLabel} platforms…`}
          </span>
        </div>

        <div
          style={{
            height: 3,
            width: '100%',
            maxWidth: 320,
            borderRadius: 9999,
            background: 'var(--border-hairline)',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              height: '100%',
              width: `${sidecarReady ? Math.max(12, progressPct) : 8}%`,
              background: 'var(--accent-cobalt)',
              borderRadius: 9999,
              transition: 'width 240ms cubic-bezier(0.16, 1, 0.3, 1)',
            }}
          />
        </div>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
          }}
        >
          {sites.map((s) => {
            const probe = results[s.key];
            const status = probe?.status ?? 'checking';
            const isChecking = !sidecarReady || !probe || status === 'checking';
            const isAvailable = Boolean(probe?.available);
            const isCf = status === 'cf_required';

            if (isCf) {
              return (
                <button
                  key={s.key}
                  type="button"
                  disabled={verifyingSite === s.key}
                  onClick={() => onVerifyCf(s.key)}
                  className="pill-base pill-warning"
                  style={{
                    padding: '6px 12px',
                    border: 'none',
                    cursor: verifyingSite === s.key ? 'wait' : 'pointer',
                    fontWeight: 600,
                    fontSize: 12,
                  }}
                >
                  <ShieldAlert size={13} />
                  <span>{s.name}</span>
                  <span style={{ opacity: 0.8 }}>
                    {verifyingSite === s.key ? 'Verifying…' : 'Verify'}
                  </span>
                </button>
              );
            }

            if (!isChecking && isVpnEligibleProbe(probe) && onUseVpn) {
              return (
                <button
                  key={s.key}
                  type="button"
                  title={probe?.reason || 'Blocked on your network — click to connect via VPN'}
                  onClick={() => onUseVpn(s.key, s.name)}
                  className="pill-base pill-warning"
                  style={{
                    padding: '6px 12px',
                    border: 'none',
                    cursor: 'pointer',
                    fontWeight: 600,
                    fontSize: 12,
                  }}
                >
                  <Globe size={13} />
                  <span>{s.name}</span>
                  <span style={{ opacity: 0.85 }}>Blocked — Use VPN</span>
                </button>
              );
            }

            return (
              <span
                key={s.key}
                className={`pill-base ${
                  isChecking ? 'pill-light' : isAvailable ? 'pill-success' : 'pill-error'
                }`}
                style={{
                  padding: '6px 12px',
                  fontSize: 12,
                  opacity: !isChecking && !isAvailable ? 0.65 : 1,
                }}
              >
                {isChecking ? (
                  <WindowsBootSpinner size={11} dotSize={2} />
                ) : isAvailable ? (
                  <Check size={12} />
                ) : (
                  <X size={12} />
                )}
                <span>{s.name}</span>
              </span>
            );
          })}
        </div>

        {(allDone || sidecarFailed) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
            {vpnBlockedSites.length > 1 && onUseVpnAll && (
              <button
                type="button"
                onClick={() => onUseVpnAll(vpnBlockedSites)}
                className="btn-base btn-primary"
                style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
              >
                <Globe size={13} />
                <span>Unblock All via VPN ({vpnBlockedSites.length})</span>
              </button>
            )}
            <button
              type="button"
              onClick={onRetryTab}
              className="btn-base btn-outline"
              style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
            >
              <RefreshCw size={13} />
              <span>Re-check</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

interface TabPendingSitesBannerProps {
  pendingSites: SiteInfo[];
  totalSites: number;
}

export function TabPendingSitesBanner({
  pendingSites,
  totalSites,
}: TabPendingSitesBannerProps): React.ReactElement {
  const doneCount = Math.max(0, totalSites - pendingSites.length);
  const progressPct = totalSites > 0 ? Math.round((doneCount / totalSites) * 100) : 0;

  return (
    <div
      className="banner-warning-tint smooth-corners"
      style={{
        width: '100%',
        borderRadius: 14,
        padding: '10px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        flexShrink: 0,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            minWidth: 0,
          }}
        >
          <WindowsBootSpinner size={14} dotSize={2.1} />
          <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-primary)' }}>
            Waiting for:
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {pendingSites.map((s) => (
              <span
                key={s.key}
                className="pill-base pill-warning"
                style={{ padding: '3px 9px', fontSize: 11.5 }}
              >
                {s.name}
              </span>
            ))}
          </div>
        </div>

        <span
          className="font-metric"
          style={{
            fontSize: 12,
            fontWeight: 600,
            color: 'var(--text-secondary)',
            whiteSpace: 'nowrap',
          }}
        >
          {doneCount}/{totalSites} checked
        </span>
      </div>

      <div
        style={{
          height: 3,
          width: '100%',
          borderRadius: 9999,
          background: 'rgba(217, 119, 6, 0.16)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            height: '100%',
            width: `${Math.max(8, progressPct)}%`,
            background: '#d97706',
            borderRadius: 9999,
            transition: 'width 240ms cubic-bezier(0.16, 1, 0.3, 1)',
          }}
        />
      </div>
    </div>
  );
}

function CloudflareLogo(): React.ReactElement {
  return (
    <svg
      width="24"
      height="16"
      viewBox="0 0 64 32"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path
        d="M44.4 25.5H15.8c-4.3 0-7.8-3.4-7.8-7.7 0-3.9 2.9-7.1 6.7-7.6C16.2 5.9 20.3 3 25.1 3c5.6 0 10.3 4 11.3 9.3.9-.4 1.9-.6 3-.6 4.1 0 7.4 3.1 7.8 7.1 3.2.5 5.8 3.2 5.8 6.5 0 0.1 0 0.2 0 0.2h-8.6z"
        fill="#F38020"
      />
      <path
        d="M46.5 19.3c-.4-3.7-3.5-6.6-7.3-6.6-1 0-2 .2-2.9.6-.9-4.9-5.2-8.6-10.3-8.6-.7 0-1.3.1-2 .2 4.3.7 7.8 4 8.6 8.4.9-.4 1.9-.6 3-.6 4.1 0 7.4 3.1 7.8 7.1 3.2.5 5.8 3.2 5.8 6.5h2.2c1.2 0 2.2-1 2.2-2.2 0-2.6-2.1-4.7-4.7-4.8h-2.4z"
        fill="#FAAE40"
      />
    </svg>
  );
}

interface TabCloudflareBannerProps {
  cfSites: SiteInfo[];
  batchProgress: CfBatchProgress | null;
  verifyingAny: boolean;
  onVerifyAll: () => void;
}

export function TabCloudflareBanner({
  cfSites,
  batchProgress,
  verifyingAny,
  onVerifyAll,
}: TabCloudflareBannerProps): React.ReactElement {
  const count = cfSites.length;

  return (
    <div
      className="banner-warning-tint smooth-corners"
      style={{
        width: '100%',
        borderRadius: 14,
        padding: '10px 14px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
        <CloudflareLogo />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
            {count} {count === 1 ? 'site requires' : 'sites require'} captcha, please verify to get
            data from {count === 1 ? 'it' : 'them'}.
          </span>
          {batchProgress && (
            <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              Verifying {batchProgress.siteName} ({batchProgress.index}/{batchProgress.total} ·
              attempt {batchProgress.attempt}/{batchProgress.maxAttempts})…
            </span>
          )}
        </div>
      </div>

      <button
        type="button"
        disabled={verifyingAny}
        onClick={onVerifyAll}
        className="btn-base btn-primary"
        style={{
          height: 32,
          padding: '0 14px',
          fontSize: 12.5,
          borderRadius: 9999,
          marginLeft: 'auto',
          flexShrink: 0,
        }}
      >
        {batchProgress ? (
          <>
            <WindowsBootSpinner size={12} dotSize={1.8} color="var(--spinner-on-primary, #60a5fa)" />
            <span>
              Verifying {batchProgress.index}/{batchProgress.total}
            </span>
          </>
        ) : (
          <span>Verify</span>
        )}
      </button>
    </div>
  );
}
