import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { isInsideClaudePluginData } from '../src/paths.mjs';
import { composeEnvironment } from '../src/shim-runtime.mjs';
import { doctorResult, installResult } from '../src/commands.mjs';
import { makeTree, SCHEMA_FROM } from './helpers.mjs';

test('isInsideClaudePluginData detects nested plugin data paths on POSIX and Windows', () => {
  const home = 'C:\\Users\\alice';
  const ctx = { homedir: home, platform: 'win32', env: {}, cwd: home };
  assert.equal(isInsideClaudePluginData('C:\\Users\\alice\\.claude\\plugins\\data', ctx), true);
  assert.equal(
    isInsideClaudePluginData('c:/users/alice/.claude/plugins/data/camoufox-cloakbrowser-mcp', ctx),
    true,
  );
  assert.equal(isInsideClaudePluginData('C:\\Users\\alice\\.secret-agent-browser-mcps', ctx), false);
  assert.equal(isInsideClaudePluginData('C:\\Users\\alice\\.claude\\plugins\\data2', ctx), false);
});

test('installResult refuses a data root inside ~/.claude/plugins/data unless opted in', async () => {
  const tree = await makeTree('codex', 'user');
  const collisionRoot = join(tree.home, '.claude', 'plugins', 'data', 'camoufox-cloakbrowser-mcp');
  await assert.rejects(
    () =>
      installResult(
        { harness: 'codex', from: SCHEMA_FROM, dataRoot: collisionRoot, dryRun: true },
        { homedir: tree.home, platform: process.platform, env: { ...tree.env }, cwd: tree.cwd },
      ),
    (error) => error?.kind === 'claude-plugin-data-collision',
  );
  const optedIn = await installResult(
    {
      harness: 'codex',
      from: SCHEMA_FROM,
      dataRoot: collisionRoot,
      dryRun: true,
      allowClaudePluginData: true,
    },
    { homedir: tree.home, platform: process.platform, env: { ...tree.env }, cwd: tree.cwd },
  );
  assert.equal(optedIn.ok, true);
});

test('composeEnvironment strips ambient CLAUDE_PLUGIN_DATA so shims stay isolated', async () => {
  const tree = await makeTree('codex', 'user');
  await installResult(
    { harness: 'codex', from: SCHEMA_FROM, dataRoot: tree.dataRoot },
    { homedir: tree.home, platform: process.platform, env: { ...tree.env }, cwd: tree.cwd },
  );
  const composed = await composeEnvironment({
    dataRoot: tree.dataRoot,
    harness: 'codex',
    entry: 'cloakbrowser',
    env: {
      ...tree.env,
      CLAUDE_PLUGIN_DATA: join(tree.home, '.claude', 'plugins', 'data', 'camoufox-cloakbrowser-mcp'),
    },
    cwd: tree.cwd,
  });
  assert.equal(composed.env.STEALTH_DATA_DIR, tree.dataRoot);
  assert.equal(Object.hasOwn(composed.env, 'CLAUDE_PLUGIN_DATA'), false);
});

test('doctor flags a data root inside ~/.claude/plugins/data as an isolation warning', async () => {
  const tree = await makeTree('codex', 'user');
  const collisionRoot = join(tree.home, '.claude', 'plugins', 'data', 'camoufox-cloakbrowser-mcp');
  const res = await doctorResult(
    { harnesses: ['codex'], from: SCHEMA_FROM, dataRoot: collisionRoot, static: true },
    { homedir: tree.home, platform: process.platform, env: { ...tree.env }, cwd: tree.project ?? tree.home },
  );
  const check = res.payload.checks.find((c) => c.name === 'isolation');
  assert.equal(check?.status, 'warning');
});
