import assert from 'node:assert/strict';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { executableCommand, findExecutable } from '../dist/index.js';
import { temp } from './helpers.mjs';

test('findExecutable unwraps Windows .cmd shims using %dp0%, %~dp0, and %ENV_VAR% while skipping node.exe and cmd.exe', async t => {
  const dir = await temp(t);
  const binDir = join(dir, 'bin');
  const pkgBin = join(dir, 'bin', 'node_modules', '@openai', 'codex', 'bin');
  const pnpmRoot = join(dir, 'pnpm-home');
  const pnpmBin = join(pnpmRoot, 'global', '5', 'node_modules', '@openai', 'codex', 'bin');
  await mkdir(pkgBin, { recursive: true });
  await mkdir(pnpmBin, { recursive: true });
  await writeFile(join(binDir, 'node.exe'), '');
  await writeFile(join(binDir, 'cmd.exe'), '');
  const npmTarget = join(pkgBin, 'codex.js');
  await writeFile(npmTarget, 'console.log("ok");\n');
  const pnpmTarget = join(pnpmBin, 'codex.js');
  await writeFile(pnpmTarget, 'console.log("ok");\n');

  const npmCmd = join(binDir, 'codex-npm.cmd');
  await writeFile(npmCmd, [
    '@ECHO off',
    '"%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  ].join('\r\n'));
  assert.equal(await findExecutable('codex-npm', npmCmd, [], 'win32'), await realpath(npmTarget));

  const pnpmCmd = join(binDir, 'codex-pnpm.cmd');
  await writeFile(pnpmCmd, [
    '@ECHO off',
    '"%dp0%\\cmd.exe" /c echo ignore',
    '"%NIA_TEST_PNPM_HOME%\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  ].join('\r\n'));
  const prevEnv = process.env.NIA_TEST_PNPM_HOME;
  process.env.NIA_TEST_PNPM_HOME = pnpmRoot;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.NIA_TEST_PNPM_HOME;
    else process.env.NIA_TEST_PNPM_HOME = prevEnv;
  });
  assert.equal(await findExecutable('codex-pnpm', pnpmCmd, [], 'win32'), await realpath(pnpmTarget));
});

test('executableCommand runs .exe and .js directly on Windows and rejects quoted args on raw .cmd', () => {
  const quotedArgs = ['app-server', '-c', 'mcp_servers.nia={command="C:\\\\Program Files\\\\nodejs\\\\node.exe",args=["mcp.js"]}'];
  const exeCmd = executableCommand('C:\\codex\\codex.exe', quotedArgs, 'win32');
  assert.equal(exeCmd.file, 'C:\\codex\\codex.exe');
  assert.deepEqual(exeCmd.args, quotedArgs);

  const jsCmd = executableCommand('C:\\codex\\codex.js', quotedArgs, 'win32');
  assert.equal(jsCmd.file, process.execPath);
  assert.deepEqual(jsCmd.args, ['C:\\codex\\codex.js', ...quotedArgs]);

  assert.throws(
    () => executableCommand('C:\\codex\\codex.cmd', quotedArgs, 'win32'),
    /Unsafe batch argument/,
  );
});
