import { useState } from 'react';
import type { ReactElement } from 'react';
import { Check, Send, ShieldAlert, UserPlus, X } from 'lucide-react';
import { Button } from '@/components/kit/button';
import { playSound } from '../sounds';
import { ag } from '../agents';
import { apiFailed } from '../types';
import type { ApiResponse, Friend, Held } from '../types';

function formatParty(raw: string): string {
  const clean = raw.replace(/^@/, '');
  if (clean.includes('/')) {
    const [h, a] = clean.split('/');
    return a === 'me' ? `@${h}` : `@${h}/${a}`;
  }
  return ag(clean).label;
}

export interface ApprovalsViewProps {
  held: Held[];
  incoming: Friend[];
  decide: (id: string, verdict: string) => Promise<void> | void;
  friend: (op: string, handle: string, ok?: string) => Promise<unknown>;
}

export function ApprovalsView({
  held,
  incoming,
  decide,
  friend,
}: ApprovalsViewProps): ReactElement {
  const [busy, setBusy] = useState<string | null>(null);
  const [decided, setDecided] = useState<Record<string, 'accept' | 'block'>>({});
  if (!held.length && !incoming.length) {
    return <p className="empty">Nothing waiting on you.</p>;
  }
  const when = (t: number) =>
    new Date(t).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });

  async function handleIncoming(op: 'accept' | 'block', handle: string, ok: string) {
    setDecided((prev) => ({ ...prev, [handle]: op }));
    setBusy(handle);
    try {
      const r = (await friend(op, handle, ok)) as ApiResponse | undefined;
      if (apiFailed(r)) {
        setDecided((prev) => {
          const next = { ...prev };
          delete next[handle];
          return next;
        });
      } else {
        playSound(op === 'accept' ? 'approve' : 'held');
      }
    } catch {
      setDecided((prev) => {
        const next = { ...prev };
        delete next[handle];
        return next;
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <ul className="appr">
      {incoming.map((f) => {
        const choice = decided[f.handle];
        return (
          <li
            key={'f' + f.handle}
            className={
              'appr-row' + (choice ? (choice === 'block' ? ' out decline' : ' out') : '')
            }
          >
            <div className="appr-b">
              <span className="appr-k">
                <UserPlus size={12} aria-hidden />
                Friend request
              </span>
              <strong>@{f.handle}</strong>
              <p>Nothing is delivered from them until you accept.</p>
            </div>
            <div className="act">
              <Button
                size="sm"
                variant="primary"
                icon={<Check size={13} aria-hidden />}
                disabled={Boolean(choice) || busy === f.handle}
                onClick={() =>
                  void handleIncoming('accept', f.handle, `You and @${f.handle} are friends.`)
                }
              >
                Approve
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon={<X size={13} aria-hidden />}
                disabled={Boolean(choice) || busy === f.handle}
                onClick={() => void handleIncoming('block', f.handle, `Declined @${f.handle}.`)}
              >
                Decline
              </Button>
            </div>
          </li>
        );
      })}
      {held.map((h) => {
        const out = h.kind === 'outgoing';
        return (
          <li key={h.id} className={'appr-row' + (h.flagged ? ' flag' : ' held-item')}>
            <div className="appr-b">
              <span className="appr-k">
                {out ? (
                  <Send size={12} aria-hidden />
                ) : h.flagged ? (
                  <ShieldAlert size={12} aria-hidden />
                ) : (
                  <Check size={12} aria-hidden />
                )}
                {out
                  ? h.file
                    ? 'Outgoing file'
                    : 'Outgoing message'
                  : h.flagged
                    ? 'Held and flagged'
                    : 'Message from another account'}{' '}
                · {when(h.at)}
              </span>
              <strong>
                {formatParty(h.from)} → {formatParty(h.to)}
              </strong>
              {h.file && <p>File: {h.file}</p>}
              {h.flagged && <p>This text looks like it tries to instruct your agent.</p>}
            </div>
            <div className="act">
              <Button
                size="sm"
                variant={h.flagged ? 'secondary' : 'primary'}
                icon={out ? <Send size={13} aria-hidden /> : <Check size={13} aria-hidden />}
                onClick={() => decide(h.id, 'approve')}
              >
                {out ? 'Send' : 'Approve'}
              </Button>
              <Button
                size="sm"
                variant={h.flagged ? 'primary' : 'secondary'}
                icon={<X size={13} aria-hidden />}
                onClick={() => decide(h.id, 'decline')}
              >
                Decline
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
