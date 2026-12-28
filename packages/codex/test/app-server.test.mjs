import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { AppServer } from '../dist/app-server.js';
import { temp } from '../../core/test/helpers.mjs';

test('an RPC timeout removes the pending entry immediately and ignores its late reply', { timeout: 8000 }, async t => {
  const cwd = await temp(t);
  await writeFile(join(cwd, 'app-server'), `
    const { createInterface } = require('node:readline');
    const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    let slowId;
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (method === 'initialize') reply(id, {});
      if (method === 'slow') slowId = id;
      if (method === 'probe') {
        reply(slowId, { late: true });
        reply(id, { ok: true });
      }
    });
  `);
  const unexpected = [];
  const app = new AppServer({ binary: process.execPath, args: [], cwd, env: process.env,
    onMessage: message => unexpected.push(message), onExit: error => unexpected.push(error), onError: error => unexpected.push(error),
  });
  t.after(() => app.close());
  await app.start();

  const schedule = t.mock.method(globalThis, 'setTimeout');
  const clear = t.mock.method(globalThis, 'clearTimeout');
  try {
    const timedOut = assert.rejects(app.request('slow', {}, 25), /Codex request timed out: slow/);
    const [{ arguments: [expire], result: timer }] = schedule.mock.calls;
    assert.equal(app.pending.size, 1);
    expire();
    // Cleanup must happen when the timer fires, before Promise reactions run.
    assert.equal(app.pending.size, 0);
    assert.deepEqual(clear.mock.calls.map(call => call.arguments), [[timer]]);
    await timedOut;
  } finally {
    schedule.mock.restore();
    clear.mock.restore();
  }

  assert.deepEqual(await app.request('probe', {}), { ok: true });
  assert.equal(app.pending.size, 0);
  assert.deepEqual(unexpected, []);
});

test('initialize sends package.json version and respondError writes explicit JSON-RPC errors', { timeout: 8000 }, async t => {
  const cwd = await temp(t);
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  await writeFile(join(cwd, 'app-server'), `
    const { createInterface } = require('node:readline');
    const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
    let initParams;
    let triggerId;
    createInterface({ input: process.stdin }).on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        initParams = msg.params;
        send({ id: msg.id, result: {} });
      } else if (msg.method === 'inspect') {
        send({ id: msg.id, result: { initParams } });
      } else if (msg.method === 'triggerRefresh') {
        triggerId = msg.id;
        send({ id: 'srv-1', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized' } });
      } else if (msg.id === 'srv-1') {
        send({ id: triggerId, result: { received: msg } });
      }
    });
  `);
  const app = new AppServer({
    binary: process.execPath, args: [], cwd, env: process.env,
    onMessage: message => {
      if (message.method === 'account/chatgptAuthTokens/refresh' && message.id !== undefined) {
        app.respondError(message.id, -32000, 'No fresher managed ChatGPT auth token available');
      }
    },
    onExit: () => {},
    onError: () => {},
  });
  t.after(() => app.close());
  await app.start();

  const { initParams } = await app.request('inspect', {});
  assert.equal(initParams.clientInfo.version, pkg.version);
  assert.equal(initParams.capabilities.experimentalApi, true);

  const { received } = await app.request('triggerRefresh', {});
  assert.deepEqual(received, {
    jsonrpc: '2.0',
    id: 'srv-1',
    error: { code: -32000, message: 'No fresher managed ChatGPT auth token available' },
  });
});
