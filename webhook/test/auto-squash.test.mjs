import assert from 'node:assert/strict';
import test from 'node:test';
import { processPullRequest } from '../worker.mjs';

const repo = '/repos/kaihendry/example';
const path = repo + '/pulls/42';
const commentsPath = repo + '/issues/42/comments';
const app = { bot: 'example-reviewer[bot]', appId: 123 };
const job = { number: 42, head: 'a'.repeat(40) };
const click = '62743004-58bb-4376-9373-18a36d599a27';

function scenario(decision = 'approve') {
  const pr = { state: 'open', draft: false, head: { sha: job.head }, user: { id: 1 },
    base: { sha: 'b'.repeat(40), ref: 'main', repo: { id: 1479056322 } } };
  const state = { checks: [], comments: [], merges: [], priors: [], assessments: 0, pr, decision };
  const json = value => ({ json: async () => structuredClone(value) });
  const api = async (route, options = {}) => {
    const data = options.body && JSON.parse(options.body);
    if (route === path) return json(pr);
    if (route === path + '/reviews?per_page=100&page=1') return json([]);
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
    if (route === commentsPath + '?per_page=100&page=1') {
      state.beforeMerge?.();
      return json(state.comments);
    }
    if (route === commentsPath && options.method === 'POST') {
      const comment = { ...data, id: state.comments.length + 1, user: { login: app.bot } };
      state.comments.push(comment);
      return json(comment);
    }
    if (route.startsWith(repo + '/issues/comments/') && options.method === 'PATCH') {
      const comment = state.comments.find(item => item.id === Number(route.split('/').at(-1)));
      return json(Object.assign(comment, data));
    }
    if (route === path + '/merge' && options.method === 'PUT') {
      state.merges.push(data);
      state.atMerge?.();
      if (data.sha !== pr.head.sha) throw Object.assign(new Error('Head changed'), { status: 409 });
      if (state.refuse) {
        pr.mergeable_state = state.refuse;
        throw Object.assign(new Error('Merge blocked'), { status: 405 });
      }
      pr.state = 'closed';
      return json({ merged: true, sha: 'f'.repeat(40) });
    }
    assert.fail(route);
  };
  state.run = (event = job) => processPullRequest(event, app, api, async (route, client, current, prior) => {
    ++state.assessments;
    state.priors.push(prior);
    state.duringReview?.();
    return { decision: state.decision, summary: 'Sample verdict.', model: 'eu.anthropic.claude-sonnet-5-5',
      usage: { inputTokens: 10, outputTokens: 5 } };
  });
  return state;
}

