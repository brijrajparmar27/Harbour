import crypto from 'crypto';
import {
  DEFAULT_DISABLED_CATEGORIES,
  type AppSettings,
  type BookmarkSummary,
  type BrowseResult,
  type DownloadMode,
  type DownloadState,
  type DownloadSummary,
  type ErrorCode,
  type HistoryEntry,
  type SiteCategory,
  type SiteSession,
} from '../../shared/ipc';
import { getDatabase } from './sqlite';

export interface UpsertBookmarkInput {
  url: string;
  site_name: string;
  code?: string;
  title: string;
  thumbnail?: string;
  duration?: string;
  actresses?: string[];
  tags?: string[];
  created_at?: number;
}

interface RawBookmarkRow {
  url: string;
  site_name: string;
  code: string;
  title: string;
  thumbnail: string;
  duration: string;
  actresses: string;
  tags: string;
  created_at: number;
}

function mapBookmarkRow(row: RawBookmarkRow): BookmarkSummary {
  let actresses: string[] = [];
  let tags: string[] = [];
  try {
    actresses = JSON.parse(row.actresses || '[]') as string[];
  } catch {
    actresses = [];
  }
  try {
    tags = JSON.parse(row.tags || '[]') as string[];
  } catch {
    tags = [];
  }
  return {
    url: row.url,
    site_name: row.site_name,
    code: row.code,
    title: row.title,
    thumbnail: row.thumbnail,
    duration: row.duration,
    created_at: row.created_at,
    actresses,
    tags,
  };
}

/** Upsert bookmark via ON CONFLICT(url) DO UPDATE so FTS5 triggers stay in sync. */
export function upsertBookmark(input: UpsertBookmarkInput): BookmarkSummary {
  const db = getDatabase();
  const now = input.created_at ?? Date.now();
  const actresses = input.actresses ?? [];
  const tags = input.tags ?? [];
  const actressesText = actresses.join(' ');
  const tagsText = tags.join(' ');

  db.prepare(
    `INSERT INTO bookmarks (
       url, site_name, code, title, thumbnail, duration,
       actresses, tags, actresses_text, tags_text, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET
       site_name = excluded.site_name,
       code = excluded.code,
       title = excluded.title,
       thumbnail = excluded.thumbnail,
       duration = excluded.duration,
       actresses = excluded.actresses,
       tags = excluded.tags,
       actresses_text = excluded.actresses_text,
       tags_text = excluded.tags_text`
  ).run(
    input.url,
    input.site_name,
    input.code ?? '',
    input.title,
    input.thumbnail ?? '',
    input.duration ?? '',
    JSON.stringify(actresses),
    JSON.stringify(tags),
    actressesText,
    tagsText,
    now
  );

  const row = db
    .prepare(
      `SELECT url, site_name, code, title, thumbnail, duration, actresses, tags, created_at
       FROM bookmarks WHERE url = ?`
    )
    .get(input.url) as RawBookmarkRow;
  return mapBookmarkRow(row);
}

export function removeBookmark(url: string): boolean {
  const db = getDatabase();
  const info = db.prepare(`DELETE FROM bookmarks WHERE url = ?`).run(url);
  return info.changes > 0;
}

export function toggleBookmark(input: UpsertBookmarkInput): { bookmarked: boolean; item?: BookmarkSummary } {
  const db = getDatabase();
  const existing = db.prepare(`SELECT 1 FROM bookmarks WHERE url = ?`).get(input.url);
  if (existing) {
    removeBookmark(input.url);
    return { bookmarked: false };
  }
  const item = upsertBookmark(input);
  return { bookmarked: true, item };
}

