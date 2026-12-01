import { formatMarker, reviewBody } from './review-format.mjs';
import { createSign, randomUUID } from 'node:crypto';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

const secrets = new SecretsManagerClient();
const runtime = new BedrockAgentCoreClient({ maxAttempts: 1 });
const repo = '/repos/kaihendry/example';
const maxBytes = 96000;

async function github(path, token, options = {}) {
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ExampleReviewer', ...options.headers };
  const response = await fetch('https://api.github.com' + path, {
    ...options, headers, redirect: 'error', signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    const error = new Error('GitHub ' + response.status + ' for ' + path.split('?')[0]);
    error.status = response.status;
    throw error;
  }
  return response;
}

async function credentials() {
  const value = await secrets.send(new GetSecretValueCommand({ SecretId: process.env.APP_SECRET }));
  const { id, pem, slug } = JSON.parse(value.SecretString);
  const now = Math.floor(Date.now() / 1000);
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const claims = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: now - 60, exp: now + 300, iss: id });
  const jwt = claims + '.' + createSign('RSA-SHA256').update(claims).sign(pem, 'base64url');
  const install = await (await github(repo + '/installation', jwt)).json();
  const permissions = { pull_requests: 'write', contents: install.permissions.contents === 'write' ? 'write' : 'read' };
  const result = await github('/app/installations/' + install.id + '/access_tokens', jwt, {
    method: 'POST', body: JSON.stringify({ repository_ids: [1479056322], permissions }),
  });
  return { token: (await result.json()).token, bot: slug + '[bot]' };
}

function current(pr, job) {
  return pr.state === 'open' && !pr.draft && pr.base.repo.id === 1479056322 && pr.base.ref === 'main' &&
    pr.head.sha === job.head;
}

async function botReviews(path, api, bot) {
  const history = [];
  for (let page = 1; ; ++page) {
    const reviews = await (await api(path + '/reviews?per_page=100&page=' + page)).json();
    for (const review of reviews) {
      const marker = review.body?.match(/<!-- example-reviewer:([a-f0-9]{40}):[a-f0-9]{40} -->\s*$/);
      if (review.user?.login === bot && marker && marker[1] === review.commit_id && review.state !== 'PENDING') {
        history.push(review);
      }
    }
    if (reviews.length < 100) return history;
  }
}

async function graphql(api, query, variables) {
  const result = await (await api('/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }) })).json();
  if (result.errors?.length) throw new Error(result.errors.map(error => error.message).join(', '));
  return result.data;
}

async function collapseOlderReviews(api, older) {
  // Preserve existing moderation and avoid repeated writes on redelivery.
  for (let start = 0; start < older.length; start += 100) {
    const ids = older.slice(start, start + 100).map(review => review.node_id);
    const { nodes } = await graphql(api, `query($ids: [ID!]!) {
      nodes(ids: $ids) { ... on PullRequestReview { id isMinimized } }
    }`, { ids });
    for (const node of nodes) {
      if (!node || node.isMinimized) continue;
      await graphql(api, `mutation($id: ID!) {
        minimizeComment(input: {subjectId: $id, classifier: OUTDATED}) { minimizedComment { isMinimized } }
      }`, { id: node.id });
    }
  }
}

// Count changes inside hunks so file headers and lines beginning with +++ or --- are unambiguous.
export function completeDiff(diff, pr) {
  let files = 0, added = 0, removed = 0, inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) { ++files; inHunk = false; }
    else if (line.startsWith('@@ ')) inHunk = true;
    else if (inHunk && line.startsWith('+')) ++added;
    else if (inHunk && line.startsWith('-')) ++removed;
    else if (!inHunk && /^(Binary files |GIT binary patch|(?:new file mode|new mode|old mode|deleted file mode|index [^ ]+) (?:160000|120000))/.test(line)) return false;
  }
  return files > 0 && files === pr.changed_files && added === pr.additions && removed === pr.deletions;
}

