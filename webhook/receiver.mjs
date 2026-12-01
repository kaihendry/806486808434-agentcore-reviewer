import { createHmac, timingSafeEqual } from 'node:crypto';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

const secrets = new SecretsManagerClient();
const sqs = new SQSClient();
let secret;

export async function handler(event) {
  if (event.requestContext?.http.method !== 'POST') return { statusCode: 405 };
  const signature = event.headers['x-hub-signature-256'] || '';
  if (!/^sha256=[0-9a-f]{64}$/.test(signature)) return { statusCode: 401 };
  const body = Buffer.from(event.body || '', event.isBase64Encoded ? 'base64' : 'utf8');
  if (body.length > 1024 * 1024) return { statusCode: 413 };
  secret ??= (await secrets.send(new GetSecretValueCommand({ SecretId: process.env.HOOK_SECRET }))).SecretString;
  const expected = createHmac('sha256', secret).update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) return { statusCode: 401 };
  let data;
  try { data = JSON.parse(body); } catch { return { statusCode: 400 }; }
  if (data.repository?.id !== 1479056322 || data.repository.full_name !== 'kaihendry/example') return { statusCode: 403 };
  const eventType = event.headers['x-github-event'];
  if (eventType === 'ping') return { statusCode: 200, body: 'pong' };
  if (eventType !== 'pull_request' || !['opened', 'synchronize', 'reopened', 'ready_for_review', 'edited'].includes(data.action)) return { statusCode: 204 };
  const pr = data.pull_request;
  if (!pr || pr.draft || pr.state !== 'open' || pr.base?.ref !== 'main') return { statusCode: 204 };
  const { number } = pr;
  const head = pr.head?.sha;
  const base = pr.base?.sha;
  if (!Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(base)) return { statusCode: 400 };
  await sqs.send(new SendMessageCommand({
    QueueUrl: process.env.QUEUE_URL, MessageBody: JSON.stringify({ number, head, base }),
    MessageGroupId: String(number), MessageDeduplicationId: [number, head, base].join('-'),
  }));
  return { statusCode: 202, body: 'Queued' };
}
