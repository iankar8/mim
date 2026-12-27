export type DarkMood = 'midnight' | 'ember' | 'aurora';

export const DARK_MOODS: readonly { id: DarkMood; label: string }[] = [
  { id: 'midnight', label: 'Midnight Slate' },
  { id: 'ember', label: 'Warm Ember' },
  { id: 'aurora', label: 'Aurora Graphite' },
];

export type Tab = 'room' | 'approvals' | 'tasks' | 'friends' | 'support' | 'settings';
export type SettingsSubTab = 'agents' | 'appearance' | 'system' | 'support';

export const NAV_ITEMS: readonly { id: Exclude<Tab, 'settings'>; label: string; shortcut: string }[] = [
  { id: 'room', label: 'Activity', shortcut: '⌘1' },
  { id: 'approvals', label: 'Approvals', shortcut: '⌘2' },
  { id: 'tasks', label: 'Tasks', shortcut: '⌘3' },
  { id: 'friends', label: 'Friends', shortcut: '⌘4' },
];

// FRIENDS_ENABLED gate: the daemon reports features.friends (default off). With it off there is no fourth slot;
// the built-in support contact ("Message Ian") lives in Settings.
export function friendsOn(s?: { features?: { friends?: boolean } } | null): boolean {
  return s?.features?.friends === true;
}
export function supportLabel(s?: { support?: { handle?: string; is_support?: boolean } } | null): string {
  if (s?.support?.is_support) return 'Support inbox';
  const h = s?.support?.handle || 'ian';
  return 'Message ' + h.charAt(0).toUpperCase() + h.slice(1);
}
export function approvalsOn(s?: St | null, approvalsCount?: number, activeTab?: Tab): boolean {
  if (friendsOn(s)) return true;
  if (activeTab === 'approvals') return true;
  if (typeof approvalsCount === 'number') return approvalsCount > 0;
  return (s?.held?.length ?? 0) > 0;
}
export function navItems(
  s?: St | null,
  approvalsCount?: number,
  activeTab?: Tab,
): readonly { id: Exclude<Tab, 'settings'>; label: string; shortcut: string }[] {
  const showApprovals = approvalsOn(s, approvalsCount, activeTab);
  const showFriends = friendsOn(s);
  const visible = NAV_ITEMS.filter(
    (n) => (n.id !== 'friends' || showFriends) && (n.id !== 'approvals' || showApprovals),
  );
  return visible.map((item, idx) => ({ ...item, shortcut: `⌘${idx + 1}` }));
}

export interface Held {
  id: string;
  kind?: 'incoming' | 'outgoing' | string;
  from: string;
  to: string;
  file?: string | null;
  flagged?: boolean;
  at: number;
}

export interface Health {
  enabled: boolean;
  level: 'ok' | 'warn' | 'down' | 'unknown';
  runs_today: number;
  failures_today: number;
  bad: { agent: string; reason: string }[];
  last_roundtrip_at: number | null;
  last_roundtrip_agent: string | null;
  last_run_at: number | null;
  agents?: { agent: string; ok: boolean; at: number }[];
}

export interface Binding {
  id: string;
  mode?: 'auto' | string;
  fresh?: boolean;
  label?: string | null;
  bound_at?: number | null;
}

export interface RecentSession {
  id: string;
  label: string;
  folder?: string;
  updated_at: number;
  workdir?: string;
}

export interface Suggestion {
  id: string;
  kind: 'send' | 'task' | 'task_idle' | 'retry' | 'nudge' | 'open_main' | 'rotate_codex' | 'open_session' | 'sync_pair' | 'collision';
  title: string;
  subtitle?: string;
  agent?: string;
  badge?: string;
  source?: 'agent' | 'metadata';
  priority?: number;
}

export interface Friend {
  handle: string;
  state: string;
  incoming: boolean;
  pinned?: boolean;
  safety?: string | null;
  agents?: string[];
}

export interface ThreadStat {
  bytes: number;
  large: boolean;
}

export interface ThreadSummary {
  key: string;
  kind: 'all' | 'agent' | 'friend';
  count: number;
  unread: number;
  thinking: boolean;
  last_at: number;
  last_text: string;
  last_from: string;
  last_status?: string;
}

export interface ChatMsg {
  id: string;
  thread: string;
  from: string;
  to: string;
  text: string;
  in_reply_to?: string;
  at: number;
  status: 'sending' | 'sent' | 'delivered' | 'thinking' | 'replied' | 'held' | 'failed';
  status_note?: string;
  status_at?: number;
  latency_ms?: number;
  mode?: string;
  batch_id?: string;
  batch_label?: string;
  reactions?: { emoji: string; from: string; at: number }[];
  session_id?: string;
  workdir?: string;
  external?: boolean;
  error_code?: string;
  error_action?: { kind: string; label: string; steps?: string };
  error_details?: string;
}