function legacyRun(id, externalId, conclusion) {
  return { id, app: { id: app.appId }, name: 'AgentCore review', head_sha: job.head, external_id: externalId,
    status: 'completed', conclusion, details_url: 'https://github.com/kaihendry/example/pull/42/checks?check_run_id=' + id,
    output: { summary: '**Approved.** Legacy verdict\\.' } };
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

test('a pending required check retries the squash through SQS without reviewing twice', async () => {
  const s = scenario();
  for (const state of ['blocked', 'unknown', 'dirty']) {
    s.refuse = state;
    await assert.rejects(s.run(), /Merge blocked/);
    assert.equal(s.pr.state, 'open');
  }
  delete s.refuse;
  await s.run();
  await s.run();
  assert.equal(s.assessments, 1);
  assert.deepEqual(s.checks.map(run => run.conclusion), ['success']);
  assert.deepEqual(s.merges, Array(4).fill({ merge_method: 'squash', sha: job.head }));
  assert.equal(s.pr.state, 'closed');
});

test('a PR behind main stays open without a retry until its updated head is reviewed', async () => {
  const s = scenario();
  s.refuse = 'behind';
  await s.run();
  assert.equal(s.pr.state, 'open');
  delete s.refuse;
  s.pr.head.sha = 'c'.repeat(40);
  await s.run({ ...job, head: s.pr.head.sha });
  assert.equal(s.assessments, 2);
  assert.deepEqual(s.merges.map(merge => merge.sha), [job.head, s.pr.head.sha]);
  assert.equal(s.pr.state, 'closed');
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

test('a new head updates the single managed comment and ignores look-alike human comments', async () => {
  const s = scenario('hold');
  s.comments.push({ id: 40, user: { login: 'kaihendry' }, body: '<!-- example-reviewer:check-summary -->' });
  await s.run();
  s.pr.head.sha = 'c'.repeat(40);
  s.decision = 'approve';
  await s.run({ ...job, head: s.pr.head.sha });
  assert.deepEqual(s.checks.map(run => run.conclusion), ['failure', 'success']);
  assert.equal(s.comments.length, 2);
  assert.equal(s.comments[0].body, '<!-- example-reviewer:check-summary -->');
  assert.match(s.comments[1].body, /ccccccc/);
  assert.match(s.comments[1].body, /Approved/);
  assert.equal(s.merges[0].sha, s.pr.head.sha);
});

test('a different app cannot supply a successful check', async () => {
  const s = scenario('hold');
  s.checks.push({ app: { id: 456 }, head_sha: job.head, id: 9, name: 'AgentCore review',
    external_id: 'pr/42', status: 'completed', conclusion: 'success' });
  await s.run();
  assert.equal(s.checks.at(-1).conclusion, 'failure');
  assert.deepEqual(s.merges, []);
});

test('infrastructure problems block the check and retry the model', async () => {
  const s = scenario('hold');
  s.duringReview = () => { throw new Error('Reviewer output unusable: stop reason max_tokens'); };
  await assert.rejects(s.run(), /unusable/);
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

test('a fresh base on the same head reuses the verdict and retries the pinned squash', async () => {
  const s = scenario();
  s.refuse = 'blocked';
  await assert.rejects(s.run(), /Merge blocked/);
  s.pr.base.sha = 'd'.repeat(40);
  s.decision = 'hold';
  delete s.refuse;
  await s.run({ ...job, base: s.pr.base.sha });
  assert.equal(s.assessments, 1);
  assert.deepEqual(s.checks.map(run => run.external_id), ['pr/42']);
  assert.deepEqual(s.merges, Array(2).fill({ merge_method: 'squash', sha: job.head }));
  assert.equal(s.pr.state, 'closed');
});

test('a legacy base-pinned verdict on the same head is reused after main moves', async () => {
  const s = scenario('hold');
  s.checks.push(legacyRun(1, 'pr/42/base/' + 'e'.repeat(40), 'success'));
  await s.run();
  assert.equal(s.assessments, 0);
  assert.equal(s.comments.length, 1);
  assert.deepEqual(s.merges, [{ merge_method: 'squash', sha: job.head }]);
});

test('a legacy re-run ID still stops a delayed redelivery from superseding a newer verdict', async () => {
  const s = scenario();
  s.checks.push(legacyRun(1, 'pr/42/base/' + 'e'.repeat(40) + '/rerun/' + click, 'failure'),
    legacyRun(2, 'pr/42', 'failure'));
  await s.run({ ...job, rerun: click });
  assert.equal(s.assessments, 0);
  assert.equal(s.checks.length, 2);
  assert.deepEqual(s.merges, []);
});

test('each explicit re-run weighs the prior hold, and redelivery reuses its result', async () => {
  const s = scenario('hold');
  await s.run();
  const first = { ...job, rerun: click };
  const second = { ...job, rerun: 'b21f42d7-86ff-40f4-87ad-33e5048b0238' };
  await s.run(first);
  await s.run(first);
  await s.run(second);
  await s.run(first);
  await s.run();
  assert.equal(s.assessments, 3);
  assert.deepEqual(s.priors, [undefined, 'Sample verdict.', 'Sample verdict.']);
  assert.deepEqual(s.checks.map(run => run.external_id), ['pr/42', 'pr/42/rerun/' + click, 'pr/42/rerun/' + second.rerun]);
  assert.deepEqual(s.checks.map(run => run.conclusion), ['failure', 'failure', 'failure']);
  assert.equal(s.comments.length, 1);
  assert.match(s.comments[0].body, /check_run_id=3/);
  assert.deepEqual(s.merges, []);
});

test('an interrupted re-run keeps the prior hold when SQS retries it', async () => {
  const s = scenario('hold');
  await s.run();
  s.duringReview = () => { throw new Error('Reviewer output unusable: malformed JSON'); };
  await assert.rejects(s.run({ ...job, rerun: click }), /unusable/);
  delete s.duringReview;
  s.decision = 'approve';
  await s.run({ ...job, rerun: click });
  assert.deepEqual(s.priors, [undefined, 'Sample verdict.', 'Sample verdict.']);
  assert.deepEqual(s.checks.map(run => run.conclusion), ['failure', 'action_required', 'success']);
  assert.deepEqual(s.merges, [{ merge_method: 'squash', sha: job.head }]);
});

test('a re-run requested on an old PR head cannot review or merge the new head', async () => {
  const s = scenario();
  s.pr.head.sha = 'c'.repeat(40);
  await s.run({ ...job, rerun: click });
  assert.equal(s.assessments, 0);
  assert.deepEqual(s.merges, []);
});
