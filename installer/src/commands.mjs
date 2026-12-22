// Result builders for the Phase 1 writing surface. Every command returns a
// sabm/1 success envelope; real writes are listed, dry runs and no-ops are not.
import { readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SabmError, success } from './envelope.mjs';
import { getHarness, resolveTarget } from './harnesses.mjs';
import { detectEol, detectIndent, inspectConfig, parseText } from './parsers.mjs';
import { isInsideClaudePluginData, resolveDataRoot, shimPath } from './paths.mjs';
import { loadSchema, effectiveSettings } from './schema.mjs';
import { parseKeyValue, validateAll, validateSettingValue } from './schema-validation.mjs';
import {
  assertDocumentKey,
  brokerPrecedence,
  cliLogicalWinner,
  readDocument,
  scopeValues,
  settingsDocumentPath,
  writeSettingsValues,
} from './settings-documents.mjs';
import { SETTINGS_ENV_NAMES } from '../vendor/lib/settings-precedence.mjs';
import { describeAutoUpdate } from './auto-update.mjs';
import {
  compareVersions,
  materialise,
  loadBundle,
  pruneEngines,
  readCurrent,
  readManifest,
  verifyEngineTree,
  shimFilesPresent,
  writeManifest,
  treeEnginePin,
  treeEngineId,
  CLI_VERSION,
} from './engine.mjs';
import {
  findJsonObject,
  findTomlEntry,
  insertJsonPath,
  insertJsonProperty,
  jsonProperties,
  removeEmptyParentChain,
  removeJsonProperty,
  removeTomlEntry,
  insertTomlEntry,
  spliceText,
} from './spans.mjs';
import { composeEnvironment } from './shim-runtime.mjs';

export const ENGINE_IDS = ['cloak', 'playwright', 'camoufox', 'camoufox-native', 'kameleo'];
const WRITABLE_HARNESSES = new Set(['claude-code', 'codex', 'antigravity', 'opencode']);
const D0_NOTICE =
  'Claude Code plugin-management installs are configured only through /plugin -> Configure. The npm/npx path is disjoint; no values are written by this CLI.';
function assertWritableHarness(harnessId, command) {
  if (!harnessId || WRITABLE_HARNESSES.has(harnessId)) return;
  throw new SabmError(
    'refused',
    'unsupported-harness',
    `${command} has no Phase 1 writer for ${harnessId}; only codex, antigravity and opencode are written (claude-code is print-only).`,
    `Run ${command} with codex, antigravity, opencode or claude-code.`,
  );
}

function claudeCommands(engine) {
  return [
    'claude plugin marketplace add FiredMosquito831/secret-agent-browser-mcps',
    'claude plugin install cloakbrowser@cloakbrowser-mcp',
    `printf '%s' '{"browser_engine":"${engine}"}' | claude plugin configure cloakbrowser@cloakbrowser-mcp --values-stdin`,
    'claude plugin list --json',
  ];
}

function harnessList(value) {
  if (value === undefined || value === null) return undefined;
  return Array.isArray(value) ? value : [value];
}

// The env object of one parsed harness entry: TOML/JSON entries carry `env`,
// OpenCode entries carry `environment`. Only string values are returned.
export function entryEnvironment(entry) {
  if (!entry || typeof entry !== 'object') return {};
  const raw = entry.env ?? entry.environment;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const values = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') values[key] = value;
  }
  return values;
}

