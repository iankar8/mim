// Jev (TypeSafe AI) System One Reflex Layer for the MIM Outer Project Harness.
// Zero external dependencies and zero *Sync() calls. Uses TypeSafe /v1/systemone
// when TYPESAFE_API_KEY is available, with fast deterministic heuristic fallbacks
// so local-free mode and offline unit tests always work cleanly.

const DEFAULT_BASE_URL = 'https://api.typesafe.ai';
const DEFAULT_MODEL = 'jev-latest';

const WORKER_FAMILY = {
  claude: 'anthropic',
  duet: 'anthropic',
  codex: 'openai',
  agy: 'google',
  grok: 'xai',
  opencode: 'open',
  instinct: 'instinct',
  muse: 'muse',
};

export function familyOf(agentId) {
  const k = String(agentId || '').toLowerCase().replace(/^@?[^/]+\//, '');
  return WORKER_FAMILY[k] || k || 'unknown';
}

export function pickReviewerFor(builderId, workers = []) {
  const bFam = familyOf(builderId);
  const ready = workers.filter(
    (w) => w && w.id !== builderId && w.live_health !== 'auth-needed' && w.live_health !== 'offline'
  );
  // Prefer a different model family that can read local code/diffs when reviewing local code
  const diffLocal = ready.find((w) => familyOf(w.id) !== bFam && w.transport === 'local-mac');
  if (diffLocal) return diffLocal.id;
  const diffAny = ready.find((w) => familyOf(w.id) !== bFam);
  if (diffAny) return diffAny.id;
  return ready[0]?.id || null;
}

export async function callSystemOne({
  state,
  questions,
  apiKey = process.env.TYPESAFE_API_KEY || '',
  baseUrl = process.env.TYPESAFE_BASE_URL || DEFAULT_BASE_URL,
  model = process.env.TYPESAFE_MODEL || DEFAULT_MODEL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 4500,
}) {
  const t0 = performance.now();
  if (!apiKey || typeof fetchImpl !== 'function') {
    return { ok: false, source: 'heuristic', ms: Math.round(performance.now() - t0), answers: null, reason: 'no_api_key' };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/v1/systemone`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model, state, questions }),
      signal: ac.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        source: 'heuristic',
        ms: Math.round(performance.now() - t0),
        answers: null,
        reason: `http_${res.status}`,
      };
    }
    const data = await res.json();
    return {
      ok: true,
      source: 'jev',
      ms: Math.round(performance.now() - t0),
      answers: data?.answers || {},
      usage: data?.usage || null,
    };
  } catch (e) {
    return {
      ok: false,
      source: 'heuristic',
      ms: Math.round(performance.now() - t0),
      answers: null,
      reason: String(e?.name === 'AbortError' ? 'timeout' : e?.message || 'fetch_error').slice(0, 80),
    };
  } finally {
    clearTimeout(timer);
  }
}

function tokenize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function overlapScore(aTokens, text) {
  if (!aTokens.length) return 0;
  const hay = String(text || '').toLowerCase();
  let hits = 0;
  for (const tok of aTokens) {
    if (hay.includes(tok)) hits += tok.length >= 5 ? 2 : 1;
  }
  return hits;
}

/**
 * Route an incoming goal to the best Project + pick healthy Builder & different-family Reviewer.
 */
export async function routeAndPickWorker({
  goal,
  projects = [],
  workers = [],
  requestedProject = null,
  requestedWorker = null,
  apiKey,
  fetchImpl,
} = {}) {
  const t0 = performance.now();
  const healthyWorkers = workers.filter((w) => w && w.live_health !== 'offline' && w.live_health !== 'auth-needed');
  const pool = healthyWorkers.length ? healthyWorkers : workers;

  const projectCriteria = {};
  for (const p of projects) {
    projectCriteria[p.slug] = `${p.title || p.slug}: ${(p.summary || p.next_action || '').slice(0, 140)}`;
  }
  const workerCriteria = {};
  for (const w of pool) {
    workerCriteria[w.id] = `${w.id} (${w.transport}, caps: ${(w.capabilities || []).join(', ')}, health: ${w.live_health || 'ready'})`;
  }

  const questions = {};
  if (!requestedProject && Object.keys(projectCriteria).length > 1) {
    questions.project = {
      type: 'choice',
      instructions: 'Which Project best matches the user goal?',
      criteria: projectCriteria,
    };
  }
  if ((!requestedWorker || requestedWorker === 'auto') && Object.keys(workerCriteria).length > 1) {
    questions.builder = {
      type: 'choice',
      instructions: 'Which available worker is best suited to execute this goal as primary builder/scout?',
      criteria: workerCriteria,
    };
  }

  let res = { ok: false, source: 'heuristic', answers: null };
  if (Object.keys(questions).length > 0) {
    res = await callSystemOne({
      state: { goal: String(goal || '') },
      questions,
      apiKey,
      fetchImpl,
    });
  }

  // Resolve project
  let projectSlug = requestedProject || null;
  let projectConfidence = requestedProject ? 1 : 0.7;
  if (!projectSlug) {
    if (res.ok && res.answers?.project?.choice && projectCriteria[res.answers.project.choice]) {
      projectSlug = res.answers.project.choice;
      projectConfidence = Number(res.answers.project.confidence ?? 0.85);
    } else if (projects.length === 1) {
      projectSlug = projects[0].slug;
      projectConfidence = 1;
    } else if (projects.length > 1) {
      const toks = tokenize(goal);
      let best = projects[0];
      let bestScore = -1;
      for (const p of projects) {
        const sc =
          overlapScore(toks, `${p.slug} ${p.title || ''} ${p.summary || ''} ${(p.repos || []).join(' ')}`) +
          (String(goal || '').toLowerCase().includes(p.slug.split('/')[0]) ? 5 : 0);
        if (sc > bestScore) {
          bestScore = sc;
          best = p;
        }
      }
      projectSlug = best.slug;
      projectConfidence = bestScore > 2 ? 0.82 : 0.55;
    }
  }

  // Resolve builder worker
  const lower = String(goal || '').toLowerCase();
  let builder = requestedWorker && requestedWorker !== 'auto' ? requestedWorker : null;
  if (!builder) {
    if (res.ok && res.answers?.builder?.choice && workerCriteria[res.answers.builder.choice]) {
      builder = res.answers.builder.choice;
    } else {
      const wantsCloud = /\b(x|twitter|earnings|news|scout|web|research|monitor|watch|trend)\b/.test(lower);
      const wantsCode = /\b(fix|refactor|build|implement|test|diff|pr|bundle|swift|ui|bug|code)\b/.test(lower);
      if (wantsCloud && pool.some((w) => w.id === 'grok')) builder = 'grok';
      else if (wantsCode && pool.some((w) => w.id === 'claude')) builder = 'claude';
      else if (pool.some((w) => w.id === 'codex')) builder = 'codex';
      else builder = pool[0]?.id || 'claude';
    }
  }

  const reviewer = pickReviewerFor(builder, pool);
  return {
    project: projectSlug,
    projectConfidence,
    builder,
    reviewer,
    source: res.ok ? 'jev' : 'heuristic',
    ms: Math.max(1, Math.round(performance.now() - t0)),
  };
}

/**
 * Two-pass Skill + Recipe selection modeled on TypeSafe's skill_suggestion cookbook.
 * Scales cleanly to 100–200+ indexed skills without bloating the worker prompt.
 */
export async function pickSkillsAndRecipe({
  goal,
  skillIndex = [],
  recipes = [],
  requestedRecipe = null,
  apiKey,
  fetchImpl,
} = {}) {
  const t0 = performance.now();
  const toks = tokenize(goal);

  // Build compact 1-line roster for Pass 1
  const recipeCriteria = {};
  for (const r of recipes) {
    recipeCriteria[r.id] = `${r.title || r.id}: ${r.summary || ''}`.slice(0, 140);
  }
  const skillCriteria = {};
  for (const s of skillIndex.slice(0, 220)) {
    skillCriteria[s.name] = String(s.oneLiner || s.description || s.name).slice(0, 90);
  }

  const pass1Questions = {};
  if (!requestedRecipe && Object.keys(recipeCriteria).length > 0) {
    pass1Questions.recipe = {
      type: 'choice',
      instructions: 'Which orchestration recipe best fits this goal?',
      criteria: recipeCriteria,
    };
  }
  if (Object.keys(skillCriteria).length > 0) {
    pass1Questions.need_skill = {
      type: 'noul',
      instructions: 'Does this goal benefit from loading a specialized skill from the roster?',
    };
    pass1Questions.top_skill = {
      type: 'choice',
      instructions: 'Which single skill from the roster is the strongest candidate for this goal?',
      criteria: skillCriteria,
    };
  }

  const p1 = Object.keys(pass1Questions).length
    ? await callSystemOne({ state: { goal: String(goal || '') }, questions: pass1Questions, apiKey, fetchImpl })
    : { ok: false, source: 'heuristic', answers: null };

  // Determine recipe
  let recipeId = requestedRecipe || null;
  if (!recipeId) {
    if (p1.ok && p1.answers?.recipe?.choice && recipeCriteria[p1.answers.recipe.choice]) {
      recipeId = p1.answers.recipe.choice;
    } else {
      const lower = String(goal || '').toLowerCase();
      if (/\b(watch|monitor|alert|daily|hourly|pulse|cron|check every)\b/.test(lower)) recipeId = 'silent-watch';
      else if (/\b(distill|summarize|audit logs|deep research|brief|report)\b/.test(lower)) recipeId = 'context-isolated-distill';
      else if (/\b(scout|twitter|x |web|scrape|handoff|then build|then write)\b/.test(lower)) recipeId = 'superpower-handoff';
      else recipeId = recipes[0]?.id || 'adversarial-review';
    }
  }

  // Pass 1 candidates -> Pass 2 verification (progressive disclosure)
  let selectedSkills = [];
  if (skillIndex.length > 0) {
    if (p1.ok) {
      const needProb = Number(p1.answers?.need_skill?.noul ?? p1.answers?.need_skill?.probability ?? 0);
      if (needProb >= 0.45) {
        const probs = p1.answers?.top_skill?.probabilities || {};
        const ranked = Object.entries(probs)
          .sort((a, b) => Number(b[1]) - Number(a[1]))
          .slice(0, 3)
          .map(([name]) => skillIndex.find((s) => s.name === name))
          .filter(Boolean);
        if (!ranked.length && p1.answers?.top_skill?.choice) {
          const hit = skillIndex.find((s) => s.name === p1.answers.top_skill.choice);
          if (hit) ranked.push(hit);
        }
        if (ranked.length > 0) {
          const verifyQuestions = {};
          const top3Criteria = {};
          for (const s of ranked) {
            top3Criteria[s.name] = `${s.description || ''}\n${s.excerpt || ''}`.slice(0, 420);
            verifyQuestions[`fit_${s.name}`] = {
              type: 'noul',
              instructions: `Does the skill "${s.name}" directly help accomplish the user goal?`,
              criteria: top3Criteria[s.name],
            };
          }
          verifyQuestions.winner = {
            type: 'choice',
            instructions: 'Pick the single best-fitting skill among the top candidates.',
            criteria: top3Criteria,
          };
          const p2 = await callSystemOne({
            state: { goal: String(goal || '') },
            questions: verifyQuestions,
            apiKey,
            fetchImpl,
          });
          if (p2.ok) {
            selectedSkills = ranked
              .filter((s) => Number(p2.answers?.[`fit_${s.name}`]?.noul ?? 0) >= 0.55)
              .slice(0, 2)
              .map((s) => s.name);
            if (!selectedSkills.length && p2.answers?.winner?.choice) {
              const winName = p2.answers.winner.choice;
              if (Number(p2.answers?.[`fit_${winName}`]?.noul ?? 0) >= 0.48) selectedSkills = [winName];
            }
          }
        }
      }
    } else {
      // Fast local heuristic fallback over the full index
      const scored = skillIndex
        .map((s) => ({
          name: s.name,
          score:
            overlapScore(toks, s.name.replace(/-/g, ' ')) * 3 +
            overlapScore(toks, s.oneLiner || s.description || ''),
        }))
        .filter((x) => x.score >= 4)
        .sort((a, b) => b.score - a.score)
        .slice(0, 2);
      selectedSkills = scored.map((x) => x.name);
    }
  }

  return {
    recipe: recipeId,
    skills: selectedSkills,
    indexedCount: skillIndex.length,
    source: p1.ok ? 'jev' : 'heuristic',
    ms: Math.max(1, Math.round(performance.now() - t0)),
  };
}

/**
 * Single-pass file scorer (~300ms) over PROJECT.md + compact folder tree + recent git log.
 * Grounds Plan Cards in real files without a heavy AST indexer daemon.
 */
export async function scoreRelevantFiles({
  goal,
  projectMd = '',
  folderTree = [],
  recentGitLog = '',
  maxFiles = 5,
  apiKey,
  fetchImpl,
} = {}) {
  const t0 = performance.now();
  const candidates = [...new Set((folderTree || []).map((f) => String(f || '').trim()).filter(Boolean))].slice(0, 24);
  if (!candidates.length) {
    return { files: [], source: 'heuristic', ms: 1 };
  }

  const questions = {};
  candidates.forEach((fp, i) => {
    questions[`f_${i}`] = {
      type: 'score',
      instructions: `How likely is file \`${fp}\` to be needed for this goal?`,
      criteria: ['Irrelevant', 'Supporting context', 'Primary file to read or edit'],
    };
  });

  const res = await callSystemOne({
    state: {
      goal: String(goal || ''),
      project_summary: String(projectMd || '').slice(0, 1200),
      recent_commits: String(recentGitLog || '').slice(0, 600),
    },
    questions,
    apiKey,
    fetchImpl,
  });

  let files = [];
  if (res.ok && res.answers) {
    files = candidates
      .map((fp, i) => ({
        path: fp,
        score: Number(res.answers[`f_${i}`]?.score ?? 0),
      }))
      .filter((x) => x.score >= 0.45)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxFiles)
      .map((x) => x.path);
  } else {
    const toks = tokenize(goal);
    files = candidates
      .map((fp) => ({
        path: fp,
        score: overlapScore(toks, fp) + (recentGitLog.includes(fp) ? 1 : 0),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, maxFiles)
      .filter((x) => x.score > 0)
      .map((x) => x.path);
    if (!files.length) files = candidates.slice(0, Math.min(3, maxFiles));
  }

  return {
    files,
    source: res.ok ? 'jev' : 'heuristic',
    ms: Math.max(1, Math.round(performance.now() - t0)),
  };
}

/**
 * Noul gate: tiny read-only status checks auto-run; mutating or multi-step work bounces a Plan Card.
 */
export async function needsPlanCard({ goal, apiKey, fetchImpl } = {}) {
  const t0 = performance.now();
  const res = await callSystemOne({
    state: { goal: String(goal || '') },
    questions: {
      mutates_or_multistep: {
        type: 'noul',
        instructions:
          'Does this goal mutate files/code/external state, run multi-step work, or take more than ~2 minutes (as opposed to a quick read-only lookup)?',
      },
    },
    apiKey,
    fetchImpl,
  });

  if (res.ok && res.answers?.mutates_or_multistep) {
    const prob = Number(res.answers.mutates_or_multistep.noul ?? 0.5);
    return {
      needsPlan: prob >= 0.45,
      probability: prob,
      source: 'jev',
      ms: Math.max(1, Math.round(performance.now() - t0)),
    };
  }

  const lower = String(goal || '').trim().toLowerCase();
  const isStatusQuestion = /^(did |has |is |are |what'?s |status|check if |show me |list |how many |when did )/.test(lower) && /\?$/.test(lower);
  const hasImperativeMutation =
    /^(fix|build|edit|refactor|tighten|write|draft|deploy|ship|add|remove|delete|update|create|implement|migrate|cut)\b/.test(lower) ||
    (!isStatusQuestion &&
      /\b(fix|build|edit|refactor|tighten|write|draft|deploy|ship|add|remove|delete|update|create|implement|migrate|cut)\b/.test(
        lower
      ));
  const looksReadOnly =
    (isStatusQuestion || /^(status|check if |show me |list |how many |when did |remind |remember |note |summarize |explain |tell me |what |how |why )/.test(lower)) && !hasImperativeMutation;
  return {
    needsPlan: !looksReadOnly,
    probability: looksReadOnly ? 0.15 : 0.88,
    source: 'heuristic',
    ms: Math.max(1, Math.round(performance.now() - t0)),
  };
}

/**
 * Classify a live mid-run voice/text steer into tweak (live-inject), major_pivot (re-plan), or abort.
 */
export async function classifySteer({ nudge, activeRun = {}, apiKey, fetchImpl } = {}) {
  const t0 = performance.now();
  const res = await callSystemOne({
    state: {
      current_goal: String(activeRun.goal || ''),
      current_phase: String(activeRun.status || 'RUNNING'),
      user_nudge: String(nudge || ''),
    },
    questions: {
      kind: {
        type: 'choice',
        instructions: 'Classify how the user wants to steer the active run.',
        criteria: {
          tweak: 'A tactical adjustment or detail change that can be injected live without discarding current work.',
          major_pivot: 'A fundamental change in architecture, deliverable type, or goal requiring a pause and new Plan Card.',
          abort: 'Stop and cancel the run completely.',
        },
      },
    },
    apiKey,
    fetchImpl,
  });

  if (res.ok && res.answers?.kind?.choice) {
    return {
      kind: res.answers.kind.choice,
      confidence: Number(res.answers.kind.confidence ?? 0.85),
      source: 'jev',
      ms: Math.max(1, Math.round(performance.now() - t0)),
    };
  }

  const lower = String(nudge || '').toLowerCase();
  let kind = 'tweak';
  let confidence = 0.82;
  if (/\b(stop|cancel|abort|never\s*mind|kill it|drop it|forget it)\b/.test(lower)) {
    kind = 'abort';
    confidence = 0.94;
  } else if (/\b(scrap|start over|rewrite as|instead build|switch to a|completely different|pivot|throw away)\b/.test(lower)) {
    kind = 'major_pivot';
    confidence = 0.88;
  }
  return {
    kind,
    confidence,
    source: 'heuristic',
    ms: Math.max(1, Math.round(performance.now() - t0)),
  };
}

/**
 * Classify adversarial reviewer findings into real_bug, design_fork, or style_nit.
 * Style nits stay silent; real bugs trigger silent builder fix loop; design forks escalate to Needs Me.
 */
export async function triageReviewFindings({ findings = [], apiKey, fetchImpl } = {}) {
  const t0 = performance.now();
  const list = (Array.isArray(findings) ? findings : [findings])
    .map((f) => (typeof f === 'string' ? { text: f } : f))
    .filter((f) => f && String(f.text || f.summary || '').trim());

  if (!list.length) {
    return {
      findings: [],
      hasRealBug: false,
      hasDesignFork: false,
      escalate: false,
      nitsSuppressed: 0,
      source: 'heuristic',
      ms: 1,
    };
  }

  const questions = {};
  list.slice(0, 12).forEach((f, i) => {
    questions[`k_${i}`] = {
      type: 'choice',
      instructions: `Classify review finding #${i + 1}: "${String(f.text || f.summary).slice(0, 260)}"`,
      criteria: {
        real_bug: 'Correctness bug, security issue, data loss, broken test, or regression that must be fixed.',
        design_fork: 'Strategic/product tradeoff or ambiguous requirement needing human judgment.',
        style_nit: 'Minor formatting, naming preference, comment wording, or cosmetic lint nit.',
      },
    };
  });

  const res = await callSystemOne({
    state: { count: list.length },
    questions,
    apiKey,
    fetchImpl,
  });

  const classified = list.map((f, i) => {
    const text = String(f.text || f.summary).trim();
    let severity = 'style_nit';
    if (res.ok && res.answers?.[`k_${i}`]?.choice) {
      severity = res.answers[`k_${i}`].choice;
    } else {
      const l = text.toLowerCase();
      if (/\b(bug|crash|security|leak|race|broken|fail|regression|edge case|null|undefined|corrupt|xss|injection|wrong)\b/.test(l)) {
        severity = 'real_bug';
      } else if (/\b(tradeoff|product decision|pricing|ux choice|fork|option a|option b|ask user|ambiguous|breaking change)\b/.test(l)) {
        severity = 'design_fork';
      } else {
        severity = 'style_nit';
      }
    }
    return { ...f, text, severity };
  });

  const hasRealBug = classified.some((c) => c.severity === 'real_bug');
  const hasDesignFork = classified.some((c) => c.severity === 'design_fork');
  const nitsSuppressed = classified.filter((c) => c.severity === 'style_nit').length;

  return {
    findings: classified,
    hasRealBug,
    hasDesignFork,
    escalate: hasDesignFork,
    nitsSuppressed,
    source: res.ok ? 'jev' : 'heuristic',
    ms: Math.max(1, Math.round(performance.now() - t0)),
  };
}

/**
 * Extract clean, structured Working Rules from natural spoken or typed preferences.
 */
export async function extractWorkingRules({ utterance, existingRules = [], apiKey, fetchImpl } = {}) {
  const t0 = performance.now();
  const raw = String(utterance || '').trim();
  if (!raw) return { rules: [], source: 'heuristic', ms: 1 };

  // Split natural sentences/clauses into concise candidate rules, deduplicating against existingRules.
  const existingSet = new Set(existingRules.map((r) => String(r).trim().toLowerCase()));
  const pieces = raw
    .split(/(?:[.!?;\n]+|\band also\b|\balso\b)/i)
    .map((s) =>
      s
        .trim()
        .replace(/^(for\s+[a-z0-9_-]+,?\s*|please\s+|make sure\s+(to\s+|you\s+)?|remember\s+to\s+)/i, '')
        .trim()
    )
    .filter((s) => s.length >= 8)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1).replace(/\.$/, '') + '.');

  const unique = [];
  for (const r of pieces) {
    const key = r.toLowerCase();
    if (!existingSet.has(key) && !unique.some((u) => u.toLowerCase() === key)) {
      unique.push(r);
    }
  }
  const candidates = unique.slice(0, 4);

  // If Jev key is present, filter out non-rule filler sentences via parallel Noul
  if (apiKey && candidates.length > 0) {
    const questions = {};
    candidates.forEach((c, i) => {
      questions[`r_${i}`] = {
        type: 'noul',
        instructions: `Is "${c}" a reusable project working rule, constraint, or preference?`,
      };
    });
    const res = await callSystemOne({ state: { utterance: raw }, questions, apiKey, fetchImpl });
    if (res.ok && res.answers) {
      const kept = candidates.filter((_, i) => Number(res.answers[`r_${i}`]?.noul ?? 0) >= 0.45);
      return {
        rules: kept.length ? kept : candidates.slice(0, 2),
        source: 'jev',
        ms: Math.max(1, Math.round(performance.now() - t0)),
      };
    }
  }

  return {
    rules: candidates,
    source: 'heuristic',
    ms: Math.max(1, Math.round(performance.now() - t0)),
  };
}
