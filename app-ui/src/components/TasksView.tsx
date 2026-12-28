import { useEffect, useRef, useState } from 'react';
import type { Dispatch, FormEvent, ReactElement, SetStateAction } from 'react';
import { Check, ChevronRight, Clock, Pencil, Play, Trash2 } from 'lucide-react';
import { Button } from '@/components/kit/button';
import { ago, api, apiFailed } from '../types';
import type { St, Task, ToastAction } from '../types';
import { ag, knownAgents } from '../agents';
import { playSound } from '../sounds';
import { Mark } from './Mark';
import { SelectMenu } from './SelectMenu';

export interface TasksViewProps {
  s: St;
  tasks: Task[];
  setTasks: Dispatch<SetStateAction<Task[]>>;
  reload: () => void;
  showToast: (text: string, action?: ToastAction) => void;
  onPendingDelete?: (id: string, pending: boolean) => void;
}

type TaskFilter = 'all' | 'me' | 'agents';
type TaskSort = 'status' | 'newest' | 'assignee';

export function TasksView({
  s,
  tasks,
  setTasks,
  reload,
  showToast,
  onPendingDelete,
}: TasksViewProps): ReactElement {
  const [edit, setEdit] = useState<string | null>(null);
  const [val, setVal] = useState('');
  const [title, setTitle] = useState('');
  const [assignee, setAssignee] = useState('me');
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [sortBy, setSortBy] = useState<TaskSort>('status');
  const [showDone, setShowDone] = useState(false);
  const [runningNowId, setRunningNowId] = useState<string | null>(null);

  const cancelEditRef = useRef(false);
  const renameCommittedRef = useRef(false);
  const pendingDeleteRef = useRef<{ id: string; timer: number } | null>(null);
  const undoToastActiveRef = useRef(false);
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const onPendingDeleteRef = useRef(onPendingDelete);
  onPendingDeleteRef.current = onPendingDelete;
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    const flush = (isUnload: boolean) => {
      const pending = pendingDeleteRef.current;
      if (pending) {
        clearTimeout(pending.timer);
        pendingDeleteRef.current = null;
        if (isUnload) {
          void api('/api/task/delete', { id: pending.id }, { keepalive: true }).catch(() => {});
        } else {
          void api('/api/task/delete', { id: pending.id })
            .catch(() => {})
            .finally(() => {
              onPendingDeleteRef.current?.(pending.id, false);
              reloadRef.current();
            });
        }
      }
      if (!isUnload && undoToastActiveRef.current) {
        undoToastActiveRef.current = false;
        showToastRef.current('');
      }
    };
    const onBeforeUnload = () => flush(true);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      flush(false);
    };
  }, []);

  const assignees = ['me', ...knownAgents(s)];
  const codingAgent =
    knownAgents(s).find((n) => /codex|claude|cursor|opencode|gemini/i.test(n)) ?? knownAgents(s)[0] ?? 'me';
  const starters = [
    { text: 'Review latest diff for edge cases', assignee: codingAgent },
    { text: "Sync today's priorities across agents", assignee: 'me' },
    { text: 'Hand off build summary for review', assignee: codingAgent },
  ];
  const assigneeOptions = assignees.map((a) => ({
    value: a,
    label: a === 'me' ? 'For you' : `For ${ag(a).label}`,
    icon: <Mark name={a} size={16} />,
  }));
  const sortOptions: readonly { value: TaskSort; label: string }[] = [
    { value: 'status', label: 'Status' },
    { value: 'newest', label: 'Newest' },
    { value: 'assignee', label: 'Assignee' },
  ];

  const op = async (o: string, body: object) => {
    try {
      const r = await api<{ ok?: boolean }>('/api/task/' + o, body);
      if (apiFailed(r)) showToast(r.error ?? 'That did not go through.');
      reload();
      return r;
    } catch {
      showToast('That did not go through.');
      reload();
      return { http: 0, ok: false, error: 'That did not go through.' };
    }
  };

  async function runTaskNow(t: Task) {
    if (runningNowId || t.id.startsWith('opt-')) return;
    setRunningNowId(t.id);
    setTasks((prev) => prev.map((item) => (item.id === t.id ? { ...item, defer: undefined } : item)));
    try {
      const r = await api<{ ok?: boolean; to_agent?: string }>('/api/task/run-now', { id: t.id });
      if (apiFailed(r)) {
        setTasks((prev) => prev.map((item) => (item.id === t.id ? { ...item, defer: t.defer } : item)));
        showToast(r.error ?? 'Could not run task now.');
      } else {
        playSound('tap');
        const target = r.to_agent || t.to_agent;
        showToast(target && target !== 'me' ? `Sent to ${ag(target).label} now.` : 'Moved out of idle queue.');
      }
    } catch {
      setTasks((prev) => prev.map((item) => (item.id === t.id ? { ...item, defer: t.defer } : item)));
      showToast('Could not run task now.');
    } finally {
      setRunningNowId(null);
      reload();
    }
  }

  async function toggleDone(t: Task) {
    if (t.id.startsWith('opt-')) return;
    const done = t.state === 'done';
    const prevState = t.state;
    const prevDoneAt = t.done_at;
    const nextState = done ? 'open' : 'done';
    setTasks((prev) =>
      prev.map((item) =>
        item.id === t.id
          ? { ...item, state: nextState, done_at: done ? null : Math.floor(Date.now() / 1000) }
          : item,
      ),
    );
    if (!done) playSound('done');
    const r = await op(done ? 'reopen' : 'close', { id: t.id });
    if (apiFailed(r)) {
      setTasks((prev) =>
        prev.map((item) =>
          item.id === t.id ? { ...item, state: prevState, done_at: prevDoneAt } : item,
        ),
      );
    }
  }

  const commitDelete = async (id: string) => {
    try {
      const r = await api<{ ok?: boolean }>('/api/task/delete', { id });
      onPendingDeleteRef.current?.(id, false);
      if (apiFailed(r)) showToastRef.current(r.error ?? 'That did not go through.');
    } catch {
      onPendingDeleteRef.current?.(id, false);
      showToastRef.current('That did not go through.');
    }
    reloadRef.current();
  };

  function deleteWithUndo(t: Task) {
    undoToastActiveRef.current = false;
    if (pendingDeleteRef.current) {
      clearTimeout(pendingDeleteRef.current.timer);
      const prevId = pendingDeleteRef.current.id;
      pendingDeleteRef.current = null;
      void commitDelete(prevId);
    }
    const snapshot = t;
    onPendingDeleteRef.current?.(t.id, true);
    setTasks((prev) => prev.filter((item) => item.id !== t.id));
    const timer = window.setTimeout(() => {
      undoToastActiveRef.current = false;
      if (pendingDeleteRef.current?.id === t.id) {
        pendingDeleteRef.current = null;
      }
      void commitDelete(t.id);
    }, 4500);
    pendingDeleteRef.current = { id: t.id, timer };
    showToast('Task deleted', {
      label: 'Undo',
      onAction: () => {
        undoToastActiveRef.current = false;
        if (pendingDeleteRef.current?.id === snapshot.id) {
          clearTimeout(pendingDeleteRef.current.timer);
          pendingDeleteRef.current = null;
        }
        onPendingDeleteRef.current?.(snapshot.id, false);
        setTasks((prev) => (prev.some((x) => x.id === snapshot.id) ? prev : [snapshot, ...prev]));
        showToast('Restored task.');
      },
      onReplaced: () => {
        if (pendingDeleteRef.current?.id === snapshot.id) {
          undoToastActiveRef.current = false;
          clearTimeout(pendingDeleteRef.current.timer);
          pendingDeleteRef.current = null;
          void commitDelete(snapshot.id);
        }
      },
    });
    undoToastActiveRef.current = true;
  }

  async function addTask(e: FormEvent) {
    e.preventDefault();
    const clean = title.trim();
    if (!clean) return;
    const tempId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const from = Object.keys(s.usage ?? s.agents)[0] ?? 'me';
    const target = assignee;
    const optimistic: Task = {
      id: tempId,
      to_agent: target,
      creator_agent: from,
      state: 'open',
      claimed_by: null,
      lease_until: 0,
      created_at: Math.floor(Date.now() / 1000),
      done_at: null,
      title: clean,
    };
    setTasks((prev) => [optimistic, ...prev]);
    setTitle('');
    showToast(target === 'me' ? 'Added to your to-dos.' : `Assigned to ${ag(target).label}.`);
    try {
      const r = await api<{ ok?: boolean }>('/api/task/create', { from, to_agent: target, title: clean });
      if (apiFailed(r)) {
        setTasks((prev) => prev.filter((item) => item.id !== tempId));
        setTitle((cur) => cur || clean);
        showToast(r.error ?? 'That did not go through.');
      }
    } catch {
      setTasks((prev) => prev.filter((item) => item.id !== tempId));
      setTitle((cur) => cur || clean);
      showToast('That did not go through.');
    }
    reload();
  }

  function startEdit(t: Task) {
    cancelEditRef.current = false;
    renameCommittedRef.current = false;
    setEdit(t.id);
    setVal(t.title ?? '');
  }

  async function commitRename(t: Task) {
    if (cancelEditRef.current) {
      cancelEditRef.current = false;
      setEdit(null);
      return;
    }
    if (renameCommittedRef.current) return;
    renameCommittedRef.current = true;
    const next = val.trim();
    setEdit(null);
    if (!next || next === (t.title ?? '').trim()) return;
    const prevTitle = t.title;
    setTasks((prev) => prev.map((item) => (item.id === t.id ? { ...item, title: next } : item)));
    const r = await op('rename', { id: t.id, title: next });
    if (apiFailed(r)) {
      setTasks((prev) =>
        prev.map((item) => (item.id === t.id ? { ...item, title: prevTitle } : item)),
      );
    }
  }

  const filtered = tasks.filter((t) =>
    filter === 'all' ? true : filter === 'me' ? t.to_agent === 'me' : t.to_agent !== 'me',
  );
  const sortList = (list: Task[]) =>
    [...list].sort((a, b) => {
      if (sortBy === 'assignee') {
        const cmp = ag(a.to_agent).label.localeCompare(ag(b.to_agent).label);
        if (cmp !== 0) return cmp;
      } else if (sortBy === 'status') {
        const rank = (t: Task) => (t.state === 'claimed' ? 0 : t.to_agent === 'me' ? 1 : 2);
        const diff = rank(a) - rank(b);
        if (diff !== 0) return diff;
      }
      return (b.created_at || 0) - (a.created_at || 0);
    });
  const activeTasks = sortList(filtered.filter((t) => t.state !== 'done'));
  const doneTasks = [...filtered.filter((t) => t.state === 'done')].sort(
    (a, b) => (b.done_at || b.created_at || 0) - (a.done_at || a.created_at || 0),
  );

  const renderTask = (t: Task) => {
    const done = t.state === 'done';
    const isOptimistic = t.id.startsWith('opt-');
    // Set by the daemon's task list for a send that was not confirmed and that nothing retries
    // automatically (a failed Run now, or the idle queue after its last try). Run now stays offered.
    // sends_as: renamed after a send that may have been accepted. That send is retried under its old
    // title (so it cannot arrive twice); the new title applies once it is confirmed and the task is run again.
    const sendState = t as Task & { delivery?: string; last_error?: string; sends_as?: string };
    const unconfirmed = sendState.delivery === 'unconfirmed';
    const unconfirmedTitle =
      'Delivery was not confirmed, and it is not retried automatically.' +
      (sendState.last_error ? ` Last error: ${sendState.last_error}` : '');
    return (
      <li key={t.id} className={done ? 'done' : t.state === 'claimed' ? 'claimed' : ''}>
        <button
          type="button"
          className="check"
          role="checkbox"
          aria-checked={done}
          aria-label={done ? 'Mark not done' : 'Mark done'}
          title={done ? 'Reopen task' : 'Mark done'}
          disabled={isOptimistic}
          onClick={() => toggleDone(t)}
        >
          {done && <Check size={12} strokeWidth={2.5} aria-hidden />}
        </button>
        <div className="tb">
          {edit === t.id ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void commitRename(t);
              }}
            >
              <input
                autoFocus
                value={val}
                onChange={(e) => setVal(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    cancelEditRef.current = true;
                    setEdit(null);
                  }
                }}
                onBlur={() => void commitRename(t)}
                aria-label="Task title"
              />
            </form>
          ) : (
            <strong
              onDoubleClick={() => {
                if (isOptimistic) return;
                startEdit(t);
              }}
            >
              {t.title ?? `Task from ${ag(t.creator_agent).label}`}
            </strong>
          )}
          <span>
            {t.to_agent === 'me' && t.creator_agent === 'me' ? (
              done
                ? `Done ${t.done_at ? ago(t.done_at * 1000) + ' ago' : ''}`
                : 'Personal'
            ) : t.creator_agent === 'me' ? (
              <>
                <Mark name={t.to_agent} size={15} /> {ag(t.to_agent).label} ·{' '}
                {t.state === 'claimed'
                  ? 'working on it'
                  : done
                    ? `done ${t.done_at ? ago(t.done_at * 1000) + ' ago' : ''}`
                    : 'open'}
              </>
            ) : (
              <>
                <Mark name={t.creator_agent} size={15} /> → <Mark name={t.to_agent} size={15} />{' '}
                {t.to_agent === 'me' && !done
                  ? 'for you'
                  : t.state === 'claimed'
                    ? `${ag(t.claimed_by ?? '').label} is on it`
                    : done
                      ? `done ${t.done_at ? ago(t.done_at * 1000) + ' ago' : ''}`
                      : 'open'}
              </>
            )}
            {t.defer === 'idle' && !done && (unconfirmed ? (
              <span className="task-idle-badge" title={unconfirmedTitle}>
                Not confirmed — Run now to retry
              </span>
            ) : (
              <span className="task-idle-badge" title="Queued to run automatically when Mac is idle on AC power">
                <Clock size={10} aria-hidden />
                Runs when idle
              </span>
            ))}
            {sendState.sends_as && !done && (
              <span
                className="task-idle-badge"
                title="An earlier send may already have arrived, so it is retried with its original title to avoid a duplicate. The new title applies when you run the task again after it is confirmed."
              >
                Sends as “{sendState.sends_as}”
              </span>
            )}
          </span>
        </div>
        {t.defer === 'idle' && !done && (
          <button
            type="button"
            className="task-run-now"
            disabled={isOptimistic || runningNowId === t.id}
            onClick={() => void runTaskNow(t)}
            title={unconfirmed ? 'Send it again now' : 'Dispatch immediately instead of waiting for idle'}
          >
            <Play size={11} aria-hidden />
            <span>{runningNowId === t.id ? 'Running…' : 'Run now'}</span>
          </button>
        )}
        <div className="tact">
          <button
            type="button"
            aria-label="Edit task"
            title="Edit"
            disabled={isOptimistic}
            onClick={() => startEdit(t)}
          >
            <Pencil size={13} aria-hidden />
          </button>
          <button
            type="button"
            className="danger"
            aria-label="Delete task"
            title="Delete"
            disabled={isOptimistic}
            onClick={() => deleteWithUndo(t)}
          >
            <Trash2 size={13} aria-hidden />
          </button>
        </div>
      </li>
    );
  };

  return (
    <>
      <form className="task-add" onSubmit={addTask}>
        <input
          aria-label="New task or to-do"
          placeholder="Add a to-do or assign a task…"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <SelectMenu
          ariaLabel="Assign to"
          value={assignee}
          options={assigneeOptions}
          onChange={setAssignee}
          align="right"
        />
        <Button size="sm" variant="primary" type="submit">
          Add
        </Button>
      </form>
      {tasks.length === 0 ? (
        <div className="empty">
          <p>No tasks yet. Add a personal to-do above, or let your agents hand each other work.</p>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'center', marginTop: 10 }}>
            {starters.map((st) => (
              <Button
                key={st.text}
                size="sm"
                variant="secondary"
                type="button"
                onClick={() => {
                  setTitle(st.text);
                  setAssignee(st.assignee);
                }}
              >
                {st.text}
              </Button>
            ))}
          </div>
        </div>
      ) : (
        <>
          <div className="task-bar">
            <div className="seg" role="group" aria-label="Filter tasks">
              {(
                [
                  ['all', 'All'],
                  ['me', 'Mine'],
                  ['agents', 'Agents'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  className={filter === k ? 'on' : ''}
                  onClick={() => setFilter(k)}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <div className="task-controls">
              <span className="task-meta">
                {activeTasks.length} open{doneTasks.length > 0 ? ` · ${doneTasks.length} done` : ''}
              </span>
              <SelectMenu
                ariaLabel="Sort tasks"
                value={sortBy}
                options={sortOptions}
                onChange={setSortBy}
                align="right"
                prefix="Sort: "
              />
            </div>
          </div>
          {activeTasks.length === 0 ? (
            <p className="empty">
              {doneTasks.length > 0
                ? 'All caught up — everything in this view is done.'
                : 'Nothing open in this filter.'}
            </p>
          ) : (
            <ul className="tasks">{activeTasks.slice(0, 60).map(renderTask)}</ul>
          )}
          {doneTasks.length > 0 && (
            <div className="done-section">
              <button
                type="button"
                className="done-toggle"
                aria-expanded={showDone}
                onClick={() => setShowDone((v) => !v)}
              >
                <ChevronRight size={14} className={showDone ? 'open' : ''} aria-hidden />
                <span>Completed</span>
                <em>{doneTasks.length}</em>
              </button>
              {showDone && <ul className="tasks done-list">{doneTasks.slice(0, 40).map(renderTask)}</ul>}
            </div>
          )}
        </>
      )}
    </>
  );
}
