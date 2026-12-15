import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { ExternalPlayerKind } from '../../shared/ipc';

export interface ExternalPlayerLaunchResult {
  ok: boolean;
  player?: string;
  error?: string;
}

function findInPath(binName: string): string | null {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const res = spawnSync(cmd, [binName], { encoding: 'utf8', timeout: 2000 });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.split(/\r?\n/)[0]?.trim();
      if (first && fs.existsSync(first)) return first;
    }
  } catch {
    // Ignore lookup failure
  }
  return null;
}

function firstExisting(candidates: string[]): string | null {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

export function resolveExternalPlayerBinary(
  preferred: ExternalPlayerKind = 'auto',
  customPath = ''
): { name: string; command: string; argsPrefix: string[] } | null {
  const trimmedCustom = customPath.trim();
  if (preferred === 'custom' || (preferred === 'auto' && trimmedCustom)) {
    if (trimmedCustom && fs.existsSync(trimmedCustom)) {
      if (process.platform === 'darwin' && trimmedCustom.endsWith('.app')) {
        return { name: path.basename(trimmedCustom), command: 'open', argsPrefix: ['-a', trimmedCustom] };
      }
      return { name: path.basename(trimmedCustom), command: trimmedCustom, argsPrefix: [] };
    }
    if (preferred === 'custom') return null;
  }

  const detectMpv = (): { name: string; command: string; argsPrefix: string[] } | null => {
    const bin =
      findInPath(process.platform === 'win32' ? 'mpv.exe' : 'mpv') ||
      firstExisting(
        process.platform === 'win32'
          ? [
              path.join(process.env.LOCALAPPDATA || '', 'mpv', 'mpv.exe'),
              'C:\\Program Files\\mpv\\mpv.exe',
            ]
          : [
              '/opt/homebrew/bin/mpv',
              '/usr/local/bin/mpv',
              '/Applications/mpv.app/Contents/MacOS/mpv',
            ]
      );
    return bin ? { name: 'mpv', command: bin, argsPrefix: ['--force-window=yes'] } : null;
  };

  const detectIina = (): { name: string; command: string; argsPrefix: string[] } | null => {
    if (process.platform !== 'darwin') return null;
    const cli = firstExisting([
      '/Applications/IINA.app/Contents/MacOS/iina-cli',
      path.join(process.env.HOME || '', 'Applications', 'IINA.app', 'Contents', 'MacOS', 'iina-cli'),
    ]);
    if (cli) return { name: 'IINA', command: cli, argsPrefix: ['--keep-running'] };
    const appBundle = firstExisting([
      '/Applications/IINA.app',
      path.join(process.env.HOME || '', 'Applications', 'IINA.app'),
    ]);
    if (appBundle) return { name: 'IINA', command: 'open', argsPrefix: ['-a', appBundle] };
    return null;
  };

  const detectVlc = (): { name: string; command: string; argsPrefix: string[] } | null => {
    const bin =
      findInPath(process.platform === 'win32' ? 'vlc.exe' : 'vlc') ||
      firstExisting(
        process.platform === 'win32'
          ? [
              'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe',
              'C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe',
            ]
          : ['/Applications/VLC.app/Contents/MacOS/VLC']
      );
    return bin ? { name: 'VLC', command: bin, argsPrefix: [] } : null;
  };

  if (preferred === 'mpv') return detectMpv();
  if (preferred === 'iina') return detectIina();
  if (preferred === 'vlc') return detectVlc();

  // Auto order: mpv -> IINA (macOS) -> VLC
  return detectMpv() || detectIina() || detectVlc();
}

export function launchExternalPlayer(
  streamUrl: string,
  opts?: { preferred?: ExternalPlayerKind; customPath?: string }
): ExternalPlayerLaunchResult {
  const resolved = resolveExternalPlayerBinary(opts?.preferred ?? 'auto', opts?.customPath ?? '');
  if (!resolved) {
    return {
      ok: false,
      error: 'No external player found (install mpv, IINA, or VLC, or set a custom path in Settings).',
    };
  }

  try {
    const child = spawn(resolved.command, [...resolved.argsPrefix, streamUrl], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return { ok: true, player: resolved.name };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
