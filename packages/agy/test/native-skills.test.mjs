import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { session, secondSession, temp } from '../../core/test/helpers.mjs';
import { acceptsNativeSkills, prepareNativeSkills, skillManifest } from '../dist/native-skills.js';

const skills = { managed: ['shared'], local: ['team'] };
const expected = { entries: [{ path: '/managed-skills', include_only: ['shared'] }, { path: '/workspace/skills', include_only: ['team'] }] };

test('uses explicit directory names and never exposes a whole root on an empty list', () => {
  assert.deepEqual(skillManifest(skills, '/workspace'), expected);
  assert.deepEqual(skillManifest({ managed: [], local: ['team'] }, '/workspace'), { entries: expected.entries.slice(1) });
  assert.deepEqual(skillManifest({ managed: [], local: [] }, '/workspace'), { entries: [] });
  for (const bad of [null, {}, { local: 'team', managed: [] }, ...['', '..', '.', 'a/b', 'a\\b', 'a\n', null].map(name => ({ local: [name], managed: [] }))]) {
    assert.throws(() => skillManifest(bad, '/workspace'), /Invalid native skill/);
  }
});

test('keeps installed manifests separate from global config, other sessions and legacy persisted XML', async t => {
  const dir = await temp(t);
  const env = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const before = process.env[env];
  process.env[env] = dir;
  t.after(() => { if (before === undefined) delete process.env[env]; else process.env[env] = before; });
  const state = join(dir, 'state');
  await mkdir(join(state, 'sessions'), { recursive: true });
  assert.equal(acceptsNativeSkills(state, session), true);
  await writeFile(join(state, 'sessions', secondSession), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(acceptsNativeSkills(state, secondSession), false);
  assert.equal(await prepareNativeSkills(state, session, undefined, '/workspace'), undefined);
  assert.equal(await prepareNativeSkills(state, secondSession, undefined, '/workspace'), undefined);
  const { configDir, args } = await prepareNativeSkills(state, session, skills, '/workspace');
  await writeFile(join(state, 'sessions', session), 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  assert.equal(acceptsNativeSkills(state, session), true);
  assert.equal(acceptsNativeSkills(state, secondSession), false);
  assert.equal(join(dir, args[1], args[3]), join(dir, '.gemini', 'antigravity-cli'));
  assert.deepEqual(await prepareNativeSkills(state, session, undefined, '/workspace'), { configDir, args });
  const file = join(configDir, 'skills.json');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), expected);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  await prepareNativeSkills(state, session, { managed: [], local: [] }, '/workspace');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { entries: [] });
  assert.deepEqual(await readdir(configDir), ['skills.json']);
  await assert.rejects(stat(join(dir, '.gemini', 'config')), { code: 'ENOENT' });
  await assert.rejects(prepareNativeSkills(state, '../escape', skills, '/workspace'), /Invalid Bridge session/);
});
