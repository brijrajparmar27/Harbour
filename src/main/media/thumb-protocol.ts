import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { net, protocol } from 'electron';
import { deleteThumbIndex, loadThumbIndex, upsertThumbIndex } from '../db/repositories';

const EXTENSIONS = ['.webp', '.jpg', '.png'] as const;
type ThumbExt = (typeof EXTENSIONS)[number];

const MAX_THUMB_BYTES = 500 * 1024;
const MAX_CACHE_BYTES = 500 * 1024 * 1024;
const MAX_CONCURRENT_FETCHES = 12;

export interface ThumbBackend {
  getPort: () => number | null;
  getAuthToken: () => string;
}

export function buildThumbUrl(rawUrl: string, site: string, referer?: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('thumb://')) return trimmed;
  const hash = crypto.createHash('sha256').update(trimmed).digest('hex');
  const encodedUrl = Buffer.from(trimmed, 'utf8').toString('base64url');
  const siteParam = encodeURIComponent((site || '').trim().toLowerCase());
  const refTrimmed = (referer || '').trim();
  const refParam = refTrimmed
    ? `&r=${Buffer.from(refTrimmed, 'utf8').toString('base64url')}`
    : '';
  return `thumb://${hash}?u=${encodedUrl}&s=${siteParam}${refParam}`;
}

export function parseThumbUrl(requestUrl: string): {
  hash: string;
  targetUrl: string;
  site: string;
  referer: string;
} | null {
  try {
    const parsed = new URL(requestUrl);
    if (parsed.protocol !== 'thumb:') return null;
    const hash = parsed.hostname.toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) return null;
    const uParam = parsed.searchParams.get('u') || '';
    const site = (parsed.searchParams.get('s') || '').trim().toLowerCase();
    if (!uParam) return null;
    const targetUrl = Buffer.from(uParam, 'base64url').toString('utf8');
    if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
      return null;
    }
    const rParam = parsed.searchParams.get('r') || '';
    const referer = rParam ? Buffer.from(rParam, 'base64url').toString('utf8') : '';
    return { hash, targetUrl, site, referer };
  } catch {
    return null;
  }
}

function extFromContentType(contentType: string | null): ThumbExt {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('png')) return '.png';
  return '.jpg';
}

interface InFlightEntry {
  promise: Promise<string>;
  waiters: number;
  controller: AbortController;
}

export class ThumbCacheManager {
  private readonly cacheDir: string;
  private readonly backend: ThumbBackend;
  private readonly extMap = new Map<string, ThumbExt>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private activeFetches = 0;
  private waitQueue: Array<() => void> = [];
  private evictionRunning = false;
  private writesSinceEvict = 0;

  constructor(userDataPath: string, backend: ThumbBackend) {
    this.cacheDir = path.join(userDataPath, 'thumbs');
    this.backend = backend;
    fs.mkdirSync(this.cacheDir, { recursive: true });
    for (const row of loadThumbIndex()) {
      if (EXTENSIONS.includes(row.ext as ThumbExt)) {
        this.extMap.set(row.hash, row.ext as ThumbExt);
      }
    }
  }

  getFilePath(hash: string, ext: ThumbExt): string {
    return path.join(this.cacheDir, hash.slice(0, 2), `${hash}${ext}`);
  }

  async resolveCachedFile(hash: string): Promise<string | null> {
    const knownExt = this.extMap.get(hash);
    if (knownExt) {
      const candidate = this.getFilePath(hash, knownExt);
      try {
        await fs.promises.access(candidate, fs.constants.R_OK);
        return candidate;
      } catch {
        this.extMap.delete(hash);
        deleteThumbIndex([hash]);
      }
    }

    // Fallback for legacy thumbnails cached before thumb_index existed: probe in parallel.
    try {
      const found = await Promise.any(
        EXTENSIONS.map(async (ext) => {
          const candidate = this.getFilePath(hash, ext);
          await fs.promises.access(candidate, fs.constants.R_OK);
          return { ext, candidate };
        })
      );
      this.extMap.set(hash, found.ext);
      upsertThumbIndex(hash, found.ext);
      return found.candidate;
    } catch {
      return null;
    }
  }

  private async serveCachedFile(filePath: string): Promise<Response> {
    const res = await net.fetch(pathToFileURL(filePath).toString());
    const headers = new Headers(res.headers);
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  async handleRequest(request: Request): Promise<Response> {
    const parsed = parseThumbUrl(request.url);
    if (!parsed) {
      return new Response('Bad thumb URL', { status: 400 });
    }
    const { hash, targetUrl, site, referer } = parsed;

    const cachedPath = await this.resolveCachedFile(hash);
    if (cachedPath) {
      return this.serveCachedFile(cachedPath);
    }

    if (request.signal.aborted) {
      return new Response('Aborted', { status: 499 });
    }

    try {
      const filePath = await this.fetchAndCacheWithDedup(
        hash,
        targetUrl,
        site,
        request.signal,
        referer
      );
      if (request.signal.aborted) {
        return new Response('Aborted', { status: 499 });
      }
      return this.serveCachedFile(filePath);
    } catch (err) {
      if (request.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return new Response('Aborted', { status: 499 });
      }
      return new Response(err instanceof Error ? err.message : 'Thumb fetch failed', { status: 502 });
    }
  }

  async fetchAndCacheWithDedup(
    hash: string,
    targetUrl: string,
    site: string,
    callerSignal?: AbortSignal,
    referer = ''
  ): Promise<string> {
    let entry = this.inFlight.get(hash);
    if (!entry) {
      const controller = new AbortController();
      const promise = this.runLimitedFetch(hash, targetUrl, site, controller.signal, referer).finally(() => {
        if (this.inFlight.get(hash)?.promise === promise) {
          this.inFlight.delete(hash);
        }
      });
      entry = { promise, waiters: 0, controller };
      this.inFlight.set(hash, entry);
    }

    entry.waiters += 1;

    return new Promise<string>((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        entry!.waiters -= 1;
        if (entry!.waiters <= 0) {
          entry!.controller.abort();
        }
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };

      if (callerSignal) {
        if (callerSignal.aborted) {
          onAbort();
          return;
        }
        callerSignal.addEventListener('abort', onAbort, { once: true });
      }

      entry!.promise.then(
        (filePath) => {
          callerSignal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            resolve(filePath);
          }
        },
        (err) => {
          callerSignal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      );
    });
  }