export function listBookmarks(limit = 200, offset = 0): BookmarkSummary[] {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT url, site_name, code, title, thumbnail, duration, actresses, tags, created_at
       FROM bookmarks
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`
    )
    .all(limit, offset) as RawBookmarkRow[];
  return rows.map(mapBookmarkRow);
}

export function listBookmarkedUrls(): string[] {
  const db = getDatabase();
  const rows = db.prepare(`SELECT url FROM bookmarks`).all() as Array<{ url: string }>;
  return rows.map((r) => r.url);
}

function escapeLikePattern(q: string): string {
  return q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Search bookmarks using FTS5 trigram for >= 3 char queries and LIKE fallback for 1-2 char queries.
 */
export function searchBookmarks(query: string, limit = 100): BookmarkSummary[] {
  const db = getDatabase();
  const trimmed = query.trim();
  if (!trimmed) {
    return listBookmarks(limit, 0);
  }

  // Trigram tokenizer requires at least 3 characters; fall back to LIKE for 1-2 char queries.
  if (Array.from(trimmed).length < 3) {
    const pattern = `%${escapeLikePattern(trimmed)}%`;
    const rows = db
      .prepare(
        `SELECT url, site_name, code, title, thumbnail, duration, actresses, tags, created_at
         FROM bookmarks
         WHERE title LIKE ? ESCAPE '\\'
            OR code LIKE ? ESCAPE '\\'
            OR actresses_text LIKE ? ESCAPE '\\'
            OR tags_text LIKE ? ESCAPE '\\'
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(pattern, pattern, pattern, pattern, limit) as RawBookmarkRow[];
    return rows.map(mapBookmarkRow);
  }

  const ftsPhrase = `"${trimmed.replace(/"/g, '""')}"`;
  const rows = db
    .prepare(
      `SELECT b.url, b.site_name, b.code, b.title, b.thumbnail, b.duration,
              b.actresses, b.tags, b.created_at
       FROM bookmarks_fts f
       JOIN bookmarks b ON b.rowid = f.rowid
       WHERE bookmarks_fts MATCH ?
       ORDER BY f.rank
       LIMIT ?`
    )
    .all(ftsPhrase, limit) as RawBookmarkRow[];
  return rows.map(mapBookmarkRow);
}

export function recordHistory(entry: Omit<HistoryEntry, 'viewed_at'> & { viewed_at?: number }): void {
  const db = getDatabase();
  const now = entry.viewed_at ?? Date.now();
  db.prepare(
    `INSERT INTO history (url, site_name, title, thumbnail, duration, viewed_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET
       site_name = excluded.site_name,
       title = excluded.title,
       thumbnail = excluded.thumbnail,
       duration = excluded.duration,
       viewed_at = excluded.viewed_at`
  ).run(
    entry.url,
    entry.site_name,
    entry.title,
    entry.thumbnail ?? '',
    entry.duration ?? '',
    now
  );

  // Cap history to 200 most recent entries.
  db.prepare(
    `DELETE FROM history
     WHERE url NOT IN (
       SELECT url FROM history ORDER BY viewed_at DESC LIMIT 200
     )`
  ).run();
}

export function listHistory(limit = 200): HistoryEntry[] {
  const db = getDatabase();
  return db
    .prepare(
      `SELECT url, site_name, title, thumbnail, duration, viewed_at
       FROM history
       ORDER BY viewed_at DESC
       LIMIT ?`
    )
    .all(limit) as HistoryEntry[];
}

export function clearHistory(): void {
  const db = getDatabase();
  db.prepare(`DELETE FROM history`).run();
}

export function getBrowseCache(cacheKey: string): { result: BrowseResult; isStale: boolean } | null {
  const db = getDatabase();
  const row = db
    .prepare(`SELECT payload, expires_at FROM browse_cache WHERE cache_key = ?`)
    .get(cacheKey) as { payload: string; expires_at: number } | undefined;
  if (!row) return null;
  try {
    const result = JSON.parse(row.payload) as BrowseResult;
    return {
      result: { ...result, fromCache: true },
      isStale: Date.now() > row.expires_at,
    };
  } catch {
    return null;
  }
}

export function setBrowseCache(cacheKey: string, result: BrowseResult, ttlMs = 5 * 60 * 1000): void {
  const db = getDatabase();
  const now = Date.now();
  db.prepare(
    `INSERT INTO browse_cache (cache_key, payload, fetched_at, expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET
       payload = excluded.payload,
       fetched_at = excluded.fetched_at,
       expires_at = excluded.expires_at`
  ).run(cacheKey, JSON.stringify(result), now, now + ttlMs);
}

