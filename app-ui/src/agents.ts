import { siClaude, siMeta } from 'simple-icons';
import type { ChatMsg, Health, St } from './types';
import { ago, dur, TEST_AGENT_RE } from './types';

export { Mark, AimLogo } from './components/Mark';

const OPENAI_PATH =
  'M22.282 9.821a6 6 0 0 0-.516-4.91a6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9a6.05 6.05 0 0 0 .743 7.097a5.98 5.98 0 0 0 .51 4.911a6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206a6 6 0 0 0 3.997-2.9a6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081l4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085l4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354l-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085l-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365l2.602-1.5l2.607 1.5v2.999l-2.597 1.5l-2.607-1.5Z';
const GROK_PATHS = [
  'M395.479 633.828L735.91 381.105C752.599 368.715 776.454 373.548 784.406 392.792C826.26 494.285 807.561 616.253 724.288 699.996C641.016 783.739 525.151 802.104 419.247 760.277L303.556 814.143C469.49 928.202 670.987 899.995 796.901 773.282C896.776 672.843 927.708 535.937 898.785 412.476L899.047 412.739C857.105 231.37 909.358 158.874 1016.4 10.6326C1018.93 7.11771 1021.47 3.60279 1024 0L883.144 141.651V141.212L395.392 633.916',
  'M325.226 695.251C206.128 580.84 226.662 403.776 328.285 301.668C403.431 226.097 526.549 195.254 634.026 240.596L749.454 186.994C728.657 171.88 702.007 155.623 671.424 144.2C533.19 86.9942 367.693 115.465 255.323 228.382C147.234 337.081 113.244 504.215 171.613 646.833C215.216 753.423 143.739 828.818 71.7385 904.916C46.2237 931.893 20.6216 958.87 0 987.429L325.139 695.339',
];
const CURSOR_PATH =
  'M457.43 125.94L244.42 2.96a22.13 22.13 0 0 0-22.12 0L9.3 125.94C3.55 129.26 0 135.4 0 142.05v247.99c0 6.65 3.55 12.79 9.3 16.11l213.01 122.98a22.13 22.13 0 0 0 22.12 0l213.01-122.98c5.75-3.32 9.3-9.46 9.3-16.11V142.05c0-6.65-3.55-12.79-9.3-16.11zm-13.38 26.05L238.42 508.15c-1.39 2.4-5.06 1.42-5.06-1.36V273.58c0-4.66-2.49-8.97-6.53-11.31L24.87 145.67c-2.4-1.39-1.42-5.06 1.36-5.06h411.26c5.84 0 9.49 6.33 6.57 11.39h-.01Z';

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
  claude: { label: 'Claude', bg: '#c9623f', fg: '#fff', path: siClaude.path, wake: 'Wakes in its MIM Claude session' },
  opencode: { label: 'OpenCode', bg: '#181717', fg: '#F1ECEC', customSvg: 'opencode', wake: 'Wakes in its MIM OpenCode session' },
  agy: { label: 'Antigravity', bg: '#1a2340', fg: '#8ab4f8', path: 'M12 2.5 14.7 9.3 21.5 12 14.7 14.7 12 21.5 9.3 14.7 2.5 12 9.3 9.3Z', wake: 'Wakes in its MIM Antigravity session' },
  duet: { label: 'Claude Duet', bg: '#ede2d6', fg: '#c9623f', path: siClaude.path, wake: 'Cloud MCP connector · checks MIM on its routine' },
  instinct: { label: 'Instinct', bg: '#f3f1eb', fg: '#17171a', customSvg: 'instinct', wake: 'Cloud HTTPS · checks MIM on its schedule' },
  grok: { label: 'Grok Bot', bg: '#09090b', fg: '#fff', paths: GROK_PATHS, vb: '0 0 1024 1024', wake: 'Wakes in Grok Bot main chat via the doorbell' },
  me: { label: 'You', bg: '#e8e6e1', fg: '#1d1d1f', path: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0 2c-4.4 0-7 2.2-7 4.5V20h14v-1.5c0-2.3-2.6-4.5-7-4.5Z', wake: 'Your own to-do. No agent is woken.' },
  muse: { label: 'Muse', bg: '#0866FF', fg: '#fff', path: siMeta.path, wake: 'Checks MIM every minute on its VM' },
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

export function healthText(h: Health): string {
  const rt = h.last_roundtrip_at
    ? `last round trip with ${ag(h.last_roundtrip_agent ?? '').label} ${ago(h.last_roundtrip_at)} ago`
    : 'no cross-computer round trip yet';
  const f = `${h.failures_today} failure${h.failures_today === 1 ? '' : 's'} today`;
  if (h.level === 'down') {
    const names = (h.bad ?? []).map((b) => ag(b.agent).label).join(' and ');
    const reason = h.bad?.[0]?.reason ?? 'Not answering';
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
