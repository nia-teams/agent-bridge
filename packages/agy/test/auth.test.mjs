import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createResidentRunner } from '../dist/resident.mjs';
import { session, temp, waitFor } from '../../core/test/helpers.mjs';

for (const scenario of ['between turns', 'auth expired', 'multiple rotations', 'Mac refresh token', 'quota exhausted', 'stops when no newer token', 'stops on retired token oscillation']) test(`AGY OAuth: ${scenario}`, async t => {
  const dir = await temp(t);
  const tokenFile = join(dir, 'antigravity-oauth-token');
  const mac = scenario === 'Mac refresh token';
  const rotate = token => writeFileSync(tokenFile, JSON.stringify({ token: { access_token: token, expiry: new Date(Date.now() + 3_600_000).toISOString(), ...(mac ? { refresh_token: 'agy-owned' } : {}) } }));
  rotate('first');
  const cascadeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const events = [], prompts = [], methods = [], appends = [];
  let children = 0;
  const runner = createResidentRunner({ omitSystemPromptOnResume: !mac, sessionId: session, agyHome: dir, stateDir: dir, cwd: dir, mcpServer: {}, scanMs: 15,
    uplink: { emit: (type, data) => events.push({ type, ...data }) },
    sqlite: { readUsageTail: async () => -1, readUsagePage: async () => [], readConversationStates: async () => new Map() },
    spawnAgy() {
      children++;
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {
        this.stdin.end(); this.stdout.end(); queueMicrotask(() => this.emit('exit'));
      } });
      const send = frame => child.stdout.write(`${JSON.stringify(frame)}\n`);
      createInterface({ input: child.stdin }).on('line', line => {
        const rpc = JSON.parse(line);
        methods.push(rpc.method);
        if (rpc.method === 'session/new' || rpc.method === 'session/resume') appends.push(rpc.params._meta?.antigravity?.systemPrompt?.append);
        if (rpc.method !== 'session/prompt') { send({ id: rpc.id, result: { sessionId: cascadeId } }); return; }
        prompts.push(rpc);
        if (scenario === 'quota exhausted') { send({ id: rpc.id, error: { message: 'HTTP 429' } }); return; }
        if ((scenario === 'auth expired' && prompts.length === 1)
          || (scenario === 'multiple rotations' && prompts.length <= 2)
          || (mac && prompts.length === 2)) {
          rotate(`replacement-${prompts.length}`);
          send({ id: rpc.id, error: { message: 'OAuth token expired' } });
          return;
        }
        if (scenario === 'stops when no newer token') {
          if (prompts.length === 1) rotate('replacement-1');
          send({ id: rpc.id, error: { message: 'OAuth token expired' } });
          return;
        }
        if (scenario === 'stops on retired token oscillation') {
          rotate(prompts.length === 1 ? 'replacement-1' : 'first');
          send({ id: rpc.id, error: { message: 'OAuth token expired' } });
          return;
        }
        send({ id: rpc.id, result: { stopReason: 'end_turn' } });
      });
      return child;
    },
  });
  const dispatch = (n) => runner.accept({ type: 'dispatch', sessionId: session, systemPrompt: 'opening instructions', turnId: `turn-${n}`, deliveries: [{ id: `d-${n}`, text: 'task' }] });
  try {
    await dispatch(1);
    await waitFor(() => events.some(event => event.type === 'idle' && event.turnId === 'turn-1'));
    if (scenario === 'between turns' || mac) {
      rotate('second');
      await dispatch(2);
    }
    const stopsWithAuthError = mac || scenario === 'stops when no newer token' || scenario === 'stops on retired token oscillation';
    if (scenario === 'quota exhausted') assert.ok(events.some(event => event.errorCode === 'quota_exhausted'));
    else if (stopsWithAuthError) assert.ok(events.some(event => event.errorCode === 'auth_invalid'));
    else assert.ok(events.some(event => event.type === 'ack'));
    const expectedChildren = scenario === 'multiple rotations' ? 3 : (!mac && scenario !== 'quota exhausted' ? 2 : 1);
    assert.equal(children, expectedChildren);
    assert.equal(methods.filter(method => method === 'session/resume').length, expectedChildren - 1);
    assert.deepEqual(appends, ['opening instructions', ...Array(expectedChildren - 1).fill(undefined)]);
    assert.equal(prompts.length, scenario === 'quota exhausted' ? 1 : scenario === 'multiple rotations' ? 3 : 2);
  } finally { await runner.close(); }
});