export function upsertSiteSession(session: SiteSession): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO site_sessions (site_key, active_host, cf_clearance, user_agent, cookies_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(site_key) DO UPDATE SET
       active_host = excluded.active_host,
       cf_clearance = excluded.cf_clearance,
       user_agent = excluded.user_agent,
       cookies_json = excluded.cookies_json,
       updated_at = excluded.updated_at`
  ).run(
    session.site_key,
    session.active_host,
    session.cf_clearance,
    session.user_agent,
    session.cookies_json,
    session.updated_at
  );
}

/** Clear IP-bound cf_clearance cookies in site_sessions for the given canonical site keys. */
export function clearSiteCfClearance(siteKeys: string[]): void {
  if (!siteKeys.length) return;
  const db = getDatabase();
  const selectStmt = db.prepare(
    `SELECT site_key, cookies_json FROM site_sessions WHERE site_key = ?`
  );
  const updateStmt = db.prepare(
    `UPDATE site_sessions
     SET cf_clearance = '', cookies_json = ?, updated_at = ?
     WHERE site_key = ?`
  );
  const now = Date.now();
  const tx = db.transaction((keys: string[]) => {
    for (const rawKey of keys) {
      const siteKey = rawKey.trim().toLowerCase();
      if (!siteKey) continue;
      const row = selectStmt.get(siteKey) as
        | { site_key: string; cookies_json: string }
        | undefined;
      if (!row) continue;
      let nextCookiesJson = '{}';
      try {
        const parsed = JSON.parse(row.cookies_json || '{}') as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          delete parsed.cf_clearance;
          nextCookiesJson = JSON.stringify(parsed);
        }
      } catch {
        nextCookiesJson = '{}';
      }
      updateStmt.run(nextCookiesJson, now, siteKey);
    }
  });
  tx(siteKeys);
}

/** Return the persistent device UDID for anonymous VeePN auth, creating it once if missing. */
export function getOrCreateVpnUdid(): string {
  const db = getDatabase();
  const row = db
    .prepare(`SELECT value FROM settings WHERE key = 'vpn_udid'`)
    .get() as { value: string } | undefined;
  const existing = (row?.value ?? '').trim();
  if (existing) return existing;

  const generated = crypto.randomUUID();
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('vpn_udid', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(generated);
  return generated;
}

export interface PersistedVpnConfig {
  region: string;
  sites: string[];
}

/** Load persisted VPN preferences from the settings table (defaults to region 'nl', no sites). */
export function getVpnConfig(): PersistedVpnConfig {
  const db = getDatabase();
  const row = db
    .prepare(`SELECT value FROM settings WHERE key = 'vpn_config'`)
    .get() as { value: string } | undefined;
  if (!row) {
    return { region: 'nl', sites: [] };
  }
  try {
    const parsed = JSON.parse(row.value) as Partial<PersistedVpnConfig>;
    const region = String(parsed.region || 'nl').trim().toLowerCase() || 'nl';
    const sites = Array.isArray(parsed.sites)
      ? Array.from(new Set(parsed.sites.map((s) => String(s).trim().toLowerCase()).filter(Boolean)))
      : [];
    return { region, sites };
  } catch {
    return { region: 'nl', sites: [] };
  }
}

/** Persist VPN preferences into the settings table. */
export function setVpnConfig(config: PersistedVpnConfig): PersistedVpnConfig {
  const db = getDatabase();
  const normalized: PersistedVpnConfig = {
    region: String(config.region || 'nl').trim().toLowerCase() || 'nl',
    sites: Array.isArray(config.sites)
      ? Array.from(new Set(config.sites.map((s) => String(s).trim().toLowerCase()).filter(Boolean)))
      : [],
  };
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('vpn_config', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(JSON.stringify(normalized));
  return normalized;
}

export function recordAppOpen(): { openCount: number; shouldShowStarPrompt: boolean } {
  const db = getDatabase();
  const countRow = db
    .prepare(`SELECT value FROM settings WHERE key = 'app_open_count'`)
    .get() as { value: string } | undefined;
  const starredRow = db
    .prepare(`SELECT value FROM settings WHERE key = 'star_prompt_starred'`)
    .get() as { value: string } | undefined;

  const prevCount = Number.parseInt(countRow?.value ?? '0', 10);
  const openCount = Number.isFinite(prevCount) && prevCount >= 0 ? prevCount + 1 : 1;
  const starred = starredRow?.value === '1';

  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('app_open_count', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(String(openCount));

  return {
    openCount,
    shouldShowStarPrompt: !starred && openCount > 0 && openCount % 3 === 0,
  };
}

export function markStarPromptDismissed(starred = false): void {
  if (!starred) return;
  const db = getDatabase();
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('star_prompt_starred', '1')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run();
}

// ---------------------------------------------------------------------------
// Settings & Downloads (SSOT)
// ---------------------------------------------------------------------------

const VALID_SITE_CATEGORIES = new Set<SiteCategory>([
  'jav',
  'hentai',
  'classic',
  'albums',
  'desi',
  'extreme',
]);

function normalizeDisabledCategories(raw: unknown): SiteCategory[] {
  if (!Array.isArray(raw)) return [];
  const out: SiteCategory[] = [];
  const seen = new Set<SiteCategory>();
  for (const item of raw) {
    const val = String(item).trim().toLowerCase() as SiteCategory;
    if (VALID_SITE_CATEGORIES.has(val) && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

export function getAppSettings(defaultDestDir: string): AppSettings {
  const db = getDatabase();
  const row = db
    .prepare(`SELECT value FROM settings WHERE key = 'app_settings'`)
    .get() as { value: string } | undefined;
  const proxyRow = db
    .prepare(`SELECT value FROM settings WHERE key = 'proxy_config'`)
    .get() as { value: string } | undefined;

  let proxyMode: 'none' | 'system' | 'custom' = 'none';
  let proxyUrl = '';
  if (proxyRow) {
    try {
      const p = JSON.parse(proxyRow.value) as { mode?: string; url?: string };
      if (p.mode === 'system' || p.mode === 'custom' || p.mode === 'none') {
        proxyMode = p.mode;
      }
      proxyUrl = String(p.url || '');
    } catch {
      // Ignore malformed proxy_config
    }
  }

  const defaults: AppSettings = {
    destDir: defaultDestDir,
    maxConcurrentDownloads: 3,
    workersPerVideo: 12,
    resolutionPref: 'best',
    reorderBufferMb: 64,
    faststart: false,
    proxyMode,
    proxyUrl,
    externalPlayer: 'auto',
    externalPlayerPath: '',
    disabledSites: [],
    disabledCategories: [...DEFAULT_DISABLED_CATEGORIES],
  };
  if (!row) return defaults;
  try {
    const parsed = JSON.parse(row.value) as Partial<AppSettings>;
    const disabledSites = Array.isArray(parsed.disabledSites)
      ? Array.from(
          new Set(parsed.disabledSites.map((s) => String(s).trim().toLowerCase()).filter(Boolean))
        )
      : [];
    const disabledCategories =
      parsed.disabledCategories === undefined
        ? [...DEFAULT_DISABLED_CATEGORIES]
        : normalizeDisabledCategories(parsed.disabledCategories);
    return {
      destDir: parsed.destDir || defaults.destDir,
      maxConcurrentDownloads: Math.max(1, Math.min(6, Number(parsed.maxConcurrentDownloads) || 3)),
      workersPerVideo: Math.max(1, Math.min(16, Number(parsed.workersPerVideo) || 12)),
      resolutionPref: parsed.resolutionPref || 'best',
      reorderBufferMb: Math.max(8, Math.min(128, Number(parsed.reorderBufferMb) || 64)),
      faststart: Boolean(parsed.faststart),
      proxyMode: parsed.proxyMode ?? proxyMode,
      proxyUrl: parsed.proxyUrl ?? proxyUrl,
      externalPlayer: parsed.externalPlayer ?? 'auto',
      externalPlayerPath: parsed.externalPlayerPath ?? '',
      disabledSites,
      disabledCategories,
    };
  } catch {
    return defaults;
  }
}

export function setAppSettings(settings: AppSettings): AppSettings {
  const db = getDatabase();
  const proxyMode = settings.proxyMode ?? 'none';
  const proxyUrl = (settings.proxyUrl ?? '').trim();
  const disabledSites = Array.isArray(settings.disabledSites)
    ? Array.from(
        new Set(settings.disabledSites.map((s) => String(s).trim().toLowerCase()).filter(Boolean))
      )
    : [];
  const disabledCategories =
    settings.disabledCategories === undefined
      ? [...DEFAULT_DISABLED_CATEGORIES]
      : normalizeDisabledCategories(settings.disabledCategories);
  const normalized: AppSettings = {
    ...settings,
    maxConcurrentDownloads: Math.max(1, Math.min(6, Number(settings.maxConcurrentDownloads) || 3)),
    workersPerVideo: Math.max(1, Math.min(16, Number(settings.workersPerVideo) || 12)),
    reorderBufferMb: Math.max(8, Math.min(128, Number(settings.reorderBufferMb) || 64)),
    faststart: Boolean(settings.faststart),
    proxyMode,
    proxyUrl,
    externalPlayer: settings.externalPlayer ?? 'auto',
    externalPlayerPath: (settings.externalPlayerPath ?? '').trim(),
    disabledSites,
    disabledCategories,
  };
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('app_settings', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(JSON.stringify(normalized));
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('proxy_config', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(JSON.stringify({ mode: proxyMode, url: proxyUrl }));
  return normalized;
}

export interface FullDownloadRow extends DownloadSummary {
  chunk_bitmask: Buffer | null;
  resolved_url: string;
  resolved_headers: string;
  resolved_at: number;
}

const DOWNLOAD_SUMMARY_COLS = `
  id, page_url, site_name, title, thumbnail_url, dest_dir, output_path, part_path,
  mode, state, priority, total_segments, commit_seq, commit_byte_offset, total_bytes,
  error_code, error_message, created_at, updated_at
`;

export function listDownloads(limit = 500): DownloadSummary[] {
  const db = getDatabase();
  return db
    .prepare(
      `SELECT ${DOWNLOAD_SUMMARY_COLS}
       FROM downloads
       ORDER BY
         CASE state
           WHEN 'downloading' THEN 0
           WHEN 'remuxing' THEN 1
           WHEN 'resolving' THEN 2
           WHEN 'queued' THEN 3
           WHEN 'paused' THEN 4
           WHEN 'failed' THEN 5
           WHEN 'completed' THEN 6
           ELSE 7
         END,
         priority DESC,
         created_at DESC
       LIMIT ?`
    )
    .all(limit) as DownloadSummary[];
}

export function getDownloadById(id: string): FullDownloadRow | undefined {
  const db = getDatabase();
  return db
    .prepare(`SELECT * FROM downloads WHERE id = ?`)
    .get(id) as FullDownloadRow | undefined;
}

export function getActiveDownloadByUrl(pageUrl: string): DownloadSummary | undefined {
  const db = getDatabase();
  return db
    .prepare(
      `SELECT ${DOWNLOAD_SUMMARY_COLS}
       FROM downloads
       WHERE page_url = ? AND state IN ('queued','resolving','downloading','remuxing','paused')
       LIMIT 1`
    )
    .get(pageUrl) as DownloadSummary | undefined;
}

export interface InsertDownloadJobInput {
  id: string;
  page_url: string;
  site_name: string;
  title: string;
  thumbnail_url: string;
  dest_dir: string;
  mode?: DownloadMode;
  priority: number;
  resolved_url?: string;
  resolved_headers?: Record<string, string>;
  resolved_at?: number;
  now: number;
}

export function insertDownloadJob(row: InsertDownloadJobInput): DownloadSummary {
  const db = getDatabase();
  const mode: DownloadMode = row.mode ?? 'hls_ts';
  const resolvedHeaders = JSON.stringify(row.resolved_headers ?? {});
  db.prepare(
    `INSERT INTO downloads (
       id, page_url, site_name, title, thumbnail_url, dest_dir,
       mode, state, priority, resolved_url, resolved_headers, resolved_at,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.page_url,
    row.site_name,
    row.title,
    row.thumbnail_url,
    row.dest_dir,
    mode,
    row.priority,
    row.resolved_url ?? '',
    resolvedHeaders,
    row.resolved_at ?? 0,
    row.now,
    row.now
  );
  return getDownloadById(row.id) as DownloadSummary;
}

