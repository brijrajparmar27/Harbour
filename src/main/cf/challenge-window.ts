import { BrowserWindow, session } from 'electron';
import { upsertSiteSession } from '../db/repositories';
import { getProxyConfig } from '../db/sqlite';
import { siteRegistry } from '../sites/site-registry';
import type { VpnActiveProxy } from '../vpn/types';
import { logVpn } from '../vpn/vpn-logger';
import type { SiteSession } from '../../shared/ipc';

const CF_PARTITION = 'persist:cf';
const PROXY_BYPASS_RULES = '127.0.0.1,localhost,<local>';
const pendingChallenges = new Map<string, Promise<void>>();

export type CfVpnProxyProvider = (siteKey: string) => VpnActiveProxy | null;

let vpnProxyProvider: CfVpnProxyProvider | null = null;

/**
 * Registers the provider used to look up active per-site VPN proxies for the
 * `persist:cf` challenge window.
 */
export function setCfVpnProxyProvider(provider: CfVpnProxyProvider | null): void {
  vpnProxyProvider = provider;
}

interface ProxyAuthTarget {
  host: string;
  port: number;
  username: string;
  password: string;
}

function normalizeAuthHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function formatProxyHost(host: string): string {
  const trimmed = host.trim();
  return trimmed.includes(':') && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed;
}

function parseCustomProxyUrl(rawUrl: string): {
  proxyRules: string;
  authTarget: ProxyAuthTarget | null;
} {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const hasAuth = Boolean(parsed.username || parsed.password);
    const defaultPort =
      parsed.protocol === 'https:'
        ? 443
        : parsed.protocol === 'socks5:' ||
            parsed.protocol === 'socks:' ||
            parsed.protocol === 'socks4:'
          ? 1080
          : 80;
    const port = parsed.port ? Number(parsed.port) : defaultPort;
    const host = normalizeAuthHost(parsed.hostname);
    if (hasAuth && host && Number.isFinite(port) && port > 0) {
      const cleanHost = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
      return {
        proxyRules: `${parsed.protocol}//${cleanHost}`,
        authTarget: {
          host,
          port,
          username: decodeURIComponent(parsed.username),
          password: decodeURIComponent(parsed.password),
        },
      };
    }
  } catch {
    // Non-URL proxyRules string (e.g., "127.0.0.1:7890" or "https=...") — pass through directly.
  }
  return { proxyRules: trimmed, authTarget: null };
}

async function configureCfSessionProxy(
  cfSession: Electron.Session,
  siteKey: string
): Promise<ProxyAuthTarget | null> {
  const vpnProxy = vpnProxyProvider?.(siteKey) ?? null;
  if (vpnProxy) {
    const proxyOrigin = `${vpnProxy.protocol}://${formatProxyHost(vpnProxy.host)}:${vpnProxy.port}`;
    logVpn('info', 'Configuring persist:cf session with VPN proxy', {
      siteKey,
      proxyOrigin,
    });
    await cfSession.setProxy({
      proxyRules: `https=${proxyOrigin};http=${proxyOrigin}`,
      proxyBypassRules: PROXY_BYPASS_RULES,
    });
    await cfSession.closeAllConnections();
    if (vpnProxy.username || vpnProxy.password) {
      return {
        host: normalizeAuthHost(vpnProxy.host),
        port: vpnProxy.port,
        username: vpnProxy.username,
        password: vpnProxy.password,
      };
    }
    return null;
  }

  const proxy = getProxyConfig();
  if (proxy.mode === 'custom' && proxy.url?.trim()) {
    const { proxyRules, authTarget } = parseCustomProxyUrl(proxy.url);
    await cfSession.setProxy({
      proxyRules,
      proxyBypassRules: PROXY_BYPASS_RULES,
    });
    await cfSession.closeAllConnections();
    return authTarget;
  }

  if (proxy.mode === 'system') {
    await cfSession.setProxy({ mode: 'system' });
    await cfSession.closeAllConnections();
    return null;
  }

  await cfSession.setProxy({ mode: 'direct' });
  await cfSession.closeAllConnections();
  return null;
}

