import crypto, { webcrypto } from 'crypto';
import type { BrowserWindow } from 'electron';
import type {
  AppSettings,
  DownloadEnqueueItem,
  DownloadEnqueueResult,
  DownloadSummary,
} from '../../shared/ipc';
import type { DownloadStartSpec, SidecarEvent } from '../../shared/ws-protocol';
import { solveCloudflareChallenge } from '../cf/challenge-window';
import {
  clearCompletedDownloads,
  countActiveDownloads,
  getActiveDownloadByUrl,
  getAppSettings,
  getDownloadById,
  insertDownloadJob,
  listDownloads,
  listNextQueuedDownloads,
  recoverInterruptedDownloads,
  setAppSettings,
  updateDownloadCheckpoint,
  updateDownloadResolved,
  updateDownloadState,
  type FullDownloadRow,
} from '../db/repositories';
import type { HanimeTvWorkerHost } from '../extractors/hanimetv-worker';
import type { SidecarSupervisor } from '../sidecar/supervisor';

const HANDSHAKE_KEY_STR = 'htv-insecure-handshake-v1';
const HANDSHAKE_AAD_STR = 'htv-insecure-v1';

function b64urlDecode(str: string): Uint8Array {
  const b64 = str
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(str.length / 4) * 4, '=');
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

function b64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function getHanimeAesKey(usage: 'encrypt' | 'decrypt') {
  const enc = new TextEncoder().encode(HANDSHAKE_KEY_STR);
  const digest = await webcrypto.subtle.digest('SHA-256', enc);
  return webcrypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, [usage]);
}

async function encryptHanimePayload(data: unknown): Promise<string> {
  const enc = new TextEncoder();
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const key = await getHanimeAesKey('encrypt');
  const encrypted = await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(HANDSHAKE_AAD_STR), tagLength: 128 },
    key,
    enc.encode(JSON.stringify(data))
  );
  const raw = new Uint8Array(encrypted);
  const envelope = {
    v: 1,
    alg: 'AES-256-GCM',
    iv: b64urlEncode(iv),
    tag: b64urlEncode(raw.slice(-16)),
    data: b64urlEncode(raw.slice(0, -16)),
  };
  return b64urlEncode(enc.encode(JSON.stringify(envelope)));
}

async function decryptHanimePayload(tokenStr: string): Promise<string> {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const envelope = JSON.parse(dec.decode(b64urlDecode(tokenStr))) as {
    iv: string;
    tag: string;
    data: string;
  };
  const key = await getHanimeAesKey('decrypt');
  const cipher = b64urlDecode(envelope.data);
  const tag = b64urlDecode(envelope.tag);
  const combined = new Uint8Array(cipher.length + tag.length);
  combined.set(cipher, 0);
  combined.set(tag, cipher.length);
  const decrypted = await webcrypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: b64urlDecode(envelope.iv),
      additionalData: enc.encode(HANDSHAKE_AAD_STR),
      tagLength: 128,
    },
    key,
    combined
  );
  return dec.decode(decrypted);
}

export class QueueManager {
  private readonly supervisor: SidecarSupervisor;
  private readonly hanimeWorker: HanimeTvWorkerHost;
  private readonly getMainWindow: () => BrowserWindow | null;
  private readonly defaultDestDir: string;
  private cfRetriedJobs = new Set<string>();

  constructor(opts: {
    supervisor: SidecarSupervisor;
    hanimeWorker: HanimeTvWorkerHost;
    getMainWindow: () => BrowserWindow | null;
    defaultDestDir: string;
  }) {
    this.supervisor = opts.supervisor;
    this.hanimeWorker = opts.hanimeWorker;
    this.getMainWindow = opts.getMainWindow;
    this.defaultDestDir = opts.defaultDestDir;

    // Startup recovery: reset any leftover active jobs from an unclean exit to 'paused'
    const recovered = recoverInterruptedDownloads();
    if (recovered > 0) {
      console.log(`[queue] Recovered ${recovered} interrupted download(s) to paused`);
    }
  }

