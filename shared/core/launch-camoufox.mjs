#!/usr/bin/env node
// Launcher adapter for the Camoufox engine.
//
// The broker starts this file for every engine whose manifest names it. It
// provisions everything it needs under the plugin data directory on the first
// start: a pinned checksum-verified `uv`, a uv-managed Python, and a venv with
// the pinned Python wrapper (plus its Camoufox dependency). It then ensures the
// pinned Camoufox browser build exists and spawns the wrapper's stdio entry
// point. An explicit UV/UV_BIN, UV_PYTHON or PYTHON override wins.
//
// Rules: stdout is the MCP protocol only; every log line goes to stderr. Missing
// prerequisites are named in one actionable line and exit 1 so the broker's
// meta-only recovery path can answer the client instead of hanging the handshake.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyLauncherSettings, resolveDataRoot } from './lib/launcher-settings.mjs';
import { applyPingTimeout, pingTimeoutProblemNote } from './lib/ping-timeout.mjs';
import { applyCamoufoxOverlay, CAMOUFOX_OVERLAY_RESULT_PREFIX } from './lib/password-manager.mjs';
import { ensurePython, ensureUv, ensureVenv, writeRuntimeLease } from './lib/provision.mjs';
import {
  killProcessTree,
  resolveBackendIdleMs,
  signalExitCode,
  superviseWindowsChild,
  sweepStaleRuntimeLeases,
} from './lib/reap.mjs';

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_PIN = 'camoufox-playwright-mcp==0.1.5';
const BUILD_PIN = 'v156.0.1-beta.39';
// The Python MCP stack beside the wrapper, exactly as the wrapper's own uv.lock
// resolves it (fastmcp 3.4.7 -> fastmcp-slim[client,server] -> mcp 1.29.0).
// The wrapper's pyproject.toml only says `fastmcp>=3.4.2`, with no upper bound,
// so an unpinned install resolves fastmcp 4.x. That major serves the
// 2026-07-28 protocol era, where every request is its own connection with a new
// session id; the wrapper keys its browser backend by that id, so it relaunches
// the browser on every tool call and the second launch fails on the profile the
// first browser still holds. A pin, not a range: every other dependency in this
// plugin is exact, and the lock is the only version set upstream actually
// tested.
const PYTHON_STACK_PINS = ['fastmcp==3.4.7', 'mcp==1.29.0'];
const BOOTSTRAP = 'camoufox_bootstrap.py';
const ENTRY = 'camoufox_entry.py';
const LOG_PREFIX = '[camoufox]';

const EMPTY_OPTIONAL_VARS = [
  'PLAYWRIGHT_MCP_USER_DATA_DIR',
  'PLAYWRIGHT_MCP_PROXY_SERVER',
  'PLAYWRIGHT_MCP_PROXY_BYPASS',
  'PLAYWRIGHT_MCP_OUTPUT_DIR',
  'PLAYWRIGHT_MCP_HEADLESS',
];

// Unrestricted file access is opt-in. The wrapper reads this variable as true
// only for "true" or "1" (`_env_bool`, mcp/config.py:518-526, the same spellings
// as playwright-core). The plugin setting is a boolean whose default is false,
// and Claude Code substitutes that default as the string "false", so anything
// not explicitly on is dropped: the child environment for the default
// configuration stays byte-identical to 2.9.5, when this variable did not exist.
// An explicit "true"/"1" is passed as "true".
const UNRESTRICTED_FILE_ACCESS_VAR = 'PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS';

function applyUnrestrictedFileAccess(env) {
  const value = (env[UNRESTRICTED_FILE_ACCESS_VAR] ?? '').trim().toLowerCase();
  if (value === 'true' || value === '1') {
    env[UNRESTRICTED_FILE_ACCESS_VAR] = 'true';
  } else {
    delete env[UNRESTRICTED_FILE_ACCESS_VAR];
  }
}