  private async runLimitedFetch(
    hash: string,
    targetUrl: string,
    site: string,
    signal: AbortSignal,
    referer = ''
  ): Promise<string> {
    await this.acquireSlot(signal);
    try {
      if (signal.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const port = this.backend.getPort();
      const token = this.backend.getAuthToken();
      if (!port || !token) {
        throw new Error('Sidecar not ready for thumbnail fetch');
      }

      const refQuery = referer ? `&referer=${encodeURIComponent(referer)}` : '';
      const proxyUrl = `http://127.0.0.1:${port}/internal/thumb?url=${encodeURIComponent(targetUrl)}&site=${encodeURIComponent(site)}${refQuery}`;
      const res = await fetch(proxyUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal,
      });

      if (!res.ok) {
        throw new Error(`Thumbnail proxy HTTP ${res.status}`);
      }

      const arrBuf = await res.arrayBuffer();
      if (arrBuf.byteLength === 0) {
        throw new Error('Empty thumbnail response');
      }
      if (arrBuf.byteLength > MAX_THUMB_BYTES) {
        throw new Error(`Thumbnail exceeds 500 KB limit (${arrBuf.byteLength} bytes)`);
      }

      const ext = extFromContentType(res.headers.get('content-type'));
      const shardDir = path.join(this.cacheDir, hash.slice(0, 2));
      await fs.promises.mkdir(shardDir, { recursive: true });

      const finalPath = this.getFilePath(hash, ext);
      const tmpPath = `${finalPath}.${process.pid}.${Date.now()}.tmp`;
      await fs.promises.writeFile(tmpPath, Buffer.from(arrBuf));
      await fs.promises.rename(tmpPath, finalPath);
      this.extMap.set(hash, ext);
      upsertThumbIndex(hash, ext);

      this.writesSinceEvict += 1;
      if (this.writesSinceEvict >= 50) {
        this.writesSinceEvict = 0;
        void this.evictIfNeeded();
      }

      return finalPath;
    } finally {
      this.releaseSlot();
    }
  }

  private acquireSlot(signal: AbortSignal): Promise<void> {
    if (this.activeFetches < MAX_CONCURRENT_FETCHES) {
      this.activeFetches += 1;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waitQueue.indexOf(wake);
        if (idx !== -1) this.waitQueue.splice(idx, 1);
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };

      const wake = () => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          this.releaseSlot();
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
          return;
        }
        resolve();
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      this.waitQueue.push(wake);
    });
  }

  private releaseSlot(): void {
    const next = this.waitQueue.shift();
    if (next) {
      next();
    } else {
      this.activeFetches = Math.max(0, this.activeFetches - 1);
    }
  }

  getActiveFetchCount(): number {
    return this.activeFetches;
  }

  getInFlightCount(): number {
    return this.inFlight.size;
  }

  async evictIfNeeded(): Promise<void> {
    if (this.evictionRunning) return;
    this.evictionRunning = true;
    try {
      const files: Array<{ filePath: string; size: number; mtimeMs: number; hash: string }> = [];
      let totalSize = 0;

      const buckets = await fs.promises.readdir(this.cacheDir, { withFileTypes: true });
      for (const bucket of buckets) {
        if (!bucket.isDirectory()) continue;
        const bucketPath = path.join(this.cacheDir, bucket.name);
        const entries = await fs.promises.readdir(bucketPath, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || entry.name.endsWith('.tmp')) continue;
          const filePath = path.join(bucketPath, entry.name);
          try {
            const st = await fs.promises.stat(filePath);
            totalSize += st.size;
            const hash = entry.name.split('.')[0];
            files.push({ filePath, size: st.size, mtimeMs: st.mtimeMs, hash });
          } catch {
            // Ignore disappeared files
          }
        }
      }

      if (totalSize <= MAX_CACHE_BYTES) return;

      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const targetBytes = Math.floor(MAX_CACHE_BYTES * 0.85);
      const evictedHashes: string[] = [];
      for (const f of files) {
        if (totalSize <= targetBytes) break;
        try {
          await fs.promises.unlink(f.filePath);
          this.extMap.delete(f.hash);
          evictedHashes.push(f.hash);
          totalSize -= f.size;
        } catch {
          // Ignore unlink errors
        }
      }
      if (evictedHashes.length > 0) {
        deleteThumbIndex(evictedHashes);
      }
    } catch {
      // Best-effort eviction
    } finally {
      this.evictionRunning = false;
    }
  }
}

export function registerThumbProtocol(cacheManager: ThumbCacheManager): void {
  protocol.handle('thumb', (request) => cacheManager.handleRequest(request));
}