async function reviewDiff(path, api, pr) {
  const hold = { decision: 'hold', summary: 'The complete diff could not be inspected.',
    model: null, flow: ['Pull request diff', 'Incomplete or oversized diff', 'Human review'] };
  if (pr.changed_files > 150 || pr.additions + pr.deletions > 3000) return hold;
  let result;
  try {
    result = await api(path, { headers: { Accept: 'application/vnd.github.diff' } });
  } catch (error) {
    if ([406, 422].includes(error.status)) return hold;
    throw error;
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of result.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) return hold;
    chunks.push(chunk);
  }
  const diff = Buffer.concat(chunks).toString('utf8');
  if (!completeDiff(diff, pr)) return hold;
  const response = await runtime.send(new InvokeAgentRuntimeCommand({
    agentRuntimeArn: process.env.RUNTIME_ARN, runtimeSessionId: randomUUID(),
    contentType: 'application/json', accept: 'application/json', payload: Buffer.from(JSON.stringify({ diff })),
  }));
  const decision = JSON.parse(await response.response.transformToString());
  if (!['approve', 'hold'].includes(decision.decision) || typeof decision.summary !== 'string' || !decision.summary.trim()
      || typeof decision.model !== 'string' || !decision.usage) {
    throw new Error('Invalid reviewer response');
  }
  return decision;
}

async function publishReview(api, path, head, review, marker, previous) {
  const approved = review.decision === 'approve';
  const body = reviewBody(review, marker);
  const reviewsPath = path + '/reviews';
  if (previous && previous.state === (approved ? 'APPROVED' : 'COMMENTED')) {
    // A redelivery can refresh the old format in place on the same head and base.
    return (await api(reviewsPath + '/' + previous.id, { method: 'PUT', body: JSON.stringify({ body }) })).json();
  }
  let event = approved ? 'APPROVE' : 'COMMENT';
  if (!approved && previous?.state === 'APPROVED') event = 'REQUEST_CHANGES';
  return (await api(reviewsPath, { method: 'POST', body: JSON.stringify({ event, commit_id: head, body }) })).json();
}

export async function processPullRequest(job, bot, api, assess = reviewDiff) {
  if (!Number.isSafeInteger(job.number) || job.number < 1) throw new Error('Invalid PR number');
  const path = repo + '/pulls/' + job.number;
  const readPR = async () => (await api(path)).json();
  const pr = await readPR();
  if (!current(pr, job)) return;
  const marker = '<!-- example-reviewer:' + job.head + ':' + pr.base.sha + ' -->';
  const history = await botReviews(path, api, bot);
  let review = history.findLast(item => item.commit_id === job.head && item.body.includes(marker));
  if (review?.state === 'DISMISSED') return;
  // A branch can return to an earlier SHA. Publish a fresh visible verdict in that case.
  if (review && review.id !== history.at(-1).id) review = undefined;

  async function stillCurrent() {
    const latest = await readPR();
    if (!current(latest, job)) return false;
    if (latest.base.sha !== pr.base.sha) throw new Error('Base moved. Retry on the current base.');
    return true;
  }

  if (!review?.body?.includes(formatMarker)) {
    const decision = await assess(path, api, pr);
    if (!await stillCurrent()) return;
    review = await publishReview(api, path, job.head, decision, marker, review);
    console.info(JSON.stringify({ number: job.number, head: job.head, state: review.state, review: review.id }));
  }
  const older = history.filter(item => item.id < review.id && item.node_id);
  if (older.length) {
    if (!await stillCurrent()) return;
    try {
      await collapseOlderReviews(api, older);
    } catch (error) {
      // Cleanup is cosmetic. A later delivery can retry it independently of the merge.
      console.warn(JSON.stringify({ number: job.number, cleanupError: error.message }));
    }
  }
  // On redelivery, resume after a successful review if the merge previously failed.
  if (review.state !== 'APPROVED') return;
  const active = await (await api(path + '/reviews/' + review.id)).json();
  if (active.state !== 'APPROVED' || active.user.login !== bot || active.commit_id !== job.head) return;
  if (!await stillCurrent()) return;
  try {
    const merged = await (await api(path + '/merge', {
      method: 'PUT', body: JSON.stringify({ merge_method: 'squash', sha: job.head }),
    })).json();
    if (!merged.merged) throw new Error('GitHub did not confirm the squash merge');
    console.info(JSON.stringify({ number: job.number, head: job.head, squashCommit: merged.sha }));
  } catch (error) {
    // A new push or a concurrent close/merge makes this job obsolete.
    if ([405, 409].includes(error.status) && !await stillCurrent()) return;
    throw error;
  }
}

export async function handler(event) {
  for (const record of event.Records) {
    const job = JSON.parse(record.body);
    const { token, bot } = await credentials();
    await processPullRequest(job, bot, (path, options) => github(path, token, options));
  }
}
