import assert from 'node:assert/strict';
import test from 'node:test';
import { processPullRequest } from '../worker.mjs';
import { overrideTitle, reasonOf } from '../human-override.mjs';

const repo = '/repos/kaihendry/example';
const path = repo + '/pulls/42';
const commentsPath = repo + '/issues/42/comments';
const app = { bot: 'example-reviewer[bot]', appId: 123 };
const head = 'a'.repeat(40);
const job = { number: 42, head };
const reviewEvent = { ...job, reviewEvent: '88a90624-820b-4ca0-b104-13c86d57577c' };
const users = { author: 1, maintainer: 2, admin: 3, reader: 4, outsider: 5, 'ci-bot': 6 };
const access = { author: 'write', maintainer: 'write', admin: 'admin', reader: 'read', 'ci-bot': 'write' };
const reason = 'Cursor reuse is intended by the paging spec';
const conclusions = s => s.checks.map(run => run.conclusion);

function scenario(decision = 'hold') {
  const pr = { state: 'open', draft: false, user: { id: 1, login: 'author' }, head: { sha: head },
    base: { sha: 'b'.repeat(40), ref: 'main', repo: { id: 1479056322 } } };
  const s = { pr, decision, model: 'eu.anthropic.claude-sonnet-5-5', checks: [], comments: [], reviews: [], merges: [],
    assessments: 0, lookups: 0 };
  const json = value => ({ json: async () => structuredClone(value) });
  const api = async (route, options = {}) => {
    const data = options.body && JSON.parse(options.body);
    if (route === path) return json(pr);
    if (route === path + '/reviews?per_page=100&page=1') {
      ++s.lookups;
      s.onLookup?.(s.lookups);
      return json(s.reviews);
    }
    if (route === '/graphql' && options.method === 'POST') {
      if (s.graphqlError) return json({ errors: [{ message: 'Something went wrong' }] });
      const review = s.reviews.find(item => item.node_id === data.variables.id);
      return json({ data: { node: review && { state: review.state, body: review.body, author: { login: review.user.login },
        commit: { oid: review.commit_id }, lastEditedAt: null, editor: null, ...review.node } } });
    }
    const login = /^\/repos\/kaihendry\/example\/collaborators\/([^/]+)\/permission$/.exec(route)?.[1];
    if (login) {
      if (s.lookupError) throw Object.assign(new Error('GitHub 502'), { status: 502 });
      if (!access[login]) throw Object.assign(new Error('GitHub 404'), { status: 404 });
      return json({ permission: access[login] });
    }
    if (route.startsWith(repo + '/commits/')) {
      const sha = new URL(route, 'https://api.github.com').pathname.split('/')[5];
      return json({ check_runs: s.checks.filter(run => run.head_sha === sha) });
    }
    if (route === repo + '/check-runs' && options.method === 'POST') {
      const run = { ...data, id: s.checks.length + 1, app: { id: app.appId } };
      s.checks.push(run);
      return json(run);
    }
    if (route.startsWith(repo + '/check-runs/') && options.method === 'PATCH') {
      const run = s.checks.find(item => item.id === Number(route.split('/').at(-1)));
      return json(Object.assign(run, data));
    }
    if (route === commentsPath + '?per_page=100&page=1') return json(s.comments);
    if (route === commentsPath && options.method === 'POST') {
      const comment = { ...data, id: s.comments.length + 1, user: { login: app.bot } };
      s.comments.push(comment);
      return json(comment);
    }
    if (route.startsWith(repo + '/issues/comments/') && options.method === 'PATCH') {
      return json(Object.assign(s.comments.find(item => item.id === Number(route.split('/').at(-1))), data));
    }
    if (route === path + '/merge' && options.method === 'PUT') {
      s.merges.push(data);
      if (data.sha !== pr.head.sha) throw Object.assign(new Error('Head changed'), { status: 409 });
      if (s.refuse) {
        pr.mergeable_state = s.refuse;
        throw Object.assign(new Error('Merge blocked'), { status: 405 });
      }
      pr.state = 'closed';
      return json({ merged: true, sha: 'f'.repeat(40) });
    }
    assert.fail(route);
  };
  s.run = (event = job) => processPullRequest(event, app, api, async () => {
    ++s.assessments;
    s.duringReview?.();
    if (s.model === null) {
      return { decision: 'hold', summary: 'The complete diff could not be inspected.', model: null,
        flow: ['Pull request diff', 'Incomplete or oversized diff', 'Human review'] };
    }
    return { decision: s.decision, summary: 'Page 2 repeats the cursor.', flow: ['Cursor', 'Page 2', 'Duplicate row'],
      model: s.model, usage: { inputTokens: 1000, outputTokens: 200 } };
  });
  let ids = 100;
  s.review = (login, body = '/override-agentcore ' + reason, extra = {}) => {
    const review = { id: ++ids, node_id: 'PRR_' + ids, user: { id: users[login], login, type: 'User' },
      state: 'APPROVED', commit_id: pr.head.sha, body, ...extra };
    s.reviews.push(review);
    return review;
  };
  return s;
}

