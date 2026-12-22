import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  acquireUpdateLock,
  compareVersions,
  extractTarGz,
  hashTree,
  parseIntegrity,
  parseStableVersion,
  readUpdateState,
  runAutoUpdate,
  verifyIntegrity,
} from '../src/auto-update.mjs';
import { CLI_VERSION } from '../src/engine.mjs';
import { shimPath } from '../src/paths.mjs';
import {
  buildTar,
  buildTarGz,
  defaultBrokerSource,
  listDir,
  makeCandidate,
  makeOldRoot,
  metadataFor,
  sha256,
  sha512base64,
  startRegistry,
  tarForCandidate,
} from './auto-update-fixtures.mjs';
import { envForHome, INSTALLER_ROOT, invoke, makeTree, SCHEMA_FROM, snapshotTree } from './helpers.mjs';

const envFor = (registry, extra = {}) => ({
  STEALTH_AUTO_UPDATE_REGISTRY: registry,
  ...extra,
});

async function readJsonFile(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

// Asynchronous so the in-process fake registry can serve requests while the
// shim runs (spawnSync would block the test's event loop).
function spawnShimAsync(args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error(`shim did not exit: ${stderr}`));
    }, 30000);
    child.on('error', rejectPromise);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ status: signal ? -1 : (code ?? 0), stdout, stderr });
    });
  });
}

test('version comparison is numeric and stable-only releases are accepted', () => {
  assert.ok(compareVersions('2.10.0', '2.9.0') > 0);
  assert.ok(compareVersions('1.2.0', '1.1.4') > 0);
  assert.equal(compareVersions('1.2.0', '1.2.0'), 0);
  assert.ok(compareVersions('1.2.0', '1.2.0-beta.1') > 0);
  assert.ok(compareVersions('1.2.0-beta.2', '1.2.0-beta.10') < 0);
  assert.deepEqual(parseStableVersion('2.29.0'), [2, 29, 0]);
  assert.equal(parseStableVersion('2.30.0-beta.1'), null);
  assert.equal(parseStableVersion('v2.30.0'), null);
  assert.equal(parseStableVersion('02.30.0'), null);
  assert.equal(parseStableVersion(2.3), null);
});

test('dist.integrity requires a sha512 entry that matches the downloaded bytes', () => {
  const body = Buffer.from('tarball bytes');
  const good = `sha512-${sha512base64(body)}`;
  const other = `sha512-${sha512base64(Buffer.from('other'))}`;
  assert.equal(verifyIntegrity(body, good), true);
  assert.equal(verifyIntegrity(body, other), false);
  assert.equal(verifyIntegrity(body, `sha1-${createHash('sha1').update(body).digest('base64')}`), false);
  assert.equal(verifyIntegrity(body, undefined), false);
  assert.equal(verifyIntegrity(body, 'sha512-***'), false);
  assert.equal(parseIntegrity(good).length, 1);
  assert.equal(parseIntegrity('sha512-AAAA sha512-AAAA').length, 2);
});

test('tar.gz extraction rejects traversal, absolute paths, symlinks, hardlinks and duplicates', async () => {
  const base = join(tmpdir(), `sabm-tar-test-${process.pid}-${Date.now()}`);
  await mkdir(base, { recursive: true });
  const cases = [
    ['parent', [{ name: 'package/../evil.txt', data: 'x' }], /path-traversal/],
    ['nested-parent', [{ name: 'package/a/../../evil.txt', data: 'x' }], /path-traversal/],
    ['root-parent', [{ name: '../evil.txt', data: 'x' }], /path-traversal|invalid-tar-path/],
    ['absolute', [{ name: '/etc/evil', data: 'x' }], /invalid-tar-path/],
    ['drive', [{ name: 'C:/evil.txt', data: 'x' }], /invalid-tar-path/],
    ['backslash', [{ name: 'package\\evil.txt', data: 'x' }], /invalid-tar-path/],
    ['outside-package', [{ name: 'other/evil.txt', data: 'x' }], /invalid-tar-path/],
    ['colon', [{ name: 'package/a:stream', data: 'x' }], /invalid-tar-path/],
    ['symlink', [{ name: 'package/link', type: '2', linkname: '/etc/passwd' }], /unsupported-tar-entry/],
    ['hardlink', [{ name: 'package/link', type: '1', linkname: 'package/a' }], /unsupported-tar-entry/],
    [
      'duplicate',
      [
        { name: 'package/a.txt', data: 'one' },
        { name: 'package/a.txt', data: 'two' },
      ],
      /duplicate-tar-entry/,
    ],
  ];
  for (const [label, entries, pattern] of cases) {
    const dest = join(base, label);
    await assert.rejects(
      extractTarGz(buildTarGz(entries), dest),
      (error) => pattern.test(error.message) || pattern.test(String(error.kind)),
      label,
    );
    const leftovers = await listDir(join(dest, 'package'));
    assert.deepEqual(leftovers, [], `${label}: no file may be extracted before validation finishes`);
  }
  await assert.rejects(extractTarGz(buildTarGz([]), join(base, 'empty')), /no package files/);
  await assert.rejects(extractTarGz(Buffer.from('not gzip'), join(base, 'gzip')), /not a gzip stream/);
  const truncated = gzipSync(buildTar([{ name: 'package/a.txt', data: 'hello' }]).subarray(0, 512));
  await assert.rejects(extractTarGz(truncated, join(base, 'truncated')), /extends past the archive end/);
});

