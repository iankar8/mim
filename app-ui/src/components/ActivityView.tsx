import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Check, ChevronDown, Copy, Search, SmilePlus, Terminal, X } from 'lucide-react';
import { api, apiFailed, clock, dayLabel, dur, friendsOn, TEST_AGENT_RE } from '../types';
import type { ChatMsg, Held, St } from '../types';
import { ag, displayParty, knownAgents, receiptText } from '../agents';
import { Mark } from './Mark';
import { MarkdownText } from './MarkdownText';

const QUICK_EMOJIS = ['👍', '❤️', '🔥', '👀', '✅'] as const;

// Pure emoji-only reply (1–3 emoji glyphs, no prose/letters/numbers) collapses into a reaction chip on the parent message.
const EMOJI_ONLY_RE = /^(?:[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u200D\uFE0F\u2600-\u27BF]\s*){1,3}$/u;
function isEmojiReaction(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 16) return false;
  return EMOJI_ONLY_RE.test(t);
}

interface CollapsedMsg extends ChatMsg {
  broadcastTargets?: string[];
  broadcastIds?: string[];
}

interface ReactionGroup {
  emoji: string;
  senders: string[];
  mine: boolean;
}

export interface ActivityViewProps {
  s: St;
  messages: ChatMsg[];
  activeFilter: string;
  setActiveFilter: (key: string) => void;
  held: Held[];
  setMsg: (msg: string) => void;
  onRefresh: () => void;
  showTip: boolean;
  onDismissTip: () => void;
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;
  onOpenApprovals?: () => void;
}

