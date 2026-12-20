import type { ProxyConfig, SiteSession } from './ipc';

export type ErrorCode =
  | 'CF_CHALLENGE_REQUIRED'
  | 'GEO_BLOCKED'
  | 'MANIFEST_EXPIRED'
  | 'MIRRORS_BLOCKED'
  | 'UNSUPPORTED_URL'
  | 'FFMPEG_FAILED'
  | 'DISK_FULL'
  | 'NETWORK_ERROR';

export type DownloadMode = 'hls_ts' | 'hls_fmp4' | 'mp4_range' | 'mp4_stream' | 'direct_file';

export type DownloadState =
  | 'queued'
  | 'resolving'
  | 'downloading'
  | 'remuxing'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DownloadStartSpec {
  job_id: string;
  page_url: string;
  title: string;
  dest_dir: string;
  output_path: string;
  part_path: string;
  mode: DownloadMode;
  workers: number;
  resolution_pref: string;
  reorder_buffer_mb: number;
  faststart: boolean;
  commit_seq: number;
  commit_byte_offset: number;
  total_segments: number;
  total_bytes: number;
  chunk_bitmask_b64?: string;
  resolved_url: string;
  resolved_headers: Record<string, string>;
  resolved_at: number;
  extension?: string;
}

export interface JobTelemetry {
  job_id: string;
  percent: number;
  speed_bps: number;
  eta_sec: number;
  done_segments: number;
  total_segments: number;
  bytes_downloaded: number;
}

export interface TelemetryBatch {
  ts: number;
  jobs: JobTelemetry[];
}

export interface VpnProxyConfig {
  enabled: boolean;
  proxyUrl: string;
  sites: string[];
}

export type SidecarCommand =
  | {
      id: string;
      cmd: 'sync_config';
      proxy: ProxyConfig;
      site_sessions: SiteSession[];
      vpn?: VpnProxyConfig;
    }
  | { id: string; cmd: 'ping' }
  | { id: string; cmd: 'sites.list' }
  | { id: string; cmd: 'sites.categories'; site: string }
  | { id: string; cmd: 'sites.probe'; site: string; timeout?: number }
  | { id: string; cmd: 'browse'; site: string; url: string; page: number }
  | { id: string; cmd: 'search'; site: string; query: string; page: number }
  | { id: string; cmd: 'metadata'; url: string }
  | { id: string; cmd: 'suggested'; url: string; force_refresh?: boolean }
  | { id: string; cmd: 'resolve'; url: string; resolution_pref: string }
  | { id: string; cmd: 'download.start'; job: DownloadStartSpec }
  | { id: string; cmd: 'download.pause'; job_id: string }
  | { id: string; cmd: 'download.cancel'; job_id: string; delete_part: boolean }
  | { id: string; cmd: 'erome.album'; url: string }
  | { id: string; cmd: 'erome.browse'; url: string; page: number }
  | { id: string; cmd: 'erome.search'; query: string; page: number }
  | { id: string; cmd: 'iss3_albums.album'; url: string }
  | { id: string; cmd: 'iss3_albums.browse'; url: string; page: number }
  | { id: string; cmd: 'iss3_albums.search'; query: string; page: number }
  | {
      id: string;
      cmd: 'coomer.creators';
      query?: string;
      service?: string;
      sort?: string;
      page?: number;
      limit?: number;
    }
  | { id: string; cmd: 'coomer.posts'; service?: string; user?: string; query?: string; page?: number }
  | { id: string; cmd: 'coomer.post'; service: string; user: string; post_id: string }
  | { id: string; cmd: 'preview.start'; page_url: string; resolution_pref: string; prefetch_count?: number; direct_url?: string; referer?: string }
  | { id: string; cmd: 'preview.stop'; token: string }
  | { id: string; cmd: 'preview.qos'; token: string; paused?: boolean }
  | {
      id: string;
      cmd: 'hanimetv.fetch';
      method: 'GET' | 'POST';
      url: string;
      headers?: Record<string, string>;
      body?: string;
    }
  | {
      id: string;
      cmd: 'hanimetv.extract_result';
      req_id: string;
      ok: boolean;
      sources?: Array<{ url: string; height?: number; width?: number; label?: string; kind?: string }>;
      error?: string;
    }
  | { id: string; cmd: 'vpn.probe'; proxyUrl: string; timeout?: number };

export type SidecarEvent =
  | { type: 'response'; id: string; ok: true; data: unknown }
  | { type: 'response'; id: string; ok: false; error_code: ErrorCode; message: string; host?: string }
  | { type: 'vpn.proxy_error'; status: number; message: string }
  | { type: 'hanimetv.extract_request'; req_id: string; slug: string }
  | {
      type: 'download.resolved';
      job_id: string;
      mode: DownloadMode;
      total_segments: number;
      total_bytes: number;
      resolved_url: string;
      headers: Record<string, string>;
      part_path: string;
      output_path: string;
      title?: string;
      site_name?: string;
      resolved_at: number;
    }
  | {
      type: 'download.checkpoint';
      job_id: string;
      commit_seq: number;
      commit_byte_offset: number;
      total_bytes?: number;
      total_segments?: number;
      chunk_bitmask_b64?: string;
    }
  | {
      type: 'download.state';
      job_id: string;
      state: 'downloading' | 'remuxing' | 'paused' | 'completed' | 'failed' | 'cancelled';
      output_path?: string;
      error_code?: ErrorCode;
      message?: string;
      host?: string;
    }
  | ({ type: 'telemetry.batch' } & TelemetryBatch);
