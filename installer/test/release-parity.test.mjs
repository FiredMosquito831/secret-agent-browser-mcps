import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { isRuntimePath } from '../scripts/check-release-parity.mjs';
import { INSTALLER_ROOT } from './helpers.mjs';

const SCRIPT = join(INSTALLER_ROOT, 'scripts', 'check-release-parity.mjs');
const BASE_CLI = '1.1.4';
const BASE_PLUGIN = '2.29.0';

function git(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function writeFileDeep(root, relative, text) {
  const path = join(root, ...relative.split('/'));
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text);
}

async function writeJson(root, relative, value) {
  await writeFileDeep(root, relative, `${JSON.stringify(value, null, 2)}\n`);
}

async function makeRepo() {
  const root = await mkdtemp(join(tmpdir(), 'sabm-parity-'));
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'parity@example.invalid']);
  git(root, ['config', 'user.name', 'Parity Test']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  await writeFileDeep(root, '.gitignore', 'installer/dist/\n');
  await writeJson(root, 'plugins/cloakbrowser/.claude-plugin/plugin.json', {
    name: 'cloakbrowser',
    version: BASE_PLUGIN,
  });
  await writeJson(root, 'plugins/camoufox/.claude-plugin/plugin.json', {
    name: 'camoufox',
    version: BASE_PLUGIN,
  });
  await writeFileDeep(root, 'shared/core/lib/example.mjs', 'export const value = 1;\n');
  await writeJson(root, 'installer/package.json', {
    name: 'secret-agent-browser-mcps',
    version: BASE_CLI,
  });
  await writeFileDeep(root, 'README.md', '# readme\n');
  await writeFileDeep(root, 'installer/README.md', '# installer readme\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  return { root, base: git(root, ['rev-parse', 'HEAD']) };
}

async function commitAll(root, message = 'change') {
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']);
}

async function writeBundle(root, { cliVersion, pluginVersion }) {
  await writeJson(root, 'installer/dist/bundle.json', {
    schema: 'sabm-bundle/1',
    cliVersion,
    pluginVersion,
    files: {},
  });
}

async function bumpPlugins(root, version) {
  for (const plugin of ['cloakbrowser', 'camoufox']) {
    await writeJson(root, `plugins/${plugin}/.claude-plugin/plugin.json`, {
      name: plugin,
      version,
    });
  }
}

async function setInstaller(root, version) {
  await writeJson(root, 'installer/package.json', { name: 'secret-agent-browser-mcps', version });
}

function parityEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of ['GITHUB_BASE_REF', 'GITHUB_BEFORE', 'GITHUB_EVENT_NAME', 'SABM_PARITY_BASE']) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

function runParity(root, { env = {}, args = [] } = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], {
    cwd: root,
    env: parityEnv(env),
    encoding: 'utf8',
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}

test('runtime paths cover shared/core and plugin files but not READMEs or other trees', () => {
  assert.equal(isRuntimePath('shared/core/lib/profile.mjs'), true);
  assert.equal(isRuntimePath('plugins/cloakbrowser/broker.mjs'), true);
  assert.equal(isRuntimePath('plugins/cloakbrowser/.claude-plugin/plugin.json'), true);
  assert.equal(isRuntimePath('plugins/cloakbrowser/engines/cloak.json'), true);
  assert.equal(isRuntimePath('plugins/cloakbrowser/README.md'), false);
  assert.equal(isRuntimePath('plugins/cloakbrowser/engines/README.md'), false);
  assert.equal(isRuntimePath('README.md'), false);
  assert.equal(isRuntimePath('installer/src/engine.mjs'), false);
  assert.equal(isRuntimePath('docs/README.md'), false);
});