export function insertDownloadJobsBatch(
  rows: InsertDownloadJobInput[]
): {
  enqueued: DownloadSummary[];
  duplicates: DownloadSummary[];
  rejected: Array<{ url: string; reason: string }>;
} {
  const db = getDatabase();
  const enqueued: DownloadSummary[] = [];
  const duplicates: DownloadSummary[] = [];
  const rejected: Array<{ url: string; reason: string }> = [];

  const checkDupStmt = db.prepare(
    `SELECT ${DOWNLOAD_SUMMARY_COLS}
     FROM downloads
     WHERE page_url = ? AND state IN ('queued','resolving','downloading','remuxing','paused')
     LIMIT 1`
  );
  const insertStmt = db.prepare(
    `INSERT INTO downloads (
       id, page_url, site_name, title, thumbnail_url, dest_dir,
       mode, state, priority, resolved_url, resolved_headers, resolved_at,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`
  );
  const getByIdStmt = db.prepare(`SELECT ${DOWNLOAD_SUMMARY_COLS} FROM downloads WHERE id = ?`);

  const runTx = db.transaction((items: InsertDownloadJobInput[]) => {
    for (const row of items) {
      const existing = checkDupStmt.get(row.page_url) as DownloadSummary | undefined;
      if (existing) {
        duplicates.push(existing);
        continue;
      }
      try {
        const mode: DownloadMode = row.mode ?? 'hls_ts';
        const resolvedHeaders = JSON.stringify(row.resolved_headers ?? {});
        insertStmt.run(
          row.id,
          row.page_url,
          row.site_name,
          row.title,
          row.thumbnail_url,
          row.dest_dir,
          mode,
          row.priority,
          row.resolved_url ?? '',
          resolvedHeaders,
          row.resolved_at ?? 0,
          row.now,
          row.now
        );
        const created = getByIdStmt.get(row.id) as DownloadSummary | undefined;
        if (created) enqueued.push(created);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('UNIQUE constraint')) {
          const dup = checkDupStmt.get(row.page_url) as DownloadSummary | undefined;
          if (dup) {
            duplicates.push(dup);
            continue;
          }
        }
        rejected.push({ url: row.page_url, reason: msg });
      }
    }
  });

  runTx(rows);
  return { enqueued, duplicates, rejected };
}

