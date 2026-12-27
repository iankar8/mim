// Outer Long-Running Project Harness for MIM Direction 1.
// Zero *Sync() calls — pure node:fs/promises + async child_process.
// Coordinates first-class local CLIs, 24/7 cloud agents, and v1.5 cloud-sandbox hosts
// with Jev System One reflexes, invisible shadow worktrees, adversarial cross-model review,
// pre-flight rebase checks, rich mobile previews, and ephemeral GPT Realtime tokens.

import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import {
  routeAndPickWorker,
  pickSkillsAndRecipe,
  scoreRelevantFiles,
  needsPlanCard,
  classifySteer,
  triageReviewFindings,
  extractWorkingRules,
  pickReviewerFor,
} from './jev.mjs';
import { loadRecipes, buildSkillIndex, saveCustomRecipe } from './recipes.mjs';
import {
  listProjects,
  readProject,
  projectsRoot,
  updateWorkingRules,
  saveTrackSession,
  getTrackSessions,
  parentOf,
} from './projects.mjs';

export const RUN_STATES = [
  'PLANNING',
  'AWAITING_GO',
  'RUNNING',
  'REVIEWING',
  'NEEDS_ME',
  'DONE',
  'PAUSED',
  'WAITING_FOR_MAC',
  'FAILED',
  'CANCELLED',
];

const DEFAULT_WORKER_CAPS = {
  claude: { transport: 'local-mac', capabilities: ['filesystem', 'git', 'code', 'long-context'] },
  codex: { transport: 'local-mac', capabilities: ['filesystem', 'git', 'code', 'live-steer'] },
  agy: { transport: 'local-mac', capabilities: ['filesystem', 'git', 'code', 'browser', 'live-steer'] },
  opencode: { transport: 'local-mac', capabilities: ['filesystem', 'git', 'code'] },
  grok: { transport: 'cloud-api', capabilities: ['web', 'x-live', '24x7-cloud', 'research'] },
  instinct: { transport: 'cloud-api', capabilities: ['24x7-cloud', 'writing', 'research'] },
  muse: { transport: 'cloud-api', capabilities: ['24x7-cloud', 'research', 'creative'] },
  duet: { transport: 'cloud-api', capabilities: ['24x7-cloud', 'long-context', 'writing'] },
};

function execAsync(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { encoding: 'utf8', timeout: opts.timeout || 15_000, maxBuffer: 4e6, ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
        error: err ? String(err.message || err).slice(0, 200) : null,
      });
    });
  });
}

async function pathExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

export function listWorkers({
  adapters = {},
  statusAgents = {},
  cloudAgents = ['grok', 'instinct', 'muse', 'duet'],
  remoteSandboxes = [],
  macAwake = true,
} = {}) {
  const out = [];
  const seen = new Set();

  for (const id of Object.keys(adapters)) {
    seen.add(id);
    const meta = DEFAULT_WORKER_CAPS[id] || { transport: 'local-mac', capabilities: ['filesystem', 'git', 'code'] };
    const st = statusAgents[id];
    const health = !macAwake
      ? 'mac-asleep'
      : st === 'auth_needed'
      ? 'auth-needed'
      : st === 'cooldown'
      ? 'quota-low'
      : st === 'busy'
      ? 'busy'
      : 'ready';
    out.push({ id, transport: meta.transport, capabilities: meta.capabilities, live_health: health });
  }

  for (const id of cloudAgents) {
    if (seen.has(id)) continue;
    seen.add(id);
    const meta = DEFAULT_WORKER_CAPS[id] || { transport: 'cloud-api', capabilities: ['24x7-cloud'] };
    out.push({ id, transport: meta.transport, capabilities: meta.capabilities, live_health: 'ready' });
  }

  // Phase v1.5 Worker Host contract: remote cloud-sandbox peers
  for (const sb of remoteSandboxes) {
    if (!sb?.id || seen.has(sb.id)) continue;
    seen.add(sb.id);
    out.push({
      id: sb.id,
      transport: 'cloud-sandbox',
      capabilities: sb.capabilities || ['filesystem', 'git', 'code', '24x7-cloud'],
      live_health: sb.live_health || 'ready',
      host_url: sb.host_url || null,
    });
  }

  return out;
}

export function buildTaskPacket({
  runId,
  goal,
  projectSlug,
  projectMdPaths = [],
  cwd,
  recipe,
  skillPaths = [],
  sessionId = null,
  doneCriteria = [],
  workingRules = [],
  budgetGuard = { maxSilentLoops: 2, maxMinutes: 20 },
  steers = [],
}) {
  return {
    run_id: runId,
    project_slug: projectSlug,
    goal: String(goal || ''),
    project_md_paths: projectMdPaths,
    cwd,
    recipe_id: recipe?.id || 'adversarial-review',
    recipe_steps: recipe?.body || '',
    skill_paths: skillPaths,
    session_id: sessionId,
    working_rules: workingRules,
    done_criteria: doneCriteria,
    budget_guard: budgetGuard,
    live_steers: steers,
  };
}

export function buildResultEnvelope(raw = {}) {
  const fullText =
    typeof raw.full_text === 'string' && raw.full_text.trim()
      ? raw.full_text.trim().slice(0, 4000)
      : typeof raw.text === 'string' && raw.text.trim()
        ? raw.text.trim().slice(0, 4000)
        : null;
  const bullets = Array.isArray(raw.summary_bullets)
    ? raw.summary_bullets.slice(0, 3).map((b) => String(b).trim()).filter(Boolean)
    : String(fullText || raw.summary || '')
        .split(/\r?\n/)
        .map((l) => l.replace(/^[-*]\s*/, '').trim())
        .filter(Boolean)
        .slice(0, 3);
  return {
    status: raw.status || 'ok',
    full_text: fullText,
    summary_bullets: bullets.length ? bullets : ['Completed requested step.'],
    artifacts: Array.isArray(raw.artifacts) ? raw.artifacts : [],
    diff_stat: raw.diff_stat || null,
    open_questions: Array.isArray(raw.open_questions) ? raw.open_questions : [],
    confidence: Number(raw.confidence ?? 0.85),
    session_id: raw.session_id || null,
  };
}

// --- Invisible Shadow Worktree Manager (zero git jargon for users) ---
async function ensureMimExcluded(repoDir) {
  const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
  try {
    const cur = await fsp.readFile(excludePath, 'utf8');
    if (!cur.includes('.mim/worktrees/')) {
      await fsp.writeFile(excludePath, cur.trimEnd() + '\n.mim/worktrees/\n', 'utf8');
    }
  } catch {}
}

export async function isGitRepo(dirPath) {
  if (!dirPath || !(await pathExists(dirPath))) return false;
  const r = await execAsync('git', ['-C', dirPath, 'rev-parse', '--is-inside-work-tree']);
  return r.ok && r.stdout === 'true';
}

// `from` ({ baseBranch, commit }) pins the worktree to an earlier attempt's base.
// Without it the worktree starts at the checkout's current HEAD commit.
export async function createShadowWorktree(repoDir, runId, from = null) {
  if (!(await isGitRepo(repoDir))) return { ok: false, reason: 'not_git_repo' };
  await ensureMimExcluded(repoDir);
  const wtBase = path.join(repoDir, '.mim', 'worktrees');
  await fsp.mkdir(wtBase, { recursive: true });
  const wtDir = path.join(wtBase, runId);
  const branch = `mim/${runId}`;
  let baseBranch = from?.baseBranch;
  let baseCommit = from?.commit;
  if (!from) {
    const baseBranchRes = await execAsync('git', ['-C', repoDir, 'rev-parse', '--abbrev-ref', 'HEAD']);
    baseBranch = baseBranchRes.ok && baseBranchRes.stdout && baseBranchRes.stdout !== 'HEAD' ? baseBranchRes.stdout : 'main';
    const head = await execAsync('git', ['-C', repoDir, 'rev-parse', '--verify', '-q', 'HEAD^{commit}']);
    baseCommit = head.ok && head.stdout ? head.stdout : undefined;
  }
  const add = await execAsync('git', ['-C', repoDir, 'worktree', 'add', '-b', branch, wtDir, baseCommit || 'HEAD']);
  if (!add.ok) return { ok: false, reason: add.stderr || add.error || 'worktree_add_failed' };
  return { ok: true, repoDir, worktreeDir: wtDir, branch, baseBranch, baseCommit };
}

