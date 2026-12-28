// MIM landscape window, wired to the local MIM home (/api/*). Theme follows macOS unless ?theme=light|dark.
import '@/components/kit/arcana-foundation.css';
import './landscape.css';
import { lazy, StrictMode, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { api, apiFailed, DARK_MOODS, friendsOn, navItems, qs, supportLabel, TEST_FRIEND_RE, token } from './types';
import type { ChatMsg, DarkMood, St, Tab, Task, ToastAction, ToastState } from './types';
import { healthText } from './agents';
import { closePanel, playSound, postNative } from './sounds';
import { createRefresher } from './refresh';
import { createTaskRefresher } from './taskRefresh';
import { Sidebar } from './components/Sidebar';
import { ActivityView } from './components/ActivityView';
import { AppSkeleton } from './components/Skeleton';

const ApprovalsView = lazy(() => import('./components/ApprovalsView').then((m) => ({ default: m.ApprovalsView })));
const TasksView = lazy(() => import('./components/TasksView').then((m) => ({ default: m.TasksView })));
const FriendsView = lazy(() => import('./components/FriendsView').then((m) => ({ default: m.FriendsView })));
const SupportView = lazy(() => import('./components/SupportView').then((m) => ({ default: m.SupportView })));
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const PillView = lazy(() => import('./components/PillView').then((m) => ({ default: m.PillView })));
const SpotlightView = lazy(() => import('./components/SpotlightView').then((m) => ({ default: m.SpotlightView })));

const forced = qs.get('theme');

function readMood(): DarkMood {
  const q = qs.get('mood');
  if (q === 'midnight' || q === 'ember' || q === 'aurora') return q;
  try {
    const s = localStorage.getItem('aim_mood_v1');
    if (s === 'midnight' || s === 'ember' || s === 'aurora') return s;
  } catch {}
  return 'midnight';
}
function applyMood(m: DarkMood) {
  document.documentElement.dataset.mood = m;
}
function applyTheme() {
  const dark = forced ? forced === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
applyTheme();
applyMood(readMood());
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
window.addEventListener('storage', (e) => {
  if (e.key === 'aim_mood_v1') applyMood(readMood());
});

function GrainLayer(): ReactElement {
  return (
    <svg className="grain-layer" aria-hidden="true" focusable="false">
      <filter id="aim-grain">
        <feTurbulence type="fractalNoise" baseFrequency="0.82" numOctaves="3" stitchTiles="stitch" />
        <feColorMatrix type="saturate" values="0" />
      </filter>
      <rect width="100%" height="100%" filter="url(#aim-grain)" />
    </svg>
  );
}

const TIPS: Record<Tab, { title: string; body: string }> = {
  room: {
    title: 'How MIM works',
    body: 'MIM runs quietly in the background while your agents talk to each other, on this Mac and in the cloud. Approvals and live updates appear here.',
  },
  approvals: {
    title: 'Approvals',
    body: 'Everything waiting on you lives here: messages that need your yes and anything your agents want to send off this Mac. Nothing moves until you approve.',
  },
  tasks: {
    title: 'Shared to-dos across agents',
    body: 'Add personal to-dos ("For you") or assign tasks to an agent. Agents see open work, claim it while working, and completed items tuck away automatically.',
  },
  friends: {
    title: 'Private friend connections',
    body: 'Nothing is delivered from anyone until you accept them. Set each friend to "Ask me first" or tool-less "Auto-reply", and compare safety numbers to verify keys.',
  },
  support: {
    title: 'Message Ian',
    body: 'One thread straight to Ian for bugs, questions and ideas. Text only. App details are attached only if you tick the box.',
  },
  settings: {
    title: 'Tune your MIM setup',
    body: 'Pin Codex, Claude, OpenCode, or Antigravity, connect cloud or remote agents (Claude Duet, Instinct, Grok Bot, Muse), or pair your phone for approvals.',
  },
};

const VALID_URL_TABS = new Set<Tab>(['room', 'approvals', 'tasks', 'friends', 'settings']);
function readInitialTab(): Tab {
  const raw = qs.get('tab') as Tab | null;
  return raw && VALID_URL_TABS.has(raw) ? raw : 'room';
}

function readDismissedTips(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem('aim_tips_v1') || '{}') || {};
  } catch {
    return {};
  }
}

