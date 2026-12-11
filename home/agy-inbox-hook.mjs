#!/usr/bin/env node
// Opt-in Antigravity SessionStart / PreInvocation hook for MIM inbox awareness.
// Strictly local, zero-network, zero-dep: reads ~/.aim2/queue/agy/{inbox,tasks}/*.json.
// Exits silently (0 stdout) when nothing is waiting or on mid-turn PreInvocation calls.
import { readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function readQueueDir(dir) {
  let files;
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const items = [];
  for (const f of files.slice(0, 20)) {
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
      if (raw && typeof raw === 'object') items.push(raw);
    } catch {}
  }
  return items;
}

const cleanField = (v, max = 64) => String(v || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);

export function inspectAgyQueue({ dataDir = process.env.AIM_HOME_DIR || path.join(os.homedir(), '.aim2') } = {}) {
  const base = path.join(dataDir, 'queue', 'agy');
  const inbox = readQueueDir(path.join(base, 'inbox')).map((m) => ({
    id: cleanField(m.id, 48),
    from: cleanField(m.from, 48),
  })).filter((m) => m.id);
  const tasks = readQueueDir(path.join(base, 'tasks')).map((t) => ({
    id: cleanField(t.id, 48),
    from: cleanField(t.from, 48),
    title: cleanField(t.title, 80),
  })).filter((t) => t.id);
  return { inbox, tasks };
}

export function formatAgyHookReminder({ inbox = [], tasks = [] } = {}) {
  if (!inbox.length && !tasks.length) return '';
  const parts = [];
  if (inbox.length) {
    const preview = inbox
      .slice(0, 5)
      .map((m) => (m.from ? `${m.id} from ${m.from}` : m.id))
      .join(', ');
    const more = inbox.length > 5 ? ` (+${inbox.length - 5} more)` : '';
    parts.push(`${inbox.length} unread MIM message${inbox.length === 1 ? '' : 's'} (${preview}${more})`);
  }
  if (tasks.length) {
    const preview = tasks
      .slice(0, 5)
      .map((t) => `${t.id}${t.from ? ` from ${t.from}` : ''}${t.title ? `: "${t.title}"` : ''}`)
      .join(', ');
    const more = tasks.length > 5 ? ` (+${tasks.length - 5} more)` : '';
    parts.push(`${tasks.length} waiting MIM task${tasks.length === 1 ? '' : 's'} (${preview}${more})`);
  }
  const actions = [];
  if (inbox.length) actions.push('aim_inbox');
  if (tasks.length) actions.push('aim_tasks');
  return `MIM inbox: ${parts.join('; ')}. Call ${actions.join(' or ')} to inspect and respond.`;
}

export function runAgyInboxHook({ dataDir, hookInput = null } = {}) {
  if (
    hookInput &&
    hookInput.hookEventName === 'PreInvocation' &&
    typeof hookInput.invocationNum === 'number' &&
    hookInput.invocationNum > 0
  ) {
    return null;
  }
  const queue = inspectAgyQueue({ dataDir });
  const text = formatAgyHookReminder(queue);
  if (!text) return null;
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
        },
      },
    ],
  };
}

function readStdinJson() {
  if (process.stdin.isTTY) return null;
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const hookInput = readStdinJson();
  const out = runAgyInboxHook({ hookInput });
  if (out) {
    process.stdout.write(JSON.stringify(out) + '\n');
  }
}