test('tar.gz extraction handles ustar prefix and PAX long paths, and writes regular files', async () => {
  const base = join(tmpdir(), `sabm-tar-long-${process.pid}-${Date.now()}`);
  const longPrefix = `package/${'a'.repeat(70)}/${'b'.repeat(40)}`;
  const paxName = `package/${'c'.repeat(90)}/${'d'.repeat(40)}/file.txt`;
  const tar = buildTarGz([
    { name: 'package/short.txt', data: 'short' },
    { name: longPrefix, data: 'ustar-prefix' },
    { name: paxName, forcePax: true, data: 'pax-path' },
    { name: 'package/dir/', type: '5' },
  ]);
  const result = await extractTarGz(tar, base);
  assert.equal(result.entries, 3);
  assert.equal(await readFile(join(base, 'package', 'short.txt'), 'utf8'), 'short');
  assert.equal(
    await readFile(join(base, 'package', longPrefix.slice('package/'.length)), 'utf8'),
    'ustar-prefix',
  );
  assert.equal(await readFile(join(base, 'package', paxName.slice('package/'.length)), 'utf8'), 'pax-path');
});

test('a newer stable release is verified, staged and current.json switches atomically', async () => {
  const server = await startRegistry();
  try {
    const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
    const beforeProfile = await snapshotTree(join(root.root, 'profiles'));
    const beforeSettings = await snapshotTree(join(root.root, 'settings.d'));
    const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
    await server.setCandidate(candidate);
    const fixedNow = Date.parse('2026-12-20T12:00:00.000Z');
    const logs = [];
    const result = await runAutoUpdate({
      dataRoot: root.root,
      env: envFor(server.url),
      now: () => fixedNow,
      log: (line) => logs.push(line),
    });
    assert.equal(result.status, 'updated', JSON.stringify(result));
    assert.equal(result.latest, '9.0.0');
    assert.deepEqual(result.from, { cliVersion: '1.0.0', pluginVersion: '0.0.1' });
    assert.deepEqual(result.to, { cliVersion: '9.0.0', pluginVersion: '9.0.0' });
    assert.equal(result.sha256, hashTree(candidate.bundle.files));
    const current = await readJsonFile(join(root.root, 'current.json'));
    assert.deepEqual(current, {
      schema: 'sabm-current/1',
      cliVersion: '9.0.0',
      pluginVersion: '9.0.0',
      sha256: hashTree(candidate.bundle.files),
    });
    const engineDir = join(root.root, 'engine', '9.0.0');
    for (const [relative, bytes] of candidate.engine) {
      assert.deepEqual(await readFile(join(engineDir, ...relative.split('/'))), bytes, relative);
    }
    assert.equal(sha256(await readFile(join(engineDir, 'broker.mjs'))), candidate.bundle.files['broker.mjs']);
    // The previous generation is retained and never pruned.
    assert.equal(
      await readFile(join(root.oldEngine, 'broker.mjs'), 'utf8'),
      'process.stderr.write("OLD_BROKER\\n");\n',
    );
    // The shim files in <root>/bin are the candidate's dist/bin.
    for (const name of ['run.mjs', 'shim-runtime.mjs', 'auto-update.mjs', 'envelope.mjs']) {
      assert.ok(await stat(join(root.root, 'bin', name)));
    }
    assert.deepEqual(
      await readFile(join(root.root, 'bin', 'vendor', 'lib', 'settings-precedence.mjs')),
      candidate.entries.get('dist/bin/vendor/lib/settings-precedence.mjs'),
    );
    assert.deepEqual(await snapshotTree(join(root.root, 'profiles')), beforeProfile);
    assert.deepEqual(await snapshotTree(join(root.root, 'settings.d')), beforeSettings);
    const state = await readUpdateState(root.root);
    assert.equal(state.value.result, 'updated');
    assert.equal(state.value.latest, '9.0.0');
    assert.equal(state.value.pluginVersion, '9.0.0');
    assert.equal(state.value.lastCheckAt, new Date(fixedNow).toISOString());
    assert.equal(state.value.registry, server.url);
    assert.deepEqual(await listDir(join(root.root, 'update-staging')), []);
    await assert.rejects(stat(join(root.root, 'update.lock')));
    const backups = await listDir(join(root.root, 'backups'));
    assert.equal(backups.length, 1);
    assert.equal(
      await readFile(join(root.root, 'backups', backups[0]), 'utf8'),
      `${JSON.stringify(root.oldCurrent, null, 2)}\n`,
    );
    assert.equal(logs.length, 1);
    assert.match(
      logs[0],
      /auto-update installed secret-agent-browser-mcps 9\.0\.0 \(runtime 9\.0\.0, was 0\.0\.1\)/,
    );
    assert.deepEqual(
      server.state.requests.map((request) => request.url),
      [
        '/secret-agent-browser-mcps/latest',
        '/secret-agent-browser-mcps/-/secret-agent-browser-mcps-9.0.0.tgz',
      ],
    );
  } finally {
    await server.close();
  }
});

test('the 24 h throttle state prevents repeat checks and later re-checks without downloading', async () => {
  const server = await startRegistry();
  try {
    const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
    const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
    await server.setCandidate(candidate);
    const t0 = Date.parse('2026-12-20T12:00:00.000Z');
    const first = await runAutoUpdate({ dataRoot: root.root, env: envFor(server.url), now: () => t0 });
    assert.equal(first.status, 'updated');
    assert.equal(server.state.requests.length, 2);
    const second = await runAutoUpdate({
      dataRoot: root.root,
      env: envFor(server.url),
      now: () => t0 + 60 * 60 * 1000,
    });
    assert.equal(second.status, 'throttled');
    assert.equal(server.state.requests.length, 2);
    const third = await runAutoUpdate({
      dataRoot: root.root,
      env: envFor(server.url),
      now: () => t0 + 24 * 60 * 60 * 1000 + 1,
    });
    assert.equal(third.status, 'up-to-date');
    assert.equal(third.reason, 'package-not-newer');
    assert.equal(server.state.requests.length, 3);
    assert.match(server.state.requests[2].url, /\/latest$/);
    const state = await readUpdateState(root.root);
    assert.equal(state.value.result, 'up-to-date');
  } finally {
    await server.close();
  }
});