// Names recorded in manifest.json `entries` (keys are harness:scope:name; a name
// may itself contain colons, so only the first two segments split).
export function manifestEntryNames(manifest, harness, scope = undefined) {
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : [];
  const names = [];
  for (const key of entries) {
    if (typeof key !== 'string') continue;
    const [entryHarness, entryScope, ...rest] = key.split(':');
    const name = rest.join(':');
    if (entryHarness !== harness || name === '') continue;
    if (scope !== undefined && entryScope !== scope) continue;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

// Q11 (#72): doctor resolves the entry name from manifest.json `entries` for
// its harness and scope; --name stays an explicit override, and a tree with no
// manifest record keeps the historical `cloakbrowser` default.
function doctorEntryNames(manifest, harness, scope, explicitName) {
  if (explicitName !== undefined && explicitName !== null && explicitName !== '') {
    return [{ name: explicitName, source: 'name option' }];
  }
  const recorded = manifestEntryNames(manifest, harness, scope);
  if (recorded.length > 0) return recorded.map((name) => ({ name, source: 'manifest.json' }));
  return [{ name: 'cloakbrowser', source: 'default' }];
}

function unknownEngine(engine) {
  return Object.assign(new Error(`Unknown engine "${engine}".`), {
    code: 'usage',
    kind: 'unknown-engine',
    remedy: `Use one of: ${ENGINE_IDS.join(', ')}.`,
  });
}

function engineMismatch(message, remedy) {
  return new SabmError('refused', 'engine-mismatch', message, remedy);
}

function entryValue(
  target,
  {
    name,
    dataRoot,
    harness,
    engine = 'cloak',
    eol = '\n',
    indent = '  ',
    node = 'node',
    disabled = false,
    enabled = false,
  },
) {
  const shim = shimPath(dataRoot);
  const q = (value) => JSON.stringify(String(value));
  // 2.28.0 (#72): the engine choice is persisted in the managed entry env, in
  // the same place as STEALTH_DATA_DIR. The shim gives the entry env (host
  // environment) precedence over settings documents.
  const env = { STEALTH_DATA_DIR: dataRoot, STEALTH_HARNESS: harness, STEALTH_ENGINE: engine };
  if (target.format === 'toml') {
    const tableName = /^[A-Za-z0-9_-]+$/.test(name) ? name : q(name);
    const lines = [
      `[mcp_servers.${tableName}]`,
      `command = ${q(node)}`,
      `args = ${JSON.stringify([shim, '--harness', harness, '--entry', name])}`,
      'startup_timeout_sec = 60',
    ];
    if (disabled || enabled) lines.push(`enabled = ${enabled ? 'true' : 'false'}`);
    lines.push('', `[mcp_servers.${tableName}.env]`);
    for (const [key, value] of Object.entries(env)) lines.push(`${key} = ${q(value)}`);
    return lines.join(eol);
  }
  if (target.format === 'json') {
    const body = [
      `"command": ${q(node)}`,
      `"args": ${JSON.stringify([shim, '--harness', harness, '--entry', name])}`,
      `"env": ${JSON.stringify(env)}`,
      '"timeoutSeconds": 600',
    ];
    if (disabled) body.push('"disabled": true');
    if (enabled) body.push('"disabled": false');
    return `{${eol}${body.map((line) => `${indent}${line}`).join(`,${eol}`)}${eol}}`;
  }
  const body = [
    '"type": "local"',
    `"command": ${JSON.stringify([node, shim, '--harness', harness, '--entry', name])}`,
    `"environment": ${JSON.stringify(env)}`,
  ];
  if (disabled) body.push('"disabled": true');
  if (enabled) body.push('"disabled": false');
  return `{${eol}${body.map((line) => `${indent}${line}`).join(`,${eol}`)}${eol}}`;
}

function refusalsFor(state, target, name) {
  if (state.status === 'unparseable') {
    throw new SabmError(
      'refused',
      'parse-error',
      `${target.path} does not parse as ${target.format}; refusing to edit it.`,
      'Fix the file with an editor, then try again.',
    );
  }
  if (state.status === 'foreign') {
    throw new SabmError(
      'refused',
      'foreign-entry',
      `A different entry named "${name}" exists in ${target.path} at ${target.keyLabel.replace('<name>', name)}; refusing to replace it.`,
      'Choose another --name or remove the foreign entry with the harness, then try again.',
    );
  }
  if (['read-only-file', 'directory'].includes(state.status)) {
    throw new SabmError(
      'refused',
      state.status,
      state.message ?? `${target.path} is not a writable regular file.`,
      'Use a writable regular file.',
    );
  }
}

function planEdit(text, target, name, value, remove = false) {
  if (target.format === 'toml') {
    const existing = findTomlEntry(text, name);
    if (remove) {
      if (!existing) return null;
      return { ...removeTomlEntry(text, existing), action: 'remove' };
    }
    return existing
      ? { start: existing.start, end: existing.end, inserted: value, action: 'modify' }
      : { ...insertTomlEntry(text, value), action: 'create' };
  }
  const found = findJsonObject(text, target.parent);
  const eol = detectEol(text);
  const indent = detectIndent(text, target.parent);
  if (!found.found) {
    if (remove) return null;
    if (found.nonObject) {
      throw new SabmError(
        'refused',
        'parse-error',
        `${target.path} has a non-object parent at ${target.parent.join('.')}; refusing to guess an edit span.`,
        'Convert the parent to an object with an editor, then try again.',
      );
    }
    return insertJsonPath(text, target.parent, name, value, indent, eol, target.format);
  }
  if (remove) return removeJsonProperty(text, found.objectSpan, name, target.format);
  return insertJsonProperty(text, found.objectSpan, name, value, indent, eol, target.format);
}

async function entryText(target) {
  try {
    return await readFile(target.path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

export function parsesSuccessfully(format, text) {
  try {
    parseText(format, text);
    return true;
  } catch {
    return false;
  }
}

async function writeEntry({
  target,
  name,
  value,
  remove,
  dataRoot,
  hooks = {},
  removeParentKeys = [],
  restoreRootText = null,
}) {
  const original = await entryText(target);
  const edit = planEdit(original, target, name, value, remove);
  if (!edit) return { write: null, text: original };
  let nextText = spliceText(original, edit);
  if (remove && removeParentKeys.length > 0 && target.format !== 'toml') {
    nextText = removeEmptyParentChain(nextText, removeParentKeys, target.format);
  }
  // A root generated by install is restored only when nothing else remains;
  // user-authored keys or comments are never discarded.
  if (remove && restoreRootText !== null && /^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$/.test(nextText)) {
    nextText = restoreRootText;
  }
  const { atomicWriteText } = await import('./writers.mjs');
  const write = await atomicWriteText(target.path, original || null, nextText, {
    backupRoot: dataRoot,
    hooks,
    action: edit.action,
    validate: (candidate) => parsesSuccessfully(target.format, candidate),
  });
  return { write, text: nextText };
}

function noWriteEnvelope(command, extra) {
  return success(command, { writes: [], ...extra });
}

export async function installResult(options, context) {
  const harness = getHarness(options.harness);
  if (options.engine !== undefined && !ENGINE_IDS.includes(options.engine)) {
    throw unknownEngine(options.engine);
  }
  const scope = options.scope ?? 'user';
  const name = options.name ?? 'cloakbrowser';
  const target = await resolveTarget(harness.id, { scope, project: options.project }, context);
  if (target.refused) {
    throw Object.assign(new Error(target.message), {
      code: 'refused',
      kind: 'windows-path-unverified',
      remedy: 'Use a documented path on macOS/Linux; Phase 3 will verify Windows paths.',
    });
  }
  assertWritableHarness(harness.id, 'install');
  const schema = await loadSchema(options, context);
  const settings = validateAll(schema, (options.config ?? []).map(parseKeyValue));
  // #72 (2.28.0): the engine is persisted as STEALTH_ENGINE in the managed entry
  // env. --engine, --config browser_engine=... and a --from tree whose .mcp.json
  // pins an engine must all name the same engine; a disagreement is refused
  // loudly with both values named. Without --engine the config value or the
  // tree's own pin decides, so a pinned tree keeps selecting its engine.
  const fromDir = options.from ? resolve(context.cwd, options.from) : null;
  const pinnedFrom = fromDir === null ? null : await treeEnginePin(fromDir);
  const configEngine = settings.find((item) => item.key === 'browser_engine')?.value ?? null;
  const requested = options.engine;
  if (requested !== undefined && configEngine !== null && requested !== configEngine) {
    throw engineMismatch(
      `--engine "${requested}" disagrees with --config browser_engine=${configEngine}; name one engine only.`,
      'Pass one engine, or make --engine and --config browser_engine agree.',
    );
  }
  if (requested !== undefined && pinnedFrom !== null && requested !== pinnedFrom) {
    throw engineMismatch(
      `--engine "${requested}" disagrees with the --from tree ${fromDir}, which pins the "${pinnedFrom}" engine.`,
      `Pass --engine ${pinnedFrom}, or use a --from tree that does not pin another engine.`,
    );
  }
  if (configEngine !== null && pinnedFrom !== null && configEngine !== pinnedFrom) {
    throw engineMismatch(
      `--config browser_engine=${configEngine} disagrees with the --from tree ${fromDir}, which pins the "${pinnedFrom}" engine.`,
      `Pass --config browser_engine=${pinnedFrom}, or use a --from tree that does not pin another engine.`,
    );
  }
  const engine = requested ?? configEngine ?? pinnedFrom ?? 'cloak';
  if (!ENGINE_IDS.includes(engine)) {
    throw unknownEngine(engine);
  }
  const root = resolveDataRoot(options, context);
  if (!harness.managed && !options.allowClaudePluginData && isInsideClaudePluginData(root.path, context)) {
    throw new SabmError(
      'refused',
      'claude-plugin-data-collision',
      `Refusing to install sabm runtime files inside Claude Code's plugin data directory (${root.path}).`,
      'Use the default sabm root (~/.secret-agent-browser-mcps) to keep Claude Code isolated from global installs; share only an explicit profile_dir if you want shared logins. Pass --allow-claude-plugin-data only to intentionally opt in.',
    );
  }
  const next = [
    `Restart ${target.label} after an install so it loads the entry.`,
    'Run doctor --static (and --start for a stub-free handshake check) to verify the entry.',
  ];
  if (harness.managed) {
    return noWriteEnvelope('install', {
      dryRun: true,
      harness: harness.id,
      scope,
      entry: name,
      engine,
      changed: false,
      files: [],
      commands: claudeCommands(engine),
      warnings: [D0_NOTICE],
      next,
      dataRoot: root.path,
    });
  }
  const state = await inspectConfig(target, name, root.path);
  refusalsFor(state, target, name);
  const text = await entryText(target);
  const parentWasAbsent = target.format !== 'toml' && !findJsonObject(text, target.parent).found;
  const rootGenerated = target.format !== 'toml' && !findJsonObject(text, []).found;
  const value = entryValue(target, {
    name,
    dataRoot: root.path,
    harness: harness.id,
    engine,
    eol: detectEol(text),
    indent: detectIndent(text, target.parent),
    node: options.node ?? 'node',
  });
  const edit = planEdit(text, target, name, value);
  const current = await readCurrent(root.path);
  // Ownership is decided solely by the shim path in the entry. A matching
  // entry is a no-op even before current.json exists (Phase 0 entries point at
  // the same stable shim). Since 2.28.0 the entry must also carry the requested
  // engine: an entry from an older installer, or one installed for another
  // engine, is rewritten so STEALTH_ENGINE persists. An older recorded
  // installer cliVersion must be refreshed (the shim files come from it), but
  // a root already at the same runtime with an equal or newer recorded
  // cliVersion (for example after an automatic update) is left untouched:
  // installing this CLI's older bundle must not silently downgrade it.
  const alreadyCurrent =
    state.status === 'present-ours' &&
    entryEnvironment(state.entry).STEALTH_ENGINE === engine &&
    (!current ||
      (current.pluginVersion === schema.pluginVersion &&
        compareVersions(current.cliVersion ?? '0.0.0', CLI_VERSION) >= 0));
  const changed = !alreadyCurrent;
  let bundle = null;
  if (!options.dryRun && !alreadyCurrent) {
    bundle = await loadBundle(options, context);
  } else if (options.dryRun) {
    try {
      bundle = await loadBundle(options, context);
    } catch {
      bundle = null;
    }
  }
  const writes = [];
  let settingsWritten = [];
  if (!options.dryRun && !alreadyCurrent && bundle) {
    const materialised = await materialise({ dataRoot: root.path, bundle, hooks: options.hooks });
    writes.push(materialised.write);
    if (settings.length > 0) {
      const written = await writeSettingsValues({
        dataRoot: root.path,
        harness: harness.id,
        level: 'entry',
        values: settings,
        entry: name,
        hooks: options.hooks,
      });
      writes.push(written.write);
      settingsWritten = settings;
    }
    const entryKey = `${harness.id}:${scope}:${name}`;
    const priorManifest = await readManifest(root.path);
    const createdPaths = { ...(priorManifest?.createdPaths ?? {}) };
    let sharedRoot = null;
    for (const [createdKey, value] of Object.entries(createdPaths)) {
      if (!value || Array.isArray(value) || typeof value.rootText !== 'string') continue;
      if (typeof value.path === 'string' && value.path !== '') {
        if (value.path === target.path) {
          sharedRoot = value;
          break;
        }
        continue;
      }
      // Legacy records have no path. Derive it from harness:scope:name and
      // share only when that derived config path is exactly ours.
      const [legacyHarness, legacyScope, ...nameParts] = createdKey.split(':');
      const legacyName = nameParts.join(':');
      if (!legacyHarness || !legacyScope || legacyName === '') continue;
      try {
        const legacyTarget = await resolveTarget(
          legacyHarness,
          { scope: legacyScope, project: options.project },
          context,
        );
        if (!legacyTarget.refused && legacyTarget.path === target.path) {
          sharedRoot = value;
          break;
        }
      } catch {
        // Skip malformed legacy harness/scope records.
      }
    }
    if (parentWasAbsent) {
      createdPaths[entryKey] = rootGenerated
        ? { parents: target.parent, rootText: text, path: target.path }
        : target.parent;
    } else if (sharedRoot) {
      // Every entry created from a generated root must be able to restore it.
      // A copied legacy record gains an exact path for future comparisons.
      createdPaths[entryKey] = { ...sharedRoot, path: target.path };
    } else delete createdPaths[entryKey];
    const manifest = await writeManifest(
      root.path,
      [entryKey, ...(priorManifest?.entries ?? [])],
      [bundle.pluginVersion, ...(priorManifest?.engines ?? [])],
      options.hooks,
      createdPaths,
    );
    writes.push(manifest.write);
    const written = await writeEntry({
      target,
      name,
      value,
      remove: false,
      dataRoot: root.path,
      hooks: options.hooks,
    });
    if (written.write) writes.push(written.write);
  }
  const warnings =
    target.pathSource === 'derived' ? [`${target.path} is derived from ~, not documented upstream.`] : [];
  if (!options.dryRun && alreadyCurrent && settings.length > 0) {
    warnings.push(
      'Entry is already current; --config values were not written. Run `sabm configure --set` to update settings.',
    );
  }
  return success('install', {
    dryRun: Boolean(options.dryRun),
    harness: harness.id,
    scope,
    entry: name,
    engine,
    changed: Boolean(changed),
    files: [
      {
        path: target.path,
        action: alreadyCurrent ? 'noop' : state.parse === 'missing' ? 'create' : 'modify',
        keyPath: target.keyLabel.replace('<name>', name),
        backup: null,
      },
    ],
    engineTree: bundle
      ? {
          id: engine,
          pluginVersion: bundle.pluginVersion,
          path: join(root.path, 'engine', bundle.pluginVersion),
        }
      : null,
    settingsWritten,
    warnings,
    next,
    dataRoot: root.path,
    dataRootSource: root.source,
    writes,
  });
}

export async function uninstallResult(options, context) {
  const harness = getHarness(options.harness);
  assertWritableHarness(harness.id, 'uninstall');
  const scope = options.scope ?? 'user';
  const name = options.name ?? 'cloakbrowser';
  const target = await resolveTarget(harness.id, { scope, project: options.project }, context);
  if (target.refused) {
    throw Object.assign(new Error(target.message), {
      code: 'refused',
      kind: 'windows-path-unverified',
      remedy: 'Use a documented path on macOS/Linux.',
    });
  }
  const root = resolveDataRoot(options, context);
  if (harness.managed) {
    return noWriteEnvelope('uninstall', {
      harness: harness.id,
      changed: false,
      commands: [
        'claude plugin remove cloakbrowser@cloakbrowser-mcp',
        'claude plugin marketplace remove FiredMosquito831/secret-agent-browser-mcps',
      ],
      notice: D0_NOTICE,
      dataRoot: root.path,
    });
  }
  const state = await inspectConfig(target, name, root.path);
  if (state.status === 'absent' && !options.force) {
    return noWriteEnvelope('uninstall', {
      harness: harness.id,
      entry: name,
      changed: false,
      dataRoot: root.path,
    });
  }
  // --force never takes a foreign entry: ownership is the shim path only, and
  // user-authored config text is never deleted.
  if (state.status !== 'absent' && !state.owned) {
    refusalsFor(state, target, name);
    throw Object.assign(
      new Error(`Entry "${name}" in ${target.path} is not owned by this data root; refusing to remove it.`),
      {
        code: 'refused',
        kind: 'foreign-entry',
        remedy: 'Remove the foreign entry with the harness, then run this command again.',
      },
    );
  }
  const manifestBefore = await readManifest(root.path);
  const entryKey = `${harness.id}:${scope}:${name}`;
  const created = manifestBefore?.createdPaths?.[entryKey];
  const removeParentKeys = Array.isArray(created) ? created : (created?.parents ?? []);
  const restoreRootText = Array.isArray(created) ? null : (created?.rootText ?? null);
  const writes = [];
  if (!options.dryRun) {
    const removed = await writeEntry({
      target,
      name,
      value: null,
      remove: true,
      dataRoot: root.path,
      hooks: options.hooks,
      removeParentKeys,
      restoreRootText,
    });
    if (removed.write) writes.push(removed.write);
    if (!options.force && manifestBefore) {
      const remainingEntries = (manifestBefore.entries ?? []).filter((item) => item !== entryKey);
      const createdPaths = { ...(manifestBefore.createdPaths ?? {}) };
      delete createdPaths[entryKey];
      const updated = await writeManifest(
        root.path,
        remainingEntries,
        manifestBefore.engines ?? [],
        options.hooks,
        createdPaths,
      );
      writes.push(updated.write);
    }
    if (options.force) {
      const manifest = await readManifest(root.path);
      const { atomicWriteText } = await import('./writers.mjs');
      try {
        const text = await readFile(join(root.path, 'manifest.json'), 'utf8');
        const manifestPath = join(root.path, 'manifest.json');
        writes.push(
          await atomicWriteText(manifestPath, text, text, {
            backupRoot: root.path,
            hooks: options.hooks,
            action: 'remove',
          }),
        );
        await rm(manifestPath, { force: true });
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      for (const version of manifest?.engines ?? []) {
        await rm(join(root.path, 'engine', version), { recursive: true, force: true });
      }
    }
  }
  return success('uninstall', {
    dryRun: Boolean(options.dryRun),
    harness: harness.id,
    entry: name,
    changed: writes.length > 0,
    keepData: true,
    forced: Boolean(options.force),
    dataRoot: root.path,
    writes,
  });
}

export async function updateResult(options, context) {
  assertWritableHarness(options.harness ?? null, 'update');
  const root = resolveDataRoot(options, context);
  const bundle = await loadBundle(options, context);
  const installed = await readCurrent(root.path);
  // A newer installer release can ship the same runtime with refreshed shim
  // files and a new cliVersion (for example 1.2.0 on the 2.29.0 runtime): the
  // selected runtime and the recorded cliVersion are both compared so a
  // same-runtime root still receives the new shim and current.json cliVersion.
  const pluginDiff = installed ? compareVersions(bundle.pluginVersion, installed.pluginVersion) : 1;
  const cliDiff = installed ? compareVersions(bundle.cliVersion, installed.cliVersion ?? '0.0.0') : 1;
  const explicitTree = bundle.bundled === false;
  // An explicit --from tree keeps its deliberate install/rollback semantics
  // (any recorded difference is applied); the bundled generation only ever
  // moves forward.
  const newer = explicitTree
    ? !installed ||
      installed.pluginVersion !== bundle.pluginVersion ||
      installed.cliVersion !== bundle.cliVersion
    : !installed || pluginDiff > 0 || (pluginDiff === 0 && cliDiff > 0);
  // A shim entry may already run a newer runtime or a newer installer shim
  // than this CLI bundles (for example after an automatic update). Never
  // silently replace it with the CLI's older bundled generation: update the
  // CLI instead. An explicit `--from <tree>` remains a deliberate rollback.
  const downgrade = Boolean(
    installed && !explicitTree && (pluginDiff < 0 || (pluginDiff === 0 && cliDiff < 0)),
  );
  const keep = Number(options.keep ?? 2);
  if (!Number.isInteger(keep) || keep < 1) {
    throw Object.assign(new Error('--keep must be a positive integer.'), {
      code: 'usage',
      kind: 'invalid-keep',
      remedy: 'Use --keep 2.',
    });
  }
  if (downgrade) {
    return noWriteEnvelope('update', {
      check: Boolean(options.check),
      dryRun: true,
      downgrade: true,
      current: installed,
      available: { cliVersion: CLI_VERSION, pluginVersion: bundle.pluginVersion },
      changed: false,
      reason:
        pluginDiff < 0
          ? `installed runtime ${installed.pluginVersion} (installer ${installed.cliVersion ?? 'unknown'}) is newer than this CLI's bundled runtime ${bundle.pluginVersion} (installer ${bundle.cliVersion}); update the CLI instead`
          : `installed installer ${installed.cliVersion ?? 'unknown'} is newer than this CLI's bundled installer ${bundle.cliVersion} for runtime ${bundle.pluginVersion}; update the CLI instead`,
      dataRoot: root.path,
    });
  }
  if (options.check || options.dryRun || !newer) {
    return noWriteEnvelope('update', {
      check: Boolean(options.check),
      dryRun: Boolean(options.dryRun || !newer),
      current: installed,
      available: { cliVersion: CLI_VERSION, pluginVersion: bundle.pluginVersion },
      changed: false,
      dataRoot: root.path,
    });
  }
  const writes = [];
  const materialised = await materialise({ dataRoot: root.path, bundle, hooks: options.hooks });
  writes.push(materialised.write);
  const manifest = await readManifest(root.path);
  const updated = await writeManifest(
    root.path,
    manifest?.entries ?? [],
    [bundle.pluginVersion, ...(manifest?.engines ?? [])],
    options.hooks,
    manifest?.createdPaths ?? null,
  );
  writes.push(updated.write);
  const removed = await pruneEngines(root.path, keep, bundle.pluginVersion);
  return success('update', {
    check: false,
    dryRun: false,
    changed: true,
    current: materialised.current,
    verification: materialised.verification,
    enginesRemoved: removed,
    retained: 'profiles, runtimes, venvs and caches are never deleted',
    dataRoot: root.path,
    writes,
  });
}

export async function enableResult(options, context, enabled) {
  const command = enabled ? 'enable' : 'disable';
  const harness = getHarness(options.harness);
  assertWritableHarness(harness.id, command);
  const scope = options.scope ?? 'user';
  const name = options.name ?? 'cloakbrowser';
  const target = await resolveTarget(harness.id, { scope, project: options.project }, context);
  if (target.refused) {
    throw Object.assign(new Error(target.message), {
      code: 'refused',
      kind: 'windows-path-unverified',
      remedy: 'Use a documented path on macOS/Linux.',
    });
  }
  const root = resolveDataRoot(options, context);
  if (harness.managed) {
    return noWriteEnvelope(command, {
      harness: harness.id,
      changed: false,
      commands: [`claude plugin ${command} cloakbrowser@cloakbrowser-mcp`],
      notice: D0_NOTICE,
      dataRoot: root.path,
    });
  }
  const state = await inspectConfig(target, name, root.path);
  refusalsFor(state, target, name);
  if (state.status === 'absent') {
    throw Object.assign(new Error(`No entry "${name}" in ${target.path}; install it first.`), {
      code: 'refused',
      kind: 'entry-absent',
      remedy: `Run 'sabm install ${harness.id}' first.`,
    });
  }
  const original = await entryText(target);
  const entry = state.entry ?? {};
  const already = target.format === 'toml' ? entry.enabled === enabled : Boolean(entry.disabled) === !enabled;
  const writes = [];
  if (!already && !options.dryRun) {
    // A rewritten entry keeps the engine recorded in its own env (2.28.0); an
    // entry from an older installer falls back to the default engine.
    const recordedEngine = entryEnvironment(entry).STEALTH_ENGINE;
    const value = entryValue(target, {
      name,
      dataRoot: root.path,
      harness: harness.id,
      engine:
        typeof recordedEngine === 'string' && recordedEngine.trim() !== '' ? recordedEngine.trim() : 'cloak',
      eol: detectEol(original),
      indent: detectIndent(original, target.parent),
      disabled: !enabled,
      enabled,
    });
    const written = await writeEntry({
      target,
      name,
      value,
      remove: false,
      dataRoot: root.path,
      hooks: options.hooks,
    });
    if (written.write) writes.push(written.write);
  }
  return success(command, {
    dryRun: Boolean(options.dryRun),
    harness: harness.id,
    entry: name,
    changed: writes.length > 0,
    enabled,
    dataRoot: root.path,
    writes,
  });
}

async function gatedPrecedence(options, context, root, harness) {
  const schema = await loadSchema(options, context);
  const { readSettingsDocuments } = await import('../vendor/lib/settings-precedence.mjs');
  const level = (await import('../vendor/lib/settings-precedence.mjs')).resolveSettingsLevel(
    context.env,
    () => {},
  );
  const read = readSettingsDocuments({
    env: context.env,
    dataDir: root.path,
    harnessId: harness,
    settingsLevel: level.value,
  });
  let documents = read.documents;
  if (!read.enabled) documents = { global: null, harness: null };
  const result = await brokerPrecedence({
    env: context.env,
    dataRoot: root.path,
    harness,
    settingsLevel: level,
  });
  return { schema, level, documents, result };
}

export async function configureResult(options, context) {
  const schema = await loadSchema(options, context);
  const root = resolveDataRoot(options, context);
  const harness = options.harness ?? null;
  if (harness) getHarness(harness);
  const name = options.entry ?? 'cloakbrowser';
  const project = options.project ? resolve(context.cwd, options.project) : context.cwd;
  const notices = harness === 'claude-code' ? [D0_NOTICE] : [];
  if (harness === 'claude-code') {
    return noWriteEnvelope('configure', {
      harness,
      entry: name,
      settings: effectiveSettings(schema, context),
      legend: 'global < harnesses.<h> < entries.<e> < projects.<abs> < host environment',
      settingsDocument: 'absent (broker-owned; items 51/52)',
      dataRoot: root.path,
      dataRootSource: root.source,
      notice: D0_NOTICE,
      notices,
      written: [],
    });
  }
  const values = (options.set ?? [])
    .map(parseKeyValue)
    .concat((options.unset ?? []).map((key) => ({ key, value: '' })));
  const normalized = [];
  if (harness && values.length > 0) {
    assertWritableHarness(harness, 'configure');
    for (const pair of values) {
      const validated = pair.value === '' ? null : validateSettingValue(schema, pair.key, pair.value);
      if (validated === null) assertDocumentKey(pair.key);
      normalized.push({ key: pair.key, value: validated ? validated.value : null });
    }
  }
  // 2.28.0 (#72): the managed entry env is the host environment the harness
  // hands the shim (STEALTH_DATA_DIR, STEALTH_HARNESS and, since install
  // --engine, STEALTH_ENGINE). Preview it as the effective host environment so
  // --show and --print-env report the engine the installed entry really runs:
  // the entry env outranks settings documents, and an explicit variable in this
  // CLI's own environment is overlaid by it the way the harness overlays its
  // entry env. Without an owned entry the preview env is the CLI env unchanged.
  let managedEntryEnv = null;
  if (harness) {
    try {
      const previewTarget = await resolveTarget(
        harness,
        { scope: options.scope ?? 'user', project },
        context,
      );
      if (!previewTarget.refused) {
        const previewState = await inspectConfig(previewTarget, name, root.path);
        if (previewState.status === 'present-ours') managedEntryEnv = entryEnvironment(previewState.entry);
      }
    } catch {
      managedEntryEnv = null;
    }
  }
  const previewEnv = managedEntryEnv === null ? context.env : { ...context.env, ...managedEntryEnv };
  const previewContext = { ...context, env: previewEnv };
  // Preflight every operation that can fail before the first write: invalid
  // documents are refused by writeSettingsValues, and --print-env must be
  // composable now so a later failure cannot leave a changed tree with
  // writes:[] in a failure envelope.
  let harnessDocument = null;
  try {
    harnessDocument = await readDocument(settingsDocumentPath(root.path, 'harness', harness));
  } catch {
    harnessDocument = null;
  }
  let preflightEnvironment = null;
  if (options.printEnv) {
    preflightEnvironment = await composeEnvironment({
      dataRoot: root.path,
      harness: harness ?? 'claude-code',
      entry: name,
      env: previewEnv,
      cwd: context.cwd,
    });
  }
  const writes = [];
  const written = [];
  if (harness && normalized.length > 0 && !options.dryRun) {
    const level = options.level ?? 'harness';
    const result = await writeSettingsValues({
      dataRoot: root.path,
      harness,
      level,
      values: normalized,
      entry: name,
      project,
      hooks: options.hooks,
    });
    writes.push(result.write);
    for (const item of normalized) written.push({ key: item.key, level, value: item.value });
  }
  const gated = await gatedPrecedence(options, previewContext, root, harness);
  const scopeDocument = await readDocument(settingsDocumentPath(root.path, 'harness', harness)).catch(
    () => null,
  );
  const payload = {
    harness,
    entry: name,
    pluginVersion: schema.pluginVersion,
    settings: effectiveSettings(schema, { ...previewContext, entryEnv: managedEntryEnv ?? undefined }),
    legend: 'global < harnesses.<h> < entries.<e> < projects.<abs> < host environment',
    settingsDocument:
      ['present', 'invalid'].includes(gated.documents.global?.state) ||
      ['present', 'invalid'].includes(gated.documents.harness?.state)
        ? 'present (broker-owned)'
        : 'absent (broker-owned; items 51/52)',
    dataRoot: root.path,
    dataRootSource: root.source,
    notice: harness === 'claude-code' ? D0_NOTICE : null,
    notices,
    written,
    settingsLevel: gated.level,
    cliLogicalWinner: Object.keys(SETTINGS_ENV_NAMES).map((key) =>
      cliLogicalWinner(gated.documents, {
        key,
        entry: name,
        project,
        env: previewEnv,
        envName: SETTINGS_ENV_NAMES[key],
        scopes: scopeDocument?.parsed ?? null,
      }),
    ),
    writes,
  };
  if (gated.result.enabled) {
    // Broker-owned output, copied verbatim from the vendored module.
    payload.precedence = gated.result.precedence;
    payload.precedenceNote = gated.result.precedenceNote;
  }
  if (options.printEnv) {
    // preflightEnvironment already proved composition can succeed. A second
    // composition after the write is best-effort so no post-write throw can
    // turn a successful write into a failure envelope with writes:[].
    let composed = preflightEnvironment;
    try {
      composed = await composeEnvironment({
        dataRoot: root.path,
        harness: harness ?? 'claude-code',
        entry: name,
        env: previewEnv,
        cwd: context.cwd,
      });
    } catch {
      // Keep the validated preflight environment.
    }
    payload.environment = composed.env;
    payload.engine = composed.current?.pluginVersion ?? null;
  }
  return success('configure', payload);
}

export async function listResult(options, context) {
  const { allTargets } = await import('./harnesses.mjs');
  const { treeSize } = await import('./paths.mjs');
  const root = resolveDataRoot(options, context);
  const targets = await allTargets({ harness: harnessList(options.harness), scope: options.scope }, context);
  const rows = [];
  for (const target of targets) {
    if (target.managed) {
      rows.push({
        harness: target.harness,
        scope: target.scope,
        path: null,
        pathSource: target.pathSource,
        format: 'n/a',
        keyPath: target.keyLabel,
        entry: 'plugin-managed (claude plugin)',
        present: false,
        owned: false,
        parse: 'n/a',
        status: 'plugin-managed',
        message: 'Read-only: run `claude plugin list --json` to inspect plugin installs.',
      });
      continue;
    }
    if (target.refused) {
      rows.push({
        harness: target.harness,
        scope: target.scope,
        path: null,
        pathSource: target.pathSource,
        format: target.format,
        keyPath: target.keyLabel,
        entry: null,
        present: false,
        owned: false,
        parse: 'refused',
        status: 'refused-windows',
        message: target.message,
      });
      continue;
    }
    const state = await inspectConfig(target, options.name ?? 'cloakbrowser', root.path);
    rows.push({
      harness: target.harness,
      scope: target.scope,
      path: target.path,
      pathSource: target.pathSource,
      format: target.format,
      keyPath: target.keyLabel.replace('<name>', options.name ?? 'cloakbrowser'),
      entry: state.entry,
      present: state.present,
      owned: state.owned,
      parse: state.parse,
      status: state.status,
      message: state.message,
    });
  }
  const current = await readCurrent(root.path);
  const bundle = await loadBundle(options, context).catch(() => null);
  const verification =
    current && bundle && current.pluginVersion === bundle.pluginVersion
      ? await verifyEngineTree(join(root.path, 'engine', current.pluginVersion), bundle.files)
      : null;
  let documents = { global: 'not-read', harness: 'not-read' };
  if (context.env.STEALTH_DATA_DIR !== undefined) {
    const firstHarness = options.harness ?? rows.find((row) => row.entries?.length > 0)?.harness ?? 'codex';
    const read = (await import('../vendor/lib/settings-precedence.mjs')).readSettingsDocuments({
      env: context.env,
      dataDir: root.path,
      harnessId: firstHarness,
    });
    documents = {
      global: read.documents.global?.state ?? 'missing',
      harness: read.documents.harness?.state ?? 'missing',
    };
  }
  const size = options.dataSize ? await treeSize(root.path) : null;
  return noWriteEnvelope('list', {
    harnesses: rows,
    dataRoot: root.path,
    dataRootSource: root.source,
    dataSize: size,
    dataSizeNote: options.dataSize
      ? size
        ? 'read-only recursive size; symlinks skipped'
        : 'data root absent; no size reported and nothing created'
      : 'not requested',
    installed: current
      ? {
          cliVersion: current.cliVersion,
          pluginVersion: current.pluginVersion,
          enginePath: join(root.path, 'engine', current.pluginVersion),
          engineVerified: verification?.ok ?? null,
          shim: await shimFilesPresent(root.path),
        }
      : null,
    documents,
    autoUpdate: await describeAutoUpdate(root.path, context.env),
  });
}

export async function doctorResult(options, context) {
  const doctorHarness = Array.isArray(options.harness) ? options.harness[0] : (options.harness ?? 'codex');
  const { allTargets } = await import('./harnesses.mjs');
  const { startCheck, DOCTOR_ERAS } = await import('./doctor.mjs');
  const { scanLocksForDoctor } = await import('./doctor-static.mjs');
  if (options.era !== undefined && !DOCTOR_ERAS.includes(options.era)) {
    throw Object.assign(new Error(`Unknown era "${String(options.era)}".`), {
      code: 'usage',
      kind: 'unknown-era',
      remedy: `Use one of: ${DOCTOR_ERAS.join(', ')}.`,
    });
  }
  if (options.era !== undefined && !options.start) {
    throw Object.assign(new Error('--era applies to doctor --start only.'), {
      code: 'usage',
      kind: 'era-without-start',
      remedy: 'Add --start, for example: doctor codex --start --era 2026 --json.',
    });
  }
  const checks = [];
  try {
    const schema = await loadSchema(options, context);
    checks.push({
      name: 'schema',
      status: 'ok',
      message: `Read cloakbrowser schema from ${schema.from}: ${schema.settings.length} userConfig options, ${schema.fixed.length} fixed env pins.`,
      details: { from: schema.from, options: schema.settings.length, pins: schema.fixed.length },
    });
  } catch (error) {
    checks.push({ name: 'schema', status: 'warning', message: error.message, details: {} });
  }
  const root = resolveDataRoot(options, context);
  const manifest = await readManifest(root.path);
  const explicitName =
    typeof options.name === 'string' && options.name.trim() !== '' ? options.name.trim() : null;
  const targets = await allTargets({ harness: harnessList(options.harness), scope: options.scope }, context);
  for (const target of targets) {
    const suffix = `${target.harness} (${target.scope})`;
    if (target.refused) {
      checks.push({
        name: `config ${suffix}`,
        status: 'skip',
        message: `refused-windows: ${target.message}`,
        details: {},
      });
      continue;
    }
    if (target.managed) {
      checks.push({
        name: `config ${suffix}`,
        status: 'skip',
        message: 'plugin-managed; inspect with `claude plugin list --json`.',
        details: {},
      });
      continue;
    }
    // Q11 (#72): the entry name comes from manifest.json `entries` for this
    // harness and scope; --name is an explicit override; a tree with no
    // manifest record keeps the historical `cloakbrowser` default.
    const entryNames = doctorEntryNames(manifest, target.harness, target.scope, explicitName ?? undefined);
    const state = await inspectConfig(target, entryNames[0].name, root.path);
    const configStatus = state.parse === 'missing' ? 'warning' : state.parse === 'ok' ? 'ok' : 'error';
    checks.push({
      name: `config ${suffix}`,
      status: configStatus,
      message:
        state.parse === 'missing'
          ? `${target.path} is absent; nothing was created.`
          : state.parse === 'ok'
            ? `${target.path} parses as ${target.format}.`
            : (state.message ?? `${target.path} could not be validated.`),
      details: { path: target.path, pathSource: target.pathSource, parse: state.parse },
    });
    if (configStatus !== 'ok') {
      checks.push({
        name: `entry ${suffix}`,
        status: 'skip',
        message: 'config not readable; entry not checked.',
        details: {},
      });
      continue;
    }
    for (const { name: entryName, source: entrySource } of entryNames) {
      const entryState =
        entryName === entryNames[0].name ? state : await inspectConfig(target, entryName, root.path);
      if (entryState.status === 'present-ours') {
        checks.push({
          name: `entry ${suffix}`,
          status: 'ok',
          message: `Entry "${entryName}" points at ${root.path}/bin/run.mjs.`,
          details: { entry: entryName, entrySource, path: target.path },
        });
      } else if (entryState.status === 'foreign') {
        checks.push({
          name: `entry ${suffix}`,
          status: 'error',
          message: `A foreign entry named "${entryName}" exists in ${target.path}.`,
          details: { entry: entryName, entrySource, path: target.path },
        });
      } else {
        checks.push({
          name: `entry ${suffix}`,
          status: 'warning',
          message: `Entry "${entryName}" absent from ${target.path}.`,
          details: { entry: entryName, entrySource },
        });
      }
    }
  }
  const current = await readCurrent(root.path);
  const shim = await shimFilesPresent(root.path);
  checks.push({
    name: 'shim-current-json',
    status: !current ? 'skip' : Object.values(shim).every(Boolean) ? 'ok' : 'error',
    message: !current
      ? 'No current.json; nothing was created.'
      : `current.json names plugin ${current.pluginVersion} (cli ${current.cliVersion}); shim files ${Object.values(shim).every(Boolean) ? 'present' : 'incomplete'}.`,
    details: { current, shim },
  });
  let bundle = null;
  try {
    bundle = await loadBundle(options, context);
  } catch {
    bundle = null;
  }
  const verification =
    current && bundle
      ? await verifyEngineTree(join(root.path, 'engine', current.pluginVersion), bundle.files)
      : null;
  // Q12 (#72): a --from-installed tree stays a skip (no bundle hashes exist to
  // verify it against), but the check names the reason and the engine the
  // installed tree represents, so it is never silently green.
  const installedEngine = current
    ? await treeEngineId(join(root.path, 'engine', current.pluginVersion))
    : null;
  checks.push({
    name: 'engine-tree',
    status: !verification || verification.total === 0 ? 'skip' : verification.ok ? 'ok' : 'error',
    message: !verification
      ? 'No installed engine tree to verify.'
      : verification.total === 0
        ? `No bundle hashes available (--from tree); engine tree not hash-verified${installedEngine ? ` (installed tree engine: ${installedEngine})` : ''}.`
        : `${verification.checked}/${verification.total} hashed files match bundle.json${verification.problems.length ? `; ${verification.problems.slice(0, 3).join('; ')}` : ''}.`,
    details: { verification, installedEngine },
  });
  const gates = await gatedPrecedence(options, context, root, doctorHarness);
  const documentStates = [gates.documents.global, gates.documents.harness].filter(Boolean);
  const invalidDocuments = documentStates.filter(
    (document) => document.state === 'invalid' || document.error != null,
  );
  const badProblems = documentStates
    .flatMap((document) => document.problems ?? [])
    .filter((problem) => problem.reason === 'invalid-type');
  const ignoredProblems = documentStates
    .flatMap((document) => document.problems ?? [])
    .filter((problem) => ['unknown key', 'session-only'].includes(problem.reason));
  const settingsStatus = !gates.result.enabled
    ? 'skip'
    : invalidDocuments.length > 0 || badProblems.length > 0
      ? 'error'
      : ignoredProblems.length > 0
        ? 'warning'
        : 'ok';
  checks.push({
    name: 'settings-types',
    status: settingsStatus,
    message: !gates.result.enabled
      ? 'Settings documents are gated: no STEALTH_DATA_DIR or explicit settings_level; nothing was probed.'
      : invalidDocuments.length > 0
        ? `Invalid settings document(s): ${invalidDocuments.map((document) => document.error ?? document.path).join('; ')}`
        : badProblems.length > 0
          ? `Non-string settings value(s): ${badProblems.map((problem) => problem.key).join(', ')}.`
          : ignoredProblems.length > 0
            ? `${ignoredProblems.length} ignored key(s); every accepted value type-checks.`
            : `Documents parsed; ${Object.keys(gates.documents.global?.settings ?? {}).length + Object.keys(gates.documents.harness?.settings ?? {}).length} broker setting(s) accepted.`,
    details: {
      documents: {
        global: gates.documents.global?.state ?? 'not-applicable',
        harness: gates.documents.harness?.state ?? 'not-applicable',
      },
      invalidDocuments: invalidDocuments.map((document) => ({ path: document.path, error: document.error })),
      problems: ignoredProblems.concat(badProblems),
    },
  });
  const { modeState } = await import('./paths.mjs');
  const mode = await modeState(root.path);
  checks.push({
    name: 'data-root',
    status: !mode.exists ? 'skip' : mode.writableByMode ? 'ok' : 'warning',
    message: `exists: ${mode.exists ? 'yes' : 'no'}; mode check only — not probed${mode.exists && !mode.writableByMode ? '; no write bits set' : ''}.`,
    details: { path: root.path, ...mode },
  });
  checks.push(...(await scanLocksForDoctor(root.path)));
  if (isInsideClaudePluginData(root.path, context)) {
    checks.push({
      name: 'isolation',
      status: 'warning',
      message: `Data root ${root.path} is inside Claude Code's plugin data directory (~/.claude/plugins/data); Claude Code and sabm shims can run mismatched broker versions against the same overlay/status/profile files.`,
      details: { dataRoot: root.path },
    });
  } else {
    checks.push({
      name: 'isolation',
      status: 'ok',
      message: `Data root ${root.path} is isolated from Claude Code's plugin data directory.`,
      details: { dataRoot: root.path },
    });
  }
  let start = null;
  if (options.start) {
    if (!current) {
      checks.push({
        name: 'start-handshake',
        status: 'error',
        message: 'Nothing is installed; run install before doctor --start.',
        details: {},
      });
    } else {
      // Q11 (#72): --start handshakes the installed entry resolved from
      // manifest.json (--name still overrides), not the historical default name.
      const startEntry =
        explicitName ??
        manifestEntryNames(manifest, doctorHarness, options.scope ?? 'user')[0] ??
        manifestEntryNames(manifest, doctorHarness)[0] ??
        'cloakbrowser';
      start = await startCheck({
        dataRoot: root.path,
        harness: doctorHarness,
        entry: startEntry,
        timeout: Number(options.timeout ?? 45000),
        env: context.env,
        era: options.era ?? 'classic',
      });
      checks.push(...start.checks);
    }
  }
  const payload = success('doctor', {
    checks,
    dataRoot: root.path,
    dataRootSource: root.source,
    staticOnly: !options.start,
    started: Boolean(options.start),
  });
  if (gates.result.enabled) {
    payload.precedence = gates.result.precedence;
    payload.precedenceNote = gates.result.precedenceNote;
  }
  return { payload, hasError: checks.some((check) => check.status === 'error') };
}

export async function disableResult(options, context) {
  return enableResult(options, context, false);
}

export { D0_NOTICE, claudeCommands };
