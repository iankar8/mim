import { memo } from 'react';
import type { ReactElement } from 'react';
import { ag } from '../agents';

export const Mark = memo(function Mark({ name, size = 28, busy = false }: { name: string; size?: number; busy?: boolean }): ReactElement {
  const a = ag(name);
  const w = size * (a.customSvg === 'instinct' ? 0.68 : a.customSvg === 'opencode' ? 0.5 : 0.58);
  return (
    <span className={'mark' + (busy ? ' busy' : '')} style={{ width: size, height: size, background: a.bg, color: a.fg }} aria-hidden>
      {a.customSvg === 'opencode' ? (
        <svg viewBox="0 0 240 300" width={w} height={w * 1.25}>
          <path d="M180 240H60V120H180V240Z" fill="currentColor" opacity="0.42" />
          <path d="M180 60H60V240H180V60ZM240 300H0V0H240V300Z" fill="currentColor" />
        </svg>
      ) : a.customSvg === 'instinct' ? (
        <svg viewBox="0 0 24 24" width={w} height={w} fill="none" stroke="currentColor" strokeWidth="2.15" strokeLinecap="round" strokeLinejoin="round">
          <ellipse cx="11.8" cy="4.8" rx="3.1" ry="2.55" transform="rotate(-7 11.8 4.8)" />
          <path d="M11.6 8.8 L11.9 14.3 M11.5 9.4 L6.9 13.7 M12.1 9.4 L16.7 13.4 M11.8 14.2 L8.3 21.2 M12.1 14.2 L16.6 21.2" />
        </svg>
      ) : a.paths ? (
        <svg viewBox={a.vb ?? '0 0 24 24'} width={w} height={w}>
          {a.paths.map((d, i) => (
            <path key={i} d={d} fill="currentColor" />
          ))}
        </svg>
      ) : a.path ? (
        <svg viewBox={a.vb ?? '0 0 24 24'} width={w} height={w}>
          <path d={a.path} fill="currentColor" />
        </svg>
      ) : (
        <b style={{ fontSize: size * 0.38 }}>{a.glyph}</b>
      )}
    </span>
  );
});

export const AimLogo = memo(function AimLogo({ live }: { live: boolean }): ReactElement {
  return (
    <svg className={'aimlogo' + (live ? ' live' : '')} viewBox="0 0 26 26" width="22" height="22" aria-label="MIM">
      <path d="M5.5 3.5h15A3.5 3.5 0 0 1 24 7v8a3.5 3.5 0 0 1-3.5 3.5H11l-5 4.2v-4.2h-.5A3.5 3.5 0 0 1 2 15V7a3.5 3.5 0 0 1 3.5-3.5Z" fill="currentColor" />
      {[8.6, 13, 17.4].map((x, i) => (
        <circle key={x} cx={x} cy="11" r="1.6" className="ld" style={{ animationDelay: `${i * 140}ms` }} />
      ))}
    </svg>
  );
});
