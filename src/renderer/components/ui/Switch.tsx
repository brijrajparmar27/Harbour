import React from 'react';

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  ariaLabel?: string;
  disabled?: boolean;
}

export function Switch({
  checked,
  onChange,
  label,
  ariaLabel,
  disabled = false,
}: SwitchProps): React.ReactElement {
  return (
    <label
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 12,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        userSelect: 'none',
      }}
    >
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => !disabled && onChange(!checked)}
        style={{
          position: 'relative',
          width: 44,
          height: 24,
          borderRadius: 9999,
          border: 'none',
          padding: 2,
          cursor: disabled ? 'not-allowed' : 'pointer',
          backgroundColor: checked ? 'var(--switch-on-bg, #0b0b0f)' : 'var(--switch-off-bg, #e5e7eb)',
          transition: 'background-color 160ms ease',
          flexShrink: 0,
        }}
        className={checked ? 'switch-track-on' : 'switch-track-off'}
      >
        <span
          style={{
            display: 'block',
            width: 20,
            height: 20,
            borderRadius: 9999,
            backgroundColor: checked ? 'var(--switch-thumb-on, #ffffff)' : '#ffffff',
            boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
            transform: checked ? 'translateX(20px)' : 'translateX(0)',
            transition: 'transform 160ms cubic-bezier(0.16, 1, 0.3, 1)',
          }}
        />
      </button>
      {label && (
        <span style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--text-primary)' }}>
          {label}
        </span>
      )}
    </label>
  );
}