export async function preflightRebaseCheck(repoDir, worktreeDir, branch, baseBranch = 'main') {
  if (!repoDir || !worktreeDir || !(await pathExists(worktreeDir))) {
    return { clean: true, rebased: false, files: [], diffStat: '', patchPreview: '' };
  }
  // Auto-commit any uncommitted edits inside the shadow worktree so rebase/diff work cleanly
  const st = await execAsync('git', ['-C', worktreeDir, 'status', '--porcelain']);
  if (st.ok && st.stdout) {
    await execAsync('git', ['-C', worktreeDir, 'add', '-A']);
    await execAsync('git', [
      '-C',
      worktreeDir,
      '-c',
      'user.name=MIM Harness',
      '-c',
      'user.email=harness@mim.local',
      'commit',
      '-m',
      `mim(${branch}): shadow run changes`,
    ]);
  }

  // Check if baseBranch moved ahead of our worktree branch; if so, auto-rebase cleanly before tapping phone
  const behind = await execAsync('git', ['-C', worktreeDir, 'rev-list', '--count', `${branch}..${baseBranch}`]);
  let rebased = false;
  let conflict = false;
  if (behind.ok && Number(behind.stdout) > 0) {
    const rb = await execAsync('git', ['-C', worktreeDir, 'rebase', baseBranch]);
    if (rb.ok) {
      rebased = true;
    } else {
      conflict = true;
      await execAsync('git', ['-C', worktreeDir, 'rebase', '--abort']);
    }
  }

  const stat = await execAsync('git', ['-C', worktreeDir, 'diff', '--stat', `${baseBranch}..${branch}`]);
  const numstat = await execAsync('git', ['-C', worktreeDir, 'diff', '--numstat', `${baseBranch}..${branch}`]);
  const patch = await execAsync('git', ['-C', worktreeDir, 'diff', `${baseBranch}..${branch}`]);

  const files = numstat.ok && numstat.stdout
    ? numstat.stdout.split('\n').map((line) => {
        const [added, removed, file] = line.split('\t');
        return { file, added: Number(added) || 0, removed: Number(removed) || 0 };
      })
    : [];

  return {
    clean: !conflict,
    rebased,
    conflict,
    files,
    diffStat: stat.ok ? stat.stdout : '',
    patchPreview: patch.ok ? patch.stdout.slice(0, 6000) : '',
  };
}

// Phone Apply can be replayed after a restart. Record the exact commit
// before touching the base checkout, and never force-remove later edits.
async function applyPhoneWorktree({ repoDir, worktreeDir, branch, baseBranch }, prepare, active) {
  const git = (dir, ...args) => execAsync('git', ['-C', dir, ...args]);
  const onBranch = async (dir, name) => {
    const ref = await git(dir, 'symbolic-ref', '-q', 'HEAD');
    return ref.ok && ref.stdout === 'refs/heads/' + name;
  };
  const clean = async () => {
    const status = await git(worktreeDir, 'status', '--porcelain', '--untracked-files=normal');
    return status.ok && !status.stdout;
  };
  const reject = { ok: false, error: 'Cannot verify the worktree and base branch. Check them on the Mac before applying.' };
  if (!await onBranch(worktreeDir, branch) || !await onBranch(repoDir, baseBranch)) return reject;
  const pre = await preflightRebaseCheck(repoDir, worktreeDir, branch, baseBranch);
  // A rejected auto-commit can leave staged edits and an empty diff.
  const head = await git(repoDir, 'rev-parse', '--verify', 'refs/heads/' + branch);
  if (!pre.clean || !head.ok || !await clean()) return reject;
  await prepare(head.stdout);
  // The store can be slow. Recheck the checkout and the exact work just saved.
  const tip = await git(worktreeDir, 'rev-parse', '--verify', 'HEAD');
  if (!tip.ok || tip.stdout !== head.stdout || !await onBranch(worktreeDir, branch) ||
      !await clean() || !await onBranch(repoDir, baseBranch) || !active()) return reject;
  const merge = await git(repoDir, 'merge', '--ff-only', head.stdout);
  if (!merge.ok) return { ok: false, error: 'Could not fast-forward the base branch. Check the work on the Mac.' };
  const confirmed = await git(repoDir, 'merge-base', '--is-ancestor', head.stdout, 'refs/heads/' + baseBranch);
  if (!confirmed.ok) throw new Error('Cannot confirm Apply. Inspect the base branch on the Mac.');
  const removed = await git(repoDir, 'worktree', 'remove', worktreeDir);
  if (removed.ok) await git(repoDir, 'branch', '-d', branch);
  return { ok: true, branch: baseBranch, appliedFiles: pre.files, rebased: pre.rebased,
    ...(!removed.ok && { message: 'Applied the recorded commit. Review remaining worktree files on the Mac.' }) };
}

export async function applyShadowWorktree(repoDir, worktreeDir, branch, baseBranch = 'main') {
  const pre = await preflightRebaseCheck(repoDir, worktreeDir, branch, baseBranch);
  if (!pre.clean) {
    return { ok: false, error: 'Shadow branch conflicts with recent edits on main; open on Mac to resolve cleanly.' };
  }
  if (!pre.files.length) {
    await discardShadowWorktree(repoDir, worktreeDir, branch);
    return { ok: true, appliedFiles: [], message: 'No file changes to merge.' };
  }
  // Ensure base repo working tree has no conflicting tracked changes
  const curBranch = await execAsync('git', ['-C', repoDir, 'rev-parse', '--abbrev-ref', 'HEAD']);
  const merge = await execAsync('git', ['-C', repoDir, 'merge', '--ff-only', branch]);
  if (!merge.ok) {
    // Fallback to clean no-edit merge commit
    const m2 = await execAsync('git', [
      '-C',
      repoDir,
      '-c',
      'user.name=MIM Harness',
      '-c',
      'user.email=harness@mim.local',
      'merge',
      '--no-edit',
      branch,
    ]);
    if (!m2.ok) {
      await execAsync('git', ['-C', repoDir, 'merge', '--abort']);
      return { ok: false, error: m2.stderr || 'Merge failed; working tree untouched.' };
    }
  }
  await discardShadowWorktree(repoDir, worktreeDir, branch);
  return {
    ok: true,
    branch: curBranch.ok ? curBranch.stdout : baseBranch,
    appliedFiles: pre.files,
    rebased: pre.rebased,
  };
}

export async function discardShadowWorktree(repoDir, worktreeDir, branch) {
  if (repoDir && worktreeDir) {
    await execAsync('git', ['-C', repoDir, 'worktree', 'remove', '--force', worktreeDir]);
    await fsp.rm(worktreeDir, { recursive: true, force: true }).catch(() => {});
  }
  if (repoDir && branch) {
    await execAsync('git', ['-C', repoDir, 'branch', '-D', branch]);
  }
}

async function listCompactFolderTree(repoDir, maxFiles = 40) {
  if (!repoDir || !(await pathExists(repoDir))) return [];
  if (await isGitRepo(repoDir)) {
    const r = await execAsync('git', ['-C', repoDir, 'ls-files']);
    if (r.ok && r.stdout) {
      return r.stdout
        .split('\n')
        .filter((f) => f && !/^(node_modules|dist|\.git|\.mim)\//.test(f))
        .slice(0, maxFiles);
    }
  }
  try {
    const entries = await fsp.readdir(repoDir, { withFileTypes: true });
    return entries
      .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .slice(0, maxFiles);
  } catch {
    return [];
  }
}

async function readRecentGitLog(repoDir) {
  if (!(await isGitRepo(repoDir))) return '';
  const r = await execAsync('git', ['-C', repoDir, 'log', '-n', '8', '--oneline']);
  return r.ok ? r.stdout : '';
}

export async function mintRealtimeToken({
  apiKey = process.env.OPENAI_API_KEY || '',
  model = process.env.MIM_REALTIME_MODEL || 'gpt-4o-realtime-preview',
  voice = process.env.MIM_REALTIME_VOICE || 'verse',
  instructions = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey) {
    return {
      ok: false,
      error: 'OPENAI_API_KEY not configured on Mac daemon (set in env or ~/.aim2 secret store).',
    };
  }
  const res = await fetchImpl('https://api.openai.com/v1/realtime/sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      voice,
      modalities: ['audio', 'text'],
      instructions:
        instructions ||
        'You are the voice interface for MIM Projects. Keep replies under 2 concise sentences, never block on tool calls, and let the user steer runs naturally.',
    }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    return { ok: false, status: res.status, error: `OpenAI Realtime token error (${res.status}): ${txt.slice(0, 140)}` };
  }
  const data = await res.json();
  return {
    ok: true,
    client_secret: data?.client_secret?.value || null,
    expires_at: data?.client_secret?.expires_at || Math.floor(Date.now() / 1000) + 60,
    model: data?.model || model,
    voice: data?.voice || voice,
  };
}

