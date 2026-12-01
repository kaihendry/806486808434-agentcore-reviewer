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
  if (!response.ok) throw new Error('GitHub ' + response.status + ' for ' + path.split('?')[0]);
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

async function alreadyReviewed(path, token, marker, bot) {
  for (let page = 1; ; ++page) {
    const reviews = await (await github(path + '/reviews?per_page=100&page=' + page, token)).json();
    if (reviews.some(r => r.user.login === bot && r.body.includes(marker))) return true;
    if (reviews.length < 100) return false;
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

async function reviewDiff(path, token, pr) {
  const hold = { decision: 'hold', summary: 'I could not inspect the complete change. A human review is needed.' };
  if (pr.changed_files > 150 || pr.additions + pr.deletions > 3000) return hold;
  let result;
  try {
    result = await github(path, token, { headers: { Accept: 'application/vnd.github.diff' } });
  } catch (error) {
    if (/GitHub (406|422) /.test(error.message)) return hold;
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
  if (!['approve', 'hold'].includes(decision.decision) || typeof decision.summary !== 'string' || !decision.summary.trim()) {
    throw new Error('Invalid reviewer response');
  }
  return decision;
}

export async function handler(event) {
  for (const record of event.Records) {
    const job = JSON.parse(record.body);
    if (!Number.isSafeInteger(job.number) || job.number < 1) throw new Error('Invalid PR number');
    const path = repo + '/pulls/' + job.number;
    const { token, bot } = await credentials();
    const readPR = async () => (await github(path, token)).json();
    const pr = await readPR();
    if (!current(pr, job)) continue;
    const marker = '<!-- example-reviewer:' + job.head + ':' + pr.base.sha + ' -->';
    if (await alreadyReviewed(path, token, marker, bot)) continue;
    const { decision, summary } = await reviewDiff(path, token, pr);
    const latest = await readPR();
    if (!current(latest, job)) continue;
    if (latest.base.sha !== pr.base.sha) throw new Error('Base moved during review. Retry on the current base.');
    const kind = decision === 'approve' ? 'APPROVE' : 'COMMENT';
    const intro = kind === 'APPROVE' ? 'AgentCore approved this revision.' : 'AgentCore withheld approval.';
    // Quote the model text to avoid rendering arbitrary links, HTML or mentions as bot instructions.
    const explanation = summary.slice(0, 2000).replaceAll('@', '@\u200b').split(/\r?\n/).map(s => '    ' + s).join('\n');
    const result = await github(path + '/reviews', token, { method: 'POST', body: JSON.stringify({
      event: kind, commit_id: job.head, body: intro + '\n\n' + explanation + '\n\n' + marker,
    }) });
    const posted = await result.json();
    console.info(JSON.stringify({ number: job.number, head: job.head, state: posted.state, review: posted.id }));
  }
}
