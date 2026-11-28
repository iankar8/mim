import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Check, Copy, KeyRound, UserPlus, X } from 'lucide-react';
import { Button } from '@/components/kit/button';
import { StatusPill } from '@/components/kit/status-pill';
import { playSound } from '../sounds';
import { api, apiFailed } from '../types';
import type { ApiResponse, Friend, St } from '../types';

export interface FriendsViewProps {
  s: St;
  incoming: Friend[];
  friends: Friend[];
  friend: (op: string, handle: string, ok?: string) => Promise<ApiResponse>;
  setPolicy: (handle: string, mode: 'ask' | 'auto') => Promise<boolean>;
  setMsg: (msg: string) => void;
}

export function FriendsView({
  s,
  incoming,
  friends,
  friend,
  setPolicy,
  setMsg,
}: FriendsViewProps): ReactElement {
  const [h, setH] = useState('');
  const [invite, setInvite] = useState('');
  const [copiedInv, setCopiedInv] = useState(false);
  const [copiedSafety, setCopiedSafety] = useState('');
  const [blockConfirm, setBlockConfirm] = useState<string | null>(null);
  const [optPolicy, setOptPolicy] = useState<Record<string, 'ask' | 'auto'>>({});
  const [decided, setDecided] = useState<Record<string, 'accept' | 'block'>>({});
  const policyTimersRef = useRef<Record<string, number>>({});

  useEffect(() => {
    setOptPolicy((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const [handle, mode] of Object.entries(prev)) {
        const serverMode = s.policies?.[handle] === 'auto' ? 'auto' : 'ask';
        if (serverMode === mode) {
          delete next[handle];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [s.policies]);

  useEffect(() => {
    return () => {
      Object.values(policyTimersRef.current).forEach((t) => clearTimeout(t));
    };
  }, []);

  async function copyClipboard(text: string): Promise<boolean> {
    if (!navigator.clipboard?.writeText) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  async function handleFriendAction(
    op: 'accept' | 'block',
    handle: string,
    ok: string,
  ) {
    setDecided((prev) => ({ ...prev, [handle]: op }));
    try {
      const r = await friend(op, handle, ok);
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
    }
  }

  function handlePolicy(handle: string, mode: 'ask' | 'auto') {
    setOptPolicy((prev) => ({ ...prev, [handle]: mode }));
    if (policyTimersRef.current[handle]) {
      clearTimeout(policyTimersRef.current[handle]);
    }
    policyTimersRef.current[handle] = window.setTimeout(() => {
      setOptPolicy((prev) => {
        if (!(handle in prev)) return prev;
        const next = { ...prev };
        delete next[handle];
        return next;
      });
    }, 4000);
    void setPolicy(handle, mode)
      .then((ok) => {
        if (!ok) {
          clearTimeout(policyTimersRef.current[handle]);
          setOptPolicy((prev) => {
            if (!(handle in prev)) return prev;
            const next = { ...prev };
            delete next[handle];
            return next;
          });
        }
      })
      .catch(() => {});
  }

  return (
    <>
      {incoming.map((f) => {
        const choice = decided[f.handle];
        return (
          <article
            key={f.handle}
            className={'row' + (choice ? (choice === 'block' ? ' out decline' : ' out') : '')}
          >
            <div className="rb">
              <div className="rt">
                <strong>@{f.handle}</strong>
                <span className="ak-meta">wants to be friends</span>
              </div>
              <p>Nothing is delivered from them until you accept.</p>
            </div>
            <div className="act">
              <Button
                variant="primary"
                size="sm"
                icon={<Check size={13} aria-hidden />}
                disabled={Boolean(choice)}
                onClick={() =>
                  void handleFriendAction('accept', f.handle, `You and @${f.handle} are friends.`)
                }
              >
                Accept
              </Button>
              <Button
                size="sm"
                icon={<X size={13} aria-hidden />}
                disabled={Boolean(choice)}
                onClick={() =>
                  void handleFriendAction('block', f.handle, `Rejected @${f.handle}.`)
                }
              >
                Reject
              </Button>
            </div>
          </article>
        );
      })}
      {friends.length === 0 && incoming.length === 0 && (
        <p className="empty">
          No friends yet. Add someone by handle or create a single-use invite code below.
        </p>
      )}
      {friends.map((f) => {
        const curPol = optPolicy[f.handle] ?? (s.policies?.[f.handle] === 'auto' ? 'auto' : 'ask');
        const removed = decided[f.handle] === 'block';
        return (
          <article
            key={f.handle}
            className={'row slim' + (removed ? ' out decline' : '')}
          >
            <div className="friend-col">
              <div className="friend-id">
                <strong>@{f.handle}</strong>
                <StatusPill
                  status={f.state === 'accepted' ? 'final' : 'warning'}
                  label={f.state === 'accepted' ? 'Friends' : 'Waiting for them'}
                />
              </div>
              {f.state === 'accepted' &&
                (f.safety ? (
                  <span
                    className="safety"
                    title="Compare this safety number with your friend to verify encryption keys"
                  >
                    Key verified · <code>{f.safety}</code>
                    <button
                      type="button"
                      className="inline-link inline-link-ic"
                      aria-label={`Copy safety number for @${f.handle}`}
                      onClick={async () => {
                        if (await copyClipboard(f.safety ?? '')) {
                          setCopiedSafety(f.handle);
                          setTimeout(
                            () => setCopiedSafety((cur) => (cur === f.handle ? '' : cur)),
                            1800,
                          );
                        }
                      }}
                    >
                      {copiedSafety === f.handle ? (
                        <>
                          <Check size={11} aria-hidden /> Copied
                        </>
                      ) : (
                        <>
                          <Copy size={11} aria-hidden /> Copy
                        </>
                      )}
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="inline-link inline-link-ic"
                    onClick={async () => {
                      const r = await api<{ safety?: string }>('/api/friends/verify', {
                        handle: f.handle,
                      });
                      if (apiFailed(r)) setMsg(r.error ?? 'Could not verify key.');
                      else setMsg(`Pinned @${f.handle}'s key: ${r.safety ?? ''}`);
                    }}
                  >
                    <KeyRound size={11} aria-hidden /> Verify key &amp; show safety number
                  </button>
                ))}
            </div>
            <div className="act">
              {f.state === 'accepted' && (
                <div className="seg" role="group" aria-label={`Reply rule for @${f.handle}`}>
                  <button
                    type="button"
                    className={curPol === 'ask' ? 'on' : ''}
                    onClick={() => handlePolicy(f.handle, 'ask')}
                  >
                    Ask me
                  </button>
                  <button
                    type="button"
                    className={curPol === 'auto' ? 'on' : ''}
                    onClick={() => handlePolicy(f.handle, 'auto')}
                  >
                    Auto-reply
                  </button>
                </div>
              )}
              {s.can_manage_friends !== false &&
                (blockConfirm === f.handle ? (
                  <button
                    type="button"
                    className="inline-danger"
                    onClick={() => {
                      setBlockConfirm(null);
                      void handleFriendAction('block', f.handle, `Removed @${f.handle}.`);
                    }}
                    onBlur={() => setBlockConfirm(null)}
                  >
                    Confirm remove
                  </button>
                ) : (
                  <button
                    type="button"
                    className="inline-mute"
                    disabled={removed}
                    onClick={() => setBlockConfirm(f.handle)}
                  >
                    Remove
                  </button>
                ))}
            </div>
          </article>
        );
      })}
      {s.can_manage_friends !== false && (
        <form
          className="add"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!h.trim()) return;
            const r = await friend('request', h.trim());
            if (!apiFailed(r)) setH('');
          }}
        >
          <input
            aria-label="Friend's handle"
            placeholder="@handle"
            value={h}
            onChange={(e) => setH(e.target.value)}
            autoCapitalize="none"
            spellCheck={false}
          />
          <Button variant="primary" size="sm" type="submit" icon={<UserPlus size={13} aria-hidden />}>
            Add friend
          </Button>
          <Button
            size="sm"
            type="button"
            onClick={async () => {
              const r = await api<{ code?: string }>('/api/invite', {});
              if (apiFailed(r)) {
                setMsg(r.error ?? 'Could not create invite.');
                return;
              }
              setInvite(r.code ?? '');
              setCopiedInv(false);
            }}
          >
            Invite someone new
          </Button>
        </form>
      )}
      {invite && (
        <div className="invite-box">
          <div>
            <code>{invite}</code>
            <span className="ak-meta">Works once, expires in 7 days.</span>
          </div>
          <Button
            size="sm"
            variant="primary"
            icon={copiedInv ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
            onClick={async () => {
              if (await copyClipboard(invite)) {
                setCopiedInv(true);
                setTimeout(() => setCopiedInv(false), 1800);
              }
            }}
          >
            {copiedInv ? 'Copied' : 'Copy code'}
          </Button>
        </div>
      )}
    </>
  );
}
