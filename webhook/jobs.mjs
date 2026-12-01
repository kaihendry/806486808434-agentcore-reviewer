import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { checkName } from './github-app.mjs';

const sqs = new SQSClient();
const appId = 6006477;
const sha = /^[0-9a-f]{40}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const positive = n => Number.isSafeInteger(n) && n > 0;
// Checks are keyed pr/N or pr/N/rerun/UUID. Runs created before head-only caching also carry /base/SHA.
const managed = /^pr\/([1-9]\d*)(?:\/base\/[a-f0-9]{40})?(?:\/rerun\/([a-f0-9-]{36}))?$/i;

export function checkPR(run) {
  const number = Number(managed.exec(run.external_id)?.[1]);
  if (run.name === checkName && positive(number)) return number;
}

export const rerunOf = run => managed.exec(run.external_id)?.[2];

export function webhookJob(type, event, delivery) {
  if (type === 'pull_request') {
    if (!['opened', 'synchronize', 'reopened', 'ready_for_review', 'edited'].includes(event.action)) return;
    const pr = event.pull_request;
    if (!pr || pr.draft || pr.state !== 'open' || pr.base?.ref !== 'main') return;
    const { number } = pr, head = pr.head?.sha, base = pr.base.sha;
    if (!positive(number) || !sha.test(head) || !sha.test(base)) throw new Error('Invalid PR job');
    return { number, head, base };
  }
  if (!['check_run', 'check_suite'].includes(type) || event.action !== 'rerequested') return;
  const check = event[type];
  if (check?.app?.id !== appId) return;
  if (!sha.test(check.head_sha) || !uuid.test(delivery) || !positive(check.id)) throw new Error('Invalid re-run');
  const request = { head: check.head_sha, rerun: delivery };
  if (type === 'check_suite') return { ...request, suiteId: check.id };
  const number = checkPR(check);
  if (number) return { ...request, number };
}

export function enqueue(job) {
  const group = job.number ? String(job.number) : 'suite-' + job.suiteId;
  const dedup = job.rerun ? [group, job.rerun] : [group, job.head, job.base];
  return sqs.send(new SendMessageCommand({
    QueueUrl: process.env.QUEUE_URL, MessageBody: JSON.stringify(job),
    MessageGroupId: group, MessageDeduplicationId: dedup.join('-'),
  }));
}
