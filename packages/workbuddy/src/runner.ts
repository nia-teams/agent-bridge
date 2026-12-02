import { unstable_v2_createSession, unstable_v2_resumeSession, ExecutionError, type Session, type SessionOptions, type UserMessage } from '@tencent-ai/agent-sdk';
import { randomUUID } from 'node:crypto';
import { createToolServer, ToolHttpServer, findExecutable, RuntimeInvalidResumeError, RuntimeMissingResultError, SdkToolActivity, type TurnContext, type TurnRunner } from '@nia-teams/agent-bridge-core';
import { homedir, platform } from 'node:os';
import { execFile, type ChildProcess } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
export interface WorkBuddyOptions { cwd: string; model?: string; fullAuto?: boolean; codebuddyBin?: string }
const autoModels = new Set(['auto', 'auto-chat', 'fast-model', 'balanced-model', 'deep-model']);
const genericModels = new Set(['default-model', 'primary-model']);
const modelHint = 'Pass --model <model-id> or set CODEBUDDY_MODEL to a concrete model ID available to your account (e.g. glm-5.3, kimi-k2.6, or deepseek-v4.1-flash).';

export function resolveWorkBuddyModel(explicit?: string): string {
  const model = (explicit ?? process.env.CODEBUDDY_MODEL)?.trim();
  if (!model) throw new Error(`No WorkBuddy model specified. Without one, WorkBuddy can fall back to Auto routing, which can loop on MCP tool calls under large context. ${modelHint}`);
  const normalized = model.toLowerCase();
  if (autoModels.has(normalized)) throw new Error(`WorkBuddy model ${JSON.stringify(model)} uses Auto routing and is not supported by nia-workbuddy. ${modelHint}`);
  if (genericModels.has(normalized)) throw new Error(`WorkBuddy model ${JSON.stringify(model)} is a generic alias, not a concrete model ID. ${modelHint}`);
  return model;
}

