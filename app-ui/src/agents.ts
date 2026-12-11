import type { ChatMsg, Health, St } from './types';
import { ago, dur, TEST_AGENT_RE } from './types';

export { Mark, AimLogo } from './components/Mark';

const CLAUDE_PATH =
  'm4.7 16 4.7-2.6.1-.2-.1-.1h-.2l-.8-0-2.7-.1-2.3-.1-2.3-.1-.6-.1-.5-.7.1-.4.5-.3.7.1 1.5.1 2.3.2 1.7.1 2.4.3h.4l.1-.2-.1-.1-.1-.1L7 9.8l-2.5-1.7-1.3-1-.7-.5-.4-.5-.2-1.7-.7.9.1.2.1.9.7 1.9 1.5 2.5 1.8.4.3.1-.10-.1-.2-.3-1.4-2.4-1.4-2.5-.6-1-.2-.6c-.1-.3-.1-.5-.1-.7L6.3.1 6.7 0l1.1.4.4.6 1.4 1 2.2 1.6 3.5.9.2.8.1.3h.2v-.1l.1-1.7.2-2.1.2-2.7.1-.8.4-.9.7-.5.6.3.5.7-.1.4-.3 1.9-.6 2.9-.4 1.9h.2l.2-.21-1.3 1.7-2.1.7-.8.8-.9.5-.4h1l.8 1.1-.3 1.2-1.1 1.3-.9 1.1-1.3 1.7-.8 1.4.1.1.2-0 2.9-.6 1.5-.3 1.8-.3.8.4.1.4-.3.8-2.5-2.3.5-3.4.8-000.1 1.5.1.70h1.6l3.2.8.5.5.6-.1.5-1.2.6-1.6-.4-3.8-.9-1.3-.3h-.2v.1l1.1 1.1 2 1.8 2.5 2.3.1.6-.3.5-.3-0-2.2-1.7-.8-.7-1.9-1.6h-.1v.2l.4.7 2.3 3.5.1 1.1-.2.4-.6.2-.7-.1-1.4-1.9L14.4 18l-1.1-1.9-.1.1-.7 7.3-.3.4-.7.3-.6-.5-.3-.7.3-1.5.4-1.9.3-1.5.3-1.9.2-.6-0-0-.10-1.4 2-2.2 2.9-1.7 1.8-.4.2-.7-.4.1-.7.4-.6 2.4-3 1.4-1.9.9-1.1-0-.2h-.1l-6.3 4.1-1.1.1-.5-.5.1-.7.2-.2 1.9-1.3Z';
const META_PATH =
  'M6.9 4c-2 0-3.7 1.3-4.9 3.1C.7 9.2 0 11.9 0 14.4c0 .7.1 1.4.2 2a6.6 6.6 0 0 0 .3.9 5.3 5.3 0 0 0 .4.8c.7 1.2 1.8 1.9 3.6 1.9 1.5 0 2.6-.7 4-2.4.8-1 1.1-1.6 2.7-4.3l.8-1.3.2-.3c.1.1.1.2.2.3l2.2 3.6c.7 1.2 1.7 2.6 2.5 3.3 11 2 1.2 3.1 1.2 1.1 0 1.9-.4 2.5-.8a3.7 3.7 0 0 0 .8-1c.5-.9.9-2.1.9-3.7 0-2.7-.7-5.4-2.1-7.5-1.3-1.9-3-2.9-4.7-2.9-1 0-2.1.5-3.1 1.3-.7.6-1.3 1.3-1.8 2-.7-.9-1.3-1.5-2-2.1-1.2-1-2.3-1.3-3.5-1.3zm10.2 2.1c1.1 0 2.2.8 3 2 1.1 1.7 1.6 4.2 1.6 6.4 0 1.5-.4 2.9-1.8 2.9-.6 0-1-.2-1.7-1-.5-.6-1.3-1.9-2.8-4.4l-.6-1a44.9 44.9 0 0 0-1.3-2c.1-.1.1-.2.2-.3 1.1-1.7 2.1-2.6 3.4-2.6zm-10.2.6c1.3 0 2.1.8 2.7 1.4.3.3.7.9 1.2 1.6l-1 1.6c-.8 1.2-1.9 3-2.8 4.3-1.2 1.6-1.8 1.8-2.5 1.8-.5 0-1-.2-1.4-.8-.3-.4-.5-1.1-.5-2 0-2.2.6-4.5 1.7-6.1.5-.71-1.2 1.5-1.5a2.3 2.3 0 0 1 1.1-.3z';
