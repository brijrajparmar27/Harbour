import React from 'react';

const BOOT_DOT_DELAYS = [0, 0.24, 0.48, 0.72, 0.96];

interface WindowsBootSpinnerProps {
  size?: number;
  dotSize?: number;
  color?: string;
  label?: string;
}

export function WindowsBootSpinner({
  size = 38,
  dotSize = 5,
  color = 'var(--spinner-color, #2563eb)',
  label = 'Loading',
}: WindowsBootSpinnerProps): React.ReactElement {
  return (
    <div
      role="status"
      aria-label={label}
      style={{
        position: 'relative',
        width: size,
        height: size,
        flexShrink: 0,
      }}
    >
      {BOOT_DOT_DELAYS.map((delay, idx) => (
        <div
          key={idx}
          style={{
            position: 'absolute',
            inset: 0,
            opacity: 0,
            transform: 'rotate(225deg)',
            animation: 'win-boot-orbit 4.4s infinite',
            animationDelay: `${delay}s`,
          }}
        >
          <span
            style={{
              position: 'absolute',
              top: 0,
              left: '50%',
              width: dotSize,
              height: dotSize,
              marginLeft: -(dotSize / 2),
              borderRadius: '50%',
              background: color,
            }}
          />
        </div>
      ))}
    </div>
  );
}
