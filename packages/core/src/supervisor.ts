import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectMcpTunnel } from '@nia-teams/mcp-sdk/tunnel';
import type { LocalMcpConfig, McpTunnelHandle } from '@nia-teams/mcp-sdk/tunnel';
import { BridgeHttpError } from './http.js';
import { BridgeHttp, isEventSeq, readBridgeStream } from './http-uplink.js';
import { formatError } from './errors.js';
import { isBridgeSessionId, SessionWorker } from './session-worker.js';
import type { SessionWorkerOptions } from './session-worker.js';
import type {
  BridgeDelivery, BridgeOriginPlugin, BridgeOriginPluginFactory, OriginCommand, OriginResult, WorkspaceRequest,
} from './types.js';
import { liveOriginSupported, workspaceHandler } from './workspace.js';
import type { WorkspaceHandler } from './workspace.js';

export interface BridgeSupervisorOptions extends Omit<SessionWorkerOptions, 'sessionId' | 'hydrateDelivery'> {
  sessionId?: string;
  idleMs?: number;
  reconnectMs?: number;
  originPlugins?: readonly BridgeOriginPluginFactory[];
  localMcpConfig?: LocalMcpConfig;
  cwd?: string;
  capabilities?: readonly string[];
  refreshToken?: () => Promise<unknown>;
}
export class BridgeSupervisor {
  private readonly controller = new AbortController();
  private readonly http: BridgeHttp;
  private readonly workers = new Map<string, SessionWorker>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly originTasks = new Set<Promise<void>>();
  private readonly plugins: BridgeOriginPlugin[] = [];
  private readonly mcpTunnel?: McpTunnelHandle;
  private readonly workspace?: WorkspaceHandler;
  private readonly capabilities?: readonly string[];
  private scopedCursor?: number;
  private running?: Promise<void>;
  constructor(private readonly options: BridgeSupervisorOptions) {
    this.http = new BridgeHttp(options);
    if (options.sessionId !== undefined && !isBridgeSessionId(options.sessionId)) throw new Error('Invalid Bridge session ID');
    if (options.sessionId !== undefined) {
      if (options.originPlugins?.length) throw new Error('Origin plugins cannot be used with scoped session mode');
      if (options.localMcpConfig !== undefined) throw new Error('--mcp-config cannot be used with --session');
    } else {
      for (const factory of options.originPlugins ?? []) {
        this.plugins.push(factory({
          baseUrl: this.http.baseUrl,
          signal: this.controller.signal,
          fetchImpl: options.fetchImpl,
          onError: options.onError,
        }));
      }
      if (options.localMcpConfig && Object.keys(options.localMcpConfig).length > 0) {
        this.mcpTunnel = connectMcpTunnel({
          baseUrl: this.http.baseUrl,
          getToken: async signal => {
            const token = (await readFile(options.tokenFile, { encoding: 'utf8', signal })).trim();
            if (!token || /\s/.test(token)) throw new Error('Invalid Bridge bearer token file');
            return token;
          },
          refreshToken: options.refreshToken,
          servers: options.localMcpConfig,
          fetchImpl: options.fetchImpl,
          reconnectMs: options.reconnectMs,
          onError: options.onError,
        });
      }
      if (liveOriginSupported) {
        const cwd = resolve(options.cwd ?? process.cwd());
        const exclude = this.plugins.some(p => p.excludesWorkspaceTarget)
          ? async (target: string) => {
            for (const plugin of this.plugins) {
              if (await plugin.excludesWorkspaceTarget?.(target)) return true;
            }
            return false;
          }
          : undefined;
        this.workspace = workspaceHandler(cwd, this.http.baseUrl, exclude, options.fetchImpl);
      }
      const capabilities = [...new Set([
        'file-transfer',
        ...(this.workspace ? ['live-origin', 'live-origin-range'] : []),
        ...this.plugins.flatMap(p => p.capabilities ?? []),
        ...(options.capabilities ?? []).map(cap => cap.trim()).filter(Boolean),
      ])];
      if (capabilities.length) this.capabilities = capabilities;
    }
  }
  get sessionIds(): readonly string[] { return [...this.workers.keys()]; }
  private hydrateDelivery(delivery: BridgeDelivery, signal: AbortSignal): Promise<BridgeDelivery> {
    return (async () => {
      let current = delivery;
      for (const plugin of this.plugins) {
        if (!plugin.hydrateDelivery) continue;
        signal.throwIfAborted();
        current = await plugin.hydrateDelivery(current, signal);
      }
      return current;
    })();
  }
  private getWorker(sessionId: string): SessionWorker {
    let worker = this.workers.get(sessionId);
    if (!worker) {
      const hasHydrator = this.plugins.some(p => p.hydrateDelivery);
      worker = new SessionWorker({
        ...this.options,
        sessionId,
        ...(hasHydrator ? { hydrateDelivery: (d, s) => this.hydrateDelivery(d, s) } : {}),
      }, this.retiring.get(sessionId));
      this.workers.set(sessionId, worker);
    }
    return worker;
  }
  private async handleOriginRequest(command: OriginCommand, streamSignal: AbortSignal): Promise<void> {
    const raw = command as unknown as Record<string, unknown>;
    if (raw.protocolVersion !== 3 || typeof raw.requestId !== 'string' || !raw.requestId || raw.requestId.length > 128) return;
    const requestId = raw.requestId;
    let result: OriginResult | Record<string, unknown> | undefined;
    if (raw.type === 'workspace.stat' || raw.type === 'workspace.read') {
      const resultType = raw.type === 'workspace.stat' ? 'workspace.stat.result' : 'workspace.read.result';
      const hasRange = raw.offset !== undefined || raw.length !== undefined;
      const validRange = !hasRange || (
        typeof raw.offset === 'number' && Number.isSafeInteger(raw.offset) && raw.offset >= 0
        && typeof raw.length === 'number' && Number.isSafeInteger(raw.length) && raw.length >= 0
        && typeof raw.maxBytes === 'number' && raw.length <= raw.maxBytes
      );
      if (typeof raw.path !== 'string') {
        result = { type: resultType, protocolVersion: 3, requestId, ok: false, errorCode: 'invalid_path' };
      } else if (raw.type === 'workspace.read' && (typeof raw.uploadUrl !== 'string' || !raw.uploadUrl.trim()
        || typeof raw.maxBytes !== 'number' || !Number.isSafeInteger(raw.maxBytes) || raw.maxBytes < 0
        || !validRange)) {
        result = { type: 'workspace.read.result', protocolVersion: 3, requestId, ok: false, errorCode: 'unavailable' };
      } else if (!this.workspace) {
        result = { type: resultType, protocolVersion: 3, requestId, ok: false, errorCode: 'unavailable' };
      } else {
        try { result = await this.workspace(command as WorkspaceRequest, streamSignal); }
        catch { result = { type: resultType, protocolVersion: 3, requestId, ok: false, errorCode: 'unavailable' }; }
      }
    } else if (typeof raw.type === 'string' && raw.type.length > 0 && raw.type.length <= 128) {
      const plugin = this.plugins.find(p => p.handlesOriginCommand?.(raw.type as string) && p.handleOriginCommand);
      if (plugin?.handleOriginCommand) {
        try {
          result = await plugin.handleOriginCommand(raw, streamSignal);
        } catch (error) {
          if (!streamSignal.aborted) {
            try { this.options.onError?.(error instanceof Error ? error : new Error('Bridge plugin command failed')); }
            catch { /* Diagnostics must not abort error response. */ }
            result = { type: `${raw.type}.result`, protocolVersion: 3, requestId, ok: false, errorCode: 'unavailable' };
          }
        }
      } else {
        result = { type: `${raw.type}.result`, protocolVersion: 3, requestId, ok: false, errorCode: 'unavailable' };
      }
    } else {
      return;
    }
    if (result && !streamSignal.aborted) {
      await this.http.postOriginResult(result, streamSignal);
    }
  }
  private retire(id: string, worker: SessionWorker): void {
    if (id === this.options.sessionId && worker.confirmedCursor !== undefined) {
      // A scoped peer may send its cursor only at connection open. Keep the
      // latest acknowledged value across idle worker eviction on that stream.
      this.scopedCursor = Math.max(this.scopedCursor ?? 0, worker.confirmedCursor);
    }
    this.workers.delete(id);
    const closing = worker.close().catch(error => {
      this.options.onError?.(error instanceof Error ? error : new Error('Bridge worker cleanup failed'));
    }).finally(() => { if (this.retiring.get(id) === closing) this.retiring.delete(id); });
    this.retiring.set(id, closing);
  }
  start(): Promise<void> { return this.running ??= this.run(); }
  private async run(): Promise<void> {
    const signal = this.controller.signal;
    const scope = this.options.sessionId;
    const initializedPlugins: BridgeOriginPlugin[] = [];
    let tunnelRun: Promise<void> | undefined;
    let sweep: NodeJS.Timeout | undefined;
    const initialDelay = this.options.reconnectMs ?? 1_000;
    let delay = initialDelay;
    let authRetried = false;
    try {
      for (const plugin of this.plugins) {
        if (plugin.initialize) {
          await plugin.initialize();
          initializedPlugins.push(plugin);
          if (signal.aborted) return;
        } else {
          initializedPlugins.push(plugin);
        }
      }
      tunnelRun = this.mcpTunnel ? this.mcpTunnel.start().catch(error => {
        if (!signal.aborted) {
          try { this.options.onError?.(error instanceof Error ? error : new Error(formatError(error))); } catch {}
        }
      }) : undefined;
      const idleMs = this.options.idleMs ?? 60_000;
      sweep = setInterval(() => {
        const now = Date.now();
        for (const [id, worker] of this.workers) if (worker.failed || worker.idleFor(now) >= idleMs) this.retire(id, worker);
      }, Math.max(10, Math.min(1_000, idleMs / 2)));
      sweep.unref();
      while (!signal.aborted) {
        const attempt = new AbortController();
        const streamSignal = AbortSignal.any([signal, attempt.signal]);
        const resetDelay = () => {
          if (!streamSignal.aborted) delay = initialDelay;
        };
        try {
          for await (const frame of readBridgeStream(this.http, streamSignal, scope, cursor => {
            authRetried = false;
            if (scope && cursor !== undefined) {
              this.scopedCursor = Math.max(this.scopedCursor ?? 0, cursor);
              this.workers.get(scope)?.seedCursor(this.scopedCursor);
            }
          }, this.capabilities)) {
            if (streamSignal.aborted) break;
            if (frame.type === 'supersede') {
              if (!frame.sessionId || frame.sessionId === scope) return;
              if (!scope) {
                const worker = this.workers.get(frame.sessionId);
                if (worker) this.retire(frame.sessionId, worker);
              }
              continue;
            }
            if (frame.type === 'origin_request') {
              if (scope) continue;
              const task = this.handleOriginRequest(frame.command, streamSignal)
                .then(resetDelay, error => {
                  if (!streamSignal.aborted) {
                    try { this.options.onError?.(error instanceof Error ? error : new Error('Bridge origin request failed')); }
                    catch { /* Diagnostics must not reject background origin tasks. */ }
                  }
                })
                .finally(() => { this.originTasks.delete(task); });
              this.originTasks.add(task);
              continue;
            }
            if (!isBridgeSessionId(frame.sessionId) || (scope && frame.sessionId !== scope)) continue;
            if (frame.eventSeq !== undefined && !isEventSeq(frame.eventSeq)) throw new Error('Invalid Bridge event cursor');
            const cursor = this.scopedCursor === undefined ? frame.eventSeq : Math.max(this.scopedCursor, frame.eventSeq ?? 0);
            this.getWorker(frame.sessionId).receive(frame, cursor, error => {
              if (!streamSignal.aborted) {
                this.options.onError?.(new Error(`Bridge session delivery failed; reconnecting for replay: ${formatError(error)}`));
                attempt.abort();
              }
            }, resetDelay);
          }
        } catch (error) {
          if (!streamSignal.aborted) {
            if (error instanceof BridgeHttpError && (error.status === 403 || error.status === 404)) {
              this.options.onError?.(error);
              return;
            }
            if (error instanceof BridgeHttpError && error.status === 401) {
              if (authRetried) {
                this.options.onError?.(error);
                return;
              }
              authRetried = true;
              try {
                await this.options.refreshToken?.();
              } catch (refreshError) {
                if (!signal.aborted) {
                  this.options.onError?.(refreshError instanceof Error ? refreshError : new Error('Bridge token refresh failed'));
                }
                return;
              }
              if (signal.aborted) break;
              continue;
            }
            this.options.onError?.(error instanceof Error ? error : new Error('Bridge stream failed'));
          }
        } finally {
          attempt.abort();
        }
        if (signal.aborted) break;
        await sleep(delay, undefined, { signal }).catch(() => {});
        delay = Math.min(delay * 2, 15_000);
      }
    } finally {
      this.controller.abort();
      if (sweep) clearInterval(sweep);
      await this.mcpTunnel?.close().catch(() => {});
      await tunnelRun;
      for (const [id, worker] of this.workers) this.retire(id, worker);
      await Promise.all([...this.retiring.values(), ...this.originTasks]);
      for (const plugin of initializedPlugins) {
        if (plugin.close) {
          await plugin.close().catch(error => {
            try { this.options.onError?.(error instanceof Error ? error : new Error('Bridge plugin cleanup failed')); }
            catch { /* Diagnostics must not reject shutdown cleanup. */ }
          });
        }
      }
    }
  }
  async close(): Promise<void> {
    this.controller.abort();
    await this.running?.catch(() => {});
  }
}
