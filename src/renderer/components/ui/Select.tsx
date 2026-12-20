import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  badge?: string;
  badgeTone?: 'light' | 'success' | 'info' | 'warning' | 'error';
  signalBars?: 1 | 2 | 3 | 4;
  title?: string;
}

function SignalBarsIcon({ bars }: { bars: 1 | 2 | 3 | 4 }): React.ReactElement {
  const heights = [4, 7, 10, 13];
  const activeColor =
    bars >= 3 ? '#22a06b' : bars === 2 ? '#d97706' : 'currentColor';
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      {heights.map((h, idx) => {
        const active = idx < bars;
        return (
          <rect
            key={idx}
            x={1 + idx * 3.2}
            y={13 - h}
            width="2.2"
            height={h}
            rx="0.7"
            fill={active ? activeColor : 'currentColor'}
            opacity={active ? 1 : 0.22}
          />
        );
      })}
    </svg>
  );
}

interface SelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  minWidth?: number;
  height?: number;
  fullWidth?: boolean;
}

export function Select({
  value,
  options,
  onChange,
  ariaLabel,
  minWidth = 148,
  height = 42,
  fullWidth = false,
}: SelectProps): React.ReactElement {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; width: number }>({
    top: 0,
    left: 0,
    width: minWidth,
  });

  const selected = options.find((o) => o.value === value) ?? options[0];

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setCoords({
      top: rect.bottom + 6,
      left: rect.left,
      width: Math.max(rect.width, minWidth),
    });
  };

  useLayoutEffect(() => {
    if (open) {
      updatePosition();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleKey);
    window.addEventListener('resize', updatePosition);
    return () => {
      window.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleKey);
      window.removeEventListener('resize', updatePosition);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="input-theme app-no-drag"
        style={{
          width: fullWidth ? '100%' : 'auto',
          minWidth: fullWidth ? 0 : minWidth,
          height,
          padding: '0 14px',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          cursor: 'pointer',
          fontWeight: 500,
          fontSize: 13.5,
          borderRadius: 'var(--radius-control)',
        }}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {selected?.label ?? value}
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {selected?.signalBars && <SignalBarsIcon bars={selected.signalBars} />}
          {selected?.badge && (
            <span
              className={`pill-base pill-${selected.badgeTone ?? 'light'}`}
              style={{ padding: '2px 7px', fontSize: 10.5, fontWeight: 600 }}
            >
              {selected.badge}
            </span>
          )}
          <ChevronDown
            size={15}
            style={{
              color: 'var(--text-secondary)',
              flexShrink: 0,
              transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
              transition: 'transform 180ms cubic-bezier(0.16, 1, 0.3, 1)',
            }}
          />
        </span>
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="popover-surface"
            style={{
              position: 'fixed',
              top: coords.top,
              left: coords.left,
              minWidth: coords.width,
              maxHeight: 280,
              overflowY: 'auto',
              padding: 6,
              zIndex: 99980,
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            }}
          >
            {options.map((opt) => {
              const isSelected = opt.value === value;
              const isDisabled = Boolean(opt.disabled);
              return (
                <button
                  key={opt.value}
                  type="button"
                  disabled={isDisabled}
                  title={
                    opt.title ||
                    (isDisabled && opt.badge ? `${opt.label} (${opt.badge})` : opt.label)
                  }
                  onClick={() => {
                    if (isDisabled) return;
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-md)',
                    border: 'none',
                    cursor: isDisabled ? 'not-allowed' : 'pointer',
                    opacity: isDisabled ? 0.48 : 1,
                    fontSize: 13,
                    fontWeight: isSelected ? 600 : 500,
                    textAlign: 'left',
                    background: isSelected ? 'var(--pill-selected-bg, #0b0b0f)' : 'transparent',
                    color: isSelected ? 'var(--pill-selected-fg, #ffffff)' : 'var(--text-primary)',
                    transition: 'background-color 120ms ease',
                  }}
                  className={isSelected ? 'pill-dark' : isDisabled ? undefined : 'select-option-hover'}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {opt.label}
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {opt.signalBars && <SignalBarsIcon bars={opt.signalBars} />}
                    {opt.badge && (
                      <span
                        className={`pill-base pill-${opt.badgeTone ?? 'light'}`}
                        style={{ padding: '2px 7px', fontSize: 10.5, fontWeight: 600 }}
                      >
                        {opt.badge}
                      </span>
                    )}
                    {isSelected && <Check size={14} />}
                  </span>
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
