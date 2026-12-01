import { execFileSync } from 'node:child_process';
import { appJwt } from '../webhook/github-app.mjs';

function aws(...args) {
  return JSON.parse(execFileSync('aws', ['--region', 'eu-west-1', ...args, '--output', 'json'], { encoding: 'utf8' }));
}

if (aws('sts', 'get-caller-identity').Account !== '806486808434') throw new Error('Select AWS account 806486808434.');
const stack = aws('cloudformation', 'describe-stacks', '--stack-name', 'AgentCore-ExampleReviewer-default').Stacks[0];
const outputs = Object.fromEntries(stack.Outputs.map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
const secret = id => aws('secretsmanager', 'get-secret-value', '--secret-id', id).SecretString;
const app = JSON.parse(secret('example-reviewer/github-app'));
const headers = { Authorization: 'Bearer ' + appJwt(app), 'Content-Type': 'application/json', 'User-Agent': 'ExampleReviewer' };
const registration = await fetch('https://api.github.com/app', { headers, redirect: 'error' });
if (!registration.ok) throw new Error('Could not read GitHub App registration: HTTP ' + registration.status);
const { events } = await registration.json();
if (!['pull_request', 'pull_request_review'].every(event => events.includes(event))) {
  throw new Error('Select Pull request and Pull request review in the GitHub App’s Permissions & events, then save.');
}
const result = await fetch('https://api.github.com/app/hook/config', {
  method: 'PATCH', redirect: 'error',
  headers,
  body: JSON.stringify({ url: outputs.WebhookUrl, content_type: 'json', insecure_ssl: '0', secret: secret(outputs.WebhookSecretArn) }),
});
if (!result.ok) {
  if (result.status === 404) console.error('Enable Webhook → Active in the GitHub App settings with URL', outputs.WebhookUrl);
  throw new Error('GitHub App webhook configuration returned HTTP ' + result.status);
}
const config = await result.json();
if (config.url !== outputs.WebhookUrl || !config.secret) throw new Error('Webhook configuration was not saved.');
console.log('Configured the signed webhook for GitHub App', app.slug, 'at', config.url);
