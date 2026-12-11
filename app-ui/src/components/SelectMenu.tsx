import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement, ReactNode } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  sublabel?: string;
  icon?: ReactNode;
}

export interface SelectMenuProps<T extends string = string> {
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  align?: 'left' | 'right';
  side?: 'auto' | 'top' | 'bottom';
  prefix?: string;
}

export function SelectMenu<T extends string = string>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  align = 'left',
  side = 'auto',
  prefix,
}: SelectMenuProps<T>): ReactElement {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [resolvedSide, setResolvedSide] = useState<'top' | 'bottom'>(
    side === 'top' ? 'top' : 'bottom',
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();

  const currentIdx = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const current = options[currentIdx];
  const activeOptionId = open && options[activeIdx] ? `${listId}-opt-${activeIdx}` : undefined;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  useEffect(() => {
    if (open && activeOptionId) {
      document.getElementById(activeOptionId)?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [open, activeOptionId]);

  function openMenu() {
    if (disabled || options.length === 0) return;
    if (side === 'top' || side === 'bottom') {
      setResolvedSide(side);
    } else {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (rect && rect.height > 0) {
        const spaceBelow = window.innerHeight - rect.bottom;
        const spaceAbove = rect.top;
        setResolvedSide(spaceBelow < 190 && spaceAbove > spaceBelow ? 'top' : 'bottom');
      } else {
        setResolvedSide('bottom');
      }
    }
    setActiveIdx(currentIdx);
    setOpen(true);
  }

  function selectIndex(i: number) {
    const opt = options[i];
    if (!opt) return;
    onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (disabled || options.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) openMenu();
      else setActiveIdx((i) => (i + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) openMenu();
      else setActiveIdx((i) => (i - 1 + options.length) % options.length);
    } else if (e.key === 'Home' && open) {
      e.preventDefault();
      setActiveIdx(0);
    } else if (e.key === 'End' && open) {
      e.preventDefault();
      setActiveIdx(options.length - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (open) {
        e.preventDefault();
        selectIndex(activeIdx);
      }
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    } else if (e.key === 'Tab' && open) {
      setOpen(false);
    }
  }

  return (
    <div className="select-menu" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className="select-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeOptionId}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openMenu())}
      >
        {current?.icon}
        <span>{prefix ? `${prefix}${current?.label ?? ''}` : current?.label ?? ''}</span>
        <ChevronDown size={13} className="select-chev" aria-hidden />
      </button>
      {open && (
        <div
          id={listId}
          role="listbox"
          aria-label={ariaLabel}
          className={'select-popover ' + align + (resolvedSide === 'top' ? ' top' : '')}
        >
          {options.map((opt, i) => (
            <button
              key={opt.value}
              id={`${listId}-opt-${i}`}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={opt.value === value}
              className={
                'select-opt' +
                (opt.value === value ? ' selected' : '') +
                (i === activeIdx ? ' active' : '')
              }
              onMouseEnter={() => setActiveIdx(i)}
              onClick={() => selectIndex(i)}
            >
              {opt.icon}
              <span className="select-opt-text">
                <span className="select-opt-label">{opt.label}</span>
                {opt.sublabel && <span className="select-opt-sub">{opt.sublabel}</span>}
              </span>
              {opt.value === value && <Check size={12} className="select-check" aria-hidden />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
