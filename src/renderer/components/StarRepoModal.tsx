import React, { useCallback, useEffect, useState } from 'react';
import { Heart, Star, X } from 'lucide-react';

const GITHUB_REPO_URL = 'https://github.com/brijrajparmar27/Harbour';
const CLOSE_REVEAL_DELAY_MS = 4000;

interface StarRepoModalProps {
  onClose: () => void;
}

export function StarRepoModal({ onClose }: StarRepoModalProps): React.ReactElement {
  const [canClose, setCanClose] = useState(false);
  const [starred, setStarred] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setCanClose(true);
    }, CLOSE_REVEAL_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);

  const handleDismiss = useCallback(() => {
    if (!canClose && !starred) return;
    void window.api.dismissStarPrompt(starred);
    onClose();
  }, [canClose, starred, onClose]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && canClose) {
        handleDismiss();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canClose, handleDismiss]);

  useEffect(() => {
    if (!starred) return;
    const timer = window.setTimeout(() => {
      onClose();
    }, 1100);
    return () => window.clearTimeout(timer);
  }, [starred, onClose]);

  const handleStarClick = () => {
    setStarred(true);
    void window.api.openExternalUrl(GITHUB_REPO_URL);
    void window.api.dismissStarPrompt(true);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="star-repo-title"
      onClick={handleDismiss}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 'var(--z-modal)' as unknown as number,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        backgroundColor: 'rgba(6, 8, 14, 0.56)',
        animation: 'harbour-backdrop-in 220ms ease-out both',
      }}
    >
      <div
        className="modal-surface smooth-corners app-no-drag"
        onClick={(e) => e.stopPropagation()}
        style={{
          position: 'relative',
          width: '100%',
          maxWidth: 780,
          padding: '54px 60px 48px',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          textAlign: 'center',
          animation: 'harbour-modal-in 280ms cubic-bezier(0.16, 1, 0.3, 1) both',
        }}
      >
        <button
          type="button"
          aria-label="Close"
          aria-hidden={!canClose}
          tabIndex={canClose ? 0 : -1}
          disabled={!canClose}
          onClick={handleDismiss}
          style={{
            position: 'absolute',
            top: 20,
            right: 20,
            width: 32,
            height: 32,
            borderRadius: 9999,
            border: '1px solid var(--border-hairline)',
            background: 'transparent',
            color: 'var(--text-muted)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: canClose ? 'pointer' : 'default',
            opacity: canClose ? 1 : 0,
            transform: canClose ? 'scale(1)' : 'scale(0.85)',
            pointerEvents: canClose ? 'auto' : 'none',
            transition: 'opacity 250ms ease, transform 250ms ease, color 150ms ease, background-color 150ms ease',
          }}
          onMouseEnter={(e) => {
            if (!canClose) return;
            e.currentTarget.style.color = 'var(--text-primary)';
            e.currentTarget.style.backgroundColor = 'var(--surface-input-inset)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.color = 'var(--text-muted)';
            e.currentTarget.style.backgroundColor = 'transparent';
          }}
        >
          <X size={15} />
        </button>

        {!starred ? (
          <>
            <p
              id="star-repo-title"
              className="font-heading"
              style={{
                margin: '4px 0 34px',
                fontSize: 18.5,
                fontWeight: 500,
                lineHeight: 1.55,
                letterSpacing: '-0.01em',
                color: 'var(--text-primary)',
                maxWidth: 660,
              }}
            >
              Hello kind stranger, a star on GitHub helps us to know that people are actually
              using our tool so we continue to work on it.
            </p>

            <button
              type="button"
              onClick={handleStarClick}
              className="btn-base btn-primary"
              style={{
                width: '100%',
                maxWidth: 280,
                height: 46,
                borderRadius: 12,
                fontSize: 14,
                fontWeight: 600,
              }}
            >
              <Star size={16} color="#fbbf24" fill="#fbbf24" />
              <span>Star the repository</span>
            </button>
          </>
        ) : (
          <div
            style={{
              padding: '22px 0 18px',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 14,
            }}
          >
            <div
              style={{
                width: 56,
                height: 56,
                borderRadius: 18,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'rgba(244, 63, 94, 0.14)',
                border: '1px solid rgba(244, 63, 94, 0.28)',
              }}
            >
              <Heart size={25} color="#fb7185" fill="#fb7185" />
            </div>
            <p
              id="star-repo-title"
              className="font-heading"
              style={{
                margin: 0,
                fontSize: 18.5,
                fontWeight: 600,
                color: 'var(--text-primary)',
              }}
            >
              Thank you — your support keeps Harbour moving forward.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
