import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPR, rerunOf, webhookJob } from '../jobs.mjs';
import { queueSuiteReviews } from '../worker.mjs';

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const delivery = '88a90624-820b-4ca0-b104-13c86d57577c';
const check = { id: 741, app: { id: 6006477 }, name: 'AgentCore review', head_sha: head,
  external_id: 'pr/3/base/' + base, pull_requests: [] };

test('accepts single-check and suite re-runs, including fork checks without PR references', () => {
  const event = { action: 'rerequested', check_run: check, check_suite: check };
  assert.deepEqual(webhookJob('check_run', event, delivery), { number: 3, head, rerun: delivery });
  assert.deepEqual(webhookJob('check_suite', event, delivery), { suiteId: 741, head, rerun: delivery });
  assert.throws(() => webhookJob('check_run', event, ''), /Invalid re-run/);
});

test('reads head-only and legacy base-pinned check IDs, with and without a re-run', () => {
  for (const [id, number, rerun] of [
    ['pr/3', 3, undefined],
    ['pr/3/rerun/' + delivery, 3, delivery],
    ['pr/3/base/' + base, 3, undefined],
    ['pr/3/base/' + base + '/rerun/' + delivery, 3, delivery],
    ['pr/3/head/' + head, undefined, undefined],
    ['pr/0', undefined, undefined],
  ]) {
    const run = { ...check, external_id: id };
    assert.equal(checkPR(run), number, id);
    assert.equal(rerunOf(run), number && rerun, id);
  }
  assert.deepEqual(webhookJob('check_run', { action: 'rerequested', check_run: { ...check, external_id: 'pr/3' } }, delivery),
    { number: 3, head, rerun: delivery });
});

test('ignores unrelated apps, check names, external IDs and check lifecycle notifications', () => {
  for (const changes of [{ name: 'Other' }, { app: { id: 1 } }, { external_id: 'other' }]) {
    assert.equal(webhookJob('check_run', { action: 'rerequested', check_run: { ...check, ...changes } }, delivery), undefined);
  }
  for (const action of ['created', 'completed', 'requested', 'requested_action']) {
    for (const type of ['check_run', 'check_suite']) {
      assert.equal(webhookJob(type, { action, [type]: check }, delivery), undefined);
    }
  }
});

test('suite re-run finds managed PRs across pages and enqueues each PR only once', async () => {
  const seen = [];
  const other = { ...check, app: { id: 1 }, external_id: 'pr/99/base/' + base };
  const repeated = { ...check, external_id: check.external_id + '/rerun/' + delivery };
  const api = async path => {
    const url = new URL(path, 'https://api.github.com');
    assert.equal(url.pathname, '/repos/kaihendry/example/check-suites/741/check-runs');
    const runs = url.searchParams.get('page') === '1' ? Array(100).fill(check) :
      [other, repeated, { ...check, external_id: 'pr/4/base/' + base }, { ...check, head_sha: base }];
    return { json: async () => ({ check_runs: runs }) };
  };
  await queueSuiteReviews({ suiteId: 741, head, rerun: delivery }, 6006477, api, job => seen.push(job));
  assert.deepEqual(seen, [3, 4].map(number => ({ number, head, rerun: delivery })));
});