export function recoverInterruptedDownloads(): number {
  const db = getDatabase();
  const info = db
    .prepare(
      `UPDATE downloads
       SET state = 'paused', updated_at = ?
       WHERE state IN ('resolving', 'downloading', 'remuxing')`
    )
    .run(Date.now());
  return info.changes;
}

export function listNextQueuedDownloads(limit: number): FullDownloadRow[] {
  const db = getDatabase();
  return db
    .prepare(
      `SELECT * FROM downloads
       WHERE state = 'queued'
       ORDER BY priority DESC, created_at ASC
       LIMIT ?`
    )
    .all(limit) as FullDownloadRow[];
}

export function listNextQueuedByLane(lane: 'video' | 'file', limit: number): FullDownloadRow[] {
  if (limit <= 0) return [];
  const db = getDatabase();
  const modeFilter = lane === 'file' ? `mode = 'direct_file'` : `mode != 'direct_file'`;
  return db
    .prepare(
      `SELECT * FROM downloads
       WHERE state = 'queued' AND ${modeFilter}
       ORDER BY priority DESC, created_at ASC
       LIMIT ?`
    )
    .all(limit) as FullDownloadRow[];
}

export function listActiveDownloads(): FullDownloadRow[] {
  const db = getDatabase();
  return db
    .prepare(
      `SELECT * FROM downloads
       WHERE state IN ('resolving', 'downloading', 'remuxing')`
    )
    .all() as FullDownloadRow[];
}