test('STEALTH_AUTO_UPDATE=0 disables the check with no network and no state files', async () => {
  const server = await startRegistry();
  try {
    const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
    await server.setCandidate(await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' }));
    for (const value of ['0', 'false', 'off', 'no']) {
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url, { STEALTH_AUTO_UPDATE: value }),
      });
      assert.equal(result.status, 'disabled', value);
    }
    assert.equal(server.state.requests.length, 0);
    assert.deepEqual(await listDir(root.root), ['bin', 'current.json', 'engine', 'profiles', 'settings.d']);
    const unknown = await runAutoUpdate({
      dataRoot: root.root,
      env: envFor(server.url, { STEALTH_AUTO_UPDATE: 'maybe' }),
      now: () => Date.parse('2026-12-20T12:00:00.000Z'),
    });
    assert.equal(unknown.status, 'updated');
  } finally {
    await server.close();
  }
});

test('offline registry fails open, keeps current.json and logs once per throttle window', async () => {
  const server = await startRegistry();
  const url = server.url;
  await server.close();
  const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
  const before = await readFile(join(root.root, 'current.json'), 'utf8');
  const logs = [];
  const t0 = Date.parse('2026-12-20T12:00:00.000Z');
  const result = await runAutoUpdate({
    dataRoot: root.root,
    env: envFor(url),
    now: () => t0,
    log: (line) => logs.push(line),
    checkTimeoutMs: 500,
  });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /registry-unreachable/);
  assert.equal(await readFile(join(root.root, 'current.json'), 'utf8'), before);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /auto-update failed, using runtime 0\.0\.1:/);
  const state = await readUpdateState(root.root);
  assert.equal(state.value.result, 'failed');
  assert.match(state.value.error, /registry-unreachable/);
  const again = await runAutoUpdate({
    dataRoot: root.root,
    env: envFor(url),
    now: () => t0 + 60 * 60 * 1000,
    log: (line) => logs.push(line),
  });
  assert.equal(again.status, 'throttled');
  assert.equal(logs.length, 1);
});

test('an unanswered registry or tarball times out within its bound and keeps the current runtime', async () => {
  const server = await startRegistry();
  try {
    const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
    const before = await readFile(join(root.root, 'current.json'), 'utf8');
    server.state.hang = true;
    const started = Date.now();
    const result = await runAutoUpdate({
      dataRoot: root.root,
      env: envFor(server.url),
      checkTimeoutMs: 150,
      now: () => Date.parse('2026-12-20T12:00:00.000Z'),
    });
    const elapsed = Date.now() - started;
    assert.equal(result.status, 'failed');
    assert.match(result.error, /timeout/);
    assert.ok(elapsed < 3000, `metadata timeout took ${elapsed} ms`);
    assert.equal(await readFile(join(root.root, 'current.json'), 'utf8'), before);

    const root2 = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
    const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
    await server.setCandidate(candidate);
    server.state.hang = false;
    server.state.gateOnTarball = true;
    const gate = (() => {
      let resolveGate;
      const promise = new Promise((resolveValue) => {
        resolveGate = resolveValue;
      });
      return { promise, resolve: resolveGate };
    })();
    server.state.gate = gate;
    const startedDownload = Date.now();
    const downloadResult = await runAutoUpdate({
      dataRoot: root2.root,
      env: envFor(server.url),
      downloadTimeoutMs: 150,
      now: () => Date.parse('2026-12-20T12:00:00.000Z'),
    });
    const downloadElapsed = Date.now() - startedDownload;
    gate.resolve();
    assert.equal(downloadResult.status, 'failed');
    assert.match(downloadResult.error, /download-failed:.*timeout/);
    assert.ok(downloadElapsed < 3000, `download timeout took ${downloadElapsed} ms`);
    assert.deepEqual(await listDir(join(root2.root, 'engine')), ['0.0.1']);
    assert.equal(JSON.parse(await readFile(join(root2.root, 'current.json'), 'utf8')).pluginVersion, '0.0.1');
  } finally {
    await server.close();
  }
});

test('invalid registry metadata is refused before any download or write', async () => {
  const server = await startRegistry();
  try {
    const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
    const tarball = tarForCandidate(candidate);
    const good = metadataFor(candidate, tarball, server.url);
    const cases = [
      ['not-json', 'not json', /invalid-metadata/],
      ['wrong-name', JSON.stringify({ ...good, name: 'other-package' }), /invalid-metadata/],
      ['prerelease', JSON.stringify({ ...good, version: '9.0.0-beta.1' }), /invalid-metadata/],
      [
        'missing-integrity',
        JSON.stringify({ ...good, dist: { tarball: good.dist.tarball } }),
        /invalid-metadata/,
      ],
      [
        'no-sha512',
        JSON.stringify({
          ...good,
          dist: { ...good.dist, integrity: 'sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=' },
        }),
        /invalid-integrity/,
      ],
      [
        'cross-origin-tarball',
        JSON.stringify({
          ...good,
          dist: { ...good.dist, tarball: 'http://example.invalid/evil.tgz' },
        }),
        /untrusted-tarball-url/,
      ],
      [
        'file-tarball',
        JSON.stringify({
          ...good,
          dist: { ...good.dist, tarball: 'file:///etc/passwd' },
        }),
        /untrusted-tarball-url/,
      ],
    ];
    for (const [label, metadata, pattern] of cases) {
      const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
      const before = await readFile(join(root.root, 'current.json'), 'utf8');
      server.state.requests.length = 0;
      server.setRaw({ metadata, tarball });
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => Date.parse('2026-12-20T12:00:00.000Z'),
      });
      assert.equal(result.status, 'failed', label);
      assert.match(result.error, pattern, `${label}: ${result.error}`);
      assert.equal(await readFile(join(root.root, 'current.json'), 'utf8'), before, label);
      assert.equal(
        server.state.requests.some((request) => request.url.endsWith('.tgz')),
        false,
        `${label}: tarball must not be fetched`,
      );
      assert.deepEqual(await listDir(join(root.root, 'engine')), ['0.0.1'], label);
    }
  } finally {
    await server.close();
  }
});

