import { app, session } from 'electron';
import type { VpnProxyConfig } from '../../shared/ws-protocol';
import {
  clearSiteCfClearance,
  getOrCreateVpnUdid,
  getVpnConfig,
  setVpnConfig,
} from '../db/repositories';
import type { SidecarSupervisor } from '../sidecar/supervisor';
import { siteRegistry } from '../sites/site-registry';
import type {
  VpnActiveProxy,
  VpnLocation,
  VpnPersistedConfig,
  VpnProbeResult,
  VpnServerConfig,
  VpnState,
} from './types';
import {
  buildProxyUrl,
  FALLBACK_FREE_LOCATIONS,
  sortLocationsByPriority,
  VeePnClient,
} from './veepn-client';
import { formatErrorDetails, logVpn } from './vpn-logger';

const CF_PARTITION = 'persist:cf';
const RECOVERY_COOLDOWN_MS = 5_000;

export interface VpnManagerOptions {
  supervisor?: SidecarSupervisor;
  client?: VeePnClient;
  probeProxy?: (proxyUrl: string) => Promise<VpnProbeResult>;
  replaySyncConfig?: () => Promise<void>;
  clearSiteSessionCf?: (siteKeys: string[]) => Promise<void>;
  loadConfig?: () => VpnPersistedConfig;
  saveConfig?: (config: VpnPersistedConfig) => void;
  onStateChange?: (state: VpnState) => void;
}

function canonicalizeSiteKey(rawKey: string): string {
  const trimmed = (rawKey || '').trim().toLowerCase();
  if (!trimmed) return '';
  return siteRegistry.siteKeyFromName(trimmed) || trimmed;
}

async function defaultClearCfCookies(siteKeys: string[]): Promise<void> {
  if (!siteKeys.length) return;
  try {
    clearSiteCfClearance(siteKeys);
  } catch {
    // Ignore when DB is not initialized (e.g. unit tests)
  }

  try {
    if (!app || typeof app.isReady !== 'function' || !app.isReady()) {
      return;
    }
    const cfSession = session.fromPartition(CF_PARTITION);
    const existing = await cfSession.cookies.get({ name: 'cf_clearance' });
    const targetSet = new Set(siteKeys.map(canonicalizeSiteKey).filter(Boolean));
    for (const cookie of existing) {
      const domain = (cookie.domain ?? '').toLowerCase().replace(/^\./, '');
      if (!domain) continue;
      const matchedKey = siteRegistry.siteKeyFromHost(domain);
      if (siteRegistry.get(matchedKey) && targetSet.has(matchedKey)) {
        const protocol = cookie.secure ? 'https' : 'http';
        await cfSession.cookies.remove(`${protocol}://${domain}${cookie.path || '/'}`, cookie.name);
      }
    }
  } catch {
    // Ignore Electron cookie cleanup errors
  }
}

export class VpnManager {
  private readonly client: VeePnClient;
  private readonly probeProxy: (proxyUrl: string) => Promise<VpnProbeResult>;
  private readonly replaySyncConfig: () => Promise<void>;
  private readonly clearSiteSessionCf: (siteKeys: string[]) => Promise<void>;
  private readonly saveConfig: (config: VpnPersistedConfig) => void;
  private onStateChange?: (state: VpnState) => void;

