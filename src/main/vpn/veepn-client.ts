import { getOrCreateVpnUdid } from '../db/repositories';
import type { VpnLocation, VpnLocationsResponse, VpnServerConfig } from './types';
import { formatErrorDetails, logVpn } from './vpn-logger';

const PRIMARY_FREE_API_BASE = 'https://antpeak.com';
const RESERVE_BUCKET_DEFAULT = 'https://s3-oregon-1.s3-us-west-2.amazonaws.com/api.json';
const RESERVE_BUCKET_FALLBACK = 'https://proigor.com/payload.json';

const DEFAULT_TIMEOUT_MS = 20_000;
const HEALTH_CHECK_TIMEOUT_MS = 12_000;
const SERVER_LIST_TIMEOUT_MS = 25_000;
const DOMAIN_CACHE_TTL_MS = 2 * 60 * 60 * 1000;

const CHROME_PLATFORM_VERSION =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const FALLBACK_FREE_LOCATIONS: VpnLocation[] = [
  {
    id: '2.1',
    name: 'Paris',
    phrases: ['Paris', 'France', 'FR'],
    region: 'fr-prs',
    countryCode: 'FR',
    type: 0,
    proxyType: 0,
    icon_status: 0,
    icon_name: 'fr',
    weight: '9880',
  },
  {
    id: '2.24',
    name: 'Amsterdam',
    phrases: ['Amsterdam', 'Netherlands', 'NL'],
    region: 'nl',
    countryCode: 'NL',
    type: 0,
    proxyType: 0,
    icon_status: 0,
    icon_name: 'nl',
    weight: '9750',
  },
  {
    id: '2.51',
    name: 'Saint Petersburg',
    phrases: ['Saint Petersburg', 'Russia', 'RU'],
    region: 'ru-spb',
    countryCode: 'RU',
    type: 0,
    proxyType: 0,
    icon_status: 0,
    icon_name: 'ru',
    weight: '9690',
  },
  {
    id: '2.10',
    name: 'Singapore',
    phrases: ['Singapore', 'SG'],
    region: 'sg',
    countryCode: 'SG',
    type: 0,
    proxyType: 0,
    icon_status: 0,
    icon_name: 'sg',
    weight: '9670',
  },
  {
    id: '2.5',
    name: 'London',
    phrases: ['London', 'United Kingdom', 'GB', 'UK'],
    region: 'gb-lnd',
    countryCode: 'GB',
    type: 0,
    proxyType: 0,
    icon_status: 0,
    icon_name: 'gb',
    weight: '9650',
  },
  {
    id: '2.36',
    name: 'Virginia',
    phrases: ['Virginia', 'United States', 'US'],
    region: 'us-va',
    countryCode: 'US',
    type: 0,
    proxyType: 0,
    icon_status: 0,
    icon_name: 'us',
    weight: '9630',
  },
  {
    id: '2.97',
    name: 'Oregon',
    phrases: ['Oregon', 'United States', 'US'],
    region: 'us-or',
    countryCode: 'US',
    type: 0,
    proxyType: 0,
    icon_status: 0,
    icon_name: 'us',
    weight: '9620',
  },
];

function parseLocationWeight(weight: unknown): number {
  const num = Number(weight);
  return Number.isFinite(num) ? num : 0;
}

export function sortLocationsByPriority(locations: VpnLocation[]): VpnLocation[] {
  return [...locations].sort((a, b) => {
    const aOpt = a.isOptimal ? 1 : 0;
    const bOpt = b.isOptimal ? 1 : 0;
    if (aOpt !== bOpt) return bOpt - aOpt;
    return parseLocationWeight(b.weight) - parseLocationWeight(a.weight);
  });
}

interface ReserveBucketPayload {
  free?: unknown;
  domains?: {
    free?: unknown;
  };
}

class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

function normalizeHttpsOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' && parsed.origin === trimmed) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