test('an invalid registry override fails open without falling back to the public registry', async () => {
  for (const [index, bad] of [
    'not a url',
    'ftp://example.invalid/',
    'https://user:pass@example.invalid/',
  ].entries()) {
    const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
    const before = await readFile(join(root.root, 'current.json'), 'utf8');
    const logs = [];
    const result = await runAutoUpdate({
      dataRoot: root.root,
      env: { STEALTH_AUTO_UPDATE_REGISTRY: bad },
      now: () => Date.parse('2026-12-20T12:00:00.000Z') + index,
      log: (line) => logs.push(line),
    });
    assert.equal(result.status, 'failed', bad);
    assert.match(result.error, /invalid-registry/);
    assert.equal(logs.length, 1);
    assert.equal(await readFile(join(root.root, 'current.json'), 'utf8'), before);
    assert.deepEqual(await listDir(join(root.root, 'engine')), ['0.0.1']);
  }
});

test('a tarball that does not match dist.integrity is rejected before extraction', async () => {
  const server = await startRegistry();
  try {
    const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
    const before = await readFile(join(root.root, 'current.json'), 'utf8');
    const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
    const tarball = tarForCandidate(candidate);
    await server.setRaw({
      metadata: JSON.stringify(metadataFor(candidate, Buffer.from('different bytes'), server.url)),
      tarball,
    });
    const logs = [];
    const result = await runAutoUpdate({
      dataRoot: root.root,
      env: envFor(server.url),
      now: () => Date.parse('2026-12-20T12:00:00.000Z'),
      log: (line) => logs.push(line),
    });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /integrity-mismatch/);
    assert.equal(await readFile(join(root.root, 'current.json'), 'utf8'), before);
    assert.deepEqual(await listDir(join(root.root, 'engine')), ['0.0.1']);
    assert.deepEqual(await listDir(join(root.root, 'update-staging')), []);
    assert.deepEqual(await listDir(join(root.root, 'backups')), []);
    assert.equal(logs.length, 1);
    const state = await readUpdateState(root.root);
    assert.equal(state.value.result, 'failed');
    assert.match(state.value.error, /integrity-mismatch/);
  } finally {
    await server.close();
  }
});

test('bundle.json sha256, file set and required shim files are verified before anything is placed', async () => {
  const server = await startRegistry();
  try {
    const cases = [];
    // 1. Engine file content disagrees with bundle.json (tarball integrity is valid).
    {
      const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
      const tarball = tarForCandidate(candidate, {
        mutate(entries) {
          const index = entries.findIndex((entry) => entry.name === 'package/dist/engine/9.0.0/broker.mjs');
          entries[index] = { ...entries[index], data: Buffer.from('process.exit(1);\n') };
        },
      });
      cases.push(['bundle-hash', candidate, tarball, /bundle-mismatch/]);
    }
    // 2. A file listed in bundle.json is absent from the engine tree.
    {
      const candidate = await makeCandidate({
        version: '9.0.0',
        pluginVersion: '9.0.0',
        extraEngine: { 'engines/extra.json': '{}\n' },
      });
      const tarball = tarForCandidate(candidate, {
        mutate(entries) {
          const index = entries.findIndex(
            (entry) => entry.name === 'package/dist/engine/9.0.0/engines/extra.json',
          );
          entries.splice(index, 1);
        },
      });
      cases.push(['bundle-missing-file', candidate, tarball, /bundle-mismatch/]);
    }
    // 3. An unlisted extra file appears in the engine tree.
    {
      const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
      const tarball = tarForCandidate(candidate, {
        extraEntries: [{ name: 'package/dist/engine/9.0.0/injected.txt', data: 'extra' }],
      });
      cases.push(['bundle-extra-file', candidate, tarball, /bundle-mismatch/]);
    }
    // 4. dist/bin lacks the auto-update helper.
    {
      const candidate = await makeCandidate({
        version: '9.0.0',
        pluginVersion: '9.0.0',
        omitBin: ['auto-update.mjs'],
      });
      cases.push(['incomplete-bin', candidate, tarForCandidate(candidate), /incomplete-candidate/]);
    }
    // 5. Engine tree misses broker.mjs entirely (bundle also lacks it).
    {
      const candidate = await makeCandidate({
        version: '9.0.0',
        pluginVersion: '9.0.0',
        omitEngine: ['broker.mjs'],
      });
      cases.push(['missing-broker', candidate, tarForCandidate(candidate), /incomplete-candidate/]);
    }
    // 6. bundle cliVersion disagrees with package.json.
    {
      const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
      const tarball = tarForCandidate(candidate, {
        mutate(entries) {
          const index = entries.findIndex((entry) => entry.name === 'package/dist/bundle.json');
          const bundle = JSON.parse(entries[index].data.toString('utf8'));
          entries[index] = {
            ...entries[index],
            data: Buffer.from(JSON.stringify({ ...bundle, cliVersion: '8.0.0' }) + '\n'),
          };
        },
      });
      cases.push(['bundle-version', candidate, tarball, /invalid-candidate/]);
    }
    for (const [label, candidate, tarball, pattern] of cases) {
      const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
      const before = await readFile(join(root.root, 'current.json'), 'utf8');
      await server.setRaw({
        metadata: JSON.stringify(metadataFor(candidate, tarball, server.url)),
        tarball,
      });
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => Date.parse('2026-12-20T12:00:00.000Z'),
      });
      assert.equal(result.status, 'failed', `${label}: ${JSON.stringify(result)}`);
      assert.match(result.error, pattern, `${label}: ${result.error}`);
      assert.equal(await readFile(join(root.root, 'current.json'), 'utf8'), before, label);
      assert.deepEqual(await listDir(join(root.root, 'engine')), ['0.0.1'], label);
      assert.deepEqual(await listDir(join(root.root, 'update-staging')), [], label);
    }
  } finally {
    await server.close();
  }
});

