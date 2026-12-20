import React, { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import { ArrowLeft, Bookmark, Download, ExternalLink, Globe, Loader2 } from 'lucide-react';
import type { PreviewSessionInfo, SiteInfo, VideoCard } from '../../shared/ipc';
import {
  isVpnBlockError,
  resolveSiteInfo,
  useAutoVpnPrompt,
  type VpnPromptRequest,
} from '../utils/vpn';

interface VideoPlayerPageProps {
  video: VideoCard;
  bookmarked: boolean;
  sites?: SiteInfo[];
  vpnSites?: string[];
  onPromptVpn?: (req: VpnPromptRequest) => void;
  onToggleBookmark: (video: VideoCard) => void;
  onDownload: (video: VideoCard) => void;
  onClose: () => void;
}

export function VideoPlayerPage({
  video,
  bookmarked,
  sites = [],
  vpnSites = [],
  onPromptVpn,
  onToggleBookmark,
  onDownload,
  onClose,
}: VideoPlayerPageProps): React.ReactElement {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const sessionRef = useRef<PreviewSessionInfo | null>(null);
  const handedOffRef = useRef(false);
  const mediaRecoveryCountRef = useRef(0);
  const lastStallNudgeMsRef = useRef(0);

  const [session, setSession] = useState<PreviewSessionInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [externalNotice, setExternalNotice] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const resolvedSite = useMemo(
    () => resolveSiteInfo(video.site_name || video.url, sites),
    [video.site_name, video.url, sites]
  );

  useAutoVpnPrompt({
    enabled: Boolean(error),
    error,
    errorSignature: `${video.url}:${retryNonce}`,
    siteKey: resolvedSite.siteKey,
    siteName: resolvedSite.siteName,
    vpnSites,
    onPromptVpn,
    onRetry: () => setRetryNonce((n) => n + 1),
  });

  useEffect(() => {
    let cancelled = false;
    handedOffRef.current = false;
    mediaRecoveryCountRef.current = 0;
    setSession(null);
    setLoading(true);
    setError(null);
    setExternalNotice(null);

    void window.api
      .startPreview({ url: video.url })
      .then((info) => {
        if (cancelled) {
          if (!handedOffRef.current) {
            void window.api.stopPreview(info.token);
          }
          return;
        }
        sessionRef.current = info;
        setSession(info);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      const current = sessionRef.current;
      sessionRef.current = null;

      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }

      const el = videoRef.current;
      if (el) {
        el.pause();
        el.removeAttribute('src');
        el.src = '';
        el.load();
      }

      // Critical: if handed off to external player, leave proxy alive for 180s sliding TTL
      if (current && !handedOffRef.current) {
        void window.api.stopPreview(current.token);
      }
    };
  }, [video.url, retryNonce]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !session) return;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    if (session.mode === 'direct') {
      el.src = session.url;
      void el.play().catch(() => {});
      return;
    }

    if (Hls.isSupported()) {
      const hls = new Hls({
        maxBufferLength: 20,
        maxMaxBufferLength: 30,
        backBufferLength: 15,
        enableWorker: true,
      });
      hlsRef.current = hls;
      hls.loadSource(session.url);
      hls.attachMedia(el);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        void el.play().catch(() => {});
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR) {
          const now = Date.now();
          if (now - lastStallNudgeMsRef.current > 2500 && !el.paused) {
            lastStallNudgeMsRef.current = now;
            try {
              el.currentTime += 0.1;
            } catch {
              // Ignore seek errors
            }
          }
          return;
        }

        if (data.details === Hls.ErrorDetails.FRAG_PARSING_ERROR) {
          if (mediaRecoveryCountRef.current < 3) {
            mediaRecoveryCountRef.current += 1;
            hls.recoverMediaError();
          }
          return;
        }

        if (!data.fatal) return;

        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (mediaRecoveryCountRef.current < 3) {
            mediaRecoveryCountRef.current += 1;
            hls.recoverMediaError();
          } else {
            setError('Media decode error. Try opening in an external player.');
            hls.destroy();
          }
        } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          if (mediaRecoveryCountRef.current < 2) {
            mediaRecoveryCountRef.current += 1;
            hls.startLoad();
          } else {
            setError(`Network error (${data.details}). Try opening in an external player.`);
          }
        } else {
          setError(`Playback failed (${data.details}).`);
          hls.destroy();
        }
      });

      return () => {
        hls.destroy();
        if (hlsRef.current === hls) {
          hlsRef.current = null;
        }
      };
    }

    if (el.canPlayType('application/vnd.apple.mpegurl')) {
      el.src = session.url;
      void el.play().catch(() => {});
    } else {
      setError('HLS playback is not supported in this renderer.');
    }
  }, [session]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleOpenExternal = async () => {
    if (!session) return;
    handedOffRef.current = true;
    const el = videoRef.current;
    if (el) el.pause();

    const res = await window.api.openExternalPlayer(session.url);
    if (res.ok) {
      setExternalNotice(`Opened in ${res.player ?? 'external player'}`);
    } else {
      handedOffRef.current = false;
      setExternalNotice(res.error ?? 'Failed to launch external player.');
    }
  };

  const handlePausePlay = (paused: boolean) => {
    const token = sessionRef.current?.token;
    if (token) {
      void window.api.setPreviewQos({ token, paused });
    }
  };

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flex: 1 }}>
          <button
            type="button"
            onClick={onClose}
            className="btn-base btn-outline"
            style={{ height: 36, padding: '0 14px', fontSize: 13, borderRadius: 9999, flexShrink: 0 }}
          >
            <ArrowLeft size={15} />
            <span>Back</span>
          </button>

          <div style={{ minWidth: 0 }}>
            <div
              title={video.title}
              style={{
                fontSize: 15,
                fontWeight: 600,
                color: 'var(--text-primary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {video.title}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 1 }}>
              {video.site_name}
              {video.code ? ` • ${video.code}` : ''}
              {video.duration ? ` • ${video.duration}` : ''}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {externalNotice && (
            <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{externalNotice}</span>
          )}
          <button
            type="button"
            onClick={() => onToggleBookmark(video)}
            className={bookmarked ? 'pill-base pill-warning' : 'btn-base btn-outline'}
            style={{
              height: 36,
              padding: '0 14px',
              fontSize: 13,
              borderRadius: 9999,
              border: bookmarked ? 'none' : undefined,
              cursor: 'pointer',
            }}
          >
            <Bookmark size={14} fill={bookmarked ? 'currentColor' : 'none'} />
            <span>{bookmarked ? 'Bookmarked' : 'Bookmark'}</span>
          </button>
          <button
            type="button"
            onClick={() => onDownload(video)}
            className="btn-base btn-outline"
            style={{ height: 36, padding: '0 14px', fontSize: 13, borderRadius: 9999 }}
          >
            <Download size={14} />
            <span>Download</span>
          </button>
          <button
            type="button"
            disabled={!session}
            onClick={() => void handleOpenExternal()}
            className="btn-base btn-primary"
            style={{ height: 36, padding: '0 16px', fontSize: 13, borderRadius: 9999 }}
          >
            <ExternalLink size={14} />
            <span>External</span>
          </button>
        </div>
      </div>

      <div
        className="smooth-corners"
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          width: '100%',
          borderRadius: 20,
          overflow: 'hidden',
          background: '#050608',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <video
          ref={videoRef}
          controls
          playsInline
          onPause={() => handlePausePlay(true)}
          onPlay={() => handlePausePlay(false)}
          style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block', background: '#000' }}
        />

        {loading && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 10,
              background: 'rgba(5, 6, 8, 0.72)',
              color: '#cbd5e1',
              fontSize: 13,
            }}
          >
            <Loader2 size={24} className="animate-spin" />
            <span>Pre-warming stream…</span>
          </div>
        )}

        {error && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 12,
              background: 'rgba(5, 6, 8, 0.85)',
              color: '#fda29b',
              fontSize: 13,
              padding: 20,
              textAlign: 'center',
            }}
          >
            <div>{error}</div>
            {isVpnBlockError(error) &&
              onPromptVpn &&
              resolvedSite.siteKey &&
              !vpnSites.includes(resolvedSite.siteKey) && (
                <button
                  type="button"
                  onClick={() =>
                    onPromptVpn({
                      siteKey: resolvedSite.siteKey,
                      siteName: resolvedSite.siteName,
                      onRetry: () => setRetryNonce((n) => n + 1),
                    })
                  }
                  className="btn-base btn-primary"
                  style={{ height: 38, padding: '0 16px', fontSize: 13 }}
                >
                  <Globe size={14} />
                  <span>Connect VPN &amp; Retry</span>
                </button>
              )}
            {session && (
              <button
                type="button"
                onClick={() => void handleOpenExternal()}
                className="btn-base btn-primary"
                style={{ height: 38, padding: '0 16px', fontSize: 13 }}
              >
                <ExternalLink size={14} />
                <span>Open in External Player</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