export async function resolveCodeBuddyBinary(explicit?: string): Promise<string> {
  const selected = explicit ?? process.env.CODEBUDDY_BIN;
  // SDK scripts are read by Node, not executed by the OS; dist/*.mjs need no +x.
  if (selected && /\.(?:mjs|cjs|js)$/i.test(selected)) {
    const script = await realpath(selected);
    await access(script, constants.R_OK);
    if (!(await stat(script)).isFile()) throw new Error(`CodeBuddy script is not a file: ${script}`);
    return script;
  }
  const windows = platform() === 'win32';
  const installRoots = windows
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')]
        .filter((root): root is string => Boolean(root))
    : [];
  const binary = await findExecutable('codebuddy', selected, [
    '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy',
    join(homedir(), 'Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy'),
    ...installRoots.flatMap(root => {
      const cli = join(root, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli');
      return [join(cli, 'dist', 'codebuddy-lite-wb.mjs'), join(cli, 'bin', 'codebuddy')]; // Windows also probes .exe.
    }),
    '/opt/homebrew/bin/codebuddy', '/usr/local/bin/codebuddy',
  ], platform());
  if (/\.(?:cmd|bat)$/i.test(binary)) throw new Error('CodeBuddy SDK cannot run a custom batch wrapper; pass --codebuddy-bin with the underlying .js, .mjs, .cjs, or .exe entrypoint');
  // agent-sdk unconditionally rewrites bin/codebuddy to dist/codebuddy-headless.js.
  // Desktop WorkBuddy ships only this ESM bundle. Select its real entrypoint before
  // handing the path to the SDK, including when discovery followed a PATH symlink.
  if ((windows ? /^codebuddy(?:\.exe)?$/i : /^codebuddy$/).test(basename(binary)) && basename(dirname(binary)).toLowerCase() === 'bin') {
    const lite = join(dirname(binary), '../dist/codebuddy-lite-wb.mjs');
    try {
      if (!(await stat(lite)).isFile()) throw new Error(`CodeBuddy bundle is not a file: ${lite}`);
      await access(lite, constants.R_OK);
      return await realpath(lite);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return binary;
}
async function workBuddyBundleEnvironment(binary: string): Promise<SessionOptions['env']> {
  const defaultConfigDir = join(homedir(), '.workbuddy');
  const bundled = binary.includes('WorkBuddy.app') || /[\\/]WorkBuddy[\\/]resources[\\/]app\.asar\.unpacked[\\/]cli[\\/]/i.test(binary);
  if (!bundled && !existsSync(defaultConfigDir)) return undefined;
  const configDir = process.env.CODEBUDDY_CONFIG_DIR || process.env.WORKBUDDY_CONFIG_DIR || defaultConfigDir;
  const env: NonNullable<SessionOptions['env']> = {
    CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
    CODEBUDDY_FORCE_HEADLESS_BUNDLE: '1',
    CODEBUDDY_CONFIG_DIR: configDir,
    WORKBUDDY_CONFIG_DIR: configDir,
  };
  if (!process.env.ACC_PRODUCT_CONFIG_PATH) {
    const cacheDir = join(configDir, 'cache');
    const entries = await readdir(cacheDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const configs = await Promise.all(entries
      .filter(entry => entry.isFile() && /^acc-product-config-v3-.*\.json$/.test(entry.name))
      .map(async entry => {
        const path = join(cacheDir, entry.name);
        return { path, mtime: (await stat(path)).mtimeMs };
      }));
    configs.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
    if (configs[0]) env.ACC_PRODUCT_CONFIG_PATH = configs[0].path;
  }
  return env;
}
// Electron NodeMain exposes the storage binding without starting the desktop UI.
// Only the existing credential file path is passed in argv; keys/tokens stay in memory.
const decryptDesktopTokenScript = String.raw`
const crypto = require('node:crypto');
try {
  const rawKey = JSON.parse(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet());
  if (typeof rawKey.atRestSecretKey !== 'string' || !rawKey.atRestSecretKey) throw new Error();
  const key = crypto.createHash('sha256').update(rawKey.atRestSecretKey, 'utf8').digest();
  const keyId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  const doc = JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'));
  const accessToken = doc?.auth?.accessToken;
  if (accessToken?.$wbEncrypted !== 1 || typeof accessToken.envelope !== 'string') throw new Error();
  const env = JSON.parse(Buffer.from(accessToken.envelope, 'base64').toString('utf8'));
  function encodeUint32(v) { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(v, 0); return b; }
  function encodeLP(s) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([encodeUint32(b.length), b]); }
  const aad = Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'), Buffer.from([1]), encodeLP('WBEV1'), encodeLP('sym-v1'),
    encodeUint32(env.suite), encodeLP(keyId), Buffer.from([2]), Buffer.from([0]), Buffer.from([0]),
  ]);
  const nonce = Buffer.from(env.nonce, 'base64'), tag = Buffer.from(env.authTag, 'base64');
  if (nonce.length !== 12 || tag.length !== 16) throw new Error();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad); decipher.setAuthTag(tag);
  const token = Buffer.concat([decipher.update(Buffer.from(env.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  if (!token.trim()) throw new Error();
  process.stdout.write(JSON.stringify({ token }) + '\n', () => process.exit(0));
} catch { process.exit(1); }
`;
const desktopTokenCache = new Map<string, { mtimeMs: number; token: Promise<string> }>();
const systemTerminalHint = 'If you are using WorkBuddy’s built-in sandbox or terminal, run nia-workbuddy start from your system terminal (macOS Terminal or iTerm, Windows PowerShell or Terminal).';

function desktopAuthDirectory(): string | undefined {
  switch (platform()) {
    case 'darwin': return join(homedir(), 'Library/Application Support/CodeBuddyExtension/Data/Public/auth');
    case 'win32': return process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'CodeBuddyExtension/Data/Public/auth') : undefined;
    default: return join(homedir(), '.local/share/CodeBuddyExtension/Data/Public/auth');
  }
}
function workBuddyElectron(binary: string): string {
  const app = binary.indexOf('WorkBuddy.app');
  if (app !== -1) {
    const electron = join(binary.slice(0, app + 'WorkBuddy.app'.length), 'Contents/MacOS/Electron');
    if (existsSync(electron)) return electron;
  }
  if (platform() === 'darwin') return '/Applications/WorkBuddy.app/Contents/MacOS/Electron';
  // Both cli/bin/codebuddy(.exe) and cli/dist/codebuddy-lite-wb.mjs are four directories below the install root.
  return join(dirname(binary), '../../../..', platform() === 'win32' ? 'WorkBuddy.exe' : 'workbuddy');
}
async function decryptDesktopToken(binary: string, authFilePath: string, signal: AbortSignal): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' };
  return new Promise<string>((resolve, reject) => {
    const child = execFile(workBuddyElectron(binary), ['-e', decryptDesktopTokenScript, authFilePath], { env, signal, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
      // execFile errors include captured output: do not propagate them or their cause.
      if (error) {
        reject(new Error(`Unable to decrypt WorkBuddy desktop credentials; log in to WorkBuddy or set CODEBUDDY_AUTH_TOKEN. ${systemTerminalHint}`));
        return;
      }
      try {
        const result = JSON.parse(stdout);
        if (typeof result.token !== 'string' || !result.token.trim()) throw new Error();
        resolve(result.token);
      } catch { reject(new Error(`Unable to decrypt WorkBuddy desktop credentials: WorkBuddy desktop credential decryption returned no token. ${systemTerminalHint}`)); }
    });
    child.stdin?.end();
  });
}
async function workBuddyEnvironment(binary: string, signal: AbortSignal): Promise<SessionOptions['env']> {
  signal.throwIfAborted();
  const env = await workBuddyBundleEnvironment(binary);
  signal.throwIfAborted();
  if (process.env.CODEBUDDY_AUTH_TOKEN) return env;
  const authDir = desktopAuthDirectory();
  if (!authDir) return env;
  const files = await readdir(authDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw new Error(`Unable to read WorkBuddy desktop auth directory. ${systemTerminalHint}`);
  });
  const names = files.filter(file => file.isFile() && file.name.endsWith('.info')).map(file => file.name)
    .sort((a, b) => Number(b === 'workbuddy-desktop.info') - Number(a === 'workbuddy-desktop.info') || a.localeCompare(b));
  for (const name of names) {
    signal.throwIfAborted();
    const path = join(authDir, name);
    let text: string, mtimeMs: number;
    try { mtimeMs = (await stat(path)).mtimeMs; text = await readFile(path, { encoding: 'utf8', signal }); }
    catch { signal.throwIfAborted(); throw new Error(`Unable to read WorkBuddy desktop credentials. ${systemTerminalHint}`); }
    signal.throwIfAborted();
    let doc;
    try { doc = JSON.parse(text); } catch { continue; }
    const accessToken = doc?.auth?.accessToken;
    let token: string;
    if (typeof accessToken === 'string' && accessToken.trim()) token = accessToken;
    else if (accessToken?.$wbEncrypted === 1 && typeof accessToken.envelope === 'string') {
      const cacheKey = JSON.stringify([path, binary]);
      let cached = desktopTokenCache.get(cacheKey);
      if (!cached || cached.mtimeMs !== mtimeMs) {
        const token = decryptDesktopToken(binary, path, signal);
        cached = { mtimeMs, token }; desktopTokenCache.set(cacheKey, cached);
        void token.catch(() => { if (desktopTokenCache.get(cacheKey) === cached) desktopTokenCache.delete(cacheKey); });
      }
      token = await cached.token;
    } else continue;
    const result = { ...env, CODEBUDDY_AUTH_TOKEN: token };
    const uid = doc?.account?.uid;
    if (!process.env.ACC_USER_ID && (typeof uid === 'string' || typeof uid === 'number') && String(uid)) {
      return { ...result, ACC_USER_ID: String(uid) };
    }
    return result;
  }
  return env;
}
export async function preflightWorkBuddyEnvironment(binary: string, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(20_000);
  const preflightSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  preflightSignal.throwIfAborted();
  // readdir and stat do not take an AbortSignal, so bound the wait as well.
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(preflightSignal.reason === timeout.reason
      ? new Error(`WorkBuddy credential preflight timed out. ${systemTerminalHint}`)
      : preflightSignal.reason);
    preflightSignal.addEventListener('abort', onAbort, { once: true });
  });
  try { await Promise.race([workBuddyEnvironment(binary, preflightSignal), aborted]); }
  finally { preflightSignal.removeEventListener('abort', onAbort); }
}