test('reads a one-line reason only from the start of the review', () => {
  assert.equal(reasonOf('/override-agentcore  Known flaky check \nDetails follow.'), 'Known flaky check');
  for (const body of ['/override-agentcore', '/override-agentcore \n reason', ' /override-agentcore reason',
    '/override-agentcoreX reason', 'LGTM\n/override-agentcore reason', null]) {
    assert.equal(reasonOf(body), undefined, String(body));
  }
});

test('a writer overrides a held head: the check and comment carry the audit, and the reviewed SHA squashes', async () => {
  const s = scenario();
  const approval = s.review('maintainer');
  s.review('reader', 'Please split this change.', { state: 'CHANGES_REQUESTED' });
  await s.run();
  assert.equal(s.assessments, 1);
  assert.deepEqual(conclusions(s), ['failure', 'success']);
  const [hold, override] = s.checks;
  assert.equal(override.output.title, overrideTitle);
  assert.equal(override.external_id, hold.external_id);
  assert.equal(s.comments.length, 1);
  for (const text of ['[maintainer](https://github.com/maintainer)', '#pullrequestreview-' + approval.id,
    'Reason: ' + reason, '`' + head + '`', hold.output.summary, 'flowchart LR', '1,000 in / 200 out']) {
    assert.ok(override.output.summary.includes(text), text);
    assert.ok(s.comments[0].body.includes(text), text);
  }
  assert.deepEqual(s.merges, [{ merge_method: 'squash', sha: head }]);
});

test('a policy hold on an opaque diff is overridable after manual inspection', async () => {
  const s = scenario();
  s.model = null;
  s.review('admin', '/override-agentcore Inspected the PNG locally; documentation only');
  await s.run();
  assert.deepEqual(conclusions(s), ['failure', 'success']);
  assert.match(s.checks[1].output.summary, /The complete diff could not be inspected/);
  assert.match(s.checks[1].output.summary, /Model skipped · 0 tokens/);
  assert.match(s.comments[0].body, /Inspected the PNG locally/);
  assert.equal(s.merges.length, 1);
});

for (const [name, arrange] of [
  ['bare approval', s => s.review('maintainer', 'LGTM')],
  ['command without a reason', s => s.review('maintainer', '/override-agentcore   ')],
  ['comment', s => s.review('maintainer', undefined, { state: 'COMMENTED' })],
  ['wrong SHA', s => s.review('maintainer', undefined, { commit_id: 'c'.repeat(40) })],
  ['bot', s => s.review('ci-bot', undefined, { user: { id: 6, login: 'ci-bot', type: 'Bot' } })],
  ['read-only user', s => s.review('reader')],
  ['non-collaborator', s => s.review('outsider')],
  ['PR author', s => s.review('author')],
  ['dismissed approval', s => s.review('maintainer', undefined, { state: 'DISMISSED' })],
  ['approval replaced by a bare approval', s => { s.review('maintainer'); s.review('maintainer', 'LGTM'); }],
  ['approval replaced by a change request', s => {
    s.review('maintainer'); s.review('maintainer', 'Wait.', { state: 'CHANGES_REQUESTED' });
  }],
  ['change request submitted after an approval with a higher ID', s => {
    s.review('maintainer', 'Wait.', { state: 'CHANGES_REQUESTED', submitted_at: '2026-12-01T11:00:00Z' });
    s.review('maintainer', undefined, { submitted_at: '2026-12-01T10:00:00Z' });
  }],
  ['command edited in by a different user', s => s.review('maintainer', undefined,
    { node: { lastEditedAt: '2026-12-01T10:00:00Z', editor: { login: 'admin' } } })],
  ['command edited by an unknown editor', s => s.review('maintainer', undefined,
    { node: { lastEditedAt: '2026-12-01T10:00:00Z', editor: null } })],
  ['review whose live body differs', s => s.review('maintainer', undefined, { node: { body: 'LGTM' } })],
  ['review whose live state differs', s => s.review('maintainer', undefined, { node: { state: 'DISMISSED' } })],
  ['review without a node ID', s => s.review('maintainer', undefined, { node_id: undefined })],
]) {
  test('a ' + name + ' does not override a hold', async () => {
    const s = scenario();
    arrange(s);
    await s.run();
    assert.deepEqual(conclusions(s), ['failure']);
    assert.equal(s.lookups, 1);
    assert.doesNotMatch(s.comments[0].body, /human override/);
    assert.match(s.comments[0].body, /\/override-agentcore <reason>/);
    assert.deepEqual(s.merges, []);
  });
}

