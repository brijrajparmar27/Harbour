import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Globe, ShieldAlert, X } from 'lucide-react';
import type { VpnLocation, VpnState } from '../../shared/ipc';
import {
  buildVpnSelectOptions,
  getPromptSites,
  type VpnPromptRequest,
} from '../utils/vpn';
import { Select } from './ui/Select';
import { WindowsBootSpinner } from './WindowsBootSpinner';

interface VpnPromptModalProps {
  request: VpnPromptRequest | null;
  vpnState: VpnState | null;
  onClose: () => void;
  onConnected: (siteKeys: string[], nextState: VpnState) => void | Promise<void>;
}

export function VpnPromptModal({
  request,
  vpnState,
  onClose,
  onConnected,
}: VpnPromptModalProps): React.ReactElement | null {
  const [locations, setLocations] = useState<VpnLocation[]>(() => vpnState?.locations ?? []);
  const [region, setRegion] = useState<string>(vpnState?.region || 'nl');
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latestVpnStateRef = useRef(vpnState);
  latestVpnStateRef.current = vpnState;

  // Reset modal interaction state only when a new prompt request arrives (never on vpnState emits mid-connect).
  useEffect(() => {
    if (!request) return;
    const currentVpn = latestVpnStateRef.current;
    setConnecting(false);
    setError(null);
    const seedLocs = currentVpn?.locations ?? [];
    if (seedLocs.length > 0) {
      setLocations(seedLocs);
    }
    const optimalLoc = seedLocs.find((loc) => loc.isOptimal);
    setRegion(currentVpn?.region || optimalLoc?.region || 'nl');

    let cancelled = false;
    void window.api
      .getVpnLocations()
      .then((fetched) => {
        if (cancelled || !Array.isArray(fetched) || fetched.length === 0) return;
        setLocations(fetched);
      })
      .catch(() => {
        // Keep seeded locations from vpnState
      });

    return () => {
      cancelled = true;
    };
  }, [request]);

  // Keep locations list in sync when background refresh completes without resetting connecting/region.
  useEffect(() => {
    if (!request || !vpnState?.locations || vpnState.locations.length === 0) return;
    setLocations(vpnState.locations);
  }, [request, vpnState?.locations]);

  useEffect(() => {
    if (!request) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !connecting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [request, connecting, onClose]);

  const locationOptions = useMemo(
    () => buildVpnSelectOptions(locations, region),
    [locations, region]
  );

  useEffect(() => {
    if (locationOptions.length === 0) return;
    if (!locationOptions.some((opt) => opt.value === region)) {
      setRegion(locationOptions[0].value);
    }
  }, [locationOptions, region]);

  const promptSites = useMemo(() => getPromptSites(request), [request]);

  if (!request || promptSites.length === 0) return null;

  const isMulti = promptSites.length > 1;
  const siteNamesSummary =
    promptSites.length === 2
      ? `${promptSites[0].siteName} and ${promptSites[1].siteName}`
      : promptSites.length > 2
        ? `${promptSites
            .slice(0, -1)
            .map((s) => s.siteName)
            .join(', ')}, and ${promptSites[promptSites.length - 1].siteName}`
        : promptSites[0].siteName;

  const handleConnect = async () => {
    if (connecting) return;
    const siteKeys = promptSites.map((s) => s.siteKey);
    setConnecting(true);
    setError(null);
    try {
      const nextState = await window.api.connectVpnSites({
        siteKeys,
        region,
      });
      await onConnected(siteKeys, nextState);
      await request.onRetry?.();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="vpn-prompt-title"
      onClick={() => {
        if (!connecting) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 'var(--z-modal)' as unknown as number,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        backgroundColor: 'rgba(6, 8, 14, 0.56)',
        animation: 'harbour-backdrop-in 180ms ease-out both',
      }}
    >
      <div
        className="modal-surface smooth-corners app-no-drag"
        onClick={(e) => e.stopPropagation()}
        style={{
          position: 'relative',
          width: '100%',
          maxWidth: 480,
          padding: '28px 26px 24px',
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
          animation: 'harbour-modal-in 240ms cubic-bezier(0.16, 1, 0.3, 1) both',
        }}
      >
        <button
          type="button"
          aria-label="Close"
          disabled={connecting}
          onClick={onClose}
          style={{
            position: 'absolute',
            top: 16,
            right: 16,
            width: 30,
            height: 30,
            borderRadius: 9999,
            border: '1px solid var(--border-hairline)',
            background: 'transparent',
            color: 'var(--text-muted)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: connecting ? 'not-allowed' : 'pointer',
          }}
        >
          <X size={14} />
        </button>

        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, paddingRight: 24 }}>
          <div
            className="pill-warning"
            style={{
              width: 38,
              height: 38,
              borderRadius: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <ShieldAlert size={19} />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <h2
              id="vpn-prompt-title"
              style={{
                margin: 0,
                fontSize: 16.5,
                fontWeight: 700,
                lineHeight: 1.35,
                color: 'var(--text-primary)',
              }}
            >
              {isMulti
                ? `${promptSites.length} websites appear geo-blocked`
                : `${promptSites[0].siteName} appears blocked on your network`}
            </h2>
            <p
              style={{
                margin: 0,
                fontSize: 13.5,
                lineHeight: 1.5,
                color: 'var(--text-secondary)',
              }}
            >
              {isMulti
                ? `${siteNamesSummary} appear geo-blocked or unreachable. Unblock all remaining blocked websites using Harbour's built-in VPN? Other websites stay direct.`
                : `Connect through Harbour's built-in VPN proxy for ${promptSites[0].siteName} only? Other sites will stay direct.`}
            </p>
          </div>
        </div>

        {isMulti && (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 6,
              padding: '10px 12px',
              borderRadius: 12,
              backgroundColor: 'var(--surface-inset)',
              border: '1px solid var(--border-hairline)',
              maxHeight: 112,
              overflowY: 'auto',
            }}
          >
            {promptSites.map((s) => (
              <span
                key={s.siteKey}
                className="pill-base pill-warning"
                style={{ padding: '3px 10px', fontSize: 11.5, fontWeight: 600 }}
              >
                {s.siteName}
              </span>
            ))}
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span
            style={{
              fontSize: 12.5,
              fontWeight: 600,
              color: 'var(--text-secondary)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Globe size={13} />
            <span>VPN Proxy Server</span>
          </span>
          <Select
            fullWidth
            ariaLabel="VPN Region"
            value={region}
            onChange={setRegion}
            options={locationOptions}
          />
        </div>

        {error && (
          <div
            className="pill-base pill-error"
            style={{
              borderRadius: 12,
              padding: '8px 12px',
              fontSize: 12.5,
              whiteSpace: 'normal',
              lineHeight: 1.4,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <span>{error}</span>
            <button
              type="button"
              onClick={() => void window.api.openVpnLog()}
              className="btn-base btn-outline"
              style={{
                height: 26,
                padding: '0 10px',
                fontSize: 11.5,
                borderRadius: 9999,
                flexShrink: 0,
              }}
            >
              View Log
            </button>
          </div>
        )}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 10,
            marginTop: 2,
          }}
        >
          <button
            type="button"
            disabled={connecting}
            onClick={onClose}
            className="btn-base btn-outline"
            style={{ height: 38, padding: '0 16px', fontSize: 13, borderRadius: 9999 }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={connecting}
            onClick={() => void handleConnect()}
            className="btn-base btn-primary"
            style={{ height: 38, padding: '0 18px', fontSize: 13, borderRadius: 9999 }}
          >
            {connecting ? (
              <>
                <WindowsBootSpinner
                  size={13}
                  dotSize={2}
                  color="var(--spinner-on-primary, #60a5fa)"
                />
                <span>Connecting…</span>
              </>
            ) : (
              <span>
                {isMulti
                  ? `Unblock All via VPN (${promptSites.length})`
                  : 'Connect VPN & Retry'}
              </span>
            )}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
