import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { CLI_VERSION } from '../src/engine.mjs';
import { envForHome, INSTALLER_ROOT, invoke, makeTree, SCHEMA_FROM, snapshotTree } from './helpers.mjs';

// A root materialised by installer 1.1.4 selects the same runtime (2.30.0)
// but carries that release's cliVersion and shim files (no auto-update.mjs).
async function makeLegacyRoot(tree) {
  const installed = await invoke(
    ['install', 'codex', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);
  const currentPath = join(tree.dataRoot, 'current.json');
  const current = JSON.parse(await readFile(currentPath, 'utf8'));
  current.cliVersion = '1.1.4';
  await writeFile(currentPath, `${JSON.stringify(current, null, 2)}\n`);
  await rm(join(tree.dataRoot, 'bin', 'auto-update.mjs'), { force: true });
  await writeFile(join(tree.dataRoot, 'bin', 'shim-runtime.mjs'), '// installer 1.1.4 shim\n');
  return current;
}

const npmCli =
  process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');

let packedCliPromise = null;
function packedCli() {
  if (packedCliPromise) return packedCliPromise;
  packedCliPromise = (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sabm-migration-pack-'));
    const packDir = join(dir, 'pack');
    const prefix = join(dir, 'prefix');
    await mkdir(packDir, { recursive: true });
    await mkdir(prefix, { recursive: true });
    const packed = spawnSync(process.execPath, [npmCli, 'pack', '--json', '--pack-destination', packDir], {
      cwd: INSTALLER_ROOT,
      encoding: 'utf8',
    });
    assert.equal(packed.status, 0, packed.stderr || packed.stdout);
    const tarball = join(packDir, JSON.parse(packed.stdout)[0].filename);
    const installed = spawnSync(
      process.execPath,
      [npmCli, 'install', '--prefix', prefix, tarball, '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd: INSTALLER_ROOT, encoding: 'utf8' },
    );
    assert.equal(installed.status, 0, installed.stderr || installed.stdout);
    return join(prefix, 'node_modules', 'secret-agent-browser-mcps');
  })();
  return packedCliPromise;
}

function runPackedCli(cliDir, args, tree, extraEnv = {}) {
  const result = spawnSync(process.execPath, [join(cliDir, 'src', 'cli.mjs'), ...args], {
    cwd: tree.project,
    env: envForHome(tree, extraEnv),
    encoding: 'utf8',
  });
  const lines = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('{"schema":"sabm/1"'))
    .map((line) => JSON.parse(line));
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, jsonLines: lines };
}

test('the packed installer 1.5.11 refreshes a 1.1.4 root whose runtime is already 2.31.10', async () => {
  const cliDir = await packedCli();
  assert.equal(CLI_VERSION, '1.5.11');
  const tree = await makeTree('codex', 'user');
  const before = await makeLegacyRoot(tree);
  assert.equal(before.pluginVersion, '2.31.10');
  const configBefore = await readFile(tree.target.path);

  const check = runPackedCli(cliDir, ['update', '--check', '--json', '--data-root', tree.dataRoot], tree);
  assert.equal(check.code, 0, check.stderr || check.stdout);
  assert.equal(check.jsonLines[0].check, true);
  assert.deepEqual(check.jsonLines[0].writes, []);
  assert.equal(check.jsonLines[0].current.cliVersion, '1.1.4');
  assert.equal(check.jsonLines[0].available.cliVersion, '1.5.11');
  assert.equal(check.jsonLines[0].available.pluginVersion, '2.31.10');
  assert.equal(
    JSON.parse(await readFile(join(tree.dataRoot, 'current.json'), 'utf8')).cliVersion,
    '1.1.4',
    'a check never writes',
  );

  const updated = runPackedCli(cliDir, ['update', '--json', '--data-root', tree.dataRoot], tree);
  assert.equal(updated.code, 0, updated.stderr || updated.stdout);
  assert.equal(updated.jsonLines[0].ok, true);
  assert.equal(updated.jsonLines[0].changed, true);
  assert.equal(updated.jsonLines[0].current.cliVersion, '1.5.11');
  assert.equal(updated.jsonLines[0].current.pluginVersion, '2.31.10');
  assert.equal(updated.jsonLines[0].verification.ok, true);
  assert.ok(
    updated.jsonLines[0].writes.some((write) => write.path.endsWith('current.json')),
    'current.json cliVersion update is a real write',
  );
  const current = JSON.parse(await readFile(join(tree.dataRoot, 'current.json'), 'utf8'));
  assert.deepEqual(current, {
    schema: 'sabm-current/1',
    cliVersion: '1.5.11',
    pluginVersion: '2.31.10',
    sha256: updated.jsonLines[0].current.sha256,
  });
  const autoUpdate = join(tree.dataRoot, 'bin', 'auto-update.mjs');
  assert.equal((await stat(autoUpdate)).isFile(), true, 'auto-update.mjs reached the root bin');
  assert.deepEqual(
    await readFile(autoUpdate),
    await readFile(join(INSTALLER_ROOT, 'dist', 'bin', 'auto-update.mjs')),
  );
  assert.deepEqual(
    await readFile(join(tree.dataRoot, 'bin', 'shim-runtime.mjs')),
    await readFile(join(INSTALLER_ROOT, 'dist', 'bin', 'shim-runtime.mjs')),
    'old shim-runtime.mjs was replaced',
  );
  assert.deepEqual(await readFile(tree.target.path), configBefore, 'harness config unchanged');

  const again = runPackedCli(cliDir, ['update', '--json', '--data-root', tree.dataRoot], tree);
  assert.equal(again.code, 0, again.stderr || again.stdout);
  assert.equal(again.jsonLines[0].changed, false);
  assert.deepEqual(again.jsonLines[0].writes, [], 'a matching runtime and cliVersion is a no-op');
});

