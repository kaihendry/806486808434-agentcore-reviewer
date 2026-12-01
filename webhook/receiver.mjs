import { createHmac, timingSafeEqual } from 'node:crypto';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { enqueue, webhookJob } from './jobs.mjs';

const secrets = new SecretsManagerClient();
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
  const eventType = event.headers['x-github-event'];
  if (eventType === 'ping') return { statusCode: 200, body: 'pong' };
  if (data.repository?.id !== 1479056322 || data.repository.full_name !== 'kaihendry/example') return { statusCode: 403 };
  let job;
  try { job = webhookJob(eventType, data, event.headers['x-github-delivery']); }
  catch { return { statusCode: 400 }; }
  if (!job) return { statusCode: 204 };
  await enqueue(job);
  return { statusCode: 202, body: 'Queued' };
}
