import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { LegacyImportResult } from '../../shared/ipc';
import { getAppSettings, setAppSettings } from './repositories';
import { getDatabase } from './sqlite';

const CODE_RE = /([a-zA-Z]{2,6}[ _-]?\d{3,6})/;

function extractCode(titleOrUrl: string): string {
  const m = CODE_RE.exec(titleOrUrl || '');
  if (!m) return '';
  return m[1].toUpperCase().replace(/\s+/g, '').replace(/_/g, '-');
}

function inferSiteKey(urlOrHost: string): string {
  const s = (urlOrHost || '').toLowerCase();
  if (s.includes('jable') || s.includes('fs1.app')) return 'jable';
  if (s.includes('missav')) return 'missav';
  if (s.includes('supjav')) return 'supjav';
  if (s.includes('hanime1')) return 'hanime1';
  if (s.includes('hanime.tv') || s.includes('hanimetv')) return 'hanimetv';
  if (s.includes('tnaflix')) return 'tnaflix';
  return s;
}

function inferSiteName(url: string): string {
  const key = inferSiteKey(url);
  switch (key) {
    case 'jable':
      return 'JableTV';
    case 'missav':
      return 'MissAV';
    case 'supjav':
      return 'SupJav';
    case 'hanime1':
      return 'Hanime1';
    case 'hanimetv':
      return 'HanimeTV';
    case 'tnaflix':
      return 'TnaFlix';
    default:
      try {
        return new URL(url).hostname || 'Unknown';
      } catch {
        return 'Unknown';
      }
  }
}

export function resolveLegacyDataDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'FetchJAV');
  }
  return path.join(os.homedir(), 'FetchJAV');
}

function readJsonWithFallback(primaryPath: string, fallbackPath?: string): Record<string, unknown> | null {
  for (const p of [primaryPath, fallbackPath]) {
    if (!p) continue;
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next fallback
    }
  }
  return null;
}

