import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { composeEnvironment } from '../src/shim-runtime.mjs';
import { writeSettingsValue } from '../src/settings-documents.mjs';
import { envForHome, INSTALLER_ROOT, invoke, makeTree, SCHEMA_FROM, snapshotTree } from './helpers.mjs';

// #72 (2.28.0): install --engine persists STEALTH_ENGINE in the managed entry
// env for every harness format, browser_engine is document-capable, a --from
// tree that pins another engine is refused, and configure --show / --print-env
// report the effective engine (entry env outranks settings documents).
const CAMOUFOX_FROM = resolve(INSTALLER_ROOT, '..', 'plugins', 'camoufox');

test('install --engine writes STEALTH_ENGINE into the managed entry env for every format', async () => {
  const formats = [
    ['codex', /STEALTH_ENGINE = "camoufox"/, /STEALTH_DATA_DIR = /],
    ['antigravity', /"STEALTH_ENGINE":"camoufox"/, /"STEALTH_DATA_DIR":/],
    ['opencode', /"STEALTH_ENGINE":"camoufox"/, /"STEALTH_DATA_DIR":/],
  ];
  for (const [harness, enginePattern, dataPattern] of formats) {
    const tree = await makeTree(harness, 'user');
    const before = await readFile(tree.target.path);
    const installed = await invoke(
      [
        'install',
        harness,
        '--engine',
        'camoufox',
        '--from',
        SCHEMA_FROM,
        '--data-root',
        tree.dataRoot,
        '--json',
      ],
      tree,
    );
    assert.equal(installed.code, 0, `${harness}: ${installed.out}`);
    assert.equal(installed.jsonLines[0].engine, 'camoufox', harness);
    const after = await readFile(tree.target.path, 'utf8');
    assert.match(after, enginePattern, `${harness}: STEALTH_ENGINE persisted`);
    assert.match(after, dataPattern, `${harness}: STEALTH_DATA_DIR still written`);
    // A second install with the same engine is a no-op, and uninstall restores bytes.
    const second = await invoke(
      [
        'install',
        harness,
        '--engine',
        'camoufox',
        '--from',
        SCHEMA_FROM,
        '--data-root',
        tree.dataRoot,
        '--json',
      ],
      tree,
    );
    assert.equal(second.code, 0, second.out);
    assert.deepEqual(second.jsonLines[0].writes, [], `${harness}: idempotent install`);
    assert.equal(second.jsonLines[0].changed, false, harness);
    const removed = await invoke(
      ['uninstall', harness, '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
      tree,
    );
    assert.equal(removed.code, 0, removed.out);
    assert.deepEqual(await readFile(tree.target.path), before, `${harness}: byte-exact round trip`);
  }
});

test('install --engine on an existing entry persists the new engine; enable keeps it', async () => {
  const tree = await makeTree('antigravity', 'user');
  const first = await invoke(
    ['install', 'antigravity', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(first.code, 0, first.out);
  assert.match(await readFile(tree.target.path, 'utf8'), /"STEALTH_ENGINE":"cloak"/);
  const switched = await invoke(
    [
      'install',
      'antigravity',
      '--engine',
      'camoufox',
      '--from',
      SCHEMA_FROM,
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(switched.code, 0, switched.out);
  assert.equal(switched.jsonLines[0].changed, true);
  assert.match(await readFile(tree.target.path, 'utf8'), /"STEALTH_ENGINE":"camoufox"/);
  const disabled = await invoke(
    ['disable', 'antigravity', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(disabled.code, 0, disabled.out);
  assert.match(await readFile(tree.target.path, 'utf8'), /"STEALTH_ENGINE":"camoufox"/);
  assert.match(await readFile(tree.target.path, 'utf8'), /"disabled": true/);
  const enabled = await invoke(
    ['enable', 'antigravity', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(enabled.code, 0, enabled.out);
  const final = await readFile(tree.target.path, 'utf8');
  assert.match(final, /"STEALTH_ENGINE":"camoufox"/);
  assert.doesNotMatch(final, /"disabled": true/);
});

test('--engine disagrees with a --from tree that pins another engine: refused loudly, both named', async () => {
  const tree = await makeTree('antigravity', 'user');
  const before = await snapshotTree(tree.root);
  const refused = await invoke(
    [
      'install',
      'antigravity',
      '--engine',
      'cloak',
      '--from',
      CAMOUFOX_FROM,
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(refused.code, 2, refused.out);
  assert.equal(refused.jsonLines[0].error.kind, 'engine-mismatch');
  assert.match(refused.jsonLines[0].error.message, /"cloak"/);
  assert.match(refused.jsonLines[0].error.message, /"camoufox"/);
  assert.match(refused.jsonLines[0].error.message, /--from tree/);
  assert.deepEqual(refused.jsonLines[0].writes, []);
  assert.deepEqual(await snapshotTree(tree.root), before);

  // The same refusal applies to a dry run: the plan alone is contradictory.
  const dry = await invoke(
    [
      'install',
      'antigravity',
      '--dry-run',
      '--engine',
      'cloak',
      '--from',
      CAMOUFOX_FROM,
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(dry.code, 2, dry.out);
  assert.equal(dry.jsonLines[0].error.kind, 'engine-mismatch');

  // A matching --engine is accepted, and --from without --engine follows the tree pin.
  const pinned = await invoke(
    ['install', 'antigravity', '--from', CAMOUFOX_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(pinned.code, 0, pinned.out);
  assert.equal(pinned.jsonLines[0].engine, 'camoufox');
  assert.match(await readFile(tree.target.path, 'utf8'), /"STEALTH_ENGINE":"camoufox"/);

  const ok = await invoke(
    [
      'install',
      'antigravity',
      '--engine',
      'camoufox',
      '--from',
      CAMOUFOX_FROM,
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(ok.code, 0, ok.out);
  assert.equal(ok.jsonLines[0].engine, 'camoufox');
});

test('--config browser_engine is accepted; it selects the engine when --engine is absent and must agree with it', async () => {
  const tree = await makeTree('codex', 'user');
  const viaConfig = await invoke(
    [
      'install',
      'codex',
      '--from',
      SCHEMA_FROM,
      '--config',
      'browser_engine=camoufox',
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(viaConfig.code, 0, viaConfig.out);
  assert.equal(viaConfig.jsonLines[0].engine, 'camoufox');
  const entry = await readFile(tree.target.path, 'utf8');
  assert.match(entry, /STEALTH_ENGINE = "camoufox"/);
  const document = JSON.parse(await readFile(join(tree.dataRoot, 'settings.d', 'codex.json'), 'utf8'));
  assert.equal(document.scopes.entries.cloakbrowser.settings.browser_engine, 'camoufox');

  const conflictTree = await makeTree('codex', 'user');
  const conflict = await invoke(
    [
      'install',
      'codex',
      '--from',
      SCHEMA_FROM,
      '--engine',
      'cloak',
      '--config',
      'browser_engine=camoufox',
      '--data-root',
      conflictTree.dataRoot,
      '--json',
    ],
    conflictTree,
  );
  assert.equal(conflict.code, 2, conflict.out);
  assert.equal(conflict.jsonLines[0].error.kind, 'engine-mismatch');
  assert.match(conflict.jsonLines[0].error.message, /"cloak"/);
  assert.match(conflict.jsonLines[0].error.message, /camoufox/);

  const bad = await invoke(
    [
      'install',
      'codex',
      '--from',
      SCHEMA_FROM,
      '--config',
      'browser_engine=bogus',
      '--dry-run',
      '--data-root',
      conflictTree.dataRoot,
      '--json',
    ],
    conflictTree,
  );
  assert.equal(bad.code, 2, bad.out);
  assert.equal(bad.jsonLines[0].error.kind, 'invalid-value');
});

test('configure --show and --print-env report the installed entry engine, and the entry env beats documents', async () => {
  const tree = await makeTree('codex', 'user');
  const installed = await invoke(
    [
      'install',
      'codex',
      '--engine',
      'camoufox',
      '--from',
      SCHEMA_FROM,
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);

  const shown = await invoke(
    ['configure', 'codex', '--show', '--json', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot],
    tree,
  );
  assert.equal(shown.code, 0, shown.out);
  const body = shown.jsonLines[0];
  const engine = body.settings.find((setting) => setting.key === 'browser_engine');
  assert.equal(engine.value, 'camoufox');
  assert.match(engine.source, /entry environment \(STEALTH_ENGINE\)/);
  assert.equal(body.precedence.settings.browser_engine.level, 'session');
  assert.equal(body.precedence.settings.browser_engine.value, 'camoufox');
  assert.deepEqual(
    body.cliLogicalWinner.find((item) => item.key === 'browser_engine'),
    { key: 'browser_engine', level: 'host', source: 'env' },
  );

  const printed = await invoke(
    ['configure', 'codex', '--print-env', '--json', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot],
    tree,
  );
  assert.equal(printed.code, 0, printed.out);
  assert.equal(printed.jsonLines[0].environment.STEALTH_ENGINE, 'camoufox');

  // browser_engine is document-capable: a harness document value is accepted...
  const set = await invoke(
    [
      'configure',
      'codex',
      '--set',
      'browser_engine=playwright',
      '--level',
      'harness',
      '--from',
      SCHEMA_FROM,
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(set.code, 0, set.out);
  assert.equal(set.jsonLines[0].written[0].key, 'browser_engine');
  const document = JSON.parse(await readFile(join(tree.dataRoot, 'settings.d', 'codex.json'), 'utf8'));
  assert.equal(document.settings.browser_engine, 'playwright');

  // ...but the installed entry env still wins at the session level.
  const after = await invoke(
    ['configure', 'codex', '--print-env', '--json', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot],
    tree,
  );
  assert.equal(after.code, 0, after.out);
  assert.equal(after.jsonLines[0].environment.STEALTH_ENGINE, 'camoufox');
  assert.equal(after.jsonLines[0].precedence.settings.browser_engine.level, 'session');
  assert.equal(after.jsonLines[0].precedence.settings.browser_engine.value, 'camoufox');

  // A value outside the documented engine choices is refused before any write.
  const bad = await invoke(
    [
      'configure',
      'codex',
      '--set',
      'browser_engine=bogus',
      '--level',
      'harness',
      '--from',
      SCHEMA_FROM,
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(bad.code, 2, bad.out);
  assert.equal(bad.jsonLines[0].error.kind, 'invalid-value');
});

test('without an entry env, browser_engine in a document reaches the shim child env', async () => {
  const tree = await makeTree('codex', 'user');
  const installed = await invoke(
    ['install', 'codex', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);
  // Harness document value is outranked by the entry env the install wrote.
  await writeSettingsValue({
    dataRoot: tree.dataRoot,
    harness: 'codex',
    level: 'harness',
    key: 'browser_engine',
    value: 'camoufox',
  });
  const withEntry = await composeEnvironment({
    dataRoot: tree.dataRoot,
    harness: 'codex',
    entry: 'cloakbrowser',
    env: { ...envForHome(tree), STEALTH_DATA_DIR: tree.dataRoot, STEALTH_ENGINE: 'cloak' },
    cwd: tree.project,
  });
  assert.equal(withEntry.env.STEALTH_ENGINE, 'cloak');
  // An environment without STEALTH_ENGINE (an entry from an older installer, or
  // a hand-written entry) lets the document win.
  const withoutEntry = await composeEnvironment({
    dataRoot: tree.dataRoot,
    harness: 'codex',
    entry: 'cloakbrowser',
    env: { ...envForHome(tree), STEALTH_DATA_DIR: tree.dataRoot },
    cwd: tree.project,
  });
  assert.equal(withoutEntry.env.STEALTH_ENGINE, 'camoufox');
  // The entry scope outranks the harness document.
  await writeSettingsValue({
    dataRoot: tree.dataRoot,
    harness: 'codex',
    level: 'entry',
    entry: 'custom',
    key: 'browser_engine',
    value: 'playwright',
  });
  const scoped = await composeEnvironment({
    dataRoot: tree.dataRoot,
    harness: 'codex',
    entry: 'custom',
    env: { ...envForHome(tree), STEALTH_DATA_DIR: tree.dataRoot },
    cwd: tree.project,
  });
  assert.equal(scoped.env.STEALTH_ENGINE, 'playwright');
  // A malformed document value is reported as skipped and the default engine kept.
  await writeSettingsValue({
    dataRoot: tree.dataRoot,
    harness: 'codex',
    level: 'harness',
    key: 'browser_engine',
    value: 'not an engine',
  });
  const malformed = await composeEnvironment({
    dataRoot: tree.dataRoot,
    harness: 'codex',
    entry: 'cloakbrowser',
    env: { ...envForHome(tree), STEALTH_DATA_DIR: tree.dataRoot },
    cwd: tree.project,
  });
  // A malformed document value is not passed on: the composition falls back to
  // the plugin.json default ('cloak') through the .mcp.json mapping.
  assert.equal(malformed.env.STEALTH_ENGINE, 'cloak');
});

test('doctor resolves the entry name from manifest.json entries, and --name overrides it', async () => {
  const tree = await makeTree('antigravity', 'user');
  const installed = await invoke(
    [
      'install',
      'antigravity',
      '--name',
      'camoufox',
      '--engine',
      'camoufox',
      '--from',
      SCHEMA_FROM,
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);
  const auto = await invoke(
    ['doctor', 'antigravity', '--static', '--json', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot],
    tree,
  );
  assert.equal(auto.code, 0, auto.out);
  const entry = auto.jsonLines[0].checks.find((check) => check.name === 'entry antigravity (user)');
  assert.equal(entry.status, 'ok', JSON.stringify(entry));
  assert.equal(entry.details.entry, 'camoufox');
  assert.equal(entry.details.entrySource, 'manifest.json');
  assert.match(entry.message, /"camoufox"/);

  // --name is an explicit override: the default-named entry is absent.
  const override = await invoke(
    [
      'doctor',
      'antigravity',
      '--static',
      '--name',
      'cloakbrowser',
      '--json',
      '--from',
      SCHEMA_FROM,
      '--data-root',
      tree.dataRoot,
    ],
    tree,
  );
  assert.equal(override.code, 0, override.out);
  const overridden = override.jsonLines[0].checks.find(
    (check) => check.name === 'entry antigravity (user)',
  );
  assert.equal(overridden.status, 'warning');
  assert.equal(overridden.details.entry, 'cloakbrowser');
  assert.equal(overridden.details.entrySource, 'name option');

  // Without a manifest record the historical default name is kept.
  const clean = await makeTree('codex', 'user');
  const plain = await invoke(
    ['doctor', 'codex', '--static', '--json', '--from', SCHEMA_FROM, '--data-root', clean.dataRoot],
    clean,
  );
  const plainEntry = plain.jsonLines[0].checks.find((check) => check.name === 'entry codex (user)');
  assert.equal(plainEntry.details.entry, 'cloakbrowser');
  assert.equal(plainEntry.details.entrySource, 'default');

  const help = await invoke(['doctor', '--help'], tree);
  assert.equal(help.code, 0);
  assert.match(help.out, /--name <entry>/);
});

test('doctor --static against a --from tree stays skip and names the reason and the tree engine', async () => {
  const tree = await makeTree('antigravity', 'user');
  const installed = await invoke(
    [
      'install',
      'antigravity',
      '--engine',
      'camoufox',
      '--from',
      CAMOUFOX_FROM,
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);
  const result = await invoke(
    [
      'doctor',
      'antigravity',
      '--static',
      '--json',
      '--from',
      CAMOUFOX_FROM,
      '--data-root',
      tree.dataRoot,
    ],
    tree,
  );
  assert.equal(result.code, 0, result.out);
  const check = result.jsonLines[0].checks.find((item) => item.name === 'engine-tree');
  assert.equal(check.status, 'skip');
  assert.match(check.message, /No bundle hashes available \(--from tree\)/);
  assert.match(check.message, /installed tree engine: camoufox/);
  assert.equal(check.details.installedEngine, 'camoufox');
});

test('doctor --start handshakes the entry recorded in manifest.json', async () => {
  const tree = await makeTree('codex', 'user');
  const installed = await invoke(
    [
      'install',
      'codex',
      '--name',
      'custom',
      '--from',
      SCHEMA_FROM,
      '--data-root',
      tree.dataRoot,
      '--json',
    ],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);
  // Replace the installed shim with a stub that records its argv and answers
  // the MCP handshake, so the entry name doctor passed is observable.
  const seen = join(tree.root, 'shim-args.json');
  const shimStub = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const at = buffer.indexOf('\\n');
    if (at === -1) break;
    const raw = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    let message;
    try { message = JSON.parse(raw); } catch { continue; }
    if (!message.method || message.id === undefined) continue;
    let result;
    if (message.method === 'initialize') result = { protocolVersion: '2025-06-18', serverInfo: { name: 'stub', version: '0' }, capabilities: {} };
    else if (message.method === 'tools/list') result = { tools: ['browser_capabilities','browser_engine_status','browser_profiles'].map((name) => ({ name, inputSchema: { type: 'object' } })) };
    else result = { content: [{ type: 'text', text: JSON.stringify({ backendState: 'running', backendSubstate: null, startupMs: 1 }) }] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
`;
  await writeFile(join(tree.dataRoot, 'bin', 'run.mjs'), shimStub);
  const result = await invoke(
    ['doctor', 'codex', '--start', '--json', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot],
    tree,
    { env: { STEALTH_DATA_DIR: tree.dataRoot } },
  );
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(JSON.parse(await readFile(seen, 'utf8')), [
    '--harness',
    'codex',
    '--entry',
    'custom',
  ]);
  // --name still overrides the manifest resolution.
  const overridden = await invoke(
    [
      'doctor',
      'codex',
      '--start',
      '--name',
      'other',
      '--json',
      '--from',
      SCHEMA_FROM,
      '--data-root',
      tree.dataRoot,
    ],
    tree,
    { env: { STEALTH_DATA_DIR: tree.dataRoot } },
  );
  assert.equal(overridden.code, 0, overridden.out);
  assert.deepEqual(JSON.parse(await readFile(seen, 'utf8')), [
    '--harness',
    'codex',
    '--entry',
    'other',
  ]);
});
