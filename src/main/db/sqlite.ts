import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import type { BookmarkSummary, DownloadSummary, ProxyConfig, SiteSession } from '../../shared/ipc';

let dbInstance: Database.Database | null = null;

const PRAGMAS_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -64000;
PRAGMA mmap_size = 268435456;
PRAGMA foreign_keys = ON;
PRAGMA recursive_triggers = ON;
`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS downloads (
  id                 TEXT PRIMARY KEY,
  page_url           TEXT NOT NULL,
  site_name          TEXT NOT NULL,
  title              TEXT NOT NULL,
  thumbnail_url      TEXT DEFAULT '',
  dest_dir           TEXT NOT NULL,
  output_path        TEXT DEFAULT '',
  part_path          TEXT DEFAULT '',
  mode               TEXT NOT NULL DEFAULT 'hls_ts',
  state              TEXT NOT NULL,
  priority           INTEGER NOT NULL DEFAULT 0,
  total_segments     INTEGER NOT NULL DEFAULT 0,
  commit_seq         INTEGER NOT NULL DEFAULT 0,
  commit_byte_offset INTEGER NOT NULL DEFAULT 0,
  total_bytes        INTEGER NOT NULL DEFAULT 0,
  chunk_bitmask      BLOB,
  resolved_url       TEXT DEFAULT '',
  resolved_headers   TEXT DEFAULT '{}',
  resolved_at        INTEGER DEFAULT 0,
  error_code         TEXT DEFAULT '',
  error_message      TEXT DEFAULT '',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_downloads_state_prio ON downloads(state, priority DESC, created_at ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_downloads_active_url
  ON downloads(page_url)
  WHERE state IN ('queued','resolving','downloading','remuxing','paused');

CREATE TABLE IF NOT EXISTS bookmarks (
  url            TEXT PRIMARY KEY,
  site_name      TEXT NOT NULL,
  code           TEXT DEFAULT '',
  title          TEXT NOT NULL,
  thumbnail      TEXT DEFAULT '',
  duration       TEXT DEFAULT '',
  actresses      TEXT DEFAULT '[]',
  tags           TEXT DEFAULT '[]',
  actresses_text TEXT DEFAULT '',
  tags_text      TEXT DEFAULT '',
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_created ON bookmarks(created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS bookmarks_fts USING fts5(
  url UNINDEXED,
  title,
  code,
  actresses_text,
  tags_text,
  content='bookmarks',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS bookmarks_ai AFTER INSERT ON bookmarks BEGIN
  INSERT INTO bookmarks_fts(rowid, url, title, code, actresses_text, tags_text)
  VALUES (new.rowid, new.url, new.title, new.code, new.actresses_text, new.tags_text);
END;
CREATE TRIGGER IF NOT EXISTS bookmarks_ad AFTER DELETE ON bookmarks BEGIN
  INSERT INTO bookmarks_fts(bookmarks_fts, rowid, url, title, code, actresses_text, tags_text)
  VALUES ('delete', old.rowid, old.url, old.title, old.code, old.actresses_text, old.tags_text);
END;
CREATE TRIGGER IF NOT EXISTS bookmarks_au AFTER UPDATE ON bookmarks BEGIN
  INSERT INTO bookmarks_fts(bookmarks_fts, rowid, url, title, code, actresses_text, tags_text)
  VALUES ('delete', old.rowid, old.url, old.title, old.code, old.actresses_text, old.tags_text);
  INSERT INTO bookmarks_fts(rowid, url, title, code, actresses_text, tags_text)
  VALUES (new.rowid, new.url, new.title, new.code, new.actresses_text, new.tags_text);
END;

CREATE TABLE IF NOT EXISTS favorite_tags (
  name       TEXT PRIMARY KEY COLLATE NOCASE,
  kind       TEXT NOT NULL DEFAULT 'tag',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS history (
  url        TEXT PRIMARY KEY,
  site_name  TEXT NOT NULL,
  title      TEXT NOT NULL,
  thumbnail  TEXT DEFAULT '',
  duration   TEXT DEFAULT '',
  viewed_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history_viewed ON history(viewed_at DESC);

CREATE TABLE IF NOT EXISTS site_sessions (
  site_key     TEXT PRIMARY KEY,
  active_host  TEXT DEFAULT '',
  cf_clearance TEXT DEFAULT '',
  user_agent   TEXT DEFAULT '',
  cookies_json TEXT DEFAULT '{}',
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS browse_cache (
  cache_key   TEXT PRIMARY KEY,
  payload     TEXT NOT NULL,
  fetched_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS thumb_index (
  hash TEXT PRIMARY KEY,
  ext  TEXT NOT NULL
);
`;

