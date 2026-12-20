import { useEffect, useRef } from 'react';
import type { SiteInfo, SiteProbeResult, VpnLocation } from '../../shared/ipc';

export interface VpnPromptSite {
  siteKey: string;
  siteName: string;
}

export interface VpnPromptRequest {
  siteKey?: string;
  siteName?: string;
  sites?: VpnPromptSite[];
  source?: 'checker' | 'manual' | 'error';
  onRetry?: () => void | Promise<void>;
}

export function getPromptSites(request: VpnPromptRequest | null): VpnPromptSite[] {
  if (!request) return [];
  const raw: VpnPromptSite[] = [];
  if (Array.isArray(request.sites) && request.sites.length > 0) {
    raw.push(...request.sites);
  } else if (request.siteKey) {
    raw.push({
      siteKey: request.siteKey,
      siteName: request.siteName || request.siteKey,
    });
  }
  const seen = new Set<string>();
  const out: VpnPromptSite[] = [];
  for (const item of raw) {
    const key = (item.siteKey || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ siteKey: key, siteName: item.siteName || key });
  }
  return out;
}

const VPN_BLOCK_RE = /\b(GEO_BLOCKED|MIRRORS_BLOCKED)\b/;

export function isVpnBlockError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return VPN_BLOCK_RE.test(msg);
}

export function isVpnEligibleProbe(probe: SiteProbeResult | undefined): boolean {
  if (!probe || probe.available) return false;
  return Boolean(
    probe.vpnEligible ||
      probe.status === 'blocked' ||
      probe.status === 'geo_blocked' ||
      probe.status === 'timeout'
  );
}

export function resolveSiteInfo(
  siteKeyOrNameOrUrl: string,
  sites: SiteInfo[]
): { siteKey: string; siteName: string } {
  const raw = (siteKeyOrNameOrUrl || '').trim();
  const low = raw.toLowerCase();
  if (!low) {
    return { siteKey: '', siteName: 'This site' };
  }

  for (const s of sites) {
    if (s.key.toLowerCase() === low || s.name.toLowerCase() === low) {
      return { siteKey: s.key, siteName: s.name };
    }
  }

  try {
    const host = new URL(raw).hostname.toLowerCase();
    for (const s of sites) {
      for (const mirror of s.mirrors ?? []) {
        const m = mirror.toLowerCase();
        if (host === m || host.endsWith(`.${m}`)) {
          return { siteKey: s.key, siteName: s.name };
        }
      }
      for (const pat of s.hostPatterns ?? []) {
        if (host.includes(pat.toLowerCase())) {
          return { siteKey: s.key, siteName: s.name };
        }
      }
    }
  } catch {
    // Not a URL; fall through to substring check
  }

  for (const s of sites) {
    for (const pat of s.hostPatterns ?? []) {
      if (low.includes(pat.toLowerCase())) {
        return { siteKey: s.key, siteName: s.name };
      }
    }
  }

  return { siteKey: low, siteName: raw };
}

export function getLocationCode(region: string, locations: VpnLocation[]): string {
  const target = (region || '').trim().toLowerCase();
  const match = locations.find((loc) => loc.region.toLowerCase() === target);
  return match?.countryCode || (region || 'VPN').toUpperCase();
}

function parseLocationWeight(weight: unknown): number {
  const num = Number(weight);
  return Number.isFinite(num) ? num : 0;
}

export function sortVpnLocations(locations: VpnLocation[]): VpnLocation[] {
  return [...locations].sort((a, b) => {
    const aOpt = a.isOptimal ? 1 : 0;
    const bOpt = b.isOptimal ? 1 : 0;
    if (aOpt !== bOpt) return bOpt - aOpt;
    return parseLocationWeight(b.weight) - parseLocationWeight(a.weight);
  });
}

export function deduplicateLocationsByRegion(locations: VpnLocation[]): VpnLocation[] {
  const seen = new Set<string>();
  const out: VpnLocation[] = [];
  for (const loc of sortVpnLocations(locations)) {
    const key = loc.region.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(loc);
  }
  return out;
}

export function getLocationSignalBars(
  loc: VpnLocation,
  allLocations: VpnLocation[]
): 1 | 2 | 3 | 4 | undefined {
  if (loc.isOptimal) return 4;
  const weight = parseLocationWeight(loc.weight);
  if (weight <= 0) return undefined;

  const weights = allLocations
    .map((item) => parseLocationWeight(item.weight))
    .filter((w) => w > 0);
  if (weights.length <= 1) return 4;

  const minW = Math.min(...weights);
  const maxW = Math.max(...weights);
  if (maxW <= minW) return 4;

  const ratio = (weight - minW) / (maxW - minW);
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.45) return 3;
  if (ratio >= 0.2) return 2;
  return 1;
}

export function buildVpnSelectOptions(
  locations: VpnLocation[],
  fallbackRegion = 'nl'
): Array<{
  value: string;
  label: string;
  badge?: string;
  badgeTone?: 'light' | 'success' | 'info' | 'warning' | 'error';
  signalBars?: 1 | 2 | 3 | 4;
  title?: string;
}> {
  const deduped = deduplicateLocationsByRegion(locations);
  if (deduped.length === 0) {
    const code = (fallbackRegion || 'nl').toUpperCase();
    return [{ value: fallbackRegion || 'nl', label: `${code} · Default` }];
  }
  return deduped.map((loc) => {
    const signalBars = getLocationSignalBars(loc, deduped);
    const weightNum = parseLocationWeight(loc.weight);
    const titleParts = [`${loc.countryCode} · ${loc.name}`];
    if (loc.isOptimal) {
      titleParts.push('Optimal location recommended by VeePN');
    }
    if (weightNum > 0) {
      titleParts.push(`Priority weight: ${weightNum}`);
    }
    return {
      value: loc.region,
      label: `${loc.countryCode} · ${loc.name}`,
      badge: loc.isOptimal ? 'Optimal' : undefined,
      badgeTone: loc.isOptimal ? 'success' : undefined,
      signalBars,
      title: titleParts.join(' · '),
    };
  });
}

export function useAutoVpnPrompt(params: {
  enabled: boolean;
  error: unknown;
  errorSignature: string;
  siteKey: string;
  siteName: string;
  vpnSites: string[];
  onPromptVpn?: (req: VpnPromptRequest) => void;
  onRetry: () => void;
}): void {
  const { enabled, error, errorSignature, siteKey, siteName, vpnSites, onPromptVpn, onRetry } =
    params;
  const promptedSigRef = useRef<string>('');
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;

  useEffect(() => {
    if (!enabled || !onPromptVpn || !siteKey || !isVpnBlockError(error)) {
      return;
    }
    if (vpnSites.includes(siteKey)) {
      return;
    }
    const sig = `${siteKey}:${errorSignature}`;
    if (promptedSigRef.current === sig) {
      return;
    }
    promptedSigRef.current = sig;
    onPromptVpn({
      siteKey,
      siteName: siteName || siteKey,
      onRetry: () => onRetryRef.current(),
    });
  }, [enabled, error, errorSignature, siteKey, siteName, vpnSites, onPromptVpn]);
}
