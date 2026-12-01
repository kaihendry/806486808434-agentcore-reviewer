import assert from 'node:assert/strict';
import test from 'node:test';
import { parseVerdict, reviewPayload } from '../worker.mjs';
import { heldFinding, reviewBody } from '../review-format.mjs';

const model = 'eu.anthropic.claude-sonnet-5-5';
const usage = { inputTokens: 10, outputTokens: 5 };

test('unusable reviewer output interrupts the review instead of holding it', () => {
  for (const [reply, error] of [
    [{ model, usage, error: 'stop reason max_tokens' }, /unusable: stop reason max_tokens/],
    [{ model, usage, error: 'malformed JSON' }, /unusable: malformed JSON/],
    [{ model, usage, error: 'invalid verdict schema' }, /unusable: invalid verdict schema/],
    [{ model, usage, decision: 'reject', summary: 'Bad.' }, /Invalid reviewer response/],
    [{ model, decision: 'hold', summary: 'No usage.' }, /Invalid reviewer response/],
    [null, /Invalid reviewer response/],
  ]) {
    assert.throws(() => parseVerdict(JSON.stringify(reply)), error);
  }
  assert.throws(() => parseVerdict('<html>'), SyntaxError);
});

test('genuine holds and opaque-diff holds remain verdicts', () => {
  const hold = { model, usage, decision: 'hold', summary: 'Page 2 repeats the cursor.', flow: ['a', 'b'] };
  assert.deepEqual(parseVerdict(JSON.stringify(hold)), hold);
  const opaque = { model: null, decision: 'hold', summary: 'The diff exceeds the reviewer input limit.' };
  assert.deepEqual(parseVerdict(JSON.stringify(opaque)), opaque);
  assert.throws(() => parseVerdict(JSON.stringify({ ...opaque, decision: 'approve' })), /Invalid reviewer response/);
});

test('bounds untrusted PR context and sends a prior finding only when there is one', () => {
  const payload = reviewPayload('diff', { title: '😀'.repeat(300), body: null });
  assert.equal(Array.from(payload.title).length, 256);
  assert.ok(!payload.title.endsWith('\ud83d'));
  assert.deepEqual({ ...payload, title: undefined }, { diff: 'diff', title: undefined, description: '' });
  assert.equal(reviewPayload('diff', { body: 'x'.repeat(5000) }, 'Repeats the cursor.').description.length, 4000);
  assert.equal(reviewPayload('diff', {}, 'Repeats the cursor.').prior, 'Repeats the cursor.');
});

test('recovers the plain finding from a published hold and ignores skipped models and approvals', () => {
  const summary = 'Page 2 repeats the <cursor> & pings @kai [again].';
  assert.equal(heldFinding(reviewBody({ decision: 'hold', summary, model, usage })), summary);
  assert.equal(heldFinding(reviewBody({ decision: 'hold', summary, model: null })), undefined);
  assert.equal(heldFinding(reviewBody({ decision: 'approve', summary, model, usage })), undefined);
  assert.equal(heldFinding(undefined), undefined);
});