function Tip({
  tab,
  hidden,
  onDismiss,
  statusForTip,
}: {
  tab: Tab;
  statusForTip?: St | null;
  hidden: boolean;
  onDismiss: (t: Tab) => void;
}): ReactElement | null {
  if (hidden) return null;
  const tip = tab === 'support' && statusForTip?.support?.is_support
    ? { title: 'Support inbox', body: 'Testers and their agents can message you here. Their text arrives as plain text and never reaches your agents.' }
    : TIPS[tab];
  return (
    <div className={'tip' + (tab === 'room' ? ' flush-tip' : '')} role="note">
      <span className="tip-i" aria-hidden>
        ?
      </span>
      <div className="tip-b">
        <strong>{tip.title}</strong>
        <span>{tip.body}</span>
      </div>
      <button type="button" className="tip-x" onClick={() => onDismiss(tab)} aria-label="Dismiss tip">
        Got it
      </button>
    </div>
  );
}

function App(): ReactElement {
  const [tab, setTab] = useState<Tab>(() => readInitialTab());
  const [instantNav, setInstantNav] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [s, setS] = useState<St | null>(null);
  const statusRef = useRef<St | null>(null);
  statusRef.current = s;
  const [err, setErr] = useState('');
  const [mood, setMoodState] = useState<DarkMood>(() => readMood());
  const [reportOpen, setReportOpen] = useState(qs.get('report') === '1');
  const [tasks, setTasks] = useState<Task[]>([]);
  const pendingDeleteIdsRef = useRef<Set<string>>(new Set());
  const [gone, setGone] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastIdRef = useRef(0);
  const toastRef = useRef<ToastState | null>(null);
  const [activeThread, setActiveThread] = useState<string>('all');
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [checking, setChecking] = useState(false);
  const [dismissedTips, setDismissedTips] = useState<Record<string, boolean>>(() =>
    readDismissedTips(),
  );

  const showToast = useCallback((text: string, action?: ToastAction) => {
    const prev = toastRef.current;
    if (prev?.action?.onReplaced) {
      toastRef.current = null;
      prev.action.onReplaced();
    }
    if (!text) {
      toastRef.current = null;
      setToast(null);
      return;
    }
    toastIdRef.current += 1;
    const next: ToastState = { id: toastIdRef.current, text, action };
    toastRef.current = next;
    setToast(next);
  }, []);

  const setMsg = useCallback(
    (text: string) => {
      showToast(text);
    },
    [showToast],
  );

  const selectTab = useCallback((next: Tab, viaKeyboard = false) => {
    setInstantNav(viaKeyboard);
    setTab(next);
    if (next !== 'room') setSearchOpen(false);
    if (next !== 'settings') setReportOpen(false);
  }, []);

  const activeTab: Tab =
    !VALID_URL_TABS.has(tab) && tab !== 'support'
      ? 'room'
      : tab === 'friends' && !friendsOn(s)
        ? 'room'
        : tab;

  const setMood = (m: DarkMood) => {
    setMoodState(m);
    applyMood(m);
    try {
      localStorage.setItem('aim_mood_v1', m);
    } catch {}
    showToast(`Dark atmosphere set to ${DARK_MOODS.find((x) => x.id === m)?.label ?? m}.`);
  };

  // "Something broken? Tell @ian" opens the Message Ian thread when friends are off; the older report form otherwise.
  const openReport = () => {
    selectTab('settings', false);
    setReportOpen(true);
  };

  useEffect(() => {
    const onOpenReport = () => {
      selectTab('settings', false);
      setReportOpen(true);
    };
    window.addEventListener('aim-open-report', onOpenReport);
    return () => window.removeEventListener('aim-open-report', onOpenReport);
  }, [selectTab]);

  const activeTabRef = useRef<Tab>('room');
  const approvalsCountRef = useRef(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        const el = document.activeElement;
        const inInput =
          el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement ||
          el instanceof HTMLSelectElement;
        if (activeTab === 'room' && searchOpen) {
          e.preventDefault();
          setSearchOpen(false);
        } else if (!inInput) {
          closePanel();
        }
        return;
      }
      if (!e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key >= '1' && e.key <= '4') {
        const items = navItems(statusRef.current, approvalsCountRef.current, activeTabRef.current);
        const target = items[Number(e.key) - 1];
        if (target) {
          e.preventDefault();
          selectTab(target.id, true);
        }
      } else if (e.key === ',') {
        e.preventDefault();
        selectTab('settings', true);
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        selectTab('room', true);
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeTab, searchOpen, selectTab]);

  function dismissTip(t: Tab) {
    setDismissedTips((prev) => {
      const next = { ...prev, [t]: true };
      try {
        localStorage.setItem('aim_tips_v1', JSON.stringify(next));
      } catch {}
      return next;
    });
  }

  function resetTips() {
    setDismissedTips({});
    try {
      localStorage.removeItem('aim_tips_v1');
    } catch {}
    showToast('First-time tips are back on across all tabs.');
  }

  const setPendingDeleteId = useCallback((id: string, pending: boolean) => {
    if (pending) pendingDeleteIdsRef.current.add(id);
    else pendingDeleteIdsRef.current.delete(id);
  }, []);

  const [refreshers] = useState(() => ({
    tasks: createTaskRefresher({
      load: (signal, onRateLimit) =>
        api<{ tasks?: Task[] }>('/api/task/list', {}, { signal, onRateLimit }).then((v) =>
          !apiFailed(v) && Array.isArray(v.tasks) ? v.tasks : undefined,
        ),
      apply: (tasks) => {
        const hidden = pendingDeleteIdsRef.current;
        setTasks(hidden.size ? tasks.filter((t) => !hidden.has(t.id)) : tasks);
      },
    }),
    messages: createRefresher<ChatMsg[]>({
      load: (signal) =>
        api<{ messages?: ChatMsg[] }>('/api/threads/all', undefined, { signal }).then((v) =>
          v.http === 200 && Array.isArray(v.messages) ? v.messages : undefined,
        ),
      apply: (messages) => setMessages(messages),
    }),
    status: createRefresher({
      load: (signal) =>
        api<St>('/api/status', undefined, { signal }).then((v) =>
          v.http === 200 && Array.isArray(v.held) ? v : undefined,
        ),
      apply: (v) => {
        setS(v);
        setErr('');
        setGone((g) => {
          const ids = new Set(v.held.map((x) => x.id));
          const kept = Object.fromEntries(Object.entries(g).filter(([id]) => ids.has(id)));
          return Object.keys(kept).length === Object.keys(g).length ? g : kept;
        });
      },
      onFail: () => setErr('MIM is not answering.'),
    }),
  }));

  const loadTasks = refreshers.tasks.run;
  const loadMessages = refreshers.messages.run;
  const loadStatus = refreshers.status.run;

  useEffect(() => {
    const { tasks, messages, status } = refreshers;
    tasks.open();
    messages.open();
    status.open();
    const loadAll = () => {
      void status.poll();
      void tasks.poll();
      void messages.poll();
    };
    loadAll();
    const fallback = setInterval(loadAll, 45000);
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/stream?t=' + encodeURIComponent(token));
      let disconnected = false;
      es.addEventListener('error', () => { disconnected = true; });
      es.addEventListener('open', () => {
        if (!disconnected) return;
        disconnected = false;
        messages.invalidate();
        status.invalidate();
        tasks.invalidate();
      });
      es.addEventListener('chat', () => {
        messages.invalidate();
        status.invalidate();
      });
      es.addEventListener('status', () => status.invalidate());
      es.addEventListener('held', () => status.invalidate());
      es.addEventListener('tasks', () => {
        tasks.invalidate();
        status.invalidate();
      });
      es.addEventListener('suggestions', () => {
        window.dispatchEvent(new CustomEvent('aim-suggestions-refresh'));
      });
    } catch {}
    return () => {
      clearInterval(fallback);
      es?.close();
      tasks.close();
      messages.close();
      status.close();
    };
  }, [refreshers]);

  useEffect(() => {
    if (!toast) return;
    const ms = toast.action ? 4500 : 3600;
    const id = toast.id;
    const t = setTimeout(() => {
      if (toastRef.current?.id === id) toastRef.current = null;
      setToast((cur) => (cur?.id === id ? null : cur));
    }, ms);
    return () => clearTimeout(t);
  }, [toast]);

  if (err && !s) {
    return (
      <div className="stage">
        <div className="win solo">
          <div className="pane">
            <h2>MIM</h2>
            <p className="empty">{err} Start it from the menu bar or run the installer again.</p>
          </div>
        </div>
      </div>
    );
  }

  if (!s) return <AppSkeleton />;

  const held = s.held.filter((x) => !gone[x.id]);
  const openAsks = (s.asks ?? []).filter((a) => a.state === 'open');
  const openTasks = tasks.filter((t) => t.state !== 'done').length;
  const visibleFriends = s.friends.filter((f) => !TEST_FRIEND_RE.test(f.handle));
  const incoming = visibleFriends.filter((f) => f.incoming);
  const regularFriends = visibleFriends.filter((f) => !f.incoming);
  const counts: Record<Exclude<Tab, 'settings'>, number> = {
    approvals: held.length + (friendsOn(s) ? incoming.length : 0),
    room: 0,
    tasks: openTasks,
    friends: friendsOn(s) ? incoming.length : 0,
    support: 0,
  };
  activeTabRef.current = activeTab;
  approvalsCountRef.current = counts.approvals;

  async function decide(id: string, verdict: string) {
    setGone((g) => ({ ...g, [id]: verdict }));
    try {
      const r = await api('/api/decide', { id, verdict });
      if (apiFailed(r)) {
        setGone((g) => {
          const n = { ...g };
          delete n[id];
          return n;
        });
        showToast(r.error ?? 'That did not go through.');
      } else {
        playSound(verdict === 'approve' ? 'approve' : 'held');
      }
    } catch {
      setGone((g) => {
        const n = { ...g };
        delete n[id];
        return n;
      });
      showToast('That did not go through.');
    }
  }

  async function friend(op: string, handle: string, ok?: string) {
    const r = await api('/api/friends/' + op, { handle });
    showToast(r.error ?? (apiFailed(r) ? 'That did not go through.' : ok ?? r.note ?? ''));
    return r;
  }

  async function setPolicy(handle: string, mode: 'ask' | 'auto'): Promise<boolean> {
    const r = await api('/api/policy', { handle, mode });
    const ok = !apiFailed(r);
    showToast(
      ok
        ? `Updated @${handle} to ${mode === 'ask' ? 'Ask me first' : 'Auto-reply (no tools)'}.`
        : r.error ?? 'Could not update reply rule.',
    );
    return ok;
  }

  async function runHealthCheck() {
    setChecking(true);
    try {
      const r = await api('/api/selftest', { agent: 'all' });
      showToast(apiFailed(r) ? r.error ?? 'Health check failed.' : 'Health check complete.');
    } finally {
      setChecking(false);
    }
  }

  const thinkingAgents = new Set([
    ...(s.working ?? []).map((w) => w.agent),
    ...openAsks.map((a) => a.to),
    ...messages.filter((m) => m.status === 'thinking').map((m) => m.to.replace(/^@?[^/]+\//, '')),
  ]);

  return (
    <div className="stage">
      {!qs.get('embedded') && <GrainLayer />}
      <div className="win" role="application" aria-label="MIM">
        <Sidebar
          handle={s.handle}
          connected={s.connected}
          tab={activeTab}
          instantNav={instantNav}
          onSelectTab={selectTab}
          counts={counts}
          heldCount={held.length}
          status={s}
          thinkingAgents={thinkingAgents}
          activeThread={activeThread}
          onSelectFilter={(agent) => {
            setActiveThread(agent);
            selectTab('room', false);
          }}
          searchOpen={searchOpen}
          onToggleSearch={() => setSearchOpen((v) => !v)}
          onOpenReport={openReport}
        />
        <section className="main">
          {s.announcement && (
            <div className="ann-banner" role="region" aria-label="Announcement">
              <div className="ann-copy">
                <strong>{s.announcement.title}</strong>
                <span>{s.announcement.body}</span>
              </div>
              <div className="ann-act">
                {s.announcement.url && (
                  <button
                    type="button"
                    className="ann-btn pri"
                    onClick={() => {
                      const url = s.announcement?.url;
                      if (url) {
                        postNative({ type: 'open-external', url });
                        if (!(window as unknown as { webkit?: unknown }).webkit) window.open(url, '_blank', 'noopener');
                      }
                    }}
                  >
                    Open →
                  </button>
                )}
                <button
                  type="button"
                  className="ann-btn"
                  onClick={() => {
                    const id = s.announcement?.id;
                    setS((prev) => (prev ? { ...prev, announcement: null } : prev));
                    if (id) void api('/api/announcement/dismiss', { id }).catch(() => {});
                  }}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}
          {s.health?.enabled && s.health.level === 'down' && (
            <button
              type="button"
              className="health down"
              role="status"
              onClick={() => selectTab('settings', false)}
            >
              <span className="hd" />
              <span>{healthText(s.health)}</span>
            </button>
          )}
          <div className={'pane' + (activeTab === 'room' ? ' flush' : '')} key={activeTab}>
            <Suspense fallback={null}>
            {activeTab === 'friends' && friendsOn(s) && regularFriends.length === 0 && incoming.length === 0 && (
              <Tip tab={activeTab} statusForTip={s} hidden={!!dismissedTips[activeTab]} onDismiss={dismissTip} />
            )}
            {activeTab === 'room' && (
              <ActivityView
                s={s}
                messages={messages}
                activeFilter={activeThread}
                setActiveFilter={setActiveThread}
                held={held}
                setMsg={setMsg}
                onRefresh={() => {
                  void loadMessages();
                  void loadStatus();
                }}
                showTip={!dismissedTips.room}
                onDismissTip={() => dismissTip('room')}
                searchOpen={searchOpen}
                setSearchOpen={setSearchOpen}
                onOpenApprovals={() => selectTab('approvals', false)}
              />
            )}
            {activeTab === 'approvals' && (
              <>
                <h2>Approvals</h2>
                <ApprovalsView
                  held={held}
                  incoming={friendsOn(s) ? incoming : []}
                  decide={decide}
                  friend={friend}
                />
              </>
            )}
            {activeTab === 'tasks' && (
              <>
                <h2>Tasks</h2>
                <TasksView
                  s={s}
                  tasks={tasks}
                  setTasks={setTasks}
                  reload={loadTasks}
                  beginRun={refreshers.tasks.beginRun}
                  showToast={showToast}
                  onPendingDelete={setPendingDeleteId}
                />
              </>
            )}
            {activeTab === 'friends' && friendsOn(s) && (
              <>
                <h2>Friends</h2>
                <FriendsView
                  s={s}
                  incoming={incoming}
                  friends={regularFriends}
                  friend={friend}
                  setPolicy={setPolicy}
                  setMsg={setMsg}
                />
              </>
            )}
            {activeTab === 'support' && (
              <>
                <h2>{supportLabel(s)}</h2>
                <SupportView s={s} setMsg={setMsg} />
              </>
            )}
            {activeTab === 'settings' && (
              <SettingsView
                s={s}
                mood={mood}
                setMood={setMood}
                setMsg={setMsg}
                reloadStatus={loadStatus}
                reportOpen={reportOpen}
                setReportOpen={setReportOpen}
                dismissedTipsCount={Object.keys(dismissedTips).length}
                resetTips={resetTips}
                checking={checking}
                runHealthCheck={runHealthCheck}
              />
            )}
            </Suspense>
          </div>
          {toast && (
            <p className="toast" role="status">
              <span>{toast.text}</span>
              {toast.action && (
                <button
                  type="button"
                  className="toast-act"
                  onClick={() => {
                    const act = toast.action;
                    toastRef.current = null;
                    setToast(null);
                    act?.onAction();
                  }}
                >
                  {toast.action.label}
                </button>
              )}
            </p>
          )}
        </section>
      </div>
    </div>
  );
}

if (qs.get('embedded')) document.body.classList.add('embedded');
if (qs.get('drop')) document.body.classList.add('drop');
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {qs.get('view') === 'pill' ? (
      <Suspense fallback={null}>
        <PillView />
      </Suspense>
    ) : qs.get('view') === 'spotlight' ? (
      <Suspense fallback={null}>
        <SpotlightView />
      </Suspense>
    ) : (
      <App />
    )}
  </StrictMode>,
);
