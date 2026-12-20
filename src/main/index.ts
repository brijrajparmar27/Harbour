import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, shell } from 'electron';
import fs from 'fs';
import path from 'path';
import type {
  AppSettings,
  BookmarkSummary,
  BrowseResult,
  CategoryInfo,
  DownloadEnqueueItem,
  DownloadEnqueueResult,
  DownloadSummary,
  HistoryEntry,
  InitialStatePayload,
  LegacyImportResult,
  PreviewSessionInfo,
  SearchResult,
  SidecarStatus,
  SiteInfo,
  SiteProbeResult,
  SuggestedVideosResult,
  UpdateCheckResult,
  VideoCard,
  VpnLocation,
  VpnState,
} from '../shared/ipc';
import { runLegacyMigration } from './db/legacy-import';
import {
  clearHistory,
  getBrowseCache,
  listBookmarkedUrls,
  listBookmarks,
  listHistory,
  markStarPromptDismissed,
  recordAppOpen,
  recordHistory,
  searchBookmarks,
  setBrowseCache,
  toggleBookmark,
  type UpsertBookmarkInput,
} from './db/repositories';
import {
  closeDatabase,
  getCachedBookmarks,
  getCachedDownloads,
  initDatabase,
} from './db/sqlite';
import { setCfVpnProxyProvider, solveCloudflareChallenge } from './cf/challenge-window';
import { HanimeTvWorkerHost, resolveHanimeVendorPath } from './extractors/hanimetv-worker';
import { QueueManager } from './jobs/queue-manager';
import { registerCoomerIpcHandlers } from './coomer/coomer-ipc';
import { registerEromeIpcHandlers } from './erome/erome-ipc';
import { registerIss3AlbumsIpcHandlers } from './iss3/iss3-albums-ipc';
import { launchExternalPlayer } from './media/external-player';
import { buildThumbUrl, registerThumbProtocol, ThumbCacheManager } from './media/thumb-protocol';
import { SidecarSupervisor } from './sidecar/supervisor';
import { SidecarError } from './sidecar/ws-client';
import { siteRegistry } from './sites/site-registry';
import { checkForUpdates } from './updater/github-updater';
import { ensureVpnLogFile, formatErrorDetails, initVpnLogger, logVpn } from './vpn/vpn-logger';
import { VpnManager } from './vpn/vpn-manager';

const processStartMs = Date.now();
let mainWindow: BrowserWindow | null = null;
let supervisor: SidecarSupervisor | null = null;
let vpnManager: VpnManager | null = null;
let thumbManager: ThumbCacheManager | null = null;
let hanimeWorker: HanimeTvWorkerHost | null = null;
let queueManager: QueueManager | null = null;
let dbOpenMs = 0;
let currentOpenCount = 0;
let showStarPromptThisLaunch = false;

function recordWindowOpenState(): void {
  const res = recordAppOpen();
  currentOpenCount = res.openCount;
  showStarPromptThisLaunch = res.shouldShowStarPrompt;
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'thumb',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
  {
    scheme: 'media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

function mapCardThumb(card: VideoCard, fallbackSite: string): VideoCard {
  return {
    ...card,
    thumbnail: buildThumbUrl(card.thumbnail, card.site_name || fallbackSite),
  };
}

async function runWithCfRetry<T>(
  targetUrl: string,
  fn: () => Promise<T>
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SidecarError && err.errorCode === 'CF_CHALLENGE_REQUIRED') {
      const host = err.host || new URL(targetUrl).hostname;
      await solveCloudflareChallenge(host, targetUrl, async () => {
        await supervisor?.replaySyncConfig();
      });
      return fn();
    }
    throw err;
  }
}

function resolveAppIconPath(): string | undefined {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'icon.png')]
    : [path.join(app.getAppPath(), 'resources', 'icon.png')];
  return candidates.find((p) => fs.existsSync(p));
}