test('path traversal or symlink entries in the tarball reject the candidate and stay inside staging', async () => {
  const server = await startRegistry();
  try {
    const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
    const variants = [
      ['traversal', [{ name: 'package/dist/../../escaped.txt', data: 'evil' }], /path-traversal/],
      [
        'symlink',
        [{ name: 'package/dist/bin/link.mjs', type: '2', linkname: '/etc/passwd' }],
        /unsupported-tar-entry/,
      ],
    ];
    for (const [label, extraEntries, pattern] of variants) {
      const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
      const tarball = tarForCandidate(candidate, { extraEntries });
      await server.setRaw({
        metadata: JSON.stringify(metadataFor(candidate, tarball, server.url)),
        tarball,
      });
      const before = await readFile(join(root.root, 'current.json'), 'utf8');
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => Date.parse('2026-12-20T12:00:00.000Z'),
      });
      assert.equal(result.status, 'failed', label);
      assert.match(result.error, pattern, `${label}: ${result.error}`);
      assert.equal(await readFile(join(root.root, 'current.json'), 'utf8'), before, label);
      await assert.rejects(stat(join(root.base, 'escaped.txt')));
      await assert.rejects(stat(join(root.root, 'escaped.txt')));
      assert.deepEqual(await listDir(join(root.root, 'engine')), ['0.0.1'], label);
      assert.deepEqual(await listDir(join(root.root, 'update-staging')), [], label);
    }
  } finally {
    await server.close();
  }
});

test('a release whose bundled runtime is not newer is not installed (no downgrade)', async () => {
  const server = await startRegistry();
  try {
    // Package version equal to current: not newer, tarball not fetched.
    {
      const root = await makeOldRoot({ cliVersion: '9.0.0', pluginVersion: '0.0.1' });
      await server.setCandidate(await makeCandidate({ version: '9.0.0', pluginVersion: '9.9.0' }));
      server.state.requests.length = 0;
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => Date.parse('2026-12-20T12:00:00.000Z'),
      });
      assert.equal(result.status, 'up-to-date');
      assert.equal(result.reason, 'package-not-newer');
      assert.equal(server.state.requests.length, 1);
    }
    // Registry latest is older than the installed package: never downgrade.
    {
      const root = await makeOldRoot({ cliVersion: '9.5.0', pluginVersion: '0.0.1' });
      await server.setCandidate(await makeCandidate({ version: '9.0.0', pluginVersion: '9.9.0' }));
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => Date.parse('2026-12-20T12:00:00.000Z'),
      });
      assert.equal(result.status, 'up-to-date');
      assert.equal(result.reason, 'package-not-newer');
    }
    // Newer package but its bundle carries an older runtime: refused.
    for (const bundled of ['0.0.0']) {
      const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
      const before = await readFile(join(root.root, 'current.json'), 'utf8');
      await server.setCandidate(await makeCandidate({ version: '9.0.0', pluginVersion: bundled }));
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => Date.parse('2026-12-20T12:00:00.000Z'),
      });
      assert.equal(result.status, 'up-to-date', bundled);
      assert.equal(result.reason, 'runtime-not-newer', bundled);
      assert.equal(await readFile(join(root.root, 'current.json'), 'utf8'), before);
      assert.deepEqual(await listDir(join(root.root, 'engine')), ['0.0.1']);
    }
  } finally {
    await server.close();
  }
});

test('a newer installer at the same runtime refreshes shim and cliVersion; an older runtime is refused', async () => {
  const server = await startRegistry();
  try {
    const candidate = await makeCandidate({ version: '1.2.1', pluginVersion: '9.0.0' });
    // The same runtime shipped again: the existing engine/9.0.0 matches the
    // candidate bundle byte-for-byte and is reused.
    const root = await makeOldRoot({ cliVersion: '1.2.0', pluginVersion: '9.0.0' });
    for (const [relative, bytes] of candidate.engine) {
      await mkdir(dirname(join(root.oldEngine, ...relative.split('/'))), { recursive: true });
      await writeFile(join(root.oldEngine, ...relative.split('/')), bytes);
    }
    // Simulate new shim tooling in 1.2.1; dist/bin is not covered by bundle.json.
    const tarball = tarForCandidate(candidate, {
      mutate(entries) {
        const index = entries.findIndex((entry) => entry.name === 'package/dist/bin/shim-runtime.mjs');
        entries[index] = {
          ...entries[index],
          data: Buffer.from('// installer 1.2.1 shim runtime\n'),
        };
      },
    });
    await server.setRaw({
      metadata: JSON.stringify(metadataFor(candidate, tarball, server.url)),
      tarball,
    });
    const logs = [];
    const fixedNow = Date.parse('2026-12-20T12:00:00.000Z');
    const result = await runAutoUpdate({
      dataRoot: root.root,
      env: envFor(server.url),
      now: () => fixedNow,
      log: (line) => logs.push(line),
    });
    assert.equal(result.status, 'updated', JSON.stringify(result));
    assert.deepEqual(result.from, { cliVersion: '1.2.0', pluginVersion: '9.0.0' });
    assert.deepEqual(result.to, { cliVersion: '1.2.1', pluginVersion: '9.0.0' });
    const current = await readJsonFile(join(root.root, 'current.json'));
    assert.equal(current.cliVersion, '1.2.1');
    assert.equal(current.pluginVersion, '9.0.0');
    assert.equal(
      await readFile(join(root.root, 'bin', 'shim-runtime.mjs'), 'utf8'),
      '// installer 1.2.1 shim runtime\n',
    );
    assert.deepEqual(await listDir(join(root.root, 'engine')), ['9.0.0']);
    assert.match(
      logs[0],
      /auto-update installed secret-agent-browser-mcps 1\.2\.1 \(runtime 9\.0\.0, was 9\.0\.0\)/,
    );

    // An older bundled runtime is refused even when the package version is newer.
    const older = await makeCandidate({ version: '1.2.2', pluginVersion: '8.9.0' });
    await server.setCandidate(older);
    const olderRoot = await makeOldRoot({ cliVersion: '1.2.1', pluginVersion: '9.0.0' });
    const before = await readFile(join(olderRoot.root, 'current.json'), 'utf8');
    const refused = await runAutoUpdate({
      dataRoot: olderRoot.root,
      env: envFor(server.url),
      now: () => fixedNow,
    });
    assert.equal(refused.status, 'up-to-date');
    assert.equal(refused.reason, 'runtime-not-newer');
    assert.equal(await readFile(join(olderRoot.root, 'current.json'), 'utf8'), before);
    assert.deepEqual(await listDir(join(olderRoot.root, 'engine')), ['9.0.0']);
  } finally {
    await server.close();
  }
});