// agent-sdk 0.3.300's V2 Session owns initialization, MCP, output and close.
// Its send() resets the read iterator, and it has no public steer(). Keep these
// two writes on the same transport without discarding any pending events.
interface WorkBuddyTransport {
  readonly closed: boolean;
  readonly process: ChildProcess | null;
  readonly options: { stderr?: (data: string) => void };
  start(): void;
  sendUserMessage(message: UserMessage): void;
  sendControlRequest(request: { subtype: 'steer'; session_id: string; expected_request_id: string; content_blocks: Array<{ type: 'text'; text: string }> }, timeoutMs: number): Promise<{ steered?: boolean; reason?: string }>;
}
function streamingTransport(session: Session, stderr: (data: string) => void, spawn: (child: ChildProcess) => void): WorkBuddyTransport {
  const { _transport: transport } = session as Session & { _transport?: WorkBuddyTransport };
  if (!transport?.options || typeof transport.start !== 'function' || typeof transport.sendUserMessage !== 'function' || typeof transport.sendControlRequest !== 'function') {
    throw new Error('WorkBuddy SDK does not expose the expected streaming transport');
  }
  // V2 does not expose Query's stderr option.
  transport.options.stderr = stderr;
  const start = transport.start.bind(transport);
  transport.start = () => {
    // SDK startup awaits a version lookup before spawning. Do not let a late
    // continuation (or a write after CLI exit) resurrect a closed transport.
    if (transport.closed) throw new Error('WorkBuddy transport is closed');
    const alreadyStarted = !!transport.process;
    start();
    if (!alreadyStarted && transport.process) spawn(transport.process);
  };
  return transport;
}

