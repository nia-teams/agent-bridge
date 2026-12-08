import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { buildAgentProfile } from '../dist/profile.js';

test('buildAgentProfile embeds runtime agyHome MCP schema path', () => {
  const agyHome = join('/tmp', 'nia-agy', 'home', '.gemini', 'antigravity-cli');
  const profile = buildAgentProfile(agyHome);
  assert.match(profile, /^---\nname: nia\n/);
  assert.ok(profile.includes('server `nia`'));
  assert.ok(profile.includes(`\`${join(agyHome, 'mcp', 'nia', '<tool>.json')}\``));
});
