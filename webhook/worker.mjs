import { heldFinding, reviewBody } from './review-format.mjs';
import { findOverride, holdBodyOf, isOverride, overridable, overrideBody, overrideKey, overrideTitle } from './human-override.mjs';
import { appJwt, checkName } from './github-app.mjs';
import { checkPR, enqueue, rerunOf } from './jobs.mjs';
import { randomUUID } from 'node:crypto';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

const secrets = new SecretsManagerClient();
const runtime = new BedrockAgentCoreClient({ maxAttempts: 1 });
const repo = '/repos/kaihendry/example';
const maxBytes = 96000;
const commentMarker = '<!-- example-reviewer:check-summary -->';
const verdicts = ['success', 'failure'];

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

// The author's title and description are untrusted context. Bound them before they reach the model.
export function reviewPayload(diff, pr, prior) {
  const bounded = (text, limit) => Array.from(typeof text === 'string' ? text : '').slice(0, limit).join('');
  return { diff, title: bounded(pr.title, 256), description: bounded(pr.body, 4000), ...(prior && { prior }) };
}

// Unusable model output interrupts the review so SQS retries it. Only a well-formed verdict can hold.
export function parseVerdict(text) {
  const reply = JSON.parse(text);
  if (reply?.error) throw new Error('Reviewer output unusable: ' + String(reply.error).slice(0, 80));
  if (!['approve', 'hold'].includes(reply?.decision) || typeof reply.summary !== 'string' || !reply.summary.trim()
      || typeof reply.model !== 'string' || !reply.usage) {
    throw new Error('Invalid reviewer response');
  }
  return reply;
}

async function reviewDiff(path, api, pr, prior) {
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
    agentRuntimeArn: process.env.RUNTIME_ARN, runtimeSessionId: randomUUID(), contentType: 'application/json',
    accept: 'application/json', payload: Buffer.from(JSON.stringify(reviewPayload(diff, pr, prior))),
  }), { abortSignal: AbortSignal.timeout(70000) });
  return parseVerdict(await response.response.transformToString());
}

function write(api, path, method, data) {
  return api(path, { method, body: JSON.stringify(data) }).then(response => response.json());
}