test('model approvals skip the lookup, and an interrupted review is never overridden', async () => {
  const approved = scenario('approve');
  approved.review('maintainer');
  await approved.run();
  assert.equal(approved.lookups, 0);
  assert.equal(approved.merges.length, 1);

  const interrupted = scenario();
  interrupted.review('maintainer');
  interrupted.duringReview = () => { throw new Error('Reviewer output unusable: malformed JSON'); };
  await assert.rejects(interrupted.run(), /unusable/);
  assert.equal(interrupted.lookups, 0);
  delete interrupted.duringReview;
  await interrupted.run(reviewEvent);
  assert.deepEqual(conclusions(interrupted), ['action_required']);
  assert.equal(interrupted.assessments, 1);
  assert.deepEqual(interrupted.merges, []);
});

test('a review event never creates a check or calls the model when no completed verdict exists', async () => {
  const s = scenario();
  s.review('maintainer');
  await s.run(reviewEvent);
  s.checks.push({ id: 1, app: { id: app.appId }, name: 'AgentCore review', head_sha: head, external_id: 'pr/42',
    status: 'in_progress' });
  await s.run(reviewEvent);
  assert.equal(s.assessments, 0);
  assert.equal(s.lookups, 0);
  assert.equal(s.checks.length, 1);
  assert.equal(s.comments.length, 0);
  assert.deepEqual(s.merges, []);
});

test('redelivered review events and SQS retries reuse one override until the squash lands', async () => {
  const s = scenario();
  s.review('maintainer');
  s.refuse = 'blocked';
  await assert.rejects(s.run(), /Merge blocked/);
  await assert.rejects(s.run(reviewEvent), /Merge blocked/);
  await assert.rejects(s.run(reviewEvent), /Merge blocked/);
  delete s.refuse;
  await s.run();
  await s.run(reviewEvent);
  assert.equal(s.assessments, 1);
  assert.deepEqual(conclusions(s), ['failure', 'success']);
  assert.equal(s.comments.length, 1);
  assert.deepEqual(s.merges, Array(4).fill({ merge_method: 'squash', sha: head }));
});

test('dismissing the approval while the squash is pending withdraws the override until a new one is given', async () => {
  const s = scenario();
  const approval = s.review('maintainer');
  s.refuse = 'blocked';
  await assert.rejects(s.run(), /Merge blocked/);
  approval.state = 'DISMISSED';
  delete s.refuse;
  await s.run(reviewEvent);
  assert.deepEqual(conclusions(s), ['failure', 'success', 'failure']);
  assert.equal(s.checks[2].output.title, 'Override withdrawn');
  assert.equal(s.checks[2].output.summary, s.checks[0].output.summary);
  assert.doesNotMatch(s.comments[0].body, /human override/);
  assert.equal(s.merges.length, 1);
  s.review('admin', '/override-agentcore Hotfix for the outage, follow-up in #4');
  await s.run(reviewEvent);
  assert.deepEqual(conclusions(s), ['failure', 'success', 'failure', 'success']);
  assert.match(s.comments[0].body, /\[admin\]/);
  assert.equal(s.merges.length, 2);
  assert.equal(s.assessments, 1);
});