const requestIdKey = 'codebuddy.ai/conversationRequestId';
function userInput(prompt: string): UserMessage & { _meta: Record<typeof requestIdKey, string> } {
  // CodeBuddy requires a UUIDv7 without hyphens. Keep the UUID variant and
  // random tail, substituting the v7 timestamp and version into a random UUID.
  const id = `${Date.now().toString(16).padStart(12, '0')}7${randomUUID().replaceAll('-', '').slice(13)}`;
  return { type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: prompt }, _meta: { [requestIdKey]: id } };
}
interface ActiveTurn {
  context: TurnContext;
  toolActivity: SdkToolActivity;
  finish(error?: unknown): void;
  phase: 'starting' | 'active' | 'draining' | 'complete';
  steerFailure?: Error;
  requestId?: string;
  admitted: number;
  usedTool?: boolean;
  modelError?: string;
  steers: Array<Promise<string | undefined>>;
}

class WorkBuddySession {
  private readonly controller = new AbortController();
  private session?: Session;
  private transport?: WorkBuddyTransport;
  private turn?: ActiveTurn;
  private sessionId?: string;
  private stderr = '';
  private token?: string;
  private child?: { process: ChildProcess; exited: Promise<void> };
  readonly done: Promise<void>;
  get closed(): boolean { return this.controller.signal.aborted || this.transport?.closed === true; }

  constructor(private readonly options: WorkBuddyOptions, private readonly model: string, initial: TurnContext, readonly cwd: string, readonly contract: string, scope: AbortSignal) {
    const stop = () => this.stop();
    scope.addEventListener('abort', stop, { once: true });
    // run() assigns the active turn before initialization starts.
    this.done = Promise.resolve().then(() => this.read(initial)).finally(() => scope.removeEventListener('abort', stop));
  }

