import crypto from 'crypto';
import { protocol } from 'electron';
import type { ThumbBackend } from './thumb-protocol';

export function buildMediaUrl(rawUrl: string, referer?: string, site?: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('media://')) return trimmed;
  const hash = crypto.createHash('sha256').update(trimmed).digest('hex');
  const encodedUrl = Buffer.from(trimmed, 'utf8').toString('base64url');
  const refTrimmed = (referer || '').trim();
  const refParam = refTrimmed
    ? `&r=${Buffer.from(refTrimmed, 'utf8').toString('base64url')}`
    : '';
  const siteTrimmed = (site || '').trim().toLowerCase();
  const siteParam = siteTrimmed ? `&s=${encodeURIComponent(siteTrimmed)}` : '';
  return `media://${hash}?u=${encodedUrl}${refParam}${siteParam}`;
}

export function parseMediaUrl(requestUrl: string): {
  targetUrl: string;
  referer: string;
  site: string;
} | null {
  try {
    const parsed = new URL(requestUrl);
    if (parsed.protocol !== 'media:') return null;
    const hash = parsed.hostname.toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) return null;
    const uParam = parsed.searchParams.get('u') || '';
    if (!uParam) return null;
    const targetUrl = Buffer.from(uParam, 'base64url').toString('utf8');
    if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
      return null;
    }
    const rParam = parsed.searchParams.get('r') || '';
    const referer = rParam ? Buffer.from(rParam, 'base64url').toString('utf8') : '';
    const site = (parsed.searchParams.get('s') || '').trim().toLowerCase();
    return { targetUrl, referer, site };
  } catch {
    return null;
  }
}

export async function handleMediaRequest(
  request: Request,
  backend: ThumbBackend
): Promise<Response> {
  const parsed = parseMediaUrl(request.url);
  if (!parsed) {
    return new Response('Bad media URL', { status: 400 });
  }
  if (request.signal.aborted) {
    return new Response('Aborted', { status: 499 });
  }

  const port = backend.getPort();
  const token = backend.getAuthToken();
  if (!port || !token) {
    return new Response('Sidecar not ready for media stream', { status: 503 });
  }

  const refQuery = parsed.referer ? `&referer=${encodeURIComponent(parsed.referer)}` : '';
  const siteQuery = parsed.site ? `&site=${encodeURIComponent(parsed.site)}` : '';
  const proxyUrl = `http://127.0.0.1:${port}/internal/media?url=${encodeURIComponent(parsed.targetUrl)}${refQuery}${siteQuery}`;

  try {
    const upstream = await fetch(proxyUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: request.signal,
    });

    if (!upstream.ok) {
      return new Response(`Media proxy HTTP ${upstream.status}`, { status: upstream.status });
    }

    const headers = new Headers();
    const contentType = upstream.headers.get('content-type');
    if (contentType) headers.set('Content-Type', contentType);
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) headers.set('Content-Length', contentLength);
    headers.set('Cache-Control', 'no-store');

    return new Response(upstream.body, {
      status: 200,
      headers,
    });
  } catch (err) {
    if (request.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return new Response('Aborted', { status: 499 });
    }
    return new Response(err instanceof Error ? err.message : 'Media stream failed', { status: 502 });
  }
}

export function registerMediaProtocol(backend: ThumbBackend): void {
  protocol.handle('media', (request) => handleMediaRequest(request, backend));
}
