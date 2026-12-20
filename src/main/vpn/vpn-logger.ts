import fs from 'fs';
import path from 'path';

const MAX_LOG_BYTES = 2 * 1024 * 1024; // 2 MB
const LOG_DIR_NAME = 'logs';
const LOG_FILE_NAME = 'vpn.log';

let logFilePath: string | null = null;
let dirEnsured = false;

export function initVpnLogger(userDataPath: string): string {
  const dir = path.join(userDataPath, LOG_DIR_NAME);
  logFilePath = path.join(dir, LOG_FILE_NAME);
  dirEnsured = false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    dirEnsured = true;
  } catch {
    // Ignore directory creation errors (e.g. read-only test environments)
  }
  return logFilePath;
}

export function getVpnLogPath(): string | null {
  return logFilePath;
}

export function ensureVpnLogFile(): string | null {
  if (!logFilePath) return null;
  try {
    if (!dirEnsured) {
      fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
      dirEnsured = true;
    }
    if (!fs.existsSync(logFilePath)) {
      fs.writeFileSync(logFilePath, '', 'utf8');
    }
    return logFilePath;
  } catch {
    return null;
  }
}

export function redactProxyUrl(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/:\/\/[^/@\s]+@/g, '://***:***@');
}

export function formatErrorDetails(err: unknown): string {
  if (err === null || err === undefined) return String(err);
  if (typeof err === 'string') return redactProxyUrl(err);
  if (!(err instanceof Error)) {
    try {
      return redactProxyUrl(JSON.stringify(err));
    } catch {
      return redactProxyUrl(String(err));
    }
  }

  const parts: string[] = [];
  let cur: unknown = err;
  let depth = 0;
  while (cur instanceof Error && depth < 4) {
    const record = cur as Error & {
      code?: unknown;
      errno?: unknown;
      status?: unknown;
      cause?: unknown;
    };
    const meta: string[] = [];
    if (record.name && record.name !== 'Error') meta.push(record.name);
    if (typeof record.status === 'number') meta.push(`status=${record.status}`);
    if (typeof record.code === 'string' || typeof record.code === 'number') {
      meta.push(`code=${String(record.code)}`);
    }
    if (typeof record.errno === 'string' || typeof record.errno === 'number') {
      meta.push(`errno=${String(record.errno)}`);
    }
    const prefix = meta.length > 0 ? `[${meta.join(' ')}] ` : '';
    const msg = redactProxyUrl(record.message || '(no message)');
    parts.push(`${depth > 0 ? 'caused by ' : ''}${prefix}${msg}`);
    cur = record.cause;
    depth += 1;
  }

  if (cur !== undefined && depth > 0 && !(cur instanceof Error)) {
    parts.push(`caused by ${redactProxyUrl(String(cur))}`);
  }
  return parts.join(' | ');
}

function formatMeta(meta?: Record<string, unknown>): string {
  if (!meta) return '';
  const entries: string[] = [];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined) continue;
    let formatted: string;
    if (typeof v === 'string') {
      formatted = redactProxyUrl(v);
    } else if (v instanceof Error) {
      formatted = formatErrorDetails(v);
    } else {
      try {
        formatted = redactProxyUrl(JSON.stringify(v));
      } catch {
        formatted = redactProxyUrl(String(v));
      }
    }
    entries.push(`${k}=${formatted}`);
  }
  return entries.length > 0 ? ` ${entries.join(' ')}` : '';
}

function appendToLogFile(line: string): void {
  if (!logFilePath) return;
  try {
    if (!dirEnsured) {
      fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
      dirEnsured = true;
    }
    try {
      const stat = fs.statSync(logFilePath);
      if (stat.size >= MAX_LOG_BYTES) {
        const rotated = `${logFilePath}.1`;
        try {
          fs.unlinkSync(rotated);
        } catch {
          // Ignore missing backup
        }
        fs.renameSync(logFilePath, rotated);
      }
    } catch {
      // File may not exist yet
    }
    fs.appendFileSync(logFilePath, `${line}\n`, 'utf8');
  } catch {
    // Never throw from logger
  }
}

export type VpnLogLevel = 'info' | 'warn' | 'error';

export function logVpn(
  level: VpnLogLevel,
  message: string,
  meta?: Record<string, unknown>
): void {
  const ts = new Date().toISOString();
  const safeMsg = redactProxyUrl(message);
  const metaStr = formatMeta(meta);
  const fileLine = `${ts} [${level.toUpperCase()}] ${safeMsg}${metaStr}`;
  const consoleLine = `[vpn] ${safeMsg}${metaStr}`;

  if (level === 'error') {
    console.error(consoleLine);
  } else if (level === 'warn') {
    console.warn(consoleLine);
  } else {
    console.log(consoleLine);
  }

  appendToLogFile(fileLine);
}
