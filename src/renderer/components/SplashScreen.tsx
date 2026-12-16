import React, { useEffect, useState } from 'react';
import { Check, RefreshCw, ShieldAlert, X } from 'lucide-react';
import type { SidecarStatus, SiteInfo, SiteProbeResult } from '../../shared/ipc';
import harbourLogoWhite from '../assets/harbour-logo-white.png';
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
  const allDone = sites.length > 0 && checkedCount === sites.length && !checking;
  const progressPct = sites.length > 0 ? Math.round((checkedCount / sites.length) * 100) : 0;

  return (
    <div
      className="splash-overlay"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 99995,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 40,
      }}
    >
      <div
        className="app-drag"
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          height: 52,
        }}
      />

      <div
        className="app-no-drag"
        style={{
          width: 'min(460px, 100%)',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 28,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
          <div
            style={{
              width: 60,
              height: 60,
              borderRadius: 18,
              background: 'linear-gradient(180deg, #2b52eb 0%, #1734b0 100%)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 12px 28px rgba(34, 71, 224, 0.35)',
            }}
          >
            <img
              src={harbourLogoWhite}
              alt="Harbour"
              style={{
                width: 38,
                height: 38,
                objectFit: 'contain',
              }}
            />
          </div>

          <h1
            style={{
              margin: 0,
              fontSize: 24,
              fontWeight: 700,
              letterSpacing: '-0.02em',
              color: 'var(--text-primary)',
            }}
          >
            Harbour
          </h1>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 13,
              color: 'var(--text-secondary)',
              minHeight: 20,
            }}
          >
            {!allDone && !sidecarFailed && <WindowsBootSpinner size={16} dotSize={2.4} />}
            <span>
              {sidecarFailed
                ? 'Engine offline'
                : !sidecarReady
                  ? 'Starting…'
                  : allDone
                    ? 'Ready'
                    : 'Checking platforms…'}
            </span>
          </div>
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

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 36 }}>
          {allDone && (
            <button
              type="button"
              onClick={onRetryAll}
              className="btn-base btn-outline"
              style={{ height: 34, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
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
              style={{ height: 34, padding: '0 18px', fontSize: 12.5, borderRadius: 9999 }}
            >
              <span>{allDone ? 'Continue' : sidecarFailed ? 'Open Cached' : 'Skip'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
