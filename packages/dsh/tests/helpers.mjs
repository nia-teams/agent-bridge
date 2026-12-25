import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verify } from 'node:crypto';
import {
  challengeMessage,
  generateEd25519KeyPair,
  registrationMessage,
  saveCredentials,
} from '@nia-teams/agent-bridge-core';
import { confirmationFixture } from '../../core/test/confirmation-fixture.mjs';

export const teamId = 'a'.repeat(24);
export const groupChatId = 'b'.repeat(24);
export const sessionId1 = '1'.repeat(24);
export const sessionId2 = '2'.repeat(24);

export async function until(check, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
}

export async function bridgeFixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'nia-dsh-v2-'));
  const keys = generateEd25519KeyPair();
  const oidc = confirmationFixture();
  const requests = [];
  const sseClients = new Set();
  const events = [];
  const toolCalls = [];
  const cardUpserts = [];
  const cardCancels = [];
  const challenges = new Map();
  const pairings = new Map();
  let pairStatus = 'approved';
  let eventSeq = 0;
  let failChallengesRemaining = options.failChallenges ?? 0;
  let contract = options.contract ?? {
    systemPrompt: 'Follow Nia Teams GroupChat rules.',
    tools: [
      {
        name: 'send_message',
        description: 'Send a message to the GroupChat.',
        inputSchema: { type: 'object', properties: { content: { type: 'string' } }, required: ['content'] },
        namespace: 'nia',
        deferLoading: false,
      },
      {
        name: 'chat_history',
        description: 'Read recent GroupChat messages.',
        inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
        namespace: 'nia',
        deferLoading: false,
      },
    ],
    eventSeq: 0,
    teamId,
    groupChatId,
  };
  let toolHandler = options.toolHandler ?? (async call => ({ content: `ok:${call.name}` }));

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/api/bridge/stream') {
      requests.push({ method: req.method, path, query: url.search });
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    const body = req.method === 'POST' ? await readJson(req) : undefined;
    requests.push({ method: req.method, path, query: url.search, body });

    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (path === '/oauth2/jwks') {
      return json(200, { keys: [oidc.key] });
    }

    if (path === '/api/agent-bridge/pairing/start') {
      const pairingId = 'pair-1';
      pairings.set(pairingId, { publicKey: body.publicKey, registrationNonce: body.registrationNonce });
      return json(200, {
        pairingId,
        pairingCode: 'A1B2C3D4',
        verificationUrl: `${fixtureObj.url}/bridge/agent-pair/A1B2C3D4`,
      });
    }

    if (path === '/api/agent-bridge/pairing/status') {
      return json(200, {
        status: fixtureObj.pairStatus,
        teamId,
        approvedByUserId: 'c'.repeat(24),
        pairingId: url.searchParams.get('reference'),
      });
    }

    if (path === '/api/agent-bridge/pairing/complete') {
      const pair = pairings.get(body.pairingReference);
      const expected = registrationMessage(body.pairingReference, teamId, pair.registrationNonce, 'c'.repeat(24));
      const ok = verify(null, Buffer.from(expected, 'utf8'), pair.publicKey, Buffer.from(body.signature, 'base64'));
      if (!ok) return json(401, { error: 'bad signature' });
      return json(200, {
        ok: true,
        teamId,
        agentSlug: 'helper',
        agentName: 'Helper',
        issuer: fixtureObj.url,
        keyGeneration: 1,
      });
    }

    if (path === '/api/agent-bridge/challenge') {
      if (failChallengesRemaining > 0) {
        failChallengesRemaining--;
        return json(503, { error: 'transient outage' });
      }
      const challenge = {
        challengeId: `ch-${challenges.size + 1}`,
        teamId: body.teamId,
        keyGeneration: fixtureObj.credentials.keyGeneration,
        nonce: `nonce-${challenges.size + 1}`,
        expiresAt: Date.now() + 60_000,
      };
      challenges.set(challenge.challengeId, challenge);
      return json(200, challenge);
    }

    if (path === '/api/bridge/token') {
      const ch = challenges.get(body.challengeId);
      if (!ch) return json(401, { error: 'unknown challenge' });
      const msg = challengeMessage(ch);
      const ok = verify(
        null,
        Buffer.from(msg, 'utf8'),
        fixtureObj.credentials.publicKeyPem,
        Buffer.from(body.signature, 'base64'),
      );
      if (!ok) return json(401, { error: 'bad signature' });
      return json(200, {
        token: 'bridge-bearer-token-1',
        expiresAt: Date.now() + 3_600_000,
      });
    }

    if (path === '/api/bridge/contract') {
      return json(200, { ...fixtureObj.contract, issuer: fixtureObj.url });
    }

    if (path === '/api/bridge/events') {
      for (const evt of body.events) {
        events.push({ sessionId: body.sessionId, protocolVersion: body.protocolVersion, ...evt });
        eventSeq = Math.max(eventSeq, evt.seq);
      }
      const lastSeq = body.events.at(-1)?.seq ?? eventSeq;
      return json(200, { ok: true, ackSeq: lastSeq });
    }

    if (path === '/api/bridge/tool-call') {
      toolCalls.push(body);
      const result = await fixtureObj.toolHandler(body);
      return json(200, result);
    }

    if (path === '/api/bridge/cards/upsert') {
      cardUpserts.push(body);
      return json(200, { ok: true, cardId: body.cardId, status: 'pending' });
    }

    if (path === '/api/bridge/cards/cancel') {
      cardCancels.push(body);
      return json(200, { ok: true, canceled: true });
    }

    if (path === '/api/agent-bridge/connect/start') {
      return json(200, {
        flowId: 'flow-1',
        pollSecret: 'secret-poll-token',
        qrUrl: 'https://open.weixin.qq.com/qr/test',
        expiresInSeconds: 120,
      });
    }

    if (path === '/api/agent-bridge/connect/status') {
      return json(200, {
        status: 'complete',
        userId: 'd'.repeat(24),
        teamId,
        agentSlug: 'external-helper',
        agentName: 'DeepSeek Harness',
        groupChatId,
        groupChatTitle: 'Local Chat',
        handoffUrl: `${fixtureObj.url}/api/agent-bridge/handoff?code=abc`,
        issuer: fixtureObj.url,
        keyGeneration: 1,
      });
    }

    if (path === '/api/agent-bridge/connect/join-group') {
      return json(200, {
        ok: true,
        userId: 'd'.repeat(24),
        teamId,
        agentSlug: 'external-helper',
        agentName: 'DeepSeek Harness',
        groupChatId,
        groupChatTitle: 'Local Chat',
        handoffUrl: `${fixtureObj.url}/api/agent-bridge/handoff?code=xyz`,
      });
    }

    return json(404, { error: 'not found' });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const credentials = {
    serverUrl: baseUrl,
    teamId,
    agentSlug: 'helper',
    agentName: 'Helper',
    issuer: baseUrl,
    keyGeneration: 1,
    hostLabel: 'test-host',
    publicKeyPem: keys.publicKeyPem,
    privateKeyPem: keys.privateKeyPem,
    pairedAt: new Date().toISOString(),
  };

  if (options.saveCredentials !== false) {
    await saveCredentials(credentials, dir);
  }
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, 'bridge-bearer-token-1\n', { mode: 0o600 });

  const fixtureObj = {
    dir,
    url: baseUrl,
    tokenFile,
    credentials,
    oidc,
    requests,
    events,
    toolCalls,
    cardUpserts,
    cardCancels,
    sseClients,
    get pairStatus() {
      return pairStatus;
    },
    set pairStatus(v) {
      pairStatus = v;
    },
    get contract() {
      return contract;
    },
    set contract(v) {
      contract = v;
    },
    get toolHandler() {
      return toolHandler;
    },
    set toolHandler(v) {
      toolHandler = v;
    },
    pushSse(eventName, payload) {
      const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const client of sseClients) client.write(frame);
    },
    signCardConfirmation(cardUpsert, overrides = {}) {
      return oidc.token(
        {
          issuer: baseUrl,
          cardId: cardUpsert.cardId,
          tool: cardUpsert.verifyToolName,
          arguments: cardUpsert.verifyArguments,
        },
        overrides,
      );
    },
  };

  t.after(async () => {
    for (const client of sseClients) client.end();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  return fixtureObj;
}

export function createMockHost(options = {}) {
  const listeners = new Map();
  const agents = new Map();
  const children = new Map();
  const globalTools = new Map();
  const agentTools = new Map();
  const warnings = [];
  const createdSessions = [];
  const resumedSessions = [];
  const disposedSessions = [];
  const mountedPresets = [];
  const agentHooks = new Map();

  for (const def of options.globalTools ?? []) {
    globalTools.set(def.name, def);
  }

  const on = (event, handler, opts = {}) => {
    let list = listeners.get(event);
    if (!list) listeners.set(event, (list = []));
    if (opts.prepend) list.unshift(handler);
    else list.push(handler);
    return () => {
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
    };
  };

  const emit = (event, ...args) => {
    for (const handler of [...(listeners.get(event) ?? [])]) {
      handler(...args);
    }
  };

  const waterfall = async (event, arg, fallback) => {
    const list = [...(listeners.get(event) ?? [])];
    let idx = 0;
    const next = async () => {
      if (idx < list.length) return list[idx++](arg, next);
      return fallback();
    };
    return next();
  };

  const effects = [];

  const ctx = {
    agents: {
      get: id => agents.get(id),
      list: () => [...agents.values()],
      isOwnedBy: (id, parent) => children.get(id) === parent.id,
      async resume({ resumeSessionId, agentOptions, setup }) {
        resumedSessions.push({ resumeSessionId, agentOptions });
        if (!options.existingSessions?.has(resumeSessionId)) {
          throw new Error(`session "${resumeSessionId}" not found`);
        }
        return makeAgent(resumeSessionId, { cwd: '/tmp', agentOptions, setup });
      },
      async create({ sessionId, meta, agentOptions, setup }) {
        createdSessions.push({ sessionId, meta, agentOptions });
        return makeAgent(sessionId, { cwd: meta.cwd, agentOptions, setup });
      },
    },
    get(serviceName) {
      if (serviceName === 'agentDefaultModel') return options.agentDefaultModel;
      if (serviceName === 'agentPresets') return options.agentPresets;
      return undefined;
    },
    on,
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return () => {
        const idx = effects.indexOf(dispose);
        if (idx >= 0) effects.splice(idx, 1);
      };
    },
    inject(services, callback) {
      if (services.includes('tools')) {
        callback({
          tools: {
            register(definition) {
              if (globalTools.has(definition.name)) {
                throw new Error(
                  `tool "${definition.name}" is already registered (for a per-agent variant, register through that agent's agent.ctx instead)`,
                );
              }
              globalTools.set(definition.name, definition);
              return () => {
                if (globalTools.get(definition.name) === definition) {
                  globalTools.delete(definition.name);
                }
              };
            },
          },
          effect(fn) {
            const dispose = fn();
            effects.push(dispose);
            return () => {};
          },
        });
      }
    },
    logger: {
      warn(msg) {
        warnings.push(msg);
      },
    },
  };

  async function makeAgent(sessionId, { agentOptions, setup }) {
    const follows = [];
    const steers = [];
    const cancels = [];
    const selections = [];
    const scopedListeners = new Map();
    const scopedTools = new Map();
    const scopedEffects = [];

    const scopedToolRegistry = {
      register(definition) {
        if (scopedTools.has(definition.name)) {
          throw new Error(`tool "${definition.name}" is already registered in this agent scope`);
        }
        scopedTools.set(definition.name, definition);
        return () => {
          if (scopedTools.get(definition.name) === definition) {
            scopedTools.delete(definition.name);
          }
        };
      },
    };

    const agentCtx = {
      tools: scopedToolRegistry,
      on(event, fn) {
        let list = scopedListeners.get(event);
        if (!list) scopedListeners.set(event, (list = []));
        list.push(fn);
        return () => {
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      effect(fn) {
        const dispose = fn();
        scopedEffects.push(dispose);
        return () => {
          const idx = scopedEffects.indexOf(dispose);
          if (idx >= 0) scopedEffects.splice(idx, 1);
        };
      },
      inject(services, callback) {
        if (!services.includes('tools')) return { dispose() {} };
        const forkEffects = [];
        callback({
          tools: scopedToolRegistry,
          effect(fn) {
            const dispose = fn();
            forkEffects.push(dispose);
            return () => {
              const idx = forkEffects.indexOf(dispose);
              if (idx >= 0) forkEffects.splice(idx, 1);
            };
          },
        });
        return {
          dispose() {
            for (const fn of forkEffects.splice(0).reverse()) fn();
          },
        };
      },
    };

    const agent = {
      id: sessionId,
      session: { id: sessionId },
      ctx: agentCtx,
      follows,
      steers,
      cancels,
      selections,
      model: {
        current: () => selections.at(-1) ?? (agentOptions?.model ? agentOptions : undefined),
        select: sel => selections.push(sel),
      },
      followup(msg) {
        follows.push(msg);
        options.onFollowup?.(agent, msg);
      },
      steer:
        options.disableSteer === true
          ? undefined
          : msg => {
              steers.push(msg);
              options.onSteer?.(agent, msg);
            },
      cancel(reason) {
        cancels.push(reason);
        options.onCancel?.(agent, reason);
      },
    };
    agents.set(sessionId, agent);
    agentHooks.set(sessionId, scopedListeners);
    agentTools.set(sessionId, scopedTools);
    if (setup) await setup(agentCtx, agent);
    return {
      agent,
      async dispose() {
        for (const fn of scopedEffects.splice(0).reverse()) await fn();
        agents.delete(sessionId);
        disposedSessions.push(sessionId);
      },
    };
  }

  function resolveTool(agent, name) {
    let cursor = agent?.id;
    const seen = new Set();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const found = agentTools.get(cursor)?.get(name);
      if (found) return found;
      cursor = children.get(cursor);
    }
    return globalTools.get(name);
  }

  return {
    ctx,
    agents,
    children,
    globalTools,
    agentTools,
    resolveTool,
    warnings,
    createdSessions,
    resumedSessions,
    disposedSessions,
    mountedPresets,
    agentHooks,
    emit,
    waterfall,
    addChild(childId, parentAgent) {
      const child = {
        id: childId,
        session: { id: childId },
        followup() {},
      };
      agents.set(childId, child);
      children.set(childId, parentAgent.id);
      return child;
    },
    async runScopedHook(sessionId, event, ...args) {
      const list = agentHooks.get(sessionId)?.get(event) ?? [];
      let idx = 0;
      const next = async () => {
        if (idx < list.length) return list[idx++](...args, next);
        return event === 'system-prompt/assemble'
          ? { sections: [{ name: 'base', text: 'base prompt' }], variables: {} }
          : { provider: 'orig', model: 'orig-model', reasoningEffort: 'low', maxTokens: 4096 };
      };
      return next();
    },
    async disposeAllEffects() {
      for (const fn of effects.splice(0).reverse()) await fn();
    },
  };
}