test('the update lock skips live holders, steals stale or dead-pid locks, and stops concurrent runs', async () => {
  const server = await startRegistry();
  try {
    const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
    await server.setCandidate(candidate);
    const fixedNow = Date.parse('2026-12-20T12:00:00.000Z');
    // Live holder: skip without network.
    {
      const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
      await writeFile(
        join(root.root, 'update.lock'),
        JSON.stringify({ schema: 'sabm-update-lock/1', pid: process.pid, hostname: hostname(), token: 'x' }) +
          '\n',
      );
      server.state.requests.length = 0;
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => fixedNow,
      });
      assert.equal(result.status, 'locked');
      assert.equal(server.state.requests.length, 0);
    }
    // Dead pid with a fresh mtime: stolen.
    {
      const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
      await writeFile(
        join(root.root, 'update.lock'),
        JSON.stringify({
          schema: 'sabm-update-lock/1',
          pid: 2147483646,
          hostname: hostname(),
          token: 'dead',
        }) + '\n',
      );
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => fixedNow,
      });
      assert.equal(result.status, 'updated');
      await assert.rejects(stat(join(root.root, 'update.lock')));
    }
    // Old lock beyond the stale window: stolen even when the pid is alive.
    {
      const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
      const lockPath = join(root.root, 'update.lock');
      await writeFile(
        lockPath,
        JSON.stringify({
          schema: 'sabm-update-lock/1',
          pid: process.pid,
          hostname: hostname(),
          token: 'old',
        }) + '\n',
      );
      const old = new Date(fixedNow - 10 * 60 * 1000);
      await utimes(lockPath, old, old);
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => fixedNow,
      });
      assert.equal(result.status, 'updated');
    }
    // Two concurrent runs: the second sees the held lock and skips; only one
    // tarball download and one switch happen.
    {
      const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
      server.state.requests.length = 0;
      server.state.gateOnTarball = true;
      let releaseGate;
      server.state.gate = new Promise((resolveValue) => {
        releaseGate = resolveValue;
      });
      const first = runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => fixedNow,
      });
      await server.state.tarballReached.promise;
      const second = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => fixedNow,
      });
      assert.equal(second.status, 'locked');
      releaseGate();
      const firstResult = await first;
      assert.equal(firstResult.status, 'updated');
      assert.equal(server.state.requests.filter((request) => request.url.endsWith('.tgz')).length, 1);
      server.state.gateOnTarball = false;
      assert.equal(
        JSON.parse(await readFile(join(root.root, 'current.json'), 'utf8')).pluginVersion,
        '9.0.0',
      );
    }
    const direct = await acquireUpdateLock(await makeOldRoot().then((root) => root.root));
    assert.equal(direct.acquired, true);
    await direct.release();
  } finally {
    await server.close();
  }
});

test('an existing verified engine generation is reused; an unverified one is never overwritten', async () => {
  const server = await startRegistry();
  try {
    const candidate = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
    await server.setCandidate(candidate);
    const fixedNow = Date.parse('2026-12-20T12:00:00.000Z');
    // Verified pre-existing tree: reused and the pointer switches.
    {
      const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
      const target = join(root.root, 'engine', '9.0.0');
      for (const [relative, bytes] of candidate.engine) {
        await mkdir(dirname(join(target, ...relative.split('/'))), { recursive: true });
        await writeFile(join(target, ...relative.split('/')), bytes);
      }
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => fixedNow,
      });
      assert.equal(result.status, 'updated');
      assert.equal(
        JSON.parse(await readFile(join(root.root, 'current.json'), 'utf8')).pluginVersion,
        '9.0.0',
      );
    }
    // Unverified pre-existing tree: refused, bytes untouched.
    {
      const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
      const target = join(root.root, 'engine', '9.0.0');
      await mkdir(target, { recursive: true });
      await writeFile(join(target, 'broker.mjs'), '// live broker tree\n');
      const before = await readFile(join(root.root, 'current.json'), 'utf8');
      const result = await runAutoUpdate({
        dataRoot: root.root,
        env: envFor(server.url),
        now: () => fixedNow,
      });
      assert.equal(result.status, 'failed');
      assert.match(result.error, /engine-exists-unverified/);
      assert.equal(await readFile(join(root.root, 'current.json'), 'utf8'), before);
      assert.equal(await readFile(join(target, 'broker.mjs'), 'utf8'), '// live broker tree\n');
    }
  } finally {
    await server.close();
  }
});