test('documentation-only changes pass without an installer bump', async () => {
  const repo = await makeRepo();
  await writeFileDeep(repo.root, 'README.md', '# readme changed\n');
  await writeFileDeep(repo.root, 'installer/README.md', '# installer readme changed\n');
  await writeFileDeep(repo.root, 'plugins/cloakbrowser/README.md', 'plugin docs\n');
  await commitAll(repo.root);
  const result = runParity(repo.root);
  assert.equal(result.status, 0, result.out + result.err);
  assert.match(result.out, /release-parity: ok \(no plugin runtime change between/);
});

test('a matching plugin bump, shared-core change, installer bump and bundle passes', async () => {
  const repo = await makeRepo();
  await bumpPlugins(repo.root, '2.30.0');
  await setInstaller(repo.root, '1.2.0');
  await writeFileDeep(repo.root, 'shared/core/lib/example.mjs', 'export const value = 2;\n');
  await writeBundle(repo.root, { cliVersion: '1.2.0', pluginVersion: '2.30.0' });
  await commitAll(repo.root);
  const result = runParity(repo.root);
  assert.equal(result.status, 0, result.out + result.err);
  assert.match(
    result.out,
    /release-parity: ok \(plugin camoufox, cloakbrowser change with installer 1\.1\.4 -> 1\.2\.0, bundle 1\.2\.0 \/ 2\.30\.0, 2\.30\.0/,
  );
});

test('a plugin bump without an installer bump fails', async () => {
  const repo = await makeRepo();
  await bumpPlugins(repo.root, '2.30.0');
  await writeBundle(repo.root, { cliVersion: '1.2.0', pluginVersion: '2.30.0' });
  await commitAll(repo.root);
  const result = runParity(repo.root);
  assert.equal(result.status, 1, result.out);
  assert.match(
    result.out,
    /FAIL installer\/package\.json version must be bumped when the plugin runtime changes \(base 1\.1\.4, head 1\.1\.4\)/,
  );
});

test('a shared-core change with installer bump but no plugin version bump fails', async () => {
  const repo = await makeRepo();
  await writeFileDeep(repo.root, 'shared/core/lib/example.mjs', 'export const value = 3;\n');
  await setInstaller(repo.root, '1.2.0');
  await writeBundle(repo.root, { cliVersion: '1.2.0', pluginVersion: BASE_PLUGIN });
  await commitAll(repo.root);
  const result = runParity(repo.root);
  assert.equal(result.status, 1, result.out);
  assert.match(result.out, /but no plugins\/\*\/\.claude-plugin\/plugin\.json version was bumped/);
});

test('a stale or mismatched built bundle fails', async () => {
  // Bundle pluginVersion still names the previous runtime.
  {
    const repo = await makeRepo();
    await bumpPlugins(repo.root, '2.30.0');
    await setInstaller(repo.root, '1.2.0');
    await writeBundle(repo.root, { cliVersion: '1.2.0', pluginVersion: BASE_PLUGIN });
    await commitAll(repo.root);
    const result = runParity(repo.root);
    assert.equal(result.status, 1, result.out);
    assert.match(
      result.out,
      /FAIL installer\/dist\/bundle\.json pluginVersion "2\.29\.0" does not match plugins\/cloakbrowser\/\.claude-plugin\/plugin\.json 2\.30\.0/,
    );
    assert.match(result.out, /does not match plugins\/camoufox/);
  }
  // Bundled cliVersion is stale.
  {
    const repo = await makeRepo();
    await bumpPlugins(repo.root, '2.30.0');
    await setInstaller(repo.root, '1.2.0');
    await writeBundle(repo.root, { cliVersion: BASE_CLI, pluginVersion: '2.30.0' });
    await commitAll(repo.root);
    const result = runParity(repo.root);
    assert.equal(result.status, 1, result.out);
    assert.match(
      result.out,
      /bundle\.json cliVersion "1\.1\.4" does not match installer\/package\.json 1\.2\.0/,
    );
  }
  // Plugins out of lockstep: only one plugin moved.
  {
    const repo = await makeRepo();
    await writeJson(repo.root, 'plugins/cloakbrowser/.claude-plugin/plugin.json', {
      name: 'cloakbrowser',
      version: '2.30.0',
    });
    await setInstaller(repo.root, '1.2.0');
    await writeBundle(repo.root, { cliVersion: '1.2.0', pluginVersion: '2.30.0' });
    await commitAll(repo.root);
    const result = runParity(repo.root);
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /does not match plugins\/camoufox\/\.claude-plugin\/plugin\.json 2\.29\.0/);
  }
  // Built bundle missing entirely.
  {
    const repo = await makeRepo();
    await bumpPlugins(repo.root, '2.30.0');
    await setInstaller(repo.root, '1.2.0');
    await commitAll(repo.root);
    const result = runParity(repo.root);
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /bundle\.json is missing or unreadable/);
  }
});