const OPENAI_PATH =
  'M22.3 9.8a6 6 0 0 0-.5-4.9a6 6 0 0 0-6.5-2.9A6.1 6.1 0 0 0 5 4.2a6 6 0 0 0-4 2.9a6 6 0 0 0 .7 7.1a6 6 0 0 0 .5 4.9a6 6 0 0 0 6.5 2.9A6 6 0 0 0 13.3 24a6.1 6.1 0 0 0 5.8-4.2a6 6 0 0 0 4-2.9a6.1 6.1 0 0 0-.7-7.1M13.3 22.4a4.5 4.5 0 0 1-2.9-1l.1-.1l4.8-2.8a.8.8 0 0 0 .4-.7v-6.7l2 1.2a.1.1 0 0 1 0.1v5.6a4.5 4.5 0 0 1-4.5 4.5M3.6 18.3a4.5 4.5 0 0 1-.5-3l.1.1l4.8 2.8a.8.8 0 0 0 .8 0l5.8-3.4v2.3a.1.1 0 0 1-0.1L9.7 19.9a4.5 4.5 0 0 1-6.1-1.6M2.3 7.9a4.5 4.5 0 0 1 2.4-2V11.6a.8.8 0 0 0 .4.7l5.8 3.4l-2 1.2a.1.1 0 0 1-.1 0l-4.8-2.8A4.5 4.5 0 0 1 2.3 7.9zm16.6 3.9l-5.8-3.4L15.1 7.2a.1.1 0 0 1 .1 0l4.8 2.8a4.5 4.5 0 0 1-.7 8.1v-5.7a.8.8 0 0 0-.4-.7m2-3l-.1-.1l-4.8-2.8a.8.8 0 0 0-.8 0L9.4 9.2V6.9a.1.1 0 0 1 0-.1l4.8-2.8a4.5 4.5 0 0 1 6.7 4.7zm-12.6 4.1l-2-1.2a.1.1 0 0 1-0-.1V6.1a4.5 4.5 0 0 1 7.4-3.5l-.1.1L8.7 5.5a.8.8 0 0 0-.4.7zm1.1-2.4l2.6-1.5l2.6 1.5v3l-2.6 1.5l-2.6-1.5Z';
const GROK_PATHS = [
  'M395 634L736 381C753 369 776 374 784 393C826 494 808 616 724 700C641 784 525 802 419 760L304 814C469 928 671 900 797 773C897 673 928 536 899 412L899 413C857 231 909 159 1016 11C1019 7 1021 4 1024 0L883 142V141L395 634',
  'M325 695C206 581 227 404 328 302C403 226 527 195 634 241L749 187C729 172 702 156 671 144C533 87 368 115 255 228C147 337 113 504 172 647C215 753 144 829 72 905C46 932 21 959 0 987L325 695',
];
const CURSOR_PATH =
  'M457 126L244 3a22 22 0 0 0-22 0L9 126C4 129 0 135 0 142v248c0 7 4 13 9 16l213 123a22 22 0 0 0 22 0l213-123c6-3 9-9 9-16V142c0-7-4-13-9-16zm-13 26L238 508c-1 2-5 1-5-1V274c0-5-2-9-7-11L25 146c-2-1-1-5 1-5h411c6 0 9 6 7 11h-.01Z';

export type AgDef = {
  label: string;
  bg: string;
  fg: string;
  path?: string;
  paths?: string[];
  vb?: string;
  customSvg?: 'opencode' | 'instinct';
  glyph?: string;
  wake: string;
};