  private state: VpnState;
  private activeProxy: VpnActiveProxy | null = null;
  private hasFetchedRemoteLocations = false;
  private lastRecoveryAt = 0;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: VpnManagerOptions = {}) {
    this.client = options.client ?? new VeePnClient({ getUdid: getOrCreateVpnUdid });
    this.probeProxy =
      options.probeProxy ??
      (async (proxyUrl: string) => {
        if (!options.supervisor) {
          throw new Error('SidecarSupervisor is required to probe VPN proxies');
        }
        return options.supervisor
          .getWsClient()
          .sendCommand<VpnProbeResult>({ cmd: 'vpn.probe', proxyUrl, timeout: 6.0 }, 22_000);
      });
    this.replaySyncConfig =
      options.replaySyncConfig ??
      (async () => {
        if (options.supervisor) {
          await options.supervisor.replaySyncConfig();
        }
      });
    this.clearSiteSessionCf = options.clearSiteSessionCf ?? defaultClearCfCookies;
    this.saveConfig =
      options.saveConfig ??
      ((cfg: VpnPersistedConfig) => {
        try {
          setVpnConfig(cfg);
        } catch {
          // Ignore when DB is not initialized
        }
      });
    this.onStateChange = options.onStateChange;

    let initialRegion = 'nl';
    try {
      const persisted = (options.loadConfig ?? getVpnConfig)();
      if (persisted?.region) {
        initialRegion = persisted.region;
      }
    } catch {
      initialRegion = 'nl';
    }

    const seedLocations = sortLocationsByPriority(
      FALLBACK_FREE_LOCATIONS.map((loc) => ({
        ...loc,
        phrases: [...loc.phrases],
      }))
    );

    // Always start disconnected with empty session sites so traffic stays direct by default.
    this.state = {
      status: 'disconnected',
      region: initialRegion,
      locationName: this.resolveLocationName(initialRegion, seedLocations),
      activeServerIp: null,
      proxyUrl: '',
      sites: [],
      locations: seedLocations,
      lastError: null,
      latencyMs: null,
    };
  }

  setOnStateChange(cb: (state: VpnState) => void): void {
    this.onStateChange = cb;
  }

  getState(): VpnState {
    return {
      ...this.state,
      sites: [...this.state.sites],
      locations: this.state.locations.map((loc) => ({ ...loc, phrases: [...loc.phrases] })),
    };
  }

  isSiteEnabled(siteKey: string): boolean {
    if (this.state.status !== 'connected' || !this.state.proxyUrl) {
      return false;
    }
    const canonical = canonicalizeSiteKey(siteKey);
    return Boolean(canonical && this.state.sites.includes(canonical));
  }

  getProxyForSite(siteKey: string): VpnActiveProxy | null {
    if (!this.isSiteEnabled(siteKey) || !this.activeProxy) {
      return null;
    }
    return { ...this.activeProxy };
  }

  getSyncConfig(): VpnProxyConfig {
    if (
      this.state.status === 'connected' &&
      this.state.proxyUrl &&
      this.state.sites.length > 0
    ) {
      return {
        enabled: true,
        proxyUrl: this.state.proxyUrl,
        sites: [...this.state.sites],
      };
    }
    return {
      enabled: false,
      proxyUrl: '',
      sites: [],
    };
  }

  async getLocations(forceRefresh = false): Promise<VpnLocation[]> {
    if (!forceRefresh && this.hasFetchedRemoteLocations && this.state.locations.length > 0) {
      return this.state.locations.map((loc) => ({ ...loc, phrases: [...loc.phrases] }));
    }
    const locations = await this.client.getLocations();
    this.hasFetchedRemoteLocations = true;
    this.state = {
      ...this.state,
      locations,
      locationName: this.resolveLocationName(this.state.region, locations),
    };
    this.emitState();
    return this.state.locations.map((loc) => ({ ...loc, phrases: [...loc.phrases] }));
  }

  connect(region?: string, addSiteKey?: string): Promise<VpnState> {
    return this.runExclusive(() =>
      this.connectImpl(region, addSiteKey ? [addSiteKey] : undefined)
    );
  }

  enableForSite(siteKey: string, region?: string): Promise<VpnState> {
    return this.enableForSites([siteKey], region);
  }

  enableForSites(siteKeys: string[], region?: string): Promise<VpnState> {
    const canonicalList = Array.from(
      new Set(siteKeys.map(canonicalizeSiteKey).filter(Boolean))
    );
    if (canonicalList.length === 0) {
      return Promise.reject(new Error('Invalid siteKey for VPN'));
    }

    return this.runExclusive(async () => {
      const targetRegion = (region || this.state.region || 'nl').trim().toLowerCase() || 'nl';
      if (
        this.state.status === 'connected' &&
        this.state.proxyUrl &&
        targetRegion === this.state.region
      ) {
        const added = canonicalList.filter((key) => !this.state.sites.includes(key));
        if (added.length > 0) {
          this.state = {
            ...this.state,
            sites: [...this.state.sites, ...added],
          };
          logVpn('info', 'Added sites to active VPN tunnel', {
            added,
            region: this.state.region,
            activeSites: this.state.sites,
          });
          await this.clearSiteSessionCf(added);
          await this.replaySyncConfig();
          this.emitState();
        }
        return this.getState();
      }
      return this.connectImpl(targetRegion, canonicalList);
    });
  }

  disableForSite(siteKey: string): Promise<VpnState> {
    const canonical = canonicalizeSiteKey(siteKey);
    return this.runExclusive(async () => {
      if (!canonical || !this.state.sites.includes(canonical)) {
        return this.getState();
      }

      const nextSites = this.state.sites.filter((s) => s !== canonical);
      await this.clearSiteSessionCf([canonical]);

      if (nextSites.length === 0) {
        this.activeProxy = null;
        this.state = {
          ...this.state,
          status: 'disconnected',
          activeServerIp: null,
          proxyUrl: '',
          sites: [],
          lastError: null,
          latencyMs: null,
        };
      } else {
        this.state = {
          ...this.state,
          sites: nextSites,
        };
      }

      await this.replaySyncConfig();
      this.emitState();
      logVpn('info', 'Disabled VPN for site', {
        siteKey: canonical,
        remainingSites: this.state.sites,
        status: this.state.status,
      });
      return this.getState();
    });
  }

  disconnect(): Promise<VpnState> {
    return this.runExclusive(async () => {
      const previousSites = [...this.state.sites];
      const previousHost = this.state.activeServerIp;
      this.activeProxy = null;
      this.state = {
        ...this.state,
        status: 'disconnected',
        activeServerIp: null,
        proxyUrl: '',
        sites: [],
        lastError: null,
        latencyMs: null,
      };
      if (previousSites.length > 0) {
        await this.clearSiteSessionCf(previousSites);
      }
      await this.replaySyncConfig();
      this.emitState();
      logVpn('info', 'Disconnected VPN', {
        previousSites,
        previousHost,
      });
      return this.getState();
    });
  }

  handleProxyError(event: { status: number; message: string }): Promise<void> {
    return this.runExclusive(async () => {
      logVpn('warn', 'Received vpn.proxy_error event', {
        status: event.status,
        message: event.message,
        currentStatus: this.state.status,
        region: this.state.region,
        activeHost: this.state.activeServerIp,
        sites: this.state.sites,
      });

      if (this.state.status !== 'connected' || this.state.sites.length === 0) {
        logVpn('info', 'Ignoring vpn.proxy_error because VPN is not connected');
        return;
      }
      const elapsedSinceRecovery = Date.now() - this.lastRecoveryAt;
      if (elapsedSinceRecovery < RECOVERY_COOLDOWN_MS) {
        logVpn('info', 'Skipping vpn.proxy_error recovery due to cooldown', {
          elapsedMs: elapsedSinceRecovery,
          cooldownMs: RECOVERY_COOLDOWN_MS,
        });
        return;
      }

      try {
        if (event.status === 407) {
          this.client.clearToken();
        }
        await this.client.launch();
        const servers = await this.client.getServers(this.state.region, 0);
        const excludeIp = event.status === 0 ? this.state.activeServerIp : null;
        const selected = await this.selectReachableServer(servers, excludeIp);
        if (!selected) {
          throw new Error(event.message || 'VPN proxy node unreachable after refresh');
        }

        this.activeProxy = selected;
        this.lastRecoveryAt = Date.now();
        this.state = {
          ...this.state,
          status: 'connected',
          activeServerIp: selected.host,
          proxyUrl: selected.proxyUrl,
          lastError: null,
          latencyMs: selected.latencyMs ?? null,
        };
        await this.clearSiteSessionCf(this.state.sites);
        await this.replaySyncConfig();
        this.emitState();
        logVpn('info', 'VPN proxy error recovery succeeded', {
          region: this.state.region,
          newHost: selected.host,
          port: selected.port,
          latencyMs: selected.latencyMs ?? null,
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : event.message || 'VPN proxy connection failed';
        logVpn('error', 'VPN proxy error recovery failed', {
          region: this.state.region,
          previousHost: this.state.activeServerIp,
          error: formatErrorDetails(err),
        });
        this.activeProxy = null;
        this.state = {
          ...this.state,
          status: 'error',
          activeServerIp: null,
          proxyUrl: '',
          lastError: message,
          latencyMs: null,
        };
        try {
          await this.replaySyncConfig();
        } catch (syncErr) {
          logVpn('warn', 'Failed to sync disconnected VPN state after recovery failure', {
            error: formatErrorDetails(syncErr),
          });
        }
        this.emitState();
      }
    });
  }

  private async connectImpl(region?: string, addSiteKeys?: string[]): Promise<VpnState> {
    const targetRegion = (region || this.state.region || 'nl').trim().toLowerCase() || 'nl';
    const canonicalAdds = Array.from(
      new Set((addSiteKeys ?? []).map(canonicalizeSiteKey).filter(Boolean))
    );
    const wasConnected = this.state.status === 'connected' && Boolean(this.state.proxyUrl);

    logVpn('info', 'Starting VPN connection', {
      targetRegion,
      addSites: canonicalAdds,
      existingSites: this.state.sites,
      wasConnected,
    });

    this.saveConfig({ region: targetRegion, sites: [] });

    if (!this.hasFetchedRemoteLocations) {
      try {
        const fetched = await this.client.getLocations();
        this.hasFetchedRemoteLocations = true;
        this.state = { ...this.state, locations: fetched };
      } catch (err) {
        logVpn('warn', 'Location refresh during connect failed; keeping seed list', {
          error: formatErrorDetails(err),
        });
      }
    }

    this.state = {
      ...this.state,
      status: 'connecting',
      region: targetRegion,
      locationName: this.resolveLocationName(targetRegion, this.state.locations),
      lastError: null,
    };
    this.emitState();

    try {
      await this.client.launch();
      const servers = await this.client.getServers(targetRegion, 0);
      if (servers.length === 0) {
        throw new Error(`No VPN servers returned for region '${targetRegion}'`);
      }

      const selected = await this.selectReachableServer(servers, null);
      if (!selected) {
        throw new Error(`No reachable VPN proxy nodes found for region '${targetRegion}'`);
      }

      const nextSites =
        canonicalAdds.length > 0
          ? Array.from(new Set([...this.state.sites, ...canonicalAdds]))
          : [...this.state.sites];

      this.activeProxy = selected;
      this.state = {
        ...this.state,
        status: 'connected',
        region: targetRegion,
        locationName: this.resolveLocationName(targetRegion, this.state.locations),
        activeServerIp: selected.host,
        proxyUrl: selected.proxyUrl,
        sites: nextSites,
        lastError: null,
        latencyMs: selected.latencyMs ?? null,
      };

      if (nextSites.length > 0) {
        await this.clearSiteSessionCf(nextSites);
      }
      await this.replaySyncConfig();
      this.emitState();
      logVpn('info', 'VPN connected', {
        region: targetRegion,
        host: selected.host,
        port: selected.port,
        protocol: selected.protocol,
        latencyMs: selected.latencyMs ?? null,
        sites: nextSites,
      });
      return this.getState();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logVpn('error', 'VPN connection failed', {
        targetRegion,
        addSites: canonicalAdds,
        error: formatErrorDetails(err),
      });
      this.activeProxy = null;
      this.state = {
        ...this.state,
        status: 'error',
        activeServerIp: null,
        proxyUrl: '',
        lastError: message,
        latencyMs: null,
      };
      if (wasConnected) {
        try {
          await this.replaySyncConfig();
        } catch (syncErr) {
          logVpn('warn', 'Failed to clear VPN config in sidecar after connect error', {
            error: formatErrorDetails(syncErr),
          });
        }
      }
      this.emitState();
      throw err instanceof Error ? err : new Error(message);
    }
  }

  private async selectReachableServer(
    servers: VpnServerConfig[],
    preferDifferentFromIp: string | null
  ): Promise<VpnActiveProxy | null> {
    const candidates: VpnActiveProxy[] = [];
    for (const server of servers) {
      const protocol = server.protocol === 'http' ? 'http' : 'https';
      const port = Number.isFinite(server.port) && server.port > 0 ? server.port : 443;
      for (const rawAddr of server.addresses) {
        const host = String(rawAddr || '').trim();
        if (!host) continue;
        candidates.push({
          protocol,
          host,
          port,
          username: server.username,
          password: server.password,
          proxyUrl: buildProxyUrl(server, host),
        });
      }
    }

    if (preferDifferentFromIp) {
      candidates.sort((a, b) => {
        const aSame = a.host === preferDifferentFromIp ? 1 : 0;
        const bSame = b.host === preferDifferentFromIp ? 1 : 0;
        return aSame - bSame;
      });
    }

    logVpn('info', 'Probing VPN proxy candidates', {
      candidateCount: candidates.length,
      excludedIp: preferDifferentFromIp,
    });

    let bestReachable: VpnActiveProxy | null = null;
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      try {
        const probe = await this.probeProxy(candidate.proxyUrl);
        if (probe?.ok) {
          const latencyMs = typeof probe.latencyMs === 'number' ? probe.latencyMs : null;
          logVpn('info', 'VPN proxy candidate reachable', {
            attempt: `${idx + 1}/${candidates.length}`,
            host: candidate.host,
            port: candidate.port,
            protocol: candidate.protocol,
            probeUrl: probe.probe,
            latencyMs,
          });
          const resolved: VpnActiveProxy = {
            ...candidate,
            latencyMs,
          };
          if (
            !bestReachable ||
            (latencyMs !== null &&
              (bestReachable.latencyMs == null || latencyMs < bestReachable.latencyMs))
          ) {
            bestReachable = resolved;
          }
          // Return immediately if fast enough; otherwise compare up to the first 3 candidates.
          if ((latencyMs !== null && latencyMs <= 1200) || idx >= 2) {
            return bestReachable;
          }
          continue;
        }
        logVpn('warn', 'VPN proxy candidate probe returned not-ok', {
          attempt: `${idx + 1}/${candidates.length}`,
          host: candidate.host,
          port: candidate.port,
          protocol: candidate.protocol,
          status: probe?.status ?? null,
          probeUrl: probe?.probe ?? null,
          error: probe?.error ?? 'probe.ok=false',
        });
      } catch (err) {
        logVpn('warn', 'VPN proxy candidate probe threw exception', {
          attempt: `${idx + 1}/${candidates.length}`,
          host: candidate.host,
          port: candidate.port,
          protocol: candidate.protocol,
          error: formatErrorDetails(err),
        });
      }
    }

    if (bestReachable) {
      return bestReachable;
    }

    logVpn('error', 'All VPN proxy candidates failed connectivity probes', {
      candidateCount: candidates.length,
    });
    return null;
  }

  private resolveLocationName(region: string, locations: VpnLocation[]): string {
    const target = region.trim().toLowerCase();
    const match = locations.find((loc) => loc.region.toLowerCase() === target);
    return match?.name || region.toUpperCase();
  }

  private emitState(): void {
    this.onStateChange?.(this.getState());
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}
