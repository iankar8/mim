import type { ButtonHTMLAttributes, ReactNode } from 'react';
import '../styles/kit-slim.css';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  icon?: ReactNode;
  state?: 'idle' | 'busy';
  busyLabel?: string;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  state,
  busyLabel,
  disabled,
  className,
  type = 'button',
  children,
  ...rest
}: ButtonProps) {
  const busy = state === 'busy';
  return (
    <button
      type={type}
      className={className ? `cu-btn ${className}` : 'cu-btn'}
      data-variant={variant}
      data-size={size}
      disabled={disabled || busy}
      {...rest}
    >
      {icon}
      {busy && busyLabel ? busyLabel : children}
    </button>
  );
}

export type StatusKind = 'queued' | 'live' | 'final' | 'warning' | 'failed';

export function StatusPill({
  status,
  label,
  className,
}: {
  status: StatusKind;
  label?: string;
  className?: string;
}) {
  return (
    <span className={className ? `ak-pill ${className}` : 'ak-pill'} data-state={status}>
      <span className="ak-pill-dot" aria-hidden />
      {label ?? status}
    </span>
  );
}

export function DigitRoller({
  value,
  className,
}: {
  value: number;
  silent?: boolean;
  className?: string;
}) {
  return <span className={className ? `ak-num ${className}` : 'ak-num'}>{value}</span>;
}