  stop(): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    this.session?.close();
  }

  async run(context: TurnContext): Promise<void> {
    context.signal.throwIfAborted();
    if (this.turn) throw new Error('A WorkBuddy turn is already active');
    const stop = () => this.stop();
    context.signal.addEventListener('abort', stop, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        const turn: ActiveTurn = { context, toolActivity: new SdkToolActivity(), finish: error => error ? reject(error) : resolve(), phase: 'starting', admitted: 0, steers: [] };
        this.turn = turn;
        try {
          context.onSteer?.(prompt => this.steer(turn, prompt));
          if (this.transport) this.write(turn, context.prompt);
        } catch (error) { this.stop(); turn.finish(error); }
      });
    } finally {
      context.signal.removeEventListener('abort', stop);
      if (this.closed) await this.done;
    }
  }

  private currentContext(): TurnContext | undefined {
    const turn = this.turn;
    return turn && turn.phase !== 'complete' && !this.closed && !turn.context.signal.aborted ? turn.context : undefined;
  }

  private steer(turn: ActiveTurn, prompt: string): boolean {
    if (this.turn !== turn || turn.phase !== 'active' || this.closed || turn.admitted >= 64 || !this.sessionId || !turn.requestId || !this.transport) return false;
    turn.admitted++;
    // This is a native steer, not an ordinary user frame (which starts another
    // request). The CLI may already be idle while its result is still in transit.
    turn.steers.push(this.transport.sendControlRequest({ subtype: 'steer', session_id: this.sessionId, expected_request_id: turn.requestId,
      content_blocks: [{ type: 'text', text: prompt }] }, 10_000).then(reply => {
      if (reply.steered === true) return;
      if (reply.steered === false && (reply.reason === 'idle' || reply.reason === 'stale')) { if (turn.phase === 'active') turn.phase = 'draining'; return prompt; }
      throw new Error('WorkBuddy CLI did not accept live steering; update the local WorkBuddy CLI');
    }).catch(error => {
      if (!this.closed) {
        turn.steerFailure = new Error('WorkBuddy live steering failed', { cause: error });
        this.stop();
      }
      // Ambiguous admission must never be retried, even if the SDK lost its acknowledgement.
      return undefined;
    }));
    return true;
  }

  private write(turn: ActiveTurn, prompt: string): void {
    const input = userInput(prompt);
    turn.requestId = input._meta[requestIdKey];
    turn.phase = 'starting';
    this.transport!.sendUserMessage(input);
  }

  private async read(initial: TurnContext): Promise<void> {
    let server: ReturnType<typeof createToolServer> | undefined, deferred: ToolHttpServer | undefined;
    let failure: unknown = new Error('Runtime stream ended without a result');
    const signal = this.controller.signal;
    try {
      signal.throwIfAborted();
      const binary = await resolveCodeBuddyBinary(this.options.codebuddyBin);
      signal.throwIfAborted();
      const env = await workBuddyEnvironment(binary, signal);
      signal.throwIfAborted();
      this.token = env?.CODEBUDDY_AUTH_TOKEN ?? process.env.CODEBUDDY_AUTH_TOKEN;
      const fullAuto = this.options.fullAuto ?? true;
      const tools = { signal, callTool: async (name: string, args: Record<string, unknown>) => {
        const context = this.currentContext();
        if (!context) throw new Error('No active WorkBuddy turn');
        return context.callTool(name, args);
      } };
      server = createToolServer({ ...tools, tools: initial.tools.filter(tool => !tool.deferLoading) });
      const deferredTools = initial.tools.filter(tool => tool.deferLoading);
      if (deferredTools.length) deferred = new ToolHttpServer({ ...tools, tools: deferredTools });
      const endpoint = await deferred?.start();
      signal.throwIfAborted();
      const options: SessionOptions = {
        pathToCodebuddyCode: binary, cwd: this.cwd, model: this.model,
        // Preserve Query's default: background tasks cannot publish without an active turn.
        env: { CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: process.env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS ?? '1', ...env },
        permissionMode: fullAuto ? 'bypassPermissions' : 'default',
        settingSources: ['user', 'project', 'local'], systemPrompt: { append: initial.systemPrompt },
        mcpServers: { nia: { type: 'sdk', name: 'nia', instance: server } as unknown as import('@tencent-ai/agent-sdk').McpSdkServerConfig, ...(endpoint ? { nia_deferred: endpoint } : {}) },
        canUseTool: async (name, input, detail) => {
          const context = this.currentContext();
          if (!context) return { behavior: 'deny', message: 'No active WorkBuddy turn' };
          if (this.turn) this.turn.usedTool = true;
          detail.signal?.throwIfAborted();
          // Collaboration tools own their server-side authorization and confirmations.
          if (name.startsWith('mcp__nia__') || name.startsWith('mcp__nia_deferred__') || fullAuto && name !== 'AskUserQuestion') return { behavior: 'allow', updatedInput: input };
          const result = await context.permission(name, input, detail.signal);
          return result.behavior === 'allow' ? { behavior: 'allow', updatedInput: result.updatedInput ?? input } : { behavior: 'deny', message: result.message ?? 'Denied' };
        },
      };
      const session = this.session = initial.resume ? unstable_v2_resumeSession(initial.resume, options) : unstable_v2_createSession(options);
      this.transport = streamingTransport(session, data => {
        this.stderr = (this.stderr + data).slice(-4096); process.stderr.write(data);
      }, child => {
        const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });
        this.child = { process: child, exited };
        // The SDK does not handle stdin errors after writing to an exiting CLI.
        child.stdin?.on('error', () => this.stop());
      });
      const firstInput = userInput(initial.prompt);
      this.turn!.requestId = firstInput._meta[requestIdKey];
      await session.send(firstInput);
      while (!signal.aborted) {
        let sawResult = false;
        for await (const event of session.stream()) {
          if (signal.aborted) break;
          const turn = this.turn;
          if (event.type === 'result') sawResult = true;
          if (!turn || turn.phase === 'complete') continue;
          const { context } = turn;
          if (event.type === 'error') { turn.modelError = event.error; throw new Error(event.error); }
          if (event.type === 'result') {
            // Result.uuid identifies the event, not its input. Recent CodeBuddy
            // adds _requestId; earlier CLIs still serialize the one normal input.
            const { _requestId: id } = event as typeof event & { _requestId?: string };
            if (id && id !== turn.requestId) continue;
            turn.phase = 'complete';
            if (event.is_error || event.subtype !== 'success') {
              turn.modelError = event.subtype === 'success' ? event.result : event.errors?.join('\n');
              throw new Error(turn.modelError || `WorkBuddy turn failed: ${event.subtype}`);
            }
          }
          if (!this.sessionId && (event.type === 'system' && event.subtype === 'init' || event.type === 'result') && event.session_id) {
            await context.session(event.session_id);
            this.sessionId = event.session_id;
          }
          if (turn.phase === 'starting' && this.sessionId && (event.type === 'system' && event.subtype === 'init' || event.type === 'assistant' && !event.parent_tool_use_id || event.type === 'tool_progress')) turn.phase = 'active';
          if (event.type === 'assistant') {
            const tools = event.message.content.filter(block => block.type === 'tool_use');
            if (tools.length) {
              turn.usedTool = true;
              if (!event.parent_tool_use_id) {
                const label = turn.toolActivity.startBatch(tools);
                if (label) await context.activity('executing', label);
              }
            }
          } else if (event.type === 'tool_progress') {
            turn.usedTool = true;
            const label = turn.toolActivity.progress(event.tool_name, event.tool_use_id);
            if (label) await context.activity('executing', label);
          }
          if (event.type !== 'result') continue;
          const declined = (await Promise.all(turn.steers)).filter((prompt): prompt is string => prompt !== undefined);
          if (turn.steerFailure) throw turn.steerFailure;
          if (signal.aborted || this.transport.closed && declined.length) break;
          turn.steers.length = 0;
          if (declined.length) this.write(turn, declined.join('\n\n'));
          else { this.turn = undefined; turn.finish(); }
        }
        if (!sawResult) break; // EOF without a terminal; do not replay any admitted input.
      }
    } catch (error) { failure = error; }
    finally {
      this.stop();
      await Promise.allSettled([server?.close(), deferred?.close(), this.waitForExit()]);
      const turn = this.turn;
      this.turn = undefined;
      turn?.finish(turn.context.signal.aborted ? turn.context.signal.reason : this.failure(turn.steerFailure ?? failure, turn));
    }
  }

  private async waitForExit(): Promise<void> {
    const child = this.child;
    if (!child) return;
    // SDK closes stdin then sends SIGTERM (POSIX) or waits for EOF (Windows).
    // Do not leave a child holding the old session open if it ignores shutdown.
    const timer = setTimeout(() => child.process.kill('SIGKILL'), 8000);
    try { await child.exited; } finally { clearTimeout(timer); }
  }

  private failure(cause: unknown, turn: ActiveTurn): Error {
    const text = cause instanceof Error ? cause.message : String(cause);
    const redact = (value: string) => stripVTControlCharacters(this.token ? value.replaceAll(this.token, '[redacted]') : value);
    const stderr = redact(this.stderr);
    const retryableResume = turn.context.resume && !turn.usedTool && !turn.admitted;
    const missing = retryableResume && !this.sessionId && `No conversation found with session ID: ${turn.context.resume}`;
    if (/Invalid OIDC token/i.test(`${stderr}\n${text}`)) return new Error('WorkBuddy desktop authentication expired or invalid (Invalid OIDC token). Open WorkBuddy desktop, sign in again, and retry.');
    if (missing && (stderr.includes(missing) || text.includes(missing))) return new RuntimeMissingResultError(false, missing);
    const excerpt = stderr.split(/\r?\n/).map(line => line.trim())
      .filter(line => line && !/Git Bash (?:was )?not found|fall(?:s|ing) back to PowerShell/i.test(line)).slice(-3).join(' | ').slice(-400);
    const safe = redact(text);
    const message = safe + (excerpt && !safe.includes(excerpt) ? `: ${excerpt}` : '');
    // Match the incident's gateway diagnostic and the CLI's documented token-limit form.
    // The Tencent V2 SDK throws ExecutionError before yielding a result with errors[].
    const modelError = cause instanceof ExecutionError ? redact(cause.errors.join('\n')).trim() :
      turn.modelError === text ? safe.trim() : '';
    if (retryableResume && (
      /^400 the request parameters were rejected by the model provider(?: \([\da-f-]+\/[\da-f-]+\))?$/i.test(modelError) ||
      /^(?:400 )?prompt is too long: \d+ tokens > \d+ maximum$/i.test(modelError)
    )) return new RuntimeInvalidResumeError(message);
    // SessionHost treats the exact generic EOF string as retryable.
    return new Error(message === 'Runtime stream ended without a result' ? `${message}: WorkBuddy stream closed` : message);
  }
}