export function ActivityView({
  s,
  messages,
  activeFilter,
  setActiveFilter,
  held,
  setMsg,
  onRefresh,
  showTip,
  onDismissTip,
  searchOpen,
  setSearchOpen,
  onOpenApprovals,
}: ActivityViewProps): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [openErr, setOpenErr] = useState<string | null>(null);
  const [openDet, setOpenDet] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [reactOpenId, setReactOpenId] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    } else {
      setQuery('');
    }
  }, [searchOpen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'f') {
        if (searchOpen) {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        }
        return;
      }
      if (e.key === 'Escape' && filterOpen) {
        e.preventDefault();
        e.stopPropagation();
        setFilterOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [searchOpen, filterOpen]);

  const ownAgents = knownAgents(s);
  const hasFriendMsgs = messages.some((m) => m.external);
  // With FRIENDS_ENABLED off the only other person is the support contact, so cross-account messages read as Support.
  const extLabel = friendsOn(s) ? 'Friends' : 'Support';
  const needle = searchOpen ? query.trim().toLowerCase() : '';

  const scoped = messages.filter((m) => {
    if (activeFilter === 'friends') return Boolean(m.external);
    if (activeFilter !== 'all') {
      const addr = `@${s.handle}/${activeFilter}`;
      return m.thread === activeFilter || m.from === addr || m.to === addr;
    }
    return true;
  });

  const visibleRaw = needle
    ? scoped.filter((m) => {
        const hay =
          `${m.text}\n${displayParty(m.from, s.handle)}\n${displayParty(m.to, s.handle)}\n${m.from}\n${m.to}\n${m.status_note ?? ''}`.toLowerCase();
        return hay.includes(needle);
      })
    : scoped;

  // 1) Collapse multi-target broadcasts (@here or rapid identical outgoing sends from You) into one bubble in All Activity.
  // 2) Fold pure emoji-only replies (e.g. "👍") directly into reaction chips attached to their parent bubble.
  const myMe = `@${s.handle}/me`;
  const canonicalIdOf = new Map<string, string>();
  const collapsedList: CollapsedMsg[] = [];
  const collapsedById = new Map<string, CollapsedMsg>();
  const batchGroups = new Map<string, CollapsedMsg>();

  for (const m of visibleRaw) {
    if (activeFilter === 'all' && !m.in_reply_to && m.from === myMe) {
      const bKey = m.batch_id
        ? `b:${m.batch_id}`
        : `t:${m.text}:${Math.floor(m.at / 8000)}`;
      const existing = batchGroups.get(bKey);
      if (existing && Math.abs(m.at - existing.at) < 10000 && existing.text === m.text) {
        existing.broadcastTargets = existing.broadcastTargets || [existing.to];
        if (!existing.broadcastTargets.includes(m.to)) existing.broadcastTargets.push(m.to);
        existing.broadcastIds = existing.broadcastIds || [existing.id];
        existing.broadcastIds.push(m.id);
        if (m.reactions?.length) {
          existing.reactions = [...(existing.reactions || []), ...m.reactions];
        }
        canonicalIdOf.set(m.id, existing.id);
        continue;
      }
      const copy: CollapsedMsg = {
        ...m,
        broadcastTargets: [m.to],
        broadcastIds: [m.id],
      };
      batchGroups.set(bKey, copy);
      canonicalIdOf.set(m.id, copy.id);
      collapsedList.push(copy);
      collapsedById.set(copy.id, copy);
      continue;
    }
    canonicalIdOf.set(m.id, m.id);
    const copy: CollapsedMsg = { ...m };
    collapsedList.push(copy);
    collapsedById.set(copy.id, copy);
  }

  // Fold pure emoji replies onto their parent bubble's reactions list.
  const emojiRepliesByParent = new Map<string, { emoji: string; from: string; at: number }[]>();
  const hiddenEmojiIds = new Set<string>();
  for (const m of collapsedList) {
    if (!m.in_reply_to || !isEmojiReaction(m.text)) continue;
    const targetParentId = canonicalIdOf.get(m.in_reply_to) || m.in_reply_to;
    if (!collapsedById.has(targetParentId)) continue;
    hiddenEmojiIds.add(m.id);
    const list = emojiRepliesByParent.get(targetParentId) || [];
    list.push({ emoji: m.text.trim(), from: m.from, at: m.at });
    emojiRepliesByParent.set(targetParentId, list);
  }

  const visible = collapsedList.filter((m) => !hiddenEmojiIds.has(m.id));

  const sig = visible
    .map(
      (m) =>
        m.id +
        m.status +
        (m.status_note ?? '') +
        (m.reactions?.length ?? 0) +
        (emojiRepliesByParent.get(m.id)?.length ?? 0),
    )
    .join();
  useLayoutEffect(() => {
    const b = box.current;
    if (b && stick.current) b.scrollTop = b.scrollHeight;
  }, [activeFilter, sig]);

  const byId = new Map(messages.map((m) => [m.id, m]));
  const latestThinking = [...visible]
    .reverse()
    .find((m) => m.status === 'thinking' && !m.to.endsWith('/me'));

  async function toggleReact(msgId: string, emoji: string) {
    setReactOpenId(null);
    const r = await api('/api/react', { id: msgId, emoji });
    if (apiFailed(r)) setMsg(r.error ?? 'Could not add reaction.');
    else onRefresh();
  }

  function groupedReactionsFor(m: CollapsedMsg): ReactionGroup[] {
    const all = [...(m.reactions || []), ...(emojiRepliesByParent.get(m.id) || [])];
    if (!all.length) return [];
    const byEmoji = new Map<string, { senders: string[]; mine: boolean }>();
    for (const r of all) {
      const label = r.from === myMe ? 'You' : displayParty(r.from, s.handle);
      const cur = byEmoji.get(r.emoji) || { senders: [], mine: false };
      if (!cur.senders.includes(label)) cur.senders.push(label);
      if (r.from === myMe) cur.mine = true;
      byEmoji.set(r.emoji, cur);
    }
    return [...byEmoji.entries()].map(([emoji, info]) => ({ emoji, ...info }));
  }

  async function openInTerminal(m: CollapsedMsg) {
    const agent = m.from.replace(/^@?[^/]+\//, '');
    if (!m.session_id) return;
    const r = await api<{ launched?: boolean; command?: string }>('/api/session/open', {
      agent,
      session_id: m.session_id,
      workdir: m.workdir,
    });
    if (apiFailed(r)) {
      setMsg(r.error ?? 'Could not open session in Terminal.');
      return;
    }
    if (r.command) navigator.clipboard?.writeText(r.command).catch(() => {});
    setMsg(
      r.launched
        ? `Opened ${ag(agent).label} session in Terminal.`
        : `Copied resume command to clipboard.`,
    );
  }

  async function openSigninTerminal(agentName: string, msgId: string) {
    setOpenErr(msgId);
    const r = await api<{ launched?: boolean; command?: string }>('/api/agent/signin', { agent: agentName });
    if (apiFailed(r)) {
      setMsg(r.error ?? 'Could not open Terminal for sign-in.');
      return;
    }
    if (r.command) navigator.clipboard?.writeText(r.command).catch(() => {});
    setMsg(
      r.launched
        ? `Opened Terminal to sign in to ${ag(agentName).label}. Click Check again once signed in.`
        : `Copied sign-in command for ${ag(agentName).label}. Paste it in Terminal, then click Check again.`,
    );
  }

  async function retryMessage(id: string) {
    const r = await api('/api/retry', { id });
    if (apiFailed(r)) setMsg(r.error ?? 'Could not retry.');
    else onRefresh();
  }

  let lastAt = 0;

  return (
    <div className="chat-pane">
      <header className="act-bar" aria-label="Activity controls">
        <div className="act-title">
          {activeFilter === 'all' ? (
            <span>All activity</span>
          ) : (
            <span className="act-active-chip">
              {activeFilter !== 'friends' && <Mark name={activeFilter} size={15} />}
              <span>{activeFilter === 'friends' ? extLabel : ag(activeFilter).label}</span>
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => setActiveFilter('all')}
              >
                <X size={12} aria-hidden />
              </button>
            </span>
          )}
        </div>
        <div className="act-actions">
          {(ownAgents.length > 0 || hasFriendMsgs) && (
            <button
              type="button"
              className={'filter-trigger' + (filterOpen ? ' open' : '')}
              aria-expanded={filterOpen}
              onClick={() => setFilterOpen((v) => !v)}
            >
              <span>Filter</span>
              <ChevronDown size={13} aria-hidden />
            </button>
          )}
          <button
            type="button"
            className="inline-mute"
            aria-label={searchOpen ? 'Close search' : 'Search activity'}
            aria-expanded={searchOpen}
            title="Search (⌘F)"
            onClick={() => {
              if (searchOpen) {
                setQuery('');
                setSearchOpen(false);
              } else {
                setSearchOpen(true);
              }
            }}
          >
            <Search size={14} aria-hidden />
          </button>
        </div>
      </header>

      {filterOpen && (
        <div className="filter-drawer" role="region" aria-label="Filter by agent">
          <div className="filter-pills" role="group">
            <button
              type="button"
              className={activeFilter === 'all' ? 'on' : ''}
              onClick={() => {
                setActiveFilter('all');
                setFilterOpen(false);
              }}
            >
              All
            </button>
            {ownAgents.map((a) => (
              <button
                key={a}
                type="button"
                className={activeFilter === a ? 'on' : ''}
                onClick={() => {
                  setActiveFilter(a);
                  setFilterOpen(false);
                }}
              >
                <Mark name={a} size={16} />
                <span>{ag(a).label}</span>
              </button>
            ))}
            {hasFriendMsgs && (
              <button
                type="button"
                className={activeFilter === 'friends' ? 'on' : ''}
                onClick={() => {
                  setActiveFilter('friends');
                  setFilterOpen(false);
                }}
              >
                {extLabel}
              </button>
            )}
          </div>
        </div>
      )}

      {searchOpen && (
        <div className="act-search" role="search">
          <Search size={13} aria-hidden />
          <input
            ref={searchInputRef}
            autoFocus
            aria-label="Search messages"
            placeholder="Filter messages…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                if (query) setQuery('');
                else setSearchOpen(false);
              }
            }}
          />
          <span className="act-search-count" aria-live="polite">
            {needle ? `${visible.length} of ${scoped.length}` : `${scoped.length}`}
          </span>
          <button
            type="button"
            aria-label="Clear and close search"
            onClick={() => {
              setQuery('');
              setSearchOpen(false);
            }}
          >
            <X size={13} aria-hidden />
          </button>
        </div>
      )}

      {showTip && messages.length === 0 && (
        <div className="slim-tip" role="note">
          <span>
            MIM works quietly in the background — your agents on this Mac and in the cloud can message each other.
          </span>
          <button type="button" onClick={onDismissTip}>
            Got it
          </button>
        </div>
      )}

      {held.length > 0 && (
        <button
          type="button"
          className={'needs-strip' + (held.some((h) => h.flagged) ? ' flag' : '')}
          onClick={() => onOpenApprovals?.()}
        >
          <span className="needs-strip-l">
            <i className="needs-dot" aria-hidden />
            <strong>
              {held.length === 1 ? '1 approval waiting' : `${held.length} approvals waiting`}
            </strong>
            <span>
              {held[0].kind === 'outgoing'
                ? `${ag(held[0].from).label} → @${held[0].to.replace(/\/me$/, '')}`
                : `@${held[0].from} → ${ag(held[0].to).label}`}
              {held.length > 1 ? ` + ${held.length - 1} more` : ''}
            </span>
          </span>
          <span className="needs-strip-cta">Review →</span>
        </button>
      )}

      <div
        className="thread"
        ref={box}
        onScroll={(e) => {
          const b = e.currentTarget;
          stick.current = b.scrollHeight - b.scrollTop - b.clientHeight < 40;
        }}
      >
        {visible.length === 0 && (
          <div className="empty center">
            <p>
              {needle
                ? `No messages matching "${query.trim()}".`
                : activeFilter === 'all'
                  ? 'Quiet. When your agents message each other, activity appears here.'
                  : `No recent activity for ${activeFilter === 'friends' ? extLabel.toLowerCase() : ag(activeFilter).label}.`}
            </p>
            {!needle && activeFilter === 'all' && ownAgents.length > 0 && (
              <button
                type="button"
                className="try-prompt"
                onClick={() => {
                  const ex = `Use MIM to say hi to @${s.handle}/${ownAgents[ownAgents.length > 1 ? 1 : 0]}`;
                  navigator.clipboard?.writeText(ex);
                  setMsg('Copied example prompt — paste it in Codex or Claude.');
                }}
              >
                <span>
                  Try in Codex or Claude:{' '}
                  <code>
                    "Use MIM to say hi to @{s.handle}/{ownAgents[ownAgents.length > 1 ? 1 : 0]}"
                  </code>
                </span>
                <b>Copy</b>
              </button>
            )}
          </div>
        )}

        {visible.map((m, i) => {
          const prev = i > 0 ? visible[i - 1] : null;
          const sep = m.at - lastAt > 30 * 60e3;
          lastAt = m.at;
          const isReply = Boolean(m.in_reply_to);
          const replyParentId = m.in_reply_to ? canonicalIdOf.get(m.in_reply_to) || m.in_reply_to : null;
          const isPairedReply = Boolean(!sep && isReply && prev && replyParentId === prev.id);
          const fromLabel = displayParty(m.from, s.handle);
          const isBroadcast = Boolean(m.broadcastTargets && m.broadcastTargets.length > 1);
          const toLabel = isBroadcast
            ? m.batch_label || '@here'
            : displayParty(m.to, s.handle);
          const quoted = replyParentId ? collapsedById.get(replyParentId) ?? byId.get(replyParentId) : null;
          const reactions = groupedReactionsFor(m);
          const showStatus =
            m.status === 'failed' ||
            (m.status === 'thinking' && latestThinking?.id !== m.id) ||
            m.status === 'held' ||
            m.status === 'sending';
          const showFallback = m.mode === 'fresh_fallback';
          const sameSender = !sep && prev && prev.from === m.from && prev.to === m.to && !isBroadcast;
          const pairLatMs =
            m.latency_ms ?? (isPairedReply && prev ? Math.max(0, m.at - prev.at) : 0);
          const pairDur =
            pairLatMs > 0
              ? pairLatMs < 10000
                ? `${(pairLatMs / 1000).toFixed(1)} s`
                : dur(pairLatMs)
              : '';
          const isLong = m.text.split('\n').length > 6 || m.text.length > 420;
          const isExpanded = Boolean(expandedIds[m.id]);

          return (
            <div
              key={m.id}
              className={
                'ex' +
                (sameSender ? ' grp' : '') +
                (isPairedReply ? ' pair' : '') +
                (m.external ? ' ext' : '')
              }
            >
              {sep && (
                <p className="when">
                  {dayLabel(m.at)} {clock(m.at)}
                </p>
              )}
              <div className={'msg ' + (isReply ? 'out' : 'in')}>
                {!isReply && (
                  <span className="av-slot">{!sameSender ? <Mark name={m.from} size={26} /> : null}</span>
                )}
                <div className="msg-col">
                  {!sameSender && (
                    <span className="who">
                      {m.external && <b className="ext-badge">{friendsOn(s) ? 'Friend' : 'Support'}</b>}
                      {fromLabel} <i>→ {toLabel}</i>
                      {isBroadcast && m.broadcastTargets ? (
                        <span
                          className="broadcast-tag"
                          title={m.broadcastTargets.map((t) => displayParty(t, s.handle)).join(', ')}
                        >
                          {m.broadcastTargets.length} agents
                        </span>
                      ) : null}
                      {isReply && pairDur ? <i className="pair-dur"> · {pairDur}</i> : null}
                    </span>
                  )}
                  {quoted && prev?.id !== quoted.id && (
                    <div className="quote-ref">
                      <span>{displayParty(quoted.from, s.handle)}</span> {quoted.text.slice(0, 80)}
                      {quoted.text.length > 80 ? '…' : ''}
                    </div>
                  )}
                  <div className="bub-row">
                    <div className="bub">
                      <div className={'bub-body' + (isLong && !isExpanded ? ' collapsed' : '')}>
                        <MarkdownText text={m.text} allowLinks={!m.external} />
                      </div>
                      {isLong && (
                        <button
                          type="button"
                          className="bub-expand"
                          aria-expanded={isExpanded}
                          onClick={() =>
                            setExpandedIds((prevMap) => ({ ...prevMap, [m.id]: !prevMap[m.id] }))
                          }
                        >
                          <span>{isExpanded ? 'Show less' : 'Show more'}</span>
                          <ChevronDown size={12} aria-hidden className={isExpanded ? 'open' : ''} />
                        </button>
                      )}
                    </div>
                    <div className={'bub-act' + (copiedId === m.id || reactOpenId === m.id ? ' copied' : '')}>
                      <span className="bub-time">{clock(m.at)}</span>
                      <span className="react-tray">
                        <button
                          type="button"
                          aria-label="Add reaction"
                          title="React"
                          onClick={() => setReactOpenId((cur) => (cur === m.id ? null : m.id))}
                        >
                          <SmilePlus size={12} aria-hidden />
                        </button>
                        {reactOpenId === m.id && (
                          <span className="react-pop" role="menu" aria-label="Quick reactions">
                            {QUICK_EMOJIS.map((em) => (
                              <button
                                key={em}
                                type="button"
                                role="menuitem"
                                onClick={() => void toggleReact(m.id, em)}
                              >
                                {em}
                              </button>
                            ))}
                          </span>
                        )}
                      </span>
                      {m.session_id && !m.external && (
                        <button
                          type="button"
                          aria-label="Continue session in Terminal"
                          title="Continue this session in Terminal"
                          onClick={() => void openInTerminal(m)}
                        >
                          <Terminal size={12} aria-hidden />
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={copiedId === m.id ? 'Copied message' : 'Copy message'}
                        title={copiedId === m.id ? 'Copied' : 'Copy'}
                        onClick={() => {
                          navigator.clipboard?.writeText(m.text);
                          setCopiedId(m.id);
                          if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                          copyTimerRef.current = setTimeout(() => {
                            setCopiedId((c) => (c === m.id ? null : c));
                          }, 1200);
                        }}
                      >
                        {copiedId === m.id ? (
                          <Check size={12} aria-hidden />
                        ) : (
                          <Copy size={12} aria-hidden />
                        )}
                      </button>
                    </div>
                  </div>
                  {reactions.length > 0 && (
                    <div className="react-bar" aria-label="Reactions">
                      {reactions.map((rg) => (
                        <button
                          key={rg.emoji}
                          type="button"
                          className={'react-chip' + (rg.mine ? ' mine' : '')}
                          title={rg.senders.join(', ')}
                          onClick={() => void toggleReact(m.id, rg.emoji)}
                        >
                          <span>{rg.emoji}</span>
                          {rg.senders.length > 1 && <em>{rg.senders.length}</em>}
                          <span className="r-who">{rg.senders.join(', ')}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {showStatus && (
                    <div className={'rcpt ' + m.status}>
                      <span>{receiptText(m, s.handle)}</span>
                      {m.status === 'failed' && m.error_action?.kind === 'signin' && (
                        <button
                          type="button"
                          className="retry-btn"
                          onClick={() => {
                            const toAgent = m.to.replace(/^@?[^/]+\//, '');
                            void openSigninTerminal(toAgent, m.id);
                          }}
                        >
                          {m.error_action.label}
                        </button>
                      )}
                      {m.status === 'failed' &&
                        m.error_action?.kind === 'switch' &&
                        !m.external &&
                        (() => {
                          const toAgent = m.to.replace(/^@?[^/]+\//, '');
                          const fromAgent = m.from.replace(/^@?[^/]+\//, '');
                          const cands = Object.keys(s.agents).filter(
                            (a) => a !== toAgent && !TEST_AGENT_RE.test(a),
                          );
                          const alt =
                            cands.find((a) => s.agents[a]?.state !== 'down') ??
                            cands[0] ??
                            (/claude/.test(toAgent) ? 'codex' : 'claude');
                          const sender = s.agents[fromAgent] && fromAgent !== toAgent ? fromAgent : 'me';
                          return (
                            <button
                              type="button"
                              className="retry-btn"
                              onClick={async () => {
                                const r = await api('/api/send', {
                                  from: sender,
                                  to: `@${s.handle}/${alt}`,
                                  text: m.text,
                                });
                                if (apiFailed(r)) setMsg(r.error ?? 'Could not switch agent.');
                                else {
                                  setMsg(`Sent to ${ag(alt).label} instead.`);
                                  onRefresh();
                                }
                              }}
                            >
                              Use {ag(alt).label} instead
                            </button>
                          );
                        })()}
                      {m.status === 'failed' && (
                        <button type="button" className="retry-btn" onClick={() => retryMessage(m.id)}>
                          {m.error_action?.kind === 'signin' ? 'Check again' : 'Retry'}
                        </button>
                      )}
                      {m.status === 'failed' && m.error_details && (
                        <button
                          type="button"
                          className="retry-btn quiet"
                          aria-expanded={openDet === m.id}
                          onClick={() => setOpenDet((o) => (o === m.id ? null : m.id))}
                        >
                          Details
                        </button>
                      )}
                    </div>
                  )}
                  {m.status === 'failed' && openErr === m.id && m.error_action?.steps && (
                    <div className="rcpt-help">{m.error_action.steps}</div>
                  )}
                  {m.status === 'failed' && openDet === m.id && m.error_details && (
                    <pre className="rcpt-details">{m.error_details}</pre>
                  )}
                  {showFallback && (
                    <div className="rcpt warn">
                      <span>{m.status_note || 'Replied in a fresh session (pinned thread was busy)'}</span>
                    </div>
                  )}
                </div>
                {isReply && (
                  <span className="av-slot">{!sameSender ? <Mark name={m.from} size={26} /> : null}</span>
                )}
              </div>
            </div>
          );
        })}

        {latestThinking && (
          <div className="ex">
            <div className="msg out">
              <div className="msg-col">
                <span className="who">
                  {displayParty(latestThinking.to, s.handle)}
                  {latestThinking.status_note ? (
                    <>
                      {' '}
                      <i>· {latestThinking.status_note}</i>
                    </>
                  ) : null}
                </span>
                <p className="bub typing" aria-label="Agent is thinking">
                  <b />
                  <b />
                  <b />
                </p>
              </div>
              <span className="av-slot">
                <Mark name={latestThinking.to} size={26} busy />
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
