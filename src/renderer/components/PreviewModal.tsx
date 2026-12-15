import React, { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { Bookmark, Download, ExternalLink, Loader2, X } from 'lucide-react';
import type { PreviewSessionInfo, VideoCard } from '../../shared/ipc';

interface PreviewModalProps {
  video: VideoCard;
  bookmarked: boolean;
  onToggleBookmark: (video: VideoCard) => void;
  onDownload: (video: VideoCard) => void;
  onClose: () => void;
}

export function PreviewModal({
  video,
  bookmarked,
  onToggleBookmark,
  onDownload,
  onClose,
}: PreviewModalProps): React.ReactElement {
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

  useEffect(() => {
    let cancelled = false;
    handedOffRef.current = false;
    mediaRecoveryCountRef.current = 0;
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
  }, [video.url]);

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
      setExternalNotice(`Opened in ${res.player ?? 'external player'}. Closing modal keeps stream active.`);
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
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1000,
        background: 'rgba(8, 10, 14, 0.82)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 'min(960px, 100%)',
          background: '#13161e',
          border: '1px solid #262c3d',
          borderRadius: 12,
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 24px 64px rgba(0,0,0,0.6)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '12px 16px',
            borderBottom: '1px solid #202534',
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 14.5, fontWeight: 600, color: '#f3f4f6', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {video.title}
            </div>
            <div style={{ fontSize: 12, color: '#9ca3af', marginTop: 2 }}>
              {video.site_name}
              {video.code ? ` • ${video.code}` : ''}
              {video.duration ? ` • ${video.duration}` : ''}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close preview"
            style={{
              width: 30,
              height: 30,
              borderRadius: 7,
              border: '1px solid #262c3d',
              background: '#161922',
              color: '#9ca3af',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            <X size={16} />
          </button>
        </div>

        <div
          style={{
            position: 'relative',
            width: '100%',
            aspectRatio: '16 / 9',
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
            style={{ width: '100%', height: '100%', display: 'block', background: '#000' }}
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
                gap: 10,
                background: 'rgba(5, 6, 8, 0.85)',
                color: '#f87171',
                fontSize: 13,
                padding: 20,
                textAlign: 'center',
              }}
            >
              <div>{error}</div>
              {session && (
                <button
                  type="button"
                  onClick={() => void handleOpenExternal()}
                  style={actionBtnStyle('#2563eb')}
                >
                  <ExternalLink size={14} />
                  <span>Open in External Player</span>
                </button>
              )}
            </div>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '12px 16px',
            borderTop: '1px solid #202534',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              onClick={() => onToggleBookmark(video)}
              style={actionBtnStyle(bookmarked ? '#b45309' : '#1f2637')}
            >
              <Bookmark size={14} />
              <span>{bookmarked ? 'Bookmarked' : 'Bookmark'}</span>
            </button>
            <button
              type="button"
              onClick={() => onDownload(video)}
              style={actionBtnStyle('#1f2637')}
            >
              <Download size={14} />
              <span>Download</span>
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {externalNotice && (
              <span style={{ fontSize: 12, color: '#9ca3af' }}>{externalNotice}</span>
            )}
            <button
              type="button"
              disabled={!session}
              onClick={() => void handleOpenExternal()}
              style={actionBtnStyle(session ? '#2563eb' : '#1f2637', !session)}
            >
              <ExternalLink size={14} />
              <span>Open in External Player</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function actionBtnStyle(bg: string, disabled = false): React.CSSProperties {
  return {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    padding: '7px 12px',
    borderRadius: 7,
    border: '1px solid #2b3245',
    background: bg,
    color: disabled ? '#6b7280' : '#f3f4f6',
    fontSize: 12.5,
    fontWeight: 500,
    cursor: disabled ? 'not-allowed' : 'pointer',
  };
}
