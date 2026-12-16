import React, { useEffect, useState } from 'react';
import { CheckCircle2, RefreshCw, ShieldAlert, XCircle } from 'lucide-react';
import type { SidecarStatus, SiteInfo, SiteProbeResult } from '../../shared/ipc';
import harborLogoWhite from '../assets/harbor-logo-white.png';
import { WindowsBootSpinner } from './WindowsBootSpinner';

interface SplashScreenProps {
  sites: SiteInfo[];
  sidecar: SidecarStatus | null;
  results: Record<string, SiteProbeResult>;
  checking: boolean;
  verifyingSite: string | null;
  onVerifyCf: (siteKey: string) => void;
  onRetryAll: () => void;
  onContinue: () => void;
}

export function SplashScreen({
  sites,
  sidecar,
  results,
  checking,
  verifyingSite,
  onVerifyCf,
  onRetryAll,
  onContinue,
}: SplashScreenProps): React.ReactElement {
  const [canSkip, setCanSkip] = useState(false);

  useEffect(() => {
    setCanSkip(false);
    const timer = window.setTimeout(() => setCanSkip(true), 1400);
    return () => window.clearTimeout(timer);
  }, [checking]);

  const sidecarReady = sidecar?.state === 'ready';
  const sidecarFailed = sidecar?.state === 'failed' || sidecar?.state === 'crashed';
  const checkedCount = sites.filter((s) => {
    const r = results[s.key];
    return r && r.status !== 'checking';
  }).length;
  const availableCount = sites.filter((s) => results[s.key]?.available).length;
  const allDone = sites.length > 0 && checkedCount === sites.length && !checking;
  const progressPct = sites.length > 0 ? Math.round((checkedCount / sites.length) * 100) : 0;

  return (
    <div
      className="app-canvas"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 99995,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 28,
      }}
    >
      <div
        className="app-drag"
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          height: 44,
        }}
      />

      <div
        className="card-glass smooth-corners app-no-drag"
        style={{
          width: 'min(580px, 100%)',
          padding: 28,
          borderRadius: 28,
          display: 'flex',
          flexDirection: 'column',
          gap: 20,
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <div
              style={{
                width: 46,
                height: 46,
                borderRadius: 14,
                background: 'linear-gradient(180deg, #2b52eb 0%, #1734b0 100%)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
                boxShadow: '0 8px 20px rgba(34, 71, 224, 0.35)',
              }}
            >
              <img
                src={harborLogoWhite}
                alt="Harbor"
                style={{
                  width: 30,
                  height: 30,
                  objectFit: 'contain',
                }}
              />
            </div>
            <div>
              <h1
                style={{
                  margin: 0,
                  fontSize: 20,
                  fontWeight: 700,
                  letterSpacing: '-0.02em',
                  color: 'var(--text-primary)',
                }}
              >
                Harbor
              </h1>
              <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
                {sidecarFailed
                  ? 'Engine failed to start — offline cache available'
                  : !sidecarReady
                    ? 'Starting streaming engine…'
                    : allDone
                      ? `${availableCount} of ${sites.length} platforms available`
                      : `Checking platform availability (${checkedCount}/${sites.length})…`}
              </div>
            </div>
          </div>

          {!allDone && !sidecarFailed && (
            <WindowsBootSpinner size={30} dotSize={4} />
          )}
        </div>

        <div
          style={{
            height: 4,
            width: '100%',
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
            display: 'grid',
            gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
            gap: 10,
          }}
        >
          {sites.map((s) => {
            const probe = results[s.key];
            const status = probe?.status ?? 'checking';
            const isChecking = !sidecarReady || !probe || status === 'checking';
            const isAvailable = Boolean(probe?.available);
            const isCf = status === 'cf_required';

            return (
              <div
                key={s.key}
                className="card-theme"
                style={{
                  padding: '11px 14px',
                  borderRadius: 16,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  opacity: !isChecking && !isAvailable && !isCf ? 0.65 : 1,
                  transition: 'opacity 180ms ease',
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: 13.5,
                      fontWeight: 600,
                      color: 'var(--text-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {s.name}
                  </div>
                  <div
                    title={probe?.reason}
                    style={{
                      fontSize: 11.5,
                      color: 'var(--text-secondary)',
                      marginTop: 2,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {!sidecarReady
                      ? 'Waiting for engine'
                      : isChecking
                        ? 'Probing…'
                        : isAvailable
                          ? probe?.latencyMs != null
                            ? `Ready · ${probe.latencyMs}ms`
                            : 'Ready'
                          : probe?.reason || 'Unavailable'}
                  </div>
                </div>

                {isChecking ? (
                  <span className="pill-base pill-light" style={{ padding: '4px 9px', flexShrink: 0 }}>
                    <WindowsBootSpinner size={12} dotSize={2} />
                    <span>Checking</span>
                  </span>
                ) : isAvailable ? (
                  <span className="pill-base pill-success" style={{ padding: '4px 9px', flexShrink: 0 }}>
                    <CheckCircle2 size={12} />
                    <span>Online</span>
                  </span>
                ) : isCf ? (
                  <button
                    type="button"
                    disabled={verifyingSite === s.key}
                    onClick={() => onVerifyCf(s.key)}
                    className="pill-base pill-warning"
                    style={{
                      padding: '4px 9px',
                      border: 'none',
                      cursor: verifyingSite === s.key ? 'wait' : 'pointer',
                      fontWeight: 600,
                      flexShrink: 0,
                    }}
                    title="Solve Cloudflare verification for this platform"
                  >
                    <ShieldAlert size={12} />
                    <span>{verifyingSite === s.key ? 'Verifying…' : 'Verify'}</span>
                  </button>
                ) : (
                  <span className="pill-base pill-error" style={{ padding: '4px 9px', flexShrink: 0 }}>
                    <XCircle size={12} />
                    <span>Offline</span>
                  </span>
                )}
              </div>
            );
          })}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            paddingTop: 2,
          }}
        >
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Unavailable platforms are skipped in All Platforms &amp; disabled in selector.
          </span>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            {allDone && (
              <button
                type="button"
                onClick={onRetryAll}
                className="btn-base btn-outline"
                style={{ height: 34, padding: '0 12px', fontSize: 12.5, borderRadius: 9999 }}
              >
                <RefreshCw size={13} />
                <span>Re-check</span>
              </button>
            )}
            {(allDone || canSkip || sidecarFailed) && (
              <button
                type="button"
                onClick={onContinue}
                className="btn-base btn-primary"
                style={{ height: 34, padding: '0 16px', fontSize: 12.5, borderRadius: 9999 }}
              >
                <span>{allDone ? 'Continue' : sidecarFailed ? 'Open Cached' : 'Skip'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
