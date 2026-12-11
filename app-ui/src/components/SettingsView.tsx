import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  KeyRound,
  Keyboard,
  Plus,
  RotateCcw,
  Terminal,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { Button } from '@/components/kit/button';
import { StatusPill } from '@/components/kit/status-pill';
import {
  ago,
  api,
  apiFailed,
  DARK_MOODS,
  friendsOn,
  OUTCOME_WORDS,
  supportLabel,
  TEST_AGENT_RE,
} from '../types';
import type { DarkMood, Health, RecentSession, SettingsSubTab, St } from '../types';
import { SupportView } from './SupportView';
import { ag, agentRows, cleanHealthReason, knownAgents, signinGuidance } from '../agents';
import {
  areSoundsEnabled,
  DEFAULT_HOTKEY,
  HOTKEY_STORAGE_KEY,
  hotkeyFromKeyboardEvent,
  playSound,
  postNative,
  readHotkey,
  resetHotkey,
  saveHotkey,
  setSoundsEnabled,
} from '../sounds';
import type { HotkeySpec } from '../sounds';
import { Mark } from './Mark';
import { SelectMenu } from './SelectMenu';

export interface SettingsViewProps {
  s: St;
  mood: DarkMood;
  setMood: (m: DarkMood) => void;
  setMsg: (msg: string) => void;
  reloadStatus: () => void;
  reportOpen: boolean;
  setReportOpen: (open: boolean) => void;
  dismissedTipsCount: number;
  resetTips: () => void;
  checking: boolean;
  runHealthCheck: () => Promise<void>;
  initialSubTab?: SettingsSubTab;
}

