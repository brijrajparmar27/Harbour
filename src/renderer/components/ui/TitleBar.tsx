import React, { useEffect, useState } from 'react';
import { Copy, Minus, Moon, Shield, Square, Sun, X } from 'lucide-react';
import type { SidecarStatus, VpnState } from '../../../shared/ipc';
import harbourLogoBlue from '../../assets/harbour-logo-blue.png';
import harbourLogoWhite from '../../assets/harbour-logo-white.png';
import { getLocationCode } from '../../utils/vpn';

interface TitleBarProps {
  title: string;
  subtitle?: string;
  sidecar: SidecarStatus | null;
  vpnState?: VpnState | null;
  onDisconnectVpn?: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  activeDownloadsCount: number;
  onOpenDownloads: () => void;
}

export function TitleBar({
  title,
  subtitle,
  sidecar,
  vpnState,
  onDisconnectVpn,
  theme,
  onToggleTheme,
  activeDownloadsCount,
  onOpenDownloads,
}: TitleBarProps): React.ReactElement {
  const isMac = window.api.platform === 'darwin';
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    void window.api.isWindowMaximized().then(setMaximized);
    return window.api.onWindowMaximizedChanged(setMaximized);
  }, []);

  const sidecarState = sidecar?.state ?? 'starting';
  const sidecarPillClass =
    sidecarState === 'ready'
      ? 'pill-success'
      : sidecarState === 'crashed' || sidecarState === 'failed'
        ? 'pill-error'
        : 'pill-warning';

  const sidecarDotColor =
    sidecarState === 'ready'
      ? '#22a06b'
      : sidecarState === 'crashed' || sidecarState === 'failed'
        ? '#e5484d'
        : '#d97706';

  return (
    <header
      className="app-drag"
      style={{
        height: 52,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingLeft: 16,
        paddingRight: 20,
        userSelect: 'none',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        <img
          src={theme === 'dark' ? harbourLogoWhite : harbourLogoBlue}
          alt="Harbour"
          style={{
            width: 24,
            height: 24,
            objectFit: 'contain',
            flexShrink: 0,
          }}
        />
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
          <h1
            style={{
              margin: 0,
              fontSize: 16,
              fontWeight: 700,
              letterSpacing: '-0.02em',
              color: 'var(--text-primary)',
            }}
          >
            {title}
          </h1>
          {subtitle && (
            <span style={{ fontSize: 12.5, color: 'var(--text-secondary)', fontWeight: 500 }}>
              {subtitle}
            </span>
          )}
        </div>
      </div>

      <div className="app-no-drag" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {vpnState && vpnState.sites.length > 0 && vpnState.status !== 'disconnected' && (
          <div
            className={`pill-base ${
              vpnState.status === 'error'
                ? 'pill-error'
                : vpnState.status === 'connecting'
                  ? 'pill-warning'
                  : 'pill-success'
            }`}
            title={`VPN (${vpnState.locationName}${
              typeof vpnState.latencyMs === 'number' ? ` · ${vpnState.latencyMs}ms` : ''
            }): ${vpnState.sites.join(', ')}${vpnState.lastError ? ` — ${vpnState.lastError}` : ''}`}
            style={{
              padding: '3px 4px 3px 10px',
              fontSize: 11.5,
              fontWeight: 600,
              gap: 6,
            }}
          >
            <Shield size={12} />
            <span>
              {vpnState.status === 'connecting'
                ? 'VPN: Connecting…'
                : vpnState.status === 'error'
                  ? 'VPN: Error'
                  : `VPN: ${getLocationCode(vpnState.region, vpnState.locations)} (${vpnState.sites.length} ${vpnState.sites.length === 1 ? 'site' : 'sites'})`}
            </span>
            {onDisconnectVpn && vpnState.status !== 'connecting' && (
              <button
                type="button"
                onClick={onDisconnectVpn}
                className="pill-base pill-error"
                style={{
                  border: '1px solid rgba(229, 72, 77, 0.35)',
                  borderRadius: 9999,
                  padding: '2px 9px',
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: 'pointer',
                  lineHeight: 1.25,
                }}
              >
                Disconnect
              </button>
            )}
          </div>
        )}

        {activeDownloadsCount > 0 && (
          <button
            type="button"
            onClick={onOpenDownloads}
            className="pill-base pill-info"
            style={{
              border: 'none',
              cursor: 'pointer',
              padding: '5px 11px',
              fontSize: 11.5,
              fontWeight: 600,
            }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: 9999,
                backgroundColor: 'var(--pill-info-dot, #3b5bdb)',
              }}
            />
            <span>{activeDownloadsCount} active</span>
          </button>
        )}

        <span
          className={`pill-base ${sidecarPillClass}`}
          title={`Sidecar: ${sidecarState}`}
          style={{ padding: '5px 11px' }}
        >
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: 9999,
              backgroundColor: sidecarDotColor,
            }}
          />
          <span style={{ textTransform: 'capitalize' }}>Engine {sidecarState}</span>
        </span>

        <button
          type="button"
          onClick={onToggleTheme}
          title={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
          aria-label="Toggle theme"
          className="btn-base btn-outline"
          style={{
            width: 34,
            height: 34,
            padding: 0,
            borderRadius: 9999,
          }}
        >
          {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
        </button>

        {!isMac && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginLeft: 6 }}>
            <button
              type="button"
              aria-label="Minimize"
              onClick={() => void window.api.minimizeWindow()}
              className="btn-base btn-ghost"
              style={{ width: 30, height: 30, padding: 0, borderRadius: 8 }}
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              aria-label={maximized ? 'Restore' : 'Maximize'}
              onClick={() => void window.api.toggleMaximizeWindow()}
              className="btn-base btn-ghost"
              style={{ width: 30, height: 30, padding: 0, borderRadius: 8 }}
            >
              {maximized ? <Copy size={12} /> : <Square size={12} />}
            </button>
            <button
              type="button"
              aria-label="Close"
              onClick={() => void window.api.closeWindow()}
              className="btn-base btn-ghost"
              style={{ width: 30, height: 30, padding: 0, borderRadius: 8 }}
            >
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
