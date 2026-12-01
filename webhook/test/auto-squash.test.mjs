import assert from 'node:assert/strict';
import test from 'node:test';
import { processPullRequest } from '../worker.mjs';
import { formatMarker } from '../review-format.mjs';

const path = '/repos/kaihendry/example/pulls/42';
const bot = 'example-reviewer[bot]';
const job = { number: 42, head: 'a'.repeat(40) };

function scenario(decision = 'approve') {
  const pr = { state: 'open', draft: false, head: { sha: job.head },
    base: { sha: 'b'.repeat(40), ref: 'main', repo: { id: 1479056322 } } };
  const state = { reviews: [], merges: [], minimized: [], assessments: 0, pr, settings: {} };
  const json = value => ({ json: async () => structuredClone(value) });
  const api = async (route, options = {}) => {
    if (route === path) return json(pr);
    if (route === path + '/reviews?per_page=100&page=1') return json(state.reviews);
    if (route === '/graphql') {
      const { query, variables } = JSON.parse(options.body);
      if (variables.ids) {
        const nodes = variables.ids.map(id => ({ id, isMinimized: state.minimized.includes(id) }));
        return json({ data: { nodes } });
      }
      assert.match(query, /classifier: OUTDATED/);
      state.minimized.push(variables.id);
      return json({ data: { minimizeComment: { minimizedComment: { isMinimized: true } } } });
    }
    if (route === path + '/reviews' && options.method === 'POST') {
      const submitted = JSON.parse(options.body);
      const id = state.reviews.length + 1;
      const review = { ...submitted, id, node_id: 'review-' + id, state: { APPROVE: 'APPROVED', COMMENT: 'COMMENTED' }[submitted.event], user: { login: bot } };
      state.reviews.push(review);
      return json(review);
    }
    if (route.startsWith(path + '/reviews/')) {
      state.settings.beforeMerge?.();
      return json(state.reviews.find(review => review.id === Number(route.split('/').at(-1))));
    }
    if (route === path + '/merge') {
      assert.equal(options.method, 'PUT');
      const request = JSON.parse(options.body);
      state.merges.push(request);
      state.settings.atMerge?.();
      if (request.sha !== pr.head.sha) throw Object.assign(new Error('Head changed'), { status: 409 });
      if (state.settings.blocked) throw Object.assign(new Error('Merge blocked'), { status: 405 });
      pr.state = 'closed';
      return json({ merged: true, sha: 'f'.repeat(40) });
    }
    assert.fail(route);
  };
  state.run = () => processPullRequest(job, bot, api, async () => {
    state.assessments++;
    return { decision, summary: 'Sample verdict.', model: null };
  });
  return state;
}

test('a held review is posted once and redelivery never calls merge', async () => {
  const s = scenario('hold');
  await s.run();
  await s.run();
  assert.equal(s.reviews[0].state, 'COMMENTED');
  assert.equal(s.reviews.length, 1);
  assert.equal(s.assessments, 1);
  assert.equal(s.pr.state, 'open');
  assert.deepEqual(s.merges, []);
});

test('resumes a blocked squash without reviewing twice and ignores a merged PR', async () => {
  const s = scenario();
  s.settings.blocked = true;
  await assert.rejects(s.run(), /Merge blocked/);
  assert.equal(s.pr.state, 'open');
  s.settings.blocked = false;
  await s.run();
  await s.run();
  assert.equal(s.assessments, 1);
  assert.equal(s.reviews.length, 1);
  assert.deepEqual(s.merges, Array(2).fill({ merge_method: 'squash', sha: job.head }));
});

test('a push racing the merge request cannot merge the newer head', async () => {
  const s = scenario();
  s.settings.atMerge = () => { s.pr.head.sha = 'c'.repeat(40); };
  await s.run();
  assert.equal(s.pr.state, 'open');
  assert.deepEqual(s.merges, [{ merge_method: 'squash', sha: job.head }]);
});

for (const [name, change] of [
  ['new head', s => { s.pr.head.sha = 'c'.repeat(40); }],
  ['retargeted PR', s => { s.pr.base.ref = 'release'; }],
  ['draft PR', s => { s.pr.draft = true; }],
  ['dismissed approval', s => { s.reviews[0].state = 'DISMISSED'; }],
]) {
  test('skips merge after a ' + name, async () => {
    const s = scenario();
    s.settings.beforeMerge = () => change(s);
    await s.run();
    assert.deepEqual(s.merges, []);
  });
}

test('collapses only superseded managed bot reviews and keeps the held verdict visible on redelivery', async () => {
  const s = scenario('hold');
  const oldHead = 'c'.repeat(40);
  const body = formatMarker + '\n<!-- example-reviewer:' + oldHead + ':' + s.pr.base.sha + ' -->';
  const old = { id: 1, node_id: 'old', body, state: 'DISMISSED', commit_id: oldHead, user: { login: bot } };
  s.reviews.push(old,
    { ...old, id: 2, node_id: 'hidden' },
    { ...old, id: 3, node_id: 'human', user: { login: 'kaihendry' } },
    { ...old, id: 4, node_id: 'other', body: 'An unrelated comment' });
  s.minimized.push('hidden');
  await s.run();
  await s.run();
  assert.deepEqual(s.minimized, ['hidden', 'old']);
  assert.equal(s.reviews.at(-1).state, 'COMMENTED');
  assert.equal(s.reviews.at(-1).commit_id, job.head);
  assert.equal(s.assessments, 1);
  assert.deepEqual(s.merges, []);
});

test('keeps the earlier feedback visible if the new head moves before the verdict is published', async () => {
  const s = scenario('hold');
  const oldHead = 'c'.repeat(40);
  s.reviews.push({ id: 1, node_id: 'old', state: 'COMMENTED', user: { login: bot }, commit_id: oldHead,
    body: '<!-- example-reviewer:' + oldHead + ':' + s.pr.base.sha + ' -->' });
  const readApi = async (route, options) => {
    assert.equal(options, undefined);
    assert.ok(route === path || route === path + '/reviews?per_page=100&page=1');
    return { json: async () => route === path ? structuredClone(s.pr) : s.reviews };
  };
  await processPullRequest(job, bot, readApi, async () => {
    s.pr.head.sha = 'd'.repeat(40);
    return { decision: 'hold', summary: 'Superseded job.', model: null };
  });
  assert.equal(s.reviews.length, 1);
});
