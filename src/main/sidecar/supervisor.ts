import { app, session } from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import path from 'path';
import readline from 'readline';
import type { ProxyConfig, SidecarStatus, SiteInfo } from '../../shared/ipc';
import type { VpnProxyConfig } from '../../shared/ws-protocol';
import { getProxyConfig, getSiteSessions } from '../db/sqlite';
import { siteRegistry } from '../sites/site-registry';
import { logVpn } from '../vpn/vpn-logger';
import { SidecarWsClient } from './ws-client';

export function parseElectronProxyString(pacResult: string): string {
  const entries = (pacResult || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const entry of entries) {
    if (entry.toUpperCase() === 'DIRECT') continue;
    const match = entry.match(/^(PROXY|HTTPS|SOCKS5|SOCKS4|SOCKS)\s+(.+)$/i);
    if (!match) continue;
    const scheme = match[1].toUpperCase();
    const hostPort = match[2].trim();
    if (!hostPort) continue;
    if (scheme === 'HTTPS') return `https://${hostPort}`;
    if (scheme === 'SOCKS5' || scheme === 'SOCKS') return `socks5h://${hostPort}`;
    if (scheme === 'SOCKS4') return `socks4://${hostPort}`;
    return `http://${hostPort}`;
  }
  return '';
}

export async function resolveEffectiveProxy(proxy: ProxyConfig): Promise<ProxyConfig> {
  if (proxy.mode !== 'system') {
    return proxy;
  }
  try {
    if (!app.isReady()) {
      return { mode: 'none', url: '' };
    }
    const pac = await session.defaultSession.resolveProxy('https://www.erome.com');
    const resolvedUrl = parseElectronProxyString(pac);
    if (resolvedUrl) {
      return { mode: 'custom', url: resolvedUrl };
    }
  } catch (err) {
    console.warn('[supervisor] System proxy resolution failed:', err);
  }
  return { mode: 'none', url: '' };
}

interface ReadyMessage {
  ready: boolean;
  port: number;
  pid: number;
}

const BACKOFF_DELAYS_MS = [1000, 2000, 4000];
const MAX_RESTARTS_IN_WINDOW = 3;
const RESTART_WINDOW_MS = 30_000;

export class SidecarSupervisor {
  private child: ChildProcess | null = null;
  private authToken = '';
  private wsClient: SidecarWsClient;
  private shuttingDown = false;
  private respawnTimer: NodeJS.Timeout | null = null;
  private restartTimestamps: number[] = [];
  private status: SidecarStatus = {
    state: 'stopped',
    port: null,
    pid: null,
    restartCount: 0,
    lastError: null,
  };
  private onStatusChange?: (status: SidecarStatus) => void;
  private onReadyCallback?: () => void;
  private vpnConfigProvider?: () => VpnProxyConfig | undefined;

  constructor(onStatusChange?: (status: SidecarStatus) => void, onReady?: () => void) {
    this.onStatusChange = onStatusChange;
    this.onReadyCallback = onReady;
    this.wsClient = new SidecarWsClient(() => {
      // Child exit handler drives respawn; no duplicate respawn here.
    });
  }

  setOnReady(cb: () => void): void {
    this.onReadyCallback = cb;
  }

  setVpnConfigProvider(provider: () => VpnProxyConfig | undefined): void {
    this.vpnConfigProvider = provider;
  }

  getStatus(): SidecarStatus {
    return { ...this.status };
  }

  getAuthToken(): string {
    return this.authToken;
  }

  getWsClient(): SidecarWsClient {
    return this.wsClient;
  }

  async start(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.child) return;

    this.updateStatus({ state: 'starting', lastError: null });
    this.authToken = crypto.randomBytes(32).toString('hex');

    const { command, args, cwd, env } = this.resolveSpawnConfig();

    try {
      const child = spawn(command, args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child;

      if (child.stderr) {
        child.stderr.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8').trim();
          if (text) {
            console.error(`[sidecar:stderr] ${text}`);
            for (const line of text.split(/\r?\n/)) {
              if (line.includes('[vpn]')) {
                logVpn('warn', `sidecar ${line.trim()}`);
              }
            }
          }
        });
      }

      const ready = await this.waitForReadyLine(child, 10_000);
      if (this.shuttingDown || this.child !== child) {
        return;
      }

      await this.wsClient.connect(ready.port, this.authToken);
      await this.replaySyncConfig();
      try {
        const res = await this.wsClient.sendCommand<{ sites: SiteInfo[] }>({
          cmd: 'sites.list',
        });
        if (Array.isArray(res?.sites) && res.sites.length > 0) {
          siteRegistry.hydrate(res.sites);
        }
      } catch (err) {
        console.warn('[supervisor] Failed to hydrate site registry from sidecar:', err);
      }
      console.log(
        `[supervisor] Sidecar ready (pid=${ready.pid}, port=${ready.port}) and sync_config replayed`
      );

      this.updateStatus({
        state: 'ready',
        port: ready.port,
        pid: ready.pid,
        lastError: null,
      });
      this.onReadyCallback?.();

      child.once('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null;
        }
        this.wsClient.disconnect();

