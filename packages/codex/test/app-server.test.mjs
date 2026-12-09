import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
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