function createMainWindow(whenReadyMs: number): BrowserWindow {
  const isMac = process.platform === 'darwin';
  const iconPath = resolveAppIconPath();
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    show: false,
    title: 'Harbour',
    ...(iconPath ? { icon: iconPath } : {}),
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 18, y: 18 },
          vibrancy: 'under-window' as const,
          visualEffectState: 'active' as const,
          backgroundColor: '#00000000',
        }
      : {
          frame: false,
          backgroundColor: '#02030f',
        }),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.on('maximize', () => {
    win.webContents.send('window:maximizedChanged', true);
  });
  win.on('unmaximize', () => {
    win.webContents.send('window:maximizedChanged', false);
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        void shell.openExternal(parsed.toString());
      }
    } catch {
      // Silently ignore malformed URLs or unsupported protocols
    }
    return { action: 'deny' };
  });

  win.once('ready-to-show', () => {
    const now = Date.now();
    const fromProcessStart = now - processStartMs;
    const fromWhenReady = now - whenReadyMs;
    console.log(
      `[boot] ready-to-show in ${fromWhenReady}ms from whenReady (${fromProcessStart}ms from process start, dbOpen=${dbOpenMs}ms)`
    );
    win.show();
  });

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  return win;
}

function registerIpcHandlers(): void {
  ipcMain.handle('window:minimize', () => {
    mainWindow?.minimize();
  });
  ipcMain.handle('window:toggleMaximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return false;
    }
    mainWindow.maximize();
    return true;
  });
  ipcMain.handle('window:close', () => {
    mainWindow?.close();
  });
  ipcMain.handle('window:isMaximized', () => Boolean(mainWindow?.isMaximized()));
  ipcMain.handle('window:setTheme', (_event, theme: 'light' | 'dark') => {
    const isLight = theme === 'light';
    nativeTheme.themeSource = isLight ? 'light' : 'system';
    if (mainWindow && !mainWindow.isDestroyed() && process.platform !== 'darwin') {
      mainWindow.setBackgroundColor(isLight ? '#eef2f7' : '#02030f');
    }
  });

  ipcMain.handle('app:getInitialState', (): InitialStatePayload => {
    return {
      bookmarks: getCachedBookmarks(50),
      downloads: getCachedDownloads(50),
      sidecarStatus: supervisor?.getStatus() ?? {
        state: 'stopped',
        port: null,
        pid: null,
        restartCount: 0,
        lastError: null,
      },
      bootTimings: {
        dbOpenMs,
      },
      appOpenCount: currentOpenCount,
      shouldShowStarPrompt: showStarPromptThisLaunch,
    };
  });

  ipcMain.handle('app:dismissStarPrompt', (_event, starred?: boolean): void => {
    showStarPromptThisLaunch = false;
    markStarPromptDismissed(Boolean(starred));
  });

  ipcMain.handle('app:openExternalUrl', async (_event, targetUrl: string): Promise<boolean> => {
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      await shell.openExternal(parsed.toString());
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle(
    'app:checkForUpdates',
    async (_event, args?: { force?: boolean }): Promise<UpdateCheckResult> => {
      return checkForUpdates(args);
    }
  );

  ipcMain.handle('app:getVersion', (): string => {
    return app.getVersion();
  });

  ipcMain.handle('sidecar:getStatus', (): SidecarStatus => {
    return (
      supervisor?.getStatus() ?? {
        state: 'stopped',
        port: null,
        pid: null,
        restartCount: 0,
        lastError: null,
      }
    );
  });

  ipcMain.handle('sidecar:ping', async () => {
    if (!supervisor) {
      throw new Error('Supervisor not initialized');
    }
    return supervisor.getWsClient().sendCommand({ cmd: 'ping' });
  });

  ipcMain.handle('sites:list', async (): Promise<SiteInfo[]> => {
    if (!supervisor?.getWsClient().isConnected()) {
      return siteRegistry.list();
    }
    try {
      const res = await supervisor.getWsClient().sendCommand<{ sites: SiteInfo[] }>({
        cmd: 'sites.list',
      });
      if (Array.isArray(res?.sites) && res.sites.length > 0) {
        siteRegistry.hydrate(res.sites);
        return res.sites;
      }
      return siteRegistry.list();
    } catch {
      return siteRegistry.list();
    }
  });

  ipcMain.handle('sites:categories', async (_event, site: string): Promise<CategoryInfo[]> => {
    if (!supervisor?.getWsClient().isConnected()) {
      return [];
    }
    const res = await supervisor.getWsClient().sendCommand<{ categories: CategoryInfo[] }>({
      cmd: 'sites.categories',
      site,
    });
    return res.categories;
  });

  ipcMain.handle('sites:probe', async (_event, site: string): Promise<SiteProbeResult> => {
    if (!supervisor?.getWsClient().isConnected()) {
      const meta = siteRegistry.get(site);
      return {
        site,
        name: meta?.name ?? site,
        available: false,
        status: 'error',
        reason: 'Sidecar not ready',
      };
    }
    try {
      const isVpn = Boolean(vpnManager?.isSiteEnabled(site));
      const res = await supervisor.getWsClient().sendCommand<SiteProbeResult>(
        {
          cmd: 'sites.probe',
          site,
          timeout: isVpn ? 12.0 : 7.0,
        },
        isVpn ? 18_000 : 12_000
      );
      if (res.available && res.browseResult) {
        setBrowseCache(`${site}:default:1`, res.browseResult, 5 * 60 * 1000);
        return {
          ...res,
          browseResult: {
            ...res.browseResult,
            items: res.browseResult.items.map((item) => mapCardThumb(item, site)),
          },
        };
      }
      return res;
    } catch (err) {
      const meta = siteRegistry.get(site);
      return {
        site,
        name: meta?.name ?? site,
        available: false,
        status: 'error',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle(
    'browse:getCached',
    (_event, args: { site: string; url: string; page: number }): BrowseResult | null => {
      const cacheKey = `${args.site}:${args.url || 'default'}:${args.page || 1}`;
      const cached = getBrowseCache(cacheKey);
      if (!cached) return null;
      return {
        ...cached.result,
        isStale: cached.isStale,
        items: cached.result.items.map((item) => mapCardThumb(item, args.site)),
      };
    }
  );

  ipcMain.handle(
    'browse:fetch',
    async (
      _event,
      args: { site: string; url: string; page: number; forceRefresh?: boolean }
    ): Promise<BrowseResult> => {
      const site = args.site;
      const url = args.url || '';
      const page = Math.max(1, args.page || 1);
      const cacheKey = `${site}:${url || 'default'}:${page}`;

      if (!args.forceRefresh) {
        const cached = getBrowseCache(cacheKey);
        if (cached && !cached.isStale) {
          return {
            ...cached.result,
            items: cached.result.items.map((item) => mapCardThumb(item, site)),
          };
        }
      }

      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      const fallbackUrl = url || siteRegistry.getDefaultUrl(site) || 'https://jable.tv/';

      const fresh = await runWithCfRetry(fallbackUrl, () =>
        supervisor!.getWsClient().sendCommand<BrowseResult>({
          cmd: 'browse',
          site,
          url,
          page,
        })
      );

      setBrowseCache(cacheKey, fresh, 5 * 60 * 1000);
      return {
        ...fresh,
        items: fresh.items.map((item) => mapCardThumb(item, site)),
      };
    }
  );

  ipcMain.handle(
    'search:query',
    async (_event, args: { site: string; query: string; page?: number }): Promise<SearchResult> => {
      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      const site = args.site;
      const query = (args.query || '').trim();
      const page = Math.max(1, args.page || 1);
      if (!query) {
        return {
          site,
          site_name: site,
          query,
          page,
          items: [],
          has_more: false,
        };
      }
      const fallbackUrl = siteRegistry.getDefaultUrl(site) || 'https://jable.tv/';
      const res = await runWithCfRetry(fallbackUrl, () =>
        supervisor!.getWsClient().sendCommand<SearchResult>({
          cmd: 'search',
          site,
          query,
          page,
        })
      );
      return {
        ...res,
        items: res.items.map((item) => mapCardThumb(item, site)),
      };
    }
  );

  ipcMain.handle(
    'videos:suggested',
    async (
      _event,
      args: { url: string; forceRefresh?: boolean }
    ): Promise<SuggestedVideosResult> => {
      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      if (!supervisor.getWsClient().isConnected()) {
        throw new Error('Sidecar is not ready');
      }
      const targetUrl = (args.url || '').trim();
      if (!targetUrl) {
        return { url: '', site_key: '', items: [], metadata: {} };
      }
      const siteKey = siteRegistry.siteKeyFromUrl(targetUrl) || '';
      const isVpn = Boolean(siteKey && vpnManager?.isSiteEnabled(siteKey));
      const res = await runWithCfRetry(targetUrl, () =>
        supervisor!.getWsClient().sendCommand<SuggestedVideosResult>(
          {
            cmd: 'suggested',
            url: targetUrl,
            force_refresh: Boolean(args.forceRefresh),
          },
          isVpn ? 45_000 : 25_000
        )
      );
      return {
        ...res,
        items: (res.items || []).map((item) => mapCardThumb(item, res.site_key || siteKey)),
      };
    }
  );

  ipcMain.handle(
    'bookmarks:list',
    (_event, args?: { limit?: number; offset?: number }): BookmarkSummary[] => {
      return listBookmarks(args?.limit ?? 500, args?.offset ?? 0).map((b) => ({
        ...b,
        thumbnail: buildThumbUrl(b.thumbnail, siteRegistry.siteKeyFromName(b.site_name)),
      }));
    }
  );

  ipcMain.handle('bookmarks:urls', (): string[] => {
    return listBookmarkedUrls();
  });

  ipcMain.handle('bookmarks:toggle', (_event, input: UpsertBookmarkInput) => {
    return toggleBookmark(input);
  });

  ipcMain.handle(
    'bookmarks:search',
    (_event, args: { query: string; limit?: number }): BookmarkSummary[] => {
      return searchBookmarks(args.query || '', args.limit ?? 200).map((b) => ({
        ...b,
        thumbnail: buildThumbUrl(b.thumbnail, siteRegistry.siteKeyFromName(b.site_name)),
      }));
    }
  );

  ipcMain.handle('history:list', (_event, args?: { limit?: number }): HistoryEntry[] => {
    return listHistory(args?.limit ?? 200).map((h) => ({
      ...h,
      thumbnail: buildThumbUrl(h.thumbnail, siteRegistry.siteKeyFromName(h.site_name)),
    }));
  });

  ipcMain.handle(
    'history:record',
    (_event, entry: Omit<HistoryEntry, 'viewed_at'>): void => {
      recordHistory(entry);
    }
  );

  ipcMain.handle('history:clear', (): void => {
    clearHistory();
  });

  // Downloads & Queue SSOT IPC
  ipcMain.handle('downloads:list', (): DownloadSummary[] => {
    return queueManager?.list() ?? [];
  });

  ipcMain.handle(
    'downloads:enqueue',
    (_event, items: DownloadEnqueueItem[]): DownloadEnqueueResult => {
      if (!queueManager) throw new Error('QueueManager not initialized');
      return queueManager.enqueue(items);
    }
  );

  ipcMain.handle('downloads:pause', async (_event, jobId: string) => {
    return queueManager?.pause(jobId);
  });

  ipcMain.handle('downloads:resume', (_event, jobId: string) => {
    return queueManager?.resume(jobId);
  });

  ipcMain.handle('downloads:cancel', async (_event, args: { jobId: string; deletePart?: boolean }) => {
    return queueManager?.cancel(args.jobId, args.deletePart ?? true);
  });

  ipcMain.handle('downloads:pauseAll', () => {
    queueManager?.pauseAll();
  });

  ipcMain.handle('downloads:resumeAll', () => {
    queueManager?.resumeAll();
  });

  ipcMain.handle('downloads:clearCompleted', () => {
    return queueManager?.clearCompleted() ?? 0;
  });

  ipcMain.handle('downloads:openFolder', (_event, targetPath: string) => {
    if (targetPath) {
      shell.showItemInFolder(targetPath);
    }
  });

  ipcMain.handle('settings:get', (): AppSettings => {
    if (!queueManager) throw new Error('QueueManager not initialized');
    return queueManager.getSettings();
  });

  ipcMain.handle('settings:set', async (_event, patch: Partial<AppSettings>): Promise<AppSettings> => {
    if (!queueManager) throw new Error('QueueManager not initialized');
    const prev = queueManager.getSettings();
    const updated = queueManager.updateSettings(patch);
    if (
      (prev.proxyMode !== updated.proxyMode || prev.proxyUrl !== updated.proxyUrl) &&
      supervisor?.getWsClient().isConnected()
    ) {
      await supervisor.replaySyncConfig();
    }
    return updated;
  });

  ipcMain.handle('settings:pickDirectory', async (_event, defaultPath?: string): Promise<string | null> => {
    const res = await dialog.showOpenDialog(mainWindow!, {
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('settings:pickExecutable', async (_event, defaultPath?: string): Promise<string | null> => {
    const res = await dialog.showOpenDialog(mainWindow!, {
      defaultPath: defaultPath || undefined,
      properties: ['openFile'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('legacy:import', async (): Promise<LegacyImportResult> => {
    const defaultDestDir = path.join(app.getPath('downloads'), 'Harbour');
    const result = runLegacyMigration({ defaultDestDir, force: true });
    if (supervisor?.getWsClient().isConnected()) {
      await supervisor.replaySyncConfig();
    }
    return result;
  });

  ipcMain.handle(
    'preview:start',
    async (
      _event,
      args: { url: string; resolutionPref?: string; directUrl?: string; referer?: string }
    ): Promise<PreviewSessionInfo> => {
      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      const port = supervisor.getStatus().port;
      if (!port || !supervisor.getWsClient().isConnected()) {
        throw new Error('Sidecar is not ready');
      }
      const pref = args.resolutionPref || queueManager?.getSettings().resolutionPref || 'best';
      const siteKey = siteRegistry.siteKeyFromUrl(args.url) || '';
      const isVpn = Boolean(siteKey && vpnManager?.isSiteEnabled(siteKey));
      const data = await runWithCfRetry(args.url, () =>
        supervisor!.getWsClient().sendCommand<{
          token: string;
          mode: 'hls' | 'direct';
          title: string;
          site_key: string;
          path: string;
          total_segments: number;
        }>({
          cmd: 'preview.start',
          page_url: args.url,
          resolution_pref: pref,
          prefetch_count: 2,
          direct_url: args.directUrl,
          referer: args.referer,
        }, isVpn ? 60_000 : 45_000)
      );
      return {
        token: data.token,
        mode: data.mode,
        title: data.title,
        site_key: data.site_key,
        url: `http://127.0.0.1:${port}${data.path}`,
        total_segments: data.total_segments,
      };
    }
  );

  ipcMain.handle('preview:stop', async (_event, token: string): Promise<void> => {
    if (!token || !supervisor?.getWsClient().isConnected()) return;
    try {
      await supervisor.getWsClient().sendCommand({ cmd: 'preview.stop', token }, 5000);
    } catch {
      // Ignore stop errors if sidecar restarted
    }
  });

  ipcMain.handle(
    'preview:qos',
    async (_event, args: { token: string; paused: boolean }): Promise<void> => {
      if (!args.token || !supervisor?.getWsClient().isConnected()) return;
      try {
        await supervisor.getWsClient().sendCommand(
          { cmd: 'preview.qos', token: args.token, paused: args.paused },
          3000
        );
      } catch {
        // Ignore non-fatal QoS hint failure
      }
    }
  );

  ipcMain.handle('preview:openExternal', (_event, streamUrl: string) => {
    const settings = queueManager?.getSettings();
    return launchExternalPlayer(streamUrl, {
      preferred: settings?.externalPlayer ?? 'auto',
      customPath: settings?.externalPlayerPath ?? '',
    });
  });

  ipcMain.handle('vpn:getState', (): VpnState => {
    if (!vpnManager) {
      return {
        status: 'disconnected',
        region: 'nl',
        locationName: 'Amsterdam',
        activeServerIp: null,
        proxyUrl: '',
        sites: [],
        locations: [],
        lastError: null,
        latencyMs: null,
      };
    }
    return vpnManager.getState();
  });

  ipcMain.handle(
    'vpn:getLocations',
    async (_event, args?: { forceRefresh?: boolean }): Promise<VpnLocation[]> => {
      if (!vpnManager) return [];
      return vpnManager.getLocations(Boolean(args?.forceRefresh));
    }
  );

  ipcMain.handle(
    'vpn:connectSite',
    async (_event, args: { siteKey: string; region?: string }): Promise<VpnState> => {
      if (!vpnManager) throw new Error('VPN manager not initialized');
      return vpnManager.enableForSite(args.siteKey, args.region);
    }
  );

  ipcMain.handle(
    'vpn:connectSites',
    async (_event, args: { siteKeys: string[]; region?: string }): Promise<VpnState> => {
      if (!vpnManager) throw new Error('VPN manager not initialized');
      return vpnManager.enableForSites(args.siteKeys, args.region);
    }
  );

  ipcMain.handle(
    'vpn:disconnectSite',
    async (_event, args: { siteKey: string }): Promise<VpnState> => {
      if (!vpnManager) throw new Error('VPN manager not initialized');
      return vpnManager.disableForSite(args.siteKey);
    }
  );

  ipcMain.handle('vpn:disconnectAll', async (): Promise<VpnState> => {
    if (!vpnManager) throw new Error('VPN manager not initialized');
    return vpnManager.disconnect();
  });

  ipcMain.handle('vpn:openLog', async (): Promise<{ ok: boolean; path?: string; error?: string }> => {
    const logPath = ensureVpnLogFile();
    if (!logPath) {
      return { ok: false, error: 'VPN log path is not initialized' };
    }
    const errMsg = await shell.openPath(logPath);
    if (errMsg) {
      return { ok: false, path: logPath, error: errMsg };
    }
    return { ok: true, path: logPath };
  });
}

app.setName('Harbour');

app.whenReady().then(() => {
  const whenReadyMs = Date.now();
  const iconPath = resolveAppIconPath();
  if (process.platform === 'darwin' && iconPath && app.dock) {
    app.dock.setIcon(iconPath);
  }

  const dbStart = Date.now();
  const userDataPath = app.getPath('userData');
  initDatabase(userDataPath);
  initVpnLogger(userDataPath);
  const defaultDestDir = path.join(app.getPath('downloads'), 'Harbour');
  try {
    const migRes = runLegacyMigration({ defaultDestDir });
    if (migRes.migrated) {
      console.log(
        `[legacy] Migrated bookmarks=${migRes.bookmarks}, history=${migRes.history}, downloads=${migRes.downloads}, sessions=${migRes.siteSessions}`
      );
    }
  } catch (err) {
    console.warn('[legacy] Migration skipped due to error:', err);
  }
  dbOpenMs = Date.now() - dbStart;

  supervisor = new SidecarSupervisor((status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('sidecar:status', status);
    }
  });

  vpnManager = new VpnManager({ supervisor });
  vpnManager.setOnStateChange((state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('vpn:stateChanged', state);
    }
  });
  supervisor.setVpnConfigProvider(() => vpnManager?.getSyncConfig());
  setCfVpnProxyProvider((siteKey) => vpnManager?.getProxyForSite(siteKey) ?? null);

  thumbManager = new ThumbCacheManager(app.getPath('userData'), {
    getPort: () => supervisor?.getStatus().port ?? null,
    getAuthToken: () => supervisor?.getAuthToken() ?? '',
  });
  registerThumbProtocol(thumbManager);
  registerEromeIpcHandlers({
    ipcMain,
    getSupervisor: () => supervisor,
    runWithCfRetry,
  });
  registerCoomerIpcHandlers({
    ipcMain,
    getSupervisor: () => supervisor,
    runWithCfRetry,
  });
  registerIss3AlbumsIpcHandlers({
    ipcMain,
    getSupervisor: () => supervisor,
    runWithCfRetry,
  });

  hanimeWorker = new HanimeTvWorkerHost(
    path.join(__dirname, 'hanimetv-worker.js'),
    resolveHanimeVendorPath(app.getAppPath(), app.isPackaged)
  );

  queueManager = new QueueManager({
    supervisor,
    hanimeWorker,
    getMainWindow: () => mainWindow,
    defaultDestDir,
  });

  supervisor.getWsClient().setEventHandler((evt) => {
    if (evt.type === 'vpn.proxy_error') {
      logVpn('warn', 'Sidecar reported vpn.proxy_error', {
        status: evt.status,
        message: evt.message,
      });
      void vpnManager?.handleProxyError(evt).catch((err) => {
        logVpn('error', 'Unhandled error in vpnManager.handleProxyError', {
          error: formatErrorDetails(err),
        });
      });
      return;
    }
    queueManager?.handleSidecarEvent(evt);
  });
  supervisor.setOnReady(() => {
    queueManager?.onSidecarReady();
  });

  registerIpcHandlers();
  recordWindowOpenState();
  mainWindow = createMainWindow(whenReadyMs);

  // Spawn Python sidecar asynchronously so it never blocks first paint.
  void supervisor.start();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      recordWindowOpenState();
      mainWindow = createMainWindow(Date.now());
    }
  });
});

app.on('before-quit', () => {
  void hanimeWorker?.shutdown();
  supervisor?.stop();
  closeDatabase();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
