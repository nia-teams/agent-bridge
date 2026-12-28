import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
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

/** Canonical JSON for signed request bindings: object keys sort lexicographically; arrays preserve order. */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();

  function encode(item: unknown): string {
    if (item === null) return 'null';
    if (typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item);
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item);
    if (typeof item !== 'object' || !item) throw new TypeError('Expected a JSON value');
    if (ancestors.has(item)) throw new TypeError('Cyclic JSON value');

    ancestors.add(item);
    try {
      if (Array.isArray(item)) return `[${Array.from(item, encode).join(',')}]`;
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError('Expected a JSON object');
      }
      const object = item as Record<string, unknown>;
      return `{${Object.keys(object)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${encode(object[key])}`)
        .join(',')}}`;
    } finally {
      ancestors.delete(item);
    }
  }

  return encode(value);
}

export function canonicalJsonSha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function stableExternalAgentThreadId(groupChatId: string, teamId: string): string {
  return `nia-gc-${createHash('sha256').update(`${groupChatId}:${teamId}`).digest('base64url').slice(0, 24)}`;
}

export interface ExpectedConfirmation {
  issuer: string;
  cardId: string;
  tool: string;
  arguments: Record<string, unknown>;
}

const invalidConfirmation = () => new Error('Invalid Bridge confirmation token');

function confirmationObject(bytes: Uint8Array): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* Malformed UTF-8 or JSON. */ }
  throw invalidConfirmation();
}

function confirmationBytes(part: string): Buffer {
  const bytes = Buffer.from(part, 'base64url');
  if (!bytes.length || bytes.toString('base64url') !== part) throw invalidConfirmation();
  return bytes;
}

async function confirmationKeys(response: Response): Promise<unknown[]> {
  const reader = response.body?.getReader();
  if (!reader) throw invalidConfirmation();
  const chunks: Uint8Array[] = [];
  let size = 0, complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { complete = true; break; }
      size += value.byteLength;
      if (size > 64 * 1024) throw invalidConfirmation();
      if (value.byteLength) chunks.push(value);
    }
    const { keys } = confirmationObject(Buffer.concat(chunks, size));
    if (!Array.isArray(keys) || !keys.length || keys.length > 32) throw invalidConfirmation();
    return keys;
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** A card click has no authority without the platform's exact, signed request binding. */
export async function verifyConfirmationToken(meta: Record<string, unknown> | undefined, expected: ExpectedConfirmation,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {}): Promise<void> {
  const token = meta?.['nia/confirmationToken'];
  if (typeof token !== 'string' || token.length > 16_384) throw invalidConfirmation();
  const parts = token.split('.');
  if (parts.length !== 3) throw invalidConfirmation();
  const [headerPart, claimsPart, signature] = parts as [string, string, string];
  const header = confirmationObject(confirmationBytes(headerPart));
  const proof = confirmationBytes(signature);
  if (header?.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid.trim() || header.crit !== undefined || header.b64 !== undefined) throw invalidConfirmation();
  const claims = confirmationObject(confirmationBytes(claimsPart));
  const nonblank = (value: unknown) => typeof value === 'string' && !!value.trim();
  if (claims?.iss !== expected.issuer || claims.aud !== 'nia-teams-workload' || claims.sub !== 'nia-teams-platform' ||
    claims.principal_type !== 'service' || claims.human_confirmed !== true ||
    typeof claims.confirmed_by !== 'string' || !/^[a-f\d]{24}$/i.test(claims.confirmed_by) || !nonblank(claims.confirmed_by_name) ||
    !nonblank(claims.jti) || claims.confirmation_card_id !== expected.cardId || claims.context_server !== 'agent-bridge' ||
    claims.context_destination !== 'https://nia-teams.com/ws/agent-bridge' || claims.context_tool !== expected.tool ||
    claims.context_arguments_sha256 !== canonicalJsonSha256(expected.arguments)) throw invalidConfirmation();
  const CLOCK_SKEW_SEC = 30;
  const checkLifetime = () => {
    const now = Math.floor(Date.now() / 1000), { iat, exp, nbf } = claims;
    if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || typeof exp !== 'number' ||
      !Number.isSafeInteger(exp) || exp <= now || exp - iat > 300 ||
      (nbf !== undefined && (typeof nbf !== 'number' || !Number.isSafeInteger(nbf) || nbf > now + CLOCK_SKEW_SEC))) throw invalidConfirmation();
  };
  checkLifetime();
  // The issuer comes from trusted bridge configuration/contract, never the token header or claims.
  const url = new URL(expected.issuer);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalidConfirmation();
  url.pathname = `${url.pathname.replace(/\/$/, '')}/oauth2/jwks`;
  const timeout = AbortSignal.timeout(10_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await (options.fetchImpl ?? fetch)(url, { redirect: 'error', signal });
  if (!response.ok) { await response.body?.cancel(); throw new Error('Bridge confirmation signing keys unavailable'); }
  const matching = (await confirmationKeys(response)).filter((value): value is Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidConfirmation();
    const key = value as Record<string, unknown>;
    return key.kid === header.kid && key.kty === 'RSA' &&
      (key.use === undefined || key.use === 'sig') && (key.alg === undefined || key.alg === 'RS256');
  });
  if (matching.length !== 1) throw invalidConfirmation();
  const { n, e } = matching[0]!;
  if (typeof n !== 'string' || typeof e !== 'string' || confirmationBytes(n).length > 1024 ||
    confirmationBytes(e).length > 8) throw invalidConfirmation();
  try {
    const key = createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' });
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
      !verify('RSA-SHA256', Buffer.from(`${headerPart}.${claimsPart}`), key, proof)) throw invalidConfirmation();
  } catch { throw invalidConfirmation(); }
  signal.throwIfAborted();
  checkLifetime();
}
