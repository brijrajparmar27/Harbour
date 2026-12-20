import type { VpnConnectionStatus, VpnLocation, VpnState } from '../../shared/ipc';

export type { VpnConnectionStatus, VpnLocation, VpnState };

export interface VpnLocationsResponse {
  categories: Array<{ id: string; name: string }>;
  countries: Array<{ id: string; name: string; code: string }>;
  locations: VpnLocation[];
  items: Array<{ id: string; type: number; items: unknown[] }>;
}

export interface VpnServerConfig {
  username: string;
  password: string;
  region: string;
  regionName: string;
  regionDescription: string;
  protocol: 'http' | 'https';
  port: number;
  rpz_port: number;
  addresses: string[];
}

export interface VpnActiveProxy {
  protocol: 'http' | 'https';
  host: string;
  port: number;
  username: string;
  password: string;
  proxyUrl: string;
  latencyMs?: number | null;
}

export interface VpnProbeResult {
  ok: boolean;
  probe?: string;
  status?: number;
  latencyMs?: number;
  error?: string;
}

export interface VpnPersistedConfig {
  region: string;
  sites: string[];
}
