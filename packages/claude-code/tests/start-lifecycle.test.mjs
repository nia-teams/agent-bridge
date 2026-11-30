import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { stableExternalAgentThreadId } from '@nia-teams/agent-bridge-core';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, message, teamId, until } from '../../core/tests/helpers.mjs';

async function start(t, f, flags) {
  const log = join(f.dir, `sdk-${f.connections}.log`);
  const previousSocket = f.socket;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/nia-claude.mjs', import.meta.url)), 'start', ...flags, '--config-dir', f.dir, '--cwd', f.dir, '--claude-bin', fileURLToPath(new URL('../../../tests/fixtures/mock-sdk-cli.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NIA_MOCK_LOG: log } });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(() => child.kill('SIGKILL'));
  await until(() => f.socket && f.socket !== previousSocket, 'daemon ready', 10000);
  return { child, exited, log, stderr: () => stderr };
}

test('nia-claude start survives reconnect at final publication and serves the next turn', { timeout: 20000 }, async t => {
  const f = await fixture(t); const daemon = await start(t, f, ['--require-approval']);
  let dropped = false;
  f.handleRpc = (frame, ws) => {
    if ((frame.method === 'tool.call' && frame.params.name === 'send_message') && !dropped) { dropped = true; ws.terminate(); return true; }
  };
  f.send(message('use tools'));
  await until(() => f.connections === 2 && f.rpcs.filter(r => (r.method === 'tool.call' && r.params.name === 'send_message')).length === 2, 'publication retry', 10000);
  const sends = f.rpcs.filter(r => (r.method === 'tool.call' && r.params.name === 'send_message'));
  assert.equal(sends[0].params.toolCallId, sends[1].params.toolCallId);
  f.send(message('use tools again'));
  await until(() => f.rpcs.filter(r => (r.method === 'tool.call' && r.params.name === 'send_message')).length === 3, 'next turn', 10000);
  assert.equal(daemon.child.exitCode, null);
  assert.doesNotMatch(daemon.stderr(), /CLAUDE_SDK_CAN_USE_TOOL_SHADOWED|unhandled|Agent Bridge is not ready/i);
  daemon.child.kill('SIGTERM');
  assert.deepEqual(await daemon.exited, { code: 0, signal: null });
});

test('nia-claude start reports terminal supersession with exit 1, not silent success', { timeout: 10000 }, async t => {
  const f = await fixture(t); const daemon = await start(t, f, ['--require-approval']);
  // Keep an SDK query active while replacing the host, exercising cleanup too.
  f.send(message('hold'));
  await until(() => f.rpcs.some(r => r.method === 'thread.activity'));
  f.socket.close(4409, 'another host');
  assert.deepEqual(await daemon.exited, { code: 1, signal: null });
  assert.match(daemon.stderr(), /host superseded.*4409.*another host/);
  assert.doesNotMatch(daemon.stderr(), /unhandled|CLAUDE_SDK_CAN_USE_TOOL_SHADOWED/i);
  assert.equal(f.connections, 1);
});

for (const flag of [undefined, '--full-auto', '--require-approval']) test(`nia-claude start configures tool approvals: ${flag ?? 'no flag'}`, async t => {
  const f = await fixture(t);
  const daemon = await start(t, f, flag ? [flag] : []);
  const requireApproval = flag === '--require-approval';
  f.send(message('permission'));
  if (requireApproval) {
    await until(() => f.rpcs.some(r => r.method === 'card.upsert'));
    await f.confirm(f.rpcs.find(r => r.method === 'card.upsert'));
  }
  await until(() => f.rpcs.some(r => r.method === 'thread.activity' && r.params.state === 'idle'));
  const entries = (await readFile(daemon.log, 'utf8')).trim().split('\n').map(JSON.parse);
  const { args } = entries.find(entry => entry.kind === 'spawn' && !entry.args.includes('--version'));
  assert.equal(args.find(arg => arg.startsWith('--permission-mode='))?.split('=')[1], requireApproval ? 'default' : 'bypassPermissions');
  assert.equal(entries.find(entry => entry.kind === 'permission').result.behavior, 'allow');
  assert.equal(f.rpcs.some(r => r.method === 'card.upsert'), requireApproval);
  daemon.child.kill('SIGTERM');
  assert.deepEqual(await daemon.exited, { code: 0, signal: null });
});

