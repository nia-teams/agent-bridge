import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { diagnosticText } from '@nia-teams/agent-bridge-core';
import { permissionOption } from './approval.mjs';
import { isCascadeId, isSqliteUnavailableError, parseGenMetadata, readConversationStates, readConversationSummaries, readRootConversation, readTrajectoryMetadata, readUsagePage, readUsageTail } from './gen-metadata.mjs';
const MAX_RECENT_IDS = 4096;
const MAX_SETTLED_CHILDREN = 256;
function remember(ids, id) {
  ids.add(id);
  if (ids.size > MAX_RECENT_IDS) ids.delete(ids.values().next().value);
}

const toolUpdates = new Set(['tool_call', 'tool_call_update']);
const updates = new Set(['agent_thought_chunk', 'agent_message_chunk', ...toolUpdates]);
const newStream = () => ({ thinking: false, calls: new Map() });
const invoke = /^(?:Run )?invoke_subagent$/i;
const sendMessageTool = /^(?:Run )?send_message$/i;
const CHILD_RESUME_ACTIVATION_TIMEOUT_MS = 5_000;
const clean = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) || undefined : undefined;
function firstText(max, ...values) {
  for (const value of values) {
    const text = clean(value, max);
    if (text) return text;
  }
}
const invocationPrompt = entry => firstText(32_000, entry?.prompt, entry?.Prompt, entry?.task, entry?.Task,
  entry?.description, entry?.Description, entry?.message, entry?.Message);
const invocationTitle = entry => firstText(200, entry?.title, entry?.Title, entry?.subagentName, entry?.SubagentName,
  entry?.subagent_name, entry?.agentName, entry?.AgentName, entry?.agent_name, entry?.name, entry?.Name, entry?.role, entry?.Role);
