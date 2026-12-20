// Release parity guard: a plugin runtime change must ship with a matching
// installer release. Compares base..HEAD and, when anything under shared/core
// or a plugin runtime changed (or a plugin.json version moved), requires:
//   - plugins/*/.claude-plugin/plugin.json versions were bumped together
//   - installer/package.json version is strictly greater than at base
//   - installer/dist/bundle.json (built from HEAD) carries the same pluginVersion
//     and cliVersion
// Offline and dependency-free: only git and the built bundle file are read.
// Base resolution: --base <ref>, SABM_PARITY_BASE, GITHUB_BASE_REF (pull
// requests), GITHUB_BEFORE/GITHUB_EVENT_NAME=push (previous commit), then
// origin/main or HEAD^. Without a base it prints a notice and exits 0.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..', '..');
const STABLE_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PLUGIN_MANIFEST_RE = /^plugins\/([^/]+)\/\.claude-plugin\/plugin\.json$/;

function compareVersions(left, right) {
  const parse = (value) =>
    String(value ?? '')
      .split(/[.+-]/)
      .map((part) => Number(part) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function git(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? result.error?.message ?? '',
  };
}

function refExists(root, ref) {
  return git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status === 0;
}

function mergeBase(root, ref) {
  const result = git(root, ['merge-base', 'HEAD', ref]);
  if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();
  return null;
}

export function resolveBase({ root, env = process.env, argv = [] }) {
  const baseIndex = argv.indexOf('--base');
  if (baseIndex !== -1) {
    const explicit = argv[baseIndex + 1];
    if (!explicit) return { base: null, reason: '--base needs a ref' };
    const commit = mergeBase(root, explicit) ?? (refExists(root, explicit) ? explicit : null);
    if (!commit) return { base: null, reason: `base ref ${explicit} was not found` };
    return { base: commit, source: `--base ${explicit}` };
  }
  const named = typeof env.SABM_PARITY_BASE === 'string' ? env.SABM_PARITY_BASE.trim() : '';
  if (named !== '') {
    const commit = mergeBase(root, named) ?? (refExists(root, named) ? named : null);
    if (!commit) return { base: null, reason: `SABM_PARITY_BASE ref ${named} was not found` };
    return { base: commit, source: 'SABM_PARITY_BASE' };
  }
  const prBase = typeof env.GITHUB_BASE_REF === 'string' ? env.GITHUB_BASE_REF.trim() : '';
  if (prBase !== '') {
    for (const candidate of [`origin/${prBase}`, prBase, `refs/remotes/origin/${prBase}`]) {
      const commit = mergeBase(root, candidate) ?? (refExists(root, candidate) ? candidate : null);
      if (commit) return { base: commit, source: `GITHUB_BASE_REF ${candidate}` };
    }
    return { base: null, reason: `GITHUB_BASE_REF ${prBase} is not available locally` };
  }
  const eventName = typeof env.GITHUB_EVENT_NAME === 'string' ? env.GITHUB_EVENT_NAME : '';
  const before = typeof env.GITHUB_BEFORE === 'string' ? env.GITHUB_BEFORE.trim() : '';
  const usableBefore =
    /^[0-9a-f]{40}$/i.test(before) && !/^0+$/.test(before) && refExists(root, before) ? before : null;
  if (eventName === 'push' || before !== '') {
    if (usableBefore) return { base: usableBefore, source: 'GITHUB_BEFORE' };
    if (refExists(root, 'HEAD^')) {
      return { base: git(root, ['rev-parse', 'HEAD^']).stdout.trim(), source: 'previous commit' };
    }
    return { base: null, reason: 'push event has no previous commit' };
  }
  const originMain = mergeBase(root, 'origin/main');
  if (originMain) return { base: originMain, source: 'origin/main' };
  if (refExists(root, 'HEAD^')) {
    return { base: git(root, ['rev-parse', 'HEAD^']).stdout.trim(), source: 'previous commit' };
  }
  return { base: null, reason: 'no origin/main and no parent commit' };
}

function pluginManifestsAt(root, ref) {
  const listed = git(root, ['ls-tree', '-r', '--name-only', ref, '--', 'plugins']);
  if (listed.status !== 0) throw new Error(`git ls-tree failed: ${listed.stderr.trim()}`);
  const plugins = {};
  for (const path of listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)) {
    const match = PLUGIN_MANIFEST_RE.exec(path);
    if (!match) continue;
    const shown = git(root, ['show', `${ref}:${path}`]);
    if (shown.status !== 0) throw new Error(`git show ${ref}:${path} failed`);
    let parsed;
    try {
      parsed = JSON.parse(shown.stdout);
    } catch {
      throw new Error(`plugins/${match[1]}/.claude-plugin/plugin.json at ${ref} is not valid JSON`);
    }
    if (typeof parsed.version !== 'string' || !STABLE_RE.test(parsed.version)) {
      throw new Error(
        `plugins/${match[1]}/.claude-plugin/plugin.json at ${ref} has no stable semver version`,
      );
    }
    plugins[match[1]] = parsed.version;
  }
  return plugins;
}

function jsonAt(root, ref, path) {
  const shown = git(root, ['show', `${ref}:${path}`]);
  if (shown.status !== 0) return null;
  try {
    return JSON.parse(shown.stdout);
  } catch {
    return undefined;
  }
}

export function isRuntimePath(path) {
  if (path.startsWith('shared/core/')) return true;
  if (!path.startsWith('plugins/')) return false;
  const segments = path.split('/');
  if (segments.length < 2) return false;
  return segments[segments.length - 1] !== 'README.md';
}

