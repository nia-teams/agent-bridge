import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { challengeMessage, signMessage } from './crypto.js';
import { configDirectory } from './credentials.js';
import { normalizeServerUrl, requestJson } from './http.js';
import type { Challenge, Credentials } from './types.js';

export interface Ed25519TokenRefresherOptions {
  credentials: Pick<Credentials, 'serverUrl' | 'teamId' | 'keyGeneration' | 'privateKeyPem'>;
  tokenFile: string;
  refreshEveryMs?: number;
  refreshBeforeMs?: number;
  retryMs?: number;
  onError?: (error: Error) => void;
}
export class Ed25519TokenRefresher {
  private readonly lifetime = new AbortController();
  private task?: Promise<void>;
  private exchange?: Promise<number>;
  constructor(private readonly options: Ed25519TokenRefresherOptions) {}
  refresh(): Promise<number> {
    return this.exchange ??= this.exchangeToken().finally(() => { this.exchange = undefined; });
  }
  private async exchangeToken(): Promise<number> {
    const signal = this.lifetime.signal;
    const { credentials, tokenFile } = this.options;
    const { teamId, keyGeneration, privateKeyPem } = credentials;
    const baseUrl = normalizeServerUrl(credentials.serverUrl);
    const challenge = await requestJson<Challenge>(baseUrl, '/api/agent-bridge/challenge', { teamId }, signal);
    const challengeExpiry = typeof challenge?.expiresAt === 'number' ? challenge.expiresAt : Date.parse(challenge?.expiresAt ?? '');
    if (challenge?.teamId !== teamId || challenge.keyGeneration !== keyGeneration ||
      typeof challenge.challengeId !== 'string' || !challenge.challengeId || typeof challenge.nonce !== 'string' || !challenge.nonce) {
      throw new Error('Invalid Bridge challenge or signing key generation; check pairing');
    }
    if (challenge.expiresAt !== undefined ? !Number.isSafeInteger(challengeExpiry) || challengeExpiry <= Date.now()
      : typeof challenge.expiresInSeconds !== 'number' || !Number.isFinite(challenge.expiresInSeconds) || challenge.expiresInSeconds <= 0) {
      throw new Error('Invalid Bridge challenge expiry');
    }
    const result = await requestJson<{ token: string; expiresAt: string | number }>(baseUrl, '/api/bridge/token', {
      teamId, challengeId: challenge.challengeId, signature: signMessage(challengeMessage(challenge), privateKeyPem),
    }, signal);
    const expiry = typeof result?.expiresAt === 'number' ? result.expiresAt : Date.parse(result?.expiresAt);
    if (!Number.isSafeInteger(expiry) || expiry <= Date.now() || typeof result?.token !== 'string' || !result.token || /\s/.test(result.token)) {
      throw new Error('Invalid Bridge token response');
    }
    const dir = await configDirectory(dirname(tokenFile), true);
    const temp = join(dir, `.${basename(tokenFile)}-${randomUUID()}.tmp`);
    try {
      await writeFile(temp, `${result.token}\n`, { mode: 0o600, flag: 'wx', signal });
      signal.throwIfAborted();
      await rename(temp, join(dir, basename(tokenFile)));
    } finally { await rm(temp, { force: true }); }
    return expiry;
  }
  async start(): Promise<void> {
    if (this.task) return;
    const expiresAt = await this.refresh();
    if (!this.task) this.task = this.loop(expiresAt);
  }
  private async loop(expiresAt: number): Promise<void> {
    const signal = this.lifetime.signal;
    const refreshDelay = (expiry: number) => {
      const remaining = expiry - Date.now();
      const advance = Math.min(this.options.refreshBeforeMs ?? 600_000, remaining / 2);
      return Math.max(250, Math.min(this.options.refreshEveryMs ?? 1_800_000, remaining - advance));
    };
    let delay = refreshDelay(expiresAt);
    while (!signal.aborted) {
      try {
        await sleep(delay, undefined, { signal, ref: false });
        delay = refreshDelay(await this.refresh());
      } catch (error) {
        if (signal.aborted) break;
        this.options.onError?.(error instanceof Error ? error : new Error('Bridge token refresh failed'));
        delay = this.options.retryMs ?? 5_000;
      }
    }
  }
  async close(): Promise<void> {
    this.lifetime.abort();
    await this.exchange?.catch(() => {});
    await this.task;
  }
}