export function countActiveDownloads(): number {
  const db = getDatabase();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM downloads WHERE state IN ('resolving', 'downloading', 'remuxing')`
    )
    .get() as { cnt: number };
  return row.cnt;
}

export function countActiveDownloadsByLane(): { video: number; file: number } {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT
         SUM(CASE WHEN mode = 'direct_file' THEN 1 ELSE 0 END) AS file_cnt,
         SUM(CASE WHEN mode != 'direct_file' THEN 1 ELSE 0 END) AS video_cnt
       FROM downloads
       WHERE state IN ('resolving', 'downloading', 'remuxing')`
    )
    .get() as { file_cnt: number | null; video_cnt: number | null };
  return {
    video: Number(rows?.video_cnt ?? 0),
    file: Number(rows?.file_cnt ?? 0),
  };
}

export function updateDownloadState(
  id: string,
  state: DownloadState,
  extra?: {
    output_path?: string;
    error_code?: ErrorCode | '';
    error_message?: string;
  }
): DownloadSummary | undefined {
  const db = getDatabase();
  const now = Date.now();
  db.prepare(
    `UPDATE downloads
     SET state = ?,
         output_path = COALESCE(?, output_path),
         error_code = COALESCE(?, error_code),
         error_message = COALESCE(?, error_message),
         updated_at = ?
     WHERE id = ?`
  ).run(
    state,
    extra?.output_path ?? null,
    extra?.error_code ?? null,
    extra?.error_message ?? null,
    now,
    id
  );
  return getDownloadById(id);
}