const TOOL_GROUPS = [
  ['vision', 'CLOAK_TOOL_GROUP_VISION'],
  ['pdf', 'CLOAK_TOOL_GROUP_PDF'],
  ['devtools', 'CLOAK_TOOL_GROUP_DEVTOOLS'],
  ['storage', 'CLOAK_TOOL_GROUP_STORAGE'],
  ['network', 'CLOAK_TOOL_GROUP_NETWORK'],
  ['testing', 'CLOAK_TOOL_GROUP_TESTING'],
  ['config', 'CLOAK_TOOL_GROUP_CONFIG'],
];

function log(message) {
  process.stderr.write(`${LOG_PREFIX} ${message}\n`);
}

function fail(message) {
  log(message);
  process.exit(1);
}

// A headed Camoufox cannot start on a Linux machine with no display (2.23.1).
// The wrapper passes `headless` straight into camoufox_options and Camoufox
// itself defaults to headed, so the default configuration would fail inside the
// browser with a raw launch error. The value is never changed here: silently
// flipping to headless is the behaviour 2.21.0 removed for the Chromium path,
// and it changes detectability without telling anyone. The start fails once,
// with one actionable sentence, and the broker records it in lastError.
export const DISPLAYLESS_LINUX_SENTENCE =
  'No DISPLAY or WAYLAND_DISPLAY is set on this Linux machine, so a headed Camoufox cannot start. ' +
  'Set the Headless setting to true, or run under Xvfb.';

// Pure: `env` is the RESOLVED child environment (buildChildEnv's output), where
// PLAYWRIGHT_MCP_HEADLESS is already the canonical "true"/"false" spelling. The
// sentence is returned only when all three conditions hold, so a Windows or
// macOS start, a headless start and a Linux start with a display are unchanged.
export function displaylessLinuxProblem(env, platform = process.platform) {
  if (platform !== 'linux') {
    return null;
  }
  if (env.PLAYWRIGHT_MCP_HEADLESS === 'true') {
    return null;
  }
  const display = typeof env.DISPLAY === 'string' ? env.DISPLAY.trim() : '';
  const wayland = typeof env.WAYLAND_DISPLAY === 'string' ? env.WAYLAND_DISPLAY.trim() : '';
  return display === '' && wayland === '' ? DISPLAYLESS_LINUX_SENTENCE : null;
}

export function buildChildEnv(source) {
  const env = { ...source };
  for (const name of EMPTY_OPTIONAL_VARS) {
    const value = env[name];
    if (value !== undefined && value.trim() === '') {
      delete env[name];
    }
  }
  applyUnrestrictedFileAccess(env);
  // Launcher-side safe branches (2.21.0): headless is always written in its
  // canonical spelling (an unset value must never fall to the wrapper's POSIX
  // "no DISPLAY means headless" rule), and a placeholder proxy or output path is
  // dropped instead of being used as a URL or a directory. One stderr line per
  // value that was not used.
  applyLauncherSettings(env, 'launch-camoufox.mjs', log);
  // Server heartbeat (2.14.1). The wrapper pings every 3 s and closes the
  // browser and the session when the answer is more than the deadline late;
  // mcp/server.py:105-107 installs no heartbeat at all at 0. The plugin default
  // is 0 because one late client answer cost the browser (see
  // lib/ping-timeout.mjs); the setting or an explicit operator value re-enables
  // it. The variable is always written, so the wrapper's own 5 s default can
  // never apply by omission; an unusable value becomes 0 with one stderr line
  // and never stops the start.
  const pingTimeout = applyPingTimeout(env);
  const pingProblem = pingTimeoutProblemNote(pingTimeout);
  if (pingProblem !== null) {
    log(pingProblem);
  }
  return env;
}

function dataDir(env) {
  return resolveDataRoot(env, path.join(homedir(), '.camoufox-mcp-plugin'), log).dir;
}