function migrateLegacyDb(userDataPath: string, targetDbPath: string): void {
  if (fs.existsSync(targetDbPath)) return;
  const parentDir = path.dirname(userDataPath);
  const candidates = [
    path.join(userDataPath, 'harbor.db'),
    path.join(parentDir, 'harbor', 'harbor.db'),
    path.join(parentDir, 'Harbor', 'harbor.db'),
    path.join(userDataPath, 'surfer.db'),
    path.join(parentDir, 'surfer', 'surfer.db'),
    path.join(parentDir, 'Surfer', 'surfer.db'),
  ];
  const sourceDb = candidates.find((p) => fs.existsSync(p));
  if (!sourceDb) return;

  fs.copyFileSync(sourceDb, targetDbPath);
  for (const suffix of ['-wal', '-shm']) {
    const sidecarFile = `${sourceDb}${suffix}`;
    if (fs.existsSync(sidecarFile)) {
      fs.copyFileSync(sidecarFile, `${targetDbPath}${suffix}`);
    }
  }
}

export function initDatabase(userDataPath: string): Database.Database {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(userDataPath, { recursive: true });
  const dbPath = path.join(userDataPath, 'harbour.db');
  migrateLegacyDb(userDataPath, dbPath);
  const db = new Database(dbPath);

  db.exec(PRAGMAS_SQL);
  db.exec(SCHEMA_SQL);

  dbInstance = db;
  return db;
}

export function getDatabase(): Database.Database {
  if (!dbInstance) {
    throw new Error('Database has not been initialized');
  }
  return dbInstance;
}

export function closeDatabase(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

export function getCachedBookmarks(limit = 50): BookmarkSummary[] {
  const db = getDatabase();
  return db
    .prepare(
      `SELECT url, site_name, code, title, thumbnail, duration, created_at
       FROM bookmarks
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(limit) as BookmarkSummary[];
}

export function getCachedDownloads(limit = 100): DownloadSummary[] {
  const db = getDatabase();
  return db
    .prepare(
      `SELECT id, page_url, site_name, title, thumbnail_url, dest_dir, output_path, part_path,
              mode, state, priority, total_segments, commit_seq, commit_byte_offset, total_bytes,
              error_code, error_message, created_at, updated_at
       FROM downloads
       ORDER BY priority DESC, created_at ASC
       LIMIT ?`
    )
    .all(limit) as DownloadSummary[];
}

export function getProxyConfig(): ProxyConfig {
  const db = getDatabase();
  const row = db
    .prepare(`SELECT value FROM settings WHERE key = 'proxy_config'`)
    .get() as { value: string } | undefined;
  if (!row) {
    return { mode: 'none', url: '' };
  }
  try {
    return JSON.parse(row.value) as ProxyConfig;
  } catch {
    return { mode: 'none', url: '' };
  }
}

export function getSiteSessions(): SiteSession[] {
  const db = getDatabase();
  return db
    .prepare(
      `SELECT site_key, active_host, cf_clearance, user_agent, cookies_json, updated_at
       FROM site_sessions`
    )
    .all() as SiteSession[];
}
