import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  envForHome,
  fixtureFor,
  INSTALLER_ROOT,
  invoke,
  makeTree,
  SCHEMA_FROM,
  snapshotTree,
} from './helpers.mjs';

const bundle = JSON.parse(await readFile(join(INSTALLER_ROOT, 'dist', 'bundle.json'), 'utf8'));

test('one root update selects the same verified bundle for two harnesses without rewriting settings or profiles', async () => {
  const tree = await makeTree('antigravity', 'user');
  const codexConfig = join(tree.home, '.codex', 'config.toml');
  await mkdir(dirname(codexConfig), { recursive: true });
  await writeFile(codexConfig, await fixtureFor('toml'));
  // Model an older generation using the universal tree with a fixture version.
  // This checks runtime selection without starting a broker or opening a profile.
  const priorTree = join(tree.root, 'prior-tree');
  await cp(SCHEMA_FROM, priorTree, { recursive: true });
  const manifestPath = join(priorTree, '.claude-plugin', 'plugin.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const priorVersion = '0.0.1';
  await writeFile(manifestPath, JSON.stringify({ ...manifest, version: priorVersion }));

  const common = ['--data-root', tree.dataRoot, '--json'];
  const harnesses = ['antigravity', 'codex'];
  for (const harness of harnesses) {
    const result = await invoke(
      [
        'install',
        harness,
        '--name',
        'camoufox',
        '--engine',
        'camoufox',
        '--config',
        'password_manager=true',
        '--from',
        priorTree,
        ...common,
      ],
      tree,
    );
    assert.equal(result.code, 0, result.out);
  }
  const { composeEnvironment } = await import(
    pathToFileURL(join(tree.dataRoot, 'bin', 'shim-runtime.mjs')).href
  );
  const compose = (harness) =>
    composeEnvironment({
      dataRoot: tree.dataRoot,
      harness,
      entry: 'camoufox',
      cwd: tree.project,
      env: envForHome(tree, { STEALTH_DATA_DIR: tree.dataRoot, STEALTH_ENGINE: 'camoufox' }),
    });
  for (const harness of harnesses) assert.equal((await compose(harness)).current.pluginVersion, priorVersion);
  const configs = await snapshotTree(tree.home);
  const profiles = await snapshotTree(join(tree.dataRoot, 'profiles'));
  const settings = await snapshotTree(join(tree.dataRoot, 'settings.d'));

  const check = await invoke(['update', '--check', ...common], tree);
  assert.equal(check.code, 0, check.out);
  assert.equal(check.jsonLines[0].available.pluginVersion, bundle.pluginVersion);
  assert.deepEqual(check.jsonLines[0].writes, []);
  const update = await invoke(['update', ...common], tree);
  assert.equal(update.code, 0, update.out);
  assert.equal(update.jsonLines[0].verification.ok, true);
  assert.deepEqual(update.jsonLines[0].enginesRemoved, []);
  assert.deepEqual(await snapshotTree(tree.home), configs);
  assert.deepEqual(await snapshotTree(join(tree.dataRoot, 'profiles')), profiles);
  assert.deepEqual(await snapshotTree(join(tree.dataRoot, 'settings.d')), settings);
  for (const harness of harnesses) {
    const next = await compose(harness);
    assert.equal(next.current.pluginVersion, bundle.pluginVersion);
    assert.equal(next.brokerPath, join(tree.dataRoot, 'engine', bundle.pluginVersion, 'broker.mjs'));
    assert.equal(next.env.STEALTH_ENGINE, 'camoufox');
    assert.equal(next.env.STEALTH_PASSWORD_MANAGER, 'true');
    assert.equal(next.env.STEALTH_HARNESS, harness);
  }
});
