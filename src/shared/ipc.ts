import type { DownloadMode, DownloadState, ErrorCode, TelemetryBatch } from './ws-protocol';

export interface ProxyConfig {
  mode: 'none' | 'system' | 'custom';
  url: string;
}

export interface SiteSession {
  site_key: string;
  active_host: string;
  cf_clearance: string;
  user_agent: string;
  cookies_json: string;
  updated_at: number;
}

export interface VideoCard {
  url: string;
  site_name: string;
  code?: string;
  title: string;
  thumbnail: string;
  duration: string;
  date?: string;
  author?: string;
  views?: string;
  tags?: string[];
}

export interface SiteInfo {
  key: string;
  name: string;
  defaultUrl: string;
}

export type SiteHealthState =
  | 'checking'
  | 'ok'
  | 'cf_required'
  | 'blocked'
  | 'timeout'
  | 'empty'
  | 'error';

export interface SiteProbeResult {
  site: string;
  name: string;
  available: boolean;
  status: SiteHealthState;
  reason?: string;
  host?: string;
  latencyMs?: number;
  browseResult?: BrowseResult;
}

export interface CategoryInfo {
  name: string;
  url: string;
}

export interface BrowseResult {
  site: string;
  site_name: string;
  url: string;
  page: number;
  items: VideoCard[];
  has_more: boolean;
  fromCache?: boolean;
  isStale?: boolean;
}

export interface SearchResult {
  site: string;
  site_name: string;
  query: string;
  page: number;
  items: VideoCard[];
  has_more: boolean;
}

export interface BookmarkSummary {
  url: string;
  site_name: string;
  code: string;
  title: string;
  thumbnail: string;
  duration: string;
  created_at: number;
  actresses?: string[];
  tags?: string[];
}

export interface HistoryEntry {
  url: string;
  site_name: string;
  title: string;
  thumbnail: string;
  duration: string;
  viewed_at: number;
}

export interface DownloadSummary {
  id: string;
  page_url: string;
  site_name: string;
  title: string;
  thumbnail_url: string;
  dest_dir: string;
  output_path: string;
  part_path: string;
  mode: DownloadMode;
  state: DownloadState;
  priority: number;
  total_segments: number;
  commit_seq: number;
  commit_byte_offset: number;
  total_bytes: number;
  error_code: ErrorCode | '';
  error_message: string;
  created_at: number;
  updated_at: number;
}

export interface EromeMediaItem {
  id: string;
  kind: 'video' | 'image';
  url: string;
  thumbnail: string;
  media_src: string;
  filename: string;
  ext: string;
  referer: string;
}

export interface EromeAlbumCard {
  id: string;
  url: string;
  title: string;
  thumbnail: string;
  author: string;
  video_count: number;
  image_count: number;
}

export interface EromeBrowseResult {
  url: string;
  page: number;
  query?: string;
  items: EromeAlbumCard[];
  has_more: boolean;
  fromCache?: boolean;
}

export interface EromeAlbum {
  site_key: string;
  site_name: string;
  url: string;
  title: string;
  sub_dir: string;
  author: string;
  cover: string;
  items: EromeMediaItem[];
  video_count: number;
  image_count: number;
}

export type DownloadBucket = 'videos' | 'albums';

export interface DownloadEnqueueItem {
  url: string;
  title?: string;
  site_name?: string;
  thumbnail_url?: string;
  priority?: number;
  bucket?: DownloadBucket;
  sub_dir?: string;
  mode?: DownloadMode;
  resolved_url?: string;
  headers?: Record<string, string>;
  extension?: string;
}

export interface DownloadEnqueueResult {
  enqueued: DownloadSummary[];
  duplicates: DownloadSummary[];
  rejected: Array<{ url: string; reason: string }>;
}

export type ExternalPlayerKind = 'auto' | 'mpv' | 'vlc' | 'iina' | 'custom';

export interface AppSettings {
  destDir: string;
  maxConcurrentDownloads: number;
  workersPerVideo: number;
  resolutionPref: string;
  reorderBufferMb: number;
  faststart: boolean;
  proxyMode?: ProxyConfig['mode'];
  proxyUrl?: string;
  externalPlayer?: ExternalPlayerKind;
  externalPlayerPath?: string;
}

export interface PreviewSessionInfo {
  token: string;
  mode: 'hls' | 'direct';
  title: string;
  site_key: string;
  url: string;
  total_segments: number;
}

export interface LegacyImportResult {
  migrated: boolean;
  skipped?: boolean;
  bookmarks: number;
  favoriteTags: number;
  history: number;
  downloads: number;
  siteSessions: number;
  settingsUpdated: boolean;
  sourceDir?: string;
}

export interface InitialStatePayload {
  bookmarks: BookmarkSummary[];
  downloads: DownloadSummary[];
  sidecarStatus: SidecarStatus;
  bootTimings: {
    dbOpenMs: number;
  };
}

export type SidecarState = 'stopped' | 'starting' | 'ready' | 'crashed' | 'failed';

export interface SidecarStatus {
  state: SidecarState;
  port: number | null;
  pid: number | null;
  restartCount: number;
  lastError: string | null;
}

export type { DownloadMode, DownloadState, ErrorCode, TelemetryBatch };