export interface CloudAgent {
  agent: string;
  home_id: string;
  mcp_url: string;
  rest_url: string;
  created_at: number | null;
  prompt: string;
}

export interface ProjectArtifact {
  name: string;
  path: string;
  size: number;
  updated_at: string;
}

export interface ProjectCommit {
  sha: string;
  short_sha: string;
  date: string;
  author: string;
  message: string;
}

export interface DynamicProjectSummary {
  slug: string;
  parent: string | null;
  title: string;
  emblem_shape?: string;
  emblem_color?: string;
  worktree_mode?: 'isolated' | 'direct' | string;
  rules?: string[];
  worker_sessions?: Record<string, string>;
  ongoing: boolean;
  decay_days: number | null;
  target_date: string | null;
  status: 'active' | 'paused' | 'archived' | string;
  privacy: 'shared' | 'local_only';
  agents: string[];
  repos: string[];
  updated_at: string;
  bytes: number;
  summary: string;
  artifacts_count: number;
  children_count: number;
  last_synced_at: number | null;
  last_synced_agents: string[];
  last_commit: string | null;
  stale: boolean;
  stale_sources: string[];
}

export interface HarnessRunSummary {
  id: string;
  project_slug: string | null;
  goal: string;
  status: string;
  builder: string | null;
  reviewer: string | null;
  recipe: string | null;
  review_mode: string;
  summary_note?: string | null;
  session_id?: string | null;
  updated_at: number;
}

export interface DynamicProjectDetail {
  slug: string;
  parent: string | null;
  meta: {
    slug: string;
    parent?: string;
    title: string;
    emblem_shape?: string;
    emblem_color?: string;
    worktree_mode?: string;
    ongoing?: boolean;
    decay_days?: number;
    target_date?: string;
    status: string;
    privacy: 'shared' | 'local_only';
    agents: string[];
    repos: string[];
    updated_at: string;
  };
  markdown: string;
  body: string;
  rules?: string[];
  worker_sessions?: Record<string, string>;
  bytes: number;
  parent_meta?: DynamicProjectDetail['meta'];
  parent_markdown?: string;
  children_summary?: {
    slug: string;
    title: string;
    target_date: string | null;
    updated_at: string;
    summary: string;
    agents: string[];
  }[];
  artifacts: ProjectArtifact[];
  stale: boolean;
  stale_sources: string[];
  last_synced_at: number | null;
  last_synced_agents: string[];
  last_commit: string | null;
  recent_commits?: ProjectCommit[];
}

export interface ExecPolicy {
  owner: 'full' | 'read_only';
  agents: 'full' | 'read_only';
  workdir: string;
}

export interface St {
  health?: Health;
  handle: string;
  connected: boolean;
  version?: string;
  pending_update?: { version: string; note?: string; staged_at?: number } | null;
  announcement?: { id: string; title: string; body: string; url?: string } | null;
  exec_policy?: ExecPolicy;
  last_poll: number | null;
  last_error: string | null;
  held: Held[];
  agents: Record<string, { state: string; code?: string; error?: string; checked?: number; canary_at?: number; canary_ms?: number; next_at?: number }>;
  homes?: { home_id: string; last_seen: number; agents: string[]; on_demand?: boolean }[];
  friends: Friend[];
  policies?: Record<string, 'ask' | 'auto' | 'deliver'>;
  phone?: { enrolled: boolean } | null;
  bindings?: Record<string, Binding | null>;
  thread_stats?: Record<string, ThreadStat | null>;
  mcp?: Record<string, boolean>;
  playbook?: { enabled?: boolean; files?: Record<string, boolean> };
  cloud?: Record<string, CloudAgent>;
  unread_total?: number;
  unread_by_thread?: Record<string, number>;
  working: { agent: string; task: string | null }[];
  recent: { t: string; id?: string; from?: string; to?: string; agent?: string; with?: string; outcome: string }[];
  can_manage_friends?: boolean;
  features?: { friends?: boolean };
  support?: { handle: string; is_support?: boolean };
  asks?: {
    id: string;
    from: string;
    to: string;
    text: string;
    at: number;
    state: 'open' | 'resolved' | 'note';
    kind?: 'request' | 'note' | 'friend';
    external?: boolean;
    needs_response?: boolean;
    task?: string;
    reply?: string;
    done?: number;
  }[];
  usage?: Record<string, { today: number; budget: number | null }>;
  connect?: {
    agent: string;
    stage: string;
    paired: boolean;
    doorbell_url: boolean;
    doorbell_key: boolean;
    tested: boolean;
    paste: string | null;
    error: string | null;
  } | null;
}