export function buildNativeDeepLink({ agent = 'claude', sessionId = null, cwd = null, tmuxSession = null } = {}) {
  const b = String(agent || 'claude').toLowerCase();
  const cdPart = cwd ? `cd ${JSON.stringify(cwd)} && ` : '';
  if (tmuxSession) {
    return {
      agent: b,
      kind: 'tmux',
      command: `tmux attach -t ${JSON.stringify(tmuxSession)} || (${cdPart}tmux new -s ${JSON.stringify(tmuxSession)})`,
    };
  }
  if (b === 'claude') {
    return {
      agent: 'claude',
      kind: 'cli',
      command: `${cdPart}${sessionId ? `claude --resume ${JSON.stringify(sessionId)}` : 'claude'}`,
    };
  }
  if (b === 'codex') {
    return {
      agent: 'codex',
      kind: 'cli',
      command: `${cdPart}${sessionId ? `codex resume ${JSON.stringify(sessionId)}` : 'codex'}`,
    };
  }
  if (b === 'agy') {
    return {
      agent: 'agy',
      kind: 'cli',
      command: `${cdPart}${sessionId ? `agy --resume ${JSON.stringify(sessionId)}` : 'agy'}`,
    };
  }
  if (b === 'opencode') {
    return {
      agent: 'opencode',
      kind: 'cli',
      command: `${cdPart}opencode`,
    };
  }
  return {
    agent: b,
    kind: 'url',
    url: b === 'grok' ? 'https://grok.com' : null,
    command: `${cdPart}echo "Open ${b} natively"`,
  };
}