function resolveOverride(env, name, fallback) {
  const value = env[name];
  return value !== undefined && value.trim() !== '' ? value.trim() : fallback;
}

function groupEnabled(env, name) {
  const value = (env[name] ?? 'true').trim().toLowerCase();
  return !['false', '0', 'no', 'off'].includes(value);
}

function applyToolGroups(env) {
  const caps = TOOL_GROUPS.filter(([, name]) => groupEnabled(env, name)).map(([group]) => group);
  if (caps.length === 0) {
    delete env.CAMOUFOX_MCP_CAPS;
  } else {
    env.CAMOUFOX_MCP_CAPS = caps.join(',');
  }
}

// profile_isolation=isolated turns the wrapper's own isolated switch on in the
// broker (PLAYWRIGHT_MCP_ISOLATED=true, read in mcp/config.py), which also removes
// any user-data-dir. The launcher must then not create or apply the default
// profile: the wrapper refuses isolated mode together with a user-data-dir, and
// an isolated start keeps nothing. Only the spellings the wrapper treats as true
// count, so an unset or empty value is exactly the previous behaviour.
export function isIsolatedStart(source) {
  const value = (source.PLAYWRIGHT_MCP_ISOLATED ?? '').trim().toLowerCase();
  return value === 'true' || value === '1';
}

function applyDefaultProfile(env) {
  if (isIsolatedStart(env) || env.PLAYWRIGHT_MCP_USER_DATA_DIR !== undefined) {
    return;
  }
  const profile = path.join(dataDir(env), 'profiles', 'camoufox', 'default');
  mkdirSync(profile, { recursive: true });
  env.PLAYWRIGHT_MCP_USER_DATA_DIR = profile;
}

// The venv package list: the wrapper pin (or the CAMOUFOX_MCP_PACKAGE override)
// followed by the pinned MCP stack. Both feed the venv generation key, so a change
// to either builds a new generation on the next start.
export function venvPackages(spec) {
  return [spec, ...PYTHON_STACK_PINS];
}

// Only runtime-determining values belong in `extra` (2.22.0): the marker hash
// becomes the venv generation, so anything else — in particular the engine
// manifest, whose descriptions change for documentation reasons — would rebuild a
// several-hundred-megabyte runtime for no behavioural reason. That was 2.20.0's
// regression, and `venvRequest` is its pin: a manifest hash re-added here changes
// this object and fails `tests/unit/plugin-provision-safety.test.ts`.
export function venvRequest(spec, build) {
  return { name: 'camoufox', packages: venvPackages(spec), extra: { build } };
}

function ensureRuntime(env, spec, build) {
  const data = dataDir(env);
  return ensureUv({ env, dataDir: data, log }).then((uv) => {
    const python = ensurePython({ env, dataDir: data, uv, log });
    return ensureVenv({
      env,
      dataDir: data,
      uv,
      python,
      ...venvRequest(spec, build),
      log,
    });
  });
}

function ensureBuild(env, paths, build) {
  const bootstrap = path.join(PLUGIN_ROOT, BOOTSTRAP);
  // fd 1 is mapped to this process's stderr: the helper's progress output must
  // never reach the MCP protocol stream.
  const result = spawnSync(paths.python, ['-I', bootstrap, 'ensure-build', build], {
    stdio: ['ignore', 2, 2],
    env,
    windowsHide: true,
  });
  if (result === null || result.status !== 0) {
    fail(`Camoufox build ${build} is not available: see the error above. Restart Claude Code to retry.`);
  }
}

