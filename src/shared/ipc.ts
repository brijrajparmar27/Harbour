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

export type SiteKind = 'video' | 'album';
export type SiteCategory = 'jav' | 'hentai' | 'classic' | 'albums' | 'desi' | 'extreme';

export const DEFAULT_DISABLED_CATEGORIES: SiteCategory[] = ['desi', 'extreme'];

export interface SiteInfo {
  key: string;
  name: string;
  defaultUrl: string;
  kind?: SiteKind;
  category?: SiteCategory;
  mirrors?: string[];
  hostPatterns?: string[];
  supportsCf?: boolean;
  maxConcurrentJobs?: number;
}

export type SiteHealthState =
  | 'checking'
  | 'ok'
  | 'cf_required'
  | 'geo_blocked'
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
  vpnEligible?: boolean;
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

export interface VideoWatchMetadata {
  title?: string;
  thumbnail?: string;
  duration?: string;
  release_date?: string;
  director?: string;
  studio?: string;
  series?: string;
  actress?: string[];
  tags?: string[];
  views?: string;
  author?: string;
  code?: string;
}

export interface SuggestedVideosResult {
  url: string;
  site_key: string;
  items: VideoCard[];
  metadata?: VideoWatchMetadata;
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

export interface CoomerExternalLink {
  url: string;
  host: string;
  label: string;
}

export interface CoomerCreator {
  id: string;
  name: string;
  service: string;
  indexed: number;
  updated: number;
  favorited: number;
  avatar: string;
  url: string;
  post_count?: number;
}

export interface CoomerCreatorsResult {
  query: string;
  service: string;
  sort: string;
  page: number;
  total: number;
  items: CoomerCreator[];
  has_more: boolean;
}

export interface CoomerPostSummary {
  id: string;
  user: string;
  service: string;
  creator_name: string;
  title: string;
  excerpt: string;
  published: string;
  thumbnail: string;
  url: string;
  image_count: number;
  video_count: number;
  attachment_count: number;
  external_links: CoomerExternalLink[];
}

export interface CoomerPostsResult {
  creator?: CoomerCreator;
  page: number;
  query: string;
  items: CoomerPostSummary[];
  has_more: boolean;
}

export interface CoomerAttachment {
  id: string;
  kind: 'video' | 'image';
  url: string;
  thumbnail: string;
  media_src: string;
  filename: string;
  ext: string;
  referer: string;
}

export interface CoomerPostDetail {
  site_key: 'coomer';
  site_name: 'Coomer';
  id: string;
  user: string;
  service: string;
  creator_name: string;
  title: string;
  body_text: string;
  published: string;
  url: string;
  sub_dir: string;
  items: CoomerAttachment[];
  external_links: CoomerExternalLink[];
  image_count: number;
  video_count: number;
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
  disabledSites?: string[];
  disabledCategories?: SiteCategory[];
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
  appOpenCount: number;
  shouldShowStarPrompt: boolean;
}

export type SidecarState = 'stopped' | 'starting' | 'ready' | 'crashed' | 'failed';

export interface SidecarStatus {
  state: SidecarState;
  port: number | null;
  pid: number | null;
  restartCount: number;
  lastError: string | null;
}

export interface UpdateAssetInfo {
  name: string;
  downloadUrl: string;
  size: number;
}

export interface UpdateCheckResult {
  status: 'up-to-date' | 'update-available' | 'error';
  currentVersion: string;
  latestVersion: string | null;
  tagName: string | null;
  releaseName: string | null;
  releaseUrl: string | null;
  releaseNotes: string | null;
  publishedAt: string | null;
  asset: UpdateAssetInfo | null;
  checkedAt: number;
  error?: string;
}

export interface VpnLocation {
  id: string;
  name: string;
  phrases: string[];
  region: string;
  countryCode: string;
  type: 0 | 1;
  proxyType: 0 | 1;
  icon_status: number;
  icon_name: string;
  weight?: string | number;
  isOptimal?: boolean;
}

export type VpnConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface VpnState {
  status: VpnConnectionStatus;
  region: string;
  locationName: string;
  activeServerIp: string | null;
  proxyUrl: string;
  sites: string[];
  locations: VpnLocation[];
  lastError: string | null;
  latencyMs?: number | null;
}

export type { DownloadMode, DownloadState, ErrorCode, TelemetryBatch };
