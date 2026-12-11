import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  History,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { ago, api, apiFailed } from '../types';
import type { DynamicProjectDetail, DynamicProjectSummary, HarnessRunSummary, ProjectCommit } from '../types';
import { ag } from '../agents';
import { Mark } from './Mark';

const E_SHAPES = 'circle,cloud,square,star,clover,heart,scallop,droplet,pill,triangle,house,burst,hexagon'.split(',');
const E_COLORS = '#FFF,#9B6B43,#F43F5E,#F97316,#F59E0B,#FACC15,#22C55E,#14B8A6,#2563EB,#8B5CF6,#EC4899,#71717A'.split(',');
const E_PATHS = 'M24 6a18 18 0 1 0 0 36a18 18 0 1 0 0-36Z|M14 36h21a9 9 0 0 0 1-18a11 11 0 0 0-21-2a8 8 0 0 0-1 20Z|M10 10h28v28H10Z|M24 5l6 13 13 6-13 6-6 13-6-13-13-6 13-6Z|M16 14a7 7 0 1 1 16 0a7 7 0 1 1 0 20a7 7 0 1 1-16 0a7 7 0 1 1 0-20Z|M24 41C14 33 7 27 7 18a9 9 0 0 1 17-4a9 9 0 0 1 17 4c0 9-7 15-17 23Z|M24 6a18 18 0 1 1 0 36a18 18 0 1 1 0-36Z|M24 6C31 15 39 22 39 30a15 15 0 1 1-30 0c0-8 8-15 15-24Z|M16 12h16a12 12 0 1 1 0 24H16a12 12 0 1 1 0-24Z|M24 7L42 38H6Z|M24 7l17 14v19H7V21Z|M24 5l4 8 9-3-2 9 8 5-8 5 2 9-9-3-4 8-4-8-9 3 2-9-8-5 8-5-2-9 9 3Z|M24 6l16 9v18l-16 9-16-9V15Z'.split('|');
const EmblemBadge = ({ shape = 'heart', color = '#F97316', size = 16 }: { shape?: string; color?: string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 48 48"><path d={E_PATHS[E_SHAPES.indexOf(shape)] || E_PATHS[5]} fill={color} /><rect x="18" y="20" width="3.5" height="8" rx="1.7" fill="#141418" /><rect x="26.5" y="20" width="3.5" height="8" rx="1.7" fill="#141418" /></svg>
);

export interface ProjectsViewProps {
  refreshSignal: number;
  syncProgress?: { slug: string; stage: string; agent?: string } | null;
  showToast: (text: string) => void;
}

function encodeSlugPath(slug: string): string {
  return slug
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
}

function formatShortDue(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso + 'T12:00:00');
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatRelIso(iso?: string | null): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const diff = Date.now() - ms;
  if (diff < 86400e3) return ago(ms) + ' ago';
  const days = Math.round(diff / 86400e3);
  return `${days}d ago`;
}