function shuffleArray<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function isRussianTimeZone(tz: string): boolean {
  return (
    tz.startsWith('Europe/Moscow') ||
    tz.startsWith('Europe/Kaliningrad') ||
    tz.startsWith('Europe/Samara') ||
    tz.startsWith('Europe/Volgograd') ||
    tz.startsWith('Europe/Astrakhan') ||
    tz.startsWith('Europe/Saratov') ||
    tz.startsWith('Europe/Ulyanovsk') ||
    tz.startsWith('Europe/Kirov') ||
    tz.startsWith('Asia/Yekaterinburg') ||
    tz.startsWith('Asia/Omsk') ||
    tz.startsWith('Asia/Novosibirsk') ||
    tz.startsWith('Asia/Barnaul') ||
    tz.startsWith('Asia/Tomsk') ||
    tz.startsWith('Asia/Novokuznetsk') ||
    tz.startsWith('Asia/Krasnoyarsk') ||
    tz.startsWith('Asia/Irkutsk') ||
    tz.startsWith('Asia/Chita') ||
    tz.startsWith('Asia/Yakutsk') ||
    tz.startsWith('Asia/Khandyga') ||
    tz.startsWith('Asia/Vladivostok') ||
    tz.startsWith('Asia/Ust-Nera') ||
    tz.startsWith('Asia/Magadan') ||
    tz.startsWith('Asia/Sakhalin') ||
    tz.startsWith('Asia/Srednekolymsk') ||
    tz.startsWith('Asia/Kamchatka') ||
    tz.startsWith('Asia/Anadyr')
  );
}

function unwrapApiEnvelope<T>(body: unknown, url?: string): T {
  if (body && typeof body === 'object' && 'success' in body && 'data' in body) {
    const envelope = body as { success?: unknown; data?: unknown; message?: unknown };
    if (envelope.success === false) {
      const msg = String(envelope.message || 'VeePN API returned success=false');
      logVpn('warn', 'VeePN API returned success=false', { url, message: msg });
      throw new Error(msg);
    }
    return envelope.data as T;
  }
  return body as T;
}

export function buildProxyUrl(server: VpnServerConfig, address: string): string {
  const protocol = server.protocol === 'http' ? 'http' : 'https';
  const port = Number.isFinite(server.port) && server.port > 0 ? server.port : 443;
  const host = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address;
  return `${protocol}://${encodeURIComponent(server.username)}:${encodeURIComponent(server.password)}@${host}:${port}`;
}

export interface VeePnClientOptions {
  getUdid?: () => string;
  fetchFn?: typeof fetch;
}

export class VeePnClient {
  private readonly getUdid: () => string;
  private readonly fetchFn: typeof fetch;
  private activeBaseUrl: string | null = null;
  private baseUrlExpiresAt = 0;
  private accessToken: string | null = null;

  constructor(options: VeePnClientOptions = {}) {
    this.getUdid = options.getUdid ?? getOrCreateVpnUdid;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  clearToken(): void {
    this.accessToken = null;
  }

  clearDomainCache(): void {
    this.activeBaseUrl = null;
    this.baseUrlExpiresAt = 0;
  }

  private async fetchJson<T>(
    url: string,
    init: {
      method?: 'GET' | 'POST';
      body?: unknown;
      auth?: boolean;
      timeoutMs?: number;
    } = {}
  ): Promise<T> {
    const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      };
      if (init.auth && this.accessToken) {
        headers.Authorization = `Bearer ${this.accessToken}`;
      }

      const response = await this.fetchFn(url, {
        method: init.method ?? 'GET',
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });

      const text = await response.text();
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }

      if (!response.ok) {
        const snippet = text ? text.replace(/\s+/g, ' ').slice(0, 300) : '';
        logVpn('warn', 'VeePN HTTP error response', {
          method: init.method ?? 'GET',
          url,
          status: response.status,
          body: snippet || '(empty)',
        });
        throw new HttpStatusError(
          response.status,
          `VeePN HTTP ${response.status} from ${url}${snippet ? `: ${snippet}` : ''}`
        );
      }