test('a reviewer editing their reason republishes the override; an edit by anyone else withdraws it', async () => {
  const s = scenario();
  const approval = s.review('maintainer');
  s.refuse = 'blocked';
  await assert.rejects(s.run(), /Merge blocked/);
  const edit = (body, editor) => Object.assign(approval, { body, node: { lastEditedAt: '2026-12-01T10:00:00Z', editor: { login: editor } } });
  edit('/override-agentcore Verified against the API contract', 'maintainer');
  await assert.rejects(s.run(reviewEvent), /Merge blocked/);
  assert.match(s.checks[2].output.summary, /Verified against the API contract/);
  assert.match(s.comments[0].body, /Verified against the API contract/);
  edit('/override-agentcore Ship it anyway', 'admin');
  await s.run(reviewEvent);
  assert.equal(s.checks[3].output.title, 'Override withdrawn');
  edit('LGTM', 'maintainer');
  await s.run(reviewEvent);
  assert.deepEqual(conclusions(s), ['failure', 'success', 'success', 'failure']);
  assert.doesNotMatch(s.comments[0].body, /human override|Ship it anyway/);
  assert.equal(s.merges.length, 2);
});

test('a GraphQL provenance failure never grants and turns a green override red', async () => {
  const held = scenario();
  held.review('maintainer');
  held.graphqlError = true;
  await assert.rejects(held.run(), /GitHub GraphQL: Something went wrong/);
  assert.deepEqual(conclusions(held), ['failure']);

  const s = scenario();
  s.review('maintainer');
  s.refuse = 'blocked';
  await assert.rejects(s.run(), /Merge blocked/);
  s.graphqlError = true;
  await assert.rejects(s.run(reviewEvent), /GitHub GraphQL/);
  assert.equal(s.checks.at(-1).output.title, 'Override unverified');
  assert.equal(s.merges.length, 1);
});

test('a dismissal racing the squash downgrades the check and comment before any merge', async () => {
  const s = scenario();
  const approval = s.review('maintainer');
  s.onLookup = count => { if (count === 2) approval.state = 'DISMISSED'; };
  await s.run();
  assert.equal(s.lookups, 2);
  assert.deepEqual(conclusions(s), ['failure', 'success', 'failure']);
  assert.equal(s.checks[2].output.title, 'Override withdrawn');
  assert.doesNotMatch(s.comments[0].body, /human override/);
  assert.deepEqual(s.merges, []);
});

test('a head move never carries the override approval', async () => {
  const s = scenario();
  s.review('maintainer');
  s.refuse = 'behind';
  await s.run();
  assert.equal(s.checks[1].output.title, overrideTitle);
  delete s.refuse;
  s.pr.head.sha = 'c'.repeat(40);
  await s.run(reviewEvent);
  await s.run({ ...job, head: s.pr.head.sha });
  assert.equal(s.assessments, 2);
  assert.deepEqual(s.checks.filter(run => run.head_sha === s.pr.head.sha).map(run => run.conclusion), ['failure']);
  assert.doesNotMatch(s.comments[0].body, /human override/);
  assert.deepEqual(s.merges.map(merge => merge.sha), [head]);
});

test('an unverifiable approver never grants, and a green override turns red until it is re-verified', async () => {
  const held = scenario();
  held.review('maintainer');
  held.lookupError = true;
  await assert.rejects(held.run(), /GitHub 502/);
  assert.deepEqual(conclusions(held), ['failure']);
  assert.deepEqual(held.merges, []);

  const s = scenario();
  s.review('maintainer');
  s.refuse = 'blocked';
  await assert.rejects(s.run(), /Merge blocked/);
  s.lookupError = true;
  delete s.refuse;
  await assert.rejects(s.run(reviewEvent), /GitHub 502/);
  assert.deepEqual(conclusions(s), ['failure', 'success', 'failure']);
  assert.equal(s.checks[2].output.title, 'Override unverified');
  assert.doesNotMatch(s.comments[0].body, /human override/);
  assert.equal(s.merges.length, 1);
  delete s.lookupError;
  await s.run(reviewEvent);
  assert.deepEqual(conclusions(s), ['failure', 'success', 'failure', 'success']);
  assert.equal(s.merges.length, 2);
  assert.equal(s.assessments, 1);
});