/**
 * Deduplicated Cloudflare challenge solver using a single `persist:cf` BrowserWindow per host.
 * Concurrent CF_CHALLENGE_REQUIRED errors for the same host coalesce onto one pending promise.
 */
export function solveCloudflareChallenge(
  host: string,
  targetUrl: string,
  onSessionUpdated: () => Promise<void>
): Promise<void> {
  const normalizedHost = host.trim().toLowerCase();
  const existing = pendingChallenges.get(normalizedHost);
  if (existing) {
    return existing;
  }

  const promise = runChallengeWindow(normalizedHost, targetUrl, onSessionUpdated).finally(() => {
    pendingChallenges.delete(normalizedHost);
  });
  pendingChallenges.set(normalizedHost, promise);
  return promise;
}

function buildLoadUrl(host: string, targetUrl: string): string {
  const normHost = host.trim().toLowerCase();
  if (targetUrl.startsWith('http')) {
    try {
      const parsed = new URL(targetUrl);
      const targetHost = parsed.hostname.toLowerCase();
      if (
        targetHost === normHost ||
        siteRegistry.siteKeyFromHost(targetHost) === siteRegistry.siteKeyFromHost(normHost)
      ) {
        parsed.hostname = host;
        return parsed.toString();
      }
    } catch {
      return `https://${host}/`;
    }
  }
  return `https://${host}/`;
}

function domainMatchesHost(cookieDomain: string | undefined, host: string): boolean {
  const normalizedCookie = (cookieDomain ?? '').toLowerCase().replace(/^\./, '');
  const normalizedHost = host.toLowerCase().replace(/^www\./, '');
  if (!normalizedCookie || !normalizedHost) return false;
  return (
    normalizedCookie === normalizedHost ||
    normalizedHost.endsWith(`.${normalizedCookie}`) ||
    normalizedCookie.endsWith(`.${normalizedHost}`)
  );
}

async function clearStaleCfClearance(
  cfSession: Electron.Session,
  host: string
): Promise<void> {
  try {
    const existing = await cfSession.cookies.get({ name: 'cf_clearance' });
    for (const c of existing) {
      if (domainMatchesHost(c.domain, host)) {
        const cookieDomain = (c.domain ?? '').toLowerCase().replace(/^\./, '');
        const protocol = c.secure ? 'https' : 'http';
        await cfSession.cookies.remove(`${protocol}://${cookieDomain}${c.path || '/'}`, c.name);
      }
    }
  } catch {
    // Ignore cookie cleanup errors
  }
}

async function isChallengePageActive(win: Electron.BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return false;
  try {
    return await win.webContents.executeJavaScript(`(() => {
      const title = (document.title || '').trim();
      if (/^just a moment/i.test(title) || /attention required/i.test(title)) {
        return true;
      }
      if (document.querySelector('#challenge-running, #challenge-form, .cf-browser-verification, #cf-challenge-running')) {
        return true;
      }
      return false;
    })()`);
  } catch {
    return false;
  }
}