export function createHarness({
  dir,
  adapters = {},
  getStatusAgents = () => ({}),
  getSecret = () => null,
  getHandle = () => 'ian',
  isOnAcPower = async () => true,
  onEvent = () => {},
  executeWorker = null,
  fetchImpl = globalThis.fetch,
  skillDirs,
  log = () => {},
} = {}) {
  const runs = new Map();
  const activeFolderLocks = new Map(); // normalized folder -> runId
  // `${runId}#${gen}` -> { wt } while a go() owns that attempt (creating or using its worktree).
  const liveAttempts = new Map();
  const attemptKey = (run, gen) => `${run.id}#${gen}`;
  const worktreeInUse = (run, wt) => liveAttempts.get(attemptKey(run, wt.gen || 0))?.wt === wt;
  // The run's current attempt still has a worker (or is still creating its worktree).
  // NEEDS_ME means that attempt's work is finished, even if its go() is still wrapping up.
  const attemptBusy = (run) =>
    ['RUNNING', 'REVIEWING'].includes(run.status) ||
    (run.status !== 'NEEDS_ME' && liveAttempts.has(attemptKey(run, run.gen || 0)));
  let hostAwake = true;
  let caffeinateProc = null;

  const runsDir = path.join(dir, 'harness-runs');

  function getJevKey() {
    return process.env.TYPESAFE_API_KEY || getSecret('typesafe_api_key') || '';
  }

  function getOpenAiKey() {
    return process.env.OPENAI_API_KEY || getSecret('openai_api_key') || '';
  }

  // The phone's sealed command is also its run's identity. Never truncate
  // the only receipt. Publish complete files, exclusively on first acceptance.
  const runWrites = new WeakMap();
  const applying = new WeakSet();
  const queueing = new WeakSet();
  const folderWaiters = new Map(); // folder -> runs in Go order, independent of startup scan order
  const attempts = new WeakMap();
  const executing = run => run && attempts.get(run)?.gen === (run.gen || 0);
  const hasReceipt = run => run.phone_go?.length || run.phone_actions?.length || run.phone_apply || run.id.startsWith('run_phone_');
  const storageError = () => Object.assign(new Error('Cannot save phone run. Retrying.'), { code: 'PHONE_STORAGE' });

  async function writePhoneRun(run, claim = false) {
    const file = path.join(runsDir, run.id + '.json');
    const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
    let published = false;
    try {
      const write = () => fsp.writeFile(temp, JSON.stringify(run, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      // A phone can cancel a Mac plan before the first run file exists.
      try { await write(); }
      catch (err) {
        if (err.code !== 'ENOENT') throw err;
        await fsp.mkdir(runsDir, { recursive: true });
        await write();
      }
      if (claim) await fsp.link(temp, file);
      else await fsp.rename(temp, file);
      published = true;
    } finally {
      if (claim || !published) await fsp.unlink(temp).catch(() => {});
    }
  }

  function restoreRun(run) {
    if (runs.has(run.id)) return runs.get(run.id);
    // Folder leases and queue order belong to one live daemon only.
    if (run.status === 'PAUSED' || run.status === 'WAITING_FOR_MAC') {
      run.queued_behind_run_id = null;
      if (!run.interrupted && (hasReceipt(run) || run.source === 'phone')) {
        run.status = 'PAUSED';
        run.error = 'The previous queue ended. Check the work and send a fresh Go to resume.';
      } else if (run.status === 'WAITING_FOR_MAC') {
        enqueue(run);
      }
    }
    // A saved worker state is not proof that a worker is still alive.
    if (['PLANNING', 'RUNNING', 'REVIEWING'].includes(run.status)) {
      run.interrupted = !!(hasReceipt(run) || run.source === 'phone');
      run.error = 'Cannot verify the previous ' + run.status + ' session. Check the work before ' +
        (run.interrupted ? 'submitting a new request.' : 'using Go to resume.');
      run.status = 'PAUSED';
      run.queued_behind_run_id = null;
      if (run.interrupted) log({ outcome: 'phone_run_interrupted', run_id: run.id });
    }
    runs.set(run.id, run);
    return run;
  }

  async function persistRun(run, required = false, pending = null) {
    // A phone action can arrive during the first Mac save. Queue both
    // writers together so a stale Mac write cannot erase a newer receipt.
    const durable = !!(hasReceipt(run) || pending);
    const prev = runWrites.get(run) || Promise.resolve();
    const write = prev.then(async () => {
      if (durable) return writePhoneRun(pending ? { ...run, ...pending } : run);
      await fsp.mkdir(runsDir, { recursive: true });
      await fsp.writeFile(path.join(runsDir, `${run.id}.json`), JSON.stringify(run, null, 2) + '\n', 'utf8');
    });
    const settled = write.catch(() => {
      if (durable) log({ outcome: 'phone_run_update_failed', run_id: run.id });
    });
    runWrites.set(run, settled);
    return required && durable ? write : settled;
  }

  async function loadPersistedRuns() {
    try {
      const files = await fsp.readdir(runsDir);
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        try {
          const run = JSON.parse(await fsp.readFile(path.join(runsDir, f), 'utf8'));
          if (typeof run?.id === 'string' && run.id) restoreRun(run);
        } catch {}
      }
    } catch {}
  }

  function emit(type, payload) {
    try {
      onEvent({ type, ...payload, at: Date.now() });
    } catch {}
  }

  async function updateSleepAssertion() {
    const hasActive = [...runs.values()].some((r) => r.status === 'RUNNING' || r.status === 'REVIEWING');
    if (hasActive && process.platform === 'darwin') {
      if (!caffeinateProc && (await isOnAcPower())) {
        try {
          caffeinateProc = spawn('caffeinate', ['-is'], { stdio: 'ignore' });
          caffeinateProc.unref?.();
          caffeinateProc.on('exit', () => {
            caffeinateProc = null;
          });
        } catch {}
      }
    } else if (!hasActive && caffeinateProc) {
      try {
        caffeinateProc.kill();
      } catch {}
      caffeinateProc = null;
    }
  }

  async function pingNtfy(title, body) {
    try {
      const topic = (await fsp.readFile(path.join(dir, 'ntfy-topic'), 'utf8')).trim();
      if (!topic || typeof fetchImpl !== 'function') return;
      await fetchImpl(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST',
        headers: { Title: String(title || 'MIM · Needs Me').slice(0, 100), Priority: 'default' },
        body: String(body || '').slice(0, 350),
      }).catch(() => {});
    } catch {}
  }

  function setHostAwake(awake) {
    hostAwake = !!awake;
    emit('host.status', {
      awake: hostAwake,
      workers: listWorkers({ adapters, statusAgents: getStatusAgents(), macAwake: hostAwake }),
    });
    if (hostAwake) {
      for (const key of folderWaiters.keys()) drainFolder(key);
    }
  }

  function lockKeyForRun(run) {
    const repo = run.cwd || run.project_slug || 'default';
    return path.resolve(repo);
  }

  // Sleep and folder contention share one queue. Moving work between two
  // queues on wake would lose the original Go order.
  function enqueue(run) {
    const key = lockKeyForRun(run);
    if (!folderWaiters.has(key)) folderWaiters.set(key, new Set());
    folderWaiters.get(key).add(run);
  }

  function releaseFolderLock(run) {
    if (run.status === 'CANCELLED' && executing(run)) return;
    const key = lockKeyForRun(run);
    if (activeFolderLocks.get(key) === run.id) activeFolderLocks.delete(key);
    folderWaiters.get(key)?.delete(run);
    run.queued_behind_run_id = null;
    drainFolder(key);
  }

  function drainFolder(key) {
    const waiting = folderWaiters.get(key);
    if (!waiting) return;
    for (const next of waiting) {
      const owner = activeFolderLocks.get(key);
      if (!hostAwake || owner) {
        next.queued_behind_run_id = next.status === 'PAUSED' ? owner || null : null;
        continue;
      }
      if (queueing.has(next)) break; // saveStart rechecks the lock when it settles
      waiting.delete(next);
      next.queued_behind_run_id = null;
      if (next.status === 'PAUSED' || next.status === 'WAITING_FOR_MAC') go(next.id, { review: next.review_mode }).catch(() => {});
    }
    if (!waiting.size) folderWaiters.delete(key);
  }

  async function defaultExecuteWorker(workerId, packet) {
    const ad = adapters[workerId];
    if (ad && typeof ad.run === 'function') {
      const prompt =
        packet.project_slug === 'direct'
          ? [
              packet.goal,
              packet.live_steers?.length ? `Follow-up notes:\n- ${packet.live_steers.join('\n- ')}` : '',
            ]
              .filter(Boolean)
              .join('\n\n')
          : [
              `Project: ${packet.project_slug}`,
              `Goal: ${packet.goal}`,
              packet.working_rules?.length ? `Working Rules:\n- ${packet.working_rules.join('\n- ')}` : '',
              packet.skill_paths?.length ? `Attached Skills: ${packet.skill_paths.join(', ')}` : '',
              packet.live_steers?.length ? `Live Steer Notes:\n- ${packet.live_steers.join('\n- ')}` : '',
            ]
              .filter(Boolean)
              .join('\n\n');
      const handle = String(getHandle?.() || 'ian').trim() || 'ian';
      const res = await ad.run({
        id: `${packet.run_id}_${Date.now().toString(36)}`,
        own: true,
        from: { handle, agent: 'me' },
        text: prompt,
        workdir: packet.cwd || undefined,
        sessionId: packet.session_id || undefined,
      });
      const text = typeof res === 'string' ? res : res?.text || res?.output || 'Completed run.';
      return buildResultEnvelope({ text, session_id: res?.sessionId || ad.lastSessionId || packet.session_id || null });
    }
    return buildResultEnvelope({
      status: 'ok',
      summary_bullets: [
        `Executed "${packet.goal.slice(0, 90)}" via ${workerId}`,
        `Scoped to ${packet.project_slug} (${packet.recipe_id})`,
      ],
    });
  }

  // A planner result that arrives after a cancel or a newer pivot must not touch the run.
  async function planRunAsync(run, gen = run.gen || 0, onPlanned = null) {
    const t0 = performance.now();
    const stale = () => run.status === 'CANCELLED' || (run.gen || 0) !== gen;
    if (stale()) return run;
    // Ultra-fast direct path (zero Project/Skill/Worktree overhead; defaults Auto -> claude)
    if (run.force_plan_card === false && !run.requested_project) {
      const reqW = run.requested_worker && run.requested_worker !== 'auto' ? run.requested_worker : null;
      const picked =
        (reqW && adapters[reqW] ? reqW : null) ||
        (adapters.claude ? 'claude' : Object.keys(adapters)[0] || 'claude');
      run.project_slug = 'direct';
      run.project_title = 'Direct';
      run.cwd = null;
      run.worktree_mode = 'direct';
      run.builder = picked;
      run.reviewer = null;
      run.recipe = 'direct';
      run.recipe_title = 'Direct';
      run.review_mode = 'off';
      run.max_silent_loops = 1;
      run.skills = [];
      run.grounded_files = [];
      run.working_rules = [];
      run.jev_ms = Math.max(1, Math.round(performance.now() - t0));
      run.jev_source = 'direct';
      // An automatic launch must never advertise a second Go opportunity.
      run.status = hasReceipt(run) ? 'PLANNING' : 'AWAITING_GO';
      await persistRun(run);
      if (stale()) return run;
      onPlanned?.();
      await go(run.id, { review: 'off' });
      return run;
    }

    const apiKey = getJevKey();
    const allProjects = listProjects(dir, { status: 'active' });
    const workers = listWorkers({ adapters, statusAgents: getStatusAgents(), macAwake: hostAwake });
    const route = await routeAndPickWorker({
      goal: run.goal,
      projects: allProjects,
      workers,
      requestedProject: run.requested_project,
      requestedWorker: run.requested_worker,
      apiKey,
      fetchImpl,
    });

    const slug = route.project || run.requested_project || allProjects[0]?.slug || 'default';
    let projDetail = null;
    try {
      projDetail = await readProject(dir, slug, { includeParent: true, includeChildren: false });
    } catch {}

    const repoDir = projDetail?.meta?.repos?.[0] || null;
    const expandedRepo = repoDir ? repoDir.replace(/^~(?=\/|$)/, os.homedir()) : null;
    const projectDirPath = path.join(projectsRoot(dir), slug);
    const recipes = await loadRecipes(dir, projectDirPath);
    const skillIndex = await buildSkillIndex(skillDirs ? { skillDirs } : {});

    const [skillPick, folderTree, recentGitLog, gate] = await Promise.all([
      pickSkillsAndRecipe({
        goal: run.goal,
        skillIndex,
        recipes,
        requestedRecipe: run.requested_recipe,
        apiKey,
        fetchImpl,
      }),
      listCompactFolderTree(expandedRepo, 24),
      readRecentGitLog(expandedRepo),
      needsPlanCard({ goal: run.goal, apiKey, fetchImpl }),
    ]);

    const fileScore = await scoreRelevantFiles({
      goal: run.goal,
      projectMd: projDetail?.body || '',
      folderTree,
      recentGitLog,
      apiKey,
      fetchImpl,
    });

    if (run.status === 'CANCELLED') return run;
    const chosenRecipe = recipes.find((r) => r.id === skillPick.recipe) || recipes[0] || { id: 'adversarial-review', title: 'Adversarial Review', cross_model_review: 'auto', max_silent_loops: 2 };
    const matchedSkills = skillIndex.filter((s) => skillPick.skills.includes(s.name));
    const sessions = projDetail ? getTrackSessions(dir, slug) : {};
    if (stale()) return run;

    const bullets = [];
    if (fileScore.files.length) {
      bullets.push(`Inspect & update ${fileScore.files.slice(0, 2).join(', ')} in ${slug}`);
    } else {
      bullets.push(`Execute "${run.goal.slice(0, 96)}" scoped to ${slug}`);
    }
    bullets.push(
      chosenRecipe.cross_model_review !== 'off' && route.reviewer
        ? `Run ${route.builder} → adversarial review via ${route.reviewer} (Jev nit-filter on)`
        : `Run via ${route.builder} using ${chosenRecipe.title}`
    );
    bullets.push(
      expandedRepo && (projDetail?.meta?.worktree_mode || 'isolated') === 'isolated'
        ? 'Execute in invisible shadow worktree, pre-flight rebase, stop before Apply'
        : 'Produce compact deliverable preview and stop before external actions'
    );

    run.project_slug = slug;
    run.project_title = projDetail?.meta?.title || slug;
    run.emblem_shape = projDetail?.meta?.emblem_shape || 'heart';
    run.emblem_color = projDetail?.meta?.emblem_color || '#F97316';
    run.cwd = expandedRepo;
    run.worktree_mode = projDetail?.meta?.worktree_mode || 'isolated';
    run.builder = route.builder;
    run.reviewer = route.reviewer;
    run.recipe = chosenRecipe.id;
    run.recipe_title = chosenRecipe.title;
    run.review_mode = chosenRecipe.cross_model_review === 'off' ? 'off' : 'auto';
    run.max_silent_loops = chosenRecipe.max_silent_loops || 2;
    run.skills = matchedSkills.map((s) => ({ name: s.name, path: s.path }));
    run.grounded_files = fileScore.files;
    run.working_rules = projDetail?.rules || [];
    run.session_id = sessions[route.builder] || null;
    run.jev_ms = Math.max(1, Math.round(performance.now() - t0));
    run.jev_source = route.source;
    run.plan = {
      title: run.goal.slice(0, 90),
      bullets,
      crew: run.review_mode === 'auto' && run.reviewer ? `${run.builder} → ${run.reviewer} review` : run.builder,
      stop_gates: chosenRecipe.escalation_gates || ['ready_to_apply'],
      needs_plan_card: gate.needsPlan,
      duration_ms: run.jev_ms,
    };

    const needsPlan = run.force_plan_card !== false && gate.needsPlan;
    if (needsPlan) {
      run.status = 'AWAITING_GO';
      run.updated_at = Date.now();
      await persistRun(run);
      if (stale()) return run;
      onPlanned?.();
      emit('run.plan_card', { run: summarizeRun(run) });
    } else {
      run.status = hasReceipt(run) ? 'PLANNING' : 'AWAITING_GO';
      if (run.force_plan_card === false) run.review_mode = 'off';
      await persistRun(run);
      if (stale()) return run;
      onPlanned?.();
      await go(run.id, { review: run.review_mode });
    }
    return run;
  }

  // run id -> promise that settles when a pivot's re-plan is done (before its worker runs).
  const pivotPlans = new Map();

  async function waitForPivot(runId) {
    for (let p; (p = pivotPlans.get(runId)); ) await p;
  }

  /**
   * Immediate <50ms async dispatch: creates the Run record synchronously in memory
   * and returns immediately while Jev intake + Plan Card generation run asynchronously.
   */
  function dispatch(options) {
    const t0 = performance.now();
    return startRun(makeRun(options, `run_${randomBytes(5).toString('hex')}`), t0);
  }

  function makeRun({
    goal,
    projectSlug = null,
    worker = 'auto',
    recipe = null,
    source = 'mac',
    forcePlanCard = true,
  } = {}, id) {
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw new Error('Goal is required.');
    return {
      id,
      goal: cleanGoal,
      source,
      requested_project: projectSlug,
      requested_worker: worker,
      requested_recipe: recipe,
      force_plan_card: forcePlanCard,
      project_slug: projectSlug || null,
      status: 'PLANNING',
      created_at: Date.now(),
      updated_at: Date.now(),
      plan: null,
      steers: [],
      silent_loops: 0,
      review_findings: [],
      nits_suppressed: 0,
      worktree: null,
      preview: null,
      queued_behind_run_id: null,
      error: null,
    };
  }

  async function dispatchPhone(options, { digest, active }) {
    const t0 = performance.now();
    // Hex keeps names stable on case-insensitive filesystems. A new seal
    // intentionally starts a new run even if the client reuses a request ID.
    if (typeof digest !== 'string' || !/^[\w-]{43}$/.test(digest)) throw new Error('Missing command digest.');
    const id = 'run_phone_' + Buffer.from(digest, 'base64url').toString('hex');
    const run = makeRun({ ...options, source: 'phone' }, id);
    let prior = runs.get(id);
    if (!prior) {
      try {
        await fsp.mkdir(runsDir, { recursive: true });
        await writePhoneRun(run, true);
      } catch (err) {
        if (err.code !== 'EEXIST') throw storageError();
        // Startup may still be loading older runs. Read this receipt directly.
        try {
          prior = JSON.parse(await fsp.readFile(path.join(runsDir, id + '.json'), 'utf8'));
        } catch { throw storageError(); }
        if (prior?.id !== id) throw storageError();
      }
    }
    if (prior) {
      if (prior.source !== 'phone' || !RUN_STATES.includes(prior.status) || !prior.goal) throw storageError();
      prior = restoreRun(prior);
      return {
        ok: true, run_id: id, status: prior.status,
        ack_ms: Math.round(performance.now() - t0), ready: Promise.resolve(prior),
      };
    }
    if (!active()) {
      run.status = 'CANCELLED';
      await persistRun(run);
      throw new Error('Phone disconnected before dispatch.');
    }
    return startRun(run, t0);
  }

  function startRun(run, t0) {
    const id = run.id;
    runs.set(id, run);
    emit('run.status', { run: summarizeRun(run) });

    const planPromise = planRunAsync(run).catch(async (err) => {
      if (run.gen || run.status === 'CANCELLED') return run;
      run.status = 'FAILED';
      run.error = String(err?.message || err).slice(0, 200);
      run.updated_at = Date.now();
      await persistRun(run);
      emit('run.status', { run: summarizeRun(run) });
      return run;
    });

    return {
      ok: true,
      run_id: id,
      status: 'PLANNING',
      ack_ms: Math.max(1, Math.round(performance.now() - t0)),
      ready: planPromise,
    };
  }

  // The startup scan may be incomplete. Resolve every command against the
  // same recorded run so an earlier Cancel or Steer cannot be skipped by Go.
  async function ensurePhoneRun(runId, action) {
    if (typeof runId === 'string' && !runs.has(runId) && /^run_(?:[a-f0-9]{10}|phone_[a-f0-9]{64})$/.test(runId)) {
      try {
        const saved = JSON.parse(await fsp.readFile(path.join(runsDir, runId + '.json'), 'utf8'));
        if (saved?.id !== runId || !RUN_STATES.includes(saved.status)) throw storageError();
        restoreRun(saved);
      } catch (err) {
        if (err.code !== 'ENOENT') throw storageError();
      }
    }
    if (!action.active()) throw new Error('Phone disconnected before command.');
  }

  // Register the barrier synchronously. An early return or validation error
  // settles it too. Only a storage error leaves this inbox row pending.
  async function goPhone(runId, options, action) {
    const start = Promise.withResolvers();
    action.started = start.promise;
    try {
      await ensurePhoneRun(runId, action);
      if (['PLANNING', 'RUNNING', 'REVIEWING'].includes(runs.get(runId)?.status)) {
        throw new Error('Run is still in progress.');
      }
      return await go(runId, { ...options, phoneGo: { ...action, accepted: start.resolve } });
    } catch (err) {
      if (err.code === 'PHONE_STORAGE') start.reject(err);
      throw err;
    } finally {
      start.resolve();
    }
  }

  // A cancelled worker can still be writing. Keep its worktree and folder
  // until the attempt actually returns, even on late errors or early returns.
  async function go(runId, options) {
    const owner = {};
    try {
      return await runAttempt(runId, options, owner);
    } finally {
      const run = runs.get(runId);
      if (run && attempts.get(run) === owner) {
        attempts.delete(run);
        if (run.status === 'CANCELLED') {
          if (run.worktree) {
            const wt = run.worktree;
            run.worktree = null;
            await discardShadowWorktree(wt.repoDir, wt.worktreeDir, wt.branch).catch(() => {});
            await persistRun(run);
          }
          releaseFolderLock(run);
          await updateSleepAssertion();
        }
      }
    }
  }

  async function runAttempt(runId, { review, workerOverride, phoneGo } = {}, attempt) {
    const run = runs.get(runId);
    if (run?.interrupted) throw new Error(run.error);
    if (phoneGo && run?.phone_go?.includes(phoneGo.digest)) return summarizeRun(run);
    if (applying.has(run) || run?.phone_apply) throw new Error('Check Apply on the Mac before running again.');
    if (phoneGo && run?.worktree) throw new Error('Review the existing worktree before running again.');
    if (executing(run) || queueing.has(run) || ['RUNNING', 'REVIEWING'].includes(run?.status)) throw new Error('Run is still in progress.');
    if (!run) throw new Error(`Run not found: ${runId}`);
    // A Go sent right after a pivot acts on the new plan. If that plan already
    // started its worker, don't launch a second one. Without a pending pivot this
    // stays synchronous, so go() still marks the run active before it yields.
    if (pivotPlans.has(runId)) {
      await waitForPivot(runId);
      if (['RUNNING', 'REVIEWING'].includes(run.status)) throw new Error('Run is still in progress.');
    }
    if (run.status === 'CANCELLED' || run.status === 'DONE') return summarizeRun(run);
    // A pivot starts a new attempt; this call then stops without touching the run.
    const gen = run.gen || 0;
    const superseded = () => (run.gen || 0) !== gen;

    if (workerOverride && workerOverride !== 'auto') {
      run.builder = workerOverride;
      const workers = listWorkers({ adapters, statusAgents: getStatusAgents(), macAwake: hostAwake });
      run.reviewer = pickReviewerFor(workerOverride, workers);
    }
    if (review === 'off' || review === 'auto') run.review_mode = review;

    async function saveStart() {
      const previous = run.phone_go;
      // A cursor write can fail after a worker starts. Keep the same bounded
      // replay history as the phone store, including earlier attempts on this run.
      if (phoneGo) run.phone_go = [...(previous || []).slice(-15), phoneGo.digest];
      try {
        await persistRun(run, true);
      } catch {
        run.phone_go = previous;
        if (run.status === 'CANCELLED') throw storageError();
        run.status = 'FAILED';
        run.error = 'Could not save worker state. No worker was started.';
        releaseFolderLock(run);
        emit('run.status', { run: summarizeRun(run) });
        throw storageError();
      }
      if (phoneGo && !phoneGo.active()) {
        run.status = 'CANCELLED';
        releaseFolderLock(run);
        await persistRun(run);
        throw new Error('Phone disconnected before Go.');
      }
      phoneGo?.accepted();
    }

    const builderMeta = DEFAULT_WORKER_CAPS[run.builder] || { transport: 'local-mac' };
    const isLocalMutating = builderMeta.transport === 'local-mac';

    // A wake or lock release can race the queue write. Don't auto-drain
    // uncommitted work. Recheck the blocker only after successful admission.
    const lockKey = lockKeyForRun(run);
    if (phoneGo || run.status === 'PAUSED') run.error = null;
    const owner = isLocalMutating && run.cwd && activeFolderLocks.get(lockKey);
    const sleeping = isLocalMutating && !hostAwake;
    if (sleeping || (owner && owner !== run.id)) {
      run.status = sleeping ? 'WAITING_FOR_MAC' : 'PAUSED';
      run.queued_behind_run_id = sleeping ? null : owner;
      enqueue(run);
      run.updated_at = Date.now();
      queueing.add(run);
      try { await saveStart(); }
      finally { queueing.delete(run); }
      if (run.status === 'CANCELLED') return summarizeRun(run);
      const queue = folderWaiters.get(lockKey);
      if (hostAwake && !activeFolderLocks.has(lockKey) && queue?.values().next().value === run) {
        queue.delete(run);
        if (!queue.size) folderWaiters.delete(lockKey);
        run.queued_behind_run_id = null;
        return go(run.id, { review: run.review_mode });
      }
      emit('run.status', { run: summarizeRun(run) });
      return summarizeRun(run);
    }
    if (isLocalMutating && run.cwd) activeFolderLocks.set(lockKey, run.id);

    attempt.gen = gen;
    attempts.set(run, attempt);
    run.status = 'RUNNING';
    run.queued_behind_run_id = null;
    run.updated_at = Date.now();
    await saveStart();
    await updateSleepAssertion();
    if (superseded()) return summarizeRun(run);
    emit('run.status', { run: summarizeRun(run) });

    // This attempt's own worktree. Whatever it is, once this call stops using it and
    // it is no longer the run's current worktree (pivot, cancel), this call removes it.
    let wt = null;
    let claim = null;
    try {
      // Spin up invisible shadow worktree for mutating local git repos
      let execCwd = run.cwd;
      if (isLocalMutating && run.cwd && run.worktree_mode !== 'direct' && (await isGitRepo(run.cwd))) {
        // A second Go for an attempt that another call is already running is a no-op.
        if (liveAttempts.has(attemptKey(run, gen))) return summarizeRun(run);
        claim = { wt: null };
        liveAttempts.set(attemptKey(run, gen), claim);
        // Re-running the same attempt reuses its worktree; a pivot gets a fresh one.
        const prev = run.worktree && (run.worktree.gen || 0) === gen ? run.worktree : null;
        if (prev) claim.wt = prev;
        if (prev && (await pathExists(prev.worktreeDir))) {
          wt = prev;
        } else {
          claim.wt = null;
          // Every attempt starts from the first attempt's branch and commit, not from
          // whatever the checkout has switched to since, so Apply after a pivot never
          // brings in commits that Preview didn't show.
          const made = await createShadowWorktree(run.cwd, gen ? `${run.id}-a${gen}` : run.id, run.attempt_base);
          if (made.ok) {
            wt = { ...made, gen };
            claim.wt = wt;
            if (!run.attempt_base && made.baseCommit) run.attempt_base = { baseBranch: made.baseBranch, commit: made.baseCommit };
          }
          if (superseded() || run.status === 'CANCELLED') return summarizeRun(run);
          // Isolation was requested: never fall back to the user's own checkout.
          if (!made.ok) {
            // Remembered so Apply can't turn this failure into an empty success.
            run.worktree_failed_gen = gen;
            throw new Error(`Could not create an isolated worktree: ${String(made.reason).trim()}`);
          }
        }
        if (superseded() || run.status === 'CANCELLED') return summarizeRun(run);
        delete run.worktree_failed_gen;
        run.worktree = wt;
        execCwd = wt.worktreeDir;
      }

      if (isLocalMutating && run.cwd && run.worktree_mode === 'isolated' && execCwd === run.cwd &&
          (hasReceipt(run) || run.source === 'phone')) {
        run.phone_isolation_failed = true;
        throw new Error('Could not create an isolated worktree. No worker was started.');
      }
      delete run.phone_isolation_failed;
      const runner = executeWorker || defaultExecuteWorker;
      const projectMdPaths = [];
      if (run.project_slug) {
        const par = parentOf(run.project_slug);
        if (par) projectMdPaths.push(path.join(projectsRoot(dir), par, 'PROJECT.md'));
        projectMdPaths.push(path.join(projectsRoot(dir), run.project_slug, 'PROJECT.md'));
      }

      const maxCycles = run.review_mode === 'auto' && run.reviewer ? Math.max(1, run.max_silent_loops || 2) : 1;
      let lastEnvelope = null;

      for (let cycle = 1; cycle <= maxCycles; cycle++) {
        if (superseded()) return summarizeRun(run);
        if (run.status === 'CANCELLED' || run.status === 'PAUSED') break;
        const packet = buildTaskPacket({
          runId: run.id,
          goal: run.goal,
          projectSlug: run.project_slug || 'default',
          projectMdPaths,
          cwd: execCwd,
          recipe: { id: run.recipe, body: '' },
          skillPaths: (run.skills || []).map((s) => s.path),
          sessionId: run.session_id,
          workingRules: run.working_rules || [],
          steers: run.steers.map((s) => s.nudge),
        });

        lastEnvelope = buildResultEnvelope(await runner(run.builder, packet, { role: 'builder', cycle, run }));
        if (superseded()) return summarizeRun(run);
        if (lastEnvelope.session_id && run.project_slug) {
          run.session_id = lastEnvelope.session_id;
          try {
            saveTrackSession(dir, run.project_slug, run.builder, lastEnvelope.session_id);
          } catch {}
        }

        if (run.status === 'CANCELLED' || run.status === 'PAUSED') break;

        // Optional different-family Adversarial Cross-Model Review
        if (run.review_mode === 'auto' && run.reviewer) {
          run.status = 'REVIEWING';
          run.updated_at = Date.now();
          await persistRun(run);
          if (superseded()) return summarizeRun(run);
          emit('run.status', { run: summarizeRun(run) });

          if (run.status === 'CANCELLED') break;
          const reviewPacket = buildTaskPacket({
            runId: run.id,
            goal: `Adversarially review ${run.builder}'s output for "${run.goal}". Return only real bugs, edge cases, or design forks.`,
            projectSlug: run.project_slug || 'default',
            projectMdPaths,
            cwd: execCwd,
            recipe: { id: run.recipe, body: '' },
            workingRules: run.working_rules || [],
          });
          const revOut = await runner(run.reviewer, reviewPacket, { role: 'reviewer', cycle, run, builderOutput: lastEnvelope });
          if (superseded() || run.status === 'CANCELLED') return summarizeRun(run);
          const rawFindings = Array.isArray(revOut?.findings) ? revOut.findings : [];
          const triage = await triageReviewFindings({
            findings: rawFindings,
            apiKey: getJevKey(),
            fetchImpl,
          });
          if (superseded()) return summarizeRun(run);
          if (run.status === 'CANCELLED' || run.status === 'PAUSED') break;
          run.review_findings = triage.findings;
          run.nits_suppressed += triage.nitsSuppressed;

          if (triage.hasDesignFork) {
            // Escalate real fork immediately
            break;
          }
          if (triage.hasRealBug && cycle < maxCycles) {
            run.silent_loops += 1;
            const bugNotes = triage.findings
              .filter((f) => f.severity === 'real_bug')
              .map((f) => `${run.reviewer} caught: ${f.text}`);
            run.steers.push(...bugNotes.map((nudge) => ({ nudge, kind: 'reviewer_fix', at: Date.now() })));
            run.status = 'RUNNING';
            await persistRun(run);
            emit('run.status', { run: summarizeRun(run) });
            continue;
          }
        }
        break;
      }

      if (run.status === 'CANCELLED' || run.status === 'PAUSED') {
        releaseFolderLock(run);
        await updateSleepAssertion();
        return summarizeRun(run);
      }

      // Pre-flight clean rebase check + rich mobile preview generation
      const preflight = run.worktree
        ? await preflightRebaseCheck(run.worktree.repoDir, run.worktree.worktreeDir, run.worktree.branch, run.worktree.baseBranch)
        : { clean: true, rebased: false, files: [], diffStat: '', patchPreview: '' };

      if (superseded() || run.status === 'CANCELLED') return summarizeRun(run);
      const summaryNote =
        run.silent_loops > 0
          ? `${run.reviewer} caught ${run.silent_loops} issue(s), ${run.builder} fixed cleanly${preflight.clean ? ', pre-flight rebase clean' : ''}.`
          : lastEnvelope?.summary_bullets?.[0] || 'Ready for review.';

      run.result = lastEnvelope;
      run.preview = {
        summary_note: summaryNote,
        preflight_clean: preflight.clean,
        rebased: preflight.rebased,
        files: preflight.files,
        diff_stat: preflight.diffStat,
        patch_preview: preflight.patchPreview,
        rendered_doc: lastEnvelope?.full_text
          ? lastEnvelope.full_text
          : [
              `# ${run.goal}`,
              '',
              ...(lastEnvelope?.summary_bullets || []).map((b) => `- ${b}`),
              ...(run.review_findings.length
                ? ['', '## Review Findings', ...run.review_findings.map((f) => `- [${f.severity}] ${f.text}`)]
                : []),
            ].join('\n'),
        visual_artifacts: lastEnvelope?.artifacts || [],
      };
      run.status = 'NEEDS_ME';
      run.updated_at = Date.now();
      await persistRun(run);
      if (superseded() || run.status === 'CANCELLED') return summarizeRun(run);
      releaseFolderLock(run);
      await updateSleepAssertion();
      if (superseded() || run.status === 'CANCELLED') return summarizeRun(run);
      emit('run.deliverable', { run: summarizeRun(run) });
      // Optional push delivery must not keep the completed worker busy.
      void pingNtfy(`MIM · ${run.project_title || run.project_slug || 'Project'}`, summaryNote);
      log({ outcome: 'harness_needs_me', run_id: run.id, project: run.project_slug });
      return summarizeRun(run);
    } catch (err) {
      // Cancel and pivot already released the lock; a late error must not undo them.
      if (superseded() || run.status === 'CANCELLED') return summarizeRun(run);
      run.status = 'FAILED';
      run.error = String(err?.message || err).slice(0, 200);
      run.updated_at = Date.now();
      await persistRun(run);
      releaseFolderLock(run);
      await updateSleepAssertion();
      emit('run.status', { run: summarizeRun(run) });
      return summarizeRun(run);
    } finally {
      if (claim && liveAttempts.get(attemptKey(run, gen)) === claim) liveAttempts.delete(attemptKey(run, gen));
      // Superseded or cancelled while this call held it: clean up only our own worktree.
      if (wt && run.worktree !== wt) {
        await discardShadowWorktree(wt.repoDir, wt.worktreeDir, wt.branch).catch(() => {});
      }
    }
  }

  // Commit the sealed command and its outcome in one file. If the write
  // failed, the in-memory receipt retries the write, not the mutation.
  async function saveMutation(run, action, kind, pending) {
    if (!action) return persistRun(run);
    if (kind) {
      run.phone_actions = [...(run.phone_actions || []).slice(-15), { digest: action.digest, kind }];
    }
    try { await persistRun(run, true, pending); }
    catch { throw storageError(); }
  }

  async function mutatePhoneRun(cmd, action) {
    const id = cmd.run_id;
    await ensurePhoneRun(id, action);
    const run = runs.get(id);
    if (!run) throw new Error(`Run not found: ${id}`);
    const prior = run.phone_actions?.find(a => a.digest === action.digest);
    if (prior) {
      await saveMutation(run, action);
      return { ok: true, kind: prior.kind, run: summarizeRun(run) };
    }
    if (run.phone_apply && run.phone_apply.digest !== action.digest) {
      throw new Error('Check the interrupted Apply on the Mac before changing this run.');
    }
    // A late command must never turn a cancellation or failed plan into
    // success, or rewrite a completed Apply. Recorded retries returned above.
    if (run.status === 'DONE') throw new Error('This run is already complete.');
    if (cmd.type === 'cmd.apply' && run.status !== 'NEEDS_ME') {
      throw new Error('There is no completed result ready to apply.');
    }
    if (cmd.type === 'cmd.cancel') return cancel(id, action);
    if (cmd.type === 'cmd.apply') return apply(id, action);
    if (cmd.type === 'cmd.steer') {
      // A major pivot can start another long worker. Return its durable
      // acceptance to the reader so Cancel can follow it immediately.
      const pivot = Promise.withResolvers();
      const result = steer(id, cmd.nudge, { action, accepted: pivot.resolve });
      return Promise.race([result, pivot.promise.then(() => {
        const ack = { ok: true, kind: 'major_pivot', run: summarizeRun(run) };
        const ready = result.then(reply => reply.ready).catch(() => log({ outcome: 'phone_pivot_failed', run_id: id }));
        return Object.defineProperty(ack, 'ready', { value: ready });
      })]);
    }
    throw new Error('Unknown phone run command.');
  }

  async function steer(runId, nudge, { action, accepted } = {}) {
    const run = runs.get(runId);
    if (run?.interrupted) throw new Error(run.error);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const clean = String(nudge || '').trim();
    if (!clean) throw new Error('Steer text is required.');
    // A steer sent right after a pivot classifies against the new plan.
    if (pivotPlans.has(runId)) await waitForPivot(runId);
    const before = run.status;

    const verdict = await classifySteer({
      nudge: clean,
      activeRun: run,
      apiKey: getJevKey(),
      fetchImpl,
    });

    // The run was cancelled or applied while the steer was being classified.
    if (run.status !== before && (run.status === 'CANCELLED' || run.status === 'DONE')) {
      return { ok: true, kind: verdict.kind, ms: verdict.ms, source: verdict.source, run: summarizeRun(run) };
    }

    if (verdict.kind === 'abort') {
      await cancel(runId, action, 'abort');
      return { ok: true, kind: 'abort', ms: verdict.ms, source: verdict.source, run: summarizeRun(run) };
    }

    if (applying.has(run) || run.phone_apply) throw new Error('Check Apply on the Mac before changing this run.');
    // Reject a Mac or sealed phone pivot before it can relabel an active
    // worker's result. Legacy unsealed phone callers handle replacement.
    if ((action || hasReceipt(run) || run.source !== 'phone') && verdict.kind === 'major_pivot' &&
        (executing(run) || queueing.has(run) || ['PLANNING', 'RUNNING', 'REVIEWING', 'CANCELLED', 'DONE'].includes(run.status))) {
      throw new Error('Cannot restart this run now. Check the work before submitting a new request.');
    }

    if (action && verdict.kind === 'major_pivot') {
      if (run.worktree) throw new Error('Review the existing worktree on the Mac before changing the goal.');
      // Claim before re-planning can launch another worker. If the write
      // fails, no work began and the same seal can safely retry.
      const previous = run.status;
      run.status = 'PLANNING';
      // Include the instruction in the receipt even if the planner never
      // returns. The live run takes the same edit only after this succeeds.
      const receipts = [...(run.phone_actions || []).slice(-15), { digest: action.digest, kind: 'major_pivot' }];
      const pending = {
        phone_actions: receipts,
        preview: null,
        goal: `${run.goal} (Pivot: ${clean})`,
        steers: [...run.steers, { nudge: clean, kind: 'major_pivot', at: Date.now() }],
      };
      try {
        await saveMutation(run, action, null, pending);
      } catch (err) {
        if (run.status === 'PLANNING') run.status = previous;
        throw err;
      }
      if (run.status === 'CANCELLED') throw new Error('Pivot cancelled.');
      if (!action.active()) {
        Object.assign(run, pending, { interrupted: true, status: 'PAUSED', error: 'Pivot interrupted. Check the run on the Mac.' });
        throw new Error(run.error);
      }
      run.phone_actions = receipts;
      run.preview = null;
      accepted();
    }

    if (verdict.kind === 'major_pivot') {
      // Re-plan in the background so a cancel can still reach this run while the
      // new worker runs. Go and Steer wait only for the new plan; Apply is refused until then.
      run.status = 'PLANNING';
      run.gen = (run.gen || 0) + 1;
      const gen = run.gen;
      run.goal = `${run.goal} (Pivot: ${clean})`;
      run.steers.push({ nudge: clean, kind: 'major_pivot', at: Date.now() });
      let settle;
      const planned = new Promise((resolve) => (settle = resolve));
      const done = () => {
        if (pivotPlans.get(run.id) === planned) pivotPlans.delete(run.id);
        settle();
      };
      pivotPlans.set(run.id, planned);
      // The old attempt's worktree and preview no longer belong to this run. If its
      // worker is still going, that go() removes the worktree when the worker returns.
      const old = run.worktree;
      run.worktree = null;
      run.preview = null;
      const oldGone =
        old && !worktreeInUse(run, old)
          ? discardShadowWorktree(old.repoDir, old.worktreeDir, old.branch).catch(() => {})
          : null;
      releaseFolderLock(run);
      await updateSleepAssertion();
      const ack = { ok: true, kind: 'major_pivot', ms: verdict.ms, source: verdict.source, run: summarizeRun(run) };
      const ready = (oldGone ? oldGone.then(() => planRunAsync(run, gen, done)) : planRunAsync(run, gen, done))
        .catch(async (err) => {
          if ((run.gen || 0) !== gen || run.status === 'CANCELLED') return run;
          run.status = 'FAILED';
          run.error = String(err?.message || err).slice(0, 200);
          run.updated_at = Date.now();
          await persistRun(run);
          emit('run.status', { run: summarizeRun(run) });
          return run;
        })
        .finally(done);
      // Not enumerable, so replies that spread or serialize the ack leave it out.
      Object.defineProperty(ack, 'ready', { value: ready });
      return ack;
    }

    // Default: tactical tweak -> live-inject without resetting active worker
    run.steers.push({ nudge: clean, kind: 'tweak', at: Date.now() });
    if (run.plan?.bullets?.length) {
      run.plan.bullets = [...run.plan.bullets.slice(0, 2), `Live steer: ${clean.slice(0, 96)}`];
    }
    run.updated_at = Date.now();
    await saveMutation(run, action, 'tweak');
    emit('run.status', { run: summarizeRun(run), steer: { kind: 'tweak', nudge: clean, ms: verdict.ms } });
    return { ok: true, kind: 'tweak', ms: verdict.ms, source: verdict.source, run: summarizeRun(run) };
  }

  async function apply(id, action) {
    const target = runs.get(id);
    if (!target) throw new Error(`Run not found: ${id}`);
    if (applying.has(target)) throw new Error('Apply is already in progress.');
    // Only a real Git operation owns the checkout. A caller waiting for a
    // replacement plan must not prevent that plan from starting its worker.
    if (!target.worktree) return applyRun(id, action);
    applying.add(target);
    try { return await applyRun(id, action); }
    finally { applying.delete(target); }
  }

  async function applyRun(runId, action) {
    const run = runs.get(runId);
    if (run?.interrupted) throw new Error(run.error);
    if (run?.phone_isolation_failed) throw new Error(run.error);
    if (run?.phone_apply && (!run.worktree || run.phone_apply.digest !== action?.digest)) {
      throw new Error('Inspect the interrupted Apply on the Mac.');
    }
    // A pending pivot has its own plan wait. Initial planning has no applicable result.
    if (executing(run) || queueing.has(run) || (run?.status === 'PLANNING' && !run.gen) ||
        ['RUNNING', 'REVIEWING', 'PAUSED', 'WAITING_FOR_MAC'].includes(run?.status)) {
      throw new Error('Run is still in progress.');
    }
    if (!run) throw new Error(`Run not found: ${runId}`);
    // Never apply while a pivot's new plan is being prepared (that would close the
    // restarted run with nothing applied) or while the current attempt's worker runs
    // (original or post-pivot): that would commit unfinished files and remove the
    // worktree it is using. Declining changes nothing, and it never waits.
    if (pivotPlans.has(runId) || run.status === 'PLANNING' || attemptBusy(run)) {
      throw new Error('Run is still in progress.');
    }
    // This attempt never got its isolated worktree, so there is nothing to apply.
    if (run.status === 'FAILED' && !run.worktree && run.worktree_failed_gen === (run.gen || 0)) {
      return { ok: false, error: run.error || 'Could not create an isolated worktree; nothing to apply.', run: summarizeRun(run) };
    }
    let mergeResult = { ok: true, appliedFiles: [] };
    if (run.worktree) {
      const { repoDir, worktreeDir, branch, baseBranch } = run.worktree;
      if (run.phone_apply) {
        // A crash after merge can leave the prepared receipt but no branch.
        // Never merge again: only acknowledge a commit proven to be on HEAD.
        const current = await execAsync('git', ['-C', repoDir, 'rev-parse', '--abbrev-ref', 'HEAD']);
        const merged = await execAsync('git', ['-C', repoDir, 'merge-base', '--is-ancestor', run.phone_apply.commit, 'HEAD']);
        if (!merged.ok || !current.ok || current.stdout !== run.phone_apply.base) {
          throw new Error('Interrupted Apply. Inspect the branch and HEAD on the Mac before continuing.');
        }
      } else if (action) {
        const prepare = async commit => {
          run.phone_apply = { digest: action.digest, commit, base: baseBranch };
          try { await saveMutation(run, action); }
          catch (err) { delete run.phone_apply; throw err; }
          if (!action.active()) throw new Error('Phone disconnected before Apply.');
        };
        mergeResult = await applyPhoneWorktree(run.worktree, prepare, action.active);
      } else {
        mergeResult = await applyShadowWorktree(repoDir, worktreeDir, branch, baseBranch);
      }
      if (run.phone_apply) {
        delete run.phone_apply;
        if (!mergeResult.ok) await saveMutation(run, action);
      }
      if (!mergeResult.ok) return { ok: false, error: mergeResult.error, run: summarizeRun(run) };
      run.worktree = null;
    }
    run.status = 'DONE';
    run.applied_at = Date.now();
    run.updated_at = Date.now();
    await saveMutation(run, action, 'apply');
    emit('run.status', { run: summarizeRun(run), applied: true });
    return { ok: true, ...mergeResult, run: summarizeRun(run) };
  }

  async function cancel(runId, action, kind = 'cancel') {
    const run = runs.get(runId);
    if (applying.has(run) || run?.phone_apply) throw new Error('Check Apply on the Mac before cancelling.');
    if (run) run.queued_behind_run_id = null;
    if (executing(run)) {
      run.status = 'CANCELLED';
      run.updated_at = Date.now();
      await saveMutation(run, action, kind);
      emit('run.status', { run: summarizeRun(run) });
      return { ok: true, run: summarizeRun(run) };
    }
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.worktree) {
      const wt = run.worktree;
      run.worktree = null;
      // A worker still using it: its go() removes it when the worker returns.
      if (!worktreeInUse(run, wt)) await discardShadowWorktree(wt.repoDir, wt.worktreeDir, wt.branch);
    }
    run.status = 'CANCELLED';
    run.updated_at = Date.now();
    try { await saveMutation(run, action, kind); }
    finally { releaseFolderLock(run); }
    await updateSleepAssertion();
    emit('run.status', { run: summarizeRun(run) });
    return { ok: true, run: summarizeRun(run) };
  }

  async function proposeRules(projectSlug, utterance) {
    const proj = await readProject(dir, projectSlug, { includeParent: false, includeChildren: false });
    const extracted = await extractWorkingRules({
      utterance,
      existingRules: proj.rules || [],
      apiKey: getJevKey(),
      fetchImpl,
    });
    emit('rules.proposed', { project_slug: projectSlug, rules: extracted.rules, ms: extracted.ms });
    return { ok: true, project_slug: projectSlug, ...extracted };
  }

  function saveRules(projectSlug, rules, mode = 'replace') {
    const saved = updateWorkingRules(dir, projectSlug, rules, { mode });
    emit('project.snapshot', { project_slug: projectSlug, rules: saved.rules });
    return { ok: true, ...saved };
  }

  function openNative(runId, { launch = false, tmuxSession = null } = {}) {
    const run = runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const link = buildNativeDeepLink({
      agent: run.builder || 'claude',
      sessionId: run.session_id || null,
      cwd: run.worktree?.worktreeDir || run.cwd || null,
      tmuxSession,
    });
    if (launch && process.platform === 'darwin' && link.command) {
      execFile('osascript', [
        '-e',
        `tell application "Terminal" to do script ${JSON.stringify(link.command)}`,
        '-e',
        'tell application "Terminal" to activate',
      ], () => {});
    }
    return { ok: true, run_id: runId, ...link };
  }

  function summarizeRun(r) {
    return {
      id: r.id,
      project_slug: r.project_slug,
      project_title: r.project_title || r.project_slug,
      emblem_shape: r.emblem_shape || 'heart',
      emblem_color: r.emblem_color || '#F97316',
      goal: r.goal,
      status: r.status,
      builder: r.builder || null,
      reviewer: r.reviewer || null,
      recipe: r.recipe || null,
      recipe_title: r.recipe_title || null,
      review_mode: r.review_mode || 'auto',
      skills: (r.skills || []).map((s) => s.name),
      grounded_files: r.grounded_files || [],
      jev_ms: r.jev_ms || null,
      plan: r.plan || null,
      silent_loops: r.silent_loops || 0,
      nits_suppressed: r.nits_suppressed || 0,
      steers: r.steers || [],
      queued_behind_run_id: r.queued_behind_run_id || null,
      has_preview: !!r.preview,
      summary_note: r.preview?.summary_note || null,
      result_text: r.preview?.rendered_doc ? String(r.preview.rendered_doc).slice(0, 3500) : null,
      preflight_clean: r.preview?.preflight_clean ?? null,
      session_id: r.session_id || null,
      error: r.error || null,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  function listRuns({ projectSlug = null } = {}) {
    return [...runs.values()]
      .filter((r) => !projectSlug || r.project_slug === projectSlug || parentOf(r.project_slug || '') === projectSlug)
      .sort((a, b) => b.updated_at - a.updated_at)
      .map(summarizeRun);
  }

  function getPreview(runId) {
    const run = runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    return { ok: true, run_id: runId, status: run.status, preview: run.preview || null };
  }

  function getSnapshot() {
    const projects = listProjects(dir, { status: 'active' });
    return {
      host_awake: hostAwake,
      projects,
      runs: listRuns(),
      workers: listWorkers({ adapters, statusAgents: getStatusAgents(), macAwake: hostAwake }),
    };
  }

  loadPersistedRuns().catch(() => {});

  return {
    dispatch,
    dispatchPhone,
    ensurePhoneRun,
    mutatePhoneRun,
    goPhone,
    async go(id, options) {
      const run = runs.get(id);
      if (run?.status === 'PLANNING' && !run.gen) throw new Error('Run is still in progress.');
      return go(id, options);
    },
    steer,
    apply,
    cancel,
    proposeRules,
    saveRules,
    saveCustomRecipe: (spec, projectSlug) =>
      saveCustomRecipe(dir, spec, projectSlug ? path.join(projectsRoot(dir), projectSlug) : null),
    loadRecipes: (projectSlug) =>
      loadRecipes(dir, projectSlug ? path.join(projectsRoot(dir), projectSlug) : null),
    buildSkillIndex: () => buildSkillIndex(skillDirs ? { skillDirs } : {}),
    openNative,
    listRuns,
    getRun: (id) => (runs.has(id) ? summarizeRun(runs.get(id)) : null),
    getPreview,
    getSnapshot,
    setHostAwake,
    isHostAwake: () => hostAwake,
    mintRealtimeToken: (opts) => mintRealtimeToken({ apiKey: getOpenAiKey(), fetchImpl, ...opts }),
    stop: async () => {
      if (caffeinateProc) {
        try {
          caffeinateProc.kill();
        } catch {}
        caffeinateProc = null;
      }
    },
  };
}