      return unwrapApiEnvelope<T>(parsed, url);
    } catch (err) {
      const normalizedErr =
        timedOut && err instanceof Error && err.name === 'AbortError'
          ? new Error(`VeePN request timed out after ${timeoutMs}ms: ${url}`)
          : err;
      if (!(normalizedErr instanceof HttpStatusError)) {
        logVpn('warn', 'VeePN request failed', {
          method: init.method ?? 'GET',
          url,
          timeoutMs,
          error: formatErrorDetails(normalizedErr),
        });
      }
      throw normalizedErr;
    } finally {
      clearTimeout(timer);
    }
  }

  private async isApiHealthy(baseOrigin: string): Promise<boolean> {
    try {
      const data = await this.fetchJson<{ message?: string }>(
        `${baseOrigin}/v3/available/`,
        { method: 'GET', timeoutMs: HEALTH_CHECK_TIMEOUT_MS }
      );
      const ok = String(data?.message || '').trim().toUpperCase() === 'OK';
      if (!ok) {
        logVpn('warn', 'VeePN health check returned unexpected payload', {
          origin: baseOrigin,
          message: data?.message ?? null,
        });
      }
      return ok;
    } catch (err) {
      logVpn('warn', 'VeePN health check failed', {
        origin: baseOrigin,
        error: formatErrorDetails(err),
      });
      return false;
    }
  }

  private async fetchReserveCandidates(): Promise<string[]> {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const buckets = isRussianTimeZone(tz)
      ? [RESERVE_BUCKET_FALLBACK, RESERVE_BUCKET_DEFAULT]
      : [RESERVE_BUCKET_DEFAULT, RESERVE_BUCKET_FALLBACK];

    for (const bucketUrl of buckets) {
      try {
        const payload = await this.fetchJson<ReserveBucketPayload>(bucketUrl, {
          method: 'GET',
          timeoutMs: DEFAULT_TIMEOUT_MS,
        });
        const candidates = new Set<string>();
        const freeDomains = Array.isArray(payload?.domains?.free) ? payload.domains.free : [];
        for (const item of freeDomains) {
          const origin = normalizeHttpsOrigin(item);
          if (origin) candidates.add(origin);
        }
        const primaryFree = normalizeHttpsOrigin(payload?.free);
        if (primaryFree) candidates.add(primaryFree);

        if (candidates.size > 0) {
          logVpn('info', 'Fetched VeePN reserve API candidates', {
            bucketUrl,
            count: candidates.size,
          });
          return Array.from(candidates);
        }
        logVpn('warn', 'VeePN reserve bucket returned 0 valid origins', { bucketUrl });
      } catch (err) {
        logVpn('warn', 'VeePN reserve bucket fetch failed', {
          bucketUrl,
          error: formatErrorDetails(err),
        });
      }
    }
    return [];
  }

  async discoverApiDomain(force = false): Promise<string> {
    const now = Date.now();
    if (!force && this.activeBaseUrl && now < this.baseUrlExpiresAt) {
      return this.activeBaseUrl;
    }

    if (await this.isApiHealthy(PRIMARY_FREE_API_BASE)) {
      this.activeBaseUrl = PRIMARY_FREE_API_BASE;
      this.baseUrlExpiresAt = now + DOMAIN_CACHE_TTL_MS;
      logVpn('info', 'Selected primary VeePN API domain', { origin: this.activeBaseUrl });
      return this.activeBaseUrl;
    }

    const candidates = shuffleArray(await this.fetchReserveCandidates()).slice(0, 3);
    for (const origin of candidates) {
      if (await this.isApiHealthy(origin)) {
        this.activeBaseUrl = origin;
        this.baseUrlExpiresAt = Date.now() + DOMAIN_CACHE_TTL_MS;
        logVpn('info', 'Selected reserve VeePN API domain', { origin: this.activeBaseUrl });
        return this.activeBaseUrl;
      }
    }

    logVpn('error', 'Failed to discover any healthy VeePN API domain', {
      primary: PRIMARY_FREE_API_BASE,
      reserveTested: candidates.length,
    });
    throw new Error('Unable to reach VeePN API (primary and reserve domains unavailable)');
  }

  async launch(): Promise<string> {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York';
    let lastError: unknown = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const base = await this.discoverApiDomain(attempt > 0);
      try {
        const data = await this.fetchJson<{ access?: string }>(`${base}/v3/launch/`, {
          method: 'POST',
          body: {
            udid: this.getUdid(),
            appVersion: '6.0.1',
            platform: 'chrome',
            platformVersion: CHROME_PLATFORM_VERSION,
            timeZone,
            deviceName: 'Chrome 131.0.0.0',
          },
          timeoutMs: DEFAULT_TIMEOUT_MS,
        });

        const token = String(data?.access || '').trim();
        if (!token) {
          throw new Error('VeePN /v3/launch/ did not return an access token');
        }
        this.accessToken = token;
        logVpn('info', 'VeePN session launched', { origin: base, timeZone, attempt: attempt + 1 });
        return token;
      } catch (err) {
        lastError = err;
        const retryable = !(err instanceof HttpStatusError) || err.status >= 500;
        if (retryable) {
          this.clearDomainCache();
        }
        logVpn('warn', 'VeePN /v3/launch/ attempt failed', {
          origin: base,
          attempt: attempt + 1,
          retryable,
          error: formatErrorDetails(err),
        });
        if (!retryable || attempt === 1) {
          break;
        }
      }
    }

    logVpn('error', 'VeePN /v3/launch/ failed', {
      error: formatErrorDetails(lastError),
    });
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async requestWithAuthRetry<T>(
    path: string,
    init: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number }
  ): Promise<T> {
    if (!this.accessToken) {
      await this.launch();
    }
    const base = await this.discoverApiDomain();
    try {
      return await this.fetchJson<T>(`${base}${path}`, {
        ...init,
        auth: true,
      });
    } catch (err) {
      if (err instanceof HttpStatusError && err.status === 401) {
        logVpn('warn', 'VeePN access token expired (401), re-launching', { path });
        this.accessToken = null;
        await this.launch();
        const refreshedBase = await this.discoverApiDomain();
        return await this.fetchJson<T>(`${refreshedBase}${path}`, {
          ...init,
          auth: true,
        });
      }
      if (!(err instanceof HttpStatusError) || err.status >= 500) {
        this.clearDomainCache();
      }
      throw err;
    }
  }

  async getOptimalLocation(): Promise<VpnLocation | null> {
    try {
      const base = await this.discoverApiDomain();
      const optimal = await this.fetchJson<VpnLocation>(
        `${base}/v3/location/optimal/`,
        { method: 'GET', timeoutMs: DEFAULT_TIMEOUT_MS }
      );
      if (optimal && typeof optimal.region === 'string' && optimal.region.trim()) {
        return optimal;
      }
    } catch {
      // Optional endpoint; ignore errors
    }
    return null;
  }

  async getLocations(): Promise<VpnLocation[]> {
    let baseList: VpnLocation[] = [];
    let optimal: VpnLocation | null = null;
    try {
      const base = await this.discoverApiDomain();
      const [listResult, optimalResult] = await Promise.allSettled([
        this.fetchJson<VpnLocationsResponse>(`${base}/v3/location/extension/`, {
          method: 'GET',
          timeoutMs: DEFAULT_TIMEOUT_MS,
        }),
        this.fetchJson<VpnLocation>(`${base}/v3/location/optimal/`, {
          method: 'GET',
          timeoutMs: DEFAULT_TIMEOUT_MS,
        }),
      ]);
      if (listResult.status === 'fulfilled') {
        const rawLocations = Array.isArray(listResult.value?.locations)
          ? listResult.value.locations
          : [];
        baseList = rawLocations.filter((loc) => loc && loc.proxyType === 0);
      } else {
        logVpn('warn', 'VeePN /v3/location/extension/ failed', {
          error: formatErrorDetails(listResult.reason),
        });
      }
      if (
        optimalResult.status === 'fulfilled' &&
        optimalResult.value &&
        typeof optimalResult.value.region === 'string' &&
        optimalResult.value.region.trim()
      ) {
        optimal = optimalResult.value;
      } else if (optimalResult.status === 'rejected') {
        logVpn('warn', 'VeePN /v3/location/optimal/ failed', {
          error: formatErrorDetails(optimalResult.reason),
        });
      }
    } catch (err) {
      logVpn('warn', 'VeePN getLocations fell back to built-in seed list', {
        error: formatErrorDetails(err),
      });
    }

    const source =
      baseList.length > 0
        ? baseList
        : FALLBACK_FREE_LOCATIONS.map((loc) => ({ ...loc, phrases: [...loc.phrases] }));

    const optimalRegion = optimal?.region?.trim().toLowerCase() || '';
    const optimalId = optimal?.id ? String(optimal.id) : '';
    const annotated = source.map((loc) => {
      const isMatch = Boolean(
        optimal &&
          ((optimalId && String(loc.id) === optimalId) ||
            (optimalRegion && loc.region.toLowerCase() === optimalRegion))
      );
      return isMatch ? { ...loc, isOptimal: true } : { ...loc, isOptimal: Boolean(loc.isOptimal) };
    });

    if (
      optimal &&
      optimal.proxyType === 0 &&
      !annotated.some((loc) => loc.isOptimal)
    ) {
      annotated.push({ ...optimal, isOptimal: true });
    }

    return sortLocationsByPriority(annotated);
  }

  async getServers(region: string, type: 0 | 1 = 0): Promise<VpnServerConfig[]> {
    const data = await this.requestWithAuthRetry<VpnServerConfig[]>('/v3/server/list/', {
      method: 'POST',
      body: {
        protocol: 'https',
        region,
        type,
      },
      timeoutMs: SERVER_LIST_TIMEOUT_MS,
    });

    const list = Array.isArray(data) ? data : [];
    const valid = list.filter(
      (srv) =>
        srv &&
        typeof srv.username === 'string' &&
        srv.username.length > 0 &&
        typeof srv.password === 'string' &&
        srv.password.length > 0 &&
        Array.isArray(srv.addresses) &&
        srv.addresses.length > 0
    );
    logVpn('info', 'Fetched VeePN server list', {
      region,
      type,
      rawCount: list.length,
      validCount: valid.length,
    });
    return valid;
  }
}