function resolveBinary(env, paths, build) {
  const bootstrap = path.join(PLUGIN_ROOT, BOOTSTRAP);
  const result = spawnSync(paths.python, ['-I', bootstrap, 'binary-path', build], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env,
    windowsHide: true,
  });
  if (result === null || result.status !== 0) {
    const tail = typeof result?.stderr === 'string' ? result.stderr.trim().slice(-400) : '';
    fail(`cannot locate the Camoufox build ${build}: ${tail}`);
  }
  const lines = `${result.stdout ?? ''}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const binary = lines.length === 0 ? '' : lines[lines.length - 1];
  if (binary === '' || !existsSync(binary)) {
    fail(`the Camoufox launcher printed no existing executable for build ${build}.`);
  }
  return binary;
}

async function main() {
  const env = buildChildEnv(process.env);
  // Fail before provisioning anything: a display-less Linux host cannot start a
  // headed Camoufox, so it gets the one actionable sentence immediately instead
  // of minutes of runtime setup followed by a raw browser error.
  const displayless = displaylessLinuxProblem(env);
  if (displayless !== null) {
    fail(displayless);
  }
  const spec = resolveOverride(env, 'CAMOUFOX_MCP_PACKAGE', PACKAGE_PIN);
  const build = resolveOverride(env, 'CAMOUFOX_BROWSER_BUILD', BUILD_PIN);

  const paths = await ensureRuntime(env, spec, build);
  // L6 (2.29.0, #70): before this start adds its own lease, stop a previous
  // holder of this runtime generation only when its ancestry is verifiably gone
  // (an orphaned launcher whose creator exited). A live session, on any
  // profile, is never touched. Windows only; POSIX keeps the previous behaviour.
  sweepStaleRuntimeLeases(paths.venv, { log });
  // A lease lets a later start name the process that holds this generation instead
  // of saying only "in use". It lives inside the venv root, is written by the
  // process that stays alive for the wrapper's lifetime, and its removal is
  // best-effort: every reader ignores a lease whose pid is gone.
  const releaseLease = writeRuntimeLease(paths.venv);
  process.on('exit', releaseLease);
  log(
    `using the ${paths.state === 'built' ? 'new' : 'existing'} venv generation ${paths.generation} at ${paths.venv}`,
  );
  ensureBuild(env, paths, build);
  const binary = resolveBinary(env, paths, build);

  // The plugin-owned overlay build (2.17.0) is always on for this engine. It
  // creates or reuses an overlay under the plugin data directory (hardlinks and
  // junctions to the build; only `distribution/policies.json` is ours, with the
  // search block replaced and - only when `password_manager` is on - the two
  // password values true), verifies once with a short headless start that Firefox
  // reads it, renames the profile's old `search.json.mozlz4` aside once so the
  // stock engine list is rebuilt, and sets the state variables the entry point
  // uses (overlay applied; password prefs only when the password keys are in the
  // document). Any failure is reported and leaves the stock build in use for this
  // start; it never stops the server, and a directory this plugin did not write
  // is never touched.
  //
  // The profile is resolved first because the one-time search migration targets
  // it. applyDefaultProfile only fills in the default when neither `isolated` nor
  // an explicit user-data-dir is set, so this ordering changes nothing else.
  applyDefaultProfile(env);
  const overlay = await applyCamoufoxOverlay({
    env,
    pluginDataDir: dataDir(env),
    binary,
    build,
    python: paths.python,
    bootstrap: path.join(PLUGIN_ROOT, BOOTSTRAP),
    profileDir:
      typeof env.PLAYWRIGHT_MCP_USER_DATA_DIR === 'string' && env.PLAYWRIGHT_MCP_USER_DATA_DIR.trim() !== ''
        ? env.PLAYWRIGHT_MCP_USER_DATA_DIR
        : null,
    lease: true,
    log,
  });

  applyToolGroups(env);
  env.CAMOUFOX_EXECUTABLE_PATH =
    overlay !== null && typeof overlay.executable === 'string' && overlay.executable !== ''
      ? overlay.executable
      : binary;
  if (overlay !== null && typeof overlay.record === 'object' && overlay.record !== null) {
    process.stderr.write(`${CAMOUFOX_OVERLAY_RESULT_PREFIX}${JSON.stringify(overlay.record)}\n`);
  }

  log(
    `starting process pinned to build ${build.replace(/^v/, '')}; executable ${env.CAMOUFOX_EXECUTABLE_PATH}`,
  );
  const entry = path.join(PLUGIN_ROOT, ENTRY);
  const windows = process.platform === 'win32';
  if (windows) {
    // L4 (2.29.0, #70): the Python entry's parent-death watchdog watches this
    // launcher's pid, because the worker's direct parent is the venv shim and
    // the shim outlives a killed launcher.
    env.STEALTH_LAUNCHER_PID = String(process.pid);
  }
  // Windows (L3/L5): the launcher relays stdin to its child and the child's
  // stdout back, so it sees both directions of the protocol without taking a
  // byte from the wrapper; stdin EOF closes the child's stdin, and a period
  // without client activity (with no call in flight) ends this launcher so the
  // broker's dead-backend restart respawns it on the next call. POSIX keeps the
  // inherited stdio and signal forwarding it always had.
  const child = spawn(
    paths.python,
    ['-I', entry],
    windows
      ? { stdio: ['pipe', 'pipe', 'inherit'], env, windowsHide: true }
      : { stdio: 'inherit', env, windowsHide: true },
  );

  if (windows) {
    // The relayed backend stdout is a pipe now: a broker gone (EPIPE) must not
    // crash the launcher before its own shutdown path runs.
    process.stdout.on('error', (error) => {
      if (error.code !== 'EPIPE') {
        log(`stdout error: ${error.code ?? error.message}`);
      }
    });
    const idle = resolveBackendIdleMs(process.env, log);
    let treeKilled = false;
    superviseWindowsChild({
      child,
      log,
      idleMs: idle.ms,
      killTree: (pid) => {
        treeKilled = true;
        return killProcessTree(pid);
      },
    });
    // L3: a tree kill on this launcher's own exit. When the launcher leaves
    // while its child is still alive (a signal, an error), the worker tree dies
    // with it instead of being orphaned behind the venv shim.
    process.on('exit', () => {
      if (treeKilled || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      killProcessTree(child.pid);
    });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(signal, () => {
        process.exit(signalExitCode(signal));
      });
    }
  } else {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(signal, () => {
        child.kill(signal);
      });
    }
  }

  child.on('error', (error) => {
    fail(`failed to launch ${spec}: ${error.message}`);
  });

  if (windows) {
    // The exit code is mirrored only after the relayed stdout has been flushed
    // (Q19 also fixed: a signalled child maps to 128 + signo instead of a
    // re-raise the launcher's own listener swallowed).
    let childResult = null;
    child.on('exit', (code, signal) => {
      childResult = { code, signal };
    });
    child.on('close', () => {
      const result = childResult ?? { code: 1, signal: null };
      const finalCode =
        result.signal !== null ? signalExitCode(result.signal) : result.code === null ? 1 : result.code;
      let finished = false;
      const finish = () => {
        if (!finished) {
          finished = true;
          process.exit(finalCode);
        }
      };
      const guard = setTimeout(finish, 1500);
      guard.unref?.();
      try {
        process.stdout.write('', finish);
      } catch {
        finish();
      }
    });
  } else {
    child.on('exit', (code, signal) => {
      if (signal !== null) {
        // Q19: process.kill(process.pid, signal) was delivered to our own
        // listener for the same signal and the launcher never died. Exit
        // 128 + signo.
        process.exit(signalExitCode(signal));
        return;
      }
      process.exit(code === null ? 1 : code);
    });
  }
}

// Run only when invoked as the launcher, so the unit suite can import the pure
// helpers without provisioning a runtime or starting a backend.
const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
if (invokedPath !== null && import.meta.url === pathToFileURL(invokedPath).href) {
  main().catch((error) => {
    fail(error instanceof Error ? error.message : String(error));
  });
}
