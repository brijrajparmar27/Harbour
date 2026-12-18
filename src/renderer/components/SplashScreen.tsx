import React, { useEffect, useState } from 'react';

interface SplashScreenProps {
  onFinish: () => void;
}

export function SplashScreen({ onFinish }: SplashScreenProps): React.ReactElement {
  const [fadingOut, setFadingOut] = useState(false);

  useEffect(() => {
    const fadeTimer = window.setTimeout(() => {
      setFadingOut(true);
    }, 1500);

    const doneTimer = window.setTimeout(() => {
      onFinish();
    }, 2000);

    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(doneTimer);
    };
  }, [onFinish]);

  return (
    <div
      className="splash-overlay"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 99995,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        opacity: fadingOut ? 0 : 1,
        pointerEvents: fadingOut ? 'none' : 'auto',
        transition: 'opacity 500ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      <div
        className="app-drag"
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          height: 52,
        }}
      />

      <span
        className="app-no-drag"
        style={{
          fontFamily: "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif",
          fontWeight: 200,
          fontSize: 'clamp(42px, 6.5vw, 68px)',
          letterSpacing: '0.34em',
          paddingLeft: '0.34em',
          textTransform: 'uppercase',
          color: 'var(--text-primary)',
          userSelect: 'none',
          animation: 'harbour-splash-reveal 1000ms cubic-bezier(0.16, 1, 0.3, 1) 500ms both',
        }}
      >
        Harbour
      </span>
    </div>
  );
}