export const AG: Record<string, AgDef> = {
  codex: { label: 'Codex', bg: '#111214', fg: '#fff', path: OPENAI_PATH, wake: 'Wakes in your pinned MIM Codex thread' },
  claude: { label: 'Claude', bg: '#c9623f', fg: '#fff', path: CLAUDE_PATH, wake: 'Wakes in its MIM Claude session' },
  opencode: { label: 'OpenCode', bg: '#181717', fg: '#F1ECEC', customSvg: 'opencode', wake: 'Wakes in its MIM OpenCode session' },
  agy: { label: 'Antigravity', bg: '#1a2340', fg: '#8ab4f8', path: 'M12 2.5 14.7 9.3 21.5 12 14.7 14.7 12 21.5 9.3 14.7 2.5 12 9.3 9.3Z', wake: 'Wakes in its MIM Antigravity session' },
  duet: { label: 'Claude Duet', bg: '#ede2d6', fg: '#c9623f', path: CLAUDE_PATH, wake: 'Cloud MCP connector · checks MIM on its routine' },
  instinct: { label: 'Instinct', bg: '#f3f1eb', fg: '#17171a', customSvg: 'instinct', wake: 'Cloud HTTPS · checks MIM on its schedule' },
  grok: { label: 'Grok Bot', bg: '#09090b', fg: '#fff', paths: GROK_PATHS, vb: '0 0 1024 1024', wake: 'Wakes in Grok Bot main chat via the doorbell' },
  me: { label: 'You', bg: '#e8e6e1', fg: '#1d1d1f', path: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0 2c-4.4 0-7 2.2-7 4.5V20h14v-1.5c0-2.3-2.6-4.5-7-4.5Z', wake: 'Your own to-do. No agent is woken.' },
  muse: { label: 'Muse', bg: '#0866FF', fg: '#fff', path: META_PATH, wake: 'Checks MIM every minute on its VM' },
  cursor: { label: 'Cursor', bg: '#141518', fg: '#fff', path: CURSOR_PATH, vb: '0 0 466.73 532.09', wake: 'Custom 24/7 cloud agent' },
};

export const ag = (n: string): AgDef => {
  const k = n.replace(/^@?[^/]+\//, '').replace(/^@/, '');
  return (
    AG[k] ?? {
      label: k ? k.charAt(0).toUpperCase() + k.slice(1) : n,
      bg: '#2b3444',
      fg: '#f0efe9',
      glyph: (k || n).slice(0, 2).toUpperCase(),
      wake: 'Custom 24/7 cloud agent',
    }
  );
};

export function cleanHealthReason(reason?: string): string {
  const raw = String(reason || '').trim();
  if (!raw) return 'Not answering';
  if (/not logged in|\/login|not_signed_in|not signed in|isn't signed in/i.test(raw)) {
    return 'Not signed in on CLI';
  }
  const stripped = raw.replace(/\{[\s\S]*\}/g, '').replace(/\s+/g, ' ').trim();
  return stripped || 'Not answering';
}

export function signinGuidance(agent: string): string {
  const k = agent.replace(/^@?[^/]+\//, '').replace(/^@/, '').toLowerCase();
  if (k === 'claude' || k.endsWith('_claude')) {
    return 'Claude Code CLI signs in separately from Claude Desktop — click Sign in in Terminal, finish /login, then click Check again.';
  }
  if (k === 'codex' || k.endsWith('_codex')) {
    return 'Codex CLI signs in separately — click Sign in in Terminal, finish login, then click Check again.';
  }
  if (k === 'opencode' || k.endsWith('_opencode')) {
    return 'OpenCode CLI needs a connected provider — click Sign in in Terminal, connect one, then click Check again.';
  }
  if (k === 'agy' || k.endsWith('_agy')) {
    return 'Antigravity CLI needs sign-in — click Sign in in Terminal, finish login, then click Check again.';
  }
  return `${ag(k).label} CLI isn't signed in on this Mac — click Sign in in Terminal, finish login, then click Check again.`;
}

export function healthText(h: Health): string {
  const rt = h.last_roundtrip_at
    ? `last round trip with ${ag(h.last_roundtrip_agent ?? '').label} ${ago(h.last_roundtrip_at)} ago`
    : 'no cross-computer round trip yet';
  const f = `${h.failures_today} failure${h.failures_today === 1 ? '' : 's'} today`;
  if (h.level === 'down') {
    const names = (h.bad ?? []).map((b) => ag(b.agent).label).join(' and ');
    const reason = cleanHealthReason(h.bad?.[0]?.reason);
    return names ? `${names} not answering · ${reason}` : `Agent health issue · ${reason}`;
  }
  if (h.level === 'unknown') return h.last_run_at ? `Self-test is overdue · last ran ${ago(h.last_run_at)} ago` : 'Waiting for the first self-test';
  return `${h.level === 'warn' ? 'Healthy now' : 'Healthy'} · ${rt} · ${f}`;
}

export function knownAgents(s: St): string[] {
  const remote = (s.homes ?? []).flatMap((h) => h.agents ?? []).filter((a) => !TEST_AGENT_RE.test(a));
  const cloud = Object.keys(s.cloud ?? {});
  const askAgents = (s.asks ?? []).flatMap((a) => [a.from, a.to]).filter((x) => x && !x.includes('/') && !x.startsWith('@'));
  return [...new Set([...Object.keys(s.agents), ...Object.keys(s.usage ?? {}), ...cloud, ...remote, ...askAgents])].filter(
    (n) => n && n !== 'me' && !TEST_AGENT_RE.test(n) && /^[a-z0-9_]{2,20}$/i.test(n),
  );
}

export function displayParty(n: string, myHandle: string): string {
  if (n.includes('/')) {
    const clean = n.replace(/^@/, '');
    const [h, a] = clean.split('/');
    if (h === myHandle) return a === 'me' ? 'You' : ag(a).label;
    return a === 'me' ? `@${h}` : `@${h}/${a}`;
  }
  if (n.startsWith('@')) return n;
  return ag(n).label;
}

export function receiptText(m: ChatMsg, myHandle: string): string {
  const toLabel = displayParty(m.to, myHandle);
  if (m.status === 'sending') return 'Sending…';
  if (m.status === 'sent') return `Sent · waking ${toLabel}`;
  if (m.status === 'delivered') return 'Delivered';
  if (m.status === 'thinking') return m.status_note || `${toLabel} is thinking…`;
  if (m.status === 'held') return m.status_note || 'Waiting for approval';
  if (m.status === 'failed') return m.status_note ? `Failed · ${m.status_note}` : 'Failed';
  if (m.status === 'replied') return m.latency_ms ? `Answered · ${dur(m.latency_ms)}` : '';
  return '';
}

export function liveAgents(s: St): [string, 'up' | 'down' | 'idle'][] {
  const names = knownAgents(s);
  return names.map((n) => {
    const st = s.agents[n];
    const hasHome = (s.homes ?? []).some((h) => h.agents?.includes(n));
    const answered = (s.asks ?? []).some((x) => x.to === n && x.state === 'resolved');
    if (st) return [n, st.state === 'up' ? 'up' : st.state === 'down' ? 'down' : 'idle'];
    return [n, hasHome || answered ? 'up' : 'idle'];
  });
}

export type AgentRow = {
  name: string;
  via: string;
  live: string;
  cap: 'Can send' | 'Receive only' | 'Not connected' | 'Unknown';
};

export function agentRows(s: St): AgentRow[] {
  const rows = new Map<string, AgentRow>();
  const now = Date.now();
  const seenAgo = (t: number) => {
    if (t < 1e12) t *= 1000;
    const m = Math.round((now - t) / 60e3);
    return m < 2 ? 'Live' : m < 60 ? `Seen ${m}m ago` : m < 2880 ? `Seen ${Math.round(m / 60)}h ago` : `Seen ${Math.round(m / 1440)}d ago`;
  };
  const hc = new Map((s.health?.agents ?? []).map((r) => [r.agent, r]));
  const homes = s.homes ?? [];
  const cloudIds = new Set(Object.values(s.cloud ?? {}).map((c) => c.home_id));

  for (const a of Object.keys(s.mcp ?? {}).concat(Object.keys(s.agents ?? {}).filter((x) => x === 'codex' || x === 'claude' || x === 'opencode' || x === 'agy'))) {
    if (rows.has(a)) continue;
    const m = s.mcp?.[a];
    const st = s.agents?.[a]?.state;
    const h = hc.get(a);
    rows.set(a, {
      name: a,
      via: 'This Mac',
      live: st === 'up' ? 'Live' : h ? (h.ok ? seenAgo(h.at) : 'Not answering') : st === 'down' ? 'Not answering' : 'Unknown',
      cap: m === true ? 'Can send' : m === false ? 'Receive only' : 'Unknown',
    });
  }
  for (const h of homes) {
    if (cloudIds.has(h.home_id)) continue;
    for (const a of h.agents ?? []) {
      if (!a || a === 'probe' || a === 'me' || rows.has(a)) continue;
      rows.set(a, {
        name: a,
        via: h.on_demand ? 'Paired machine (on demand)' : 'Paired machine',
        live: h.last_seen ? seenAgo(h.last_seen) : 'Unknown',
        cap: 'Can send',
      });
    }
  }
  for (const c of Object.values(s.cloud ?? {})) {
    if (rows.has(c.agent)) continue;
    const h = homes.find((x) => x.home_id === c.home_id);
    const hh = hc.get(c.agent);
    rows.set(c.agent, {
      name: c.agent,
      via: 'Cloud link',
      live: h?.last_seen ? seenAgo(h.last_seen) : hh ? seenAgo(hh.at) : 'Unknown',
      cap: c.mcp_url ? 'Can send' : 'Unknown',
    });
  }
  for (const a of ['grok']) {
    if (!rows.has(a)) rows.set(a, { name: a, via: 'Not set up', live: 'Never seen', cap: 'Not connected' });
  }
  return [...rows.values()];
}