export function updateDownloadResolved(
  id: string,
  data: {
    mode: DownloadMode;
    total_segments: number;
    total_bytes: number;
    resolved_url: string;
    resolved_headers: Record<string, string>;
    part_path: string;
    output_path: string;
    resolved_at: number;
    title?: string;
    site_name?: string;
  }
): DownloadSummary | undefined {
  const db = getDatabase();
  db.prepare(
    `UPDATE downloads
     SET mode = ?,
         total_segments = ?,
         total_bytes = ?,
         resolved_url = ?,
         resolved_headers = ?,
         part_path = ?,
         output_path = ?,
         resolved_at = ?,
         title = COALESCE(NULLIF(?, ''), title),
         site_name = COALESCE(NULLIF(?, ''), site_name),
         updated_at = ?
     WHERE id = ?`
  ).run(
    data.mode,
    data.total_segments,
    data.total_bytes,
    data.resolved_url,
    JSON.stringify(data.resolved_headers || {}),
    data.part_path,
    data.output_path,
    data.resolved_at,
    data.title ?? '',
    data.site_name ?? '',
    Date.now(),
    id
  );
  return getDownloadById(id);
}

export function updateDownloadCheckpoint(
  id: string,
  data: {
    commit_seq: number;
    commit_byte_offset: number;
    total_bytes?: number;
    total_segments?: number;
    chunk_bitmask_b64?: string;
  }
): void {
  const db = getDatabase();
  const bitmaskBuf = data.chunk_bitmask_b64
    ? Buffer.from(data.chunk_bitmask_b64, 'base64')
    : null;
  db.prepare(
    `UPDATE downloads
     SET commit_seq = ?,
         commit_byte_offset = ?,
         total_bytes = COALESCE(?, total_bytes),
         total_segments = COALESCE(?, total_segments),
         chunk_bitmask = COALESCE(?, chunk_bitmask),
         updated_at = ?
     WHERE id = ?`
  ).run(
    data.commit_seq,
    data.commit_byte_offset,
    data.total_bytes ?? null,
    data.total_segments ?? null,
    bitmaskBuf,
    Date.now(),
    id
  );
}

export function clearCompletedDownloads(): number {
  const db = getDatabase();
  const info = db
    .prepare(`DELETE FROM downloads WHERE state IN ('completed', 'cancelled')`)
    .run();
  return info.changes;
}

export function loadThumbIndex(): Array<{ hash: string; ext: string }> {
  try {
    const db = getDatabase();
    return db.prepare(`SELECT hash, ext FROM thumb_index`).all() as Array<{ hash: string; ext: string }>;
  } catch {
    return [];
  }
}

export function upsertThumbIndex(hash: string, ext: string): void {
  try {
    const db = getDatabase();
    db.prepare(
      `INSERT INTO thumb_index (hash, ext) VALUES (?, ?)
       ON CONFLICT(hash) DO UPDATE SET ext = excluded.ext`
    ).run(hash, ext);
  } catch {
    // Best-effort index persistence (safe when DB is not initialized in unit tests)
  }
}

export function deleteThumbIndex(hashes: string[]): void {
  if (hashes.length === 0) return;
  try {
    const db = getDatabase();
    const stmt = db.prepare(`DELETE FROM thumb_index WHERE hash = ?`);
    const tx = db.transaction((items: string[]) => {
      for (const h of items) {
        stmt.run(h);
      }
    });
    tx(hashes);
  } catch {
    // Best-effort cleanup
  }
}
