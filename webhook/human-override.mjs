// Break-glass: a writer's native approval can override a completed AgentCore hold on the same head.
import { createHash } from 'node:crypto';

const repo = '/repos/kaihendry/example';
export const overrideTitle = 'Approved by human override';
const command = /^\/override-agentcore\s+(\S.*)$/;
const separator = /\n\n<!-- agentcore-override:([0-9a-f]{16}) -->\n\n/;

export function reasonOf(body) {
  return typeof body === 'string' ? command.exec(body.split(/\r?\n/, 1)[0])?.[1].trim() : undefined;
}

// A user's latest approval, change request or dismissal is their standing decision. Comments leave it unchanged.
export function overrideCandidates(reviews, author, head) {
  // A draft review can have an older ID even when its author submits it later.
  const bySubmission = (a, b) => (a.submitted_at ?? '').localeCompare(b.submitted_at ?? '') || a.id - b.id;
  const standing = new Map();
  for (const review of [...reviews].sort(bySubmission)) {
    if (review.user && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) standing.set(review.user.id, review);
  }
  return [...standing.values()].filter(review => review.state === 'APPROVED' && review.commit_id === head &&
    review.user.type === 'User' && review.user.id !== author.id && /^[A-Za-z0-9-]+$/.test(review.user.login) &&
    reasonOf(review.body)).sort((a, b) => bySubmission(b, a));
}

async function canWrite(api, login) {
  try {
    const { permission } = await (await api(repo + '/collaborators/' + login + '/permission')).json();
    return ['admin', 'write'].includes(permission); // GitHub reports maintain as write.
  } catch (error) {
    if (error.status === 404) return false; // Not a collaborator.
    throw error; // Fail closed and retry: an unverified approver never grants.
  }
}

// The command counts only if the native review still says it and nobody but its reviewer edited it.
async function authored(api, review, head) {
  if (typeof review.node_id !== 'string') return false;
  const result = await (await api('/graphql', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ variables: { id: review.node_id }, query: `query($id: ID!) { node(id: $id) {
      ... on PullRequestReview { state body lastEditedAt author { login } editor { login } commit { oid } } } }` }),
  })).json();
  if (result.errors?.length) throw new Error('GitHub GraphQL: ' + result.errors.map(error => error.message).join(', '));
  const node = result.data?.node;
  // An edit with an unknown editor is not attributable, so it fails closed.
  return node?.state === 'APPROVED' && node.body === review.body && node.commit?.oid === head &&
    node.author?.login === review.user.login && (node.lastEditedAt === null || node.editor?.login === node.author.login);
}

// Reads GitHub's review history and current permissions. Webhook payloads are only a trigger.
export async function findOverride(api, job, author) {
  const reviews = [];
  for (let page = 1; ; ++page) {
    const batch = await (await api(repo + '/pulls/' + job.number + '/reviews?per_page=100&page=' + page)).json();
    reviews.push(...batch);
    if (batch.length < 100) break;
  }
  for (const review of overrideCandidates(reviews, author, job.head)) {
    if (!await authored(api, review, job.head) || !await canWrite(api, review.user.login)) continue;
    const reason = reasonOf(review.body);
    return { id: review.id, login: review.user.login, reason,
      url: 'https://github.com/kaihendry/example/pull/' + job.number + '#pullrequestreview-' + review.id,
      key: createHash('sha256').update(JSON.stringify([review.id, review.user.id, job.head, reason])).digest('hex').slice(0, 16) };
  }
}

export const isOverride = run => run?.output?.title === overrideTitle;
const heldTitles = ['Approval withheld', 'Override withdrawn', 'Override unverified'];

// A completed hold this worker published, including a policy hold on an opaque diff, or a live override of one.
// A missing, in-progress, cancelled or interrupted review is never overridable.
export const overridable = run => run?.status === 'completed' && (isOverride(run) ? run.conclusion === 'success'
  : run.conclusion === 'failure' && heldTitles.includes(run.output?.title));
export const overrideKey = run => isOverride(run) ? separator.exec(run.output.summary ?? '')?.[1] : undefined;

// The model's original hold, whether the run shows it directly or beneath an override.
export function holdBodyOf(run) {
  const summary = run?.output?.summary ?? '';
  const match = isOverride(run) && separator.exec(summary);
  return match ? summary.slice(match.index + match[0].length) : summary;
}

function plain(text) {
  return Array.from(text).slice(0, 200).join('').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_{}\[\]()#+.!|~$-]/gu, '\\$&').replaceAll('@', '@' + String.fromCharCode(0x200b)); // No mentions.
}

export function overrideBody(override, head, holdBody) {
  return '**' + overrideTitle + '.** [' + override.login + '](https://github.com/' + override.login + ') approved `' + head +
    '` in [review ' + override.id + '](' + override.url + '). Reason: ' + plain(override.reason) +
    '\n\n<!-- agentcore-override:' + override.key + ' -->\n\n' + holdBody;
}