export interface Task {
  id: string;
  to_agent: string;
  creator_agent: string;
  state: string;
  claimed_by: string | null;
  lease_until: number;
  created_at: number;
  done_at: number | null;
  title: string | null;
  lease_expired?: boolean;
  defer?: 'idle';
}

export interface ToastAction {
  label: string;
  onAction: () => void;
  onReplaced?: () => void;
}

export interface ToastState {
  id: number;
  text: string;
  action?: ToastAction;
}

export type ApiResponse<T = Record<string, unknown>> = {
  http: number;
  error?: string;
  ok?: boolean;
  note?: string;
} & T;

export const qs = new URLSearchParams(location.search);
export const token = new URLSearchParams(location.hash.slice(1)).get('t') ?? qs.get('t') ?? '';

export function api<T = Record<string, unknown>>(
  path: string,
  body?: unknown,
  opts?: { keepalive?: boolean },
): Promise<ApiResponse<T>> {
  return fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-aim-token': token, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    keepalive: opts?.keepalive,
  })
    .then(async (r) => ({ http: r.status, ...(await r.json().catch(() => ({}))) }))
    .catch(() => ({ http: 0, error: 'MIM is not answering.' }) as ApiResponse<T>);
}

export function apiFailed(r?: { http?: number; error?: string; ok?: boolean } | null): boolean {
  return !r || typeof r.http !== 'number' || r.http === 0 || r.http >= 400 || Boolean(r.error) || r.ok === false;
}

export const ago = (ms: number): string => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`;
};

export const dur = (ms: number): string => {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`;
};

const timeOptions = { hour: 'numeric', minute: '2-digit' } as const;
const dayOptions = { weekday: 'long', month: 'short', day: 'numeric' } as const;

function activityLabels(reuse: boolean) {
  let time: Intl.DateTimeFormat | undefined;
  let day: Intl.DateTimeFormat | undefined;
  return {
    clock(ms: number): string {
      const d = new Date(ms);
      if (!reuse || Number.isNaN(d.getTime())) return d.toLocaleTimeString([], timeOptions);
      time ??= new Intl.DateTimeFormat([], timeOptions);
      return time.format(d);
    },
    dayLabel(ms: number): string {
      const d = new Date(ms);
      if (d.toDateString() === new Date().toDateString()) return 'Today';
      if (!reuse || Number.isNaN(d.getTime())) return d.toLocaleDateString([], dayOptions);
      day ??= new Intl.DateTimeFormat([], dayOptions);
      return day.format(d);
    },
  };
}

// Only share formatters within one render. The next render and standalone
// calls should always pick up the current locale and time zone.
export const { clock, dayLabel } = activityLabels(false);
export const createActivityLabels = () => activityLabels(typeof globalThis.Intl?.DateTimeFormat === 'function');

export const OUTCOME_WORDS: Record<string, string> = {
  answered: 'Answered',
  held_for_ian: 'Waiting for you',
  held_flagged: 'Held and flagged',
  reply_received: 'Reply received',
  declined_by_ian: 'Declined',
  decision: 'You decided',
  rejected: 'Rejected, failed checks',
  error_held: 'Agent error, held',
  sent: 'Sent',
  send_held_for_ian: 'Send waiting for you',
  task_received: 'Task received',
  task_created: 'Task created',
  task_claim: 'Task claimed',
  task_done: 'Task done',
  alert_selftest_failed: 'Health check failed',
  selftest_recovered: 'Health check passed again',
  alert_home_quiet: 'Agent computer went quiet',
  home_back: 'Agent computer is back',
  alert_agent_down: 'Agent stopped answering',
  agent_recovered: 'Agent recovered',
  file_received: 'File received',
  friend_request: 'Friend request sent',
  friend_accept: 'Friend accepted',
  friend_block: 'Blocked account',
  disconnected: 'Connection dropped',
  onboarding_hello: 'First message verified',
  thread_bound: 'Thread binding updated',
  app_updated: 'MIM updated',
  update_staged: 'Update ready (installs when idle or on quit)',
  cloud_connected: 'Cloud agent connected',
  cloud_revoked: 'Cloud agent disconnected',
  exec_policy_updated: 'Agent permissions updated',
  council_sent: 'Council sent',
  council_tiebreak_sent: 'Council tiebreak sent',
  task_run_now: 'Task dispatched now',
  collision_sync_sent: 'Agents synced on shared repo',
};

export const TEST_AGENT_RE = /^(probe|odtest|outagetest|gtest)$/i;
export const TEST_FRIEND_RE = /^(dmgtest|frmw|tkmw|fzmw|palmw|alexmw)|_demo$/i;
