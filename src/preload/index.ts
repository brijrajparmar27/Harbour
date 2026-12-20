import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppSettings,
  BookmarkSummary,
  BrowseResult,
  CategoryInfo,
  CoomerCreatorsResult,
  CoomerPostDetail,
  CoomerPostsResult,
  DownloadEnqueueItem,
  DownloadEnqueueResult,
  DownloadSummary,
  EromeAlbum,
  EromeBrowseResult,
  HistoryEntry,
  InitialStatePayload,
  LegacyImportResult,
  PreviewSessionInfo,
  SearchResult,
  SidecarStatus,
  SiteInfo,
  SiteProbeResult,
  SuggestedVideosResult,
  TelemetryBatch,
  UpdateCheckResult,
  VpnLocation,
  VpnState,
} from '../shared/ipc';

export interface BookmarkTogglePayload {
  url: string;
  site_name: string;
  code?: string;
  title: string;
  thumbnail?: string;
  duration?: string;
  actresses?: string[];
  tags?: string[];
}

const api = {
  platform: process.platform,
  minimizeWindow: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: (): Promise<boolean> => ipcRenderer.invoke('window:toggleMaximize'),
  closeWindow: (): Promise<void> => ipcRenderer.invoke('window:close'),
  isWindowMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:isMaximized'),
  setWindowTheme: (theme: 'light' | 'dark'): Promise<void> =>
    ipcRenderer.invoke('window:setTheme', theme),
  onWindowMaximizedChanged: (callback: (maximized: boolean) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, maximized: boolean) => {
      callback(maximized);
    };
    ipcRenderer.on('window:maximizedChanged', listener);
    return () => ipcRenderer.removeListener('window:maximizedChanged', listener);
  },

  getInitialState: (): Promise<InitialStatePayload> =>
    ipcRenderer.invoke('app:getInitialState'),
  dismissStarPrompt: (starred?: boolean): Promise<void> =>
    ipcRenderer.invoke('app:dismissStarPrompt', starred),
  openExternalUrl: (targetUrl: string): Promise<boolean> =>
    ipcRenderer.invoke('app:openExternalUrl', targetUrl),
  checkForUpdates: (args?: { force?: boolean }): Promise<UpdateCheckResult> =>
    ipcRenderer.invoke('app:checkForUpdates', args),
  getAppVersion: (): Promise<string> =>
    ipcRenderer.invoke('app:getVersion'),
  getSidecarStatus: (): Promise<SidecarStatus> =>
    ipcRenderer.invoke('sidecar:getStatus'),
  pingSidecar: (): Promise<unknown> => ipcRenderer.invoke('sidecar:ping'),
  onSidecarStatus: (callback: (status: SidecarStatus) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: SidecarStatus) => {
      callback(status);
    };
    ipcRenderer.on('sidecar:status', listener);
    return () => ipcRenderer.removeListener('sidecar:status', listener);
  },

  listSites: (): Promise<SiteInfo[]> => ipcRenderer.invoke('sites:list'),
  getCategories: (site: string): Promise<CategoryInfo[]> =>
    ipcRenderer.invoke('sites:categories', site),
  probeSite: (site: string): Promise<SiteProbeResult> =>
    ipcRenderer.invoke('sites:probe', site),

  getCachedBrowse: (args: { site: string; url: string; page: number }): Promise<BrowseResult | null> =>
    ipcRenderer.invoke('browse:getCached', args),
  fetchBrowse: (args: {
    site: string;
    url: string;
    page: number;
    forceRefresh?: boolean;
  }): Promise<BrowseResult> => ipcRenderer.invoke('browse:fetch', args),
  searchVideos: (args: { site: string; query: string; page?: number }): Promise<SearchResult> =>
    ipcRenderer.invoke('search:query', args),
  getSuggestedVideos: (args: {
    url: string;
    forceRefresh?: boolean;
  }): Promise<SuggestedVideosResult> => ipcRenderer.invoke('videos:suggested', args),

  listBookmarks: (args?: { limit?: number; offset?: number }): Promise<BookmarkSummary[]> =>
    ipcRenderer.invoke('bookmarks:list', args),
  listBookmarkedUrls: (): Promise<string[]> => ipcRenderer.invoke('bookmarks:urls'),
  toggleBookmark: (
    payload: BookmarkTogglePayload
  ): Promise<{ bookmarked: boolean; item?: BookmarkSummary }> =>
    ipcRenderer.invoke('bookmarks:toggle', payload),
  searchBookmarks: (args: { query: string; limit?: number }): Promise<BookmarkSummary[]> =>
    ipcRenderer.invoke('bookmarks:search', args),

  listHistory: (args?: { limit?: number }): Promise<HistoryEntry[]> =>
    ipcRenderer.invoke('history:list', args),
  recordHistory: (entry: Omit<HistoryEntry, 'viewed_at'>): Promise<void> =>
    ipcRenderer.invoke('history:record', entry),
  clearHistory: (): Promise<void> => ipcRenderer.invoke('history:clear'),

  listDownloads: (): Promise<DownloadSummary[]> => ipcRenderer.invoke('downloads:list'),
  enqueueDownloads: (items: DownloadEnqueueItem[]): Promise<DownloadEnqueueResult> =>
    ipcRenderer.invoke('downloads:enqueue', items),
  pauseDownload: (jobId: string): Promise<DownloadSummary | undefined> =>
    ipcRenderer.invoke('downloads:pause', jobId),
  resumeDownload: (jobId: string): Promise<DownloadSummary | undefined> =>
    ipcRenderer.invoke('downloads:resume', jobId),
  cancelDownload: (args: { jobId: string; deletePart?: boolean }): Promise<DownloadSummary | undefined> =>
    ipcRenderer.invoke('downloads:cancel', args),
  pauseAllDownloads: (): Promise<void> => ipcRenderer.invoke('downloads:pauseAll'),
  resumeAllDownloads: (): Promise<void> => ipcRenderer.invoke('downloads:resumeAll'),
  clearCompletedDownloads: (): Promise<number> => ipcRenderer.invoke('downloads:clearCompleted'),
  openDownloadFolder: (targetPath: string): Promise<void> =>
    ipcRenderer.invoke('downloads:openFolder', targetPath),

  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
  setSettings: (patch: Partial<AppSettings>): Promise<AppSettings> =>
    ipcRenderer.invoke('settings:set', patch),
  pickDirectory: (defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke('settings:pickDirectory', defaultPath),
  pickExecutable: (defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke('settings:pickExecutable', defaultPath),
  importLegacyData: (): Promise<LegacyImportResult> =>
    ipcRenderer.invoke('legacy:import'),

  eromeFetchAlbum: (url: string): Promise<EromeAlbum> =>
    ipcRenderer.invoke('erome:fetchAlbum', url),
  eromeBrowse: (args?: {
    url?: string;
    page?: number;
    forceRefresh?: boolean;
  }): Promise<EromeBrowseResult> => ipcRenderer.invoke('erome:browse', args ?? {}),
  eromeSearch: (args: { query: string; page?: number }): Promise<EromeBrowseResult> =>
    ipcRenderer.invoke('erome:search', args),

  iss3AlbumsFetchAlbum: (url: string): Promise<EromeAlbum> =>
    ipcRenderer.invoke('iss3Albums:fetchAlbum', url),
  iss3AlbumsBrowse: (args?: {
    url?: string;
    page?: number;
    forceRefresh?: boolean;
  }): Promise<EromeBrowseResult> => ipcRenderer.invoke('iss3Albums:browse', args ?? {}),
  iss3AlbumsSearch: (args: { query: string; page?: number }): Promise<EromeBrowseResult> =>
    ipcRenderer.invoke('iss3Albums:search', args),

  coomerCreators: (args?: {
    query?: string;
    service?: string;
    sort?: string;
    page?: number;
    limit?: number;
  }): Promise<CoomerCreatorsResult> => ipcRenderer.invoke('coomer:creators', args ?? {}),
  coomerPosts: (args?: {
    service?: string;
    user?: string;
    query?: string;
    page?: number;
  }): Promise<CoomerPostsResult> => ipcRenderer.invoke('coomer:posts', args ?? {}),
  coomerPost: (args: {
    service: string;
    user: string;
    postId: string;
  }): Promise<CoomerPostDetail> => ipcRenderer.invoke('coomer:post', args),

  startPreview: (args: {
    url: string;
    resolutionPref?: string;
    directUrl?: string;
    referer?: string;
  }): Promise<PreviewSessionInfo> => ipcRenderer.invoke('preview:start', args),
  stopPreview: (token: string): Promise<void> =>
    ipcRenderer.invoke('preview:stop', token),
  setPreviewQos: (args: { token: string; paused: boolean }): Promise<void> =>
    ipcRenderer.invoke('preview:qos', args),
  openExternalPlayer: (
    streamUrl: string
  ): Promise<{ ok: boolean; player?: string; error?: string }> =>
    ipcRenderer.invoke('preview:openExternal', streamUrl),

  onTelemetryBatch: (callback: (batch: TelemetryBatch) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, batch: TelemetryBatch) => {
      callback(batch);
    };
    ipcRenderer.on('downloads:telemetry', listener);
    return () => ipcRenderer.removeListener('downloads:telemetry', listener);
  },
  onJobStateChanged: (callback: (summary: DownloadSummary) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, summary: DownloadSummary) => {
      callback(summary);
    };
    ipcRenderer.on('downloads:stateChanged', listener);
    return () => ipcRenderer.removeListener('downloads:stateChanged', listener);
  },
  onDownloadsBatchChanged: (callback: (summaries: DownloadSummary[]) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, summaries: DownloadSummary[]) => {
      callback(summaries);
    };
    ipcRenderer.on('downloads:batchChanged', listener);
    return () => ipcRenderer.removeListener('downloads:batchChanged', listener);
  },

  getVpnState: (): Promise<VpnState> => ipcRenderer.invoke('vpn:getState'),
  getVpnLocations: (args?: { forceRefresh?: boolean }): Promise<VpnLocation[]> =>
    ipcRenderer.invoke('vpn:getLocations', args),
  connectVpnSite: (args: { siteKey: string; region?: string }): Promise<VpnState> =>
    ipcRenderer.invoke('vpn:connectSite', args),
  connectVpnSites: (args: { siteKeys: string[]; region?: string }): Promise<VpnState> =>
    ipcRenderer.invoke('vpn:connectSites', args),
  disconnectVpnSite: (args: { siteKey: string }): Promise<VpnState> =>
    ipcRenderer.invoke('vpn:disconnectSite', args),
  disconnectAllVpn: (): Promise<VpnState> => ipcRenderer.invoke('vpn:disconnectAll'),
  openVpnLog: (): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('vpn:openLog'),
  onVpnStateChanged: (callback: (state: VpnState) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: VpnState) => {
      callback(state);
    };
    ipcRenderer.on('vpn:stateChanged', listener);
    return () => ipcRenderer.removeListener('vpn:stateChanged', listener);
  },
};

contextBridge.exposeInMainWorld('api', api);

export type HarbourApi = typeof api;