const headRuns = head => repo + '/commits/' + head + '/check-runs';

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
  for await (const run of checkRuns(api, headRuns(job.head), 'latest', appId, job.head)) {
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

async function syncFeedback(api, job, bot, run) {
  const commentsPath = repo + '/issues/' + job.number + '/comments';
  const checkUrl = 'https://github.com/kaihendry/example/pull/' + job.number + '/checks?check_run_id=' + run.id;
  // The comment repeats the check summary: reviewBody's finding, Mermaid diagram and cost, or an override wrapping them.
  const parts = [run.output.summary];
  if (overridable(run) && run.conclusion === 'failure') {
    parts.push('To override this hold, a reviewer with write access other than the PR author can submit an **Approve** review starting with `/override-agentcore <reason>`.');
  }
  parts.push('[Check for `' + job.head.slice(0, 7) + '`](' + checkUrl + ')', commentMarker);
  const body = parts.join('\n\n');
  let previous;
  for (let page = 1; ; ++page) {
    const comments = await (await api(commentsPath + '?per_page=100&page=' + page)).json();
    previous = comments.find(comment => comment.user?.login === bot && comment.body?.endsWith(commentMarker));
    if (previous || comments.length < 100) break;
  }
  if (!previous) await write(api, commentsPath, 'POST', { body });
  else if (previous.body !== body) await write(api, repo + '/issues/comments/' + previous.id, 'PATCH', { body });
}

export async function processPullRequest(job, { appId, bot }, api, assess = reviewDiff) {
  if (!Number.isSafeInteger(job.number) || job.number < 1 || !/^[a-f0-9]{40}$/.test(job.head)) throw new Error('Invalid PR job');
  const path = repo + '/pulls/' + job.number;
  const checks = repo + '/check-runs';
  const readPR = async () => (await api(path)).json();
  const stillCurrent = async () => current(await readPR(), job);
  const pr = await readPR();
  if (!current(pr, job)) return;
  // A verdict covers this PR's head. Strict branch protection makes an update to main produce a new head.
  const externalId = 'pr/' + job.number + (job.rerun ? '/rerun/' + job.rerun : '');
  const owned = run => checkPR(run) === job.number;

  // Each grant or withdrawal is a new completed run on the same check, so its history stays visible.
  async function publish(from, conclusion, title, summary) {
    const run = await write(api, checks, 'POST', { name: checkName, head_sha: job.head, external_id: from.external_id,
      status: 'completed', conclusion, output: { title, summary },
      details_url: 'https://github.com/kaihendry/example/pull/' + job.number + '/checks' });
    console.info(JSON.stringify({ number: job.number, head: job.head, check: run.id, override: title }));
    return run;
  }

  // Only a completed hold, including a policy hold on an opaque diff, can be overridden. Approvals skip the lookup.
  async function reconcileOverride(run) {
    if (!overridable(run)) return run;
    const holdBody = holdBodyOf(run);
    let approval;
    try {
      approval = await findOverride(api, job, pr.user);
    } catch (error) {
      // Fail closed: an override that cannot be re-verified stops being green until a retry verifies it.
      if (isOverride(run)) await syncFeedback(api, job, bot, await publish(run, 'failure', 'Override unverified', holdBody));
      throw error;
    }
    if (approval && overrideKey(run) === approval.key) return run;
    if (approval) return publish(run, 'success', overrideTitle, overrideBody(approval, job.head, holdBody));
    return isOverride(run) ? publish(run, 'failure', 'Override withdrawn', holdBody) : run;
  }

  let run = await latestCheck(api, job, appId);
  const sameAttempt = run && owned(run) && (!job.rerun || rerunOf(run) === job.rerun);
  const reusable = sameAttempt && run.status === 'completed' && verdicts.includes(run.conclusion);
  // A review event only reconciles a completed verdict. Inference stays with PR events and re-runs.
  if (job.reviewEvent && !reusable) return;
  if (!reusable) {
    let prior;
    if (job.rerun) {
      let decided;
      for await (const previous of checkRuns(api, headRuns(job.head), 'all', appId, job.head)) {
        if (!owned(previous)) continue;
        // A delayed redelivery of an older click must not supersede a newer verdict.
        if (!sameAttempt && rerunOf(previous) === job.rerun) return;
        if (previous.status === 'completed' && verdicts.includes(previous.conclusion) && !(decided?.id > previous.id)) decided = previous;
      }
      // A re-run weighs the latest substantive hold on this head, even one a human overrode.
      if (decided) prior = heldFinding(holdBodyOf(decided));
    }
    if (!sameAttempt || run.status === 'completed') {
      run = await write(api, checks, 'POST', { name: checkName, head_sha: job.head, external_id: externalId, status: 'in_progress' });
    }
    const update = (conclusion, title, summary) => write(api, checks + '/' + run.id, 'PATCH', {
      status: 'completed', conclusion, output: { title, summary },
      details_url: 'https://github.com/kaihendry/example/pull/' + job.number + '/checks?check_run_id=' + run.id,
    });
    let verdict;
    try {
      verdict = await assess(path, api, pr, prior);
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
  run = await reconcileOverride(run);
  await syncFeedback(api, job, bot, run);
  if (run.conclusion !== 'success') return;
  const active = await latestCheck(api, job, appId);
  if (active?.id !== run.id || active.external_id !== run.external_id || active.status !== 'completed' || active.conclusion !== 'success') return;
  if (!await stillCurrent()) return;
  // Re-verify an override at the last moment. A change since reconciling is published before any squash.
  const verified = await reconcileOverride(run);
  if (verified !== run) {
    run = verified;
    await syncFeedback(api, job, bot, run);
    if (run.conclusion !== 'success') return;
  }
  if (isOverride(run) && !await stillCurrent()) return;
  try {
    const merged = await (await api(path + '/merge', {
      method: 'PUT', body: JSON.stringify({ merge_method: 'squash', sha: job.head }),
    })).json();
    if (!merged.merged) throw new Error('GitHub did not confirm the squash merge');
    console.info(JSON.stringify({ number: job.number, head: job.head, squashCommit: merged.sha }));
  } catch (error) {
    if (![405, 409].includes(error.status)) throw error;
    const latest = await readPR();
    // A new push, retarget, close or concurrent merge makes this job obsolete.
    if (!current(latest, job)) return;
    // Strict protection refuses a head behind main. Updating the branch makes a new head with its own review.
    if (latest.mergeable_state === 'behind') {
      console.info(JSON.stringify({ number: job.number, head: job.head, awaitingUpdate: 'behind' }));
      return;
    }
    // Pending required checks and transient states retry through SQS, reusing the cached verdict.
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