/** Minimal RFC 4180 CSV parser supporting quoted fields, escaped quotes, and UTF-8-SIG BOM. */
function parseCsvRows(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

export function runLegacyMigration(opts?: {
  defaultDestDir?: string;
  legacyDir?: string;
  force?: boolean;
}): LegacyImportResult {
  const db = getDatabase();
  const alreadyRow = db
    .prepare(`SELECT value FROM settings WHERE key = 'legacy_migrated'`)
    .get() as { value: string } | undefined;

  if (alreadyRow && !opts?.force) {
    return {
      migrated: false,
      skipped: true,
      bookmarks: 0,
      favoriteTags: 0,
      history: 0,
      downloads: 0,
      siteSessions: 0,
      settingsUpdated: false,
    };
  }

  const legacyDir = opts?.legacyDir ?? resolveLegacyDataDir();
  const defaultDestDir = opts?.defaultDestDir ?? path.join(os.homedir(), 'Downloads', 'Harbour');

  const prefs = readJsonWithFallback(
    path.join(legacyDir, 'ui_prefs.json'),
    path.join(legacyDir, 'ui_prefs.json.bak')
  );
  const cfOverrides = readJsonWithFallback(path.join(legacyDir, 'cf_overrides.json'));
  const csvPath = path.join(legacyDir, 'download_queue.csv');
  const csvRows = fs.existsSync(csvPath) ? parseCsvRows(fs.readFileSync(csvPath, 'utf8')) : [];

  let bookmarksCount = 0;
  let tagsCount = 0;
  let historyCount = 0;
  let downloadsCount = 0;
  let sessionsCount = 0;
  let settingsUpdated = false;

  const tx = db.transaction(() => {
    const now = Date.now();

    if (prefs) {
      // 1. saved_videos -> bookmarks (ON CONFLICT(url) DO UPDATE so FTS5 triggers stay in sync)
      const upsertBookmarkStmt = db.prepare(
        `INSERT INTO bookmarks (
           url, site_name, code, title, thumbnail, duration,
           actresses, tags, actresses_text, tags_text, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET
           site_name = excluded.site_name,
           code = COALESCE(NULLIF(excluded.code, ''), bookmarks.code),
           title = excluded.title,
           thumbnail = COALESCE(NULLIF(excluded.thumbnail, ''), bookmarks.thumbnail),
           duration = COALESCE(NULLIF(excluded.duration, ''), bookmarks.duration),
           actresses = excluded.actresses,
           tags = excluded.tags,
           actresses_text = excluded.actresses_text,
           tags_text = excluded.tags_text`
      );

      const savedVideos = Array.isArray(prefs.saved_videos) ? prefs.saved_videos : [];
      for (const item of savedVideos) {
        if (!item || typeof item !== 'object') continue;
        const v = item as Record<string, unknown>;
        const url = String(v.url || '').trim();
        if (!url) continue;
        const title = String(v.title || v.name || url).trim();
        const siteName = String(v.site_name || v.site || inferSiteName(url));
        const actresses = Array.isArray(v.actresses) ? v.actresses.map(String) : [];
        const tags = Array.isArray(v.tags) ? v.tags.map(String) : [];
        const code = String(v.code || extractCode(title) || extractCode(url));
        const createdAt = Number(v.saved_at || v.created_at) || now;

        upsertBookmarkStmt.run(
          url,
          siteName,
          code,
          title,
          String(v.thumbnail || v.cover || ''),
          String(v.duration || ''),
          JSON.stringify(actresses),
          JSON.stringify(tags),
          actresses.join(' '),
          tags.join(' '),
          createdAt
        );
        bookmarksCount++;
      }

      // 2. favorite_tags -> favorite_tags
      const insertTagStmt = db.prepare(
        `INSERT OR IGNORE INTO favorite_tags (name, kind, created_at) VALUES (?, ?, ?)`
      );
      const favTags = Array.isArray(prefs.favorite_tags) ? prefs.favorite_tags : [];
      for (const t of favTags) {
        if (typeof t === 'string' && t.trim()) {
          const info = insertTagStmt.run(t.trim(), 'tag', now);
          if (info.changes > 0) tagsCount++;
        } else if (t && typeof t === 'object') {
          const obj = t as Record<string, unknown>;
          const name = String(obj.name || '').trim();
          const kind = obj.kind === 'actress' ? 'actress' : 'tag';
          if (name) {
            const info = insertTagStmt.run(name, kind, now);
            if (info.changes > 0) tagsCount++;
          }
        }
      }

      // 3. view_history -> history
      const insertHistStmt = db.prepare(
        `INSERT OR IGNORE INTO history (url, site_name, title, thumbnail, duration, viewed_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      const viewHist = Array.isArray(prefs.view_history) ? prefs.view_history : [];
      for (const h of viewHist) {
        if (!h || typeof h !== 'object') continue;
        const obj = h as Record<string, unknown>;
        const url = String(obj.url || '').trim();
        if (!url) continue;
        const info = insertHistStmt.run(
          url,
          String(obj.site_name || obj.site || inferSiteName(url)),
          String(obj.title || obj.name || url),
          String(obj.thumbnail || obj.cover || ''),
          String(obj.duration || ''),
          Number(obj.viewed_at || obj.timestamp) || now
        );
        if (info.changes > 0) historyCount++;
      }

      // 4. download_history -> downloads (state = 'completed')
      const hasCompletedStmt = db.prepare(
        `SELECT 1 FROM downloads WHERE page_url = ? AND state = 'completed' LIMIT 1`
      );
      const insertCompletedStmt = db.prepare(
        `INSERT INTO downloads (
           id, page_url, site_name, title, dest_dir, output_path, mode, state,
           priority, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'hls_ts', 'completed', 0, ?, ?)`
      );
      const dlHist = Array.isArray(prefs.download_history) ? prefs.download_history : [];
      for (const d of dlHist) {
        if (!d || typeof d !== 'object') continue;
        const obj = d as Record<string, unknown>;
        const url = String(obj.url || '').trim();
        if (!url || hasCompletedStmt.get(url)) continue;
        const dest = String(obj.dest || obj.dest_dir || defaultDestDir);
        const title = String(obj.name || obj.title || url);
        insertCompletedStmt.run(
          crypto.randomUUID(),
          url,
          inferSiteName(url),
          title,
          dest,
          '',
          Number(obj.ts || obj.created_at) || now,
          now
        );
        downloadsCount++;
      }

      // 5. Core settings
      const current = getAppSettings(defaultDestDir);
      const next = { ...current };
      let changed = false;

      if (typeof prefs.default_download_folder === 'string' && prefs.default_download_folder.trim()) {
        next.destDir = prefs.default_download_folder.trim();
        changed = true;
      } else if (typeof prefs.download_dir === 'string' && prefs.download_dir.trim()) {
        next.destDir = prefs.download_dir.trim();
        changed = true;
      }

      if (typeof prefs.resolution_pref === 'string' && prefs.resolution_pref.trim()) {
        next.resolutionPref = prefs.resolution_pref.trim();
        changed = true;
      }
      if (typeof prefs.max_concurrent === 'number' && prefs.max_concurrent > 0) {
        next.maxConcurrentDownloads = prefs.max_concurrent;
        changed = true;
      }
      if (typeof prefs.workers_per_video === 'number' && prefs.workers_per_video > 0) {
        next.workersPerVideo = prefs.workers_per_video;
        changed = true;
      }

      const rawProxyMode = String(prefs.proxy_mode || '').toLowerCase();
      if (rawProxyMode === 'manual' || rawProxyMode === 'custom') {
        next.proxyMode = 'custom';
        changed = true;
      } else if (rawProxyMode === 'system') {
        next.proxyMode = 'system';
        changed = true;
      } else if (rawProxyMode === 'direct' || rawProxyMode === 'none') {
        next.proxyMode = 'none';
        changed = true;
      }
      if (typeof prefs.proxy_url === 'string' && prefs.proxy_url.trim()) {
        next.proxyUrl = prefs.proxy_url.trim();
        changed = true;
      }

      if (changed) {
        setAppSettings(next);
        settingsUpdated = true;
      }
    }

    // 6. cf_overrides.json -> site_sessions
    if (cfOverrides) {
      const upsertSessionStmt = db.prepare(
        `INSERT INTO site_sessions (site_key, active_host, cf_clearance, user_agent, cookies_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(site_key) DO UPDATE SET
           active_host = excluded.active_host,
           cf_clearance = excluded.cf_clearance,
           user_agent = excluded.user_agent,
           cookies_json = excluded.cookies_json,
           updated_at = excluded.updated_at`
      );

      for (const [hostKey, rawVal] of Object.entries(cfOverrides)) {
        if (!rawVal || typeof rawVal !== 'object') continue;
        const val = rawVal as Record<string, unknown>;
        const cfClearance = String(val.cf_clearance || '').trim();
        const ua = String(val.ua || val.user_agent || '').trim();
        const cookiesObj =
          val.cookies && typeof val.cookies === 'object' ? val.cookies : {};
        if (!cfClearance && !ua && Object.keys(cookiesObj).length === 0) continue;

        const siteKey = inferSiteKey(hostKey);
        upsertSessionStmt.run(
          siteKey,
          hostKey,
          cfClearance,
          ua,
          JSON.stringify(cookiesObj),
          now
        );
        sessionsCount++;
      }
    }

    // 7. download_queue.csv -> downloads
    if (csvRows.length >= 2) {
      const headers = csvRows[0].map((h) => h.trim());
      const colIdx = (name: string) => headers.indexOf(name);
      const stateIdx = colIdx('狀態');
      const nameIdx = colIdx('名稱');
      const urlIdx = colIdx('網址');
      const destIdx = colIdx('目標');

      const hasActiveStmt = db.prepare(
        `SELECT 1 FROM downloads
         WHERE page_url = ? AND state IN ('queued','resolving','downloading','remuxing','paused')
         LIMIT 1`
      );
      const hasCompletedStmt = db.prepare(
        `SELECT 1 FROM downloads WHERE page_url = ? AND state = 'completed' LIMIT 1`
      );
      const insertQueueStmt = db.prepare(
        `INSERT INTO downloads (
           id, page_url, site_name, title, dest_dir, output_path, mode, state,
           priority, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, '', 'hls_ts', ?, 0, ?, ?)`
      );

      if (urlIdx >= 0) {
        for (let r = 1; r < csvRows.length; r++) {
          const cols = csvRows[r];
          const url = (cols[urlIdx] || '').trim();
          if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) continue;

          const rawState = (stateIdx >= 0 ? cols[stateIdx] : '')?.trim() || '';
          const title = (nameIdx >= 0 ? cols[nameIdx] : '')?.trim() || url;
          const dest = (destIdx >= 0 ? cols[destIdx] : '')?.trim() || defaultDestDir;

          const mappedState = rawState === '已下載' ? 'completed' : 'paused';

          if (mappedState === 'completed') {
            if (hasCompletedStmt.get(url)) continue;
          } else {
            if (hasActiveStmt.get(url)) continue;
          }

          try {
            insertQueueStmt.run(
              crypto.randomUUID(),
              url,
              inferSiteName(url),
              title,
              dest,
              mappedState,
              now,
              now
            );
            downloadsCount++;
          } catch {
            // Gracefully ignore any unique constraint collision with idx_downloads_active_url
          }
        }
      }
    }

    db.prepare(
      `INSERT INTO settings (key, value) VALUES ('legacy_migrated', '1')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run();
  });

  tx();

  return {
    migrated: true,
    bookmarks: bookmarksCount,
    favoriteTags: tagsCount,
    history: historyCount,
    downloads: downloadsCount,
    siteSessions: sessionsCount,
    settingsUpdated,
    sourceDir: legacyDir,
  };
}
