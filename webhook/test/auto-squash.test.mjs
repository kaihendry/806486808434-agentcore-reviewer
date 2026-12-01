import assert from 'node:assert/strict';
import test from 'node:test';
import { processPullRequest } from '../worker.mjs';

const repo = '/repos/kaihendry/example';
const path = repo + '/pulls/42';
const commentsPath = repo + '/issues/42/comments';
const app = { bot: 'example-reviewer[bot]', appId: 123 };
const job = { number: 42, head: 'a'.repeat(40) };

function scenario(decision = 'approve') {
  const pr = { state: 'open', draft: false, head: { sha: job.head },
    base: { sha: 'b'.repeat(40), ref: 'main', repo: { id: 1479056322 } } };
  const state = { checks: [], comments: [], reviews: [], minimized: [], merges: [], assessments: 0, pr, decision };
  const json = value => ({ json: async () => structuredClone(value) });
  const api = async (route, options = {}) => {
    const data = options.body && JSON.parse(options.body);
    if (route === path) return json(pr);
    if (route.startsWith(repo + '/commits/')) {
      const url = new URL(route, 'https://api.github.com');
      const sha = url.pathname.split('/')[5];
      assert.equal(url.searchParams.get('app_id'), String(app.appId));
      assert.equal(url.searchParams.get('check_name'), 'AgentCore review');
      assert.ok(['latest', 'all'].includes(url.searchParams.get('filter')));
      return json({ check_runs: state.checks.filter(run => run.head_sha === sha) });
    }
    if (route === repo + '/check-runs' && options.method === 'POST') {
      assert.equal(data.status, 'in_progress');
      const run = { ...data, id: state.checks.length + 1, app: { id: app.appId } };
      state.checks.push(run);
      return json(run);
    }
    if (route.startsWith(repo + '/check-runs/') && options.method === 'PATCH') {
      const run = state.checks.find(item => item.id === Number(route.split('/').at(-1)));
      return json(Object.assign(run, data));
    }
    if (route === commentsPath + '?per_page=100&page=1') return json(state.comments);
    if (route === commentsPath && options.method === 'POST') {
      const comment = { ...data, id: state.comments.length + 1, user: { login: app.bot } };
      state.comments.push(comment);
      return json(comment);
    }
    if (route.startsWith(repo + '/issues/comments/') && options.method === 'PATCH') {
      const comment = state.comments.find(item => item.id === Number(route.split('/').at(-1)));
      return json(Object.assign(comment, data));
    }
    if (route === path + '/reviews?per_page=100&page=1') {
      state.beforeMerge?.();
      return json(state.reviews);
    }
    if (route === '/graphql') {
      const { query, variables } = data;
      if (variables.ids) return json({ data: { nodes: variables.ids.map(id => ({ id, isMinimized: state.minimized.includes(id) })) } });
      assert.match(query, /classifier: OUTDATED/);
      state.minimized.push(variables.id);
      return json({ data: {} });
    }
    if (route === path + '/merge' && options.method === 'PUT') {
      state.merges.push(data);
      state.atMerge?.();
      if (data.sha !== pr.head.sha) throw Object.assign(new Error('Head changed'), { status: 409 });
      if (state.blocked) throw Object.assign(new Error('Merge blocked'), { status: 405 });
      pr.state = 'closed';
      return json({ merged: true, sha: 'f'.repeat(40) });
    }
    assert.fail(route);
  };
  state.run = (event = job) => processPullRequest(event, app, api, async () => {
    ++state.assessments;
    state.duringReview?.();
    return { decision: state.decision, summary: 'Sample verdict.', model: null };
  });
  return state;
}

test('a held review fails the check once, keeps the PR open and publishes one visible diagram', async () => {
  const s = scenario('hold');
  await s.run();
  await s.run();
  assert.deepEqual(s.checks.map(run => run.conclusion), ['failure']);
  assert.equal(s.comments.length, 1);
  assert.match(s.comments[0].body, /flowchart LR/);
  assert.ok(s.comments[0].body.includes(s.checks[0].details_url));
  assert.equal(s.assessments, 1);
  assert.equal(s.pr.state, 'open');
  assert.deepEqual(s.merges, []);
});

test('resumes a blocked squash without reviewing twice and ignores a merged PR', async () => {
  const s = scenario();
  s.blocked = true;
  await assert.rejects(s.run(), /Merge blocked/);
  assert.equal(s.pr.state, 'open');
  s.blocked = false;
  await s.run();
  await s.run();
  assert.equal(s.assessments, 1);
  assert.deepEqual(s.checks.map(run => run.conclusion), ['success']);
  assert.deepEqual(s.merges, Array(2).fill({ merge_method: 'squash', sha: job.head }));
});

test('a push racing the merge request cannot merge the newer head', async () => {
  const s = scenario();
  s.atMerge = () => { s.pr.head.sha = 'c'.repeat(40); };
  await s.run();
  assert.equal(s.pr.state, 'open');
  assert.deepEqual(s.merges, [{ merge_method: 'squash', sha: job.head }]);
});

