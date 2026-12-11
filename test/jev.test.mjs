import test from 'node:test';
import assert from 'node:assert/strict';
import {
  routeAndPickWorker,
  pickSkillsAndRecipe,
  scoreRelevantFiles,
  needsPlanCard,
  classifySteer,
  triageReviewFindings,
  extractWorkingRules,
  pickReviewerFor,
} from '../home/jev.mjs';

const PROJECTS = [
  { slug: 'mim', title: 'MIM', summary: 'Messaging & companion harness', repos: ['/tmp/aim2'] },
  { slug: 'arcana', title: 'Arcana', summary: 'Enterprise AI study & FinOps magazine', repos: ['/tmp/arcana'] },
];

const WORKERS = [
  { id: 'claude', transport: 'local-mac', capabilities: ['filesystem', 'git', 'code'], live_health: 'ready' },
  { id: 'codex', transport: 'local-mac', capabilities: ['filesystem', 'git', 'code'], live_health: 'ready' },
  { id: 'agy', transport: 'local-mac', capabilities: ['filesystem', 'git', 'browser'], live_health: 'ready' },
  { id: 'grok', transport: 'cloud-api', capabilities: ['web', 'x-live', '24x7-cloud'], live_health: 'ready' },
];

const RECIPES = [
  { id: 'adversarial-review', title: 'Adversarial Review', summary: 'Builder + different-family reviewer' },
  { id: 'superpower-handoff', title: 'Superpower Handoff', summary: 'Cloud scout to local builder' },
  { id: 'context-isolated-distill', title: 'Context-Isolated Distill', summary: 'Deep research distilled to 1-page brief' },
  { id: 'silent-watch', title: 'Silent Watch & Escalate', summary: 'Recurring pulse silent unless anomaly' },
];

test('Jev: pickReviewerFor always chooses a different model family', () => {
  assert.notEqual(pickReviewerFor('claude', WORKERS), 'claude');
  assert.equal(pickReviewerFor('claude', WORKERS), 'codex');
  assert.equal(pickReviewerFor('codex', WORKERS), 'claude');
});

test('Jev: routeAndPickWorker uses TypeSafe /v1/systemone when API key is provided', async () => {
  let calledUrl = '';
  const fakeFetch = async (url, opts) => {
    calledUrl = url;
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'jev-latest');
    return {
      ok: true,
      async json() {
        return {
          answers: {
            project: { choice: 'arcana', confidence: 0.94 },
            builder: { choice: 'agy', confidence: 0.89 },
          },
        };
      },
    };
  };
  const r = await routeAndPickWorker({
    goal: 'Audit the 2027 Enterprise AI study tables',
    projects: PROJECTS,
    workers: WORKERS,
    apiKey: 'ts_test_key',
    fetchImpl: fakeFetch,
  });
  assert.equal(calledUrl, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(r.source, 'jev');
  assert.equal(r.project, 'arcana');
  assert.equal(r.builder, 'agy');
  assert.equal(r.reviewer, 'claude');
});

test('Jev: pickSkillsAndRecipe runs 2-pass progressive disclosure over 150+ skills', async () => {
  const bigSkillIndex = Array.from({ length: 160 }, (_, i) => ({
    name: i === 42 ? 'arcana-signal-editor' : `skill-${i}`,
    oneLiner: i === 42 ? 'Transforms rough takes into publication-grade Arcana Research output' : `Helper skill number ${i}`,
    description: i === 42 ? 'Editorial pass for Arcana Research signals and newsletter writing.' : `Generic utility ${i}`,
    excerpt: 'Follow Arcana house style.',
    path: `/tmp/skills/${i}/SKILL.md`,
  }));

  let calls = 0;
  const fakeFetch = async (_url, opts) => {
    calls += 1;
    const body = JSON.parse(opts.body);
    if (calls === 1) {
      assert.ok(Object.keys(body.questions.top_skill.criteria).length === 160);
      return {
        ok: true,
        async json() {
          return {
            answers: {
              recipe: { choice: 'context-isolated-distill' },
              need_skill: { noul: 0.91 },
              top_skill: {
                choice: 'arcana-signal-editor',
                probabilities: { 'arcana-signal-editor': 0.86, 'skill-1': 0.04, 'skill-2': 0.02 },
              },
            },
          };
        },
      };
    }
    return {
      ok: true,
      async json() {
        return {
          answers: {
            'fit_arcana-signal-editor': { noul: 0.93 },
            'fit_skill-1': { noul: 0.05 },
            'fit_skill-2': { noul: 0.02 },
            winner: { choice: 'arcana-signal-editor' },
          },
        };
      },
    };
  };

  const r = await pickSkillsAndRecipe({
    goal: 'Polish this Arcana signal draft for the newsletter',
    skillIndex: bigSkillIndex,
    recipes: RECIPES,
    apiKey: 'ts_test_key',
    fetchImpl: fakeFetch,
  });
  assert.equal(calls, 2);
  assert.equal(r.indexedCount, 160);
  assert.equal(r.recipe, 'context-isolated-distill');
  assert.deepEqual(r.skills, ['arcana-signal-editor']);
});

test('Jev: scoreRelevantFiles, needsPlanCard, classifySteer, triageReviewFindings, extractWorkingRules (heuristic offline)', async () => {
  const files = await scoreRelevantFiles({
    goal: 'Cut cold-start daemon bundle size in build-daemon and vector db',
    folderTree: ['README.md', 'src/db/vector.ts', 'scripts/build-daemon.mjs', 'docs/notes.md'],
    recentGitLog: 'abc1234 touch src/db/vector.ts',
    apiKey: '',
  });
  assert.ok(files.files.includes('src/db/vector.ts'));
  assert.ok(files.files.includes('scripts/build-daemon.mjs'));

  const readOnly = await needsPlanCard({ goal: 'Did the deploy finish?', apiKey: '' });
  assert.equal(readOnly.needsPlan, false);
  const mutating = await needsPlanCard({ goal: 'Refactor phone sync and add WebSocket hub', apiKey: '' });
  assert.equal(mutating.needsPlan, true);

  const s1 = await classifySteer({ nudge: 'Use tabs instead of stacked tables', apiKey: '' });
  assert.equal(s1.kind, 'tweak');
  const s2 = await classifySteer({ nudge: 'Scrap the native view and rewrite as a web PWA instead', apiKey: '' });
  assert.equal(s2.kind, 'major_pivot');
  const s3 = await classifySteer({ nudge: 'Stop and cancel the run', apiKey: '' });
  assert.equal(s3.kind, 'abort');

  const tri = await triageReviewFindings({
    findings: [
      'Minor formatting preference on trailing semicolon',
      'Null pointer crash edge case when weighted median is empty',
      'Product decision tradeoff: keep free tier or gate behind paid',
    ],
    apiKey: '',
  });
  assert.equal(tri.nitsSuppressed, 1);
  assert.equal(tri.hasRealBug, true);
  assert.equal(tri.hasDesignFork, true);
  assert.equal(tri.escalate, true);

  const rules = await extractWorkingRules({
    utterance: 'For MIM, keep diffs under 150 lines. Never wake my phone for lint nits.',
    existingRules: [],
    apiKey: '',
  });
  assert.equal(rules.rules.length, 2);
});