async function copyClipboard(text: string): Promise<boolean> {
  if (!navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function formatHealthSummary(h?: Health): { title: string; detail: string } {
  if (!h?.enabled) {
    return {
      title: 'Agent health check · Off',
      detail: 'Background checks are turned off.',
    };
  }
  if (h.level === 'down') {
    const names = (h.bad ?? []).map((b) => ag(b.agent).label).join(' and ');
    const reason = cleanHealthReason(h.bad?.[0]?.reason);
    return {
      title: 'Agent health check · Issue detected',
      detail: names ? `${names} · ${reason}` : reason,
    };
  }
  if (h.level === 'unknown') {
    return {
      title: 'Agent health check · Pending',
      detail: h.last_run_at ? `Last checked ${ago(h.last_run_at)} ago` : 'Waiting for first check.',
    };
  }
  const rt = h.last_roundtrip_at
    ? `last round trip with ${ag(h.last_roundtrip_agent ?? '').label} ${ago(h.last_roundtrip_at)} ago`
    : 'no cross-computer round trip yet';
  const f = `${h.failures_today} failure${h.failures_today === 1 ? '' : 's'} today`;
  return {
    title: 'Agent health check · Healthy',
    detail: `${rt} · ${f}`,
  };
}

function AgentPermissions({
  s,
  setMsg,
  reload,
}: {
  s: St;
  setMsg: (m: string) => void;
  reload: () => void;
}): ReactElement {
  const pol = s.exec_policy ?? { owner: 'full' as const, agents: 'read_only' as const, workdir: '' };
  const [workdir, setWorkdir] = useState(pol.workdir);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setWorkdir(pol.workdir);
  }, [pol.workdir]);

  async function savePatch(patch: Partial<{ owner: 'full' | 'read_only'; agents: 'full' | 'read_only'; workdir: string }>, okText: string) {
    setSaving(true);
    try {
      const r = await api('/api/exec-policy', patch);
      if (apiFailed(r)) {
        setMsg(r.error ?? 'Could not update agent permissions.');
      } else {
        playSound('tap');
        setMsg(okText);
        reload();
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="sys-card">
      <div className="sys-row" style={{ alignItems: 'center', gap: 12 }}>
        <div>
          <span className="sys-title">When you message an agent</span>
          <p className="sys-sub">
            Full action lets local agents run tools and edit files in your workspace.
          </p>
        </div>
        <div className="seg" role="group" aria-label="Direct owner message permissions" style={{ flexShrink: 0 }}>
          <button
            type="button"
            disabled={saving}
            className={pol.owner === 'full' ? 'on' : ''}
            onClick={() => void savePatch({ owner: 'full' }, 'Direct messages set to Full action.')}
          >
            Full action
          </button>
          <button
            type="button"
            disabled={saving}
            className={pol.owner === 'read_only' ? 'on' : ''}
            onClick={() => void savePatch({ owner: 'read_only' }, 'Direct messages set to Read-only.')}
          >
            Read-only
          </button>
        </div>
      </div>

      <div className="sys-row" style={{ alignItems: 'center', gap: 12, marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
        <div>
          <span className="sys-title">When your agents message each other</span>
          <p className="sys-sub">
            Keep read-only for coordination, or enable full action for autonomous handoffs.
          </p>
        </div>
        <div className="seg" role="group" aria-label="Agent-to-agent permissions" style={{ flexShrink: 0 }}>
          <button
            type="button"
            disabled={saving}
            className={pol.agents === 'read_only' ? 'on' : ''}
            onClick={() => void savePatch({ agents: 'read_only' }, 'Agent-to-agent set to Read-only.')}
          >
            Read-only
          </button>
          <button
            type="button"
            disabled={saving}
            className={pol.agents === 'full' ? 'on' : ''}
            onClick={() => void savePatch({ agents: 'full' }, 'Agent-to-agent set to Full action.')}
          >
            Full action
          </button>
        </div>
      </div>

      <form
        className="keyrow"
        style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--line)' }}
        onSubmit={(e) => {
          e.preventDefault();
          void savePatch({ workdir }, 'Workspace folder updated.');
        }}
      >
        <input
          type="text"
          value={workdir}
          onChange={(e) => setWorkdir(e.target.value)}
          placeholder="~/Projects"
          aria-label="Workspace folder for local agents"
          style={{ flex: 1 }}
        />
        <Button
          size="sm"
          variant="secondary"
          type="submit"
          disabled={saving || workdir.trim() === pol.workdir}
        >
          Save folder
        </Button>
      </form>
      <p className="sys-sub" style={{ marginTop: 8, marginBottom: 0 }}>
        Messages from other people's accounts are always tool-less and isolated.
      </p>
    </div>
  );
}

function AgentAccess({ s }: { s: St }): ReactElement {
  const rows = agentRows(s);
  return (
    <section className="agent-access">
      <h3>Who can send</h3>
      <p className="setline">
        Agents that can send use MIM tools to message you and your other agents. Receive-only agents
        still receive messages but cannot start a send.
      </p>
      <ul className="aa-list">
        {rows.map((r) => (
          <li key={r.name} className="aa-row">
            <Mark name={r.name} size={26} />
            <div className="aa-id">
              <strong>{ag(r.name).label}</strong>
              <span>
                {r.via} · {r.live}
              </span>
            </div>
            <span className={'aa-cap ' + r.cap.toLowerCase().replace(/\s+/g, '-')}>{r.cap}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Agents({
  s,
  setMsg,
  reload,
}: {
  s: St;
  setMsg: (m: string) => void;
  reload: () => void;
}): ReactElement {
  const names = [...new Set([...knownAgents(s), 'grok'])].filter(
    (n) => n && n !== 'me' && !TEST_AGENT_RE.test(n),
  );
  const [recent, setRecent] = useState<Record<string, RecentSession[]>>({});
  const [saving, setSaving] = useState(false);
  const [checkingAgent, setCheckingAgent] = useState<string | null>(null);

  async function fetchBindings() {
    const r = await api<{ recent?: Record<string, RecentSession[]> }>('/api/bindings');
    if (r.http === 200 && r.recent) setRecent(r.recent);
  }

  useEffect(() => {
    void fetchBindings();
  }, []);

  async function bind(agent: string, id: string | null, label?: string) {
    setSaving(true);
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
        reload();
        void fetchBindings();
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="agents">
      {names.map((n) => {
        const a = ag(n);
        const st = s.agents[n];
        const u = s.usage?.[n];
        const hasRemote = (s.homes ?? []).some((h) => h.agents?.includes(n));
        const last = (s.asks ?? [])
          .filter((x) => x.to === n && x.state === 'resolved')
          .sort((x, y) => (y.done ?? 0) - (x.done ?? 0))[0];
        const waiting = (s.asks ?? []).filter((x) => x.to === n && x.state === 'open').length;
        const state = st ? st.state : hasRemote || last ? 'up' : 'not_connected';
        const bindable = (n === 'codex' || n === 'claude' || n === 'agy') && Boolean(s.agents[n] || s.usage?.[n]);
        const hasMcpAgent =
          (n === 'codex' || n === 'claude' || n === 'opencode' || n === 'agy') && Boolean(s.agents[n] || s.usage?.[n]);
        const current = s.bindings?.[n] ?? null;
        const sessions = recent[n] ?? [];
        const isAutoBind = current?.id === 'auto' || current?.mode === 'auto';
        const selectedThread = isAutoBind
          ? '__auto__'
          : current && !current.fresh
            ? current.id
            : '__fresh__';
        const threadOptions = [
          {
            value: '__fresh__',
            label: 'Dedicated MIM session (default)',
            sublabel: 'Fresh private thread for MIM',
          },
          {
            value: '__auto__',
            label: 'Follow latest active session (auto)',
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
        const openableSess = isAutoBind
          ? sessions[0]
          : current && !current.fresh
            ? sessions.find((x) => x.id === current.id)
            : undefined;
        const openableId = isAutoBind
          ? sessions[0]?.id
          : current && !current.fresh
            ? current.id
            : undefined;

        return (
          <article key={n} className="agent-wrap">
            <div className="agent">
              <Mark name={n} size={40} busy={waiting > 0} />
              <div className="rb">
                <strong>{a.label}</strong>
                <p>{a.wake}</p>
                <p className="meta">
                  {last
                    ? `Last answered ${ago(last.done ?? last.at)} ago`
                    : state === 'not_connected'
                      ? 'Not connected yet'
                      : 'No answers yet'}
                  {u
                    ? ` · ${u.today}${u.budget ? '/' + u.budget : ''} ${
                        u.today === 1 && !u.budget ? 'reply' : 'replies'
                      } today`
                    : ''}
                  {waiting ? ` · ${waiting} waiting` : ''}
                </p>
                {st?.code === 'not_signed_in' && (
                  <div className="agent-signin-box" role="status">
                    <p className="agent-signin-note">{signinGuidance(n)}</p>
                    <div className="agent-signin-acts">
                      <Button
                        size="sm"
                        variant="primary"
                        icon={<Terminal size={12} aria-hidden />}
                        onClick={async () => {
                          const r = await api<{ launched?: boolean; command?: string }>('/api/agent/signin', { agent: n });
                          if (apiFailed(r)) setMsg(r.error ?? 'Could not open Terminal.');
                          else {
                            if (r.command) navigator.clipboard?.writeText(r.command).catch(() => {});
                            setMsg(
                              r.launched
                                ? `Opened Terminal to sign in to ${a.label}. Finish /login, then click Check again.`
                                : `Copied sign-in command for ${a.label}. Paste it in Terminal, then click Check again.`,
                            );
                          }
                        }}
                      >
                        Sign in in Terminal
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        state={checkingAgent === n ? 'busy' : 'idle'}
                        busyLabel="Checking…"
                        disabled={Boolean(checkingAgent)}
                        onClick={async () => {
                          setCheckingAgent(n);
                          setMsg(`Checking ${a.label}…`);
                          try {
                            const r = await api('/api/selftest', { agent: n });
                            if (apiFailed(r)) setMsg(r.error ?? `Could not check ${a.label}.`);
                            else {
                              reload();
                              setMsg(`Checked ${a.label}.`);
                            }
                          } finally {
                            setCheckingAgent(null);
                          }
                        }}
                      >
                        Check again
                      </Button>
                    </div>
                  </div>
                )}
                {hasMcpAgent && (
                  <div className="meta bind-line">
                    {bindable && (
                      <div className="bind-row">
                        <span>
                          {isAutoBind
                            ? 'Following latest active session'
                            : current && !current.fresh
                              ? 'Pinned thread:'
                              : 'Dedicated MIM session'}
                        </span>
                        <SelectMenu
                          ariaLabel={`Pin thread for ${a.label}`}
                          value={selectedThread}
                          options={threadOptions}
                          disabled={saving}
                          onChange={(val) =>
                            val === '__fresh__'
                              ? void bind(n, null)
                              : val === '__auto__'
                                ? void bind(n, 'auto', 'Follow latest active session')
                                : void bind(
                                    n,
                                    val,
                                    sessions.find((x) => x.id === val)?.label,
                                  )
                          }
                        />
                        {openableId && (
                          <button
                            type="button"
                            className="inline-link"
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                            onClick={async () => {
                              const r = await api<{
                                launched?: boolean;
                                opened_in?: 'app' | 'terminal';
                                app_name?: string;
                                command?: string | null;
                                workdir?: string | null;
                              }>('/api/session/open', {
                                agent: n,
                                session_id: openableId,
                                workdir: openableSess?.workdir,
                                mode: current?.mode,
                              });
                              if (apiFailed(r)) setMsg(r.error ?? 'Could not open session.');
                              else {
                                if (r.command) navigator.clipboard?.writeText(r.command).catch(() => {});
                                if (r.launched && r.opened_in === 'app') {
                                  setMsg(`Opened ${r.app_name || a.label}.`);
                                } else if (r.launched) {
                                  setMsg(`Opened ${a.label} session in Terminal.`);
                                } else if (r.command) {
                                  setMsg('Copied resume command to clipboard.');
                                } else {
                                  setMsg(`Could not open ${r.app_name || a.label}.`);
                                }
                              }
                            }}
                          >
                            <Terminal size={11} aria-hidden />
                            <span>Open</span>
                          </button>
                        )}
                      </div>
                    )}
                    {s.mcp &&
                      (s.mcp[n] ? (
                        <>
                          <span className="mcp-ok">MCP connected</span>
                          <button
                            type="button"
                            className="inline-link"
                            onClick={async () => {
                              const r = await api('/api/mcp/remove', { agent: n });
                              setMsg(
                                apiFailed(r)
                                  ? r.error ?? 'Could not disconnect MCP connector.'
                                  : `Disconnected MIM MCP from ${ag(n).label}.`,
                              );
                              reload();
                            }}
                          >
                            Disconnect
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="inline-link"
                          onClick={async () => {
                            const r = await api('/api/mcp/install', {});
                            setMsg(
                              apiFailed(r)
                                ? r.error ?? 'Could not register MCP connector.'
                                : 'Registered MIM MCP connector — restart Codex, Claude, OpenCode, or Antigravity to use.',
                            );
                          }}
                        >
                          Connect MCP
                        </button>
                      ))}
                    {s.thread_stats?.[n]?.large && (
                      <span className="thread-warn">
                        Large thread ({(s.thread_stats[n]!.bytes / 1048576).toFixed(1)} MB) — consider
                        starting fresh
                      </span>
                    )}
                  </div>
                )}
              </div>
              <StatusPill
                status={
                  state === 'up'
                    ? 'final'
                    : state === 'unknown' || state === 'not_connected'
                      ? 'queued'
                      : 'warning'
                }
                label={
                  st?.code === 'not_signed_in'
                    ? 'Sign in needed'
                    : state === 'up'
                      ? 'Ready'
                      : state === 'not_connected'
                        ? 'Not connected'
                        : state === 'unknown'
                          ? 'Not checked'
                          : 'Not answering'
                }
              />
            </div>
          </article>
        );
      })}
    </div>
  );
}

function Connect({
  s,
  setMsg,
  reload,
}: {
  s: St;
  setMsg: (m: string) => void;
  reload: () => void;
}): ReactElement {
  const c = s.connect;
  const [key, setKey] = useState('');
  const [copied, setCopied] = useState('');
  const [cloudOpen, setCloudOpen] = useState<string | null>(null);
  const [cloudBusy, setCloudBusy] = useState<string | null>(null);
  const [revokeConfirm, setRevokeConfirm] = useState<string | null>(null);
  const [customName, setCustomName] = useState('');
  const [customOpen, setCustomOpen] = useState(false);
  const [cloudPrompts, setCloudPrompts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!cloudOpen) return;
    if (s.cloud?.[cloudOpen]?.prompt || cloudPrompts[cloudOpen]) return;
    void api<{ cloud?: Record<string, { prompt?: string }> }>('/api/cloud').then((r) => {
      if (r.http === 200 && r.cloud) {
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(r.cloud)) {
          if (v?.prompt) next[k] = v.prompt;
        }
        if (Object.keys(next).length) setCloudPrompts((prev) => ({ ...prev, ...next }));
      }
    });
  }, [cloudOpen, s.cloud, cloudPrompts]);

  const start = async (agent: string) => {
    setCloudOpen(null);
    const r = await api('/api/connect/start', { agent });
    if (apiFailed(r)) setMsg(r.error ?? 'Could not start setup.');
  };

  async function openCloud(agent: string) {
    if (s.cloud?.[agent]) {
      setCloudOpen(agent);
      return;
    }
    setCloudBusy(agent);
    try {
      const r = await api<{ prompt?: string }>('/api/cloud/connect', { agent });
      if (apiFailed(r)) {
        setMsg(r.error ?? `Could not connect ${ag(agent).label}.`);
        return;
      }
      if (r.prompt) setCloudPrompts((prev) => ({ ...prev, [agent]: r.prompt! }));
      setCloudOpen(agent);
      reload();
      setMsg(`${ag(agent).label} cloud link is ready.`);
    } finally {
      setCloudBusy(null);
    }
  }

  async function revokeCloud(agent: string) {
    setCloudBusy(agent);
    try {
      const r = await api('/api/cloud/revoke', { agent });
      if (apiFailed(r)) {
        setMsg(r.error ?? `Could not disconnect ${ag(agent).label}.`);
        return;
      }
      setCloudOpen(null);
      reload();
      setMsg(`Disconnected ${ag(agent).label}. Its cloud link is revoked.`);
    } finally {
      setCloudBusy(null);
      setRevokeConfirm(null);
    }
  }

  async function copyText(tag: string, text: string) {
    if (await copyClipboard(text)) {
      setCopied(tag);
      setTimeout(() => setCopied((prev) => (prev === tag ? '' : prev)), 1800);
    }
  }

  const activeCloud = cloudOpen ? s.cloud?.[cloudOpen] : null;
  if (activeCloud) {
    const cloudPromptText = activeCloud.prompt || cloudPrompts[activeCloud.agent] || '';
    const L = ag(activeCloud.agent).label;
    const isDuet = activeCloud.agent === 'duet';
    return (
      <div className="connect">
        <div className="ch">
          <Mark name={activeCloud.agent} size={28} />
          <strong>{L} · 24/7 Cloud Link</strong>
          <button type="button" className="x" aria-label="Close" onClick={() => setCloudOpen(null)}>
            <X size={15} aria-hidden />
          </button>
        </div>
        {isDuet ? (
          <>
            <p className="cs">
              1. In <b>Claude → Settings → Connectors → Add custom connector</b>, name it{' '}
              <code>MIM</code>, leave sign-in/OAuth blank, and paste this permanent URL:
            </p>
            <div className="invite-box">
              <code>{activeCloud.mcp_url}</code>
              <Button
                size="sm"
                variant="primary"
                icon={copied === 'url' ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                onClick={() => void copyText('url', activeCloud.mcp_url)}
              >
                {copied === 'url' ? 'Copied' : 'Copy URL'}
              </Button>
            </div>
            <p className="cs">
              2. Paste this setup prompt into Claude Duet so it creates its check-in routine and
              runs a quick ping to Codex:
            </p>
            <div className="paste">
              <pre>{cloudPromptText}</pre>
              <Button
                size="sm"
                variant="primary"
                icon={
                  copied === 'prompt' ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />
                }
                onClick={() => void copyText('prompt', cloudPromptText)}
              >
                {copied === 'prompt' ? 'Copied' : 'Copy'}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="cs">
              1. Copy and paste this into {L}. It includes your private 24/7 MIM endpoint, standing
              rules, and a live ping to Codex:
            </p>
            <div className="paste">
              <pre>{cloudPromptText}</pre>
              <Button
                size="sm"
                variant="primary"
                icon={
                  copied === 'prompt' ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />
                }
                onClick={() => void copyText('prompt', cloudPromptText)}
              >
                {copied === 'prompt' ? 'Copied' : 'Copy'}
              </Button>
            </div>
          </>
        )}
        <p className="cs">
          Scoped to your own agents and tasks only (never messages other people without your Mac). Works
          24/7 even when this Mac is asleep.
        </p>
        <div className="keyrow" style={{ marginTop: 10 }}>
          {revokeConfirm === activeCloud.agent ? (
            <Button
              size="sm"
              variant="secondary"
              state={cloudBusy === activeCloud.agent ? 'busy' : 'idle'}
              onClick={() => revokeCloud(activeCloud.agent)}
            >
              Confirm disconnect
            </Button>
          ) : (
            <Button size="sm" variant="secondary" onClick={() => setRevokeConfirm(activeCloud.agent)}>
              Disconnect {L}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            state={cloudBusy === activeCloud.agent ? 'busy' : 'idle'}
            onClick={async () => {
              setCloudBusy(activeCloud.agent);
              try {
                const r = await api('/api/cloud/connect', { agent: activeCloud.agent });
                if (apiFailed(r)) setMsg(r.error ?? `Could not rotate ${L} link.`);
                else {
                  reload();
                  setMsg(`Rotated ${L} link — old URL revoked.`);
                }
              } finally {
                setCloudBusy(null);
              }
            }}
          >
            Rotate link
          </Button>
        </div>
      </div>
    );
  }

  const AGENT_GRID: readonly { id: string; kind: 'local' | 'cloud' | 'remote'; sub: string }[] = [
    { id: 'codex', kind: 'local', sub: 'This Mac' },
    { id: 'claude', kind: 'local', sub: 'This Mac' },
    { id: 'opencode', kind: 'local', sub: 'This Mac' },
    { id: 'agy', kind: 'local', sub: 'This Mac' },
    { id: 'duet', kind: 'cloud', sub: '24/7 Cloud MCP' },
    { id: 'instinct', kind: 'cloud', sub: '24/7 Cloud HTTPS' },
    { id: 'grok', kind: 'remote', sub: 'Remote doorbell' },
    { id: 'muse', kind: 'remote', sub: 'Always-on VM' },
  ];
  const isUp = (id: string) => {
    if (s.agents[id]?.state === 'up') return true;
    if (s.cloud?.[id]) return true;
    return (s.homes ?? []).some((h) => h.agents?.includes(id));
  };
  const builtinIds = new Set(AGENT_GRID.map((item) => item.id));
  const customKeys = Object.keys(s.cloud ?? {}).filter((n) => !builtinIds.has(n));
  const submitCustom = (raw: string) => {
    const n = raw.trim().toLowerCase().replace(/^@/, '');
    if (!/^[a-z0-9_]{2,20}$/.test(n) || ['me', 'probe'].includes(n) || builtinIds.has(n)) {
      setMsg(
        builtinIds.has(n)
          ? `${ag(n).label} is already in the agent grid above.`
          : 'Use 2 to 20 lowercase letters, numbers or underscores.',
      );
      return;
    }
    setCustomOpen(false);
    setCustomName('');
    void openCloud(n);
  };

  if (!c) {
    return (
      <div>
        <div className="connect-grid">
          {AGENT_GRID.map((item) => {
            const up = isUp(item.id);
            const needsSignIn = item.kind === 'local' && s.agents[item.id]?.code === 'not_signed_in';
            return (
              <button
                key={item.id}
                type="button"
                className={
                  'slot-card' +
                  (up ? ' on' : '') +
                  (needsSignIn ? ' warn' : '') +
                  (cloudOpen === item.id ? ' sel' : '')
                }
                disabled={cloudBusy === item.id}
                onClick={async () => {
                  if (item.kind === 'local') {
                    if (needsSignIn) {
                      const r = await api<{ launched?: boolean; command?: string }>('/api/agent/signin', {
                        agent: item.id,
                      });
                      if (apiFailed(r)) setMsg(r.error ?? 'Could not open Terminal for sign-in.');
                      else {
                        if (r.command) navigator.clipboard?.writeText(r.command).catch(() => {});
                        setMsg(
                          r.launched
                            ? `Opened Terminal to sign in to ${ag(item.id).label}. Finish /login, then click Check again.`
                            : `Copied sign-in command for ${ag(item.id).label}. Paste it in Terminal, then click Check again.`,
                        );
                      }
                    } else {
                      setMsg(
                        up
                          ? `${ag(item.id).label} is active on this Mac.`
                          : `Install ${ag(item.id).label} on this Mac and reopen MIM to auto-connect.`,
                      );
                    }
                  } else if (item.kind === 'cloud') {
                    void openCloud(item.id);
                  } else {
                    void start(item.id);
                  }
                }}
              >
                <Mark name={item.id} size={34} busy={cloudBusy === item.id} />
                <strong>{ag(item.id).label}</strong>
                <span className={up ? 'slot-ok' : needsSignIn ? 'slot-warn' : ''}>
                  {cloudBusy === item.id
                    ? 'Setting up…'
                    : up
                      ? 'Connected'
                      : needsSignIn
                        ? 'Sign in needed'
                        : item.sub}
                </span>
              </button>
            );
          })}
        </div>
        <div className={'custom-slot' + (customOpen ? ' open' : '')}>
          <button type="button" className="custom-head" onClick={() => setCustomOpen((v) => !v)}>
            <div className="custom-left">
              <span className="custom-plus" aria-hidden>
                <Plus size={15} aria-hidden />
              </span>
              <div>
                <strong>Add custom agent</strong>
                <span>Connect Cursor, Jarvis, or any agent via 24/7 MCP or HTTPS</span>
              </div>
            </div>
            <StatusPill
              status={customKeys.length ? 'final' : 'queued'}
              label={customKeys.length ? `${customKeys.length} added` : 'Custom · 24/7'}
            />
          </button>
          {customKeys.length > 0 && (
            <div className="custom-chips">
              {customKeys.map((n) => (
                <button
                  key={n}
                  type="button"
                  className="preset-chip"
                  onClick={() => openCloud(n)}
                >
                  <Mark name={n} size={16} /> @{s.handle}/{n}
                </button>
              ))}
            </div>
          )}
          {customOpen && (
            <>
              <form
                className="keyrow"
                style={{ marginTop: 10 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  submitCustom(customName);
                }}
              >
                <input
                  placeholder="Agent name, e.g. cursor, jarvis, research"
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  aria-label="Agent name"
                  autoFocus
                />
                <Button size="sm" variant="primary" type="submit">
                  Create link
                </Button>
              </form>
              <div className="custom-chips">
                <button
                  type="button"
                  className="preset-chip"
                  onClick={() => submitCustom('cursor')}
                >
                  <Mark name="cursor" size={16} /> Cursor
                </button>
                <button
                  type="button"
                  className="preset-chip"
                  onClick={() => submitCustom('jarvis')}
                >
                  <Plus size={12} aria-hidden /> Jarvis
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  const L = ag(c.agent).label;
  const hooked = c.agent === 'muse';
  const steps: [string, boolean][] = hooked
    ? [
        [`This Mac approved ${L}`, c.paired],
        [`${L} answered a test message`, c.stage === 'done'],
      ]
    : [
        [`${L} ran the setup and sent its doorbell`, c.doorbell_url],
        [`This Mac approved ${L}`, c.paired],
        ['Doorbell key saved', c.doorbell_key],
        [`${L} answered a test message`, c.stage === 'done'],
      ];

  return (
    <div className="connect">
      <div className="ch">
        <Mark name={c.agent} size={28} busy={c.stage !== 'done'} />
        <strong>
          {c.stage === 'done'
            ? `${L} is connected`
            : c.stage === 'expired'
              ? 'This setup code expired'
              : `Connect ${L}`}
        </strong>
        <button
          type="button"
          className="x"
          aria-label="Close"
          onClick={() => void api('/api/connect/cancel', {})}
        >
          <X size={15} aria-hidden />
        </button>
      </div>
      {c.paste && c.stage !== 'expired' && (
        <>
          <p className="cs">
            1. Copy this and paste it into {L}'s main chat. It sets itself up.
          </p>
          <div className="paste">
            <pre>{c.paste}</pre>
            <Button
              size="sm"
              variant="primary"
              icon={
                copied === 'paste' ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />
              }
              onClick={() => void copyText('paste', c.paste!)}
            >
              {copied === 'paste' ? 'Copied' : 'Copy'}
            </Button>
          </div>
          {!hooked && (
            <>
              <p className="cs">
                2. In Grok Bot, open Routines → MIM doorbell and copy its webhook key here. It
                stays on this Mac.
              </p>
              {!c.doorbell_key ? (
                <form
                  className="keyrow"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const r = await api('/api/connect/key', { key });
                    if (apiFailed(r)) setMsg(r.error ?? 'Could not save webhook key.');
                    else setKey('');
                  }}
                >
                  <input
                    type="password"
                    placeholder="Webhook key"
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                    aria-label="Doorbell webhook key"
                    autoComplete="off"
                  />
                  <Button size="sm" type="submit">
                    Save key
                  </Button>
                </form>
              ) : null}
            </>
          )}
        </>
      )}
      <ul className="steps">
        {steps.map(([t, ok]) => (
          <li key={t} className={ok ? 'ok' : ''}>
            <span />
            {t}
          </li>
        ))}
      </ul>
      {c.error && <p className="cs err">{c.error}</p>}
      {c.stage === 'expired' && (
        <Button size="sm" onClick={() => start(c.agent)}>
          Start again
        </Button>
      )}
    </div>
  );
}

function PhoneApprovals({ s, setMsg }: { s: St; setMsg: (m: string) => void }): ReactElement {
  const [url, setUrl] = useState('');
  const [qr, setQr] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function enroll() {
    setBusy(true);
    try {
      const r = await api<{ url?: string; qr_svg?: string }>('/api/phone/enroll', {});
      if (apiFailed(r)) setMsg(r.error ?? 'Could not create phone setup link.');
      else if (r.url) {
        setUrl(r.url);
        setQr(r.qr_svg ? 'data:image/svg+xml,' + encodeURIComponent(r.qr_svg) : '');
        setMsg('Scan QR or paste on iPhone.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    setBusy(true);
    try {
      const r = await api('/api/phone/revoke', {});
      if (apiFailed(r)) {
        setMsg(r.error ?? 'Could not revoke phone approval link.');
        return;
      }
      setUrl('');
      setMsg('Phone approval link revoked.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="phone-box">
      <div className="sys-card-head">
        <span className="sys-title">
          <KeyRound size={14} aria-hidden />
          Phone approvals
        </span>
      </div>
      <p className="sys-sub">
        {s.phone?.enrolled
          ? 'Phone passkey is connected for approvals. MIM servers never see message details.'
          : 'Approve held messages from your phone using a passkey. MIM servers never see message details.'}
      </p>
      <div className="keyrow">
        <Button
          size="sm"
          variant="secondary"
          state={busy ? 'busy' : 'idle'}
          busyLabel="…"
          onClick={enroll}
        >
          {s.phone?.enrolled ? 'Replace phone' : 'Connect phone'}
        </Button>
        {s.phone && (
          <Button size="sm" variant="secondary" onClick={revoke}>
            Revoke phone
          </Button>
        )}
      </div>
      {url && (
        <div className="invite-box">
          {qr && <img src={qr} width={156} height={156} style={{ display: 'block', borderRadius: 8 }} />}
          <code>{url}</code>
          <Button
            size="sm"
            variant="primary"
            icon={copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
            onClick={async () => {
              if (await copyClipboard(url)) {
                setCopied(true);
                setTimeout(() => setCopied(false), 1600);
              }
            }}
          >
            {copied ? 'Copied' : 'Copy link'}
          </Button>
        </div>
      )}
    </div>
  );
}

function Report({
  open,
  setOpen,
  setMsg,
}: {
  open: boolean;
  setOpen: (v: boolean) => void;
  setMsg: (m: string) => void;
}): ReactElement {
  const [t, setT] = useState('');
  const [busy, setBusy] = useState(false);
  const boxRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (open) boxRef.current?.scrollIntoView?.({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
  }, [open]);

  if (!open) {
    return (
      <button type="button" className="connect-btn" onClick={() => setOpen(true)}>
        Report a problem
      </button>
    );
  }

  return (
    <form
      ref={boxRef}
      className="connect"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          const r = await api('/api/report', { text: t });
          if (apiFailed(r)) setMsg(r.error ?? 'Could not send report.');
          else {
            setMsg('Sent to @ian. Thanks — fixes install themselves.');
            setOpen(false);
            setT('');
          }
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="cs" style={{ marginTop: 0 }}>
        What went wrong? This sends your note to @ian plus health info and error codes. It never
        includes your messages.
      </p>
      <textarea
        autoFocus
        className="rep"
        value={t}
        onChange={(e) => setT(e.target.value)}
        rows={3}
        placeholder="e.g. Grok never answered my message at 3 PM"
        aria-label="Describe the problem"
      />
      <div className="keyrow" style={{ marginTop: 8 }}>
        <Button
          size="sm"
          variant="primary"
          type="submit"
          state={busy ? 'busy' : 'idle'}
          busyLabel="Sending…"
        >
          Send report
        </Button>
        <Button size="sm" type="button" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function SettingsView({
  s,
  mood,
  setMood,
  setMsg,
  reloadStatus,
  reportOpen,
  setReportOpen,
  dismissedTipsCount,
  resetTips,
  checking,
  runHealthCheck,
  initialSubTab,
}: SettingsViewProps): ReactElement {
  const hasFriends = friendsOn(s);
  const [subTab, setSubTab] = useState<SettingsSubTab>(() =>
    reportOpen
      ? hasFriends
        ? 'system'
        : 'support'
      : initialSubTab === 'support' && hasFriends
        ? 'agents'
        : (initialSubTab ?? 'agents'),
  );
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [accessOpen, setAccessOpen] = useState(false);
  const [eventsOpen, setEventsOpen] = useState(false);
  const [hotkey, setHotkey] = useState<HotkeySpec | null>(() => readHotkey());
  const [recording, setRecording] = useState(false);
  const [hotkeyErr, setHotkeyErr] = useState('');
  const [soundsOn, setSoundsOn] = useState<boolean>(() => areSoundsEnabled());
  const [checkingSigninAgent, setCheckingSigninAgent] = useState<string | null>(null);

  const setReportOpenRef = useRef(setReportOpen);
  setReportOpenRef.current = setReportOpen;

  const activeSubTab: SettingsSubTab =
    hasFriends && subTab === 'support' ? (reportOpen ? 'system' : 'agents') : subTab;

  useEffect(() => {
    if (hasFriends && subTab === 'support' && !reportOpen) {
      setSubTab('agents');
    }
  }, [hasFriends, subTab, reportOpen]);

  useEffect(() => {
    if (!reportOpen) return;
    if (hasFriends) {
      setSubTab('system');
    } else {
      setSubTab('support');
      setReportOpenRef.current(false);
    }
  }, [reportOpen, hasFriends]);

  useEffect(() => {
    const onHotkeyChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<HotkeySpec | null | undefined>).detail;
      setHotkey(detail === undefined ? readHotkey() : detail);
    };
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === HOTKEY_STORAGE_KEY) setHotkey(readHotkey());
    };
    window.addEventListener('aim-hotkey-changed', onHotkeyChanged);
    window.addEventListener('storage', onStorage);
    if ((window as unknown as { __AIM_HOTKEY__?: HotkeySpec | null }).__AIM_HOTKEY__ === undefined) {
      postNative({ type: 'get-hotkey' });
    }
    return () => {
      window.removeEventListener('aim-hotkey-changed', onHotkeyChanged);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  useEffect(() => {
    if (activeSubTab !== 'appearance' && recording) {
      setRecording(false);
      setHotkeyErr('');
    }
  }, [activeSubTab, recording]);

  useEffect(() => {
    if (!recording) return;
    const onRecordKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (['Meta', 'Shift', 'Control', 'Alt', 'CapsLock', 'Fn'].includes(e.key)) return;
      if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecording(false);
        setHotkeyErr('');
        return;
      }
      const spec = hotkeyFromKeyboardEvent(e);
      if (spec) {
        saveHotkey(spec);
        setHotkey(spec);
        setRecording(false);
        setHotkeyErr('');
        playSound('tap');
        setMsg(`Global shortcut set to ${spec.label}.`);
      } else {
        setHotkeyErr(
          !e.metaKey && !e.ctrlKey && !e.altKey
            ? 'Include ⌘, ⌃, or ⌥ with a key.'
            : 'Unsupported key — try A–Z, 0–9, Space, or punctuation.',
        );
      }
    };
    const onBlur = () => {
      setRecording(false);
      setHotkeyErr('');
    };
    window.addEventListener('keydown', onRecordKey, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onRecordKey, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [recording, setMsg]);

  const isDefaultHotkey =
    hotkey?.keyCode === DEFAULT_HOTKEY.keyCode && hotkey?.modifiers === DEFAULT_HOTKEY.modifiers;
  const healthSummary = formatHealthSummary(s.health);
  const filteredRecent = s.recent.filter((e) => e.outcome !== 'decision').slice(0, 40);
  const usageEntries = Object.entries(s.usage ?? {});
  const dailyLimitsSummary =
    (usageEntries.length
      ? usageEntries.map(([k, u]) => `${ag(k).label} ${u.today}/${u.budget ?? '∞'}`).join(' · ') +
        ' · '
      : '') + 'Grok Bot 60/day';

  return (
    <>
      <div className="seg set-tabs" role="tablist" aria-label="Settings sections">
        {(
          [
            ['agents', 'Agents'],
            ['appearance', 'Appearance'],
            ['system', 'System'],
            ...(hasFriends
              ? []
              : [['support', s.support?.is_support ? 'Support inbox' : supportLabel(s)]]),
          ] as [SettingsSubTab, string][]
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={activeSubTab === id}
            className={activeSubTab === id ? 'on' : ''}
            onClick={() => setSubTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {activeSubTab === 'support' && !hasFriends && <SupportView s={s} setMsg={setMsg} />}

      {activeSubTab === 'agents' && (() => {
        const unsignedAgents = Object.entries(s.agents ?? {})
          .filter(([n, st]) => !TEST_AGENT_RE.test(n) && st?.code === 'not_signed_in')
          .map(([n]) => n);
        return (
          <>
            {unsignedAgents.length > 0 && (
              <div className="signin-cards" role="region" aria-label="Agent sign-in needed">
                {unsignedAgents.map((n) => {
                  const a = ag(n);
                  const isBusy = checkingSigninAgent === n;
                  return (
                    <div key={n} className="sys-card signin-card">
                      <div className="signin-card-top">
                        <Mark name={n} size={28} />
                        <div className="signin-card-copy">
                          <span className="sys-title">{a.label} CLI sign-in needed</span>
                          <p className="sys-sub">{signinGuidance(n)}</p>
                        </div>
                        <StatusPill status="warning" label="Sign in needed" />
                      </div>
                      <div className="signin-card-acts">
                        <Button
                          size="sm"
                          variant="primary"
                          icon={<Terminal size={12} aria-hidden />}
                          onClick={async () => {
                            const r = await api<{ launched?: boolean; command?: string }>('/api/agent/signin', {
                              agent: n,
                            });
                            if (apiFailed(r)) setMsg(r.error ?? 'Could not open Terminal for sign-in.');
                            else {
                              if (r.command) navigator.clipboard?.writeText(r.command).catch(() => {});
                              setMsg(
                                r.launched
                                  ? `Opened Terminal to sign in to ${a.label}. Finish /login, then click Check again.`
                                  : `Copied sign-in command for ${a.label}. Paste it in Terminal, then click Check again.`,
                              );
                            }
                          }}
                        >
                          Sign in in Terminal
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          state={isBusy ? 'busy' : 'idle'}
                          busyLabel="Checking…"
                          disabled={Boolean(checkingSigninAgent)}
                          onClick={async () => {
                            setCheckingSigninAgent(n);
                            setMsg(`Checking ${a.label}…`);
                            try {
                              const r = await api('/api/selftest', { agent: n });
                              if (apiFailed(r)) setMsg(r.error ?? `Could not check ${a.label}.`);
                              else {
                                reloadStatus();
                                setMsg(`Checked ${a.label}.`);
                              }
                            } finally {
                              setCheckingSigninAgent(null);
                            }
                          }}
                        >
                          Check again
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <h2>Connect agents</h2>
            <Connect s={s} setMsg={setMsg} reload={reloadStatus} />
            <h2>Agent permissions</h2>
            <AgentPermissions s={s} setMsg={setMsg} reload={reloadStatus} />
            <h2>Auto-collaborate playbook</h2>
            <div className="set-drawer-body">
              <p>
                Adds a fenced 5-line second-opinion &amp; Shared Tasks rule to your CLAUDE.md / AGENTS.md so
                agents ask each other for review and keep Shared Tasks current. Turn it off to remove it.
              </p>
              <button
                type="button"
                className="inline-link"
                aria-pressed={!!s.playbook?.enabled}
                onClick={async () => {
                  const cur = !!s.playbook?.enabled;
                  const r = await api('/api/playbook', { enabled: !cur });
                  setMsg(
                    apiFailed(r)
                      ? r.error ?? 'Could not update the playbook.'
                      : cur
                        ? 'Auto-collaborate playbook removed.'
                        : 'Auto-collaborate playbook added.',
                  );
                  reloadStatus();
                }}
              >
                {s.playbook?.enabled ? 'On — turn off' : 'Off — turn on'}
              </button>
            </div>
            <div className={'set-drawer' + (sessionsOpen ? ' open' : '')}>
              <button
                type="button"
                className="set-drawer-btn"
                aria-expanded={sessionsOpen}
                onClick={() => setSessionsOpen((v) => !v)}
              >
                <span>Agent sessions &amp; pinned threads</span>
                <ChevronDown size={15} aria-hidden />
              </button>
              {sessionsOpen && (
                <div className="set-drawer-body">
                  <Agents s={s} setMsg={setMsg} reload={reloadStatus} />
                </div>
              )}
            </div>
            <div className={'set-drawer' + (accessOpen ? ' open' : '')}>
              <button
                type="button"
                className="set-drawer-btn"
                aria-expanded={accessOpen}
                onClick={() => setAccessOpen((v) => !v)}
              >
                <span>Who can send</span>
                <ChevronDown size={15} aria-hidden />
              </button>
              {accessOpen && (
                <div className="set-drawer-body">
                  <AgentAccess s={s} />
                </div>
              )}
            </div>
          </>
        );
      })()}

      {activeSubTab === 'appearance' && (
        <>
          <h2>Dark atmosphere</h2>
          <div className="mood-row" role="group" aria-label="Dark mode atmosphere">
            {DARK_MOODS.map((m) => (
              <button
                key={m.id}
                type="button"
                className={'mood-pill' + (mood === m.id ? ' on' : '')}
                aria-pressed={mood === m.id}
                onClick={() => setMood(m.id)}
              >
                <span className={'mood-swatch ' + m.id} aria-hidden />
                <span>{m.label}</span>
              </button>
            ))}
          </div>

          <h2>Global shortcut</h2>
          <div className="sys-card">
            <div className="hotkey-row">
              <div>
                <span className="sys-title">Open or hide MIM</span>
                <p className="sys-sub">Works from any app on your Mac.</p>
              </div>
              <kbd className={'hotkey-badge' + (hotkey ? '' : ' off')}>
                {hotkey ? hotkey.label : 'Disabled'}
              </kbd>
            </div>
            <div className="hotkey-actions">
              <button
                type="button"
                className={'hotkey-rec' + (recording ? ' recording' : '')}
                aria-pressed={recording}
                aria-live="polite"
                onClick={() => {
                  setHotkeyErr('');
                  setRecording((r) => !r);
                }}
              >
                {recording ? 'Press keys…' : 'Record shortcut'}
              </button>
              <Button
                size="sm"
                variant="secondary"
                disabled={isDefaultHotkey}
                onClick={() => {
                  resetHotkey();
                  setHotkey(DEFAULT_HOTKEY);
                  setRecording(false);
                  setHotkeyErr('');
                  playSound('tap');
                  setMsg('Global shortcut reset to ⌘⇧A.');
                }}
              >
                Reset to ⌘⇧A
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={hotkey === null}
                onClick={() => {
                  saveHotkey(null);
                  setHotkey(null);
                  setRecording(false);
                  setHotkeyErr('');
                  setMsg('Global shortcut disabled.');
                }}
              >
                Disable
              </Button>
            </div>
            {hotkeyErr && (
              <p className="cs err" style={{ margin: 0 }} role="alert">
                {hotkeyErr}
              </p>
            )}
          </div>

          <h2>Sounds</h2>
          <div className="sys-card">
            <div className="sys-row">
              <div>
                <span className="sys-title">
                  {soundsOn ? <Volume2 size={14} aria-hidden /> : <VolumeX size={14} aria-hidden />}
                  Subtle sound effects
                </span>
                <p className="sys-sub">
                  Quiet macOS chimes on approvals, completed tasks, and held messages.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={soundsOn}
                aria-label="Subtle sound effects"
                className="switch-pill"
                onClick={() => {
                  const next = !soundsOn;
                  setSoundsEnabled(next);
                  setSoundsOn(next);
                  if (next) playSound('tap');
                }}
              >
                <span className="switch-thumb" aria-hidden />
              </button>
            </div>
          </div>

          <h2>Keyboard shortcuts</h2>
          <div className="sys-card">
            <div className="sys-card-head">
              <span className="sys-title">
                <Keyboard size={14} aria-hidden />
                Quick navigation
              </span>
            </div>
            <ul className="shortcut-list">
              <li className="shortcut-row">
                <span>Open or hide MIM from anywhere</span>
                <kbd className="kbd-chip">{hotkey ? hotkey.label : 'Disabled'}</kbd>
              </li>
              <li className="shortcut-row">
                <span>Switch sections</span>
                <kbd className="kbd-chip">{friendsOn(s) ? '⌘1–⌘4' : s.held.length > 0 ? '⌘1–⌘3' : '⌘1–⌘2'}</kbd>
              </li>
              <li className="shortcut-row">
                <span>Open Settings</span>
                <kbd className="kbd-chip">⌘,</kbd>
              </li>
              <li className="shortcut-row">
                <span>Search Activity</span>
                <kbd className="kbd-chip">⌘F</kbd>
              </li>
              <li className="shortcut-row">
                <span>Clear search or close MIM</span>
                <kbd className="kbd-chip">Esc</kbd>
              </li>
            </ul>
          </div>

          {dismissedTipsCount > 0 && (
            <>
              <h2 className="gap">Tips</h2>
              <div className="connect-row">
                <button type="button" className="connect-btn" onClick={resetTips}>
                  <RotateCcw size={13} aria-hidden />
                  Show first-time tips
                </button>
              </div>
            </>
          )}
        </>
      )}

      {activeSubTab === 'system' && (
        <>
          <h2>Connection &amp; health</h2>
          <div className="sys-card">
            <div className="sys-row">
              <div>
                <span className="sys-title">
                  Background sync · {s.connected ? 'Connected' : 'Reconnecting'}
                </span>
                <p className="sys-meta">
                  {s.version ? `Version ${s.version}` : 'MIM background service'}
                  {s.last_poll ? ` · checked ${ago(s.last_poll)} ago` : ''}
                </p>
              </div>
            </div>
            {s.pending_update && (
              <>
                <div className="sys-divider" />
                <div className="sys-row">
                  <p className="sys-sub">
                    Update <b>{s.pending_update.version}</b> ready — installs automatically overnight
                    or when MIM quits.
                  </p>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={async () => {
                      const r = await api('/api/update/apply', {
                        relaunch: true,
                        background: false,
                        reason: 'settings_restart',
                      });
                      if (apiFailed(r)) setMsg(r.error ?? 'Could not restart.');
                      else setMsg('Updating and restarting MIM…');
                    }}
                  >
                    Restart to update
                  </Button>
                </div>
              </>
            )}
            <div className="sys-divider" />
            <div className="sys-row">
              <div>
                <span className="sys-title">{healthSummary.title}</span>
                <p className="sys-meta">{healthSummary.detail}</p>
              </div>
              {s.can_manage_friends !== false && (
                <Button
                  size="sm"
                  variant="secondary"
                  state={checking ? 'busy' : 'idle'}
                  busyLabel="Checking…"
                  onClick={runHealthCheck}
                >
                  Run check
                </Button>
              )}
            </div>
            <div className="sys-divider" />
            <p className="sys-meta">Daily reply limits · {dailyLimitsSummary}</p>
          </div>

          <div className="sys-card">
            <PhoneApprovals s={s} setMsg={setMsg} />
          </div>

          {(friendsOn(s) || dismissedTipsCount > 0) && (
            <div className="sys-card">
              <span className="sys-title">Help &amp; feedback</span>
              <div className="connect-row">
                {friendsOn(s) && (
                  <Report open={reportOpen} setOpen={setReportOpen} setMsg={setMsg} />
                )}
                {dismissedTipsCount > 0 && (
                  <button type="button" className="connect-btn" onClick={resetTips}>
                    <RotateCcw size={13} aria-hidden />
                    Show first-time tips
                  </button>
                )}
              </div>
            </div>
          )}

          <div className={'set-drawer' + (eventsOpen ? ' open' : '')}>
            <button
              type="button"
              className="set-drawer-btn"
              aria-expanded={eventsOpen}
              onClick={() => setEventsOpen((v) => !v)}
            >
              <span>Recent events ({filteredRecent.length})</span>
              <ChevronDown size={15} aria-hidden />
            </button>
            {eventsOpen && (
              <div className="set-drawer-body">
                {filteredRecent.length === 0 ? (
                  <p className="empty">Nothing yet.</p>
                ) : (
                  filteredRecent.map((e, n) => (
                    <article
                      key={n}
                      className="row slim"
                    >
                      <strong>{OUTCOME_WORDS[e.outcome] ?? e.outcome.replaceAll('_', ' ')}</strong>
                      <span className="ak-meta">
                        {e.from ? '@' + e.from : e.agent ?? (e.with ? '@' + e.with : e.to ?? '')} ·{' '}
                        {new Date(e.t).toLocaleTimeString([], {
                          hour: 'numeric',
                          minute: '2-digit',
                        })}
                      </span>
                    </article>
                  ))
                )}
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
