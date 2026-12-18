import { BrowserWindow, session } from 'electron';
import { upsertSiteSession } from '../db/repositories';
import { siteRegistry } from '../sites/site-registry';
import type { SiteSession } from '../../shared/ipc';

const CF_PARTITION = 'persist:cf';
const pendingChallenges = new Map<string, Promise<void>>();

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
  const siteKey = siteRegistry.siteKeyFromHost(host);
  const loadUrl = buildLoadUrl(host, targetUrl);

  // Clear any stale cf_clearance for this host so did-finish-load doesn't immediately
  // close the window with the same rejected cookie that triggered CF_CHALLENGE_REQUIRED.
  await clearStaleCfClearance(cfSession, host);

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

    const cleanup = () => {
      if (postCookieTimer) {
        clearTimeout(postCookieTimer);
        postCookieTimer = null;
      }
      cfSession.cookies.removeListener('changed', onCookieChanged);
      if (!win.isDestroyed()) {
        win.removeListener('closed', onClosed);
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

    win.webContents.on('did-finish-load', () => {
      void tryFinishIfCleared();
    });

    void win.loadURL(loadUrl);
  });
}
