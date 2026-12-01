import { createSign } from 'node:crypto';

export const checkName = 'AgentCore review';

export function appJwt({ id, pem }) {
  const now = Math.floor(Date.now() / 1000);
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const claims = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: now - 60, exp: now + 300, iss: id });
  return claims + '.' + createSign('RSA-SHA256').update(claims).sign(pem, 'base64url');
}
