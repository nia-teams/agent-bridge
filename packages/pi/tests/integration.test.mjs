import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPiRunner } from '../dist/index.js';
import { agentThreadId, contract, message, sessionId, until } from '../../core/tests/helpers.mjs';
import { sessionIntegrationSetup } from '../../../tests/sdk-integration-suite.mjs';

const setup = sessionIntegrationSetup('Pi', options => createPiRunner({ configDir: options.cwd, ...options }), 'piBin', 'pi.approval', {
  executable: fileURLToPath(new URL('./mock-pi.mjs', import.meta.url)), model: 'mock-model', provider: 'mock-provider', thinking: 'high',
});
const frameFor = prompt => ({ ...message(prompt), prompt });
const idle = (f, frame) => f.rpcs.find(r => r.method === 'thread.activity' && r.params.deliveryId === frame.deliveryId && r.params.state === 'idle');
const entries = async f => (await readFile(join(f.dir, 'mock-pi.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
const saved = async f => JSON.parse(await readFile(join(f.dir, 'threads.json'), 'utf8'))[agentThreadId].sessionId;
async function turn(f, content) {
  const frame = frameFor(content);
  f.send(frame);
  await until(() => idle(f, frame), `idle after ${content}`, 10000);
  return idle(f, frame).params;
}

const launches = async f => (await entries(f)).filter(e => e.type === 'start');
const waitForTool = (f, label) => until(() => f.rpcs.some(r => r.params.label === label), label);
const cancel = (host, frame, reason) => host.cancel({ ...frame, type: 'thread.cancel', reason });

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}
async function assertCleaned(start) {
  await until(() => !alive(start.pid), `Pi child ${start.pid} exit`, 10000);
  const path = dirname(start.flags['--append-system-prompt']);
  // Cleanup follows child reaping, which can occur one event-loop turn earlier.
  const deadline = Date.now() + 4000;
  while (await stat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) {
    assert.ok(Date.now() < deadline, `Pi prompt directory not removed: ${path}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await assert.rejects(fetch(start.endpoint));
}

async function idleTool(start) {
  const response = await fetch(start.endpoint, { method: 'POST', headers: {
    Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', Authorization: `Bearer ${start.token}`,
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: { content: 'Idle leak' } } }) });
  assert.equal(response.status, 200);
  return (await response.json()).result;
}

test('Pi reports bash, find, and tool_search as live activity', async t => {
  const { f, host } = await setup(t);
  for (const [tool, label] of [['bash', 'pwd'], ['find', 'Searching files · *.ts…'], ['tool_search', 'Searching tools…']]) {
    host.message(frameFor(`preview ${tool}`));
    await waitForTool(f, label);
    const finish = frameFor('complete steer');
    host.message(finish);
    await until(() => idle(f, finish), `idle after ${tool}`);
  }
});

test('Pi publishes without replacing parallel bash activity', async t => {
  const { f, host } = await setup(t);
  host.message(frameFor('publish beside bash'));
  const activity = () => f.rpcs.filter(r => r.method === 'thread.activity');
  await until(() => activity().filter(r => r.params.label === 'echo job 4').length === 2, 'bash label reapplied after publication');
  const send = f.rpcs.findIndex(r => r.params.name === 'send_message');
  assert.ok(send >= 0);
  assert.equal(f.rpcs[send].params.arguments.content, 'Pi parallel update');
  assert.equal(activity()[0].params.label, 'Thinking…');
  assert.ok(activity().slice(1).every(r => /^echo job [1-4]$/.test(r.params.label)));
  assert.equal(f.rpcs.slice(send + 1).find(r => r.method === 'thread.activity').params.label, 'echo job 4');
  const finish = frameFor('complete steer');
  host.message(finish);
  await until(() => idle(f, finish));
});

test('PiRunner passes only deferred contract tool names in the child environment', async t => {
  const { f } = await setup(t, {}, f => {
    f.readyOverrides = { tools: [contract.tools[0], { ...contract.tools[1], deferLoading: true }] };
  });
  assert.equal((await turn(f, 'use tools')).errorMessage, undefined);
  const [start] = await launches(f);
  assert.deepEqual(JSON.parse(start.deferredTools), ['chat_history']);
  assert.deepEqual(f.rpcs.filter(r => r.method === 'tool.call').map(r => r.params.name), ['chat_history', 'send_message']);
});

test('Pi reuses its GroupChat child across idle turns and rebinds tools to the current context', async t => {
  const { f, host, contexts, errors } = await setup(t);
  await turn(f, 'fresh');
  const original = await saved(f);
  const [start] = await launches(f);
  assert.ok(alive(start.pid));
  assert.equal(start.deferredTools, undefined);
  assert.equal(await readFile(start.flags['--append-system-prompt'], 'utf8'), contract.systemPrompt);
  assert.deepEqual(await idleTool(start), { isError: true, content: [{ type: 'text', text: 'Error: No active Pi turn' }] });
  const reminder = frameFor('use tools');
  f.send(reminder);
  await until(() => idle(f, reminder), 'reminder idle', 10000);
  assert.equal(contexts[1].resume, original);
  assert.equal(contexts[1].prompt, reminder.prompt);
  assert.equal(await saved(f), original);
  const toolCalls = f.rpcs.filter(r => r.method === 'tool.call');
  assert.deepEqual(toolCalls.map(r => [r.params.sessionId, r.params.name, r.params.arguments]), [
    [sessionId, 'chat_history', { limit: 2 }], [sessionId, 'send_message', { content: 'Pi interim' }],
  ]);
  assert.ok(f.rpcs.indexOf(toolCalls.at(-1)) < f.rpcs.indexOf(idle(f, reminder)));
  assert.deepEqual(await launches(f), [start]);
  assert.equal(start.flags['--model'], 'mock-model');
  assert.equal(start.flags['--provider'], 'mock-provider');
  assert.equal(start.flags['--thinking'], 'high');
  assert.deepEqual(errors, []);
  await host.close();
  await assertCleaned(start);
});

test('Pi resumes from disk after an idle exit and replaces missing or unloadable files before prompting', async t => {
  const { f, errors } = await setup(t);
  await turn(f, 'fresh');
  const original = await saved(f);
  const [first] = await launches(f);
  process.kill(first.pid, 'SIGKILL');
  await assertCleaned(first);
  await turn(f, 'resume');
  assert.equal(await saved(f), original);
  const resumed = (await launches(f)).at(-1);
  process.kill(resumed.pid, 'SIGKILL');
  await assertCleaned(resumed);
  await unlink(original);
  await turn(f, 'missing fallback');
  const replacement = await saved(f);
  assert.notEqual(replacement, original);
  const beforeCorruption = (await launches(f)).at(-1);
  process.kill(beforeCorruption.pid, 'SIGKILL');
  await assertCleaned(beforeCorruption);
  await writeFile(replacement, 'unloadable');
  await turn(f, 'unloadable fallback');
  assert.notEqual(await saved(f), replacement);
  assert.deepEqual((await launches(f)).map(e => e.flags['--session']), [undefined, original, undefined, replacement, undefined]);
  assert.equal((await entries(f)).filter(e => e.type === 'prompt').length, 4);
  assert.deepEqual(errors, []);
});

for (const mode of ['hold', 'legacy steer']) test(`Pi admits multiple ${mode === 'hold' ? 'modern' : 'legacy'} steers and completes the latest delivery`, async t => {
  const { f, host, contexts, errors } = await setup(t);
  const frames = [mode, ...(mode === 'hold' ? ['handle steer'] : []), 'consume steer', 'complete steer'].map(frameFor);
  host.message(frames[0]);
  await waitForTool(f, 'Reading file · pending.md…');
  for (const frame of frames.slice(1)) host.message(frame);
  await until(() => idle(f, frames.at(-1)), 'steered turn idle');
  assert.equal(contexts.length, 1);
  assert.equal((await launches(f)).length, 1);
  assert.deepEqual((await entries(f)).filter(e => ['prompt', 'steer'].includes(e.type)).map(e => [e.type, e.message]),
    frames.map((frame, index) => [index === 0 ? 'prompt' : 'steer', frame.prompt]));
  assert.deepEqual(f.rpcs.filter(r => r.params.name === 'send_message').map(r => r.params.arguments.content), ['Pi consumed steering input']);
  assert.ok(frames.slice(0, -1).every(frame => !idle(f, frame)));
  assert.deepEqual(errors, []);
});

test('Pi declines during startup and after agent_end so SessionHost batches the next turn', async t => {
  const { f, host, contexts, errors } = await setup(t);
  const [first, second, third] = ['fast', 'startup 1', 'startup 2'].map(frameFor);
  host.message(first); host.message(second); host.message(third);
  await until(() => idle(f, third), 'startup batch idle');
  assert.ok(idle(f, first)); assert.equal(idle(f, second), undefined);
  const [fourth, fifth, sixth] = ['modern delayed', 'finishing 1', 'finishing 2'].map(frameFor);
  host.message(fourth);
  await waitForTool(f, 'Finalizing the update…');
  host.message(fifth); host.message(sixth);
  await until(() => idle(f, sixth), 'finishing batch idle');
  assert.ok(idle(f, fourth)); assert.equal(idle(f, fifth), undefined);
  assert.deepEqual(contexts.map(c => c.prompt), ['fast', 'startup 1\n\nstartup 2', 'modern delayed', 'finishing 1\n\nfinishing 2']);
  assert.equal((await launches(f)).length, 1);
  assert.deepEqual((await entries(f)).filter(e => e.type === 'steer'), []);
  assert.deepEqual(errors, []);
});

test('Pi drains explicitly rejected steers and unsent suffix in order before reporting idle', async t => {
  const { f, host, contexts, errors } = await setup(t);
  const [first, raced, pending, next] = ['steer race', 'fallback with tools', 'unsent suffix', 'next host turn'].map(frameFor);
  host.message(first);
  await waitForTool(f, 'Reading file · pending.md…');
  host.message(raced); host.message(pending);
  await waitForTool(f, 'Finalizing the update…');
  host.message(next);
  await until(() => idle(f, next), 'next host turn idle');
  assert.equal(contexts.length, 2);
  assert.equal((await launches(f)).length, 1);
  assert.deepEqual((await entries(f)).filter(e => ['prompt', 'steer'].includes(e.type)).map(e => [e.type, e.message]), [
    ['prompt', first.prompt], ['steer', raced.prompt], ['prompt', raced.prompt], ['prompt', pending.prompt], ['prompt', next.prompt],
  ]);
  assert.ok(!idle(f, first) && !idle(f, raced));
  assert.equal(idle(f, pending).params.errorMessage, undefined);
  assert.ok(f.rpcs.indexOf(f.rpcs.find(r => r.params.name === 'send_message')) < f.rpcs.indexOf(idle(f, pending)));
  assert.deepEqual(errors, []);
});

for (const [mode, steer, diagnostic] of [
  ['hold', 'steered crash', /Pi RPC exited \(4\)/],
  ['stranded steer', 'stranded', /unconsumed queued input/],
  ['handled stranded steer', 'stranded', /unconsumed queued input/],
  ['legacy stranded steer', 'stranded', /unconsumed queued input/],
  ['invalid steer', 'invalid', /Invalid Pi RPC steer disposition/],
]) test(`Pi reports ${mode === 'hold' ? 'a crash after steering' : mode} without replay and recovers on the next turn`, async t => {
  const { f, host, errors } = await setup(t);
  const first = frameFor(mode), second = frameFor(steer);
  host.message(first);
  await waitForTool(f, 'Reading file · pending.md…');
  const [start] = await launches(f);
  if (mode === 'hold') host.message(frameFor('consume steer'));
  host.message(second);
  await until(() => idle(f, second), 'latest admitted delivery error');
  assert.match(idle(f, second).params.errorMessage, diagnostic);
  assert.equal(idle(f, first), undefined);
  await assertCleaned(start);
  assert.equal((await turn(f, 'recover')).errorMessage, undefined);
  assert.deepEqual((await launches(f)).map(e => e.flags['--session']), [undefined, start.sessionFile]);
  assert.deepEqual((await entries(f)).filter(e => e.type === 'prompt').map(e => e.message), [mode, 'recover']);
  assert.deepEqual((await entries(f)).filter(e => e.type === 'steer').map(e => e.message), mode === 'hold' ? ['consume steer', steer] : [steer]);
  assert.equal(errors.length, 1);
});

for (const lifecycle of ['removed_from_group', 'rotation', 'shutdown']) test(`Pi releases a session on ${lifecycle}`, async t => {
  const { f, host, errors } = await setup(t);
  const first = frameFor(lifecycle === 'rotation' ? 'hold' : 'fresh');
  host.message(first);
  if (lifecycle === 'rotation') await waitForTool(f, 'Reading file · pending.md…');
  else await until(() => idle(f, first), 'idle before revocation');
  const [start] = await launches(f);
  assert.ok(alive(start.pid));
  assert.equal(start.deferredTools, undefined);
  if (lifecycle === 'shutdown') await host.close();
  else if (lifecycle === 'removed_from_group') await cancel(host, first, lifecycle);
  else {
    const rotated = { ...frameFor('rotated'), sessionId: 'abcdefabcdefabcdefabcdef' };
    host.message(rotated);
    await until(() => idle(f, rotated), 'rotated turn idle');
    assert.notEqual(await saved(f), start.sessionFile);
    assert.equal((await launches(f))[1].flags['--session'], undefined);
  }
  await assertCleaned(start);
  if (lifecycle === 'removed_from_group') {
    await turn(f, 'rejoined');
    assert.notEqual(await saved(f), start.sessionFile);
    assert.equal((await launches(f))[1].flags['--session'], undefined);
  }
  assert.deepEqual(errors, []);
});

test('Pi handles early settlement, handled prompts, dialog cancellation and failure without replay', async t => {
  const { f, errors } = await setup(t);
  for (const prompt of ['fast', 'handled', 'dialogs']) assert.equal((await turn(f, prompt)).errorMessage, undefined);
  for (const [prompt, expected] of [['fail', /mock prompt rejected/], ['exit', /Pi RPC exited/], ['model error', /mock provider failed/], ['invalid disposition', /Invalid Pi RPC prompt disposition/]]) {
    assert.match((await turn(f, prompt)).errorMessage, expected);
  }
  const logs = await entries(f);
  assert.equal(logs.filter(e => e.type === 'dialog').length, 4);
  assert.equal(logs.filter(e => e.type === 'prompt').length, 7);
  assert.equal(errors.length, 4);
  assert.ok(!f.rpcs.some(r => r.method === 'card.upsert' || r.method === 'tool.call'));
});

for (const behavior of ['hold', 'hang']) test(`Pi sends abort and releases the turn (${behavior})`, async t => {
  const { f, host, errors } = await setup(t);
  const frame = { ...message(behavior), prompt: behavior };
  f.send(frame);
  await until(() => f.rpcs.some(r => r.params.label === 'Reading file · pending.md…'), 'Pi tool activity', 10000);
  host.cancel({ ...frame, type: 'thread.cancel', reason: 'user_aborted' });
  await turn(f, 'after cancel');
  const logged = (await entries(f)).filter(e => e.type === 'abort');
  assert.equal(logged.length, 1);
  assert.match(logged[0].id, /^[\da-f-]+$/);
  assert.deepEqual(errors, []);
});


test('new Pi RPC never treats an idle agent_end as settled', async t => {
  const { f, errors } = await setup(t);
  const result = await turn(f, 'modern delayed');
  assert.equal(result.errorMessage, undefined);
  assert.deepEqual(f.rpcs.filter(r => r.params.name === 'send_message').map(r => r.params.arguments.content), ['Pi settled only after follow-up']);
  assert.equal((await entries(f)).filter(e => e.type === 'state').length, 1, 'only startup needs get_state');
  assert.deepEqual(errors, []);
});

test('legacy Pi RPC drains busy state, retries and overflow compaction before reporting idle', async t => {
  const { f, errors } = await setup(t);
  for (const prompt of ['legacy delayed', 'legacy normal', 'legacy retry', 'legacy compaction']) {
    assert.equal((await turn(f, prompt)).errorMessage, undefined, prompt);
  }
  assert.match((await turn(f, 'legacy error')).errorMessage, /legacy provider failed/);
  const logs = await entries(f);
  assert.deepEqual(logs.filter(e => e.type === 'legacy drained').map(e => e.message), ['legacy delayed', 'legacy normal', 'legacy retry', 'legacy compaction', 'legacy error']);
  assert.ok(logs.some(e => e.type === 'state' && e.streaming));
  assert.ok(logs.some(e => e.type === 'state' && !e.streaming && e.queued));
  assert.deepEqual(f.rpcs.filter(r => r.params.name === 'send_message').map(r => r.params.arguments.content), ['Pi delayed run completed', 'Pi retry completed', 'Pi compaction recovery completed']);
  assert.equal(errors.length, 1);
});

for (const mode of ['cold', 'warm', 'native-tool', 'assistant-tool', 'fresh', 'auth']) test(`Pi overflow recovery: ${mode}`, async t => {
  const { f, contexts, errors } = await setup(t, {}, mode === 'cold' ? async f => {
    const sessionId = join(f.dir, 'old.jsonl');
    await writeFile(sessionId, 'mock session');
    await writeFile(join(f.dir, 'threads.json'), JSON.stringify({ [agentThreadId]: {
      sessionId, groupChatId: message().groupChatId, updatedAt: new Date().toISOString(),
    } }), { mode: 0o600 });
  } : undefined);
  if (mode !== 'cold' && mode !== 'fresh') await turn(f, 'seed');
  const old = mode === 'fresh' ? undefined : await saved(f);
  const retry = mode === 'cold' || mode === 'warm';
  const idle = await turn(f, `overflow ${mode === 'fresh' ? 'always' : mode}`);
  assert.deepEqual(contexts.filter(c => c.deliveryId === idle.deliveryId).map(c => c.resume), retry ? [old, undefined] : [old]);
  assert.equal(errors.length, retry ? 0 : 1);
  const runs = await launches(f);
  assert.equal(runs.length, retry ? 2 : 1);
  if (retry) {
    assert.equal(runs[1].flags['--session'], undefined);
    assert.notEqual(await saved(f), old);
    await assertCleaned(runs[0]);
  } else if (old) assert.equal(await saved(f), old);
});
