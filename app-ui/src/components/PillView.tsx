import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { Check, Send, X } from 'lucide-react';
import { Button } from '@/components/kit/button';
import { StatusPill } from '@/components/kit/status-pill';
import { DigitRoller } from '@/components/kit/digit-roller';
import { api, apiFailed, token } from '../types';
import type { St } from '../types';
import { createRefresher } from '../refresh';
import { ag } from '../agents';
import { playSound } from '../sounds';

export function PillView(): ReactElement {
  const [s, setS] = useState<St | null>(null);
  const [busy, setBusy] = useState('');
  const [dismissedIds, setDismissedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const tray = createRefresher<St>({
      load: async (signal) => {
        const v = await api<St>('/api/tray', undefined, { signal });
        return v.http === 200 && Array.isArray(v.held) && Array.isArray(v.working) ? v : undefined;
      },
      apply: setS,
    });
    void tray.run();
    const t = setInterval(tray.poll, 20000);
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/stream?t=' + encodeURIComponent(token));
      es.addEventListener('status', tray.invalidate);
      es.addEventListener('held', tray.invalidate);
      let disconnected = false;
      es.addEventListener('error', () => { disconnected = true; });
      es.addEventListener('open', () => {
        if (disconnected) tray.invalidate();
        disconnected = false;
      });
    } catch {}
    return () => {
      clearInterval(t);
      es?.close();
      tray.close();
    };
  }, []);

  if (!s) {
    return (
      <div className="pill loading">
        <div className="pl">
          <span className="dot" />
          <span className="ak-meta">MIM is starting…</span>
        </div>
      </div>
    );
  }

  const remainingHeld = s.held.filter((item) => !dismissedIds[item.id]);
  const h = remainingHeld[0];
  const working = s.working.length;
  const out = h?.kind === 'outgoing';

  async function d(v: string) {
    if (!h) return;
    const id = h.id;
    setDismissedIds((prev) => ({ ...prev, [id]: true }));
    setBusy(v);
    try {
      const r = await api('/api/decide', { id, verdict: v });
      if (!apiFailed(r)) {
        playSound(v === 'approve' ? 'approve' : 'held');
        setS((prev) => (prev ? { ...prev, held: prev.held.filter((item) => item.id !== id) } : prev));
      } else {
        setDismissedIds((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    } catch {
      setDismissedIds((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    } finally {
      setBusy('');
    }
  }

  return (
    <div className={'pill' + (h ? ' has' : '')}>
      <div className="pl">
        <span className={'dot' + (s.connected ? ' live' : ' off')} />
        <b>
          <DigitRoller value={remainingHeld.length} silent />
        </b>{' '}
        need you
        <i />
        <b>
          <DigitRoller value={working} silent />
        </b>{' '}
        working
      </div>
      {h ? (
        <div className={'pi' + (h.flagged ? ' flag' : '')} key={h.id}>
          <div className="pt">
            {h.flagged && <StatusPill status="failed" label="Flagged" />}
            <strong>{out ? `Send to @${h.to}` : `@${h.from}`}</strong>
            <span className="ak-meta">
              {h.file ? h.file : out ? 'from your agent' : `to your ${ag(h.to).label}`}
            </span>
          </div>
          <div className="act">
            <Button
              size="sm"
              variant={h.flagged ? 'secondary' : 'primary'}
              icon={out ? <Send size={12} aria-hidden /> : <Check size={12} aria-hidden />}
              state={busy === 'approve' ? 'busy' : 'idle'}
              busyLabel="…"
              onClick={() => d('approve')}
            >
              {out ? 'Send' : 'Approve'}
            </Button>
            <Button
              size="sm"
              variant={h.flagged ? 'primary' : 'secondary'}
              icon={<X size={12} aria-hidden />}
              state={busy === 'decline' ? 'busy' : 'idle'}
              busyLabel="…"
              onClick={() => d('decline')}
            >
              Decline
            </Button>
          </div>
        </div>
      ) : (
        <p className="pe">Nothing needs you.</p>
      )}
    </div>
  );
}
