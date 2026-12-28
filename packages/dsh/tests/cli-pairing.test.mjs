import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { challengeMessage, registrationMessage } from '@nia-teams/agent-bridge-core';
import { loadCredentials, pairWithNiaTeams } from '../dist/index.js';
import { bridgeFixture, teamId } from './helpers.mjs';

const exec = promisify(execFile);
const binPath = new URL('../bin/nia-dsh.mjs', import.meta.url).pathname;

test('canonical signing strings match byte fixtures', () => {
  assert.equal(registrationMessage('p', 't', 'n', 'u'), 'nia-agent-bridge-register-v1\np\nt\nn\nu');
  assert.equal(
    challengeMessage({ challengeId: 'c', teamId: 't', keyGeneration: 3, nonce: 'n' }),
    'nia-agent-bridge-auth-v1\nc\nt\n3\nn',
  );
});

test('pair uses proof-of-possession and persists private key locally with 600/700 modes', async t => {
  const f = await bridgeFixture(t, { saveCredentials: false });
  let shown;
  const result = await pairWithNiaTeams({
    serverUrl: f.url,
    configDir: f.dir,
    hostLabel: 'my host',
    pollIntervalMs: 1,
    onPairing: info => {
      shown = info;
    },
  });
  assert.equal(shown.pairingCode, 'A1B2C3D4');
  assert.match(shown.verificationUrl, /agent-pair\/A1B2C3D4/);
  assert.equal(result.teamId, teamId);
  assert.equal(result.hostLabel, 'my host');
  assert.deepEqual(await loadCredentials(f.dir), result);
  assert.equal((await stat(`${f.dir}/credentials.json`)).mode & 0o777, 0o600);
  assert.equal((await stat(f.dir)).mode & 0o777, 0o700);
  assert.ok(f.requests.every(request => !JSON.stringify(request).includes('PRIVATE KEY')));

  await chmod(`${f.dir}/credentials.json`, 0o644);
  await assert.rejects(loadCredentials(f.dir), /private file/);
});

test('CLI pair and status exercise challenge/token auth via Ed25519TokenRefresher without printing secrets', async t => {
  const f = await bridgeFixture(t, { saveCredentials: false });
  const paired = await exec(process.execPath, [
    binPath,
    'pair',
    '--server-url',
    f.url,
    '--config-dir',
    f.dir,
    '--label',
    'cli test',
    '--timeout-ms',
    '5000',
  ]);
  assert.match(paired.stdout, /A1B2C3D4/);
  assert.match(paired.stdout, /Paired: Helper/);
  assert.doesNotMatch(paired.stdout, /PRIVATE KEY/);

  f.credentials = JSON.parse(await readFile(`${f.dir}/credentials.json`, 'utf8'));
  const status = await exec(process.execPath, [binPath, 'status', '--config-dir', f.dir]);
  assert.match(status.stdout, /Challenge\/token authentication: OK/);
  assert.doesNotMatch(status.stdout, /bridge-bearer-token-1|PRIVATE KEY/);
  assert.equal((await stat(`${f.dir}/token`)).mode & 0o777, 0o600);
});

test('CLI connect prints terminal QR and reuses credentials with --group-link', async t => {
  const f = await bridgeFixture(t, { saveCredentials: false });
  const groupToken = `${'a'.repeat(24)}.${'b'.repeat(24)}`;
  const common = [
    'connect',
    '--server-url',
    f.url,
    '--config-dir',
    f.dir,
    '--label',
    'test-host',
    '--no-browser',
    '--no-start',
  ];
  const first = await exec(process.execPath, [binPath, ...common]);
  assert.ok(first.stdout.includes('Agent: DeepSeek Harness (@external-helper)'));
  assert.match(first.stdout, /[█▀▄]/);
  assert.match(first.stdout, /Scan this QR code with WeChat:/);
  assert.doesNotMatch(first.stdout, /dsh web/);

  f.credentials = JSON.parse(await readFile(`${f.dir}/credentials.json`, 'utf8'));
  const second = await exec(process.execPath, [binPath, ...common, '--group-link', `${f.url}/join/${groupToken}`]);
  assert.doesNotMatch(second.stdout, /Scan this QR code with WeChat:|[█▀▄]/);
  assert.match(second.stdout, /GroupChat: Local Chat/);
});

test('expired and timed-out pairing fail without replacing saved credentials', async t => {
  const f = await bridgeFixture(t);
  const before = await loadCredentials(f.dir);
  f.pairStatus = 'expired';
  await assert.rejects(pairWithNiaTeams({ serverUrl: f.url, configDir: f.dir }), /expired/);
  f.pairStatus = 'pending';
  await assert.rejects(pairWithNiaTeams({ serverUrl: f.url, configDir: f.dir, timeoutMs: 50, pollIntervalMs: 5 }));
  assert.deepEqual(await loadCredentials(f.dir), before);
});