  getSettings(): AppSettings {
    return getAppSettings(this.defaultDestDir);
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const current = this.getSettings();
    const updated = setAppSettings({ ...current, ...patch });
    this.tick();
    return updated;
  }

  list(): DownloadSummary[] {
    return listDownloads(500);
  }

  enqueue(items: DownloadEnqueueItem[]): DownloadEnqueueResult {
    const settings = this.getSettings();
    const enqueued: DownloadSummary[] = [];
    const duplicates: DownloadSummary[] = [];
    const rejected: Array<{ url: string; reason: string }> = [];

    for (const item of items) {
      const url = (item.url || '').trim();
      if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
        rejected.push({ url, reason: 'Invalid URL' });
        continue;
      }

      const existing = getActiveDownloadByUrl(url);
      if (existing) {
        duplicates.push(existing);
        continue;
      }

      try {
        const created = insertDownloadJob({
          id: crypto.randomUUID(),
          page_url: url,
          site_name: item.site_name || this.inferSiteName(url),
          title: item.title || url,
          thumbnail_url: item.thumbnail_url || '',
          dest_dir: settings.destDir,
          priority: item.priority ?? 0,
          now: Date.now(),
        });
        enqueued.push(created);
        this.emitStateChanged(created);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('UNIQUE constraint')) {
          const dup = getActiveDownloadByUrl(url);
          if (dup) {
            duplicates.push(dup);
            continue;
          }
        }
        rejected.push({ url, reason: msg });
      }
    }

    this.tick();
    return { enqueued, duplicates, rejected };
  }

  async pause(jobId: string): Promise<DownloadSummary | undefined> {
    const row = getDownloadById(jobId);
    if (!row) return undefined;
    if (row.state === 'queued') {
      const updated = updateDownloadState(jobId, 'paused');
      if (updated) this.emitStateChanged(updated);
      return updated;
    }
    if (this.supervisor.getWsClient().isConnected()) {
      await this.supervisor.getWsClient().sendCommand({ cmd: 'download.pause', job_id: jobId });
    }
    const updated = updateDownloadState(jobId, 'paused');
    if (updated) this.emitStateChanged(updated);
    this.tick();
    return updated;
  }

  resume(jobId: string): DownloadSummary | undefined {
    const row = getDownloadById(jobId);
    if (!row) return undefined;
    if (row.state === 'paused' || row.state === 'failed') {
      const updated = updateDownloadState(jobId, 'queued', {
        error_code: '',
        error_message: '',
      });
      if (updated) this.emitStateChanged(updated);
      this.tick();
      return updated;
    }
    return row;
  }

  async cancel(jobId: string, deletePart = true): Promise<DownloadSummary | undefined> {
    const row = getDownloadById(jobId);
    if (!row) return undefined;
    if (this.supervisor.getWsClient().isConnected()) {
      await this.supervisor.getWsClient().sendCommand({
        cmd: 'download.cancel',
        job_id: jobId,
        delete_part: deletePart,
      });
    }
    const updated = updateDownloadState(jobId, 'cancelled');
    if (updated) this.emitStateChanged(updated);
    this.tick();
    return updated;
  }

  pauseAll(): void {
    const rows = listDownloads(500);
    for (const row of rows) {
      if (row.state === 'queued' || row.state === 'resolving' || row.state === 'downloading') {
        void this.pause(row.id);
      }
    }
  }

  resumeAll(): void {
    const rows = listDownloads(500);
    for (const row of rows) {
      if (row.state === 'paused') {
        this.resume(row.id);
      }
    }
  }

  clearCompleted(): number {
    return clearCompletedDownloads();
  }

  onSidecarReady(): void {
    // Re-queue any jobs that were active when sidecar crashed
    const rows = listDownloads(500);
    for (const row of rows) {
      if (row.state === 'resolving' || row.state === 'downloading' || row.state === 'remuxing') {
        const updated = updateDownloadState(row.id, 'queued');
        if (updated) this.emitStateChanged(updated);
      }
    }
    this.tick();
  }

  tick(): void {
    if (!this.supervisor.getWsClient().isConnected()) return;
    const settings = this.getSettings();
    const activeCount = countActiveDownloads();
    const slots = Math.max(0, settings.maxConcurrentDownloads - activeCount);
    if (slots === 0) return;

    const nextJobs = listNextQueuedDownloads(slots);
    for (const job of nextJobs) {
      void this.dispatchJob(job, settings);
    }
  }

  private async dispatchJob(job: FullDownloadRow, settings: AppSettings): Promise<void> {
    const updated = updateDownloadState(job.id, 'resolving', {
      error_code: '',
      error_message: '',
    });
    if (updated) this.emitStateChanged(updated);

    let parsedHeaders: Record<string, string> = {};
    try {
      parsedHeaders = JSON.parse(job.resolved_headers || '{}') as Record<string, string>;
    } catch {
      parsedHeaders = {};
    }

    const spec: DownloadStartSpec = {
      job_id: job.id,
      page_url: job.page_url,
      title: job.title,
      dest_dir: job.dest_dir || settings.destDir,
      output_path: job.output_path || '',
      part_path: job.part_path || '',
      mode: job.mode,
      workers: settings.workersPerVideo,
      resolution_pref: settings.resolutionPref,
      reorder_buffer_mb: settings.reorderBufferMb,
      faststart: settings.faststart,
      commit_seq: job.commit_seq || 0,
      commit_byte_offset: job.commit_byte_offset || 0,
      total_segments: job.total_segments || 0,
      total_bytes: job.total_bytes || 0,
      chunk_bitmask_b64: job.chunk_bitmask ? job.chunk_bitmask.toString('base64') : undefined,
      resolved_url: job.resolved_url || '',
      resolved_headers: parsedHeaders,
      resolved_at: job.resolved_at || 0,
    };

    try {
      await this.supervisor.getWsClient().sendCommand({ cmd: 'download.start', job: spec });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failed = updateDownloadState(job.id, 'failed', {
        error_code: 'NETWORK_ERROR',
        error_message: msg,
      });
      if (failed) this.emitStateChanged(failed);
      this.tick();
    }
  }

  handleSidecarEvent(event: SidecarEvent): void {
    if (event.type === 'telemetry.batch') {
      const win = this.getMainWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('downloads:telemetry', event);
      }
      return;
    }

    if (event.type === 'download.resolved') {
      const updated = updateDownloadResolved(event.job_id, {
        mode: event.mode,
        total_segments: event.total_segments,
        total_bytes: event.total_bytes,
        resolved_url: event.resolved_url,
        resolved_headers: event.headers,
        part_path: event.part_path,
        output_path: event.output_path,
        resolved_at: event.resolved_at,
        title: event.title,
        site_name: event.site_name,
      });
      if (updated) this.emitStateChanged(updated);
      return;
    }

    if (event.type === 'download.checkpoint') {
      updateDownloadCheckpoint(event.job_id, {
        commit_seq: event.commit_seq,
        commit_byte_offset: event.commit_byte_offset,
        total_bytes: event.total_bytes,
        total_segments: event.total_segments,
        chunk_bitmask_b64: event.chunk_bitmask_b64,
      });
      return;
    }

    if (event.type === 'download.state') {
      if (
        event.state === 'failed' &&
        event.error_code === 'CF_CHALLENGE_REQUIRED' &&
        !this.cfRetriedJobs.has(event.job_id)
      ) {
        this.cfRetriedJobs.add(event.job_id);
        const row = getDownloadById(event.job_id);
        if (row) {
          const host = event.host || new URL(row.page_url).hostname;
          void solveCloudflareChallenge(host, row.page_url, async () => {
            await this.supervisor.replaySyncConfig();
          })
            .then(() => {
              this.resume(row.id);
            })
            .catch(() => {
              const failed = updateDownloadState(row.id, 'failed', {
                error_code: 'CF_CHALLENGE_REQUIRED',
                error_message: event.message || 'Cloudflare challenge failed',
              });
              if (failed) this.emitStateChanged(failed);
              this.tick();
            });
          return;
        }
      }

      const updated = updateDownloadState(event.job_id, event.state, {
        output_path: event.output_path,
        error_code: event.error_code,
        error_message: event.message,
      });
      if (updated) this.emitStateChanged(updated);
      if (
        event.state === 'completed' ||
        event.state === 'failed' ||
        event.state === 'cancelled' ||
        event.state === 'paused'
      ) {
        this.tick();
      }
      return;
    }

    if (event.type === 'hanimetv.extract_request') {
      void this.handleHanimeExtractRequest(event.req_id, event.slug);
    }
  }

  private async handleHanimeExtractRequest(reqId: string, slug: string): Promise<void> {
    try {
      const sig1 = await this.hanimeWorker.generateSignature(5000);
      const csrfRes = await fetch('https://ct.hanime.tv/csrf-token', {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-signature-version': 'web2',
          'x-signature': sig1.ssignature,
          'x-time': String(sig1.stime),
          Origin: 'https://hanime.tv',
          Referer: `https://hanime.tv/videos/hentai/${slug}`,
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
      });
      if (!csrfRes.ok) {
        throw new Error(`CSRF request failed (${csrfRes.status})`);
      }
      const csrfData = (await csrfRes.json()) as { csrf_token?: string };
      const csrfToken = csrfData.csrf_token;
      if (!csrfToken) throw new Error('No csrf_token returned');

      const sig2 = await this.hanimeWorker.generateSignature(5000);
      const encryptedToken = await encryptHanimePayload({
        timestamp_unix: Math.floor(Date.now() / 1000),
        directive: 'htv_player_handshake',
        slug,
      });

      const hsRes = await fetch('https://auth.hanime.tv/api/v11/handshake', {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-signature-version': 'web2',
          'x-signature': sig2.ssignature,
          'x-time': String(sig2.stime),
          'x-csrf-token': csrfToken,
          Origin: 'https://hanime.tv',
          Referer: `https://hanime.tv/videos/hentai/${slug}`,
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        body: JSON.stringify({ token: encryptedToken, csrf_token: csrfToken }),
      });

      const xToken = hsRes.headers.get('x-token');
      if (!xToken) {
        throw new Error(`Handshake failed (${hsRes.status})`);
      }
      const decrypted = await decryptHanimePayload(xToken);
      const parsed = JSON.parse(decrypted) as {
        sources?: Array<{ src?: string; height?: number; width?: number; label?: string; kind?: string }>;
      };
      const sources = (parsed.sources || [])
        .filter((s) => Boolean(s.src))
        .map((s) => ({
          url: s.src!.startsWith('http') ? s.src! : `https://hanime.tv${s.src!}`,
          height: s.height || 0,
          width: s.width || 0,
          label: s.label || '',
          kind: s.kind || 'normal',
        }));

      await this.supervisor.getWsClient().sendCommand({
        cmd: 'hanimetv.extract_result',
        req_id: reqId,
        ok: true,
        sources,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.supervisor.getWsClient().isConnected()) {
        await this.supervisor.getWsClient().sendCommand({
          cmd: 'hanimetv.extract_result',
          req_id: reqId,
          ok: false,
          error: msg,
        });
      }
    }
  }

  private emitStateChanged(summary: DownloadSummary): void {
    const win = this.getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('downloads:stateChanged', summary);
    }
  }

  private inferSiteName(url: string): string {
    const low = url.toLowerCase();
    if (low.includes('jable.tv') || low.includes('fs1.app')) return 'JableTV';
    if (low.includes('missav')) return 'MissAV';
    if (low.includes('supjav')) return 'SupJav';
    if (low.includes('hanime1')) return 'Hanime1';
    if (low.includes('hanime.tv')) return 'HanimeTV';
    if (low.includes('tnaflix')) return 'TnaFlix';
    return 'Video';
  }
}