test('sabm install refreshes the shim when only the recorded cliVersion differs', async () => {
  const tree = await makeTree('codex', 'user');
  await makeLegacyRoot(tree);
  const installed = await invoke(
    ['install', 'codex', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);
  assert.equal(installed.jsonLines[0].changed, true);
  assert.ok(installed.jsonLines[0].writes.length > 0);
  const current = JSON.parse(await readFile(join(tree.dataRoot, 'current.json'), 'utf8'));
  assert.equal(current.cliVersion, CLI_VERSION);
  assert.equal(current.pluginVersion, '2.31.10');
  assert.equal((await stat(join(tree.dataRoot, 'bin', 'auto-update.mjs'))).isFile(), true);
  assert.deepEqual(
    await readFile(join(tree.dataRoot, 'bin', 'shim-runtime.mjs')),
    await readFile(join(INSTALLER_ROOT, 'dist', 'bin', 'shim-runtime.mjs')),
  );
  const again = await invoke(
    ['install', 'codex', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(again.code, 0, again.out);
  assert.equal(again.jsonLines[0].changed, false);
  assert.deepEqual(again.jsonLines[0].writes, [], 'a second install is idempotent');
});

test('a newer recorded installer cliVersion at the same runtime is refused as a downgrade', async () => {
  const tree = await makeTree('codex', 'user');
  const installed = await invoke(
    ['install', 'codex', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);
  const currentPath = join(tree.dataRoot, 'current.json');
  const current = JSON.parse(await readFile(currentPath, 'utf8'));
  current.cliVersion = '9.9.0';
  await writeFile(currentPath, `${JSON.stringify(current, null, 2)}\n`);
  const before = await snapshotTree(tree.root);

  const refused = await invoke(['update', '--json', '--data-root', tree.dataRoot], tree);
  assert.equal(refused.code, 0, refused.out);
  assert.equal(refused.jsonLines[0].downgrade, true);
  assert.equal(refused.jsonLines[0].changed, false);
  assert.deepEqual(refused.jsonLines[0].writes, []);
  assert.match(refused.jsonLines[0].reason, /update the CLI instead/);
  assert.match(refused.jsonLines[0].reason, /installer 9\.9\.0/);
  assert.deepEqual(await snapshotTree(tree.root), before);

  const check = await invoke(['update', '--check', '--json', '--data-root', tree.dataRoot], tree);
  assert.equal(check.code, 0, check.out);
  assert.equal(check.jsonLines[0].check, true);
  assert.equal(check.jsonLines[0].downgrade, true);
  assert.deepEqual(check.jsonLines[0].writes, []);
  assert.deepEqual(await snapshotTree(tree.root), before);
});

test('sabm install leaves a same-runtime root with a newer recorded cliVersion untouched', async () => {
  const tree = await makeTree('codex', 'user');
  const installed = await invoke(
    ['install', 'codex', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);
  const currentPath = join(tree.dataRoot, 'current.json');
  const current = JSON.parse(await readFile(currentPath, 'utf8'));
  // An auto-updated root can be at the same runtime with a newer installer.
  current.cliVersion = '9.9.0';
  await writeFile(currentPath, `${JSON.stringify(current, null, 2)}\n`);
  const before = await snapshotTree(tree.root);
  const again = await invoke(
    ['install', 'codex', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(again.code, 0, again.out);
  assert.equal(again.jsonLines[0].changed, false);
  assert.deepEqual(again.jsonLines[0].writes, []);
  assert.deepEqual(await snapshotTree(tree.root), before, 'a newer cliVersion is never downgraded');
});
