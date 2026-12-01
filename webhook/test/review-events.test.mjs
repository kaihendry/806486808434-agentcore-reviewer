import assert from 'node:assert/strict';
import test from 'node:test';
import { webhookJob } from '../jobs.mjs';

const delivery = 'abc2f995-d794-4d06-988a-a0379f3e2301';
const pr = { number: 3, draft: false, state: 'open', head: { sha: 'a'.repeat(40) }, base: { ref: 'main', sha: 'b'.repeat(40) } };
const review = { state: 'APPROVED', user: { type: 'User' } };
const event = { action: 'submitted', review, pull_request: pr };
const route = (changes = {}, id = delivery) => webhookJob('pull_request_review', { ...event, ...changes }, id);

test('routes human decisions and withdrawals onto the current PR head without trusting event text', () => {
  for (const [action, state] of [['submitted', 'approved'], ['submitted', 'changes_requested'], ['edited', 'approved'], ['dismissed', 'dismissed']]) {
    assert.deepEqual(route({ action, review: { ...review, state, body: 'untrusted', commit_id: 'c'.repeat(40) } }),
      { number: pr.number, head: pr.head.sha, reviewEvent: delivery });
  }
});

test('ignores ordinary comments, bot reviews and ineligible PRs', () => {
  for (const changes of [
    { review: { ...review, state: 'commented' } }, { review: { ...review, user: { type: 'Bot' } } },
    { pull_request: { ...pr, draft: true } }, { pull_request: { ...pr, state: 'closed' } },
    { pull_request: { ...pr, base: { ...pr.base, ref: 'release' } } }, { action: 'unrelated' },
  ]) assert.equal(route(changes), undefined);
  assert.throws(() => route({}, ''), /Invalid review delivery/);
});
