// Agnostic Recipes & 100–200+ Skill Index Loader for the MIM Outer Project Harness.
// Zero *Sync() calls — pure node:fs/promises with mtime-aware caching.
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import timers from 'node:timers/promises';

export const STARTER_RECIPES = {
  'adversarial-review.md': `---
id: adversarial-review
title: Adversarial Review
summary: Builder implements in an isolated worktree; a different-family Reviewer critiques; Jev filters style nits and loops up to 2 silent cycles.
roles: [builder, reviewer]
cross_model_review: auto
max_silent_loops: 2
escalation_gates: [design_fork, irreversible_action, ready_to_apply]
---

# Adversarial Review

1. Primary builder executes the scoped goal inside an isolated shadow worktree using the project's Working Rules and attached skills.
2. A different model family reviews the resulting git diff for correctness bugs, security regressions, or design forks.
3. Jev filters out cosmetic style nits. Real bugs silently loop back to the builder (up to 2 cycles) before escalating to Needs Me.
`,
  'superpower-handoff.md': `---
id: superpower-handoff
title: Superpower Handoff
summary: Cloud/X/Web/Browser scout gathers fresh evidence and hands a compact brief to a local builder or writer.
roles: [scout, builder]
cross_model_review: auto
max_silent_loops: 1
escalation_gates: [irreversible_action, ready_to_apply]
---

# Superpower Handoff

1. A cloud or browser-capable scout gathers primary sources and emits a compact structured brief (under 400 tokens).
2. The local Mac builder or writer consumes the brief + PROJECT.md directly inside the target repo or vault.
3. Surfaces a single Needs Me deliverable card with an inline preview once verified.
`,
  'context-isolated-distill.md': `---
id: context-isolated-distill
title: Context-Isolated Distill
summary: Runs noisy deep research or log audits in an isolated worker and writes a crisp 1-page artifact back to PROJECT.md.
roles: [researcher]
cross_model_review: off
max_silent_loops: 1
escalation_gates: [ready_to_apply]
---

# Context-Isolated Distill

1. Keeps messy scraping, log spelunking, and raw transcripts completely isolated from the main project context.
2. Distills findings into a single-page Markdown artifact with cited paths/sources.
3. Updates PROJECT.md silently or presents the rendered doc preview for review.
`,
  'silent-watch.md': `---
id: silent-watch
title: Silent Watch & Escalate
summary: Recurring or event-driven pulse that stays completely silent when green and taps your phone only on an anomaly.
roles: [scout]
cross_model_review: off
max_silent_loops: 1
escalation_gates: [anomaly_detected]
---

# Silent Watch & Escalate

1. Runs on schedule or event trigger against the target check.
2. Evaluates output against the project's alert criteria; logs silently to the run ledger when healthy.
3. Escalates a Needs Me card only when an anomaly or threshold breach occurs.
`,
};