test('stale staging trees are pruned; fresh foreign staging trees are left alone', async () => {
  const server = await startRegistry();
  try {
    const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
    await server.setCandidate(await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' }));
    const fixedNow = Date.parse('2026-12-20T12:00:00.000Z');
    const staging = join(root.root, 'update-staging');
    const stale = join(staging, 'stale-old');
    const fresh = join(staging, 'fresh-other');
    await mkdir(stale, { recursive: true });
    await mkdir(fresh, { recursive: true });
    const old = new Date(fixedNow - 2 * 60 * 60 * 1000);
    await utimes(stale, old, old);
    const result = await runAutoUpdate({
      dataRoot: root.root,
      env: envFor(server.url),
      now: () => fixedNow,
    });
    assert.equal(result.status, 'updated');
    assert.deepEqual(await listDir(staging), ['fresh-other']);
  } finally {
    await server.close();
  }
});

test('a failed update after a successful one keeps the newer runtime and every generation', async () => {
  const server = await startRegistry();
  try {
    const root = await makeOldRoot({ cliVersion: '1.0.0', pluginVersion: '0.0.1' });
    const first = await makeCandidate({ version: '9.0.0', pluginVersion: '9.0.0' });
    await server.setCandidate(first);
    const t0 = Date.parse('2026-12-20T12:00:00.000Z');
    const updated = await runAutoUpdate({ dataRoot: root.root, env: envFor(server.url), now: () => t0 });
    assert.equal(updated.status, 'updated');
    const before = await readFile(join(root.root, 'current.json'), 'utf8');
    // A newer release whose integrity does not match fails; nothing moves.
    const second = await makeCandidate({ version: '10.0.0', pluginVersion: '10.0.0' });
    const tarball = tarForCandidate(second);
    await server.setRaw({
      metadata: JSON.stringify(metadataFor(second, Buffer.from('bad'), server.url)),
      tarball,
    });
    const failed = await runAutoUpdate({
      dataRoot: root.root,
      env: envFor(server.url),
      now: () => t0 + 25 * 60 * 60 * 1000,
    });
    assert.equal(failed.status, 'failed');
    assert.equal(await readFile(join(root.root, 'current.json'), 'utf8'), before);
    assert.deepEqual(await listDir(join(root.root, 'engine')), ['0.0.1', '9.0.0']);
    assert.equal((await listDir(join(root.root, 'backups'))).length, 1);
  } finally {
    await server.close();
  }
});

test('the real npm pack of this installer updates an older root end to end', async () => {
  const packDir = join(tmpdir(), `sabm-auto-update-pack-${process.pid}-${Date.now()}`);
  await mkdir(packDir, { recursive: true });
  const npmCli =
    process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const packed = spawnSync(process.execPath, [npmCli, 'pack', '--json', '--pack-destination', packDir], {
    cwd: INSTALLER_ROOT,
    encoding: 'utf8',
  });
  assert.equal(packed.status, 0, packed.stderr || packed.stdout);
  const tarballName = JSON.parse(packed.stdout)[0].filename;
  const tarballBytes = await readFile(join(packDir, tarballName));
  const manifest = JSON.parse(await readFile(join(INSTALLER_ROOT, 'package.json'), 'utf8'));
  assert.equal(manifest.version, CLI_VERSION);
  const bundle = JSON.parse(await readFile(join(INSTALLER_ROOT, 'dist', 'bundle.json'), 'utf8'));
  const server = await startRegistry();
  try {
    const root = await makeOldRoot({ cliVersion: '1.1.0', pluginVersion: '0.0.1' });
    await server.setRaw({
      metadata: JSON.stringify(metadataFor({ version: manifest.version }, tarballBytes, server.url)),
      tarball: tarballBytes,
    });
    const result = await runAutoUpdate({
      dataRoot: root.root,
      env: envFor(server.url),
      now: () => Date.parse('2026-12-20T12:00:00.000Z'),
    });
    assert.equal(result.status, 'updated', JSON.stringify(result));
    assert.deepEqual(result.to, { cliVersion: manifest.version, pluginVersion: bundle.pluginVersion });
    const current = await readJsonFile(join(root.root, 'current.json'));
    assert.equal(current.pluginVersion, bundle.pluginVersion);
    assert.equal(current.sha256, hashTree(bundle.files));
    const engineDir = join(root.root, 'engine', bundle.pluginVersion);
    for (const [relative, expected] of Object.entries(bundle.files)) {
      assert.equal(sha256(await readFile(join(engineDir, ...relative.split('/')))), expected, relative);
    }
    for (const name of ['run.mjs', 'shim-runtime.mjs', 'auto-update.mjs', 'envelope.mjs']) {
      assert.deepEqual(
        await readFile(join(root.root, 'bin', name)),
        await readFile(join(INSTALLER_ROOT, 'dist', 'bin', name)),
        name,
      );
    }
    assert.deepEqual(await listDir(join(root.root, 'engine')), ['0.0.1', bundle.pluginVersion]);
  } finally {
    await server.close();
  }
});

test('a spawned shim auto-updates then starts the new broker; a second start is throttled', async () => {
  const server = await startRegistry();
  try {
    const tree = await makeTree('codex', 'user');
    const installed = await invoke(
      ['install', 'codex', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
      tree,
    );
    assert.equal(installed.code, 0, installed.out);
    const oldCurrent = await readJsonFile(join(tree.dataRoot, 'current.json'));
    assert.equal(oldCurrent.pluginVersion, '2.31.10');
    const candidate = await makeCandidate({
      version: '9.0.0',
      pluginVersion: '9.0.0',
      broker: defaultBrokerSource('9.0.0'),
    });
    await server.setCandidate(candidate);
    const configBefore = await readFile(tree.target.path);
    const homeBefore = await snapshotTree(tree.home);
    const profilesBefore = await snapshotTree(join(tree.dataRoot, 'profiles'));
    const settingsBefore = await snapshotTree(join(tree.dataRoot, 'settings.d'));
    const { STEALTH_AUTO_UPDATE: _disabled, ...base } = envForHome(tree);
    const env = {
      ...base,
      STEALTH_DATA_DIR: tree.dataRoot,
      STEALTH_AUTO_UPDATE_REGISTRY: server.url,
      STEALTH_HARNESS: 'codex',
      STEALTH_ENGINE: 'cloak',
    };
    const child = await spawnShimAsync(
      [shimPath(tree.dataRoot), '--harness', 'codex', '--entry', 'cloakbrowser'],
      { env, cwd: tree.project },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.match(
      child.stderr,
      /sabm shim: auto-update installed secret-agent-browser-mcps 9\.0\.0 \(runtime 9\.0\.0, was 2\.31\.10\)/,
    );
    assert.ok(
      child.stderr.includes(`SABM_BROKER=9.0.0;cloak;${tree.dataRoot}`),
      `new broker did not run: ${child.stderr}`,
    );
    const current = await readJsonFile(join(tree.dataRoot, 'current.json'));
    assert.equal(current.pluginVersion, '9.0.0');
    assert.ok(await stat(join(tree.dataRoot, 'engine', '2.31.10', 'broker.mjs')));
    assert.deepEqual(await readFile(tree.target.path), configBefore);
    assert.deepEqual(await snapshotTree(tree.home), homeBefore);
    assert.deepEqual(await snapshotTree(join(tree.dataRoot, 'profiles')), profilesBefore);
    assert.deepEqual(await snapshotTree(join(tree.dataRoot, 'settings.d')), settingsBefore);
    const requestsAfterFirst = server.state.requests.length;
    assert.equal(requestsAfterFirst, 2);
    const second = await spawnShimAsync(
      [shimPath(tree.dataRoot), '--harness', 'codex', '--entry', 'cloakbrowser'],
      { env, cwd: tree.project },
    );
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /sabm shim: auto-update (installed|failed|skipped)/);
    assert.ok(second.stderr.includes('SABM_BROKER=9.0.0;cloak;'), second.stderr);
    assert.equal(server.state.requests.length, requestsAfterFirst);
  } finally {
    await server.close();
  }
});

test('list reports the auto-update policy and state read-only', async () => {
  const tree = await makeTree('codex', 'user');
  const installed = await invoke(
    ['install', 'codex', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);
  await writeFile(
    join(tree.dataRoot, 'update-check.json'),
    JSON.stringify({
      schema: 'sabm-update-state/1',
      lastCheckAt: '2026-12-20T12:00:00.000Z',
      registry: 'https://registry.npmjs.org',
      result: 'up-to-date',
      latest: '1.1.4',
    }) + '\n',
  );
  const before = await snapshotTree(tree.root);
  const disabled = await invoke(['list', '--json', '--data-root', tree.dataRoot], tree);
  assert.equal(disabled.code, 0, disabled.out);
  assert.equal(disabled.jsonLines[0].autoUpdate.enabled, false);
  assert.equal(disabled.jsonLines[0].autoUpdate.disabledBy, 'STEALTH_AUTO_UPDATE');
  assert.equal(disabled.jsonLines[0].autoUpdate.state.result, 'up-to-date');
  assert.equal(disabled.jsonLines[0].autoUpdate.checkIntervalHours, 24);
  const enabled = await invoke(['list', '--json', '--data-root', tree.dataRoot], tree, {
    env: { STEALTH_AUTO_UPDATE: '1' },
  });
  assert.equal(enabled.jsonLines[0].autoUpdate.enabled, true);
  assert.equal(enabled.jsonLines[0].autoUpdate.enabledSource, 'env');
  assert.equal(enabled.jsonLines[0].autoUpdate.registry, 'https://registry.npmjs.org');
  assert.equal(enabled.jsonLines[0].autoUpdate.registrySource, 'default');
  assert.deepEqual(enabled.jsonLines[0].writes, []);
  assert.deepEqual(await snapshotTree(tree.root), before);
});

test('sabm update refuses to silently downgrade a newer selected runtime, while --from stays deliberate', async () => {
  const tree = await makeTree('antigravity', 'user');
  const installed = await invoke(
    ['install', 'antigravity', '--from', SCHEMA_FROM, '--data-root', tree.dataRoot, '--json'],
    tree,
  );
  assert.equal(installed.code, 0, installed.out);
  const currentPath = join(tree.dataRoot, 'current.json');
  const newer = JSON.parse(await readFile(currentPath, 'utf8'));
  newer.pluginVersion = '9.9.0';
  newer.cliVersion = '9.9.0';
  await writeFile(currentPath, `${JSON.stringify(newer, null, 2)}\n`);
  const before = await snapshotTree(tree.root);
  const refused = await invoke(['update', '--json', '--data-root', tree.dataRoot], tree);
  assert.equal(refused.code, 0, refused.out);
  assert.equal(refused.jsonLines[0].downgrade, true);
  assert.equal(refused.jsonLines[0].changed, false);
  assert.match(refused.jsonLines[0].reason, /update the CLI instead/);
  assert.deepEqual(refused.jsonLines[0].writes, []);
  assert.deepEqual(await snapshotTree(tree.root), before);

  const priorTree = join(tree.root, 'prior-tree');
  await cp(SCHEMA_FROM, priorTree, { recursive: true });
  const manifestPath = join(priorTree, '.claude-plugin', 'plugin.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, version: '0.0.1' }));
  const deliberate = await invoke(
    ['update', '--from', priorTree, '--json', '--data-root', tree.dataRoot],
    tree,
  );
  assert.equal(deliberate.code, 0, deliberate.out);
  assert.equal(deliberate.jsonLines[0].current.pluginVersion, '0.0.1');
  assert.ok(deliberate.jsonLines[0].writes.length > 0);
});