// Lightweight safe Markdown renderer for PROJECT.md bodies (zero external deps, no innerHTML)
function renderInline(text: string): (string | ReactElement)[] {
  const out: (string | ReactElement)[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|_[^_]+_|https?:\/\/[^\s)]+)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      out.push(<strong key={k++}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      out.push(<code key={k++}>{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith('_') && tok.endsWith('_')) {
      out.push(<em key={k++}>{tok.slice(1, -1)}</em>);
    } else if (tok.startsWith('http')) {
      out.push(
        <a key={k++} href={tok} target="_blank" rel="noreferrer">
          {tok}
        </a>,
      );
    } else {
      out.push(tok);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function MarkdownBody({ body }: { body: string }): ReactElement {
  const lines = String(body || '').split(/\r?\n/);
  const blocks: ReactElement[] = [];
  let listBuf: string[] = [];
  let key = 0;

  const flushList = () => {
    if (!listBuf.length) return;
    const items = listBuf;
    listBuf = [];
    blocks.push(
      <ul key={key++}>
        {items.map((item, idx) => {
          const isConflict = /^\[Conflict\]/i.test(item.trim());
          return (
            <li key={idx} className={isConflict ? 'conflict' : undefined}>
              {renderInline(item)}
            </li>
          );
        })}
      </ul>,
    );
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flushList();
      continue;
    }
    if (line.startsWith('# ')) {
      flushList();
      blocks.push(<h1 key={key++}>{line.slice(2)}</h1>);
    } else if (line.startsWith('## ')) {
      flushList();
      blocks.push(<h2 key={key++}>{line.slice(3)}</h2>);
    } else if (line.startsWith('- ') || line.startsWith('* ')) {
      listBuf.push(line.slice(2));
    } else {
      flushList();
      blocks.push(<p key={key++}>{renderInline(line)}</p>);
    }
  }
  flushList();
  return <>{blocks}</>;
}

function DiffPre({ diff }: { diff: string }): ReactElement {
  const lines = diff.split(/\r?\n/);
  return (
    <pre className="proj-diff-pre">
      {lines.map((l, i) => {
        const cls =
          l.startsWith('+') && !l.startsWith('+++')
            ? 'add'
            : l.startsWith('-') && !l.startsWith('---')
              ? 'del'
              : l.startsWith('@@')
                ? 'hunk'
                : undefined;
        return (
          <div key={i} className={cls}>
            {l}
          </div>
        );
      })}
    </pre>
  );
}

export function ProjectsView({ refreshSignal, syncProgress, showToast }: ProjectsViewProps): ReactElement {
  const [projects, setProjects] = useState<DynamicProjectSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [showArchived, setShowArchived] = useState(false);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [detail, setDetail] = useState<DynamicProjectDetail | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [inheritOpen, setInheritOpen] = useState(false);

  const [editing, setEditing] = useState(false);
  const [draftMd, setDraftMd] = useState('');
  const [saving, setSaving] = useState(false);

  const [syncingSlug, setSyncingSlug] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [commits, setCommits] = useState<ProjectCommit[]>([]);
  const [activeSha, setActiveSha] = useState<string | null>(null);
  const [activeDiff, setActiveDiff] = useState<string>('');
  const [restoring, setRestoring] = useState(false);

  const [newOpen, setNewOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newParent, setNewParent] = useState('');
  const [newPrivacy, setNewPrivacy] = useState<'shared' | 'local_only'>('shared');
  const [newTargetDate, setNewTargetDate] = useState('');
  const [newAgents, setNewAgents] = useState('codex, claude, agy');
  const [newRepo, setNewRepo] = useState('');
  const [creating, setCreating] = useState(false);

  const [emblemOpen, setEmblemOpen] = useState(false);
  const [runs, setRuns] = useState<HarnessRunSummary[]>([]);
  const [launchGoal, setLaunchGoal] = useState('');
  const [newRule, setNewRule] = useState('');
  const [pairUrl, setPairUrl] = useState<string | null>(null);
  const [pairQr, setPairQr] = useState<string | null>(null);

  const loadRuns = useCallback(async (slug: string | null) => {
    if (!slug) return setRuns([]);
    const r = await api<{ runs?: HarnessRunSummary[] }>(`/api/harness/runs?project=${encodeURIComponent(slug)}`);
    if (r.http === 200 && Array.isArray(r.runs)) setRuns(r.runs);
  }, []);

  const loadList = useCallback(
    async (withFresh = false) => {
      const qs = new URLSearchParams({ status: showArchived ? 'all' : 'active' });
      if (withFresh) qs.set('refresh', '1');
      const r = await api<{ projects?: DynamicProjectSummary[] }>('/api/projects?' + qs.toString());
      setLoadingList(false);
      if (r.http === 200 && Array.isArray(r.projects)) {
        setProjects(r.projects);
        setSelectedSlug((cur) => {
          if (cur && r.projects!.some((p) => p.slug === cur)) return cur;
          return r.projects![0]?.slug ?? null;
        });
      }
    },
    [showArchived],
  );

  const loadDetail = useCallback(async (slug: string | null) => {
    if (!slug) {
      setDetail(null);
      return;
    }
    const r = await api<DynamicProjectDetail>(`/api/projects/${encodeSlugPath(slug)}?include_history=1`);
    if (r.http === 200 && r.slug) {
      setDetail(r);
      setCommits(r.recent_commits ?? []);
    }
  }, []);

  useEffect(() => {
    void loadList(true);
  }, [loadList, refreshSignal]);

  useEffect(() => {
    setEditing(false);
    setHistoryOpen(false);
    setEmblemOpen(false);
    setActiveSha(null);
    setActiveDiff('');
    setInheritOpen(false);
    if (selectedSlug) {
      void loadDetail(selectedSlug);
      void loadRuns(selectedSlug);
    }
  }, [selectedSlug, loadDetail, loadRuns, refreshSignal]);

  const saveEmblem = (s: string, c: string) => detail && api(`/api/projects/${encodeSlugPath(detail.slug)}`, { metaPatch: { emblem_shape: s, emblem_color: c } }).then(() => { loadList(false); loadDetail(detail.slug); });
  const saveRules = (r: string[]) => detail && api(`/api/projects/${encodeSlugPath(detail.slug)}/rules`, { rules: r }).then(() => loadDetail(detail.slug));
  const dispatchRun = () => { if (!detail || !launchGoal.trim()) return; const g = launchGoal.trim(); setLaunchGoal(''); api('/api/harness/dispatch', { goal: g, project_slug: detail.slug }).then(() => setTimeout(() => loadRuns(detail.slug), 400)); };
  const pairPhone = () => api<{ url?: string; qr_svg?: string }>('/api/phone/enroll', {}).then((r) => { if (r.url) { setPairUrl(r.url); setPairQr(r.qr_svg ? 'data:image/svg+xml,' + encodeURIComponent(r.qr_svg) : null); navigator.clipboard?.writeText(r.url).catch(() => {}); showToast('Pairing link copied.'); } });

  const parents = useMemo(() => projects.filter((p) => !p.parent), [projects]);
  const childrenByParent = useMemo(() => {
    const map = new Map<string, DynamicProjectSummary[]>();
    for (const p of projects) {
      if (p.parent) {
        const list = map.get(p.parent) ?? [];
        list.push(p);
        map.set(p.parent, list);
      }
    }
    return map;
  }, [projects]);

  async function handleSync(slug: string, includeChildren = false) {
    setSyncingSlug(slug);
    try {
      const r = await api<{ changed?: boolean; skipped?: string; commit?: string; results?: { changed?: boolean }[] }>(
        `/api/projects/${encodeSlugPath(slug)}/sync`,
        { force: true, include_children: includeChildren, ask_agents: true },
      );
      if (apiFailed(r)) {
        showToast(r.error ?? 'Sync failed.');
      } else if (r.changed) {
        showToast(`Synced ${slug}${r.commit ? ` (${r.commit})` : ''}.`);
      } else {
        showToast(`${slug} is already up to date.`);
      }
      await loadList(false);
      await loadDetail(slug);
    } finally {
      setSyncingSlug(null);
    }
  }

  async function handleSyncAll() {
    setSyncingAll(true);
    try {
      const r = await api<{ changed?: boolean; results?: { changed?: boolean }[] }>('/api/projects/sync-all', {
        force: false,
        ask_agents: true,
      });
      if (apiFailed(r)) {
        showToast(r.error ?? 'Sync failed.');
      } else {
        const n = (r.results ?? []).filter((x) => x.changed).length;
        showToast(n > 0 ? `Synced ${n} project${n === 1 ? '' : 's'}.` : 'All projects up to date (0 changes).');
      }
      await loadList(false);
      if (selectedSlug) await loadDetail(selectedSlug);
    } finally {
      setSyncingAll(false);
    }
  }

  async function handleSaveEdit() {
    if (!detail) return;
    setSaving(true);
    try {
      const r = await api<{ commit?: string }>(`/api/projects/${encodeSlugPath(detail.slug)}`, {
        markdown: draftMd,
        message: `edit(${detail.slug}): updated in MIM`,
      });
      if (apiFailed(r)) {
        showToast(r.error ?? 'Could not save.');
        return;
      }
      setEditing(false);
      showToast(`Saved & committed (${r.commit ?? 'git'}).`);
      await loadList(false);
      await loadDetail(detail.slug);
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleArchive() {
    if (!detail) return;
    const nextStatus = detail.meta.status === 'archived' ? 'active' : 'archived';
    const r = await api(`/api/projects/${encodeSlugPath(detail.slug)}`, {
      metaPatch: { status: nextStatus },
      message: `${nextStatus === 'archived' ? 'archive' : 'unarchive'}(${detail.slug})`,
    });
    if (apiFailed(r)) {
      showToast(r.error ?? 'Could not update status.');
      return;
    }
    showToast(nextStatus === 'archived' ? `Archived ${detail.meta.title}.` : `Restored ${detail.meta.title}.`);
    await loadList(false);
    await loadDetail(detail.slug);
  }

  async function handleOpenDiff(sha: string) {
    if (!detail) return;
    if (activeSha === sha) {
      setActiveSha(null);
      setActiveDiff('');
      return;
    }
    setActiveSha(sha);
    setActiveDiff('Loading diff…');
    const r = await api<{ diff?: string }>(
      `/api/projects/${encodeSlugPath(detail.slug)}/history?sha=${encodeURIComponent(sha)}`,
    );
    setActiveDiff(r.diff ?? '(no diff)');
  }

  async function handleRestore(sha: string) {
    if (!detail) return;
    setRestoring(true);
    try {
      const r = await api<{ commit?: string }>(`/api/projects/${encodeSlugPath(detail.slug)}/restore`, { sha });
      if (apiFailed(r)) {
        showToast(r.error ?? 'Restore failed.');
        return;
      }
      showToast(`Restored ${detail.slug} to ${sha.slice(0, 7)} (commit ${r.commit ?? 'git'}).`);
      setActiveSha(null);
      setActiveDiff('');
      await loadList(false);
      await loadDetail(detail.slug);
    } finally {
      setRestoring(false);
    }
  }

  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title) return;
    const slugSeg = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    if (!slugSeg) {
      showToast('Use letters or numbers in the project title.');
      return;
    }
    setCreating(true);
    try {
      const r = await api<{ slug?: string }>('/api/projects', {
        slug: slugSeg,
        parent: newParent || undefined,
        title,
        privacy: newPrivacy,
        target_date: newTargetDate || undefined,
        agents: newAgents
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
        repos: newRepo.trim() ? [newRepo.trim()] : [],
      });
      if (apiFailed(r)) {
        showToast(r.error ?? 'Could not create project.');
        return;
      }
      setNewOpen(false);
      setNewTitle('');
      setNewParent('');
      setNewTargetDate('');
      setNewRepo('');
      showToast(`Created ${r.slug}.`);
      await loadList(false);
      if (r.slug) setSelectedSlug(r.slug);
    } finally {
      setCreating(false);
    }
  }

  const activeSyncNote =
    syncProgress && detail && syncProgress.slug === detail.slug && syncProgress.stage !== 'done'
      ? syncProgress.stage === 'agent' && syncProgress.agent
        ? `Asking ${ag(syncProgress.agent).label}…`
        : 'Checking sources…'
      : null;

  return (
    <div className="proj-shell">
      <aside className="proj-rail" aria-label="Dynamic Projects">
        <div className="proj-rail-hd">
          <h3>Projects</h3>
          <div className="proj-rail-acts">
            <button
              type="button"
              className="proj-ic-btn"
              title="Sync dirty projects now"
              aria-label="Sync dirty projects now"
              disabled={syncingAll}
              onClick={() => void handleSyncAll()}
            >
              <RefreshCw size={13} strokeWidth={1.9} className={syncingAll ? 'spin' : undefined} />
            </button>
            <button
              type="button"
              className="proj-ic-btn"
              title="New project"
              aria-label="New project"
              onClick={() => {
                setNewParent(detail && !detail.parent ? detail.slug : '');
                setNewOpen((v) => !v);
              }}
            >
              <Plus size={14} strokeWidth={2} />
            </button>
          </div>
        </div>

        <div className="proj-tree" role="tree">
          {loadingList && projects.length === 0 ? (
            <p className="proj-empty">Loading projects…</p>
          ) : parents.length === 0 ? (
            <p className="proj-empty">No projects yet. Click + to create one.</p>
          ) : (
            parents.map((p) => {
              const kids = childrenByParent.get(p.slug) ?? [];
              const isCollapsed = !!collapsed[p.slug];
              return (
                <div className="proj-group" key={p.slug}>
                  <button
                    type="button"
                    role="treeitem"
                    aria-selected={selectedSlug === p.slug}
                    className={
                      'proj-row parent' +
                      (selectedSlug === p.slug ? ' on' : '') +
                      (p.status === 'archived' ? ' archived' : '')
                    }
                    onClick={() => {
                      setNewOpen(false);
                      setSelectedSlug(p.slug);
                    }}
                  >
                    {kids.length > 0 ? (
                      <span
                        className="proj-chev"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setCollapsed((c) => ({ ...c, [p.slug]: !c[p.slug] }));
                        }}
                      >
                        {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                      </span>
                    ) : (
                      <span className="proj-chev" aria-hidden />
                    )}
                    <span className="proj-row-title">{p.title}</span>
                    {p.privacy === 'local_only' && <Lock size={11} className="proj-lock" />}
                    {p.stale && <span className="proj-stale-dot" title={p.stale_sources.join(', ')} />}
                  </button>
                  {!isCollapsed &&
                    kids.map((ch) => (
                      <button
                        key={ch.slug}
                        type="button"
                        role="treeitem"
                        aria-selected={selectedSlug === ch.slug}
                        className={
                          'proj-row child' +
                          (selectedSlug === ch.slug ? ' on' : '') +
                          (ch.status === 'archived' ? ' archived' : '')
                        }
                        onClick={() => {
                          setNewOpen(false);
                          setSelectedSlug(ch.slug);
                        }}
                      >
                        <span className="proj-row-title">{ch.title}</span>
                        {ch.target_date && <span className="proj-due">{formatShortDue(ch.target_date)}</span>}
                        {ch.privacy === 'local_only' && <Lock size={10} className="proj-lock" />}
                        {ch.stale && <span className="proj-stale-dot" title={ch.stale_sources.join(', ')} />}
                      </button>
                    ))}
                </div>
              );
            })
          )}
        </div>

        <div className="proj-rail-ft">
          <button
            type="button"
            className="proj-foot-btn"
            onClick={() => setShowArchived((v) => !v)}
          >
            {showArchived ? 'Hide archived' : 'Show archived'}
          </button>
          <span className="proj-sync-note">{projects.length} total</span>
        </div>
      </aside>

      <div className="proj-main">
        {newOpen ? (
          <div className="proj-scroll">
            <form className="proj-new-card" onSubmit={handleCreateProject}>
              <h3>New Dynamic Project</h3>
              <div className="proj-form-grid">
                <label className="proj-field full">
                  Title
                  <input
                    type="text"
                    placeholder="e.g. Public AI Native Index"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    autoFocus
                    required
                  />
                </label>
                <label className="proj-field">
                  Parent project (optional)
                  <select value={newParent} onChange={(e) => setNewParent(e.target.value)}>
                    <option value="">None (top-level)</option>
                    {parents.map((p) => (
                      <option key={p.slug} value={p.slug}>
                        {p.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="proj-field">
                  Privacy
                  <select
                    value={newPrivacy}
                    onChange={(e) => setNewPrivacy(e.target.value as 'shared' | 'local_only')}
                  >
                    <option value="shared">Shared across my agents</option>
                    <option value="local_only">Local Mac only (never cloud/GitHub)</option>
                  </select>
                </label>
                <label className="proj-field">
                  Target date (optional)
                  <input
                    type="date"
                    value={newTargetDate}
                    onChange={(e) => setNewTargetDate(e.target.value)}
                  />
                </label>
                <label className="proj-field">
                  Agents (comma-separated)
                  <input
                    type="text"
                    value={newAgents}
                    onChange={(e) => setNewAgents(e.target.value)}
                    placeholder="codex, claude, agy, grok"
                  />
                </label>
                <label className="proj-field full">
                  Linked local repo path (optional)
                  <input
                    type="text"
                    value={newRepo}
                    onChange={(e) => setNewRepo(e.target.value)}
                    placeholder="/Users/you/projects/..."
                  />
                </label>
              </div>
              <div className="proj-editor-bar">
                <button type="button" className="proj-btn ghost" onClick={() => setNewOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="proj-btn pri" disabled={creating || !newTitle.trim()}>
                  {creating ? 'Creating…' : 'Create Project'}
                </button>
              </div>
            </form>
          </div>
        ) : !detail ? (
          <div className="proj-empty">
            Select a project to inspect its shared <code>PROJECT.md</code>, Git history, and agent sync status.
          </div>
        ) : (
          <>
            <header className="proj-hd">
              <div className="proj-hd-top">
                <div className="proj-title-wrap">
                  {detail.parent && (
                    <button
                      type="button"
                      className="proj-crumb"
                      onClick={() => setSelectedSlug(detail.parent)}
                    >
                      <span>{detail.parent_meta?.title ?? detail.parent}</span>
                      <span>/</span>
                    </button>
                  )}
                  <div className="proj-title-row">
                    <h2>{detail.meta.title}</h2>
                    {detail.meta.privacy === 'local_only' && (
                      <span className="proj-pill local">
                        <Lock size={10} /> Local only
                      </span>
                    )}
                    {detail.meta.target_date && (
                      <span className="proj-pill">Due {formatShortDue(detail.meta.target_date)}</span>
                    )}
                    {detail.stale && (
                      <span className="proj-pill stale" title={detail.stale_sources.join('\n')}>
                        Changes detected
                      </span>
                    )}
                  </div>
                </div>

                <div className="proj-actions">
                  <button
                    type="button"
                    className="proj-btn pri"
                    disabled={syncingSlug === detail.slug}
                    onClick={() => void handleSync(detail.slug, false)}
                  >
                    <RefreshCw size={12} className={syncingSlug === detail.slug ? 'spin' : undefined} />
                    <span>{syncingSlug === detail.slug ? activeSyncNote ?? 'Syncing…' : 'Sync now'}</span>
                  </button>
                  <button
                    type="button"
                    className={'proj-btn' + (editing ? ' on' : '')}
                    onClick={() => {
                      if (editing) {
                        setEditing(false);
                      } else {
                        setHistoryOpen(false);
                        setDraftMd(detail.markdown);
                        setEditing(true);
                      }
                    }}
                  >
                    <Pencil size={12} />
                    <span>{editing ? 'Preview' : 'Edit'}</span>
                  </button>
                  <button
                    type="button"
                    className={'proj-btn' + (historyOpen ? ' on' : '')}
                    onClick={() => {
                      setEditing(false);
                      setHistoryOpen((v) => !v);
                    }}
                  >
                    <History size={12} />
                    <span>History</span>
                  </button>
                  <button type="button" className={'proj-btn' + (emblemOpen ? ' on' : '')} onClick={() => setEmblemOpen((v) => !v)}>
                    <EmblemBadge shape={detail.meta.emblem_shape} color={detail.meta.emblem_color} size={14} /><span>Emblem</span>
                  </button>
                  <button type="button" className="proj-btn" onClick={() => void pairPhone()}>Pair iPhone</button>
                  <button
                    type="button"
                    className="proj-btn ghost"
                    title="Open folder in Finder"
                    onClick={() => void api(`/api/projects/${encodeSlugPath(detail.slug)}/open`, {})}
                  >
                    <FolderOpen size={13} />
                  </button>
                  <button
                    type="button"
                    className="proj-btn ghost"
                    title={detail.meta.status === 'archived' ? 'Restore project' : 'Archive project'}
                    onClick={() => void handleToggleArchive()}
                  >
                    <Archive size={13} />
                  </button>
                </div>
              </div>

              <div className="proj-meta-bar">
                <div className="proj-agents">
                  {(detail.meta.agents ?? []).map((a) => (
                    <span className="proj-agent-chip" key={a}>
                      <Mark name={a} size={14} />
                      <span>{ag(a).label}</span>
                    </span>
                  ))}
                </div>
                <span className="proj-sync-note">
                  {detail.last_synced_at
                    ? `Synced ${ago(detail.last_synced_at)} ago`
                    : `Updated ${formatRelIso(detail.meta.updated_at)}`}
                  {' · '}
                  {(detail.bytes / 1024).toFixed(1)} KB
                  {detail.last_commit ? ` · ${detail.last_commit}` : ''}
                </span>
              </div>
            </header>

            <div className="proj-scroll">
              {detail.parent_markdown && detail.parent_meta && (
                <div className="proj-inherit">
                  <button
                    type="button"
                    className="proj-inherit-btn"
                    onClick={() => setInheritOpen((v) => !v)}
                  >
                    <span>
                      Inherited from <strong>{detail.parent_meta.title}</strong> (automatically sent to agents)
                    </span>
                    {inheritOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </button>
                  {inheritOpen && (
                    <div className="proj-inherit-body">
                      <MarkdownBody body={detail.parent_markdown.replace(/^---[\s\S]*?---\r?\n?/, '')} />
                    </div>
                  )}
                </div>
              )}

              {historyOpen ? (
                <div className="proj-history">
                  <div className="proj-hist-list">
                    {commits.length === 0 ? (
                      <p className="proj-empty">No Git commits yet.</p>
                    ) : (
                      commits.map((c) => (
                        <div key={c.sha}>
                          <button
                            type="button"
                            className={'proj-hist-row' + (activeSha === c.sha ? ' on' : '')}
                            onClick={() => void handleOpenDiff(c.sha)}
                          >
                            <span className="proj-sha">{c.short_sha}</span>
                            <span className="proj-hist-msg">{c.message}</span>
                            <span className="proj-sync-note">{formatRelIso(c.date)}</span>
                          </button>
                          {activeSha === c.sha && (
                            <div className="proj-diff-box">
                              <div className="proj-diff-hd">
                                <span>Commit {c.short_sha}</span>
                                <button
                                  type="button"
                                  className="proj-btn"
                                  disabled={restoring}
                                  onClick={() => void handleRestore(c.sha)}
                                >
                                  <RotateCcw size={12} />
                                  <span>{restoring ? 'Restoring…' : 'Restore this version'}</span>
                                </button>
                              </div>
                              <DiffPre diff={activeDiff} />
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ) : editing ? (
                <div className="proj-editor-wrap">
                  <textarea
                    className="proj-editor"
                    value={draftMd}
                    onChange={(e) => setDraftMd(e.target.value)}
                    spellCheck={false}
                  />
                  <div className="proj-editor-bar">
                    <span className="proj-sync-note">
                      {(new Blob([draftMd]).size / 1024).toFixed(1)} KB (target ≤ 2.5 KB)
                    </span>
                    <div className="proj-actions">
                      <button type="button" className="proj-btn ghost" onClick={() => setEditing(false)}>
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="proj-btn pri"
                        disabled={saving}
                        onClick={() => void handleSaveEdit()}
                      >
                        {saving ? 'Saving…' : 'Save & Commit'}
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  {pairUrl && <div className="proj-inherit" style={{ padding: 10 }}><div className="proj-sec-hd"><h4>Pair iPhone</h4><button type="button" className="proj-foot-btn" onClick={() => { setPairUrl(null); setPairQr(null); }}>×</button></div>{pairQr && <img src={pairQr} width={156} height={156} />}<code style={{ fontSize: 11 }}>{pairUrl}</code></div>}
                  {emblemOpen && (
                    <div className="proj-inherit" style={{ padding: 10 }}>
                      <div className="proj-agents" style={{ marginBottom: 6 }}>
                        {E_SHAPES.map((s) => <button key={s} type="button" className={'proj-btn' + ((detail.meta.emblem_shape || 'heart') === s ? ' on' : '')} onClick={() => void saveEmblem(s, detail.meta.emblem_color || '#F97316')}><EmblemBadge shape={s} color={detail.meta.emblem_color || '#F97316'} size={16} /></button>)}
                      </div>
                      <div className="proj-agents">
                        {E_COLORS.map((c) => <button key={c} type="button" onClick={() => void saveEmblem(detail.meta.emblem_shape || 'heart', c)} style={{ width: 18, height: 18, borderRadius: 99, background: c, border: detail.meta.emblem_color === c ? '2px solid #fff' : 'none' }} />)}
                      </div>
                    </div>
                  )}
                  <section className="proj-children">
                    <div className="proj-sec-hd"><h4>Runs ({runs.length})</h4></div>
                    <div className="proj-actions" style={{ marginBottom: 6 }}>
                      <input className="proj-input" placeholder={`Launch run in ${detail.meta.title}…`} value={launchGoal} onChange={(e) => setLaunchGoal(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && dispatchRun()} />
                      <button type="button" className="proj-btn pri" onClick={dispatchRun}>Launch</button>
                    </div>
                    {runs.slice(0, 4).map((run) => (
                      <div key={run.id} className="proj-hist-row">
                        <span className="proj-sha">{run.status}</span>
                        <span className="proj-hist-msg">{run.goal}</span>
                        {run.status === 'AWAITING_GO' && <button type="button" className="proj-btn pri" onClick={() => void api(`/api/harness/runs/${run.id}/go`, { review: 'auto' }).then(() => loadRuns(detail.slug))}>Go</button>}
                        {run.status === 'NEEDS_ME' && <button type="button" className="proj-btn pri" onClick={() => void api(`/api/harness/runs/${run.id}/apply`, {}).then(() => loadRuns(detail.slug))}>Apply</button>}
                        <button type="button" className="proj-btn" onClick={() => void api(`/api/harness/runs/${run.id}/open-native`, { launch: true })}>Open {run.builder || 'CLI'}</button>
                      </div>
                    ))}
                  </section>
                  <section className="proj-children">
                    <div className="proj-sec-hd"><h4>Working Rules ({(detail.rules ?? []).length})</h4></div>
                    {(detail.rules ?? []).map((r, i) => <div key={i} className="proj-hist-row"><span className="proj-hist-msg">{r}</span><button type="button" className="proj-foot-btn" onClick={() => void saveRules((detail.rules ?? []).filter((_, j) => j !== i))}>×</button></div>)}
                    <div className="proj-actions" style={{ marginTop: 6 }}>
                      <input className="proj-input" placeholder="Add working rule…" value={newRule} onChange={(e) => setNewRule(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && newRule.trim()) { saveRules([...(detail.rules ?? []), newRule.trim()]); setNewRule(''); } }} />
                      <button type="button" className="proj-btn" onClick={() => { if (newRule.trim()) { saveRules([...(detail.rules ?? []), newRule.trim()]); setNewRule(''); } }}>Add</button>
                    </div>
                  </section>

                  <article className="proj-doc">
                    <MarkdownBody body={detail.body} />
                  </article>

                  {detail.children_summary && detail.children_summary.length > 0 && (
                    <section className="proj-children">
                      <div className="proj-sec-hd">
                        <h4>Active sub-projects ({detail.children_summary.length})</h4>
                        <button
                          type="button"
                          className="proj-foot-btn"
                          onClick={() => {
                            setNewParent(detail.slug);
                            setNewOpen(true);
                          }}
                        >
                          + Add sub-project
                        </button>
                      </div>
                      <div className="proj-child-grid">
                        {detail.children_summary.map((ch) => (
                          <button
                            key={ch.slug}
                            type="button"
                            className="proj-child-card"
                            onClick={() => setSelectedSlug(ch.slug)}
                          >
                            <strong>{ch.title}</strong>
                            <p>{ch.summary || 'Open sub-project'}</p>
                            <div className="proj-child-ft">
                              <span>{ch.agents.slice(0, 3).join(', ')}</span>
                              {ch.target_date && <span>Due {formatShortDue(ch.target_date)}</span>}
                            </div>
                          </button>
                        ))}
                      </div>
                    </section>
                  )}

                  {detail.artifacts && detail.artifacts.length > 0 && (
                    <section className="proj-children">
                      <div className="proj-sec-hd">
                        <h4>Artifacts ({detail.artifacts.length})</h4>
                      </div>
                      <div className="proj-arts">
                        {detail.artifacts.map((a) => (
                          <span className="proj-art-chip" key={a.name}>
                            <span>{a.name}</span>
                            <span className="proj-sync-note">{Math.max(1, Math.round(a.size / 1024))} KB</span>
                          </span>
                        ))}
                      </div>
                    </section>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