export function parseFrontmatterMd(raw) {
  const text = String(raw || '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text.trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const kv = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const k = kv[1];
    let v = kv[2].trim();
    if (v.startsWith('[') && v.endsWith(']')) {
      meta[k] = v
        .slice(1, -1)
        .split(',')
        .map((x) => x.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
    } else if (/^\d+$/.test(v)) {
      meta[k] = Number(v);
    } else if (v === 'true' || v === 'false') {
      meta[k] = v === 'true';
    } else {
      meta[k] = v.replace(/^['"]|['"]$/g, '');
    }
  }
  return { meta, body: m[2].trim() };
}

export async function ensureStarterRecipes(dir) {
  const rDir = path.join(dir, 'recipes');
  await fsp.mkdir(rDir, { recursive: true });
  for (const [name, content] of Object.entries(STARTER_RECIPES)) {
    const fp = path.join(rDir, name);
    try {
      await fsp.access(fp);
    } catch {
      await fsp.writeFile(fp, content, 'utf8');
    }
  }
  return rDir;
}

async function readRecipesFromDir(dirPath, scope) {
  const out = [];
  let entries = [];
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.md')) continue;
    const fp = path.join(dirPath, e.name);
    try {
      const raw = await fsp.readFile(fp, 'utf8');
      const { meta, body } = parseFrontmatterMd(raw);
      const id = String(meta.id || e.name.replace(/\.md$/i, '')).toLowerCase();
      out.push({
        id,
        title: String(meta.title || id),
        summary: String(meta.summary || body.split('\n')[0] || '').slice(0, 200),
        roles: Array.isArray(meta.roles) ? meta.roles : ['builder'],
        cross_model_review: String(meta.cross_model_review || 'auto'),
        max_silent_loops: Number(meta.max_silent_loops ?? 2),
        escalation_gates: Array.isArray(meta.escalation_gates) ? meta.escalation_gates : ['ready_to_apply'],
        scope,
        path: fp,
        body,
      });
    } catch {}
  }
  return out;
}

export async function loadRecipes(dir, projectDir = null) {
  const globalDir = await ensureStarterRecipes(dir);
  const globalRecipes = await readRecipesFromDir(globalDir, 'global');
  const projectRecipes = projectDir ? await readRecipesFromDir(path.join(projectDir, 'recipes'), 'project') : [];
  const byId = new Map();
  for (const r of globalRecipes) byId.set(r.id, r);
  for (const r of projectRecipes) byId.set(r.id, r);
  return [...byId.values()];
}

export async function saveCustomRecipe(dir, { id, title, summary, roles = ['builder'], cross_model_review = 'auto', body = '' }, projectDir = null) {
  const safeId = String(id || title || 'custom-recipe')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!safeId) throw new Error('Recipe id is required.');
  const targetDir = projectDir ? path.join(projectDir, 'recipes') : path.join(dir, 'recipes');
  await fsp.mkdir(targetDir, { recursive: true });
  const fp = path.join(targetDir, `${safeId}.md`);
  const md = [
    '---',
    `id: ${safeId}`,
    `title: ${String(title || safeId).replace(/\n/g, ' ')}`,
    `summary: ${String(summary || '').replace(/\n/g, ' ')}`,
    `roles: [${roles.join(', ')}]`,
    `cross_model_review: ${cross_model_review}`,
    'max_silent_loops: 2',
    'escalation_gates: [design_fork, irreversible_action, ready_to_apply]',
    '---',
    '',
    String(body || '').trim() || `# ${title || safeId}`,
    '',
  ].join('\n');
  await fsp.writeFile(fp, md, 'utf8');
  return { id: safeId, path: fp };
}

const SKILL_IO_LIMIT = 4;
const skillWaiters = [];
let skillReads = 0;
let skillCache;

async function groupSkillRequests(cache) {
  await timers.setTimeout(4);
  if (skillCache !== cache || skillReads < SKILL_IO_LIMIT) return;

  // Keep grouping while all slots are busy, but reserve a place in the I/O
  // queue after 100 ms even under continuous load. Joins can't reset this.
  await new Promise(resolve => {
    const deadline = setTimeout(resume, 100);
    function resume() {
      clearTimeout(deadline);
      delete cache.resume;
      resolve();
    }
    cache.resume = resume;
  });
}

export async function buildSkillIndex({
  skillDirs = [path.join(os.homedir(), '.agents', 'skills'), path.join(os.homedir(), '.gemini', 'antigravity', 'skills')],
  cacheTtlMs = 30_000,
} = {}) {
  const roots = [...skillDirs];
  const key = JSON.stringify(roots);
  if (cacheTtlMs > 0 && skillCache?.key === key) {
    if (skillCache.pending) {
      skillCache.shared = true;
      return skillCache.pending;
    }
    if (skillCache.items?.length && Date.now() - skillCache.at < cacheTtlMs) return skillCache.items;
  }

  // A later scan replaces this slot, so an older completion cannot overwrite it.
  const overlapping = skillCache?.key === key && skillReads > 0;
  skillCache?.resume?.();
  const cache = skillCache = { key };
  if (!(cacheTtlMs > 0)) return readSkillIndex(roots, cache);
  cache.pending = (overlapping ? groupSkillRequests(cache) : timers.setImmediate()).then(() => {
    // Never attach a new caller to a possibly stalled read.
    delete cache.pending;
    return readSkillIndex(roots, cache);
  });
  return cache.pending;
}

async function readSkillIndex(roots, cache) {
  let complete = true;
  // All overlapping scans share the descriptor limit, including explicit reloads.
  async function read(operation, ...args) {
    if (++skillReads > SKILL_IO_LIMIT) await new Promise(resolve => skillWaiters.push(resolve));
    try {
      return await operation(...args);
    } catch (error) {
      // A manifest can briefly disappear during replacement. Don't retry absent roots.
      const sharedMiss = cache.shared && operation === fsp.readFile && error?.code === 'ENOENT';
      const transient = ['EMFILE', 'ENFILE', 'EIO', 'ETIMEDOUT'].includes(error?.code);
      if (sharedMiss || transient) {
        try { return await operation(...args); } catch (retryError) { error = retryError; }
      }
      // A missing path on retry doesn't establish absence after a transient failure.
      if (transient || (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR')) complete = false;
    } finally {
      skillReads--;
      skillWaiters.shift()?.();
      if (skillReads < SKILL_IO_LIMIT) skillCache?.resume?.();
    }
  }

  const byName = new Map();
  for (const root of roots) {
    const entries = await read(fsp.readdir, root, { withFileTypes: true });
    if (!entries) continue;
    // Leave one slot for another scan even if this directory's reads stall.
    const queue = entries.values();
    await Promise.all(
      Array.from({ length: Math.min(SKILL_IO_LIMIT - 1, entries.length) }, async () => {
        for (const e of queue) {
          if (!e.isDirectory() && !e.isSymbolicLink()) continue;
          const fp = path.join(root, e.name, 'SKILL.md');
          try {
            const raw = await read(fsp.readFile, fp, 'utf8');
            if (raw === undefined) continue;
            const { meta, body } = parseFrontmatterMd(raw);
            const name = String(meta.name || e.name).trim();
            const desc = String(meta.description || '').replace(/\s+/g, ' ').trim();
            if (!name || byName.has(name)) continue;
            byName.set(name, {
              name,
              oneLiner: desc.slice(0, 95) || name,
              description: desc.slice(0, 320),
              excerpt: body.slice(0, 320),
              path: fp,
            });
          } catch { complete = false; }
        }
      })
    );
  }

  const items = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (complete) Object.assign(cache, { at: Date.now(), items });
  return items;
}
