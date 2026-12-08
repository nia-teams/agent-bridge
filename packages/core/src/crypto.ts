import { generateKeyPairSync, sign } from 'node:crypto';
import type { Challenge } from './types.js';

export function generateEd25519KeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString().trim(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}
export function registrationMessage(pairingId: string, teamId: string, nonce: string, userId: string): string {
  return ['nia-agent-bridge-register-v1', pairingId, teamId, nonce, userId].join('\n');
}
export function challengeMessage(challenge: Challenge): string {
  return ['nia-agent-bridge-auth-v1', challenge.challengeId, challenge.teamId, String(challenge.keyGeneration), challenge.nonce].join('\n');
}
export function signMessage(message: string, privateKeyPem: string): string {
  return sign(null, Buffer.from(message, 'utf8'), privateKeyPem).toString('base64');
}

export const signEd25519 = signMessage;

export function connectRegistrationMessage({ agentName, registrationNonce, groupInviteToken }: {
  agentName: string; registrationNonce: string; groupInviteToken?: string;
}): Buffer {
  return Buffer.from(['nia-agent-bridge-connect-v1', agentName, registrationNonce, groupInviteToken ?? ''].join('\n'), 'utf8');
}
