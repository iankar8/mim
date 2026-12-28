import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Check, ChevronDown, Copy, Pin, Scale, Search, SmilePlus, Terminal, X } from 'lucide-react';
import { ago, api, apiFailed, clock, dayLabel, dur, friendsOn, TEST_AGENT_RE } from '../types';
import type { ChatMsg, Held, RecentSession, St, Suggestion } from '../types';
import { ag, displayParty, knownAgents, receiptText, signinGuidance } from '../agents';
import { Mark } from './Mark';
import { MarkdownText } from './MarkdownText';
import { SelectMenu } from './SelectMenu';

const QUICK_EMOJIS = ['👍', '❤️', '🔥', '👀', '✅'] as const;

// Pure emoji-only reply (1–3 emoji glyphs, no prose/letters/numbers) collapses into a reaction chip on the parent message.
const EMOJI_ONLY_RE = /^(?:[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u200D\uFE0F\u2600-\u27BF]\s*){1,3}$/u;
function isEmojiReaction(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 16) return false;
  return EMOJI_ONLY_RE.test(t);
}

function AppOpenIcon(): ReactElement {
  return (
    <svg
      width={12}
      height={12}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M7 17 17 7" />
      <path d="M7 7h10v10" />
    </svg>
  );
}

function sessionOpenMeta(agent: string, mode?: string): { title: string; aria: string; isApp: boolean } {
  const k = agent.replace(/^@?[^/]+\//, '').replace(/^@/, '').toLowerCase();
  const base = /(?:^|_)(codex|claude|opencode|agy)$/.exec(k)?.[1] ?? k;
  if (mode === 'queue' && base === 'codex') {
    return { title: 'Open in Codex', aria: 'Open in Codex', isApp: true };
  }
  if (mode === 'desktop' && base === 'agy') {
    return { title: 'Open in Antigravity', aria: 'Open in Antigravity', isApp: true };
  }
  return { title: 'Continue this session in Terminal', aria: 'Continue session in Terminal', isApp: false };
}

interface CollapsedMsg extends ChatMsg {
  broadcastTargets?: string[];
  broadcastIds?: string[];
  councilBatch?: {
    batchId: string;
    question: string;
    prompts: ChatMsg[];
    replies: Record<string, ChatMsg>;
    hasTiebreak: boolean;
  };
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
  setActiveFilter: _setActiveFilter,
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
  const [openErr, setOpenErr] = useState<string | null>(null);
  const [openDet, setOpenDet] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [reactOpenId, setReactOpenId] = useState<string | null>(null);
  const [tiebreakingId, setTiebreakingId] = useState<string | null>(null);
  const [recentSessions, setRecentSessions] = useState<Record<string, RecentSession[]>>({});
  const [bindSaving, setBindSaving] = useState(false);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [dismissedSugIds, setDismissedSugIds] = useState<Record<string, boolean>>({});
  const [syncingSugId, setSyncingSugId] = useState<string | null>(null);
  const [dismissedSignin, setDismissedSignin] = useState<Record<string, boolean>>({});
  const [checkingSignin, setCheckingSignin] = useState<string | null>(null);
  const labelsCurrent = useRef(() => false);

  const loadSuggestions = useCallback(async () => {
    const r = await api<{ suggestions?: Suggestion[] }>('/api/suggestions');
    if (r.http === 200 && Array.isArray(r.suggestions)) {
      // Only these banners appear in Activity. Reuse empty state while the time labels still match.
      const next = r.suggestions.filter((sug) => sug?.kind === 'collision' || sug?.kind === 'sync_pair');
      const reuseEmpty = next.length === 0 && labelsCurrent.current();
      setSuggestions((prev) => (prev.length === 0 && reuseEmpty ? prev : next));
    }
  }, []);

  useEffect(() => {
    void loadSuggestions();
    const onRefreshSugs = () => {
      void loadSuggestions();
    };
    window.addEventListener('aim-suggestions-refresh', onRefreshSugs);
    return () => {
      window.removeEventListener('aim-suggestions-refresh', onRefreshSugs);
    };
  }, [loadSuggestions]);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadSuggestions();
    }, 600);
    return () => clearTimeout(t);
  }, [messages.length, s.last_poll, loadSuggestions]);

  const isBindableFilter =
    (activeFilter === 'codex' || activeFilter === 'claude' || activeFilter === 'agy') &&
    Boolean(s.agents?.[activeFilter] || s.usage?.[activeFilter]);

  useEffect(() => {
    if (!isBindableFilter) return;
    let alive = true;
    void api<{ recent?: Record<string, RecentSession[]> }>('/api/bindings').then((r) => {
      if (alive && r.http === 200 && r.recent) setRecentSessions(r.recent);
    });
    return () => {
      alive = false;
    };
  }, [isBindableFilter, activeFilter]);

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
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [searchOpen]);

  const ownAgents = knownAgents(s);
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

  // 0) Group /council batches (batch_label === '/council') + their in_reply_to replies into side-by-side Council Cards.
  const councilPromptsByBatch = new Map<string, ChatMsg[]>();
  const councilPromptToBatch = new Map<string, string>();
  const tiebreakBatchIds = new Set<string>();
  for (const m of messages) {
    if (m.batch_label === '/council:tiebreak' && m.batch_id) tiebreakBatchIds.add(m.batch_id);
  }
  if (activeFilter === 'all') {
    for (const m of visibleRaw) {
      if (m.batch_label === '/council' && m.batch_id && !m.in_reply_to) {
        const list = councilPromptsByBatch.get(m.batch_id) || [];
        list.push(m);
        councilPromptsByBatch.set(m.batch_id, list);
        councilPromptToBatch.set(m.id, m.batch_id);
      }
    }
  }
  const councilRepliesByPrompt = new Map<string, ChatMsg>();
  const councilConsumedReplyIds = new Set<string>();
  for (const m of visibleRaw) {
    if (m.in_reply_to && councilPromptToBatch.has(m.in_reply_to) && !isEmojiReaction(m.text)) {
      councilRepliesByPrompt.set(m.in_reply_to, m);
      councilConsumedReplyIds.add(m.id);
    }
  }
  const seenCouncilBatches = new Set<string>();

  // 1) Collapse multi-target broadcasts (@here or rapid identical outgoing sends from You) into one bubble in All Activity.
  // 2) Fold pure emoji-only replies (e.g. "👍") directly into reaction chips attached to their parent bubble.
  const myMe = `@${s.handle}/me`;
  const canonicalIdOf = new Map<string, string>();
  const collapsedList: CollapsedMsg[] = [];
  const collapsedById = new Map<string, CollapsedMsg>();
  const batchGroups = new Map<string, CollapsedMsg>();

  for (const m of visibleRaw) {
    if (councilConsumedReplyIds.has(m.id)) continue;
    if (activeFilter === 'all' && m.batch_label === '/council' && m.batch_id && !m.in_reply_to) {
      const prompts = councilPromptsByBatch.get(m.batch_id) || [m];
      if (seenCouncilBatches.has(m.batch_id)) {
        canonicalIdOf.set(m.id, prompts[0].id);
        continue;
      }
      seenCouncilBatches.add(m.batch_id);
      const repliesMap: Record<string, ChatMsg> = {};
      for (const p of prompts) {
        const rep = councilRepliesByPrompt.get(p.id);
        if (rep) repliesMap[p.id] = rep;
      }
      const copy: CollapsedMsg = {
        ...m,
        councilBatch: {
          batchId: m.batch_id,
          question: m.text,
          prompts,
          replies: repliesMap,
          hasTiebreak: tiebreakBatchIds.has(m.batch_id),
        },
      };
      canonicalIdOf.set(m.id, copy.id);
      collapsedList.push(copy);
      collapsedById.set(copy.id, copy);
      continue;
    }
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

  useLayoutEffect(() => {
    // The session picker can also show relative ages. Keep its normal refresh.
    if (isBindableFilter && (s.bindings?.[activeFilter]?.bound_at || recentSessions[activeFilter]?.length)) {
      labelsCurrent.current = () => false;
      return;
    }
    // Two zones can agree today but differ when a message was sent.
    const date = new Date();
    const today = date.toDateString();
    const offset = (m: ChatMsg) => {
      date.setTime(m.at);
      return date.getTimezoneOffset();
    };
    const offsets = visible.map(offset);
    labelsCurrent.current = () =>
      today === new Date().toDateString() && visible.every((m, i) => offset(m) === offsets[i]);
  });

  const sig = visible
    .map(
      (m) =>
        m.id +
        m.status +
        (m.status_note ?? '') +
        (m.reactions?.length ?? 0) +
        (emojiRepliesByParent.get(m.id)?.length ?? 0) +
        (m.councilBatch
          ? Object.values(m.councilBatch.replies)
              .map((r) => r.id + r.status)
              .join('') + (m.councilBatch.hasTiebreak ? 'tb' : '')
          : ''),
    )
    .join();
  useLayoutEffect(() => {
    const b = box.current;
    if (b && stick.current) b.scrollTop = b.scrollHeight;
  }, [activeFilter, sig]);

  const byId = new Map(messages.map((m) => [m.id, m]));
  const latestThinking = [...visible]
    .reverse()
    .find((m) => !m.councilBatch && m.status === 'thinking' && !m.to.endsWith('/me'));

  function pickTiebreakerFor(participants: string[]): string {
    const local = Object.keys(s.agents || {}).filter((a) => !TEST_AGENT_RE.test(a));
    const pref = ['agy', 'claude', 'codex', 'opencode', ...local];
    const remaining = [...new Set(pref)].filter((a) => local.includes(a) && !participants.includes(a));
    const healthy = remaining.find((a) => s.agents[a]?.state !== 'down');
    return healthy ?? remaining[0] ?? local.find((a) => s.agents[a]?.state !== 'down') ?? 'agy';
  }

  async function runTiebreak(batchId: string, agent: string) {
    if (tiebreakingId) return;
    setTiebreakingId(batchId);
    try {
      const r = await api<{ agent?: string }>('/api/council/tiebreak', { batch_id: batchId, agent });
      if (apiFailed(r)) {
        setMsg(r.error ?? 'Could not run tiebreak.');
      } else {
        setMsg(`Tiebreak sent to ${ag(r.agent ?? agent).label}.`);
        onRefresh();
      }
    } finally {
      setTiebreakingId(null);
    }
  }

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

  async function openSessionTerminal(agent: string, sessionId?: string, workdir?: string, mode?: string) {
    const r = await api<{
      launched?: boolean;
      opened_in?: 'app' | 'terminal';
      app_name?: string;
      command?: string | null;
      workdir?: string | null;
    }>('/api/session/open', {
      agent,
      session_id: sessionId,
      workdir,
      mode,
    });
    if (apiFailed(r)) {
      setMsg(r.error ?? 'Could not open session.');
      return;
    }
    if (r.command) navigator.clipboard?.writeText(r.command).catch(() => {});
    if (r.launched && r.opened_in === 'app') {
      setMsg(`Opened ${r.app_name || ag(agent).label}.`);
    } else if (r.launched) {
      setMsg(`Opened ${ag(agent).label} session in Terminal.`);
    } else if (r.command) {
      setMsg('Copied resume command to clipboard.');
    } else {
      setMsg(`Could not open ${r.app_name || ag(agent).label}.`);
    }
  }

  async function openInTerminal(m: CollapsedMsg) {
    const agent = m.from.replace(/^@?[^/]+\//, '');
    const meta = sessionOpenMeta(agent, m.mode);
    if (!m.session_id && !meta.isApp) return;
    await openSessionTerminal(agent, m.session_id, m.workdir, m.mode);
  }

  async function bindAgentThread(agent: string, id: string | null, label?: string) {
    setBindSaving(true);
    try {
      const r = await api('/api/bind', { agent, id, label });
      if (apiFailed(r)) {
        setMsg(r.error ?? 'Could not update thread binding.');
      } else {
        setMsg(
          id === 'auto'
            ? `${ag(agent).label} will follow your latest active session.`
            : id
              ? `Pinned ${ag(agent).label} to ${label || id.slice(0, 8)}.`
              : `Reset ${ag(agent).label} to dedicated MIM session.`,
        );
        onRefresh();
        const br = await api<{ recent?: Record<string, RecentSession[]> }>('/api/bindings');
        if (br.http === 200 && br.recent) setRecentSessions(br.recent);
      }
    } finally {
      setBindSaving(false);
    }
  }

  async function openSigninTerminal(agentName: string, msgId?: string) {
    if (msgId) setOpenErr(msgId);
    const r = await api<{ launched?: boolean; command?: string }>('/api/agent/signin', { agent: agentName });
    if (apiFailed(r)) {
      setMsg(r.error ?? 'Could not open Terminal for sign-in.');
      return;
    }
    if (r.command) navigator.clipboard?.writeText(r.command).catch(() => {});
    setMsg(
      r.launched
        ? `Opened Terminal to sign in to ${ag(agentName).label}. Finish /login, then click Check again.`
        : `Copied sign-in command for ${ag(agentName).label}. Paste it in Terminal, then click Check again.`,
    );
  }

  async function checkAgentAgain(agentName: string) {
    if (checkingSignin) return;
    setCheckingSignin(agentName);
    setMsg(`Checking ${ag(agentName).label}…`);
    try {
      const r = await api('/api/selftest', { agent: agentName });
      if (apiFailed(r)) {
        setMsg(r.error ?? `Could not check ${ag(agentName).label}.`);
      } else {
        onRefresh();
        setMsg(`Checked ${ag(agentName).label}.`);
      }
    } finally {
      setCheckingSignin(null);
    }
  }

  async function execCollision(col: Suggestion) {
    if (syncingSugId) return;
    setSyncingSugId(col.id);
    try {
      const r = await api('/api/suggestions/exec', { id: col.id });
      if (apiFailed(r)) {
        setMsg(r.error ?? 'Could not sync context.');
      } else {
        setDismissedSugIds((prev) => ({ ...prev, [col.id]: true }));
        setSuggestions((prev) => prev.filter((x) => x.id !== col.id));
        setMsg('Synced context between agents.');
        onRefresh();
      }
    } finally {
      setSyncingSugId(null);
    }
  }

  function dismissCollision(col: Suggestion) {
    setDismissedSugIds((prev) => ({ ...prev, [col.id]: true }));
    setSuggestions((prev) => prev.filter((x) => x.id !== col.id));
    void api('/api/suggestions/dismiss', { id: col.id }).catch(() => {});
  }

  const collisionItems = suggestions.filter((sug) => !dismissedSugIds[sug.id]);
  const unsignedAgents = Object.entries(s.agents ?? {})
    .filter(
      ([name, info]) =>
        !TEST_AGENT_RE.test(name) &&
        info?.code === 'not_signed_in' &&
        !dismissedSignin[name] &&
        (activeFilter === 'all' || activeFilter === name),
    )
    .map(([name]) => name);

  async function retryMessage(id: string) {
    const r = await api('/api/retry', { id });
    if (apiFailed(r)) setMsg(r.error ?? 'Could not retry.');
    else onRefresh();
  }

  let lastAt = 0;

  return (
    <div className="chat-pane">
      {isBindableFilter && (() => {
        const current = s.bindings?.[activeFilter] ?? null;
        const sessions = recentSessions[activeFilter] ?? [];
        const isAutoBind = current?.id === 'auto' || current?.mode === 'auto';
        const selectedThread = isAutoBind
          ? '__auto__'
          : current && !current.fresh
            ? current.id
            : '__fresh__';
        const activeSess = isAutoBind
          ? sessions[0]
          : current && !current.fresh
            ? sessions.find((x) => x.id === current.id)
            : undefined;
        const openableId = isAutoBind
          ? sessions[0]?.id
          : current && !current.fresh
            ? current.id
            : undefined;
        const threadOptions = [
          {
            value: '__fresh__',
            label: 'Dedicated MIM session',
            sublabel: 'Fresh private thread for MIM',
          },
          {
            value: '__auto__',
            label: 'Follow latest active session',
            sublabel: 'Always uses your newest chat',
          },
          ...sessions.map((sess) => ({
            value: sess.id,
            label: sess.label,
            sublabel: [sess.folder, sess.updated_at ? `${ago(sess.updated_at)} ago` : '', sess.id.slice(0, 8)]
              .filter(Boolean)
              .join(' · '),
          })),
          ...(current && !isAutoBind && !current.fresh && !sessions.some((x) => x.id === current.id)
            ? [
                {
                  value: current.id,
                  label: current.label || current.id.slice(0, 8),
                  sublabel: ['Pinned', current.bound_at ? `${ago(current.bound_at)} ago` : '', current.id.slice(0, 8)]
                    .filter(Boolean)
                    .join(' · '),
                },
              ]
            : []),
        ];
        return (
          <div className="thread-bind-bar" role="region" aria-label={`Pinned thread for ${ag(activeFilter).label}`}>
            <div className="thread-bind-l">
              <span className="thread-bind-tag">
                <Pin size={12} aria-hidden />
                <span>
                  {isAutoBind ? 'Auto thread' : current && !current.fresh ? 'Pinned thread' : 'Thread'}
                </span>
              </span>
              <SelectMenu
                ariaLabel={`Select pinned thread for ${ag(activeFilter).label}`}
                value={selectedThread}
                options={threadOptions}
                disabled={bindSaving}
                onChange={(val) =>
                  val === '__fresh__'
                    ? void bindAgentThread(activeFilter, null)
                    : val === '__auto__'
                      ? void bindAgentThread(activeFilter, 'auto', 'Follow latest active session')
                      : void bindAgentThread(
                          activeFilter,
                          val,
                          sessions.find((x) => x.id === val)?.label,
                        )
                }
              />
            </div>
            {openableId && (
              <button
                type="button"
                className="thread-open-btn"
                title={`Open ${ag(activeFilter).label} thread in Terminal`}
                onClick={() => void openSessionTerminal(activeFilter, openableId, activeSess?.workdir, current?.mode)}
              >
                <Terminal size={12} aria-hidden />
                <span>Open</span>
              </button>
            )}
          </div>
        );
      })()}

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

      {collisionItems.length > 0 && (
        <div className="col-stack" role="region" aria-label="Live Collision Radar">
          {collisionItems.slice(0, 2).map((col) => {
            const busy = syncingSugId === col.id;
            const fullText = col.subtitle ? `${col.title} · ${col.subtitle}` : col.title;
            return (
              <div key={col.id} className="col-pill">
                <span className="col-dot" aria-hidden />
                <span className="col-copy" title={fullText}>
                  <strong>{col.title}</strong>
                  {col.subtitle && (
                    <>
                      <em> · </em>
                      <span>{col.subtitle}</span>
                    </>
                  )}
                </span>
                <span className="col-acts">
                  <button
                    type="button"
                    className="col-act"
                    disabled={Boolean(syncingSugId)}
                    onClick={() => void execCollision(col)}
                  >
                    {busy ? 'Syncing…' : 'Sync context'}
                  </button>
                  <button
                    type="button"
                    className="col-x"
                    aria-label={`Dismiss ${col.title}`}
                    title="Dismiss for 4 hours"
                    onClick={() => dismissCollision(col)}
                  >
                    <X size={12} aria-hidden />
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      )}

      {unsignedAgents.length > 0 && (
        <div className="signin-stack" role="region" aria-label="Agent sign-in needed">
          {unsignedAgents.map((agentName) => {
            const isChecking = checkingSignin === agentName;
            return (
              <div key={agentName} className="signin-banner">
                <div className="signin-banner-l">
                  <Mark name={agentName} size={20} />
                  <div className="signin-copy">
                    <strong>{ag(agentName).label} CLI isn&apos;t signed in</strong>
                    <span>{signinGuidance(agentName)}</span>
                  </div>
                </div>
                <div className="signin-acts">
                  <button
                    type="button"
                    className="signin-pri"
                    onClick={() => void openSigninTerminal(agentName)}
                  >
                    <Terminal size={12} aria-hidden />
                    <span>Sign in in Terminal</span>
                  </button>
                  <button
                    type="button"
                    className="signin-sec"
                    disabled={Boolean(checkingSignin)}
                    onClick={() => void checkAgentAgain(agentName)}
                  >
                    {isChecking ? 'Checking…' : 'Check again'}
                  </button>
                  <button
                    type="button"
                    className="signin-x"
                    aria-label={`Dismiss ${ag(agentName).label} sign-in notice`}
                    title="Dismiss for now"
                    onClick={() => setDismissedSignin((prev) => ({ ...prev, [agentName]: true }))}
                  >
                    <X size={12} aria-hidden />
                  </button>
                </div>
              </div>
            );
          })}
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

          if (m.councilBatch) {
            const cb = m.councilBatch;
            const participants = cb.prompts.map((p) => p.to.replace(/^@?[^/]+\//, '').toLowerCase());
            const tiebreaker = pickTiebreakerFor(participants);
            const repliedCount = cb.prompts.filter((p) => Boolean(cb.replies[p.id])).length;
            const isTiebreaking = tiebreakingId === cb.batchId;

            return (
              <div key={cb.batchId} className="ex council-ex">
                {sep && (
                  <p className="when">
                    {dayLabel(m.at)} {clock(m.at)}
                  </p>
                )}
                <section className="council-card" aria-label="Council comparison">
                  <header className="council-head">
                    <div className="council-head-l">
                      <span className="council-badge">
                        <Scale size={11} aria-hidden />
                        COUNCIL
                      </span>
                      <div className="council-models">
                        {participants.map((agName, idx) => (
                          <span key={agName + idx} className="council-model-wrap">
                            {idx > 0 && <em className="council-vs">vs</em>}
                            <span className="council-model-pill">
                              <Mark name={agName} size={14} />
                              <span>{ag(agName).label}</span>
                            </span>
                          </span>
                        ))}
                      </div>
                    </div>
                    <span className="council-time">{clock(m.at)}</span>
                  </header>

                  <div className="council-q">
                    <MarkdownText text={cb.question} allowLinks />
                  </div>

                  <div className="council-grid">
                    {cb.prompts.map((p) => {
                      const agName = p.to.replace(/^@?[^/]+\//, '').toLowerCase();
                      const rep = cb.replies[p.id] ?? null;
                      const isFailed = !rep && p.status === 'failed';
                      const isThinking = !rep && !isFailed;
                      const latMs = rep?.latency_ms ?? (rep ? Math.max(0, rep.at - p.at) : 0);
                      const latStr =
                        latMs > 0
                          ? latMs < 10000
                            ? `${(latMs / 1000).toFixed(1)} s`
                            : dur(latMs)
                          : '';

                      return (
                        <article key={p.id} className={'council-pane' + (isFailed ? ' failed' : '')}>
                          <div className="council-pane-head">
                            <span className="council-pane-who">
                              <Mark name={agName} size={18} busy={isThinking} />
                              <strong>{ag(agName).label}</strong>
                            </span>
                            <div className="council-pane-r">
                              <span
                                className={
                                  'council-st ' +
                                  (rep ? 'done' : isFailed ? 'failed' : 'thinking')
                                }
                              >
                                {rep ? (latStr ? `done · ${latStr}` : 'done') : isFailed ? 'failed' : 'thinking…'}
                              </span>
                              {rep && !rep.external && (() => {
                                const openMeta = sessionOpenMeta(rep.from || agName, rep.mode);
                                if (!rep.session_id && !openMeta.isApp) return null;
                                return (
                                  <button
                                    type="button"
                                    className="council-ic-btn"
                                    aria-label={openMeta.aria}
                                    title={openMeta.title}
                                    onClick={() => void openInTerminal(rep)}
                                  >
                                    {openMeta.isApp ? (
                                      <AppOpenIcon />
                                    ) : (
                                      <Terminal size={12} aria-hidden />
                                    )}
                                  </button>
                                );
                              })()}
                              {rep && (
                                <button
                                  type="button"
                                  className="council-ic-btn"
                                  aria-label={copiedId === rep.id ? 'Copied reply' : 'Copy reply'}
                                  title={copiedId === rep.id ? 'Copied' : 'Copy'}
                                  onClick={() => {
                                    navigator.clipboard?.writeText(rep.text);
                                    setCopiedId(rep.id);
                                    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                                    copyTimerRef.current = setTimeout(() => {
                                      setCopiedId((c) => (c === rep.id ? null : c));
                                    }, 1200);
                                  }}
                                >
                                  {copiedId === rep.id ? (
                                    <Check size={12} aria-hidden />
                                  ) : (
                                    <Copy size={12} aria-hidden />
                                  )}
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="council-pane-body">
                            {rep ? (
                              <MarkdownText text={rep.text} allowLinks={!rep.external} />
                            ) : isFailed ? (
                              <div className="council-err">
                                <span>{p.status_note || 'Agent did not reply.'}</span>
                                <button
                                  type="button"
                                  className="retry-btn"
                                  onClick={() => void retryMessage(p.id)}
                                >
                                  Retry
                                </button>
                              </div>
                            ) : (
                              <div className="council-wait" aria-label={`${ag(agName).label} is thinking`}>
                                <span className="council-dots">
                                  <b />
                                  <b />
                                  <b />
                                </span>
                                <span>{p.status_note || 'Thinking…'}</span>
                              </div>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>

                  <footer className="council-foot">
                    <span className="council-foot-meta">
                      {repliedCount === cb.prompts.length
                        ? `${repliedCount} of ${cb.prompts.length} replied`
                        : `${repliedCount} of ${cb.prompts.length} replied · waiting…`}
                      {cb.hasTiebreak ? ' · Tiebreak sent' : ''}
                    </span>
                    <button
                      type="button"
                      className="council-tb-btn"
                      disabled={isTiebreaking || repliedCount === 0}
                      title={
                        repliedCount === 0
                          ? 'Wait for at least one reply before tiebreaking'
                          : `Ask @${tiebreaker} to compare both replies`
                      }
                      onClick={() => void runTiebreak(cb.batchId, tiebreaker)}
                    >
                      <Mark name={tiebreaker} size={14} />
                      <span>
                        {isTiebreaking ? `Sending to @${tiebreaker}…` : `Tiebreak with @${tiebreaker}`}
                      </span>
                    </button>
                  </footer>
                </section>
              </div>
            );
          }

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
                      {!m.external && (() => {
                        const openMeta = sessionOpenMeta(m.from, m.mode);
                        if (!m.session_id && !openMeta.isApp) return null;
                        return (
                          <button
                            type="button"
                            aria-label={openMeta.aria}
                            title={openMeta.title}
                            onClick={() => void openInTerminal(m)}
                          >
                            {openMeta.isApp ? (
                              <AppOpenIcon />
                            ) : (
                              <Terminal size={12} aria-hidden />
                            )}
                          </button>
                        );
                      })()}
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
                  {showStatus && (() => {
                    const toAgent = m.to.replace(/^@?[^/]+\//, '');
                    const isNotSignedIn =
                      m.status === 'failed' &&
                      (m.error_code === 'not_signed_in' ||
                        (m.error_action?.kind === 'signin' && m.error_code !== 'bad_model'));
                    return (
                      <>
                        <div className={'rcpt ' + m.status}>
                          <span>{receiptText(m, s.handle)}</span>
                          {isNotSignedIn && (
                            <button
                              type="button"
                              className="rcpt-pill-btn pri"
                              onClick={() => void openSigninTerminal(toAgent, m.id)}
                            >
                              <Terminal size={11} aria-hidden />
                              <span>Sign in in Terminal</span>
                            </button>
                          )}
                          {m.status === 'failed' &&
                            !isNotSignedIn &&
                            m.error_action?.kind === 'signin' && (
                              <button
                                type="button"
                                className="retry-btn"
                                onClick={() => void openSigninTerminal(toAgent, m.id)}
                              >
                                {m.error_action.label}
                              </button>
                            )}
                          {m.status === 'failed' &&
                            m.error_action?.kind === 'switch' &&
                            !m.external &&
                            (() => {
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
                            <button
                              type="button"
                              className={isNotSignedIn ? 'rcpt-pill-btn' : 'retry-btn'}
                              onClick={() => retryMessage(m.id)}
                            >
                              {isNotSignedIn || m.error_action?.kind === 'signin' ? 'Check again' : 'Retry'}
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
                        {isNotSignedIn && (
                          <div className="rcpt-help">{signinGuidance(toAgent)}</div>
                        )}
                        {m.status === 'failed' &&
                          !isNotSignedIn &&
                          openErr === m.id &&
                          m.error_action?.steps && (
                            <div className="rcpt-help">{m.error_action.steps}</div>
                          )}
                      </>
                    );
                  })()}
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

      <ActivityComposer
        handle={s.handle}
        ownAgents={ownAgents}
        activeFilter={activeFilter}
        setMsg={setMsg}
        onRefresh={onRefresh}
      />
    </div>
  );
}

// Draft edits should only render the form, even with a full activity feed.
function ActivityComposer({
  handle,
  ownAgents,
  activeFilter,
  setMsg,
  onRefresh,
}: Pick<ActivityViewProps, 'activeFilter' | 'setMsg' | 'onRefresh'> & {
  handle: string;
  ownAgents: string[];
}): ReactElement {
  const [draft, setDraft] = useState('');
  const [composeTarget, setComposeTarget] = useState<string>('');
  const [sending, setSending] = useState(false);

  const targets = [...ownAgents, 'here'];
  const effectiveTarget =
    composeTarget && targets.includes(composeTarget)
      ? composeTarget
      : activeFilter !== 'all' && activeFilter !== 'friends' && ownAgents.includes(activeFilter)
        ? activeFilter
        : ownAgents[0] ?? 'here';
  const cycleTarget = () => {
    if (targets.length < 2) return;
    const idx = targets.indexOf(effectiveTarget);
    setComposeTarget(targets[(idx + 1) % targets.length]);
  };
  const submitCompose = async () => {
    const raw = draft.trim();
    if (!raw || sending) return;
    setSending(true);
    try {
      if (/^\/council\b/i.test(raw)) {
        const q = raw.replace(/^\/council\s*/i, '').trim();
        if (!q) {
          setMsg('Add a question after /council.');
          return;
        }
        const r = await api('/api/council', { text: q });
        if (apiFailed(r)) setMsg(r.error ?? 'Could not start /council.');
        else {
          setDraft('');
          onRefresh();
        }
        return;
      }
      if (/^\/later\b/i.test(raw)) {
        const title = raw.replace(/^\/later\s*/i, '').trim();
        if (!title) {
          setMsg('Add a task after /later.');
          return;
        }
        const toAg = effectiveTarget === 'here' ? (ownAgents[0] ?? 'me') : effectiveTarget;
        const r = await api('/api/task/create', { from: 'me', to_agent: toAg, title, defer: 'idle' });
        if (apiFailed(r)) setMsg(r.error ?? 'Could not queue /later task.');
        else {
          setDraft('');
          setMsg(`Queued for @${toAg} when idle.`);
          onRefresh();
        }
        return;
      }
      const mention = /^@([a-z0-9_-]{2,24})\s+([\s\S]+)$/i.exec(raw);
      const target = mention ? mention[1].toLowerCase() : effectiveTarget;
      const text = mention ? mention[2].trim() : raw;
      const to = target === 'here' || target === 'all' ? '@here' : `@${handle}/${target}`;
      const r = await api('/api/send', { from: 'me', to, text });
      if (apiFailed(r)) setMsg(r.error ?? 'Could not send message.');
      else {
        setDraft('');
        onRefresh();
      }
    } finally {
      setSending(false);
    }
  };
  return (
    <form
      className="act-comp"
      onSubmit={(e) => {
        e.preventDefault();
        void submitCompose();
      }}
    >
      <button
        type="button"
        className={'act-comp-chip' + (effectiveTarget === 'here' ? ' here' : '')}
        onClick={cycleTarget}
        title="Click to switch target agent"
      >
        {effectiveTarget !== 'here' && <Mark name={effectiveTarget} size={16} />}
        <span>@{effectiveTarget}</span>
      </button>
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="Message an agent, /council, or /later…"
        aria-label="Message an agent, /council, or /later"
        disabled={sending}
      />
      <button type="submit" className="act-comp-send" disabled={sending || !draft.trim()}>
        {sending ? '…' : 'Send'}
      </button>
    </form>
  );
}
