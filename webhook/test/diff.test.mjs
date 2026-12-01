import test from 'node:test';
import assert from 'node:assert/strict';
import { completeDiff } from '../worker.mjs';
import { handler as receive } from '../receiver.mjs';

const diff = 'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n---old\n+++new\n';
test('compares diff contents with GitHub totals', () => {
  assert.equal(completeDiff(diff, { changed_files: 1, additions: 1, deletions: 1 }), true);
  assert.equal(completeDiff(diff, { changed_files: 2, additions: 1, deletions: 1 }), false);
  assert.equal(completeDiff(diff, { changed_files: 1, additions: 2, deletions: 1 }), false);
});
test('withholds approval for opaque binary changes', () => {
  assert.equal(completeDiff('diff --git a/i b/i\nBinary files a/i and b/i differ\n',
    { changed_files: 1, additions: 0, deletions: 0 }), false);
});
test('ignores unsigned webhooks', async () => {
  assert.equal((await receive({ requestContext: { http: { method: 'POST' } }, headers: {}, body: '{}' })).statusCode, 401);
});
