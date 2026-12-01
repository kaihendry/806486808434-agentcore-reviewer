import { reviewBody } from './review-format.mjs';
import { appJwt, checkName } from './github-app.mjs';
import { checkPR, enqueue } from './jobs.mjs';
import { randomUUID } from 'node:crypto';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

const secrets = new SecretsManagerClient();
const runtime = new BedrockAgentCoreClient({ maxAttempts: 1 });
const repo = '/repos/kaihendry/example';
const maxBytes = 96000;
const commentMarker = '<!-- example-reviewer:check-summary -->';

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
  const app = JSON.parse(value.SecretString);
  const jwt = appJwt(app);
  const install = await (await github(repo + '/installation', jwt)).json();
  const permissions = { checks: 'write', pull_requests: 'write', contents: 'write' };
  const result = await github('/app/installations/' + install.id + '/access_tokens', jwt, {
    method: 'POST', body: JSON.stringify({ repository_ids: [1479056322], permissions }),
  });
  return { token: (await result.json()).token, appId: install.app_id, bot: app.slug + '[bot]' };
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
  }), { abortSignal: AbortSignal.timeout(70000) });
  const decision = JSON.parse(await response.response.transformToString());
  if (!['approve', 'hold'].includes(decision.decision) || typeof decision.summary !== 'string' || !decision.summary.trim()
      || typeof decision.model !== 'string' || !decision.usage) {
    throw new Error('Invalid reviewer response');
  }
  return decision;
}

function write(api, path, method, data) {
  return api(path, { method, body: JSON.stringify(data) }).then(response => response.json());
}

async function* checkRuns(api, endpoint, filter, appId, head) {
  const query = new URLSearchParams({ check_name: checkName, app_id: appId, filter, per_page: 100 });
  for (let page = 1; ; ++page) {
    const { check_runs: runs } = await (await api(endpoint + '?' + query + '&page=' + page)).json();
    for (const run of runs) {
      if (run.app?.id === appId && run.name === checkName && run.head_sha === head) yield run;
    }
    if (runs.length < 100) return;
  }
}

async function latestCheck(api, job, appId) {
  let latest;
  const path = repo + '/commits/' + job.head + '/check-runs';
  for await (const run of checkRuns(api, path, 'latest', appId, job.head)) {
    if (!latest || run.id > latest.id) latest = run;
  }
  return latest;
}

export async function queueSuiteReviews(job, appId, api, send = enqueue) {
  const numbers = new Set();
  const path = repo + '/check-suites/' + job.suiteId + '/check-runs';
  // Fork check suites can have an empty pull_requests array. Our check stores its PR number.
  for await (const run of checkRuns(api, path, 'all', appId, job.head)) {
    const number = checkPR(run);
    if (number) numbers.add(number);
  }
  for (const number of numbers) await send({ number, head: job.head, rerun: job.rerun });
}

async function syncFeedback(api, path, job, bot, run) {
  const commentsPath = repo + '/issues/' + job.number + '/comments';
  const body = [run.output.summary, '[Check for `' + job.head.slice(0, 7) + '`](' + run.details_url + ')', commentMarker].join('\n\n');
  let previous;
  for (let page = 1; ; ++page) {
    const comments = await (await api(commentsPath + '?per_page=100&page=' + page)).json();
    previous = comments.find(comment => comment.user?.login === bot && comment.body?.endsWith(commentMarker));
    if (previous || comments.length < 100) break;
  }
  if (!previous) await write(api, commentsPath, 'POST', { body });
  else if (previous.body !== body) await write(api, repo + '/issues/comments/' + previous.id, 'PATCH', { body });

  // Collapse legacy submitted reviews only after the replacement feedback is visible.
  try {
    await collapseOlderReviews(api, await botReviews(path, api, bot));
  } catch (error) {
    console.warn(JSON.stringify({ number: job.number, cleanupError: error.message }));
  }
}

export async function processPullRequest(job, { appId, bot }, api, assess = reviewDiff) {
  if (!Number.isSafeInteger(job.number) || job.number < 1 || !/^[a-f0-9]{40}$/.test(job.head)) throw new Error('Invalid PR job');
  const path = repo + '/pulls/' + job.number;
  const checks = repo + '/check-runs';
  const readPR = async () => (await api(path)).json();
  const pr = await readPR();
  if (!current(pr, job)) return;
  const baseId = 'pr/' + job.number + '/base/' + pr.base.sha;
  const externalId = job.rerun ? baseId + '/rerun/' + job.rerun : baseId;

  async function stillCurrent() {
    const latest = await readPR();
    if (!current(latest, job)) return false;
    if (latest.base.sha !== pr.base.sha) throw new Error('Base moved. Retry on the current base.');
    return true;
  }

  let run = await latestCheck(api, job, appId);
  const sameAttempt = run?.external_id === externalId ||
    (!job.rerun && run?.external_id?.startsWith(baseId + '/rerun/'));
  if (job.rerun && run && !sameAttempt) {
    // A delayed redelivery of an older click must not supersede a newer verdict.
    const path = repo + '/commits/' + job.head + '/check-runs';
    for await (const previous of checkRuns(api, path, 'all', appId, job.head)) {
      if (previous.external_id === externalId) return;
    }
  }
  const reusable = sameAttempt && run.status === 'completed' && ['success', 'failure'].includes(run.conclusion);
  if (!reusable) {
    if (!sameAttempt || run.status === 'completed') {
      run = await write(api, checks, 'POST', { name: checkName, head_sha: job.head, external_id: externalId, status: 'in_progress' });
    }
    const update = (conclusion, title, summary) => write(api, checks + '/' + run.id, 'PATCH', {
      status: 'completed', conclusion, output: { title, summary },
      details_url: 'https://github.com/kaihendry/example/pull/' + job.number + '/checks?check_run_id=' + run.id,
    });
    let verdict;
    try {
      verdict = await assess(path, api, pr);
      if (!await stillCurrent()) {
        await update('cancelled', 'Review superseded', 'The pull request changed while the review was running.');
        return;
      }
    } catch (error) {
      await update('action_required', 'Review interrupted', 'The worker could not complete this review. Check its AWS logs if retries are exhausted.');
      throw error;
    }
    const approved = verdict.decision === 'approve';
    run = await update(approved ? 'success' : 'failure', approved ? 'Approved' : 'Approval withheld', reviewBody(verdict));
    console.info(JSON.stringify({ number: job.number, head: job.head, check: run.id, conclusion: run.conclusion }));
  }
  if (!await stillCurrent()) return;
  await syncFeedback(api, path, job, bot, run);
  if (run.conclusion !== 'success') return;
  const active = await latestCheck(api, job, appId);
  if (active?.id !== run.id || active.external_id !== run.external_id || active.status !== 'completed' || active.conclusion !== 'success') return;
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
    const { token, ...app } = await credentials();
    const api = (path, options) => github(path, token, options);
    if (job.suiteId) await queueSuiteReviews(job, app.appId, api);
    else await processPullRequest(job, app, api);
  }
}
