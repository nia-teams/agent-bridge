import { diagnosticText, executableCommand } from '@nia-teams/agent-bridge-core';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

function readPackageVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
const packageVersion = readPackageVersion();

// Codable payloads are owned by Codex. Consumers validate IDs and event fields
// before using them to associate work with a Nia turn.
export type JsonObject = Record<string, any>;
export interface ServerMessage { id?: string | number; method: string; params?: JsonObject }

export class RpcError extends Error {
  constructor(readonly rpc: JsonObject) { super(typeof rpc.message === 'string' ? rpc.message : 'Codex request failed'); }
}

export class AppServer {
  private child?: ChildProcessWithoutNullStreams;
  private exited?: Promise<void>;
  private closing?: Promise<void>;
  private failed = false;
  private nextId = 0;
  private readonly pending = new Map<number, { resolve(value: JsonObject): void; reject(error: Error): void }>();
  constructor(private readonly options: {
    binary: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
    onMessage(message: ServerMessage): void; onExit(error: Error): void; onError(error: Error): void;
  }) {}

  async start(): Promise<void> {
    const command = executableCommand(this.options.binary, ['app-server', ...this.options.args]);
    const child = this.child = spawn(command.file, command.args, { ...command.options, cwd: this.options.cwd, env: this.options.env,
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    this.exited = new Promise(resolve => child.once('close', () => resolve()));
    createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', line => {
      const message = diagnosticText(stripVTControlCharacters(line)).slice(0, 350);
      if (message && !this.closing) this.options.onError(new Error(`Codex app-server: ${message}`));
    });
    const fail = (error: Error) => {
      if (this.failed) return;
      this.failed = true;
      for (const p of this.pending.values()) p.reject(error);
      if (!this.closing) this.options.onExit(error);
      void this.close();
    };
    child.once('error', fail);
    child.once('exit', (code, signal) => fail(new Error(`Codex app-server exited (${code ?? signal})`)));
    child.stdin.on('error', fail);
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      if (this.failed || this.closing) return;
      try {
        const value = JSON.parse(line);
        if (typeof value?.method === 'string') this.options.onMessage(value);
        else if (typeof value?.id === 'number') {
          const p = this.pending.get(value.id);
          if (!p) return; // A timed-out or already settled request.
          if (value.error) p.reject(new RpcError(value.error));
          else p.resolve(value.result ?? {});
        } else throw new Error('Invalid server message');
      } catch (error) {
        fail(new Error('Invalid Codex app-server message', { cause: error }));
      }
    });
    await this.request('initialize', { clientInfo: { name: 'nia-teams-codex-bridge', title: 'Nia Teams Codex Bridge', version: packageVersion }, capabilities: { experimentalApi: true } });
    this.write({ method: 'initialized' });
  }

  private write(value: JsonObject): void {
    if (this.failed || this.closing || !this.child || this.child.stdin.destroyed) throw new Error('Codex app-server unavailable');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  }

  request(method: string, params: JsonObject, timeoutMs = 30_000, onSettle?: (error?: Error) => void): Promise<JsonObject> {
    const id = ++this.nextId;
    return new Promise<JsonObject>((resolve, reject) => {
      const settle = (complete: () => void, error?: Error) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        try { onSettle?.(error); }
        finally { complete(); }
      };
      const fail = (error: unknown) => settle(() => reject(error), error instanceof Error ? error : new Error(String(error)));
      const timer = setTimeout(() => fail(new Error(`Codex request timed out: ${method}`)), timeoutMs);
      this.pending.set(id, { resolve: result => settle(() => resolve(result)), reject: fail });
      try { this.write({ id, method, params }); } catch (error) { fail(error); }
    });
  }

  respond(id: string | number, result?: JsonObject): void {
    this.write(result ? { id, result } : { id, error: { code: -32601, message: 'Unsupported Codex server request' } });
  }

  respondError(id: string | number, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      for (const p of this.pending.values()) p.reject(new Error('Codex app-server closed'));
      const child = this.child;
      if (!child) return;
      child.stdin.end();
      const group = (signal: NodeJS.Signals | 0) => {
        if (process.platform === 'win32' || !child.pid) return false;
        try { process.kill(-child.pid, signal); return true; }
        catch { return false; }
      };
      const terminate = (signal: NodeJS.Signals) => { if (!group(signal)) child.kill(signal); };
      terminate('SIGTERM');
      const grace = new AbortController();
      try {
        await Promise.race([this.exited, delay(1000, undefined, { signal: grace.signal })]);
        // Descendants may close their inherited pipes yet stay alive after the leader exits.
        if (group(0) || (child.exitCode === null && child.signalCode === null)) terminate('SIGKILL');
        await this.exited;
      } finally { grace.abort(); }
    })();
  }
}
