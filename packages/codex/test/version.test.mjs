import assert from 'node:assert/strict';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveNativeCodexBinary } from '../dist/version.js';
import { temp } from '../../core/test/helpers.mjs';

test('resolveNativeCodexBinary resolves @openai/codex bin/codex.js to native Windows codex.exe (x64 & arm64)', async t => {
  const root = await temp(t);
  const codexJs = join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const x64PkgDir = join(root, 'node_modules', '@openai', 'codex-win32-x64');
  const x64Exe = join(x64PkgDir, 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  const arm64PkgDir = join(root, 'node_modules', '@openai', 'codex-win32-arm64');
  const arm64Exe = join(arm64PkgDir, 'vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe');

  await mkdir(join(root, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
  await mkdir(join(x64PkgDir, 'vendor', 'x86_64-pc-windows-msvc', 'bin'), { recursive: true });
  await mkdir(join(arm64PkgDir, 'vendor', 'aarch64-pc-windows-msvc', 'bin'), { recursive: true });
  await writeFile(codexJs, '// mock codex.js\n');
  await writeFile(join(x64PkgDir, 'package.json'), JSON.stringify({ name: '@openai/codex-win32-x64' }));
  await writeFile(x64Exe, 'MZ');
  await writeFile(join(arm64PkgDir, 'package.json'), JSON.stringify({ name: '@openai/codex-win32-arm64' }));
  await writeFile(arm64Exe, 'MZ');

  assert.equal(await resolveNativeCodexBinary(codexJs, { platform: 'win32', arch: 'x64' }), await realpath(x64Exe));
  assert.equal(await resolveNativeCodexBinary(codexJs, { platform: 'win32', arch: 'arm64' }), await realpath(arm64Exe));
  assert.equal(await resolveNativeCodexBinary(codexJs, { platform: 'darwin', arch: 'arm64' }), codexJs);
  assert.equal(await resolveNativeCodexBinary(codexJs, { platform: 'linux', arch: 'x64' }), codexJs);
  assert.equal(await resolveNativeCodexBinary(x64Exe, { platform: 'win32', arch: 'x64' }), x64Exe);
});

test('resolveNativeCodexBinary supports legacy vendor/<triple>/codex/codex.exe layout and .cmd fallbacks', async t => {
  const root = await temp(t);
  const codexCmd = join(root, 'codex.cmd');
  const codexJs = join(root, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const legacyExe = join(root, 'node_modules', '@openai', 'codex', 'vendor', 'x86_64-pc-windows-msvc', 'codex', 'codex.exe');

  await mkdir(join(root, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
  await mkdir(join(root, 'node_modules', '@openai', 'codex', 'vendor', 'x86_64-pc-windows-msvc', 'codex'), { recursive: true });
  await writeFile(codexCmd, '@echo off\r\n');
  await writeFile(codexJs, '// mock codex.js\n');
  await writeFile(legacyExe, 'MZ');

  // From .cmd with sibling node_modules/@openai/codex -> native legacy codex.exe
  assert.equal(await resolveNativeCodexBinary(codexCmd, { platform: 'win32', arch: 'x64' }), await realpath(legacyExe));

  // Sibling codex.exe next to codex.cmd takes priority directly
  const siblingExe = join(root, 'codex.exe');
  await writeFile(siblingExe, 'MZ');
  assert.equal(await resolveNativeCodexBinary(codexCmd, { platform: 'win32', arch: 'x64' }), await realpath(siblingExe));

  // When native exe is absent, .cmd falls back to sibling bin/codex.js to avoid cmd.exe
  const jsOnlyDir = await temp(t);
  const jsOnlyCmd = join(jsOnlyDir, 'codex.cmd');
  const jsOnlyEntry = join(jsOnlyDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  await mkdir(join(jsOnlyDir, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
  await writeFile(jsOnlyCmd, '@echo off\r\n');
  await writeFile(jsOnlyEntry, '// mock codex.js\n');
  assert.equal(await resolveNativeCodexBinary(jsOnlyCmd, { platform: 'win32', arch: 'x64' }), await realpath(jsOnlyEntry));
});