        if (this.shuttingDown) {
          this.updateStatus({ state: 'stopped', port: null, pid: null });
          return;
        }

        const errMsg = `Sidecar exited unexpectedly (code=${code}, signal=${signal})`;
        console.warn(`[supervisor] ${errMsg}`);
        this.updateStatus({ state: 'crashed', port: null, pid: null, lastError: errMsg });
        this.scheduleRespawn();
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[supervisor] Failed to start sidecar:', message);
      this.killChild();
      this.wsClient.disconnect();
      this.updateStatus({ state: 'crashed', port: null, pid: null, lastError: message });
      if (!this.shuttingDown) {
        this.scheduleRespawn();
      }
    }
  }

  async replaySyncConfig(): Promise<void> {
    const rawProxy = getProxyConfig();
    const proxy = await resolveEffectiveProxy(rawProxy);
    const site_sessions = getSiteSessions();
    const vpn = this.vpnConfigProvider?.();
    await this.wsClient.sendCommand({
      cmd: 'sync_config',
      proxy,
      site_sessions,
      ...(vpn ? { vpn } : {}),
    });
  }

  stop(): void {
    this.shuttingDown = true;
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }
    this.wsClient.disconnect();
    this.killChild();
    this.updateStatus({ state: 'stopped', port: null, pid: null });
  }

  private killChild(): void {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors
    }
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore kill errors
    }
  }

  private scheduleRespawn(): void {
    if (this.shuttingDown || this.respawnTimer) return;

    const now = Date.now();
    this.restartTimestamps = this.restartTimestamps.filter((ts) => now - ts < RESTART_WINDOW_MS);

    if (this.restartTimestamps.length >= MAX_RESTARTS_IN_WINDOW) {
      const errMsg = `Sidecar exceeded ${MAX_RESTARTS_IN_WINDOW} restarts within ${RESTART_WINDOW_MS / 1000}s`;
      console.error(`[supervisor] ${errMsg}`);
      this.updateStatus({ state: 'failed', lastError: errMsg });
      return;
    }

    const attemptIdx = this.restartTimestamps.length;
    const delayMs = BACKOFF_DELAYS_MS[Math.min(attemptIdx, BACKOFF_DELAYS_MS.length - 1)];
    this.restartTimestamps.push(now);

    console.info(`[supervisor] Scheduling sidecar respawn in ${delayMs}ms (attempt ${attemptIdx + 1}/${MAX_RESTARTS_IN_WINDOW})`);
    this.respawnTimer = setTimeout(() => {
      this.respawnTimer = null;
      this.updateStatus({ restartCount: this.status.restartCount + 1 });
      void this.start();
    }, delayMs);
  }

  private resolveSpawnConfig(): {
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  } {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      FETCHJAV_AUTH_TOKEN: this.authToken,
      FETCHJAV_MODE: app.isPackaged ? 'prod' : 'dev',
    };

    if (app.isPackaged) {
      const exeName = process.platform === 'win32' ? 'fetchjav-sidecar.exe' : 'fetchjav-sidecar';
      const ffmpegName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
      env.FETCHJAV_FFMPEG_PATH = path.join(process.resourcesPath, 'ffmpeg', ffmpegName);
      return {
        command: path.join(process.resourcesPath, 'sidecar', exeName),
        args: [],
        cwd: path.join(process.resourcesPath, 'sidecar'),
        env,
      };
    }

    const repoRoot = app.getAppPath();
    const pythonBin =
      process.platform === 'win32'
        ? path.join(repoRoot, '.venv', 'Scripts', 'python.exe')
        : path.join(repoRoot, '.venv', 'bin', 'python');
    const mainPy = path.join(repoRoot, 'sidecar', 'main.py');

    return {
      command: pythonBin,
      args: [mainPy],
      cwd: repoRoot,
      env,
    };
  }

  private waitForReadyLine(child: ChildProcess, timeoutMs: number): Promise<ReadyMessage> {
    return new Promise((resolve, reject) => {
      if (!child.stdout) {
        reject(new Error('Sidecar stdout pipe is unavailable'));
        return;
      }

      let settled = false;
      const rl = readline.createInterface({ input: child.stdout });

      const cleanup = () => {
        clearTimeout(timer);
        rl.close();
        child.removeListener('exit', onEarlyExit);
        child.removeListener('error', onSpawnError);
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Sidecar did not emit ready line within ${timeoutMs}ms`));
      }, timeoutMs);

      const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Sidecar exited before ready (code=${code}, signal=${signal})`));
      };

      const onSpawnError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      child.once('exit', onEarlyExit);
      child.once('error', onSpawnError);

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed) as Partial<ReadyMessage>;
          if (parsed.ready === true && typeof parsed.port === 'number' && typeof parsed.pid === 'number') {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(parsed as ReadyMessage);
          }
        } catch {
          console.log(`[sidecar:stdout] ${trimmed}`);
        }
      });
    });
  }

  private updateStatus(patch: Partial<SidecarStatus>): void {
    this.status = { ...this.status, ...patch };
    this.onStatusChange?.({ ...this.status });
  }
}
