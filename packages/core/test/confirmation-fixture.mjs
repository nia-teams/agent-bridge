import { generateKeyPairSync, sign } from 'node:crypto';
import { canonicalJsonSha256 } from '../dist/index.js';

export function confirmationFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'active', alg: 'RS256', use: 'sig' };
  return { key, token({ issuer, cardId, tool, arguments: args }, changes = {}, header = {}) {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: 'nia-teams-workload', sub: 'nia-teams-platform', principal_type: 'service',
      human_confirmed: true, confirmed_by: 'c'.repeat(24), confirmed_by_name: 'Reviewer', confirmation_card_id: cardId,
      context_server: 'agent-bridge', context_destination: 'https://nia-teams.com/ws/agent-bridge', context_tool: tool,
      context_arguments_sha256: canonicalJsonSha256(args), jti: 'unique-token', iat: now, nbf: now, exp: now + 300, ...changes };
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const payload = `${encode({ alg: 'RS256', kid: key.kid, ...header })}.${encode(claims)}`;
    return `${payload}.${sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url')}`;
  } };
}
