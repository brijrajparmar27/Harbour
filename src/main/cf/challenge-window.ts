import { BrowserWindow, session } from 'electron';
import { upsertSiteSession } from '../db/repositories';
import type { SiteSession } from '../../shared/ipc';

const CF_PARTITION = 'persist:cf';
const pendingChallenges = new Map<string, Promise<void>>();

function siteKeyFromHost(host: string): string {
  const h = host.toLowerCase();
  if (h.includes('jable') || h.includes('fs1.app')) return 'jable';
  if (h.includes('missav')) return 'missav';
  if (h.includes('supjav')) return 'supjav';
  if (h.includes('hanime1')) return 'hanime1';
  if (h.includes('hanime.tv')) return 'hanimetv';
  if (h.includes('tnaflix')) return 'tnaflix';
  if (h.includes('erome.com')) return 'erome';
  return h;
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

async function runChallengeWindow(
  host: string,
  targetUrl: string,
  onSessionUpdated: () => Promise<void>
): Promise<void> {
  const cfSession = session.fromPartition(CF_PARTITION);
  const siteKey = siteKeyFromHost(host);
  const loadUrl = targetUrl.startsWith('http') ? targetUrl : `https://${host}/`;

  return new Promise<void>((resolve, reject) => {
    let settled = false;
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

    const onCookieChanged = (
      _event: Electron.Event,
      cookie: Electron.Cookie,
      _cause: string,
      removed: boolean
    ) => {
      if (removed) return;
      if (cookie.name === 'cf_clearance' && (cookie.domain ?? '').toLowerCase().includes(host.replace(/^www\./, ''))) {
        void persistAndFinish(cookie.value);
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

    win.webContents.on('did-finish-load', async () => {
      if (settled) return;
      try {
        const cookies = await cfSession.cookies.get({ name: 'cf_clearance' });
        const match = cookies.find((c) =>
          (c.domain ?? '').toLowerCase().includes(host.replace(/^www\./, ''))
        );
        if (match?.value) {
          void persistAndFinish(match.value);
        }
      } catch {
        // Ignore cookie check errors
      }
    });

    void win.loadURL(loadUrl);
  });
}