for (const [name, change] of [
  ['new head', s => { s.pr.head.sha = 'c'.repeat(40); }],
  ['retargeted PR', s => { s.pr.base.ref = 'release'; }],
  ['draft PR', s => { s.pr.draft = true; }],
  ['superseded check', s => { s.checks[0].conclusion = 'cancelled'; }],
]) {
  test('skips merge after a ' + name, async () => {
    const s = scenario();
    s.beforeMerge = () => change(s);
    await s.run();
    assert.deepEqual(s.merges, []);
  });
}

test('a new head updates the existing feedback and only collapses managed legacy reviews', async () => {
  const s = scenario('hold');
  const legacy = { id: 1, node_id: 'old', body: '<!-- example-reviewer:' + job.head + ':' + s.pr.base.sha + ' -->',
    commit_id: job.head, state: 'COMMENTED', user: { login: app.bot } };
  s.reviews.push(legacy, { ...legacy, node_id: 'human', user: { login: 'kaihendry' } });
  s.comments.push({ id: 40, user: { login: 'kaihendry' }, body: '<!-- example-reviewer:check-summary -->' });
  await s.run();
  s.pr.head.sha = 'c'.repeat(40);
  s.decision = 'approve';
  await s.run({ ...job, head: s.pr.head.sha });
  assert.deepEqual(s.minimized, ['old']);
  assert.deepEqual(s.checks.map(run => run.conclusion), ['failure', 'success']);
  assert.equal(s.comments.length, 2);
  assert.match(s.comments[1].body, /ccccccc/);
  assert.match(s.comments[1].body, /Approved/);
  assert.equal(s.merges[0].sha, s.pr.head.sha);
});

test('a different app cannot supply a successful check', async () => {
  const s = scenario('hold');
  s.checks.push({ app: { id: 456 }, head_sha: job.head, id: 9, name: 'AgentCore review',
    external_id: 'pr/42/base/' + s.pr.base.sha, status: 'completed', conclusion: 'success' });
  await s.run();
  assert.equal(s.checks.at(-1).conclusion, 'failure');
  assert.deepEqual(s.merges, []);
});

test('infrastructure problems block the check and retry the model', async () => {
  const s = scenario('hold');
  s.duringReview = () => { throw new Error('Model unavailable'); };
  await assert.rejects(s.run(), /Model unavailable/);
  assert.equal(s.checks[0].conclusion, 'action_required');
  assert.equal(s.comments.length, 0);
  delete s.duringReview;
  await s.run();
  assert.equal(s.checks.at(-1).conclusion, 'failure');
  assert.equal(s.assessments, 2);
  assert.deepEqual(s.merges, []);
});

test('a head moving during inference never receives success or replaces visible feedback', async () => {
  const s = scenario();
  s.duringReview = () => { s.pr.head.sha = 'c'.repeat(40); };
  await s.run();
  assert.equal(s.checks[0].conclusion, 'cancelled');
  assert.equal(s.comments.length, 0);
  assert.deepEqual(s.merges, []);
});

test('a changed base requires a fresh assessment even on the same head', async () => {
  const s = scenario();
  s.blocked = true;
  await assert.rejects(s.run(), /Merge blocked/);
  s.pr.base.sha = 'd'.repeat(40);
  s.decision = 'hold';
  await s.run();
  assert.deepEqual(s.checks.map(run => run.conclusion), ['success', 'failure']);
  assert.equal(s.merges.length, 1);
  assert.equal(s.comments.length, 1);
});

test('each explicit re-run assesses the same commit afresh and redelivery reuses its result', async () => {
  const s = scenario('hold');
  await s.run();
  const first = { ...job, rerun: '62743004-58bb-4376-9373-18a36d599a27' };
  const second = { ...job, rerun: 'b21f42d7-86ff-40f4-87ad-33e5048b0238' };
  await s.run(first);
  await s.run(first);
  await s.run(second);
  await s.run(first);
  await s.run();
  assert.equal(s.assessments, 3);
  assert.deepEqual(s.checks.map(run => run.conclusion), ['failure', 'failure', 'failure']);
  assert.equal(s.comments.length, 1);
  assert.match(s.comments[0].body, /check_run_id=3/);
  assert.deepEqual(s.merges, []);
});

test('a re-run reviews the current base and can squash exactly the reviewed head after a pass', async () => {
  const s = scenario('hold');
  await s.run();
  s.decision = 'approve';
  s.pr.base.sha = 'c'.repeat(40);
  await s.run({ ...job, rerun: '62743004-58bb-4376-9373-18a36d599a27' });
  assert.deepEqual(s.checks.map(run => run.conclusion), ['failure', 'success']);
  assert.ok(s.checks[1].external_id.includes(s.pr.base.sha));
  assert.deepEqual(s.merges, [{ merge_method: 'squash', sha: job.head }]);
});

test('a re-run requested on an old PR head cannot review or merge the new head', async () => {
  const s = scenario();
  s.pr.head.sha = 'c'.repeat(40);
  await s.run({ ...job, rerun: '62743004-58bb-4376-9373-18a36d599a27' });
  assert.equal(s.assessments, 0);
  assert.deepEqual(s.merges, []);
});
