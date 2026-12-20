'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import Icon, { type IconName } from './Icon';

export interface MoreMenuItem {
  label: string;
  icon?: IconName;
  onSelect: () => void;
  disabled?: boolean;
  /** A quiet second line under the label. */
  hint?: string;
}

interface MoreMenuProps {
  /** Spoken name of the 「⋯」 button, e.g. 「更多課程動作」. */
  label: string;
  items: MoreMenuItem[];
  className?: string;
  /** Which edge of the button the menu lines up with. */
  align?: 'start' | 'end';
}

/**
 * 「⋯」 with a short menu (v3.1.0). Low-use actions live here so the page
 * shows one quiet button instead of a row of them. Closes on a choice, a
 * click outside, or Escape (which returns focus to the button).
 */
export default function MoreMenu({ label, items, className = '', align = 'end' }: MoreMenuProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    // Move focus into the menu so keyboard users land on the first choice.
    wrapRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const list = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
    );
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? (at + 1) % list.length : (at - 1 + list.length) % list.length;
    list[next]?.focus();
  };

  return (
    <div className={`more-menu ${className}`} ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className={`more-menu-btn ${open ? 'active' : ''}`}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="more" />
      </button>
      {open && (
        <div
          className={`more-menu-list align-${align}`}
          role="menu"
          id={menuId}
          aria-label={label}
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className="more-menu-item"
              disabled={item.disabled}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.icon && <Icon name={item.icon} size={1} />}
              <span className="more-menu-text">
                <span>{item.label}</span>
                {item.hint && <span className="more-menu-hint">{item.hint}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