const nativeToolNames = new Map(Object.entries({
  shell: ['run_command', 'running_command', 'execute_command'],
  read: ['view_file', 'read_file'],
  write: ['write_to_file', 'write_file'],
  edit: ['replace_file_content', 'multi_replace_file_content', 'edit_file'],
  ls: ['list_dir'],
  grep: ['grep_search', 'find_by_name', 'search'],
  web_fetch: ['read_url_content', 'fetch'],
  web_search: ['search_web'],
}).flatMap(([name, aliases]) => [name, ...aliases].map(alias => [alias, name])));
const nativeToolKinds = new Map([['read', 'read'], ['edit', 'edit'], ['search', 'grep'], ['fetch', 'web_fetch']]);
const isToolIdentifier = value => typeof value === 'string' && value.length > 0 && !/[^A-Za-z0-9_.-]/.test(value);
const isMcpWrapperName = value => typeof value === 'string' && /^(?:(?:MCP Tool|Run)\s+)?call_mcp_tool$/i.test(value.trim());
function isExplicitMcpUpdate(update) {
  if (update.serverName) return true;
  const names = [update.toolName, update.tool, update.name].map(v => clean(v, 512)).filter(Boolean);
  if (names.some(v => isMcpWrapperName(v) || Boolean(qualifiedMcpName(v)))) return true;
  const title = clean(update.title, 512);
  return Boolean(title && (/^MCP Tool\s/i.test(title) || Boolean(qualifiedMcpName(title))));
}
function isNativeSendMessageUpdate(update) {
  if (isExplicitMcpUpdate(update)) return false;
  const names = [update.toolName, update.tool, update.name].map(v => clean(v, 512)).filter(Boolean);
  const title = clean(update.title, 512);
  return names.some(v => sendMessageTool.test(v)) || (names.length === 0 && Boolean(title && sendMessageTool.test(title)));
}
function sendMessageRecipient(input) {
  const id = firstText(64, input?.Recipient, input?.recipient);
  return isCascadeId(id) ? id : undefined;
}
function parseToolInput(input) {
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* opaque ACP argument */ } }
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) return { value: input };
  return input;
}
function qualifiedMcpName(name) {
  if (typeof name !== 'string') return;
  const identifier = name.trim().replace(/^(?:MCP Tool|Run)\s+/i, '');
  const niaSlashed = /^nia\/([A-Za-z0-9_.-]+)$/.exec(identifier);
  if (niaSlashed) return niaSlashed[1].slice(0, 512);
  if (!isToolIdentifier(identifier)) return;
  const qualified = /^mcp__([A-Za-z0-9_.-]+?)__(.+)$/.exec(identifier) ?? /^mcp_([A-Za-z0-9.-]+)_(.+)$/.exec(identifier);
  if (qualified) return (qualified[1] === 'nia' ? qualified[2] : identifier).slice(0, 512);
}
function formatWrappedMcpName(serverName, toolName) {
  if (typeof serverName !== 'string' || typeof toolName !== 'string') return;
  const server = serverName.trim();
  const identifier = toolName.trim().replace(/^(?:MCP Tool|Run)\s+/i, '');
  if (!server || !identifier || isMcpWrapperName(identifier)) return;
  const qualified = qualifiedMcpName(identifier);
  if (server === 'nia') {
    const resolved = qualified ?? identifier;
    return isToolIdentifier(resolved) ? resolved.slice(0, 512) : undefined;
  }
  if (qualified) return qualified;
  if (!isToolIdentifier(server)) return;
  const bare = identifier.startsWith(`${server}/`) ? identifier.slice(server.length + 1) : identifier;
  return isToolIdentifier(bare) ? `mcp__${server}__${bare}`.slice(0, 512) : undefined;
}
function extractMcpHints(update, rawInput, argsInput, priorIsWrapper = false) {
  const isWrapper = [update.toolName, update.tool, update.name].some(isMcpWrapperName);
  const wrapperCall = isWrapper || priorIsWrapper;
  const directName = [update.toolName, update.tool, update.name]
    .map(value => clean(value, 512))
    .find(value => value && !isMcpWrapperName(value));
  const nestedName = [rawInput?.ToolName, rawInput?.toolName, rawInput?.tool_name, rawInput?.tool,
    argsInput?.ToolName, argsInput?.toolName, argsInput?.tool_name, argsInput?.tool]
    .map(value => clean(value, 512))
    .find(value => value && !isMcpWrapperName(value));
  const inputServer = firstText(512, rawInput?.server, rawInput?.serverName, rawInput?.ServerName,
    argsInput?.server, argsInput?.serverName, argsInput?.ServerName);
  const inputWrapped = wrapperCall || (!directName && Boolean(inputServer && nestedName));
  const serverName = firstText(512, update.serverName, inputWrapped ? inputServer : undefined);
  const fallbackInputName = inputWrapped
    ? [rawInput?.name, argsInput?.name].map(value => clean(value, 512)).find(value => value && !isMcpWrapperName(value))
    : undefined;
  return {
    isWrapper,
    wrapperCall,
    inputWrapped,
    serverName,
    directName,
    nestedName,
    toolName: directName ?? (inputWrapped ? nestedName ?? fallbackInputName : undefined),
  };
}
const isInputRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function mergeToolInput(previous, patch) {
  if (patch === undefined) return previous;
  if (!previous) return patch;
  // ACP updates may omit keys even inside a tool's arguments object.
  const merged = { ...previous, ...patch };
  for (const [key, value] of Object.entries(patch)) {
    if (isInputRecord(value) && Object.hasOwn(previous, key) && isInputRecord(previous[key])) {
      merged[key] = mergeToolInput(previous[key], value);
    }
  }
  return merged;
}
function normalizeToolCall(update, rawInput, prior) {
  const { title, kind } = update;
  const argsInput = parseToolInput(update.args);
  const { wrapperCall, inputWrapped, serverName, directName, nestedName, toolName } =
    extractMcpHints(update, rawInput, argsInput, isMcpWrapperName(prior?.name));
  const rawName = directName ?? nestedName;
  const titleText = typeof title === 'string' ? title : undefined;
  const titledMatch = /^MCP Tool ([A-Za-z0-9_./-]+)$/.exec(titleText ?? '')?.[1];
  const titledName = titledMatch && !isMcpWrapperName(titledMatch) ? titledMatch : undefined;
  const wrappedName = formatWrappedMcpName(serverName, toolName ?? titledName);
  const priorMcpName = prior?.mcpName && !isMcpWrapperName(prior.mcpName) ? prior.mcpName : undefined;
  const mcpName = [wrappedName, qualifiedMcpName(titledName), qualifiedMcpName(rawName), qualifiedMcpName(titleText),
    qualifiedMcpName(priorMcpName), titledName, priorMcpName]
    .find(name => isToolIdentifier(name) && name.length <= 512);
  if (mcpName) {
    const previous = prior?.mcpName === mcpName ? prior.input : undefined;
    const payload = rawInput !== undefined ? rawInput : argsInput;
    const envelope = rawInput?.Arguments ?? rawInput?.args ?? rawInput?.parameters ?? rawInput?.input
      ?? argsInput?.Arguments ?? argsInput?.args ?? argsInput?.parameters ?? argsInput?.input;
    // An unwrapped nia_call_tool already has its own { name, arguments } payload.
    const directCall = mcpName === 'nia_call_tool' && !inputWrapped && envelope === undefined &&
      (typeof payload?.name === 'string' || typeof previous?.name === 'string');
    const wrappedArgs = rawInput?.arguments ?? argsInput?.arguments;
    const patch = directCall ? payload
      : envelope !== undefined ? envelope
      : wrappedArgs !== undefined ? wrappedArgs
      : inputWrapped ? undefined : payload;
    return { name: mcpName, mcpName, input: mergeToolInput(previous, parseToolInput(patch)) };
  }

  const isFileTitle = /^File\s/i.test(titleText ?? '');
  const filePath = isFileTitle ? titleText?.slice(4).trim() || undefined : undefined;
  const nativeAlias = value => typeof value === 'string'
    ? nativeToolNames.get(value.trim().replace(/^(?:Run|Running)\s+/i, '').toLowerCase()) : undefined;
  // An execute title is the command itself, which could also be a tool name (e.g. "ls").
  // Other broad ACP kinds can describe several tools, e.g. "edit" for a file write.
  const nativeName = wrapperCall ? undefined
    : kind === 'execute' ? 'shell' : nativeAlias(rawName) ?? prior?.nativeName ?? nativeAlias(titleText)
      ?? nativeToolKinds.get(kind) ?? (isFileTitle ? 'read' : undefined);
  if (nativeName) {
    const previous = prior?.name === nativeName ? prior.input : undefined;
    const input = { ...mergeToolInput(previous, rawInput) };
    const path = rawInput?.path ?? rawInput?.Path ?? rawInput?.file_path ?? rawInput?.AbsolutePath ?? rawInput?.TargetFile;
    const query = rawInput?.query ?? rawInput?.Query;
    switch (nativeName) {
      case 'shell':
        input.command = rawInput?.command ?? rawInput?.cmd ?? rawInput?.CommandLine ?? rawInput?.command_line ?? rawInput?.commandLine
          ?? previous?.command ?? titleText;
        input.description = rawInput?.description ?? rawInput?.Description ?? previous?.description;
        break;
      case 'read': case 'write': case 'edit':
        input.path = path ?? previous?.path ?? filePath;
        break;
      case 'ls':
        input.path = path ?? rawInput?.DirectoryPath ?? rawInput?.directoryPath ?? previous?.path ?? filePath;
        break;
      case 'grep':
        input.pattern = rawInput?.pattern ?? rawInput?.Pattern ?? previous?.pattern;
        input.query = query ?? previous?.query;
        input.path = path ?? rawInput?.SearchPath ?? rawInput?.searchPath ?? rawInput?.SearchDirectory ??
          rawInput?.DirectoryPath ?? rawInput?.directoryPath ?? previous?.path;
        break;
      case 'web_fetch':
        input.url = rawInput?.url ?? rawInput?.Url ?? rawInput?.URL ?? previous?.url;
        break;
      case 'web_search':
        input.query = query ?? previous?.query;
        break;
    }
    return { name: nativeName, nativeName, input };
  }

  const name = wrapperCall ? 'call_mcp_tool'
    : [rawName, titleText, prior?.name, kind].find(isToolIdentifier)?.slice(0, 128) ?? 'tool';
  const label = titleText !== name ? clean(titleText?.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' '), 160) : undefined;
  return { name, input: mergeToolInput(prior?.name === name ? prior.input : undefined, rawInput), label };
}
const isMissingSession = error => /^Session not found(?:: |$)/i.test(error.message);
function atomicWrite(path, body) {
  const tmp = `${path}.${randomUUID()}`;
  try { writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' }); renameSync(tmp, path); }
  finally { rmSync(tmp, { force: true }); }
}

function readLocalAgyToken(agyHome) {
  try {
    const { token } = JSON.parse(readFileSync(join(agyHome, 'antigravity-oauth-token'), 'utf8'));
    const accessToken = typeof token?.access_token === 'string' ? token.access_token.trim() : '';
    return { accessToken, hasRefreshToken: Boolean(token?.refresh_token), expiryMs: Date.parse(token?.expiry) };
  } catch { return null; }
}

// ACP can reject an access-only OAuth token several minutes before its reported expiry.
const TOKEN_ROTATION_LEAD_MS = 10 * 60_000;
const MIN_USABLE_TOKEN_TTL_MS = 5 * 60_000;
const tokenNearExpiry = token => Number.isFinite(token?.expiryMs) && token.expiryMs <= Date.now() + TOKEN_ROTATION_LEAD_MS;
const usableDiskToken = token => Boolean(token?.accessToken && (token.hasRefreshToken || (Number.isFinite(token.expiryMs) && token.expiryMs > Date.now() + MIN_USABLE_TOKEN_TTL_MS)));
const isReplacementToken = (disk, token) => usableDiskToken(disk) && disk.accessToken !== token?.accessToken;
const canRotateToToken = (disk, token, retiredTokens) => isReplacementToken(disk, token) && !retiredTokens?.has(disk.accessToken);
const acpExited = Symbol('AGY ACP process exited');
const continuationPrompt = '[System] AGY restarted before this turn finished. Review the resumed history and any interrupted subagents, then continue unfinished work without repeating completed steps.';
const executorWarningLine = /^\s*⚠️?\s+(?:(?:agent\s+)?executor\s+error\s*:|oauth2:\s*token expired and refresh token is not set\b|request failed\b|rpc\s+error\s*:|(?:(?:individual|third[- ]party|model|daily|weekly|monthly|user|account)\s+)?quota(?:[_ ]exhausted|\s+(?:reached|exceeded))\b|rate\s+limit\s+exceeded\b|too\s+many\s+requests\b|resource[_ ]exhausted\b)/i;

function authErrorCode(error) {
  const status = error?.data?.status ?? error?.data?.statusCode ?? error?.status ?? error?.code;
  const parts = [error?.message, error?.data?.details, error?.data?.message];
  if (typeof error?.data === 'string') parts.push(error.data);
  else if (error?.data && typeof error.data === 'object') {
    try { parts.push(JSON.stringify(error.data)); } catch { /* ignore */ }
  }
  const message = parts.filter(Boolean).join('\n') || String(error ?? '');
  if (/^(?:429|RESOURCE_EXHAUSTED)$/i.test(status) || /(?:^|\b(?:HTTP|status(?: code)?)[: ]+)429\b|\b(?:too many requests|resource[_ ]exhausted|quota[_ ]exhausted|quota\s+(?:exceeded|reached)|rate\s+limit\s+exceeded)\b/i.test(message)) return 'quota_exhausted';
  if (/^(?:401|403|UNAUTHENTICATED|PERMISSION_DENIED|RESTRICTED_AGE)$/i.test(status) || /(?:^|\n|\b(?:HTTP|status(?: code)?)[: ]+)(?:401|403)\b|\b(?:unauthenticated|unauthorized|authentication required|permission_denied|restricted[_ ]age|invalid[_ ](?:grant|token)|oauth[^\n]*expired|token[^\n]*expired|expired[^\n]*token)\b/i.test(message)) return 'auth_invalid';
}

const MAX_ERROR_DETAIL = 500;
const modelNotFoundPattern = /(?:\bunknown model key\b[^\n]*:\s*model not found\b|\bunknown model id[ \t]*:[ \t]*\S+)/i;

function rawErrorParts(value) {
  if (!value) return [];
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object') return [String(value)];
  const parts = [];
  if (typeof value.message === 'string') parts.push(value.message);
  if (typeof value.details === 'string') parts.push(value.details);
  if (typeof value.data === 'string') parts.push(value.data);
  else if (value.data && typeof value.data === 'object') {
    const before = parts.length;
    if (typeof value.data.details === 'string') parts.push(value.data.details);
    if (typeof value.data.message === 'string') parts.push(value.data.message);
    if (parts.length === before) {
      try {
        const serialized = JSON.stringify(value.data);
        if (serialized && serialized !== '{}') parts.push(serialized);
      } catch { /* ignore */ }
    }
  }
  return parts;
}

function sanitizeErrorText(text) {
  return diagnosticText(text)
    .replace(/\bya29\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')
    .replace(/(\bkey["']?\s*=\s*)(?:\[redacted\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&})\]]+)/gi, '$1[redacted]');
}

export function formatErrorDetail(...sources) {
  const parts = [];
  for (const source of sources) {
    for (const raw of rawErrorParts(source)) {
      const text = sanitizeErrorText(raw);
      if (!text) continue;
      const lower = text.toLowerCase();
      if (parts.some(existing => existing.toLowerCase().includes(lower))) continue;
      for (let i = parts.length - 1; i >= 0; i--) {
        const existingLower = parts[i].toLowerCase();
        if (lower.startsWith(`${existingLower}:`) || lower.startsWith(`${existingLower} `)) parts.splice(i, 1);
      }
      parts.push(text);
    }
  }
  const joined = parts.join(': ');
  return joined.length > MAX_ERROR_DETAIL ? `${joined.slice(0, MAX_ERROR_DETAIL - 1)}…` : joined;
}

export function isModelNotFoundError(error, result = undefined, promptWarning = undefined) {
  const text = [...rawErrorParts(error), ...rawErrorParts(result?.error), ...rawErrorParts(promptWarning)].join('\n');
  return modelNotFoundPattern.test(text);
}

function asPromptError(value) {
  if (value instanceof Error) return value;
  if (typeof value === 'string') return new Error(value.trim() || 'AGY returned a prompt error');
  if (value && typeof value === 'object') {
    const message = typeof value.message === 'string' && value.message.trim()
      ? value.message.trim()
      : typeof value.details === 'string' && value.details.trim()
        ? value.details.trim()
        : 'AGY returned a prompt error';
    return Object.assign(new Error(message), {
      ...(value.code !== undefined ? { code: value.code } : {}),
      ...(value.status !== undefined ? { status: value.status } : {}),
      ...(value.data !== undefined ? { data: value.data } : {}),
      ...(value.details !== undefined ? { details: value.details } : {}),
    });
  }
  return new Error('AGY returned a prompt error');
}

const bareOAuthExpiry = /^\s*oauth2:\s*token expired and refresh token is not set\b/i;
const warningPriority = value => !value ? 0 : authErrorCode(value) ? 3 : isModelNotFoundError(value) ? 2 : 1;
function stripExecutorWarning(update, authOnly = false) {
  const text = update?.content?.text;
  if (update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' || typeof text !== 'string') return {};
  if (!authOnly && !text.includes('⚠')) return {};
  let warning;
  const remaining = text.replace(/[^\r\n\u2028\u2029]+(?:\r\n|[\r\n\u2028\u2029])?/g, line => {
    if (!executorWarningLine.test(line) && !(authOnly && bareOAuthExpiry.test(line))) return line;
    const code = authErrorCode(line);
    if (authOnly && !code) return line;
    const candidate = new Error(line.trim());
    if (!warning || warningPriority(candidate) > warningPriority(warning)) warning = candidate;
    return '';
  });
  return { warning, remaining };
}

function terminateChild(child, signal = 'SIGTERM') {
  if (!child) return;
  if (child.pid) { try { process.kill(-child.pid, signal); return; } catch { /* Already stopped or no process group. */ } }
  child.kill(signal);
}

const HOSTED_AGY_MODEL_PREFIXES = [
  ['gemini-4-hydrogen', 'agy-sandbox/gemini-4-hydrogen'],
  ['gemini-3.5-flash-lite', 'agy-sandbox/gemini-3.5-flash-lite'],
  ['gemini-4-neon', 'agy-sandbox/gemini-4-neon'],
  ['gemini-4-carbon', 'agy-sandbox/gemini-4-carbon'],
  ['gemini-4-helium', 'agy-sandbox/gemini-helium'],
  ['gemini-helium', 'agy-sandbox/gemini-helium'],
];

export function resolveHostedAgyModelKey(rawModel) {
  if (typeof rawModel !== 'string') return undefined;
  const normalized = rawModel.trim().toLowerCase();
  if (!normalized) return undefined;
  for (const [prefix, modelKey] of HOSTED_AGY_MODEL_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}-`)) return modelKey;
  }
  return undefined;
}

export function createResidentRunner({ sessionId, agyHome, cwd, mcpServer, extraMcpServers = /** @type {Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>} */ ([]), spawnAgy,
  stateDir, uplink, hosted = false, hostedModel = false, approval = /** @type {ReturnType<typeof import('./approval.mjs').createAgyApprovals> | undefined} */ (undefined),
  approvalTimeoutMs = 300_000, dangerouslySkipPermissions = false, scanMs = 1500, heartbeatMs = 12_000,
  sqlite = { readConversationStates, readConversationSummaries, readRootConversation, readTrajectoryMetadata, readUsagePage, readUsageTail }, logger = console }) {
  if (!Number.isInteger(approvalTimeoutMs) || approvalTimeoutMs <= 0 || approvalTimeoutMs > 2_147_483_647) {
    throw new Error('Invalid AGY approval timeout');
  }
  const conversationDir = join(agyHome, 'conversations');
  const summariesDb = join(agyHome, 'conversation_summaries.db');
  const cursor = join(stateDir, 'sessions', sessionId);
  const summaryInactiveState = summary =>
    summary.killed === '1' ? 'cancelled' : (summary.status === 'CASCADE_RUN_STATUS_IDLE' && summary.notFullyIdle === '0');
  let sqliteUnavailable = false;
  async function readChildInactiveState(id) {
    if (sqliteUnavailable) return undefined;
    if (typeof sqlite.readConversationSummaries === 'function') {
      const summaries = await sqlite.readConversationSummaries(summariesDb, [id]);
      const summary = summaries.get(id);
      return summary ? summaryInactiveState(summary) : undefined;
    }
    if (typeof sqlite.readConversationStates === 'function') {
      const states = await sqlite.readConversationStates(summariesDb, [id]);
      return states.get(id);
    }
  }
  const rpcs = new Map(), children = new Map(), settledChildren = new Map(), seen = new Set(), preExisting = new Set(), deliveries = new Set(), recoveredExitTurns = new Set();
  const pendingSendMessageChecks = new Map();
  function rememberSettled(id, entry) {
    preExisting.delete(id);
    settledChildren.delete(id);
    settledChildren.set(id, entry);
    if (settledChildren.size > MAX_SETTLED_CHILDREN) settledChildren.delete(settledChildren.keys().next().value);
  }
  let child, runningToken, mainId, mainTurn, owningTurn, ready, model, watcher, scanTimer, scanWork;
  let discoverAfter = 0, lastStartSeq = 0, lastMainId, rootStream = newStream();
  const invocations = new Map(), permissionTasks = new Map();
  const newDispatchGeneration = () => ({ controller: new AbortController(), queued: 0 });
  let dispatchGeneration = newDispatchGeneration();
  let turnAbort, turnSignal, groupChatId, promptAdmission, stoppingChild, recoveringPrompt;
  let interruptedChildren = false;
  let mainIdx = -1, commands = Promise.resolve(), busy = false, closed = false;
  let mainDisplayWaiting = false, mainDisplayBgCount = 0, mainDisplayEpoch = 0;
  const heartbeat = setInterval(() => {
    if (closed) return;
    if (busy && owningTurn) {
      uplink?.emit('heartbeat', {
        turnId: owningTurn,
        ...(mainDisplayWaiting ? { displayState: 'waiting', backgroundTaskCount: mainDisplayBgCount } : {}),
      });
    }
    for (const sub of children.values()) {
      if (sub.status === 'running' && sub.turnId && sub.link?.toolCallId) {
        uplink?.emit('heartbeat', {
          turnId: sub.turnId,
          subagentToolCallId: sub.link.toolCallId,
        });
      }
    }
  }, heartbeatMs);
  heartbeat.unref();
  function countOpenShellCalls() {
    let count = 0;
    for (const call of rootStream.calls.values()) {
      if (!call.ended && call.name === 'shell') count++;
    }
    return Math.max(1, count);
  }
  function resetMainDisplayWaiting() {
    mainDisplayEpoch++;
    mainDisplayWaiting = false;
    mainDisplayBgCount = 0;
  }
  function exitMainDisplayWaiting(turn = mainTurn) {
    mainDisplayEpoch++;
    if (!mainDisplayWaiting) return;
    mainDisplayWaiting = false;
    mainDisplayBgCount = 0;
    if (turn && mainTurn === turn && !closed && !(turnAbort?.turnId === turn.id && turnAbort.status === 'cancelled')) {
      emit('activity', { turnId: turn.id, displayState: 'executing' });
    }
  }
  const warning = message => logger.warn(message);
  function noteSqliteUnavailable(error) {
    if (!isSqliteUnavailableError(error)) return false;
    if (!sqliteUnavailable) {
      sqliteUnavailable = true;
      warning('AGY SQLite reader unavailable (no node:sqlite and sqlite3 CLI not found on PATH); usage and subagent tracking disabled. Upgrade Node.js to 22.13+ or install sqlite3.');
    }
    return true;
  }
  const db = id => join(conversationDir, `${id}.db`);
  const emit = (type, data) => uplink?.emit(type, data);
  const printable = value => typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
  const terminal = status => ['completed', 'failed', 'cancelled'].includes(status);
  function emitChild(sub, type, data = {}) {
    const event = { timestamp: Date.now(), ...data, turnId: sub.turnId };
    if (sub.link) return emit(type, { ...event, subagentToolCallId: sub.link.toolCallId });
    sub.pending.push([type, event]);
  }
  function linkChild(sub, link) {
    sub.link = link;
    const rootReceipt = link.synthetic && busy && sub.turnId === owningTurn;
    if (rootReceipt) emit('tool_call_start', { turnId: sub.turnId, toolCallId: link.toolCallId,
      name: 'subagent', input: { task: link.task ?? 'Subtask' } });
    sub.startSeq = emitChild(sub, 'turn_start', { deliveryIds: [], model, meta: { task: link.task, title: link.title, mode: link.mode } });
    for (const [type, data] of sub.pending.splice(0)) emitChild(sub, type, data);
    // Like a real invoke_subagent receipt, this describes the dispatch, not completion.
    if (rootReceipt) emit('tool_call_end', { turnId: sub.turnId, toolCallId: link.toolCallId });
  }
  function ensureChildLink(sub) {
    if (!sub.link) linkChild(sub, { toolCallId: sub.syntheticToolCallId, synthetic: true,
      task: clean(sub.prompt, 32_000), title: clean(sub.role, 200) });
  }
  function endThinking(state, publish) {
    if (!state.thinking) return;
    state.thinking = false;
    publish('thinking_end');
  }
  function childLink(sub, toolCallId, info) {
    const entry = info.entries?.find(item => cascadeRefs(item).includes(sub.id)) ??
      (info.entries?.length === 1 ? info.entries[0] : info.input);
    return { toolCallId, task: invocationPrompt(entry) ?? invocationPrompt(info.input) ?? clean(sub.prompt, 32_000),
      title: invocationTitle(entry) ?? invocationTitle(info.input) ?? clean(sub.role, 200),
      mode: firstText(64, entry?.mode, entry?.Mode, info.input?.mode, info.input?.Mode,
        info.input?.taskMode, info.input?.TaskMode, info.input?.task_mode) };
  }
  function attachChildren() {
    const pending = [...children.values()].filter(sub => !sub.link && sub.turnId === owningTurn);
    const attach = (sub, toolCallId, info) => {
      sub.invocation = info;
      const link = childLink(sub, toolCallId, info);
      link.synthetic = info.childId !== sub.id;
      linkChild(sub, link);
    };
    const invocationEntry = info => info.entries?.[0] ?? info.input;
    const invocationTask = info => invocationPrompt(invocationEntry(info)) ?? invocationPrompt(info.input);
    const invocationRole = info => {
      const entry = invocationEntry(info);
      return firstText(200, entry?.role, entry?.Role, info.input?.role, info.input?.Role)
        ?? firstText(200, entry?.subagentName, entry?.SubagentName, entry?.subagent_name,
          entry?.agentName, entry?.AgentName, entry?.agent_name, entry?.name, entry?.Name,
          info.input?.subagentName, info.input?.SubagentName, info.input?.subagent_name,
          info.input?.agentName, info.input?.AgentName, info.input?.agent_name, info.input?.name, info.input?.Name);
    };
    const invocationType = info => {
      const entry = invocationEntry(info);
      return firstText(200, entry?.typeName, entry?.TypeName, entry?.type_name, info.input?.typeName, info.input?.TypeName, info.input?.type_name);
    };
    const compatible = (sub, info) => {
      const prompt = clean(sub.prompt, 32_000), task = invocationTask(info);
      if (prompt && task && prompt !== task) return false;
      const role = clean(sub.role, 200), candRole = invocationRole(info);
      if (role && candRole && role !== candRole) return false;
      const typeName = clean(sub.typeName, 200), candType = invocationType(info);
      if (typeName && candType && typeName !== candType) return false;
      return true;
    };
    // AGY invocation results can return one or more conversation IDs. Prefer
    // explicit identifiers; use the real ACP call ID for a one-to-one link.
    for (const sub of pending) {
      if (sub.parentToolCallId && invocations.has(sub.parentToolCallId)) {
        const info = invocations.get(sub.parentToolCallId);
        if (info.childId === undefined) info.childId = sub.id;
        attach(sub, info.childId === sub.id ? sub.parentToolCallId : sub.syntheticToolCallId, info);
        continue;
      }
      const explicit = [...invocations].filter(([id, info]) => sub.parentToolCallId === id || info.refs.has(sub.id));
      if (explicit.length !== 1) continue;
      const [id, info] = explicit[0];
      if (info.childId === undefined) info.childId = sub.id;
      attach(sub, info.childId === sub.id ? id : sub.syntheticToolCallId, info);
    }
    const unmatched = pending.filter(sub => !sub.link);
    const candidates = [...invocations].filter(([, info]) => !info.childId && !info.refs.size && (info.entries?.length ?? 0) <= 1);
    const specificity = sub => (clean(sub.role, 200) ? 2 : 0) + (clean(sub.typeName, 200) ? 1 : 0);
    const prioritized = unmatched.toSorted((a, b) => specificity(b) - specificity(a));
    for (const sub of prioritized) {
      if (sub.parentToolCallId || sub.resumed) continue;
      const prompt = clean(sub.prompt, 32_000);
      if (!prompt) continue;
      const role = clean(sub.role, 200);
      const typeName = clean(sub.typeName, 200);
      let matches = candidates.filter(([, info]) => !info.childId && invocationTask(info) === prompt && compatible(sub, info));
      const live = matches.filter(([, info]) => info.status !== 'failed' && info.status !== 'cancelled');
      if (live.length) matches = live;
      if (matches.length > 1 && role) {
        const byRole = matches.filter(([, info]) => invocationRole(info) === role);
        if (byRole.length) matches = byRole;
      }
      if (matches.length > 1 && typeName) {
        const byType = matches.filter(([, info]) => invocationType(info) === typeName);
        if (byType.length) matches = byType;
      }
      if (matches.length > 1) {
        const refRole = invocationRole(matches[0][1]), refType = invocationType(matches[0][1]);
        const indistinguishable = matches.every(([, info]) => invocationRole(info) === refRole && invocationType(info) === refType);
        const exact = refRole === role && refType === typeName;
        const samePeers = prioritized.filter(other => !other.link && !other.parentToolCallId
          && clean(other.prompt, 32_000) === prompt
          && clean(other.role, 200) === role
          && clean(other.typeName, 200) === typeName);
        if (!indistinguishable || (!exact && samePeers.length !== matches.length)) continue;
      }
      if (!matches.length) continue;
      const [id, info] = matches[0];
      info.childId = sub.id;
      attach(sub, id, info);
    }
    const [only, ...other] = unmatched.filter(sub => !sub.link);
    const remaining = candidates.filter(([, info]) => !info.childId);
    if (only && other.length === 0 && remaining.length === 1 && !only.parentToolCallId && !only.resumed && compatible(only, remaining[0][1])) {
      const [id, info] = remaining[0];
      info.childId = only.id;
      attach(only, id, info);
    }
  }
  function cascadeRefs(value) {
    if (typeof value === 'string') {
      try { return cascadeRefs(JSON.parse(value)); } catch {
        if (isCascadeId(value)) return [value];
        return [...value.matchAll(/\b(?:conversation|cascade)[\s_]*id["'`]?\s*:\s*["'`]?([0-9a-f-]{36})\b/gi)]
          .map(match => match[1]).filter(isCascadeId);
      }
    }
    if (Array.isArray(value)) return value.flatMap(cascadeRefs);
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, id]) => {
      if (/^(?:cascade|conversation|interaction|session)_?id$/i.test(key)) return isCascadeId(id) ? [id] : [];
      return ['subagents', 'arguments', 'results', 'result', 'content', 'text'].includes(key.toLowerCase()) ? cascadeRefs(id) : [];
    });
  }
  function applyUpdate(state, sid, turnId, update, sub, checkedRecipient) {
    // Keep huge binary ACP blocks out of HTTP and Mongo.
    if (Buffer.byteLength(JSON.stringify(update)) > 256 * 1024) {
      const { sessionUpdate, toolCallId, name, title, kind, status, content, rawOutput } = update;
      const { serverName, toolName } = extractMcpHints(update, parseToolInput(update.rawInput), parseToolInput(update.args));
      update = { sessionUpdate, toolCallId, name, title, kind, status,
        ...(serverName ? { serverName } : {}),
        ...(toolName ? { toolName } : {}),
        ...((content || rawOutput !== undefined) ? { rawOutput: '[AGY content exceeds recording limit]' } : {}),
      };
    }
    if (sub && update.sessionUpdate === 'user_message_chunk') {
      if (update.content?.type === 'text' && typeof update.content.text === 'string' && !sub.promptFromMeta) {
        sub.prompt = ((sub.prompt ?? '') + update.content.text).slice(0, 32_000);
        if (!sub.link) attachChildren();
      }
      return;
    }
    const { sessionUpdate, toolCallId, rawInput, rawOutput, status, content, title } = update;
    const publish = (type, data) => sub ? emitChild(sub, type, data) : emit(type, { ...data, turnId });
    if (sessionUpdate === 'agent_message_chunk' || sessionUpdate === 'agent_thought_chunk') {
      if (content?.type !== 'text' || typeof content.text !== 'string' || !content.text) return;
      if (!sub && mainTurn?.id === turnId) exitMainDisplayWaiting(mainTurn);
      if (sessionUpdate === 'agent_thought_chunk') {
        if (!state.thinking) { state.thinking = true; publish('thinking_start'); }
        publish('thinking_delta', { delta: content.text });
      } else {
        endThinking(state, publish);
        publish('text_delta', { delta: content.text });
      }
      return;
    }
    if (typeof toolCallId !== 'string' || !toolCallId) return;
    if (!sub) {
      const pendingCheck = pendingSendMessageChecks.get(toolCallId);
      if (pendingCheck) {
        pendingCheck.updates.push(update);
        return;
      }
    }
    const prior = state.calls.get(toolCallId);
    const parsedRawInput = parseToolInput(rawInput);
    const unwrappedRawInput = parsedRawInput ? parseToolInput(parsedRawInput.Arguments ?? parsedRawInput.arguments ?? parsedRawInput) : undefined;
    const explicitMcp = !sub && isExplicitMcpUpdate(update);
    const isSendMessage = !sub && !invocations.has(toolCallId)
      && !invoke.test(title ?? '') && !invoke.test(update.name ?? '')
      && !explicitMcp && !prior?.mcpName && !isMcpWrapperName(prior?.name)
      && (isNativeSendMessageUpdate(update) || Boolean(prior?.nativeSendMessage));
    let sendMessageInput, observedRecipient = checkedRecipient;
    if (isSendMessage) {
      sendMessageInput = mergeToolInput(prior?.sendMessageInput, unwrappedRawInput);
      const recipient = sendMessageRecipient(sendMessageInput);
      const deferSendMessageCheck = check => {
        const checkChild = child;
        const entry = { updates: [update], promise: undefined };
        entry.promise = check(checkChild).finally(() => {
          if (pendingSendMessageChecks.get(toolCallId) !== entry) return;
          pendingSendMessageChecks.delete(toolCallId);
          if (closed || !busy || state !== rootStream || child !== checkChild || sid !== mainId || turnId !== owningTurn) return;
          for (const queued of entry.updates) applyUpdate(state, sid, turnId, queued, sub, recipient);
        });
        pendingSendMessageChecks.set(toolCallId, entry);
      };
      const activeChild = recipient ? children.get(recipient) : undefined;
      if (activeChild) {
        if (prior?.checkedRecipient === recipient || checkedRecipient === recipient || activeChild.awaitingActivation) {
          observedRecipient = recipient;
        } else {
          deferSendMessageCheck(async checkChild => {
            let childState;
            try {
              childState = await readChildInactiveState(recipient);
            } catch (err) { noteSqliteUnavailable(err); }
            if ((childState === true || childState === 'cancelled') && !closed && child === checkChild && children.get(recipient) === activeChild) {
              try { await scanUsage(recipient, activeChild, activeChild.turnId); }
              catch (err) { if (!noteSqliteUnavailable(err)) warning('AGY child gen_metadata read/schema error'); }
              if (!closed && child === checkChild) retireChild(recipient, activeChild, childState);
            }
          });
          return;
        }
      } else if (recipient && recipient !== sid && prior?.checkedRecipient !== recipient && !seen.has(recipient)) {
        const settled = settledChildren.get(recipient);
        if (settled) {
          const info = {
            refs: new Set([recipient]),
            input: mergeToolInput(settled.role ? { role: settled.role } : undefined, sendMessageInput),
          };
          if (terminal(status)) info.status = status;
          invocations.set(toolCallId, info);
          resumeSettledChild(recipient, settled, { parentToolCallId: toolCallId, awaitingActivation: true });
        } else if (checkedRecipient !== recipient) {
          deferSendMessageCheck(async checkChild => {
            let meta;
            if (!sqliteUnavailable) {
              try {
                meta = sqlite.readTrajectoryMetadata
                  ? await sqlite.readTrajectoryMetadata(db(recipient))
                  : { rootId: await sqlite.readRootConversation(db(recipient)) };
              } catch (err) { noteSqliteUnavailable(err); }
            }
            if (closed || !isActiveChild(checkChild) || sid !== mainId) return;
            if (meta?.rootId === sid) {
              let tailIdx = -1;
              if (!sqliteUnavailable) {
                try {
                  if (typeof sqlite.readUsageTail === 'function') tailIdx = await sqlite.readUsageTail(db(recipient));
                } catch (err) { noteSqliteUnavailable(err); }
              }
              if (closed || !isActiveChild(checkChild) || sid !== mainId) return;
              if (!settledChildren.has(recipient) && !children.has(recipient)) {
                rememberSettled(recipient, {
                  idx: Number.isSafeInteger(tailIdx) && tailIdx >= -1 ? tailIdx : -1,
                  role: clean(meta.role, 200),
                  typeName: clean(meta.typeName, 200),
                  prompt: clean(meta.prompt, 32_000),
                });
              }
            } else if (meta?.rootId && meta.rootId !== sid) {
              remember(seen, recipient);
              preExisting.delete(recipient);
            }
          });
          return;
        }
      }
    }
    if (!sub && (invoke.test(title ?? '') || invoke.test(update.name ?? '') || invocations.has(toolCallId))) {
      const info = invocations.get(toolCallId) ?? { refs: new Set() };
      if (parsedRawInput) {
        info.input = mergeToolInput(info.input, unwrappedRawInput);
        const entries = info.input.subagents ?? info.input.Subagents ?? info.input.SubAgents;
        info.entries = Array.isArray(entries) ? entries : undefined;
      }
      for (const id of [...cascadeRefs(parsedRawInput), ...cascadeRefs(rawOutput), ...cascadeRefs(content)]) if (id !== sid) info.refs.add(id);
      if (terminal(status)) info.status = status;
      invocations.set(toolCallId, info);
    }
    if (!sub && mainTurn?.id === turnId && (sessionUpdate === 'tool_call' || (sessionUpdate === 'tool_call_update' && !terminal(status) && !prior?.ended))) {
      exitMainDisplayWaiting(mainTurn);
    }
    const info = !sub && invocations.get(toolCallId);
    const entry = info?.entries?.[0] ?? info?.input;
    const { name, input, label, mcpName, nativeName } = info
      ? { name: 'subagent', input: entry && { task: invocationPrompt(entry), title: invocationTitle(entry) } }
      : normalizeToolCall(update, parsedRawInput, prior);
    const output = name === 'subagent' ? '' : rawOutput !== undefined ? printable(rawOutput) : Array.isArray(content)
      ? content.map(item => item?.content?.text ?? item?.text ?? printable(item)).filter(Boolean).join('\n') : printable(content);
    if (!prior) {
      endThinking(state, publish);
      state.activityToolCallId = toolCallId;
    }
    if (!prior || (!prior.ended && (prior.name !== name || (input !== undefined && JSON.stringify(prior.input) !== JSON.stringify(input))))) {
      publish('tool_call_start', { toolCallId, name, input: input ?? prior?.input ?? {} });
      if (!prior || (!terminal(status) && state.activityToolCallId === toolCallId)) {
        publish('activity', { toolName: name, ...(input && { arguments: input }), ...(label && { label }) });
      }
    }
    const call = prior ?? { output: '' };
    Object.assign(call, { name, mcpName, nativeName });
    if (explicitMcp) call.nativeSendMessage = false;
    if (isSendMessage) {
      call.nativeSendMessage = true;
      if (sendMessageInput !== undefined) call.sendMessageInput = sendMessageInput;
      if (observedRecipient) call.checkedRecipient = observedRecipient;
    }
    if (input !== undefined) call.input = input;
    if (output) call.output = output;
    if (terminal(status) && !call.ended) {
      call.ended = true;
      publish('tool_call_end', { toolCallId, output: call.output, ...(status !== 'completed' ? { error: status } : {}) });
    }
    state.calls.set(toolCallId, call);
    if (!sub && invocations.has(toolCallId)) attachChildren();
  }

  const isActiveChild = running => !closed && running && child === running && !running.retiring;
  function write(frame) { child?.process.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'); }
  function abortPermissions(running = child, sid) {
    for (const item of running?.permissions.values() ?? []) if (sid === undefined || sid === item.sid) item.controller.abort();
  }
  function permission(running, { id, params }) {
    if (running.permissions.has(id)) return;
    const sid = params?.sessionId, call = params?.toolCall;
    const sub = children.get(sid);
    const root = sid === mainId ? mainTurn : undefined;
    const ownsTurn = () => isActiveChild(running) && typeof sid === 'string' && (sid === mainId
      ? busy && !!owningTurn && !turnSignal?.aborted && turnAbort?.turnId !== owningTurn && !!mainTurn?.prompts.size
      : sub?.status === 'running' && turnAbort?.turnId !== sub.turnId);
    const allow = permissionOption(params?.options, 'allow_once'), deny = permissionOption(params?.options, 'reject_once');
    let replied = false;
    const respond = accepted => {
      if (replied) return;
      replied = true;
      if (child !== running || running.retiring) return;
      const optionId = accepted && ownsTurn() ? allow : deny;
      write({ id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
    };
    if (!ownsTurn() || !allow || !isInputRecord(call) || !clean(call.toolCallId, 256) || call.toolCallId.length > 256) return respond(false);
    if (sid === mainId && promptAdmission && !promptAdmission.steer) {
      mainTurn.progressed = true;
      promptAdmission.confirm();
    }
    if (dangerouslySkipPermissions || approval?.isNiaTool(call)) return respond(true);
    if (!approval) return respond(false);
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(approvalTimeoutMs);
    const signal = AbortSignal.any([controller.signal, deadline, ...(!sub && turnSignal ? [turnSignal] : [])]);
    const settle = accepted => {
      // A rejection can end the root prompt asynchronously. Don't interleave
      // into that transition; wait for the root result before using its lease.
      if (!replied && !accepted && root && mainTurn === root && !controller.signal.aborted && ownsTurn()) root.approvalDenied = true;
      respond(accepted);
    };
    const onAbort = () => settle(false);
    signal.addEventListener('abort', onAbort, { once: true });
    running.permissions.set(id, { sid, controller });
    const task = approval.request(params, sub?.turnId ?? owningTurn, sub?.groupChatId ?? groupChatId, signal, settle).catch(() => {
      settle(false);
      warning('AGY approval handling failed');
    }).finally(() => {
      signal.removeEventListener('abort', onAbort);
      running.permissions.delete(id);
      permissionTasks.delete(task);
    });
    permissionTasks.set(task, { running, root });
  }
  function request(method, params, id = randomUUID()) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { rpcs.delete(id); reject(new Error(`AGY ACP ${method} timed out`)); }, 15_000);
      if (method === 'session/prompt') clearTimeout(timer);
      else timer.unref();
      rpcs.set(id, { resolve, reject, timer });
      write({ id, method, params });
    });
  }
  const baseParams = systemPrompt => ({ cwd, mcpServers: [mcpServer, ...extraMcpServers],
    ...(systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
  });
  function startChild(token = readLocalAgyToken(agyHome)) {
    runningToken = token;
    const acp = spawnAgy(['acp', ...(dangerouslySkipPermissions ? ['--dangerously-skip-permissions'] : [])]);
    const running = child = { process: acp, retiring: false, permissions: new Map(), subscribedChildren: new Set() };
    function fail() {
      if (child !== running) return;
      child = ready = model = runningToken = undefined;
      resetMainDisplayWaiting();
      pendingSendMessageChecks.clear();
      abortPermissions(running);
      lastMainId = mainId ?? lastMainId;
      mainId = undefined;
      if (!closed) {
        attachChildren();
        for (const sub of children.values()) {
          sub.detached = true;
          settleChild(sub, childStatus(sub, running.retiring ? 'cancelled' : undefined));
        }
        for (const id of settledChildren.keys()) remember(preExisting, id);
        settledChildren.clear();
        wakeScan();
      }
      const error = new Error('AGY ACP process exited', { cause: acpExited });
      for (const rpc of rpcs.values()) { clearTimeout(rpc.timer); rpc.reject(error); }
      rpcs.clear();
    }
    acp.on('error', fail); acp.on('exit', fail);
    acp.stdin.on('error', () => { if (child === running) { fail(); terminateChild(acp); } });
    createInterface({ input: acp.stdout }).on('line', line => {
      if (!isActiveChild(running)) return;
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      if (frame.method === 'session/update' && frame.id === undefined) {
        const sid = frame.params?.sessionId;
        let update = frame.params?.update;
        const childTurn = children.get(sid);
        const lateRootReceipt = busy && toolUpdates.has(update?.sessionUpdate) && rootStream.calls.has(update.toolCallId);
        // AGY can include diagnostics in a text update and then return end_turn.
        // Strip only diagnostic lines; surrounding model text counts as progress.
        if (sid === mainId && mainTurn?.prompts.size) {
          const { warning, remaining } = stripExecutorWarning(update);
          if (warning) {
            if (warningPriority(warning) >= warningPriority(mainTurn.promptWarning)) mainTurn.promptWarning = warning;
            if (!remaining.trim()) return;
            update = { ...update, content: { ...update.content, text: remaining } };
          }
        }
        if (sid === mainId && mainTurn?.prompts.size && !lateRootReceipt && updates.has(update?.sessionUpdate)) {
          const progress = toolUpdates.has(update.sessionUpdate) ? clean(update.toolCallId, 256)
            : update.content?.type === 'text' && typeof update.content.text === 'string' && update.content.text.length;
          if (progress) {
            mainTurn.progressed = true;
            promptAdmission?.confirm();
          }
        }
        const turnId = sid === mainId ? mainTurn?.id ?? (lateRootReceipt ? owningTurn : undefined) : childTurn?.turnId;
        if (!turnId || (!updates.has(update?.sessionUpdate) && !(childTurn && update?.sessionUpdate === 'user_message_chunk'))) return;
        if (childTurn && childTurn.status === 'running') {
          if (updates.has(update.sessionUpdate)) childTurn.awaitingActivation = false;
          childTurn.parentToolCallId ??= clean(update._meta?.parentToolCallId ?? frame.params?._meta?.parentToolCallId, 256);
          if (childTurn.parentToolCallId && !childTurn.link) attachChildren();
          if (!mainTurn) {
            const { warning, remaining } = stripExecutorWarning(update, true);
            if (warning && remaining.trim()) applyUpdate(childTurn.stream, sid, turnId,
              { ...update, content: { ...update.content, text: remaining } }, childTurn);
            if (failChildAuth(childTurn, warning)) return;
          }
          applyUpdate(childTurn.stream, sid, turnId, update, childTurn);
        } else if (sid === mainId && turnId === owningTurn) applyUpdate(rootStream, sid, turnId, update);
      } else if (frame.method && frame.id !== undefined) {
        if (frame.method === 'session/request_permission') permission(running, frame);
        else write({ id: frame.id, error: { code: -32601, message: 'Unsupported ACP client request' } });
      } else if (rpcs.has(frame.id)) {
        const rpc = rpcs.get(frame.id);
        rpcs.delete(frame.id); clearTimeout(rpc.timer);
        if (frame.error) rpc.reject(Object.assign(new Error(String(frame.error.message)), { code: frame.error.code, data: frame.error.data }));
        else rpc.resolve(frame.result ?? {});
      }
    });
    ready = request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'nia-agy', version: '0.4.0-next.0' } });
  }
  function scanUsage(sid, run, turnId) {
    if (sqliteUnavailable) return Promise.resolve();
    if (run.usageScan) return run.usageScan;
    const work = (async () => {
      for (;;) {
        const page = await sqlite.readUsagePage(db(sid), run.idx);
        for (const { idx, data } of page) {
          if (idx <= run.idx) continue;
          const record = parseGenMetadata(data, idx);
          if (record) {
            if (record.cascadeId !== sid || record.rootCascadeId !== (run.rootId ?? sid)) throw new Error('AGY usage cascade mismatch');
            const { requestId, model, uncachedInput, cachedRead, output, thought, durationMs } = record;
            const opaqueId = requestId.startsWith(`${sid}:`) ? createHash('sha256').update(requestId).digest('hex') : requestId;
            const usage = { requestId: opaqueId, model, uncachedInput, cachedRead, output, thought, durationMs };
            if (run.stream) {
              const modelKey = hostedModel ? resolveHostedAgyModelKey(model) : undefined;
              run.modelKey = modelKey;
              emitChild(run, 'usage', modelKey ? { ...usage, modelKey } : usage);
            } else {
              emit('usage', { ...usage, turnId });
              run.inputTokens = uncachedInput + cachedRead;
              if (output > 0 || thought > 0) run.progressed = true;
            }
            if (run.usage) for (const key of Object.keys(run.usage)) run.usage[key] += record[key];
          }
          run.idx = idx;
        }
        if (page.length < 8) return;
      }
    })();
    const tracked = work.finally(() => { if (run.usageScan === tracked) run.usageScan = undefined; });
    run.usageScan = tracked;
    return tracked;
  }
  function subscribeChild(sub) {
    const running = child;
    if (!isActiveChild(running)) return;
    if (running.subscribedChildren.has(sub.id)) {
      sub.loaded = true;
      return;
    }
    const method = sub.resumed ? 'session/resume' : 'session/load';
    sub.loading = true;
    void request(method, { sessionId: sub.id, ...baseParams() }).then(() => {
      if (child === running) running.subscribedChildren.add(sub.id);
      sub.loaded = true;
    }, error => {
      if (isActiveChild(running) && sub.status === 'running' && !failChildAuth(sub, error)) {
        warning(`AGY ${method} failed; will retry child subscription`);
      }
    }).finally(() => { sub.loading = false; });
  }
  function resumeSettledChild(sid, settled, { parentToolCallId, awaitingActivation = false } = {}) {
    if (children.has(sid)) return children.get(sid);
    settledChildren.delete(sid);
    const rootId = mainId || lastMainId;
    const idx = Number.isSafeInteger(settled?.idx) && settled.idx >= -1 ? settled.idx : -1;
    const prompt = clean(settled?.prompt, 32_000);
    const role = clean(settled?.role, 200);
    const typeName = clean(settled?.typeName, 200);
    const sub = {
      id: sid, rootId, turnId: owningTurn, groupChatId, idx, resumeBaseIdx: idx,
      status: 'running', resumed: true, awaitingActivation,
      stream: newStream(), pending: [], syntheticToolCallId: `agy-child-${randomUUID()}`,
      ...(parentToolCallId && { parentToolCallId }),
      ...(prompt && { prompt, promptFromMeta: true }),
      ...(role && { role }),
      ...(typeName && { typeName }),
    };
    children.set(sid, sub);
    if (mainTurn && mainTurn.id === owningTurn) mainTurn.progressed = true;
    if (!mainId || !isActiveChild(child)) sub.detached = true;
    else subscribeChild(sub);
    wakeScan();
    return sub;
  }
  const hasWork = () => busy || children.size > 0;
  function scan() {
    if (!hasWork() || !(mainId || lastMainId) || closed) return Promise.resolve();
    return scanWork ??= (async () => {
      const current = mainTurn;
      const rootId = mainId || lastMainId;
      const scanningChild = child;
      // Drain the old conversation even if its replacement is still initializing.
      // Never subscribe old children on ACP until there is a bound root session.
      // Creation discovery is independent of ACP output: idle/no-output children
      // and children created during a parent tool are both observed.
      let names = [];
      try { names = readdirSync(conversationDir); }
      catch { warning('AGY conversation discovery failed; retrying'); }
      for (const name of names) {
        if (!name.endsWith('.db')) continue;
        const sid = name.slice(0, -3);
        if (!isCascadeId(sid) || sid === rootId || seen.has(sid) || children.has(sid) || settledChildren.has(sid) || preExisting.has(sid)) continue;
        if (sqliteUnavailable) continue;
        let meta;
        try {
          // A previous turn's children remain on disk after they age out of seen.
          // Do not assign their historical usage to the new turn. Children still
          // being tracked retain their original owner and are scanned below.
          const { birthtimeMs } = statSync(db(sid));
          if (birthtimeMs > 0 && birthtimeMs < discoverAfter) continue;
          meta = sqlite.readTrajectoryMetadata
            ? await sqlite.readTrajectoryMetadata(db(sid))
            : { rootId: await sqlite.readRootConversation(db(sid)) };
        } catch (err) { noteSqliteUnavailable(err); continue; }
        if (child !== scanningChild) return;
        const parent = meta?.rootId;
        if (!parent) continue;
        if (parent !== rootId) { remember(seen, sid); continue; }
        const prompt = clean(meta?.prompt, 32_000);
        const role = clean(meta?.role, 200);
        const typeName = clean(meta?.typeName, 200);
        const sub = { id: sid, rootId, turnId: owningTurn, groupChatId, idx: -1, status: 'running',
          stream: newStream(), pending: [], syntheticToolCallId: `agy-child-${randomUUID()}`,
          ...(prompt && { prompt, promptFromMeta: true }),
          ...(role && { role }),
          ...(typeName && { typeName }) };
        children.set(sid, sub);
        if (current && mainTurn === current) current.progressed = true;
        if (!mainId || !isActiveChild(child)) { sub.detached = true; continue; }
        subscribeChild(sub);
      }
      attachChildren();
      for (const sub of children.values()) {
        reconcileAbortedChild(sub);
        if (!busy || sub.turnId !== owningTurn) ensureChildLink(sub);
      }
      if (current && mainTurn === current && !sqliteUnavailable) {
        try { await scanUsage(rootId, current, current.id); }
        catch (err) {
          if (!noteSqliteUnavailable(err)) {
            current.schemaError = true;
            warning('AGY main gen_metadata read/schema error; retrying');
          }
        }
        mainIdx = current.idx;
      }
      const canReactivate = () => Boolean(mainId && isActiveChild(child) && child === scanningChild);
      const settledIds = canReactivate() ? [...settledChildren.keys()] : [];
      const queryIds = [...children.keys(), ...settledIds];
      const canQueryMain = Boolean(current && mainTurn === current && mainId);
      if (canQueryMain && !queryIds.includes(mainId)) queryIds.push(mainId);
      const displayEpoch = mainDisplayEpoch;
      let inactive, mainSummary;
      const reactivated = [];
      if (sqliteUnavailable) {
        inactive = new Map();
      } else if (typeof sqlite.readConversationSummaries === 'function') {
        const skipMissingDb = children.size === 0 && sqlite.readConversationSummaries === readConversationSummaries && !existsSync(summariesDb);
        const summaries = skipMissingDb
          ? new Map()
          : await sqlite.readConversationSummaries(summariesDb, queryIds)
              .catch(err => {
                if (!noteSqliteUnavailable(err) && children.size > 0) warning('AGY conversation states unreadable; retrying');
                return new Map();
              });
        inactive = new Map();
        const allowReactivate = canReactivate();
        for (const [id, summary] of summaries) {
          if (children.has(id)) {
            inactive.set(id, summaryInactiveState(summary));
          } else if (allowReactivate && settledChildren.has(id) && summary.killed !== '1' && (summary.status !== 'CASCADE_RUN_STATUS_IDLE' || summary.notFullyIdle === '1')) {
            reactivated.push(id);
          }
        }
        mainSummary = canQueryMain ? summaries.get(mainId) : undefined;
      } else {
        const states = await sqlite.readConversationStates(summariesDb, [...children.keys(), ...settledIds])
          .catch(err => {
            if (!noteSqliteUnavailable(err)) warning('AGY conversation states unreadable; retrying');
            return new Map();
          });
        inactive = new Map();
        const allowReactivate = canReactivate();
        for (const [id, state] of states) {
          if (children.has(id)) inactive.set(id, state);
          else if (allowReactivate && settledChildren.has(id) && state === false) reactivated.push(id);
        }
      }
      if (reactivated.length && canReactivate()) {
        for (const id of reactivated) {
          const settled = settledChildren.get(id);
          if (settled && !children.has(id)) resumeSettledChild(id, settled, { awaitingActivation: false });
        }
        attachChildren();
        for (const id of reactivated) {
          const sub = children.get(id);
          if (!sub) continue;
          reconcileAbortedChild(sub);
          if (!busy || sub.turnId !== owningTurn) ensureChildLink(sub);
        }
      }
      if (mainSummary && child === scanningChild && current && mainTurn === current && !closed) {
        const turnCancelled = turnAbort?.turnId === current.id && turnAbort.status === 'cancelled';
        const canReportWaiting = displayEpoch === mainDisplayEpoch && !recoveringPrompt && !promptAdmission && !turnCancelled && current.prompts.size > 0;
        const isWaiting = mainSummary.status === 'CASCADE_RUN_STATUS_IDLE' && mainSummary.notFullyIdle === '1' && mainSummary.killed !== '1';
        if (canReportWaiting && isWaiting) {
          const backgroundTaskCount = countOpenShellCalls();
          if (!mainDisplayWaiting || mainDisplayBgCount !== backgroundTaskCount) {
            mainDisplayWaiting = true;
            mainDisplayBgCount = backgroundTaskCount;
            emit('activity', { turnId: current.id, displayState: 'waiting', backgroundTaskCount });
          }
        } else if (mainSummary.status === 'CASCADE_RUN_STATUS_RUNNING' || mainSummary.notFullyIdle === '0') {
          exitMainDisplayWaiting(current);
        }
      }
      for (const [id, sub] of children) {
        try { await scanUsage(id, sub, sub.turnId); }
        catch (err) { if (!noteSqliteUnavailable(err)) warning('AGY child gen_metadata read/schema error'); }
        if (children.get(id) !== sub) continue;
        if (sub.awaitingActivation && sub.resumeBaseIdx !== undefined && sub.idx > sub.resumeBaseIdx) {
          sub.awaitingActivation = false;
        }
        const state = inactive.get(id);
        if (sub.awaitingActivation && state === false) {
          sub.awaitingActivation = false;
        }
        const invocation = sub.invocation?.status;
        // A completed invoke_subagent / send_message only dispatched the child; SQLite tracks its lifecycle.
        const dispatchFailed = invocation === 'failed' || invocation === 'cancelled';
        if (sub.awaitingActivation && (!sub.invocation || invocation === 'completed' || !mainTurn || sub.turnId !== owningTurn)) {
          sub.activationDeadline ??= Date.now() + CHILD_RESUME_ACTIVATION_TIMEOUT_MS;
        }
        const activationTimedOut = sub.awaitingActivation && sub.activationDeadline !== undefined && Date.now() >= sub.activationDeadline;
        const idleState = (state === true || state === 'cancelled') && (!sub.awaitingActivation || activationTimedOut);
        const done = sub.detached || dispatchFailed || idleState;
        if (!done) {
          if (mainId && isActiveChild(child) && sub.status === 'running' && !sub.loaded && !sub.loading) subscribeChild(sub);
          continue;
        }
        retireChild(id, sub, state || (sub.detached && scanningChild?.retiring ? 'cancelled' : state));
      }
    })().catch(() => warning('AGY conversation scan failed; retrying')).finally(() => { scanWork = undefined; });
  }
  function retireChild(id, sub, state) {
    if (children.get(id) !== sub) return;
    settleChild(sub, childStatus(sub, state));
    sub.invocation?.refs.delete(id);
    children.delete(id);
    if (!sub.detached && (state === true || state === 'cancelled')) {
      rememberSettled(id, { idx: sub.idx, role: sub.role, typeName: sub.typeName, prompt: sub.prompt });
    } else {
      remember(preExisting, id);
    }
  }
  function childStatus(sub, state) {
    const invocation = sub.invocation?.status;
    if (invocation === 'cancelled') return 'cancelled';
    if (invocation === 'failed') return 'error';
    if (state === 'cancelled') return 'cancelled';
    return state ? 'complete' : 'error';
  }
  function failChildAuth(sub, error) {
    const errorCode = !mainTurn && authErrorCode(error);
    if (!errorCode) return false;
    settleChild(sub, 'error', errorCode, error);
    wakeScan();
    return true;
  }
  function settleChild(sub, status, errorCode, error) {
    if (sub.status !== 'running') return;
    ensureChildLink(sub);
    sub.status = status;
    abortPermissions(child, sub.id);
    closeOutput(sub.stream, (type, data) => emitChild(sub, type, data));
    if (status === 'error') {
      const detail = formatErrorDetail(error);
      const message = detail ? `AGY subtask failed: ${detail}` : 'AGY subtask failed';
      if (detail) warning(message);
      emitChild(sub, 'error', { message, ...(errorCode && { errorCode }), ...(sub.modelKey && { modelKey: sub.modelKey }) });
    }
    emitChild(sub, 'turn_end', { stopReason: status === 'complete' ? 'end_turn' : status });
  }
  function closeOutput(state, publish) {
    endThinking(state, publish);
    for (const [toolCallId, call] of state.calls) if (!call.ended) {
      call.ended = true;
      publish('tool_call_end', { toolCallId, output: call.output, error: 'Tool stopped before reporting a result' });
    }
  }
  function reconcileAbortedChild(sub) {
    if (turnAbort?.turnId === sub.turnId) cancelChild(sub, turnAbort.status);
  }
  function cancelChild(sub, status) {
    if (sub.status !== 'running') return;
    write({ method: 'session/cancel', params: { sessionId: sub.id } });
    // Settle the UI immediately; keep tracking the SQLite cursor until ACP is
    // idle, so usage committed during cancellation still bills normally.
    settleChild(sub, status);
  }
  function abortTurnChildren(turnId, status) {
    if (!turnId) return;
    turnAbort = { turnId, status: turnAbort?.turnId === turnId && turnAbort.status === 'cancelled' ? 'cancelled' : status };
    attachChildren();
    for (const sub of children.values()) reconcileAbortedChild(sub);
    wakeScan();
  }
  function wakeScan() {
    if (!hasWork() || scanTimer) return;
    scanTimer = setTimeout(() => { scanTimer = undefined; pollWork(); }, 120);
    scanTimer.unref();
  }
  let finishedAt, idleSeq;
  const rootFinishedFor = ms => !mainTurn && finishedAt !== undefined && Date.now() - finishedAt >= ms;
  // Two polling intervals allow final receipts and usage to arrive before idle.
  const rootDrainElapsed = () => rootFinishedFor(scanMs * 2);
  function maybeIdle() {
    // Keep heartbeating the lease while queued deliveries can still use it.
    const cancelledTurn = Boolean(owningTurn && turnAbort?.turnId === owningTurn && turnAbort.status === 'cancelled');
    if (!busy || dispatchGeneration.queued || (stoppingChild && !cancelledTurn) || !rootDrainElapsed()) return;
    attachChildren();
    for (const sub of children.values()) ensureChildLink(sub);
    busy = false;
    resetMainDisplayWaiting();
    closeOutput(rootStream, (type, data) => emit(type, { ...data, turnId: owningTurn }));
    rootStream = newStream();
    pendingSendMessageChecks.clear();
    idleSeq = emit('idle', { turnId: owningTurn });
    // Keep discovery attribution until a new root turn takes ownership.
    turnSignal = undefined;
  }
  function pollWork() {
    if (hasWork()) void scan();
    maybeIdle();
  }
  const poll = setInterval(pollWork, scanMs);
  poll.unref();
  function stopChild(reason = 'credential rotation', target = child) {
    if (target && child !== target) return Promise.resolve();
    if (stoppingChild || !child) return stoppingChild;
    // ACP may still flush stdout while its process is stopping. Revoke its
    // access to turn state before signaling it, even if it later fails to exit.
    abortPermissions();
    child.retiring = true;
    const running = child.process;
    stoppingChild = new Promise((resolve, reject) => {
      let timer;
      const settle = error => {
        clearTimeout(timer);
        running.off('exit', exited);
        running.off('error', failed);
        if (error) reject(error);
        else resolve();
      };
      const exited = () => settle();
      const failed = () => settle(new Error(`AGY ACP did not stop for ${reason}`));
      running.once('exit', exited);
      running.once('error', failed);
      function signalChild(signal, waitMs, onTimeout) {
        timer = setTimeout(onTimeout, waitMs);
        try { terminateChild(running, signal); } catch { failed(); }
      }
      signalChild('SIGTERM', 5_000, () => signalChild('SIGKILL', 1_000, failed));
    }).finally(() => {
      stoppingChild = undefined;
      if (!closed) wakeScan();
    });
    return stoppingChild;
  }
  async function rotateSession(cmd, checkCurrent, resumeId, requiresToken, retiredTokens) {
    if (isActiveChild(child)) {
      for (const sub of children.values()) if (sub.status === 'running') { interruptedChildren = true; break; }
    }
    await stopChild();
    if (scanWork) await scanWork;
    await scan();
    checkCurrent();
    await ensureSession(cmd, checkCurrent, resumeId, requiresToken, retiredTokens);
  }
  function recoverPrompt(turn, cmd, signal, checkCurrent, resumeId, requiresToken, retiredTokens, onFailure, onResume) {
    // Abandon every RPC on the stopped process before it can report an exit.
    // Keep steers behind recovery until the replacement is ready or fails.
    const pending = turn.prompts = new Set();
    turn.promptWarning = undefined;
    resetMainDisplayWaiting();
    const controller = new AbortController();
    let cancel;
    const cancelled = new Promise((_, reject) => {
      cancel = () => {
        controller.abort(new Error('AGY dispatch cancelled'));
        reject(controller.signal.reason);
      };
    });
    const guard = () => { controller.signal.throwIfAborted(); checkCurrent(); };
    const recovery = recoveringPrompt = { cancel };
    recovery.done = (async () => {
      if (signal?.aborted) cancel();
      else signal?.addEventListener('abort', cancel, { once: true });
      try {
        await Promise.race([cancelled, Promise.resolve().then(() => {
          guard();
          return rotateSession(cmd, guard, resumeId, requiresToken, retiredTokens);
        })]);
        guard();
        onResume?.();
      } catch (error) {
        await onFailure(error, pending);
        return error;
      } finally {
        signal?.removeEventListener('abort', cancel);
        if (recoveringPrompt === recovery) recoveringPrompt = undefined;
      }
    })();
    return recovery.done;
  }
  async function ensureSession(cmd, checkCurrent, resumeId, requiresToken, retiredTokens) {
    if (stoppingChild || child?.retiring) {
      await stopChild();
      checkCurrent();
    }
    if (!child) {
      const disk = readLocalAgyToken(agyHome);
      if (requiresToken && (!usableDiskToken(disk) || retiredTokens?.has(disk.accessToken))) {
        throw new Error('Local AGY credential unavailable');
      }
      startChild(disk);
    }
    await ready;
    checkCurrent();
    if (!mainId) {
      let saved, cascadeId, idx = -1;
      try { saved = readFileSync(cursor, 'utf8').trim(); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (isCascadeId(saved)) {
        try {
          // Hosted AGY persists the opening append. Re-appending stacks it with the saved prompt.
          const result = await request('session/resume', { sessionId: saved, ...baseParams(hosted ? undefined : cmd.systemPrompt) });
          cascadeId = result.sessionId ?? saved;
        } catch (error) { if (!isMissingSession(error)) throw error; }
        checkCurrent();
      }
      if (resumeId && cascadeId !== resumeId) throw new Error('AGY could not resume the interrupted conversation');
      if (cascadeId) {
        if (cascadeId === lastMainId) idx = mainIdx;
        else if (sqliteUnavailable) idx = -1;
        else {
          try { idx = await sqlite.readUsageTail(db(cascadeId)); }
          catch (err) {
            if (noteSqliteUnavailable(err)) idx = -1;
            else throw err;
          }
        }
        checkCurrent();
        // History from an old runner/conversation is already accounted for by
        // that run; do not auto-discover completed pre-existing children on disk.
        // They can still be resumed later via send_message.
        for (const name of readdirSync(conversationDir)) {
          const id = name.slice(0, -3);
          if (!mainTurn && name.endsWith('.db') && isCascadeId(id) && id !== cascadeId) remember(preExisting, id);
        }
      } else {
        cascadeId = (await request('session/new', baseParams(cmd.systemPrompt))).sessionId;
        checkCurrent();
      }
      if (!isCascadeId(cascadeId)) throw new Error('Missing AGY ACP session ID');
      mkdirSync(join(stateDir, 'sessions'), { recursive: true, mode: 0o700 });
      atomicWrite(cursor, cascadeId);
      mkdirSync(conversationDir, { recursive: true, mode: 0o700 });
      if (!watcher) {
        watcher = watch(conversationDir, { persistent: false }, wakeScan);
        watcher.on('error', () => watcher?.close());
      }
      mainId = lastMainId = cascadeId;
      mainIdx = idx;
    }
    const cliModel = cmd.model?.replace(/^agy-sandbox\//, '');
    if (cliModel && model !== cliModel) {
      // An in-flight model change invalidates the cached value even if its
      // dispatch is canceled before ACP replies.
      model = undefined;
      const running = child;
      try {
        await request('session/set_model', { sessionId: mainId, modelId: cliModel });
      } catch (error) {
        if (isModelNotFoundError(error)) {
          const detail = formatErrorDetail(error);
          warning(detail ? `AGY session/set_model failed; stopping ACP child: ${detail}` : 'AGY session/set_model failed; stopping ACP child');
          if (mainTurn && running === child) {
            mainTurn.modelNotFound = true;
            mainTurn.poisonedChild ??= running;
          }
          await stopChild('stale model', running)?.catch(() => warning('AGY ACP did not stop after stale model error'));
        }
        throw error;
      }
      checkCurrent();
      model = cliModel;
    }
  }
  function reconcile(usage, turn) {
    if (!usage) return;
    const token = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const [inputTokens, outputTokens, cachedReadTokens, thoughtTokens] = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'thoughtTokens'].map(key => token(usage[key]));
    const acp = { uncachedInput: inputTokens, output: outputTokens, cachedRead: cachedReadTokens, thought: thoughtTokens };
    const sqlite = turn.usage;
    const matches = outputTokens === sqlite.output && cachedReadTokens === sqlite.cachedRead && thoughtTokens === sqlite.thought
      && (inputTokens === sqlite.uncachedInput || inputTokens === sqlite.uncachedInput + sqlite.cachedRead);
    return { acp, sqlite, matches, schemaError: !!turn.schemaError };
  }
  async function finish(turn, pending, { stopReason, error, errorCode, promptWarning, deliveryIds }) {
    const ownsPrompt = () => !closed && mainTurn === turn && turn.prompts === pending && !pending.size;
    if (!ownsPrompt()) return;
    resetMainDisplayWaiting();
    while (pendingSendMessageChecks.size) {
      await Promise.all([...pendingSendMessageChecks.values()].map(item => item.promise));
      if (!ownsPrompt()) return;
    }
    await scan();
    if (!ownsPrompt()) return;
    // Force one post-response scan: another scan might have read before ACP's
    // commit. Keep a schema failure visible instead of pretending zero usage.
    await scan();
    if (!ownsPrompt()) return;
    if (turnAbort?.turnId === turn.id && turnAbort.status === 'cancelled') {
      stopReason = 'cancelled';
      error = errorCode = promptWarning = undefined;
    }
    const reconciliation = reconcile(turn.outcome?.usage, turn);
    if (stopReason === 'cancelled') abortTurnChildren(turn.id, 'cancelled');
    else if (error || errorCode || stopReason === 'error') abortTurnChildren(turn.id, 'error');
    if (mainId) abortPermissions(child, mainId);
    mainTurn = undefined;
    finishedAt = undefined;
    endThinking(rootStream, type => emit(type, { turnId: turn.id }));
    if (error || errorCode || stopReason === 'error') {
      const detail = formatErrorDetail(error, promptWarning);
      const message = detail ? `AGY prompt failed: ${detail}` : 'AGY prompt failed';
      warning(message);
      emit('error', { turnId: turn.id, message,
        ...(errorCode ? { errorCode } : {}), ...(deliveryIds ? { deliveryIds } : {}),
      });
    }
    emit('turn_end', { turnId: turn.id, stopReason: error || errorCode ? 'error' : stopReason, model, inputTokens: turn.inputTokens,
      ...(reconciliation ? { meta: { reconciliation } } : {}) });
    const stop = turn.modelNotFound && turn.poisonedChild ? stopChild('stale model', turn.poisonedChild) : undefined;
    if (stop) await stop.catch(() => warning('AGY ACP did not stop after stale model error'));
    if (owningTurn === turn.id && !mainTurn) finishedAt = Date.now();
    turn.resolveFinished();
    wakeScan();
  }
  async function waitForDispatch(work, signal) {
    signal.throwIfAborted();
    let onAbort;
    const abort = new Promise((_, reject) => {
      onAbort = () => reject(new Error('AGY dispatch cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try { await Promise.race([work, abort]); }
    finally { signal.removeEventListener('abort', onAbort); }
  }
  function accept(cmd, signal) {
    if (closed || cmd.sessionId !== sessionId) throw new Error('Invalid resident session');
    if (cmd.type === 'cancel') {
      resetMainDisplayWaiting();
      dispatchGeneration.controller.abort();
      dispatchGeneration = newDispatchGeneration();
      // Future dispatches must not wait for an abandoned initialization to
      // settle. checkCurrent fences its continuation before it can publish.
      commands = Promise.resolve();
      recoveringPrompt?.cancel();
      promptAdmission?.reject(new Error('AGY dispatch cancelled'));
      interruptedChildren = false;
      abortPermissions();
      if (busy && mainId) write({ method: 'session/cancel', params: { sessionId: mainId } });
      abortTurnChildren(owningTurn, 'cancelled');
      for (const sub of children.values()) cancelChild(sub, 'cancelled');
      return;
    }
    if (cmd.type !== 'dispatch') throw new Error('Invalid resident command');
    const generation = dispatchGeneration;
    const generationSignal = generation.controller.signal;
    generation.queued++;
    const cancelled = () => closed || generationSignal.aborted || signal?.aborted;
    const checkCurrent = () => {
      if (cancelled()) throw new Error('AGY dispatch cancelled');
    };
    const dispatch = commands.then(async () => {
      if (recoveringPrompt) await recoveringPrompt.done;
      checkCurrent();
      // Ignore only a known pre-idle frame. A redispatch can use the same
      // turn ID after lease renewal, and legacy frames may omit the cursor.
      if (!busy && cmd.turnId === owningTurn && typeof cmd.eventSeq === 'number' && cmd.eventSeq < idleSeq) return;
      const key = id => `${cmd.turnId}:${id}`;
      const unhandled = cmd.deliveries.filter(({ id }) => !deliveries.has(key(id)));
      if (!unhandled.length) return;
      const deliveryIds = unhandled.map(({ id }) => id);
      const messageIds = [...new Set(unhandled.flatMap(({ messageId }) => messageId ? [messageId] : []))];
      let interrupted, interruptedActive = false, waitedForApproval = false;
      const dispatchSignal = signal ? AbortSignal.any([generationSignal, signal]) : generationSignal;
      const approvalBarrier = () => {
        if (recoveringPrompt) return recoveringPrompt.done;
        const root = mainTurn;
        if (!root) return;
        const pending = [...permissionTasks].filter(([, owner]) => owner.root === root && owner.running === child).map(([task]) => task);
        if (pending.length) {
          waitedForApproval = true;
          // Card withdrawal can outlive the prompt. It must not delay the
          // next prompt once the owner of those permission RPCs has finished.
          return Promise.race([Promise.all(pending), root.finished]);
        }
        if (root.approvalDenied || (waitedForApproval && !root.prompts.size)) {
          waitedForApproval = true;
          return root.finished;
        }
      };
      // Wait before setup can rotate the ACP process, and recheck after its
      // asynchronous RPCs. No await between the final check and sending.
      for (let barrier; (barrier = approvalBarrier());) {
        await waitForDispatch(barrier, dispatchSignal);
        checkCurrent();
      }
      try {
        if (!child && lastMainId && busy) {
          if (scanWork) await scanWork;
          await scan();
          if (recoveringPrompt) await recoveringPrompt.done;
          checkCurrent();
        }
        if ((!busy || !mainTurn || tokenNearExpiry(runningToken)) && runningToken && !runningToken.hasRefreshToken) {
          // Failed server sync invalidates this file. Do not dispatch using the
          // cached credential in its absence.
          const disk = readLocalAgyToken(agyHome);
          const rotatingToken = canRotateToToken(disk, runningToken, mainTurn?.retiredTokens);
          if ((!disk?.accessToken && mainTurn) || rotatingToken) {
            interrupted = mainTurn;
            if (interrupted) {
              interruptedActive = Boolean(interrupted.prompts.size);
              if (rotatingToken && runningToken.accessToken) interrupted.retiredTokens.add(runningToken.accessToken);
              const failure = await recoverPrompt(interrupted, cmd, signal, checkCurrent, mainId ?? lastMainId, true,
                interrupted.retiredTokens, async (error, pending) => {
                if (cancelled()) await finish(interrupted, pending, { stopReason: 'cancelled' });
                else {
                  const failedIds = interrupted.id === cmd.turnId ? deliveryIds : undefined;
                  for (const id of failedIds ?? []) remember(deliveries, key(id));
                  const previous = interrupted.outcome?.deliveryIds;
                  await finish(interrupted, pending, { error, errorCode: authErrorCode(error) ?? (isModelNotFoundError(error) ? 'auth_invalid' : undefined),
                    deliveryIds: previous && failedIds ? [...previous, ...failedIds] : previous ?? failedIds });
                }
              });
              checkCurrent();
              if (failure) {
                if (interrupted.id !== cmd.turnId) throw failure;
                return;
              }
            } else await rotateSession(cmd, checkCurrent);
          } else if (!disk?.accessToken) throw new Error('Local AGY credential unavailable');
          else await ensureSession(cmd, checkCurrent);
        } else await ensureSession(cmd, checkCurrent);
      } catch (error) {
        checkCurrent();
        const modelNotFound = isModelNotFoundError(error);
        if (modelNotFound && mainTurn?.modelNotFound) {
          await waitForDispatch(mainTurn.finished, dispatchSignal);
          checkCurrent();
        }
        const canSettleSetup = !busy || !mainTurn;
        const errorCode = canSettleSetup ? (authErrorCode(error) ?? (modelNotFound ? 'auth_invalid' : undefined)) : undefined;
        const terminalSetup = canSettleSetup && Boolean(errorCode || modelNotFound);
        if (!terminalSetup) throw error;
        if (busy) {
          if (mainId) abortPermissions(child, mainId);
          attachChildren();
          for (const sub of children.values()) ensureChildLink(sub);
          busy = false;
          resetMainDisplayWaiting();
          closeOutput(rootStream, (type, data) => emit(type, { ...data, turnId: owningTurn }));
          rootStream = newStream();
          pendingSendMessageChecks.clear();
          invocations.clear();
          turnSignal = undefined;
          turnAbort = undefined;
          finishedAt = undefined;
        }
        for (const deliveryId of deliveryIds) remember(deliveries, key(deliveryId));
        const detail = formatErrorDetail(error);
        const message = detail ? `AGY session setup failed: ${detail}` : 'AGY session setup failed';
        warning(message);
        owningTurn = cmd.turnId;
        emit('error', { turnId: cmd.turnId, message, ...(errorCode ? { errorCode } : {}), deliveryIds });
        emit('turn_end', { turnId: cmd.turnId, stopReason: 'error' });
        idleSeq = emit('idle', { turnId: cmd.turnId });
        return;
      }
      checkCurrent();
      const isSteer = () => busy && owningTurn === cmd.turnId && (!waitedForApproval || !!mainTurn);
      while (true) {
        // Finish reporting the old turn before rebinding the resident ACP session.
        const barrier = approvalBarrier() ?? (!isSteer() && scanWork);
        if (!barrier) break;
        await waitForDispatch(barrier, dispatchSignal);
        checkCurrent();
      }
      const steer = isSteer();
      if (!steer) {
        resetMainDisplayWaiting();
        if (mainId) abortPermissions(child, mainId);
        attachChildren();
        for (const sub of children.values()) ensureChildLink(sub);
        rootStream = newStream();
        pendingSendMessageChecks.clear();
        invocations.clear();
        mainTurn = undefined;
        owningTurn = cmd.turnId;
        turnSignal = signal;
        groupChatId = cmd.groupChatId;
        turnAbort = undefined;
        // Linux file birth timestamps can use a coarse clock.
        discoverAfter = Date.now() - 20;
      }
      if (!mainTurn) {
        let resolveFinished;
        const finished = new Promise(resolve => { resolveFinished = resolve; });
        mainTurn = { id: cmd.turnId, idx: mainIdx, prompts: new Set(), finished, resolveFinished,
          retiredTokens: new Set(),
          usage: { uncachedInput: 0, cachedRead: 0, output: 0, thought: 0 } };
      }
      const turn = mainTurn;
      busy = true;
      if (steer) exitMainDisplayWaiting(turn);
      const originalText = unhandled.map(item => item.text).join('\n\n');
      const turnCancelled = () => cancelled() || (turnAbort?.turnId === turn.id && turnAbort.status === 'cancelled');
      const resumeRoot = interrupted === turn && interruptedActive && turn.progressed && !turnCancelled();
      // Progress or a successful reply proves admission. AGY can answer a
      // prompt it interleaves before the underlying model turn has ended.
      const admitted = new Promise((resolve, reject) => {
        const admission = promptAdmission = {
          steer, originalText, cmd, signal, checkCurrent, turnCancelled,
          isPending: () => promptAdmission === admission,
          confirm() {
            // Progress from the retiring process or session/resume cannot
            // admit a delivery before its replacement prompt has been sent.
            if (!admission.isPending() || mainTurn !== turn || admission.promptSet !== turn.prompts) return;
            if (signal?.aborted) { admission.reject(new Error('AGY dispatch cancelled')); return; }
            promptAdmission = undefined;
            for (const id of deliveryIds) remember(deliveries, key(id));
            lastStartSeq = emit('turn_start', { turnId: turn.id, model, deliveryIds });
            if (steer) {
              endThinking(rootStream, type => emit(type, { turnId: turn.id }));
              emit('interleave_start', { turnId: turn.id, messageIds });
            }
            for (const deliveryId of deliveryIds) emit('ack', { turnId: turn.id, deliveryId });
            if (messageIds.length) emit('messages_consumed', { turnId: turn.id, messageIds });
            resolve();
          },
          reject(error) { admission.fail(error)?.notify(); },
          fail(error, terminal) {
            if (!admission.isPending()) return;
            promptAdmission = undefined;
            if (terminal) for (const id of deliveryIds) remember(deliveries, key(id));
            return { deliveryIds: terminal ? deliveryIds : undefined, notify: () => terminal ? resolve() : reject(error) };
          },
        };
        let pending, id;
        const sendPrompt = (text, owner = admission, resume = false) => {
          owner.resumed = resume || interruptedChildren;
          if (owner.resumed) text = text ? `${continuationPrompt}\n\n${text}` : continuationPrompt;
          interruptedChildren = false;
          pending = owner.promptSet = turn.prompts;
          id = randomUUID();
          pending.add(id);
          return request('session/prompt', { sessionId: mainId, prompt: [{ type: 'text', text }] }, id).then(
            result => ({ result }), error => ({ error }),
          );
        };
        const ownsPrompt = () => !closed && mainTurn === turn && turn.prompts === pending;
        const classify = (failure, response) => {
          if (failure || response?.error || response?.stopReason === 'error') return authErrorCode(failure ?? response.error ?? response);
        };
        const settle = async (owner, result, error, errorCode, terminalRestart, extra) => {
          if (!ownsPrompt() || owner.promptSet !== pending) return;
          const aborted = owner.turnCancelled();
          const stopReason = aborted ? 'cancelled' : result?.stopReason;
          let promptWarning = extra?.promptWarning;
          if (aborted) error = errorCode = promptWarning = undefined;
          else if (result?.error && !error) error = asPromptError(result.error);
          const modelNotFound = Boolean(extra?.modelNotFound);
          if (modelNotFound) {
            turn.modelNotFound = true;
            turn.poisonedChild ??= extra?.promptChild;
            if (!aborted) errorCode ??= 'auth_invalid';
          }
          const failed = error || errorCode || stopReason === 'error';
          const cancelled = stopReason === 'cancelled';
          if (!failed && !cancelled) owner.confirm();
          // Stop reason and usage have independent sources: an error or
          // cancellation can supersede a successful reply without replacing its usage.
          const rank = cancelled ? 6 : failed ? (errorCode ? 5 : modelNotFound ? 4 : 3) : result?.usage ? 2 : stopReason && stopReason !== 'end_turn' ? 1 : 0;
          const outcome = turn.outcome ??= { rank: -1 };
          if (rank >= outcome.rank) Object.assign(outcome, { rank, stopReason, error, errorCode, promptWarning });
          if (result?.usage) outcome.usage = result.usage;
          let rejection;
          if (owner.isPending()) {
            // A terminal restart failure must not replay an unadmitted delivery on SSE reconnect.
            rejection = owner.fail(error ?? new Error(aborted ? 'AGY dispatch cancelled' : 'AGY prompt ended before admission'),
              !aborted && (errorCode || modelNotFound || ((terminalRestart || turn.modelNotFound) && failed)));
            if (rejection?.deliveryIds) outcome.deliveryIds = [...(outcome.deliveryIds ?? []), ...rejection.deliveryIds];
          }
          pending.delete(id);
          try {
            // Replacing the empty set fences an older finish() if a new steer
            // arrives (and even settles) while the final usage scans are running.
            if (!pending.size) await finish(turn, turn.prompts = new Set(), turn.outcome);
          } finally { rejection?.notify(); }
        };
        const takeWarning = () => {
          const warning = turn.promptWarning;
          turn.promptWarning = undefined;
          return warning;
        };
        const prompt = async () => {
          let token = runningToken;
          let resumeId = mainId;
          let promptChild = child;
          let owner = admission;
          let recovered = false;
          let { result, error } = await sendPrompt(originalText, admission, resumeRoot);
          if (!ownsPrompt()) return;

          while (true) {
            const promptWarning = takeWarning();
            error ??= promptWarning;
            const errorCode = classify(error, result);
            const modelNotFound = isModelNotFoundError(error, result, promptWarning);
            const failed = Boolean(error || result?.error || result?.stopReason === 'error');
            const exited = error?.cause === acpExited;
            const credentialFailed = !exited && !modelNotFound && failed && Boolean(token && !token.hasRefreshToken);
            if (credentialFailed && errorCode && token.accessToken) {
              turn.retiredTokens.add(token.accessToken);
            }
            // Dispatches are serialized until admission, so at most one old
            // prompt still has a waiting dispatch. Give its admission to recovery
            // before replacing the batch; the abandoned RPC will not settle it.
            const recoveryOwner = promptAdmission?.promptSet === pending ? promptAdmission : owner;
            const canRecover = Boolean(resumeId && !modelNotFound && !turn.modelNotFound && !recoveryOwner.turnCancelled());
            const canRecoverExit = canRecover && exited && !recoveredExitTurns.has(turn.id);
            const canRecoverCredential = canRecover && !canRecoverExit && credentialFailed
              && canRotateToToken(readLocalAgyToken(agyHome), token, turn.retiredTokens);
            if (!canRecoverExit && !canRecoverCredential) {
              await settle(owner, result, error, errorCode, exited || recovered || recoveredExitTurns.has(turn.id),
                { promptWarning, modelNotFound, promptChild });
              return;
            }
            if (canRecoverExit) remember(recoveredExitTurns, turn.id);
            else if (token?.accessToken) turn.retiredTokens.add(token.accessToken);
            recovered = true;
            const requiresToken = Boolean(token && !token.hasRefreshToken);
            const renewalErrorCode = exited ? undefined : errorCode;
            owner = recoveryOwner;
            let retry;
            const failure = await recoverPrompt(turn, owner.cmd, owner.signal, owner.checkCurrent, resumeId, requiresToken,
              canRecoverCredential ? turn.retiredTokens : undefined, (err, recoveryPending) => {
              // No replacement RPC was sent, but the transferred admission
              // still belongs to this recovery batch for terminal settlement.
              pending = owner.promptSet = recoveryPending;
              const recoveryModelNotFound = isModelNotFoundError(err);
              return settle(owner, undefined, err, classify(err) ?? (recoveryModelNotFound ? 'auth_invalid' : !runningToken ? renewalErrorCode : undefined), true,
                { modelNotFound: recoveryModelNotFound });
            }, () => {
              // Preserve a new steer whose delivery was not yet admitted,
              // while relying on resumed history for work already started.
              const text = !turn.progressed || (owner.steer && owner.isPending()) ? owner.originalText : '';
              token = runningToken;
              resumeId = mainId;
              promptChild = child;
              retry = sendPrompt(text, owner, turn.progressed || owner.resumed);
            });
            if (failure) return;
            ({ result, error } = await retry);
            if (!ownsPrompt()) return;
          }
        };
        void prompt().catch(err => {
          const detail = formatErrorDetail(err);
          warning(detail ? `AGY prompt completion failed: ${detail}` : 'AGY prompt completion failed');
        });
      });
      wakeScan();
      await admitted;
    }).finally(() => { generation.queued--; });
    // The team stream reconnects and replays unacknowledged work on failure;
    // later resident commands must still be able to use this queue.
    commands = dispatch.catch(() => {});
    return dispatch;
  }

  async function getTurnId() {
    const running = child;
    const rootActive = () => busy && owningTurn && turnAbort?.turnId !== owningTurn;
    const sub = !busy && [...children.values()].find(item => item.status === 'running');
    if (!isActiveChild(running) || !mainId || (!rootActive() && !sub)) throw new Error('No active AGY turn');
    const turnId = sub ? sub.turnId : owningTurn;
    const generation = dispatchGeneration.controller.signal;
    // The MCP process validates the invocation before requesting the current turn.
    // A tool request does not prove admission for a steer or a pending resume.
    if (mainTurn?.prompts.size) {
      if (promptAdmission && !promptAdmission.steer) promptAdmission.confirm();
      mainTurn.progressed = true;
    }
    if (sub) ensureChildLink(sub);
    await uplink.waitForAck(sub ? sub.startSeq : lastStartSeq);
    const stillActive = sub ? sub.status === 'running' : rootActive() && owningTurn === turnId;
    if (!isActiveChild(running) || !stillActive || generation.aborted) throw new Error('No active AGY turn');
    return turnId;
  }
  return { accept, getTurnId, scan, isActive: () => hasWork() || dispatchGeneration.queued > 0 || permissionTasks.size > 0 || Boolean(stoppingChild && turnAbort?.status !== 'cancelled'), async close() {
    abortPermissions();
    closed = true;
    pendingSendMessageChecks.clear();
    resetMainDisplayWaiting();
    dispatchGeneration.controller.abort();
    recoveringPrompt?.cancel();
    promptAdmission?.reject(new Error('AGY resident closed'));
    clearInterval(poll); clearInterval(heartbeat); clearTimeout(scanTimer);
    watcher?.close();
    await Promise.all([stopChild(), ...permissionTasks.keys()]);
  } };
}