export function createWorkBuddyRunner(options: WorkBuddyOptions): TurnRunner {
  const model = resolveWorkBuddyModel(options.model);
  const sessions = new Map<AbortSignal, WorkBuddySession>();
  let closing = false;
  return Object.assign(async (context: TurnContext) => {
    if (closing) throw new Error('WorkBuddy runner is closed');
    const scope = context.sessionSignal ?? context.signal;
    const cwd = resolve(options.cwd);
    const workspace = (path: string) => platform() === 'win32' ? path.toLowerCase() : path;
    const contract = JSON.stringify([context.systemPrompt, context.tools]);
    let session = sessions.get(scope);
    const changedWorkspace = !!session && workspace(session.cwd) !== workspace(cwd);
    if (session && (session.closed || changedWorkspace || session.contract !== contract)) {
      session.stop(); await session.done; session = undefined;
    }
    if (closing) throw new Error('WorkBuddy runner is closed');
    scope.throwIfAborted(); context.signal.throwIfAborted();
    // SessionHost also validates the saved cwd before passing a cold resume.
    // A changed workspace within this runner must not reuse its old runtime ID.
    const turn = changedWorkspace ? { ...context, resume: undefined } : context;
    if (!session) {
      const current = session = new WorkBuddySession(options, model, turn, cwd, contract, scope);
      sessions.set(scope, current);
      void current.done.then(() => { if (sessions.get(scope) === current) sessions.delete(scope); });
    }
    try { await session.run(turn); }
    finally { if (!context.sessionSignal) { session.stop(); await session.done; } }
  }, { close: async () => {
    closing = true;
    const open = [...sessions.values()];
    for (const session of open) session.stop();
    await Promise.all(open.map(session => session.done));
  } });
}