test('push events compare the previous commit and skip gracefully without one', async () => {
  // A single commit has no previous commit: skip, exit 0.
  const single = await makeRepo();
  const skipped = runParity(single.root, {
    env: { GITHUB_EVENT_NAME: 'push', GITHUB_BEFORE: '0'.repeat(40) },
  });
  assert.equal(skipped.status, 0, skipped.out + skipped.err);
  assert.match(skipped.out, /release-parity: skipped \(no base commit: push event has no previous commit\)/);

  const repo = await makeRepo();
  await bumpPlugins(repo.root, '2.30.0');
  await setInstaller(repo.root, '1.2.0');
  await writeBundle(repo.root, { cliVersion: '1.2.0', pluginVersion: '2.30.0' });
  const pushed = await commitAll(repo.root, 'release');
  const pushWithBefore = runParity(repo.root, {
    env: { GITHUB_EVENT_NAME: 'push', GITHUB_BEFORE: repo.base },
  });
  assert.equal(pushWithBefore.status, 0, pushWithBefore.out + pushWithBefore.err);
  assert.match(pushWithBefore.out, /release-parity: ok \(plugin camoufox, cloakbrowser change/);
  assert.match(pushWithBefore.out, new RegExp(`between ${repo.base.slice(0, 7)}\\.\\.HEAD`));

  const zeroBefore = runParity(repo.root, {
    env: { GITHUB_EVENT_NAME: 'push', GITHUB_BEFORE: '0'.repeat(40) },
  });
  assert.equal(zeroBefore.status, 0, zeroBefore.out + zeroBefore.err);
  assert.match(zeroBefore.out, /release-parity: ok \(plugin camoufox, cloakbrowser change/);

  // A docs-only follow-up compares only the previous commit (the release), so
  // it passes without re-evaluating the release commit.
  await writeFileDeep(repo.root, 'README.md', '# readme follow-up\n');
  await commitAll(repo.root, 'docs');
  const followUp = runParity(repo.root, {
    env: { GITHUB_EVENT_NAME: 'push', GITHUB_BEFORE: pushed },
  });
  assert.equal(followUp.status, 0, followUp.out + followUp.err);
  assert.match(followUp.out, /release-parity: ok \(no plugin runtime change between/);
});

test('pull requests compare against GITHUB_BASE_REF through the merge base', async () => {
  const repo = await makeRepo();
  git(repo.root, ['update-ref', 'refs/remotes/origin/main', repo.base]);
  const docsOnly = runParity(repo.root, { env: { GITHUB_BASE_REF: 'main' } });
  assert.equal(docsOnly.status, 0, docsOnly.out + docsOnly.err);
  assert.match(docsOnly.out, /no plugin runtime change/);

  await bumpPlugins(repo.root, '2.30.0');
  await setInstaller(repo.root, '1.2.0');
  await writeBundle(repo.root, { cliVersion: '1.2.0', pluginVersion: '2.30.0' });
  await commitAll(repo.root);
  const release = runParity(repo.root, { env: { GITHUB_BASE_REF: 'main' } });
  assert.equal(release.status, 0, release.out + release.err);
  assert.match(release.out, /release-parity: ok \(plugin camoufox, cloakbrowser change/);
  assert.match(release.out, /base from GITHUB_BASE_REF origin\/main/);

  // Missing PR base ref is a visible skip, never a silent pass that looks checked.
  const missing = runParity(repo.root, { env: { GITHUB_BASE_REF: 'release-9' } });
  assert.equal(missing.status, 0, missing.out);
  assert.match(missing.out, /release-parity: skipped \(no base commit: GITHUB_BASE_REF release-9/);
});

test('an explicit --base works without CI environment and without origin/main', async () => {
  const repo = await makeRepo();
  await bumpPlugins(repo.root, '2.30.0');
  await setInstaller(repo.root, '1.2.0');
  await writeBundle(repo.root, { cliVersion: '1.2.0', pluginVersion: '2.30.0' });
  await commitAll(repo.root);
  const viaArg = runParity(repo.root, { args: ['--base', repo.base] });
  assert.equal(viaArg.status, 0, viaArg.out + viaArg.err);
  assert.match(viaArg.out, /base from --base/);
  const viaEnv = runParity(repo.root, { env: { SABM_PARITY_BASE: repo.base } });
  assert.equal(viaEnv.status, 0, viaEnv.out + viaEnv.err);
  assert.match(viaEnv.out, /base from SABM_PARITY_BASE/);
  const notRepo = await mkdtemp(join(tmpdir(), 'sabm-parity-plain-'));
  // TMPDIR can live inside this repository checkout; stop git from walking up
  // into an ancestor .git so the plain directory is really "not a checkout".
  const skipped = runParity(notRepo, { env: { GIT_CEILING_DIRECTORIES: dirname(notRepo) } });
  assert.equal(skipped.status, 0, skipped.out + skipped.err);
  assert.match(skipped.out, /skipped \(not a git checkout\)/);
});