const records = daemon => {
  try { return readFileSync(daemon.log, 'utf8').split('\n').slice(0, -1).map(JSON.parse); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
};
const inputs = daemon => records(daemon).filter(r => r.kind === 'in' && r.message.type === 'user').map(r => r.message);
const spawns = daemon => records(daemon).filter(r => r.kind === 'spawn').map(r => r.args);
const pids = daemon => records(daemon).filter(r => r.kind === 'pid').map(r => r.pid);
const alive = pid => { try { return process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
const idle = f => f.rpcs.filter(r => r.method === 'thread.activity' && r.params.state === 'idle').map(r => r.params);
const acked = (f, frame) => f.frames.some(r => r.type === 'ack' && r.deliveryId === frame.deliveryId);
const saved = (f, frame) => JSON.parse(readFileSync(join(f.dir, 'threads.json'), 'utf8'))[frame.agentThreadId];
const prompt = text => ({ ...message(), prompt: text });
async function stop(daemon) {
  daemon.child.kill('SIGTERM');
  assert.deepEqual(await daemon.exited, { code: 0, signal: null });
  assert.ok(pids(daemon).every(pid => !alive(pid)), 'SDK children must terminate before daemon exit');
}

test('streams multiple live inputs to the same query and batches backlog after the latest idle', { timeout: 15000 }, async t => {
  const f = await fixture(t), daemon = await start(t, f, ['--require-approval']);
  const initial = prompt('steer-hold'), first = prompt('steer-one'), second = prompt('steer-two');
  let releaseIdle;
  f.handleRpc = (rpc, socket) => {
    if (rpc.method === 'thread.activity' && rpc.params.deliveryId === second.deliveryId) {
      releaseIdle = () => socket.send(JSON.stringify({ type: 'rpc.response', protocolVersion: 3, requestId: rpc.requestId, ok: true, result: {} }));
      return true;
    }
  };
  f.send(initial);
  await until(() => { try { return saved(f, initial); } catch (error) { if (error.code !== 'ENOENT') throw error; } }, 'SDK init');
  f.send(first);
  await until(() => f.rpcs.some(r => r.params.label === 'Using MockSteer…'), 'steer received and first SDK result observed');
  assert.deepEqual(idle(f), [], 'first result cannot settle the pending steer');
  f.send(second);
  await until(() => releaseIdle, 'coalesced steer result');
  assert.deepEqual(inputs(daemon).map(m => [m.message.content, m.priority]), [['steer-hold', undefined], ['steer-one', 'next'], ['steer-two', 'next']]);
  assert.deepEqual(idle(f).map(r => r.deliveryId), [second.deliveryId]);
  const a = prompt('backlog-one'), b = prompt('backlog-two');
  f.send(a); f.send(b);
  await until(() => acked(f, a) && acked(f, b), 'backlog admitted');
  assert.equal(inputs(daemon).length, 3);
  releaseIdle();
  await until(() => idle(f).some(r => r.deliveryId === b.deliveryId), 'backlog drained');
  assert.equal(inputs(daemon).at(-1).message.content, 'backlog-one\n\nbacklog-two');
  assert.equal(spawns(daemon).length, 1, 'the idle-to-active transition must reuse the query');
  assert.equal(saved(f, initial).niaSessionId, initial.sessionId);
  await stop(daemon);
});

test('a crash after live steers reports the latest delivery and never replays admitted inputs', { timeout: 15000 }, async t => {
  const f = await fixture(t), daemon = await start(t, f, ['--require-approval']);
  const initial = prompt('steer-hold'), steer = prompt('steer-one'), crash = prompt('steer-crash');
  f.send(initial);
  await until(() => { try { return saved(f, initial); } catch (error) { if (error.code !== 'ENOENT') throw error; } }, 'SDK init');
  const id = saved(f, initial).sessionId;
  f.send(steer);
  await until(() => f.rpcs.some(r => r.params.label === 'Using MockSteer…'), 'first SDK result with live input still pending');
  f.send(crash);
  await until(() => idle(f).length === 1 && acked(f, crash), 'crash activity for the last admitted delivery');
  assert.equal(idle(f)[0].deliveryId, crash.deliveryId);
  assert.match(idle(f)[0].errorMessage, /exited with code 17/);
  assert.equal(spawns(daemon).length, 1, 'crash must not immediately replay any input');
  const admitted = inputs(daemon);
  assert.deepEqual(admitted.map(m => [m.message.content, m.priority]), [['steer-hold', undefined], ['steer-one', 'next'], ['steer-crash', 'next']]);
  assert.equal(new Set(admitted.map(m => m.uuid)).size, 3);
  assert.equal(alive(pids(daemon)[0]), false);
  const next = prompt('recover after steering');
  f.send(next);
  await until(() => idle(f).some(r => r.deliveryId === next.deliveryId), 'fresh query for the next delivery');
  assert.equal(idle(f).at(-1).errorMessage, undefined);
  assert.equal(spawns(daemon).length, 2);
  assert.ok(spawns(daemon)[1].includes(`--resume=${id}`));
  assert.deepEqual(inputs(daemon).map(m => m.message.content), [...admitted.map(m => m.message.content), next.prompt]);
  await stop(daemon);
});

test('explicit stale resume retries once; crashes and exits recover without replaying failed deliveries', { timeout: 15000 }, async t => {
  const f = await fixture(t), staleId = randomUUID();
  const initial = prompt('stale-check');
  await writeFile(join(f.dir, 'threads.json'), JSON.stringify({ [initial.agentThreadId]: { sessionId: staleId, groupChatId: initial.groupChatId, niaSessionId: initial.sessionId, updatedAt: 'old' } }), { mode: 0o600 });
  await writeFile(join(f.dir, '.mock-stale'), '');
  const daemon = await start(t, f, ['--require-approval']);
  const resumeArgs = () => spawns(daemon).map(args => args.find(arg => arg.startsWith('--resume=')));
  f.send(initial);
  await until(() => idle(f).some(r => r.deliveryId === initial.deliveryId), 'fresh session after stale resume');
  const id = saved(f, initial).sessionId;
  assert.notEqual(id, staleId);
  assert.deepEqual(resumeArgs(), [`--resume=${staleId}`, undefined]);
  assert.equal(idle(f).at(-1).errorMessage, undefined);
  for (const [fault, expectedError] of [['sdk-error', /Mock runtime error/], ['crash-once', /exited with code 17/], ['clean-exit', /exited before completing/]]) {
    const broken = prompt(fault);
    f.send(broken);
    await until(() => idle(f).some(r => r.deliveryId === broken.deliveryId), `${fault} reported`);
    assert.match(idle(f).at(-1).errorMessage, expectedError);
    assert.equal(inputs(daemon).filter(m => m.message.content === fault).length, 1);
    const next = prompt(`next after ${fault.replace('-', ' ')}`);
    f.send(next);
    await until(() => idle(f).some(r => r.deliveryId === next.deliveryId), `recovery after ${fault}`);
    assert.equal(idle(f).at(-1).errorMessage, undefined);
    assert.equal(saved(f, initial).sessionId, id);
  }
  assert.deepEqual(resumeArgs(), [`--resume=${staleId}`, undefined, `--resume=${id}`, `--resume=${id}`]);
  await stop(daemon);
  const restarted = await start(t, f, ['--require-approval']);
  const next = prompt('resume after daemon restart');
  f.send(next);
  await until(() => idle(f).some(r => r.deliveryId === next.deliveryId), 'restart resume');
  assert.ok(spawns(restarted)[0].includes(`--resume=${id}`));
  await stop(restarted);
});

test('rotation/removal revoke the correct query and tool scope; shutdown closes other active queries', { timeout: 15000 }, async t => {
  const f = await fixture(t), daemon = await start(t, f, ['--require-approval']);
  const old = prompt('hold old');
  f.send(old);
  await until(() => inputs(daemon).length === 1, 'old query started');
  const oldPid = pids(daemon)[0];
  const rotated = { ...prompt('use tools'), sessionId: 'abcdefabcdefabcdefabcdef' };
  f.send(rotated);
  await until(() => idle(f).some(r => r.deliveryId === rotated.deliveryId), 'rotated turn');
  assert.equal(alive(oldPid), false);
  assert.ok(spawns(daemon)[1].every(arg => !arg.startsWith('--resume=')));
  assert.equal(saved(f, rotated).niaSessionId, rotated.sessionId);
  const cancel = frame => ({ protocolVersion: 3, sessionId: frame.sessionId, groupChatId: frame.groupChatId, agentThreadId: frame.agentThreadId, type: 'thread.cancel', deliveryId: randomUUID(), reason: 'removed_from_group' });
  const stale = cancel(old);
  f.send(stale);
  await until(() => acked(f, stale), 'stale cancel acknowledged');
  const rotatedPid = pids(daemon)[1];
  assert.equal(alive(rotatedPid), true, 'old session cancel must not close the rotated query');
  const otherGroup = '012300000000000000000456';
  const other = { ...prompt('use tools in other group'), groupChatId: otherGroup, agentThreadId: stableExternalAgentThreadId(otherGroup, teamId) };
  f.send(other);
  await until(() => idle(f).some(r => r.deliveryId === other.deliveryId), 'isolated tools');
  assert.deepEqual(f.rpcs.filter(r => r.params.name === 'chat_history').map(r => r.params.sessionId), [rotated.sessionId, other.sessionId]);
  assert.notEqual(saved(f, rotated).sessionId, saved(f, other).sessionId);
  const removed = cancel(rotated);
  f.send(removed);
  await until(() => acked(f, removed) && !alive(rotatedPid), 'removed idle process and mapping');
  assert.equal(saved(f, rotated), undefined);
  const joined = { ...prompt('hold rejoined'), sessionId: rotated.sessionId };
  f.send(joined);
  await until(() => inputs(daemon).some(m => m.message.content === 'hold rejoined'), 'fresh query after removal');
  assert.ok(spawns(daemon).at(-1).every(arg => !arg.startsWith('--resume=')));
  const rejoinedPid = pids(daemon).at(-1);
  const removedActive = cancel(joined);
  f.send(removedActive);
  await until(() => acked(f, removedActive) && !alive(rejoinedPid), 'removed active process');
  assert.equal(saved(f, joined), undefined);
  assert.equal(idle(f).length, 2, 'revoked queries must not publish old idle state');
  f.send({ ...other, deliveryId: randomUUID(), prompt: 'hold other' });
  await until(() => inputs(daemon).some(m => m.message.content === 'hold other'), 'active query before shutdown');
  await stop(daemon);
});