export function evaluateParity({ root, base, head = 'HEAD', bundlePath } = {}) {
  const diff = git(root, ['diff', '--name-only', '--no-renames', base, head]);
  if (diff.status !== 0) throw new Error(`git diff ${base}..${head} failed: ${diff.stderr.trim()}`);
  const changedFiles = diff.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const runtimeChanges = changedFiles.filter(isRuntimePath);
  const basePlugins = pluginManifestsAt(root, base);
  const headPlugins = pluginManifestsAt(root, head);
  const pluginIds = [...new Set([...Object.keys(basePlugins), ...Object.keys(headPlugins)])].sort();
  const versionChanged = pluginIds.filter((id) => basePlugins[id] !== headPlugins[id]);
  const triggered = versionChanged.length > 0 || runtimeChanges.length > 0;
  const violations = [];
  const result = {
    base,
    head,
    triggered,
    versionChanged,
    runtimeChanges,
    changedFiles,
    headPlugins,
    basePlugins,
    violations,
  };
  if (!triggered) return result;
  const headInstaller = jsonAt(root, head, 'installer/package.json');
  const baseInstaller = jsonAt(root, base, 'installer/package.json');
  const headInstallerVersion =
    headInstaller && typeof headInstaller.version === 'string' ? headInstaller.version : null;
  const baseInstallerVersion =
    baseInstaller && typeof baseInstaller.version === 'string' ? baseInstaller.version : null;
  result.headInstallerVersion = headInstallerVersion;
  result.baseInstallerVersion = baseInstallerVersion;
  if (!headInstallerVersion) {
    violations.push('installer/package.json is missing or has no version');
  } else if (baseInstallerVersion && compareVersions(headInstallerVersion, baseInstallerVersion) <= 0) {
    violations.push(
      `installer/package.json version must be bumped when the plugin runtime changes (base ${baseInstallerVersion}, head ${headInstallerVersion})`,
    );
  }
  if (runtimeChanges.length > 0 && versionChanged.length === 0) {
    violations.push(
      `plugin runtime changed (${runtimeChanges.slice(0, 5).join(', ')}${runtimeChanges.length > 5 ? ', ...' : ''}) but no plugins/*/.claude-plugin/plugin.json version was bumped`,
    );
  }
  const resolvedBundlePath = bundlePath ?? join(root, 'installer', 'dist', 'bundle.json');
  let bundle = null;
  try {
    bundle = JSON.parse(readFileSync(resolvedBundlePath, 'utf8'));
  } catch {
    violations.push(
      `installer/dist/bundle.json is missing or unreadable (${resolvedBundlePath}); build the installer bundle first`,
    );
  }
  if (bundle) {
    if (bundle.schema !== 'sabm-bundle/1') {
      violations.push('installer/dist/bundle.json has an unexpected schema');
    }
    if (headInstallerVersion && bundle.cliVersion !== headInstallerVersion) {
      violations.push(
        `installer/dist/bundle.json cliVersion ${JSON.stringify(bundle.cliVersion)} does not match installer/package.json ${headInstallerVersion}`,
      );
    }
    for (const id of Object.keys(headPlugins).sort()) {
      if (bundle.pluginVersion !== headPlugins[id]) {
        violations.push(
          `installer/dist/bundle.json pluginVersion ${JSON.stringify(bundle.pluginVersion)} does not match plugins/${id}/.claude-plugin/plugin.json ${headPlugins[id]}`,
        );
      }
    }
  }
  return result;
}

export async function runCheck({
  root = DEFAULT_ROOT,
  env = process.env,
  argv = [],
  stdout = process.stdout,
  bundlePath,
} = {}) {
  const rootIndex = argv.indexOf('--root');
  const effectiveRoot =
    rootIndex !== -1 && argv[rootIndex + 1] ? resolve(argv[rootIndex + 1]) : resolve(root);
  if (git(effectiveRoot, ['rev-parse', '--is-inside-work-tree']).status !== 0) {
    stdout.write('release-parity: skipped (not a git checkout)\n');
    return 0;
  }
  const resolved = resolveBase({ root: effectiveRoot, env, argv });
  if (!resolved.base) {
    stdout.write(`release-parity: skipped (no base commit: ${resolved.reason ?? 'unavailable'})\n`);
    return 0;
  }
  let result;
  try {
    result = evaluateParity({ root: effectiveRoot, base: resolved.base, bundlePath });
  } catch (error) {
    stdout.write(`release-parity: FAIL ${error.message}\n`);
    return 1;
  }
  const range = `${result.base.slice(0, 7)}..${result.head}`;
  if (result.violations.length > 0) {
    for (const violation of result.violations) stdout.write(`release-parity: FAIL ${violation}\n`);
    stdout.write(
      `release-parity: FAIL ${result.violations.length} violation(s) between ${range} (base from ${resolved.source})\n`,
    );
    return 1;
  }
  if (!result.triggered) {
    stdout.write(`release-parity: ok (no plugin runtime change between ${range})\n`);
    return 0;
  }
  stdout.write(
    `release-parity: ok (plugin ${result.versionChanged.join(', ') || 'runtime-only'} change with installer ${result.baseInstallerVersion ?? 'n/a'} -> ${result.headInstallerVersion}, bundle ${result.headInstallerVersion} / ${Object.values(result.headPlugins).join(', ')}, between ${range}, base from ${resolved.source})\n`,
  );
  return 0;
}

const direct =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(resolve(process.argv[1])).href === pathToFileURL(SCRIPT_PATH).href;
if (direct) {
  const code = await runCheck({ argv: process.argv.slice(2) });
  process.exitCode = code;
}
