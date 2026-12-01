import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMarker, reviewBody } from '../review-format.mjs';

const verdict = { decision: 'approve', summary: 'Keep the first name for each ID.', flow: ['Input pairs', 'First name per ID'],
  model: 'eu.anthropic.claude-sonnet-5-5', usage: { inputTokens: 1000, outputTokens: 200 } };

test('publishes a diagram and prices the actual inference usage', () => {
  const body = reviewBody(verdict, '<!-- reviewed -->');
  assert.ok(body.includes('flowchart LR\n    N0["Input pairs"] --> N1["First name per ID"]'));
  assert.ok(body.includes(verdict.model));
  assert.ok(body.includes('1,000 in / 200 out tokens · $0.00440 est. model cost'));
  assert.ok(body.endsWith(formatMarker + '\n<!-- reviewed -->'));
});

test('keeps model text within one short paragraph and one Mermaid code fence', () => {
  const summary = 'This change updates the diagram. '.repeat(30) + '\n\n@somebody';
  const body = reviewBody({ ...verdict, summary, flow: ['PR', 'A"]\n```\nclick N0 "https://example.org"'] }, 'marker');
  assert.ok(body.split('\n')[0].length < 215);
  assert.equal(body.match(/^```/gm).length, 2);
  assert.doesNotMatch(body, /^click |@somebody/m);
});

test('distinguishes skipped calls from missing usage for a model that ran', () => {
  assert.match(reviewBody({ decision: 'hold', summary: 'Diff unavailable.', model: null }, ''), /Model skipped · 0 tokens · \$0\.00/);
  assert.match(reviewBody({ ...verdict, usage: {} }, ''), /usage and cost unavailable/);
  assert.match(reviewBody({ ...verdict, flow: [] }, ''), /N2\["Approved"\]/);
});