async function runChallengeWindow(
  host: string,
  targetUrl: string,
  onSessionUpdated: () => Promise<void>
): Promise<void> {
  const cfSession = session.fromPartition(CF_PARTITION);
  const hostSiteKey = siteRegistry.siteKeyFromHost(host);
  const siteKey = siteRegistry.get(hostSiteKey)
    ? hostSiteKey
    : siteRegistry.siteKeyFromUrl(targetUrl) || hostSiteKey;
  const loadUrl = buildLoadUrl(host, targetUrl);

  // Clear any stale cf_clearance for this host so did-finish-load doesn't immediately
  // close the window with the same rejected cookie that triggered CF_CHALLENGE_REQUIRED.
  await clearStaleCfClearance(cfSession, host);
  const proxyAuthTarget = await configureCfSessionProxy(cfSession, siteKey);

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let sawNewCfCookie = false;
    let postCookieTimer: ReturnType<typeof setTimeout> | null = null;
    const win = new BrowserWindow({
      width: 960,
      height: 720,
      title: `Cloudflare Verification — ${host}`,
      autoHideMenuBar: true,
      webPreferences: {
        partition: CF_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const onLogin = (
      event: Electron.Event,
      _details: Electron.LoginAuthenticationResponseDetails,
      authInfo: Electron.AuthInfo,
      callback: (username?: string, password?: string) => void
    ) => {
      if (
        proxyAuthTarget &&
        authInfo.isProxy &&
        normalizeAuthHost(authInfo.host) === proxyAuthTarget.host &&
        authInfo.port === proxyAuthTarget.port
      ) {
        event.preventDefault();
        callback(proxyAuthTarget.username, proxyAuthTarget.password);
      }
    };

    const cleanup = () => {
      if (postCookieTimer) {
        clearTimeout(postCookieTimer);
        postCookieTimer = null;
      }
      cfSession.cookies.removeListener('changed', onCookieChanged);
      if (!win.isDestroyed()) {
        win.removeListener('closed', onClosed);
        if (!win.webContents.isDestroyed()) {
          win.webContents.removeListener('login', onLogin);
        }
      }
    };

    const persistAndFinish = async (cfClearance: string) => {
      if (settled) return;
      settled = true;
      cleanup();

      try {
        const userAgent = win.isDestroyed() ? '' : win.webContents.getUserAgent();
        const cookies = await cfSession.cookies.get({ domain: host });
        const cookieMap: Record<string, string> = {};
        for (const c of cookies) {
          cookieMap[c.name] = c.value;
        }
        if (cfClearance) {
          cookieMap.cf_clearance = cfClearance;
        }

        const record: SiteSession = {
          site_key: siteKey,
          active_host: host,
          cf_clearance: cfClearance || cookieMap.cf_clearance || '',
          user_agent: userAgent,
          cookies_json: JSON.stringify(cookieMap),
          updated_at: Date.now(),
        };
        upsertSiteSession(record);
        await onSessionUpdated();
        if (!win.isDestroyed()) {
          win.close();
        }
        resolve();
      } catch (err) {
        if (!win.isDestroyed()) {
          win.close();
        }
        reject(err);
      }
    };

    const tryFinishIfCleared = async () => {
      if (settled || !sawNewCfCookie) return;
      try {
        const cookies = await cfSession.cookies.get({ name: 'cf_clearance' });
        const match = cookies.find((c) => domainMatchesHost(c.domain, host));
        if (!match?.value) return;
        if (await isChallengePageActive(win)) return;
        void persistAndFinish(match.value);
      } catch {
        // Ignore cookie/page check errors
      }
    };

    const onCookieChanged = (
      _event: Electron.Event,
      cookie: Electron.Cookie,
      _cause: string,
      removed: boolean
    ) => {
      if (removed) return;
      if (cookie.name === 'cf_clearance' && cookie.value && domainMatchesHost(cookie.domain, host)) {
        sawNewCfCookie = true;
        if (postCookieTimer) clearTimeout(postCookieTimer);
        // Wait for did-finish-load after CF redirects, or check shortly if no navigation occurs.
        postCookieTimer = setTimeout(() => {
          void tryFinishIfCleared();
        }, 1200);
      }
    };

    const onClosed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Cloudflare verification window closed by user for ${host}`));
    };

    cfSession.cookies.on('changed', onCookieChanged);
    win.on('closed', onClosed);
    win.webContents.on('login', onLogin);

    win.webContents.on('did-finish-load', () => {
      void tryFinishIfCleared();
    });

    void win.loadURL(loadUrl);
  });
}
