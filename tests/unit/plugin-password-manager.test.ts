import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// Camoufox saved logins, autofill and search engines (2.17.0). The pinned build
// locks Firefox's login manager off through its own enterprise policy, replaces
// the stock search-engine list with one dummy engine, and has no readable
// per-user policy directory on Windows, so the engine always runs on a
// plugin-owned overlay build: hardlinks/junctions to the machine-wide build with
// a modified distribution/policies.json, run via CAMOUFOX_EXECUTABLE_PATH. This
// suite pins:
//   - both plugin manifests (2.17.0, the overlay help text), the environment
//     mapping and the settings counts;
//   - the overlay mechanics: plan, hardlink/junction recipe, copy fallback,
//     free-space and junction guards, marker, integrity, swap, removal, pruning;
//   - the policy transform: the search block is replaced by exactly
//     { Default: "Google", PreventInstalls: false, Add } and the two password
//     values are flipped only when password_manager is on (with the form-history
//     lock relaxed and formautofill kept, 2.27.0), with every other byte kept;
//   - the apply flow: the overlay is always on for camoufox, creation,
//     verification, caching, every failure path, the prefs-only path, the
//     one-time search migration (backup + marker) and the off path (no password
//     keys, overlay still on);
//   - the entry point's saved-login/autofill prefs, the user executable_path
//     strip and the overlay state (tests/python);
//   - the broker report: off adds no password key anywhere, search keys appear
//     for the camoufox engine only, on reports what happened and the engines that
//     cannot apply it say so; a blocked overlay (2.27.1, #76) adds the structured
//     blocked source, failure kind, blocking-lease count and remediation, and
//     an applied payload carries none of those keys.
interface JsonRpcResponse {
  id?: number;
  result?: {
    tools?: { name: string; description?: string }[];
    content?: { type: string; text?: string }[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    instructions?: string;
    serverInfo?: { name?: string; version?: string };
  };
  error?: { code: number; message: string };
}

interface BrokerSession {
  request: (method: string, params?: Record<string, unknown>) => Promise<JsonRpcResponse>;
  stderr: () => string;
  close: () => Promise<void>;
}

interface Resolution {
  enabled: boolean;
  raw: string | null;
  problem: 'placeholder' | 'ignored' | null;
}

interface ApplyResult {
  status: string;
  note: string | null;
  policyFile: string | null;
  overlay: string | null;
  overlayMode: string | null;
  executable: string | null;
  searchSource?: string | null;
  searchDefault?: string | null;
  searchMigration?: string | null;
  searchBackupFile?: string | null;
}

interface PasswordModule {
  PASSWORD_MANAGER_ENGINE_ID: string;
  PASSWORD_MANAGER_SETTING_VAR: string;
  PASSWORD_MANAGER_STATE_VAR: string;
  PASSWORD_MANAGER_STATE_OVERLAY: string;
  PASSWORD_MANAGER_STATE_PREFS: string;
  PASSWORD_MANAGER_STATE_APPLIED: string;
  PASSWORD_MANAGER_PREFS: Record<string, unknown>;
  PASSWORD_MANAGER_APPLIED_SENTENCE: string;
  PASSWORD_MANAGER_PREFS_SENTENCE: string;
  PASSWORD_MANAGER_WINDOWS_DEAD_PATH_NOTE: string;
  CAMOUFOX_OVERLAY_STATE_VAR: string;
  CAMOUFOX_OVERLAY_STATE_APPLIED: string;
  CAMOUFOX_OVERLAY_STATE_BLOCKED: string;
  CAMOUFOX_OVERLAY_STATE_STOCK: string;
  SEARCH_ENGINE_DEFAULT: string;
  SEARCH_ENGINE_SET: readonly Record<string, string>[];
  SEARCH_ENGINES_POLICY: Record<string, unknown>;
  SEARCH_PROFILE_FILENAME: string;
  SEARCH_MIGRATION_MARKER_FILENAME: string;
  resolvePasswordManager(env?: Record<string, string | undefined>): Resolution;
  passwordManagerProblemNote(resolution: Resolution): string | null;
  passwordPolicyLocked(buildPolicy: unknown): boolean;
  searchPolicyApplies(buildPolicy: unknown): boolean;
  searchPolicyLockFree(managed: unknown): { ok: boolean; reason: string | null };
  managedPolicy(buildPolicy: unknown, options?: Record<string, unknown>): Record<string, unknown> | null;
  probePolicy(managed: unknown): Record<string, unknown> | null;
  policyBytes(policy: unknown): string;
  sha256(text: string): string;
  sha256File(file: string): string | null;
  writeFileAtomic(target: string, text: string): void;
  readPasswordPolicyRecord(pluginDataDir: string): Record<string, unknown> | null;
  writePasswordPolicyRecord(pluginDataDir: string, record: Record<string, unknown>): void;
  passwordUserConfigProblem(env: Record<string, string | undefined>): string | null;
  hasFirefoxLoginStore(profileDir: string): boolean;
  searchMigrationMarkerPath(profileDir: string): string;
  readSearchMigrationMarker(profileDir: string): Record<string, unknown> | null;
  migrateSearchProfile(options: Record<string, unknown>): {
    status: string;
    backup: string | null;
    note: string | null;
  };
  applyPasswordManager(options: Record<string, unknown>): Promise<ApplyResult>;
  applyCamoufoxOverlay(options: Record<string, unknown>): Promise<ApplyResult>;
  applyPerUserPolicyFile(options: Record<string, unknown>): Promise<ApplyResult>;
}

interface OverlayMarker {
  version: number;
  engine: string;
  pluginOverlayFormat: number;
  sourceBuild: string;
  sourcePolicySha256: string;
  managedPolicySha256: string;
  probePolicySha256: string;
  mode: 'hardlink' | 'copy';
  files: { name: string; size: number; mtimeMs: number; link: boolean }[];
  junctions: { name: string; target: string }[];
  createdAt: string;
  verifiedAt: string | null;
}

interface OverlayModule {
  OVERLAY_MARKER_FILENAME: string;
  OVERLAY_FORMAT: number;
  OVERLAY_MARKER_VERSION: number;
  OVERLAY_ROOT_NAME: string;
  overlayRoot(pluginDataDir: string): string;
  overlayTarget(pluginDataDir: string, buildDir: string, format?: number): string;
  overlayPolicyPath(overlayDir: string): string;
  overlayExecutablePath(overlayDir: string): string;
  isPathInsideOverlayRoot(root: string, candidate: string): boolean;
  isRealDirectory(candidate: string): boolean;
  readOverlayMarker(target: string): {
    state: 'missing' | 'foreign' | 'ours';
    marker: OverlayMarker | null;
    reason: string | null;
  };
  planOverlay(sourceDir: string): {
    files: { name: string; size: number; mtimeMs: number }[];
    directories: { name: string }[];
    distribution: boolean;
    totalBytes: number;
  };
  createOverlay(options: Record<string, unknown>): OverlayMarker;
  inspectOverlay(options: Record<string, unknown>): {
    ok: boolean;
    reason: string | null;
    needsFinalPolicy?: boolean;
  };
  swapOverlay(options: Record<string, unknown>): { reused: boolean };
  removeOverlay(options: Record<string, unknown>): { removed: boolean; reason: string | null };
  pruneOverlays(options: Record<string, unknown>): {
    removed: string[];
    kept: string[];
    failed: { name: string; reason: string }[];
  };
  cleanStaleTemps(options: Record<string, unknown>): { removed: string[] };
  classifyOverlayProcessInfo(
    info: { name?: string; commandLine?: string } | null,
  ): 'launcher' | 'other' | null;
  countLiveLeases(
    target: string,
    pidAlive?: (pid: number) => boolean,
    processKind?: (pid: number) => string | null,
  ): { stale: string[]; kept: string[] };
  pruneStaleLeases(
    target: string,
    pidAlive?: (pid: number) => boolean,
    processKind?: (pid: number) => string | null,
  ): { removed: string[]; kept: string[] };
  overlayInUse(
    target: string,
    pidAlive?: (pid: number) => boolean,
    processKind?: (pid: number) => string | null,
  ): boolean;
  leaseOverlay(target: string): void;
  releaseOverlay(target: string, pid?: number): void;
}

interface ChildEnvLauncher {
  buildChildEnv(source: Record<string, string | undefined>): Record<string, string | undefined>;
}

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const universalDir = path.join(repoRoot, 'plugins', 'cloakbrowser');
const camoufoxDir = path.join(repoRoot, 'plugins', 'camoufox');
const pythonSuitePath = path.join(repoRoot, 'tests', 'python', 'test_camoufox_password_manager.py');
const library = (await import(
  new URL('../../shared/core/lib/password-manager.mjs', import.meta.url).href
)) as unknown as PasswordModule;
const overlays = (await import(
  new URL('../../shared/core/lib/camoufox-overlay.mjs', import.meta.url).href
)) as unknown as OverlayModule;
const camoufoxLauncher = (await import(
  new URL('../../shared/core/launch-camoufox.mjs', import.meta.url).href
)) as unknown as ChildEnvLauncher;

const STUB_SOURCE = `import readline from 'node:readline';
const TOOLS = ['browser_navigate', 'browser_snapshot'];
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }
function handle(message) {
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'stub-password-manager', version: '0.0.0' },
      instructions: 'stub instructions.',
    } });
    return;
  }
  if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS.map((name) => ({
      name, description: 'stub ' + name, inputSchema: { type: 'object', properties: {} },
    })) } });
    return;
  }
  send({ jsonrpc: '2.0', id: message.id, result: {} });
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => { if (line.trim() !== '') { try { handle(JSON.parse(line)); } catch {} } });
rl.on('close', () => process.exit(0));
`;

const tempRoots: string[] = [];
const sessions: BrokerSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await session.close();
  }
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempRoots.push(root);
  return root;
}

// The shipped build's own policy shape (2026-10-27), including the search block
// that hides every stock engine, points the default at the dummy `None` engine
// and adds that dummy. The overlay replaces only these subtrees.
const BUILD_POLICY = {
  '__COMMENT__ More Information': 'https://example.invalid/policy-templates',
  policies: {
    AppUpdateURL: 'https://localhost',
    DisableAppUpdate: true,
    DisableTelemetry: true,
    DisableFormHistory: true,
    PasswordManagerEnabled: false,
    OfferToSaveLogins: false,
    Extensions: { Uninstall: ['formautofill@mozilla.org', 'screenshots@mozilla.org'] },
    SearchEngines: {
      PreventInstalls: true,
      Remove: ['Google', 'DuckDuckGo', 'Bing', 'Amazon.com', 'eBay', 'Twitter', 'Wikipedia (en)'],
      Default: 'None',
      Add: [
        {
          Name: 'None',
          Description: 'None',
          Alias: '',
          Method: 'POST',
          URLTemplate: 'http://127.0.0.1',
          PostData: '',
        },
      ],
    },
  },
};
const BUILD_POLICY_TEXT = `${JSON.stringify(BUILD_POLICY, null, 2)}\n`;
// The managed document with the password keys (the default test environment sets
// password_manager=true) and the search-only one the off path writes.
const MANAGED_TEXT = library.policyBytes(library.managedPolicy(BUILD_POLICY, { passwordOn: true }));
const SEARCH_MANAGED_TEXT = library.policyBytes(library.managedPolicy(BUILD_POLICY));
const PROBE_TEXT = library.policyBytes(
  library.probePolicy(library.managedPolicy(BUILD_POLICY, { passwordOn: true })),
);
const SEARCH_PROBE_TEXT = library.policyBytes(library.probePolicy(library.managedPolicy(BUILD_POLICY)));

interface Fixture {
  root: string;
  buildDir: string;
  binary: string;
  pluginData: string;
  target: string;
  build: string;
}

// The real Camoufox cache layout shape, with a small stand-in tree: one
// executable, three data files, three directories and the build's policy.
function buildFixture(
  options: {
    policyText?: string | null;
    extraFiles?: Record<string, string>;
    extraDirectories?: string[];
  } = {},
): Fixture {
  const root = tempRoot('camoufox-overlay-');
  const buildDir = path.join(root, 'cache', 'Cache', 'browsers', 'official', '156.0.1-beta.39-b38343bc');
  const build = 'v156.0.1-beta.39';
  mkdirSync(path.join(buildDir, 'distribution'), { recursive: true });
  const files: Record<string, string> = {
    'camoufox.exe': 'fake-executable',
    'xul.dll': 'fake-xul-bytes',
    'application.ini': '[App]\nName=Camoufox\n',
    'version.json': '{"version":"156.0.1"}\n',
    ...(options.extraFiles ?? {}),
  };
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(buildDir, name), content);
  }
  for (const dir of ['browser', 'defaults', 'fonts', ...(options.extraDirectories ?? [])]) {
    mkdirSync(path.join(buildDir, dir), { recursive: true });
    writeFileSync(path.join(buildDir, dir, 'contents.txt'), dir);
  }
  if (options.policyText !== null) {
    writeFileSync(
      path.join(buildDir, 'distribution', 'policies.json'),
      options.policyText ?? BUILD_POLICY_TEXT,
    );
  }
  const pluginData = path.join(root, 'plugin-data');
  return {
    root,
    buildDir,
    binary: path.join(buildDir, 'camoufox.exe'),
    pluginData,
    target: overlays.overlayTarget(pluginData, buildDir),
    build,
  };
}

interface RunResult {
  result: ApplyResult;
  env: Record<string, string | undefined>;
  probeCalls: number;
  probeBinaries: string[];
  logs: string[];
}

async function runApply(
  fixture: Fixture,
  options: {
    env?: Record<string, string | undefined>;
    platform?: string;
    probe?: () => Promise<Record<string, unknown>>;
    pluginDataDir?: string;
    binary?: string;
    build?: string;
    overlayOps?: Record<string, unknown>;
    profileDir?: string;
    step?: (options: Record<string, unknown>) => Promise<ApplyResult>;
  } = {},
): Promise<RunResult> {
  const env: Record<string, string | undefined> = {
    STEALTH_PASSWORD_MANAGER: 'true',
    ...(options.env ?? {}),
  };
  let probeCalls = 0;
  const probeBinaries: string[] = [];
  const logs: string[] = [];
  const step =
    options.step ?? ((stepOptions: Record<string, unknown>) => library.applyCamoufoxOverlay(stepOptions));
  const result = await step({
    env,
    pluginDataDir: options.pluginDataDir ?? fixture.pluginData,
    binary: options.binary ?? fixture.binary,
    build: options.build ?? fixture.build,
    python: 'python',
    bootstrap: 'camoufox_bootstrap.py',
    platform: options.platform ?? 'win32',
    profileDir: options.profileDir ?? null,
    log: (message: unknown) => logs.push(String(message)),
    probe: async (probeOptions: Record<string, unknown>) => {
      probeCalls += 1;
      probeBinaries.push(String(probeOptions.binary));
      return options.probe === undefined ? { state: 'denied' } : options.probe();
    },
    overlayOps: options.overlayOps ?? {},
  });
  return { result, env, probeCalls, probeBinaries, logs };
}

function record(fixture: Fixture, pluginDataDir?: string): Record<string, unknown> | null {
  return library.readPasswordPolicyRecord(pluginDataDir ?? fixture.pluginData);
}

function markerBase(fixture: Fixture, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: overlays.OVERLAY_MARKER_VERSION,
    engine: 'camoufox',
    sourceBuild: path.resolve(fixture.buildDir),
    sourceExe: fixture.binary,
    sourcePolicySha256: library.sha256(BUILD_POLICY_TEXT),
    managedPolicySha256: library.sha256(MANAGED_TEXT),
    probePolicySha256: library.sha256(PROBE_TEXT),
    createdAt: '2026-10-26T18:20:50Z',
    verifiedAt: null,
    pluginOverlayFormat: overlays.OVERLAY_FORMAT,
    ...overrides,
  };
}

function createFixtureOverlay(
  fixture: Fixture,
  options: {
    tempName?: string;
    markerOverrides?: Record<string, unknown>;
    link?: (source: string, destination: string) => void;
    junction?: (target: string, destination: string, type: string) => void;
    freeBytes?: () => number | null;
    policyText?: string;
  } = {},
): { marker: OverlayMarker; tempDir: string } {
  const tempDir = path.join(
    fixture.pluginData,
    overlays.OVERLAY_ROOT_NAME,
    options.tempName ?? 'build.tmp-1-abcdef',
  );
  const marker = overlays.createOverlay({
    sourceDir: fixture.buildDir,
    tempDir,
    probePolicyText: options.policyText ?? PROBE_TEXT,
    markerBase: markerBase(fixture, options.markerOverrides),
    ...(options.link === undefined ? {} : { link: options.link }),
    ...(options.junction === undefined ? {} : { junction: options.junction }),
    ...(options.freeBytes === undefined ? {} : { freeBytes: options.freeBytes }),
  });
  return { marker, tempDir };
}

// --- the shipped manifests -------------------------------------------------
describe('password_manager in the shipped manifests', () => {
  const plugins = ['cloakbrowser', 'camoufox'] as const;

  it.each(plugins)(
    'declares a boolean, on by default since 2.28.0, with the overlay and security text (%s)',
    (name) => {
      const plugin = JSON.parse(
        readFileSync(path.join(repoRoot, 'plugins', name, '.claude-plugin', 'plugin.json'), 'utf8'),
      ) as {
        version: string;
        userConfig: Record<string, { type?: string; default?: unknown; description?: string }>;
      };
      expect(plugin.version).toBe('2.31.14');
      const setting = plugin.userConfig.password_manager;
      expect(setting, `${name} declares password_manager`).toBeDefined();
      expect(setting.type).toBe('boolean');
      expect(setting.default).toBe(true);
      expect(Object.hasOwn(setting, 'options')).toBe(false);
      const description = setting.description ?? '';
      for (const phrase of [
        'On by default',
        'Default: true',
        'logins.db',
        'key4.db',
        'prompt-injected',
        'browser_snapshot',
        'plain HTTP stays off',
        'Address/credit-card autofill and form',
        'history are enabled too',
        'formautofill kept',
        'Yahoo! JAPAN',
        'Yahoo',
        'Brave',
        'Ecosia',
        'Qwant',
        'Startpage',
        'copy-keep',
        'profile-copy.mjs',
        'PasswordManagerEnabled',
        'OfferToSaveLogins',
        'plugin-owned overlay',
        'hardlinks',
        'junctions',
        'blocked-by-overlay',
        'blocked-by-existing-overlay',
        'search engines',
        'Google as the default',
        'turning it off removes only those',
        ...(name === 'cloakbrowser' ? ['native-unavailable'] : []),
        'never reads, logs or transmits',
        '2FA',
      ]) {
        expect(description, `${name} help text names ${phrase}`).toContain(phrase);
      }
    },
  );

  it.each(plugins)('maps the setting to exactly one environment reference (%s)', (name) => {
    const mcp = JSON.parse(readFileSync(path.join(repoRoot, 'plugins', name, '.mcp.json'), 'utf8')) as Record<
      string,
      { env?: Record<string, string> }
    >;
    const env = mcp[name].env ?? {};
    expect(env.STEALTH_PASSWORD_MANAGER).toBe('${user_config.password_manager}');
    expect(Object.values(env).filter((value) => value === '${user_config.password_manager}')).toHaveLength(1);
  });

  it('keeps the settings counts at 36 and 24', () => {
    for (const [name, count] of [
      ['cloakbrowser', 36],
      ['camoufox', 24],
    ] as const) {
      const plugin = JSON.parse(
        readFileSync(path.join(repoRoot, 'plugins', name, '.claude-plugin', 'plugin.json'), 'utf8'),
      ) as { userConfig: Record<string, unknown> };
      expect(Object.keys(plugin.userConfig), `${name}`).toHaveLength(count);
    }
  });

  it('documents the setting in both READMEs and keeps the credential-form rule', () => {
    for (const dir of [universalDir, camoufoxDir]) {
      const readme = readFileSync(path.join(dir, 'README.md'), 'utf8');
      expect(readme).toContain('password_manager');
      expect(readme).toContain('Saved logins and autofill');
      expect(readme).toContain('Never automate the Google credential form');
      expect(readme).toContain('logins.db');
      expect(readme).toContain('key4.db');
      expect(readme).toContain('camoufox-overlay');
      expect(readme).toContain('blocked-by-overlay');
      expect(readme).toContain('passwordManagerOverlay');
      expect(readme).toContain('searchEnginesSource');
      expect(readme).toContain('searchEnginesNote');
      expect(readme).toContain('search.json.mozlz4');
    }
    expect(readFileSync(path.join(universalDir, 'README.md'), 'utf8')).toContain('native-unavailable');
    expect(readFileSync(path.join(camoufoxDir, 'README.md'), 'utf8')).toContain('**2.31.14**');
  });
});

// --- the shared helpers ----------------------------------------------------
describe('the shared password-manager helpers', () => {
  it('is off unless the value is an explicit true spelling', () => {
    expect(library.PASSWORD_MANAGER_ENGINE_ID).toBe('camoufox');
    expect(library.PASSWORD_MANAGER_SETTING_VAR).toBe('STEALTH_PASSWORD_MANAGER');
    expect(library.PASSWORD_MANAGER_STATE_VAR).toBe('STEALTH_PASSWORD_MANAGER_STATE');
    expect(library.PASSWORD_MANAGER_STATE_OVERLAY).toBe('overlay');
    expect(library.PASSWORD_MANAGER_STATE_PREFS).toBe('prefs');
    expect(library.PASSWORD_MANAGER_PREFS).toEqual({
      'signon.rememberSignons': true,
      'signon.autofillForms': true,
      'signon.autofillForms.http': false,
      'signon.formlessCapture.enabled': true,
      'browser.formfill.enable': true,
      'browser.urlbar.autoFill': true,
      'extensions.formautofill.addresses.enabled': true,
      'extensions.formautofill.creditCards.enabled': true,
      'extensions.formautofill.addresses.supported': 'on',
      'extensions.formautofill.creditCards.supported': 'on',
      'privacy.clearOnShutdown_v2.formdata': false,
    });
    expect(Object.keys(library.PASSWORD_MANAGER_PREFS)).not.toContain('toolkit.policies.perUserDir');
    for (const value of [undefined, '', 'false', '0', 'no', 'off', ' FALSE ']) {
      expect(library.resolvePasswordManager({ STEALTH_PASSWORD_MANAGER: value }), `${String(value)}`).toEqual(
        {
          enabled: false,
          raw: value === undefined || String(value).trim() === '' ? null : String(value).trim(),
          problem: null,
        },
      );
    }
    for (const value of ['true', '1', 'yes', 'on', ' TRUE ']) {
      expect(library.resolvePasswordManager({ STEALTH_PASSWORD_MANAGER: value }).enabled, `${value}`).toBe(
        true,
      );
    }
  });

  it('treats an unsubstituted placeholder and an unknown value as off with one note', () => {
    const placeholder = library.resolvePasswordManager({
      STEALTH_PASSWORD_MANAGER: '${user_config.password_manager}',
    });
    expect(placeholder).toMatchObject({ enabled: false, problem: 'placeholder' });
    expect(library.passwordManagerProblemNote(placeholder)).toContain('placeholder');
    const ignored = library.resolvePasswordManager({ STEALTH_PASSWORD_MANAGER: 'sometimes' });
    expect(ignored).toMatchObject({ enabled: false, problem: 'ignored' });
    expect(library.passwordManagerProblemNote(ignored)).toContain('not a boolean');
    expect(library.passwordManagerProblemNote(library.resolvePasswordManager({}))).toBeNull();
    expect(
      library.passwordManagerProblemNote(
        library.resolvePasswordManager({ STEALTH_PASSWORD_MANAGER: 'true' }),
      ),
    ).toBeNull();
  });

  it('replaces the search block, the password keys and the form-history lock, and never mutates the source', () => {
    const before = JSON.stringify(BUILD_POLICY);
    const managed = library.managedPolicy(BUILD_POLICY, { passwordOn: true }) as {
      policies: Record<string, unknown>;
    };
    expect(managed).not.toBeNull();
    expect(JSON.stringify(BUILD_POLICY), 'the build document is never mutated').toBe(before);
    expect(managed.policies.PasswordManagerEnabled).toBe(true);
    expect(managed.policies.OfferToSaveLogins).toBe(true);
    // 2.27.0: the setting promises autofill, so the form-history lock is
    // relaxed and formautofill is kept installed (P9 reversed, Q1 = A).
    expect(managed.policies.DisableFormHistory).toBe(false);
    expect(managed.policies.Extensions).toEqual({ Uninstall: ['screenshots@mozilla.org'] });
    // The shipped block (Remove/Default None/Add None) is replaced by exactly the
    // documented keys: the engine set, Google once as the default, no engine
    // installs blocked and nothing locked. See the comment on SEARCH_ENGINE_SET
    // for why explicit entries are required in this build.
    expect(managed.policies.SearchEngines).toEqual({
      Default: 'Google',
      PreventInstalls: false,
      Add: [...library.SEARCH_ENGINE_SET],
    });
    expect(Object.keys(managed.policies.SearchEngines as object).sort()).toEqual([
      'Add',
      'Default',
      'PreventInstalls',
    ]);
    const expected = {
      ...BUILD_POLICY,
      policies: {
        ...BUILD_POLICY.policies,
        PasswordManagerEnabled: true,
        OfferToSaveLogins: true,
        DisableFormHistory: false,
        Extensions: { Uninstall: ['screenshots@mozilla.org'] },
        SearchEngines: {
          Default: 'Google',
          PreventInstalls: false,
          Add: [...library.SEARCH_ENGINE_SET],
        },
      },
    };
    expect(managed).toEqual(expected);
    for (const [key, value] of Object.entries(BUILD_POLICY.policies)) {
      if (
        key === 'PasswordManagerEnabled' ||
        key === 'OfferToSaveLogins' ||
        key === 'DisableFormHistory' ||
        key === 'Extensions' ||
        key === 'SearchEngines'
      ) {
        continue;
      }
      expect(managed.policies[key], `${key}`).toEqual(value);
    }
    expect((managed as Record<string, unknown>)['__COMMENT__ More Information']).toBe(
      BUILD_POLICY['__COMMENT__ More Information'],
    );
    // Re-deriving from the same source is stable (idempotent, no drift).
    expect(library.managedPolicy(BUILD_POLICY, { passwordOn: true })).toEqual(managed);
    // The serialized block carries no lock and no suggestion/partner machinery.
    const searchText = JSON.stringify(managed.policies.SearchEngines);
    for (const lockKey of ['Locked', 'Allow', 'DefaultPrivate', 'SuggestURLTemplate', 'PostData']) {
      expect(searchText, `${lockKey}`).not.toContain(lockKey);
      expect(managed.policies, `${lockKey}`).not.toHaveProperty(lockKey);
    }
    // Password off (2.17.0): the search block is still replaced, the password
    // values are untouched, and the stock form-history lock and formautofill
    // uninstall survive byte-identical.
    const searchOnly = library.managedPolicy(BUILD_POLICY) as { policies: Record<string, unknown> };
    expect(searchOnly.policies.SearchEngines).toEqual({
      Default: 'Google',
      PreventInstalls: false,
      Add: [...library.SEARCH_ENGINE_SET],
    });
    expect(searchOnly.policies.PasswordManagerEnabled).toBe(false);
    expect(searchOnly.policies.OfferToSaveLogins).toBe(false);
    expect(searchOnly.policies.DisableFormHistory).toBe(true);
    expect(searchOnly.policies.Extensions).toEqual({
      Uninstall: ['formautofill@mozilla.org', 'screenshots@mozilla.org'],
    });
    expect(library.managedPolicy({})).toBeNull();
    expect(library.managedPolicy(null)).toBeNull();
    expect(library.managedPolicy({ policies: [] })).toBeNull();
  });

  it('ships the engines the pinned build carries plus the policy-only Yahoo and Brave, with HTTPS templates and no partner codes', () => {
    expect(library.SEARCH_ENGINE_SET.map((entry: Record<string, string>) => entry.Name)).toEqual([
      'Google',
      'DuckDuckGo',
      'Bing',
      'Wikipedia (en)',
      'Perplexity',
      'Yahoo! JAPAN',
      'Ecosia',
      'Qwant',
      'Startpage',
      '百度',
      'Yahoo',
      'Brave',
    ]);
    for (const entry of library.SEARCH_ENGINE_SET as Record<string, string>[]) {
      expect(entry.Method, `${entry.Name}`).toBe('GET');
      expect(entry.URLTemplate, `${entry.Name}`).toContain('{searchTerms}');
      expect(entry.URLTemplate, `${entry.Name}`).toMatch(/^https:\/\//u);
      expect(Object.keys(entry).sort(), `${entry.Name}`).toEqual([
        'Description',
        'Method',
        'Name',
        'URLTemplate',
      ]);
    }
    expect((library.SEARCH_ENGINE_SET as Record<string, string>[]).map((entry) => entry.URLTemplate)).toEqual(
      [
        'https://www.google.com/search?q={searchTerms}',
        'https://duckduckgo.com/?q={searchTerms}',
        'https://www.bing.com/search?q={searchTerms}',
        'https://en.wikipedia.org/wiki/Special:Search?search={searchTerms}',
        'https://www.perplexity.ai/search?q={searchTerms}',
        'https://search.yahoo.co.jp/search?p={searchTerms}',
        'https://www.ecosia.org/search?q={searchTerms}',
        'https://www.qwant.com/?q={searchTerms}',
        'https://www.startpage.com/sp/search?q={searchTerms}',
        'https://www.baidu.com/baidu?wd={searchTerms}',
        'https://search.yahoo.com/search?p={searchTerms}',
        'https://search.brave.com/search?q={searchTerms}',
      ],
    );
    // The build keys policy engines by exact name and throws `duplicate-title`
    // on a repeated name (`#addEngineToStore` -> `#getEngineByName`), so every
    // name must be unique; "Yahoo" (classic) and "Yahoo! JAPAN" are two engines.
    const names = library.SEARCH_ENGINE_SET.map((entry: Record<string, string>) => entry.Name);
    expect(new Set(names).size, 'engine names are unique').toBe(names.length);
    expect(names).toContain('Yahoo');
    expect(names).toContain('Yahoo! JAPAN');
    // Mojeek is carried neither by the build's configuration nor by Firefox's
    // and is not seeded; the UI stays editable so a user can still add it.
    expect(names).not.toContain('Mojeek');
  });

  it('decides when the search transform applies and asserts it is lock-free', () => {
    expect(library.SEARCH_ENGINE_DEFAULT).toBe('Google');
    expect(library.SEARCH_ENGINES_POLICY).toEqual({
      Default: 'Google',
      PreventInstalls: false,
      Add: [...library.SEARCH_ENGINE_SET],
    });
    expect(library.searchPolicyApplies(BUILD_POLICY)).toBe(true);
    expect(library.searchPolicyApplies({ policies: { SearchEngines: {} } })).toBe(true);
    expect(library.searchPolicyApplies({ policies: {} })).toBe(false);
    expect(library.searchPolicyApplies({})).toBe(false);
    expect(library.searchPolicyApplies(null)).toBe(false);
    // A document without the block is left alone: stock already, nothing added.
    const noSearch = library.managedPolicy(
      { policies: { PasswordManagerEnabled: false, OfferToSaveLogins: false } },
      { passwordOn: false },
    ) as { policies: Record<string, unknown> };
    expect(noSearch.policies).not.toHaveProperty('SearchEngines');
    const ok = library.searchPolicyLockFree(library.managedPolicy(BUILD_POLICY));
    expect(ok).toEqual({ ok: true, reason: null });
    expect(library.searchPolicyLockFree({ policies: { SearchEngines: { Default: 'None' } } }).ok).toBe(false);
    expect(
      library.searchPolicyLockFree({
        policies: { SearchEngines: { Default: 'Google', PreventInstalls: true, Locked: true } },
      }).ok,
    ).toBe(false);
    expect(library.searchPolicyLockFree({ policies: {} }).ok).toBe(false);
  });

  it('adds only the geolocation probe policy to the verification document', () => {
    const managed = library.managedPolicy(BUILD_POLICY, { passwordOn: true }) as {
      policies: Record<string, unknown>;
    };
    const probe = library.probePolicy(managed) as { policies: Record<string, unknown> };
    expect(probe.policies.Permissions).toEqual({ Location: { BlockNewRequests: true } });
    expect(probe.policies.PasswordManagerEnabled).toBe(true);
    expect(probe.policies.OfferToSaveLogins).toBe(true);
    expect(probe.policies.SearchEngines).toEqual({
      Default: 'Google',
      PreventInstalls: false,
      Add: [...library.SEARCH_ENGINE_SET],
    });
    expect(managed.policies.Permissions).toBeUndefined();
    const searchOnly = library.probePolicy(library.managedPolicy(BUILD_POLICY)) as {
      policies: Record<string, unknown>;
    };
    expect(searchOnly.policies.Permissions).toEqual({ Location: { BlockNewRequests: true } });
    expect(searchOnly.policies.PasswordManagerEnabled).toBe(false);
    expect(library.policyBytes(searchOnly)).toBe(SEARCH_PROBE_TEXT);
    const withPermissions = library.managedPolicy({
      policies: {
        Permissions: { Camera: { BlockNewRequests: true }, Location: { BlockNewRequests: false } },
      },
    });
    const merged = library.probePolicy(withPermissions) as {
      policies: { Permissions: Record<string, unknown> };
    };
    expect(merged.policies.Permissions).toEqual({
      Camera: { BlockNewRequests: true },
      Location: { BlockNewRequests: true },
    });
  });

  it('decides whether the build locks the manager off', () => {
    expect(library.passwordPolicyLocked(BUILD_POLICY)).toBe(true);
    expect(
      library.passwordPolicyLocked({ policies: { PasswordManagerEnabled: false, OfferToSaveLogins: true } }),
    ).toBe(true);
    expect(
      library.passwordPolicyLocked({ policies: { PasswordManagerEnabled: true, OfferToSaveLogins: true } }),
    ).toBe(false);
    expect(library.passwordPolicyLocked({ policies: {} })).toBe(false);
    expect(library.passwordPolicyLocked({})).toBe(true);
    expect(library.passwordPolicyLocked(null)).toBe(true);
  });

  it('keeps the record in plugin data and refuses unknown shapes', () => {
    const root = tempRoot('password-record-');
    expect(library.readPasswordPolicyRecord(root)).toBeNull();
    const good = {
      version: 1,
      engine: 'camoufox',
      status: 'applied',
      build: 'v1',
      overlay: null,
      managedPolicyHash: 'abc',
      verified: true,
    };
    library.writePasswordPolicyRecord(root, good);
    expect(library.readPasswordPolicyRecord(root)).toEqual(good);
    for (const status of [
      'prefs',
      'stock',
      'blocked-by-overlay',
      'blocked-by-existing-overlay',
      'blocked-by-build-policy',
      'blocked-config',
      'blocked-by-existing-policy',
    ]) {
      library.writePasswordPolicyRecord(root, { ...good, status });
      expect(library.readPasswordPolicyRecord(root)).toMatchObject({ status });
    }
    library.writePasswordPolicyRecord(root, { ...good, status: 'nonsense' });
    expect(library.readPasswordPolicyRecord(root)).toBeNull();
    library.writePasswordPolicyRecord(root, { ...good, status: 'setting' });
    expect(library.readPasswordPolicyRecord(root)).toBeNull();
    library.writePasswordPolicyRecord(root, { ...good, version: 2 });
    expect(library.readPasswordPolicyRecord(root)).toBeNull();
    writeFileSync(path.join(root, 'config', 'camoufox', 'password-manager.json'), '{not json');
    expect(library.readPasswordPolicyRecord(root)).toBeNull();
  });

  it('recognises the user config shapes the entry point refuses', () => {
    const root = tempRoot('password-config-');
    expect(library.passwordUserConfigProblem({})).toBeNull();
    const json = path.join(root, 'user.json');
    writeFileSync(json, JSON.stringify({ browser: { camoufoxOptions: { firefox_user_prefs: {} } } }));
    expect(library.passwordUserConfigProblem({ CAMOUFOX_MCP_CONFIG: json })).toBeNull();
    const ini = path.join(root, 'user.ini');
    writeFileSync(ini, 'browser = camoufox\n');
    expect(library.passwordUserConfigProblem({ CAMOUFOX_MCP_CONFIG: ini })).toContain('not JSON');
    expect(
      library.passwordUserConfigProblem({ CAMOUFOX_MCP_CONFIG: path.join(root, 'absent.json') }),
    ).toContain('does not exist');
    const badPrefs = path.join(root, 'bad-prefs.json');
    writeFileSync(badPrefs, JSON.stringify({ browser: { camoufoxOptions: { firefox_user_prefs: [] } } }));
    expect(library.passwordUserConfigProblem({ CAMOUFOX_MCP_CONFIG: badPrefs })).toContain(
      'firefox_user_prefs',
    );
    const badBrowser = path.join(root, 'bad-browser.json');
    writeFileSync(badBrowser, JSON.stringify({ browser: 'nope' }));
    expect(library.passwordUserConfigProblem({ CAMOUFOX_MCP_CONFIG: badBrowser })).toContain('"browser"');
  });

  it('reports the login store by file existence only', () => {
    const root = tempRoot('password-store-');
    expect(library.hasFirefoxLoginStore('')).toBe(false);
    expect(library.hasFirefoxLoginStore(root)).toBe(false);
    writeFileSync(path.join(root, 'logins.db'), 'not a database');
    expect(library.hasFirefoxLoginStore(root)).toBe(true);
    const other = tempRoot('password-store-dir-');
    mkdirSync(path.join(other, 'logins.db'));
    expect(library.hasFirefoxLoginStore(other)).toBe(true);
  });
});

// --- the overlay mechanics -------------------------------------------------
describe('the one-time search migration', () => {
  it('renames search.json.mozlz4 once, keeps the bytes as a backup and writes a marker', () => {
    const profile = tempRoot('search-migration-');
    const original = 'mozlz4-bytes-of-the-old-policy';
    writeFileSync(path.join(profile, library.SEARCH_PROFILE_FILENAME), original);
    const logs: string[] = [];
    const first = library.migrateSearchProfile({
      profileDir: profile,
      log: (line: string) => logs.push(line),
    });
    expect(first.status).toBe('renamed');
    expect(first.backup).toMatch(/^search\.json\.mozlz4\.backup-\d{8}T\d{6}Z$/u);
    expect(existsSync(path.join(profile, library.SEARCH_PROFILE_FILENAME))).toBe(false);
    expect(readFileSync(path.join(profile, first.backup!), 'utf8')).toBe(original);
    const marker = library.readSearchMigrationMarker(profile);
    expect(marker).toMatchObject({
      version: 1,
      engine: 'camoufox',
      migrated: true,
      backup: first.backup,
      reason: 'overlay-search-policy',
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('backup');
    // A second start does nothing and reports it honestly.
    const second = library.migrateSearchProfile({ profileDir: profile });
    expect(second).toMatchObject({ status: 'already', backup: null, note: null });
    expect(existsSync(path.join(profile, library.SEARCH_PROFILE_FILENAME))).toBe(false);
    // Firefox writing a fresh file after the migration is not renamed again.
    writeFileSync(path.join(profile, library.SEARCH_PROFILE_FILENAME), 'new stock file');
    expect(library.migrateSearchProfile({ profileDir: profile }).status).toBe('already');
    expect(existsSync(path.join(profile, library.SEARCH_PROFILE_FILENAME))).toBe(true);
  });

  it('reports no file and no profile without writing a marker', () => {
    const profile = tempRoot('search-migration-empty-');
    expect(library.migrateSearchProfile({ profileDir: profile })).toEqual({
      status: 'no-file',
      backup: null,
      note: null,
    });
    expect(existsSync(library.searchMigrationMarkerPath(profile))).toBe(false);
    expect(library.migrateSearchProfile({ profileDir: null })).toEqual({
      status: 'no-profile',
      backup: null,
      note: null,
    });
    expect(library.migrateSearchProfile({ profileDir: path.join(profile, 'absent') }).status).toBe(
      'no-profile',
    );
  });

  it('is never fatal when the rename or the marker write fails', () => {
    // A marker path that is a directory makes the marker write fail after a
    // successful rename: the outcome stays `renamed`, the note says the next
    // start may rename again, and nothing throws.
    const profile = tempRoot('search-migration-marker-');
    writeFileSync(path.join(profile, library.SEARCH_PROFILE_FILENAME), 'old');
    mkdirSync(library.searchMigrationMarkerPath(profile));
    const result = library.migrateSearchProfile({ profileDir: profile });
    expect(result.status).toBe('renamed');
    expect(String(result.note)).toContain('could not write');
    expect(String(result.note)).toContain('may move it aside once more');
    expect(existsSync(path.join(profile, result.backup!))).toBe(true);
    expect(library.readSearchMigrationMarker(profile)).toBeNull();
    // A profile path that is a file, not a directory, is reported as no profile
    // and never throws.
    const file = path.join(tempRoot('search-migration-file-'), 'profile-file');
    writeFileSync(file, 'x');
    expect(() => library.migrateSearchProfile({ profileDir: file })).not.toThrow();
    expect(library.migrateSearchProfile({ profileDir: file }).status).toBe('no-file');
  });

  it.skipIf(process.platform === 'win32')(
    'reports a failed rename and keeps the file (POSIX write-protected profile)',
    () => {
      // Windows has no portable way to deny a rename for the same user, so the
      // failure branch is exercised on the POSIX CI runners.
      const locked = tempRoot('search-migration-locked-');
      writeFileSync(path.join(locked, library.SEARCH_PROFILE_FILENAME), 'old');
      chmodSync(locked, 0o500);
      try {
        const failed = library.migrateSearchProfile({ profileDir: locked });
        expect(failed.status).toBe('failed');
        expect(String(failed.note)).toContain('could not be moved aside');
        expect(readFileSync(path.join(locked, library.SEARCH_PROFILE_FILENAME), 'utf8')).toBe('old');
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );
});

describe('the overlay build mechanics', () => {
  it('plans a build without the whole tree and refuses an unusable source', () => {
    const fixture = buildFixture();
    const plan = overlays.planOverlay(fixture.buildDir);
    expect(plan.distribution).toBe(true);
    expect(plan.files.map((file) => file.name).sort()).toEqual(
      ['application.ini', 'camoufox.exe', 'version.json', 'xul.dll'].sort(),
    );
    expect(plan.directories.map((dir) => dir.name).sort()).toEqual(['browser', 'defaults', 'fonts']);
    expect(plan.totalBytes).toBe(
      ['camoufox.exe', 'xul.dll', 'application.ini', 'version.json'].reduce(
        (sum, name) => sum + statSync(path.join(fixture.buildDir, name)).size,
        0,
      ),
    );
    const noDistribution = buildFixture({ policyText: null });
    rmSync(path.join(noDistribution.buildDir, 'distribution'), { recursive: true, force: true });
    expect(() => overlays.planOverlay(noDistribution.buildDir)).toThrow(/no distribution/);
    const noExe = buildFixture();
    rmSync(path.join(noExe.buildDir, 'camoufox.exe'));
    expect(() => overlays.planOverlay(noExe.buildDir)).toThrow(/camoufox\.exe/);
    const collision = buildFixture();
    writeFileSync(path.join(collision.buildDir, overlays.OVERLAY_MARKER_FILENAME), '{}');
    expect(() => overlays.planOverlay(collision.buildDir)).toThrow(/marker/);
  });

  it('creates the hardlink and junction recipe with a real distribution directory', () => {
    const fixture = buildFixture();
    const { marker, tempDir } = createFixtureOverlay(fixture);
    expect(marker.mode).toBe('hardlink');
    expect(marker.files.every((file) => file.link === true)).toBe(true);
    // Files are hardlinks: same inode and link count > 1.
    for (const file of planNames(fixture)) {
      const source = statSync(path.join(fixture.buildDir, file));
      const dest = statSync(path.join(tempDir, file));
      expect(`${dest.dev}:${dest.ino}`).toBe(`${source.dev}:${source.ino}`);
      expect(dest.nlink).toBeGreaterThan(1);
    }
    // Directories are junctions to the build, not copies.
    for (const dir of ['browser', 'defaults', 'fonts']) {
      const stats = lstatSync(path.join(tempDir, dir));
      expect(stats.isSymbolicLink()).toBe(true);
      expect(readlinkSync(path.join(tempDir, dir)).toLowerCase()).toBe(
        path.join(fixture.buildDir, dir).toLowerCase(),
      );
      expect(existsSync(path.join(tempDir, dir, 'contents.txt'))).toBe(true);
    }
    // distribution is a REAL directory holding the probe policy.
    const distribution = lstatSync(path.join(tempDir, 'distribution'));
    expect(distribution.isDirectory()).toBe(true);
    expect(distribution.isSymbolicLink()).toBe(false);
    expect(readFileSync(overlays.overlayPolicyPath(tempDir), 'utf8')).toBe(PROBE_TEXT);
    // The marker is written, names the source build and lists every entry.
    const stored = JSON.parse(
      readFileSync(path.join(tempDir, overlays.OVERLAY_MARKER_FILENAME), 'utf8'),
    ) as OverlayMarker;
    expect(stored).toEqual(marker);
    expect(stored.sourceBuild).toBe(path.resolve(fixture.buildDir));
    expect(stored.files).toHaveLength(4);
    expect(stored.junctions).toHaveLength(3);
    // The source build is untouched: same bytes and no extra entries.
    expect(readFileSync(path.join(fixture.buildDir, 'xul.dll'), 'utf8')).toBe('fake-xul-bytes');
    expect(readdirSync(fixture.buildDir).sort()).toEqual([
      'application.ini',
      'browser',
      'camoufox.exe',
      'defaults',
      'distribution',
      'fonts',
      'version.json',
      'xul.dll',
    ]);
  });

  it('falls back to copies across volumes and keeps the mtime for the integrity check', () => {
    const fixture = buildFixture();
    const { marker, tempDir } = createFixtureOverlay(fixture, {
      link: () => {
        const error = new Error('cross-device link not permitted') as NodeJS.ErrnoException;
        error.code = 'EXDEV';
        throw error;
      },
      freeBytes: () => 4 * 1024 * 1024 * 1024,
    });
    expect(marker.mode).toBe('copy');
    expect(marker.files.every((file) => file.link === false)).toBe(true);
    for (const file of planNames(fixture)) {
      const source = statSync(path.join(fixture.buildDir, file));
      const dest = statSync(path.join(tempDir, file));
      expect(dest.ino).not.toBe(source.ino);
      expect(readFileSync(path.join(tempDir, file))).toEqual(readFileSync(path.join(fixture.buildDir, file)));
      expect(Math.abs(dest.mtimeMs - source.mtimeMs)).toBeLessThanOrEqual(2);
    }
  });

  it('guards a copy with free space and refuses without junctions', () => {
    const fixture = buildFixture();
    expect(() =>
      createFixtureOverlay(fixture, {
        link: () => {
          const error = new Error('cross-device link not permitted') as NodeJS.ErrnoException;
          error.code = 'EXDEV';
          throw error;
        },
        freeBytes: () => 1024,
      }),
    ).toThrow(/not enough free space/);
    expect(() =>
      createFixtureOverlay(fixture, {
        junction: () => {
          const error = new Error('operation not permitted') as NodeJS.ErrnoException;
          error.code = 'EPERM';
          throw error;
        },
      }),
    ).toThrow(/junctions/);
    // Neither failed build left a usable target: only the temp trees exist.
    expect(overlays.readOverlayMarker(fixture.target).state).toBe('missing');
  });

  it('verifies a fresh overlay and detects every integrity change', () => {
    const fixture = buildFixture();
    const { marker, tempDir } = createFixtureOverlay(fixture);
    // The probe policy is recognised as ours and asks for the final document.
    const probeState = overlays.inspectOverlay({
      target: tempDir,
      marker,
      sourceDir: fixture.buildDir,
      sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
      managedPolicyHash: library.sha256(MANAGED_TEXT),
      probePolicyHash: library.sha256(PROBE_TEXT),
    });
    expect(probeState).toMatchObject({ ok: true, needsFinalPolicy: true });
    library.writeFileAtomic(overlays.overlayPolicyPath(tempDir), MANAGED_TEXT);
    const good = overlays.inspectOverlay({
      target: tempDir,
      marker,
      sourceDir: fixture.buildDir,
      sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
      managedPolicyHash: library.sha256(MANAGED_TEXT),
      probePolicyHash: library.sha256(PROBE_TEXT),
    });
    expect(good).toMatchObject({ ok: true, needsFinalPolicy: false });
    // A changed policy document.
    library.writeFileAtomic(overlays.overlayPolicyPath(tempDir), '{"policies":{"Foreign":true}}\n');
    const changed = overlays.inspectOverlay({
      target: tempDir,
      marker,
      sourceDir: fixture.buildDir,
      sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
      managedPolicyHash: library.sha256(MANAGED_TEXT),
      probePolicyHash: library.sha256(PROBE_TEXT),
    });
    expect(changed.ok).toBe(false);
    expect(changed.reason).toContain('policy file changed');
    library.writeFileAtomic(overlays.overlayPolicyPath(tempDir), MANAGED_TEXT);

    // A missing file.
    rmSync(path.join(tempDir, 'xul.dll'));
    expect(
      overlays.inspectOverlay({
        target: tempDir,
        marker,
        sourceDir: fixture.buildDir,
        sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
        managedPolicyHash: library.sha256(MANAGED_TEXT),
        probePolicyHash: library.sha256(PROBE_TEXT),
      }).reason,
    ).toContain('missing');

    // A changed size.
    const sizeFixture = buildFixture();
    const sizeOverlay = createFixtureOverlay(sizeFixture);
    library.writeFileAtomic(overlays.overlayPolicyPath(sizeOverlay.tempDir), MANAGED_TEXT);
    writeFileSync(path.join(sizeOverlay.tempDir, 'xul.dll'), 'longer-than-before');
    expect(
      overlays.inspectOverlay({
        target: sizeOverlay.tempDir,
        marker: sizeOverlay.marker,
        sourceDir: sizeFixture.buildDir,
        sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
        managedPolicyHash: library.sha256(MANAGED_TEXT),
        probePolicyHash: library.sha256(PROBE_TEXT),
      }).reason,
    ).toContain('changed');

    // A changed mtime.
    const timeFixture = buildFixture();
    const timeOverlay = createFixtureOverlay(timeFixture);
    library.writeFileAtomic(overlays.overlayPolicyPath(timeOverlay.tempDir), MANAGED_TEXT);
    const future = new Date(Date.now() + 60_000);
    utimesSync(path.join(timeOverlay.tempDir, 'application.ini'), future, future);
    expect(
      overlays.inspectOverlay({
        target: timeOverlay.tempDir,
        marker: timeOverlay.marker,
        sourceDir: timeFixture.buildDir,
        sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
        managedPolicyHash: library.sha256(MANAGED_TEXT),
        probePolicyHash: library.sha256(PROBE_TEXT),
      }).reason,
    ).toContain('changed');

    // A broken junction.
    const linkFixture = buildFixture();
    const linkOverlay = createFixtureOverlay(linkFixture);
    library.writeFileAtomic(overlays.overlayPolicyPath(linkOverlay.tempDir), MANAGED_TEXT);
    rmSync(path.join(linkOverlay.tempDir, 'browser'), { recursive: true });
    mkdirSync(path.join(linkOverlay.tempDir, 'browser'));
    expect(
      overlays.inspectOverlay({
        target: linkOverlay.tempDir,
        marker: linkOverlay.marker,
        sourceDir: linkFixture.buildDir,
        sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
        managedPolicyHash: library.sha256(MANAGED_TEXT),
        probePolicyHash: library.sha256(PROBE_TEXT),
      }).reason,
    ).toContain('no longer a junction');
  });

  it('detects a source file re-extracted in place through the link identity', () => {
    const fixture = buildFixture();
    const { marker, tempDir } = createFixtureOverlay(fixture);
    library.writeFileAtomic(overlays.overlayPolicyPath(tempDir), MANAGED_TEXT);
    // Replace the source file with a new inode of the same bytes.
    const original = statSync(path.join(fixture.buildDir, 'xul.dll'));
    rmSync(path.join(fixture.buildDir, 'xul.dll'));
    writeFileSync(path.join(fixture.buildDir, 'xul.dll'), 'fake-xul-bytes');
    utimesSync(path.join(fixture.buildDir, 'xul.dll'), original.atime, original.mtime);
    const inspection = overlays.inspectOverlay({
      target: tempDir,
      marker,
      sourceDir: fixture.buildDir,
      sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
      managedPolicyHash: library.sha256(MANAGED_TEXT),
      probePolicyHash: library.sha256(PROBE_TEXT),
    });
    expect(inspection.ok).toBe(false);
    expect(inspection.reason).toContain('no longer shares');
  });

  it('recognises only its own marker and never follows a link root', () => {
    const root = tempRoot('overlay-marker-');
    expect(overlays.readOverlayMarker(path.join(root, 'absent')).state).toBe('missing');
    mkdirSync(path.join(root, 'empty'));
    expect(overlays.readOverlayMarker(path.join(root, 'empty'))).toMatchObject({ state: 'foreign' });
    const otherEngine = path.join(root, 'other');
    mkdirSync(otherEngine);
    writeFileSync(
      path.join(otherEngine, overlays.OVERLAY_MARKER_FILENAME),
      JSON.stringify({ version: 1, engine: 'cloak', pluginOverlayFormat: 1 }),
    );
    expect(overlays.readOverlayMarker(otherEngine).state).toBe('foreign');
    const noVersion = path.join(root, 'noversion');
    mkdirSync(noVersion);
    writeFileSync(
      path.join(noVersion, overlays.OVERLAY_MARKER_FILENAME),
      JSON.stringify({ engine: 'camoufox', pluginOverlayFormat: 1 }),
    );
    expect(overlays.readOverlayMarker(noVersion).state).toBe('foreign');
    const linkRoot = path.join(root, 'linkroot');
    mkdirSync(path.join(root, 'target'));
    symlinkDirectory(path.join(root, 'target'), linkRoot);
    expect(overlays.readOverlayMarker(linkRoot)).toMatchObject({ state: 'foreign' });
    const fileRoot = path.join(root, 'file');
    writeFileSync(fileRoot, 'x');
    expect(overlays.readOverlayMarker(fileRoot)).toMatchObject({ state: 'foreign' });
  });

  it('removes only trees inside the overlay root with its own marker', () => {
    const fixture = buildFixture();
    const { tempDir } = createFixtureOverlay(fixture);
    renameSync(tempDir, `${fixture.target}.old-1`);
    renameSync(`${fixture.target}.old-1`, fixture.target);
    // Ours: removed, and the junction targets survive.
    const result = overlays.removeOverlay({ target: fixture.target, pluginDataDir: fixture.pluginData });
    expect(result.removed).toBe(true);
    expect(existsSync(fixture.target)).toBe(false);
    expect(existsSync(path.join(fixture.buildDir, 'browser', 'contents.txt'))).toBe(true);
    // Missing target counts as removed (nothing to do).
    expect(
      overlays.removeOverlay({ target: fixture.target, pluginDataDir: fixture.pluginData }).removed,
    ).toBe(true);
    // Outside the root: refused and untouched.
    const outside = path.join(fixture.root, 'outside');
    mkdirSync(outside);
    expect(overlays.removeOverlay({ target: outside, pluginDataDir: fixture.pluginData })).toMatchObject({
      removed: false,
    });
    expect(existsSync(outside)).toBe(true);
    // The overlay root itself: refused.
    expect(
      overlays.removeOverlay({
        target: overlays.overlayRoot(fixture.pluginData),
        pluginDataDir: fixture.pluginData,
      }).removed,
    ).toBe(false);
    // A foreign tree: refused and untouched.
    mkdirSync(fixture.target, { recursive: true });
    writeFileSync(path.join(fixture.target, 'keep.txt'), 'keep');
    expect(
      overlays.removeOverlay({ target: fixture.target, pluginDataDir: fixture.pluginData }).removed,
    ).toBe(false);
    expect(readFileSync(path.join(fixture.target, 'keep.txt'), 'utf8')).toBe('keep');
    // An in-use tree: reported, not forced.
    const inUseFixture = buildFixture();
    const inUse = createFixtureOverlay(inUseFixture);
    renameSync(inUse.tempDir, inUseFixture.target);
    const failed = overlays.removeOverlay({
      target: inUseFixture.target,
      pluginDataDir: inUseFixture.pluginData,
      rm: () => {
        const error = new Error('resource busy') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      },
    });
    expect(failed.removed).toBe(false);
    expect(failed.reason).toContain('EBUSY');
    expect(existsSync(inUseFixture.target)).toBe(true);
  });

  it('swaps atomically and reports a tree it cannot move aside', () => {
    const fixture = buildFixture();
    const first = createFixtureOverlay(fixture);
    renameSync(first.tempDir, fixture.target);
    const second = createFixtureOverlay(fixture, { tempName: 'build.tmp-2-fedcba' });
    const swap = overlays.swapOverlay({ tempDir: second.tempDir, target: fixture.target });
    expect(swap.reused).toBe(false);
    expect(overlays.readOverlayMarker(fixture.target).state).toBe('ours');
    expect(readdirSync(path.dirname(fixture.target)).filter((name) => name.includes('.old-'))).toEqual([]);
    // A tree that cannot be moved aside (reported as present, but missing) is an error.
    const third = createFixtureOverlay(fixture, { tempName: 'build.tmp-3-abcdef' });
    const ghost = path.join(fixture.pluginData, overlays.OVERLAY_ROOT_NAME, 'ghost');
    expect(() =>
      overlays.swapOverlay({
        tempDir: third.tempDir,
        target: ghost,
        readMarker: () => ({ state: 'ours', marker: null, reason: null }),
      }),
    ).toThrow(/in use/);
  });

  it('prunes older overlays only when their marker is ours and keeps one previous', () => {
    const fixture = buildFixture();
    const root = overlays.overlayRoot(fixture.pluginData);
    mkdirSync(root, { recursive: true });
    const names = ['current', 'previous', 'older'];
    for (const [index, name] of names.entries()) {
      const dir = path.join(root, name);
      mkdirSync(dir);
      writeFileSync(
        path.join(dir, overlays.OVERLAY_MARKER_FILENAME),
        JSON.stringify({
          version: 1,
          engine: 'camoufox',
          pluginOverlayFormat: 1,
          createdAt: `2026-10-2${names.length - index}T00:00:00Z`,
        }),
      );
    }
    mkdirSync(path.join(root, 'foreign'));
    writeFileSync(path.join(root, 'foreign', 'keep.txt'), 'keep');
    mkdirSync(path.join(root, 'stale.tmp-1-abcdef'));
    const result = overlays.pruneOverlays({ pluginDataDir: fixture.pluginData, currentName: 'current' });
    expect(result.kept).toEqual(['previous']);
    expect(result.removed).toEqual(['older']);
    expect(existsSync(path.join(root, 'current'))).toBe(true);
    expect(existsSync(path.join(root, 'previous'))).toBe(true);
    expect(existsSync(path.join(root, 'older'))).toBe(false);
    expect(readFileSync(path.join(root, 'foreign', 'keep.txt'), 'utf8')).toBe('keep');
    expect(existsSync(path.join(root, 'stale.tmp-1-abcdef'))).toBe(true);
    // An in-use older tree is reported and left.
    mkdirSync(path.join(root, 'older2'));
    writeFileSync(
      path.join(root, 'older2', overlays.OVERLAY_MARKER_FILENAME),
      JSON.stringify({
        version: 1,
        engine: 'camoufox',
        pluginOverlayFormat: 1,
        createdAt: '2026-10-20T00:00:00Z',
      }),
    );
    const failed = overlays.pruneOverlays({
      pluginDataDir: fixture.pluginData,
      currentName: 'current',
      rm: () => {
        const error = new Error('resource busy') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      },
    });
    expect(failed.removed).toEqual([]);
    expect(failed.failed.map((entry) => entry.name).sort()).toEqual(['older2']);
    expect(existsSync(path.join(root, 'older2'))).toBe(true);
  });

  it('cleans only its own stale temp trees', () => {
    const fixture = buildFixture();
    const root = overlays.overlayRoot(fixture.pluginData);
    mkdirSync(root, { recursive: true });
    const stale = path.join(root, 'build.tmp-1-abcdef');
    const fresh = path.join(root, 'build.tmp-2-abcdef');
    mkdirSync(stale);
    mkdirSync(fresh);
    writeFileSync(
      path.join(stale, 'overlay.json'),
      JSON.stringify({ version: 1, engine: 'camoufox', pluginOverlayFormat: 1 }),
    );
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(stale, old, old);
    const result = overlays.cleanStaleTemps({ pluginDataDir: fixture.pluginData });
    expect(result.removed).toEqual(['build.tmp-1-abcdef']);
    expect(existsSync(fresh)).toBe(true);
    mkdirSync(path.join(root, 'not-a-temp'));
    expect(overlays.cleanStaleTemps({ pluginDataDir: fixture.pluginData }).removed).not.toContain(
      'not-a-temp',
    );
  });
});

// --- the overlay session leases --------------------------------------------
// A pid no supported platform can hand out: Linux caps pids at 4194304 by
// default, macOS at ~99999, and Windows rejects 2^31-1 with ESRCH.
const DEAD_PID = 2_147_483_647;

function leaseTarget(): string {
  const target = path.join(tempRoot('camoufox-leases-'), 'overlay');
  mkdirSync(target, { recursive: true });
  return target;
}

function writeLease(target: string, name: string, content: unknown): string {
  const file = path.join(target, name);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

describe('the overlay session leases', () => {
  it('prunes dead, corrupt, foreign, invalid-pid and recycled leases, keeping live launchers, unknown and own', () => {
    const target = leaseTarget();
    const own = `.session-${process.pid}.json`;
    const leases: Record<string, unknown> = {
      '.session-424242.json': { engine: 'camoufox', pid: 424242 }, // dead pid
      '.session-1001.json': 'not json', // corrupt
      '.session-1002.json': { engine: 'cloak', pid: 2000 }, // foreign engine
      '.session-1003.json': { engine: 'camoufox', pid: 0 }, // invalid pid
      '.session-1004.json': { engine: 'camoufox', pid: 1.5 }, // invalid pid
      '.session-1005.json': { engine: 'camoufox' }, // missing pid
      '.session-2001.json': { engine: 'camoufox', pid: 2001 }, // pid recycled by another program
      '.session-2002.json': { engine: 'camoufox', pid: 2002 }, // live launcher
      '.session-2003.json': { engine: 'camoufox', pid: 2003 }, // kind unknown -> keep
      '.session-2004.json': { engine: 'camoufox', pid: 2004 }, // probe throws -> unknown -> keep
      [own]: { engine: 'camoufox', pid: process.pid }, // this process
    };
    for (const [name, content] of Object.entries(leases)) writeLease(target, name, content);
    writeFileSync(path.join(target, 'overlay.json'), '{"version":1}');
    writeFileSync(path.join(target, 'README.txt'), 'keep');
    const probed: number[] = [];
    const kinds: Record<number, string> = { 2001: 'other', 2002: 'launcher' };
    const result = overlays.pruneStaleLeases(
      target,
      (pid) => pid !== 424242,
      (pid) => {
        probed.push(pid);
        if (pid === 2004) throw new Error('process probe unavailable');
        return kinds[pid] ?? null;
      },
    );
    expect(result.removed.sort()).toEqual(
      [
        '.session-424242.json',
        '.session-1001.json',
        '.session-1002.json',
        '.session-1003.json',
        '.session-1004.json',
        '.session-1005.json',
        '.session-2001.json',
      ].sort(),
    );
    expect(result.kept.sort()).toEqual(
      ['.session-2002.json', '.session-2003.json', '.session-2004.json', own].sort(),
    );
    for (const name of result.removed) {
      expect(existsSync(path.join(target, name))).toBe(false);
    }
    for (const name of result.kept) {
      expect(existsSync(path.join(target, name))).toBe(true);
    }
    expect(existsSync(path.join(target, 'overlay.json'))).toBe(true);
    expect(existsSync(path.join(target, 'README.txt'))).toBe(true);
    // Live pids other than our own are identified; dead, corrupt, foreign,
    // invalid and our own leases never reach the process probe.
    expect(probed.sort()).toEqual([2001, 2002, 2003, 2004].sort());
    expect(probed).not.toContain(process.pid);
  });

  it('keeps an unremovable lease and still fails closed', () => {
    const target = leaseTarget();
    // A directory where a lease file belongs cannot be removed by rmSync(force)
    // without recursion: the prune keeps it and overlayInUse still refuses.
    const blocked = path.join(target, '.session-3001.json');
    mkdirSync(blocked);
    writeLease(target, '.session-424242.json', { engine: 'camoufox', pid: DEAD_PID });
    const result = overlays.pruneStaleLeases(
      target,
      () => false,
      () => 'other',
    );
    expect(result.removed).toEqual(['.session-424242.json']);
    expect(result.kept).toEqual(['.session-3001.json']);
    expect(existsSync(blocked)).toBe(true);
    expect(
      overlays.overlayInUse(
        target,
        () => false,
        () => 'other',
      ),
    ).toBe(true);
  });

  it('overlayInUse is false once every lease is dead, corrupt or recycled', () => {
    const target = leaseTarget();
    writeLease(target, '.session-424242.json', { engine: 'camoufox', pid: 424242 });
    writeLease(target, '.session-2001.json', { engine: 'camoufox', pid: 2001 });
    writeLease(target, '.session-1001.json', 'not json');
    writeLease(target, '.session-1002.json', { engine: 'cloak', pid: 2000 });
    expect(
      overlays.overlayInUse(
        target,
        (pid) => pid !== 424242,
        () => 'other',
      ),
    ).toBe(false);
    expect(readdirSync(target)).toEqual([]);
  });

  it('overlayInUse stays true for a live launcher, an unknown pid and our own lease', () => {
    const target = leaseTarget();
    // Live launcher: the overlay is genuinely in use and its lease stays.
    const launcher = writeLease(target, '.session-2002.json', { engine: 'camoufox', pid: 2002 });
    expect(
      overlays.overlayInUse(
        target,
        () => true,
        () => 'launcher',
      ),
    ).toBe(true);
    expect(existsSync(launcher)).toBe(true);
    // Unknown kind, and a probe that throws, fail closed and keep the lease.
    const unknown = writeLease(target, '.session-2003.json', { engine: 'camoufox', pid: 2003 });
    expect(
      overlays.overlayInUse(
        target,
        () => true,
        () => null,
      ),
    ).toBe(true);
    expect(
      overlays.overlayInUse(
        target,
        () => true,
        () => {
          throw new Error('process probe unavailable');
        },
      ),
    ).toBe(true);
    expect(existsSync(unknown)).toBe(true);
    // This process's own lease is never probed or pruned.
    const own = writeLease(target, `.session-${process.pid}.json`, {
      engine: 'camoufox',
      pid: process.pid,
    });
    let askedOwn = false;
    expect(
      overlays.overlayInUse(
        target,
        () => true,
        (pid) => {
          if (pid === process.pid) askedOwn = true;
          return 'other';
        },
      ),
    ).toBe(true);
    expect(askedOwn).toBe(false);
    expect(existsSync(own)).toBe(true);
  });

  it('fails closed when the overlay directory cannot be read', () => {
    const root = tempRoot('camoufox-leases-unreadable-');
    expect(overlays.overlayInUse(path.join(root, 'missing'))).toBe(true);
    const file = path.join(root, 'not-a-directory');
    writeFileSync(file, 'x');
    expect(overlays.overlayInUse(file)).toBe(true);
    expect(overlays.pruneStaleLeases(path.join(root, 'missing'))).toEqual({ removed: [], kept: [] });
  });

  it('releaseOverlay removes exactly its own lease file and is idempotent', () => {
    const target = leaseTarget();
    const own = writeLease(target, '.session-5555.json', { engine: 'camoufox', pid: 5555 });
    const other = writeLease(target, '.session-5556.json', { engine: 'camoufox', pid: 5556 });
    const marker = path.join(target, 'overlay.json');
    writeFileSync(marker, '{"version":1}');
    overlays.releaseOverlay(target, 5555);
    expect(existsSync(own)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(marker)).toBe(true);
    overlays.releaseOverlay(target, 5555);
    expect(existsSync(other)).toBe(true);
    overlays.releaseOverlay(target, 9999);
    overlays.releaseOverlay(path.join(target, 'missing'), 5555);
    // leaseOverlay writes this process's own lease; releaseOverlay defaults to it.
    overlays.leaseOverlay(target);
    const leaseFile = path.join(target, `.session-${process.pid}.json`);
    expect(JSON.parse(readFileSync(leaseFile, 'utf8'))).toEqual({
      engine: 'camoufox',
      pid: process.pid,
    });
    overlays.releaseOverlay(target);
    expect(existsSync(leaseFile)).toBe(false);
    expect(existsSync(other)).toBe(true);
    overlays.releaseOverlay(target);
    expect(existsSync(other)).toBe(true);
  });

  it('registers one exit hook per target as hygiene', () => {
    const before = process.listenerCount('exit');
    const first = leaseTarget();
    overlays.leaseOverlay(first);
    overlays.leaseOverlay(first);
    expect(process.listenerCount('exit')).toBe(before + 1);
    const second = leaseTarget();
    overlays.leaseOverlay(second);
    expect(process.listenerCount('exit')).toBe(before + 2);
    const leaseFile = `.session-${process.pid}.json`;
    expect(existsSync(path.join(first, leaseFile))).toBe(true);
    expect(existsSync(path.join(second, leaseFile))).toBe(true);
  });

  it('recovers an unverified overlay after a dead launcher lease is pruned', async () => {
    const fixture = buildFixture();
    expect((await runApply(fixture)).result.status).toBe('applied');
    // Invalidate both proofs so the next start must consult overlayInUse.
    rmSync(path.join(fixture.pluginData, 'config', 'camoufox', 'password-manager.json'), {
      force: true,
    });
    const markerPath = path.join(fixture.target, overlays.OVERLAY_MARKER_FILENAME);
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as OverlayMarker;
    writeFileSync(markerPath, JSON.stringify({ ...marker, verifiedAt: null }));
    const deadLease = `.session-${DEAD_PID}.json`;
    writeLease(fixture.target, deadLease, { engine: 'camoufox', pid: DEAD_PID });
    const second = await runApply(fixture);
    expect(second.result.status).toBe('applied');
    expect(second.probeCalls).toBe(1);
    expect(existsSync(path.join(fixture.target, deadLease))).toBe(false);
    expect(record(fixture)).toMatchObject({ status: 'applied', verified: true });
  });

  it('prunes a dead launcher lease so a rebuild and re-verification can proceed', async () => {
    const fixture = buildFixture();
    expect((await runApply(fixture)).result.status).toBe('applied');
    writeLease(fixture.target, `.session-${DEAD_PID}.json`, { engine: 'camoufox', pid: DEAD_PID });
    const changed = {
      ...BUILD_POLICY,
      policies: { ...BUILD_POLICY.policies, DisablePocket: true },
    };
    writeFileSync(
      path.join(fixture.buildDir, 'distribution', 'policies.json'),
      `${JSON.stringify(changed, null, 2)}\n`,
    );
    const second = await runApply(fixture);
    expect(second.result.status).toBe('applied');
    expect(second.probeCalls).toBe(1);
    expect(existsSync(path.join(fixture.target, `.session-${DEAD_PID}.json`))).toBe(false);
  });

  it('keeps the probe blocked while a live lease holds the overlay, then applies once released', async () => {
    const fixture = buildFixture();
    await runApply(fixture);
    // Invalidate both proofs so the next start must consult overlayInUse.
    rmSync(path.join(fixture.pluginData, 'config', 'camoufox', 'password-manager.json'), {
      force: true,
    });
    const markerPath = path.join(fixture.target, overlays.OVERLAY_MARKER_FILENAME);
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as OverlayMarker;
    writeFileSync(markerPath, JSON.stringify({ ...marker, verifiedAt: null }));
    const ownLease = `.session-${process.pid}.json`;
    writeLease(fixture.target, ownLease, { engine: 'camoufox', pid: process.pid });
    const blocked = await runApply(fixture);
    expect(blocked.result.status).toBe('blocked-by-overlay');
    expect(blocked.result.executable).toBe(fixture.binary);
    expect(blocked.probeCalls).toBe(0);
    expect(blocked.logs.join('\n')).toContain('in use');
    expect(existsSync(path.join(fixture.target, ownLease))).toBe(true);
    overlays.releaseOverlay(fixture.target);
    const recovered = await runApply(fixture);
    expect(recovered.result.status).toBe('applied');
    expect(recovered.probeCalls).toBe(1);
  });

  it('reuses a matching verified overlay under a live lease after busy, transient, or missing status without writing the policy', async () => {
    const fixture = buildFixture();
    const first = await runApply(fixture);
    expect(first.result.status).toBe('applied');
    expect(first.probeCalls).toBe(1);
    const ownLease = `.session-${process.pid}.json`;
    writeLease(fixture.target, ownLease, { engine: 'camoufox', pid: process.pid });

    const policyPath = overlays.overlayPolicyPath(fixture.target);
    const sentinel = path.join(fixture.root, `policy-sentinel-${process.pid}`);
    linkSync(policyPath, sentinel);
    const initialIno = statSync(sentinel, { bigint: true }).ino;
    const initialBytes = readFileSync(sentinel);

    // 1. A competing start hits the operation lock and overwrites the shared record with `busy`.
    const lockFile = path.join(fixture.pluginData, 'config', 'camoufox', '.overlay-operation.json');
    mkdirSync(path.dirname(lockFile), { recursive: true });
    writeFileSync(lockFile, JSON.stringify({ engine: 'camoufox', pid: process.pid }));
    const busy = await runApply(fixture, {
      step: (options) => library.applyCamoufoxOverlay({ ...options, lockTimeoutMs: 60 }),
    });
    expect(busy.result.status).toBe('blocked-by-overlay');
    expect(record(fixture)).toMatchObject({ status: 'blocked-by-overlay', failure: 'busy' });
    rmSync(lockFile, { force: true });

    const afterBusy = await runApply(fixture);
    expect(afterBusy.result.status).toBe('applied');
    expect(afterBusy.result.executable).toBe(overlays.overlayExecutablePath(fixture.target));
    expect(afterBusy.probeCalls).toBe(0);
    expect(afterBusy.env.STEALTH_PASSWORD_MANAGER_STATE).toBe('overlay');
    expect(afterBusy.env.STEALTH_CAMOUFOX_OVERLAY_STATE).toBe('applied');
    expect(record(fixture)).toMatchObject({ status: 'applied', verified: true });
    expect(statSync(policyPath, { bigint: true }).ino).toBe(initialIno);
    expect(readFileSync(policyPath)).toEqual(initialBytes);
    expect(existsSync(path.join(fixture.target, ownLease))).toBe(true);

    // 2. A transient blocked record from another start does not prevent reuse.
    const recordPath = path.join(fixture.pluginData, 'config', 'camoufox', 'password-manager.json');
    const prev = record(fixture) ?? {};
    writeFileSync(
      recordPath,
      `${JSON.stringify(
        {
          ...prev,
          status: 'blocked-by-overlay',
          failure: 'transient',
          verified: false,
          note: 'Camoufox overlay: the verification or record could not be completed (the overlay is in use and cannot be probed)',
        },
        null,
        2,
      )}\n`,
    );
    const afterTransient = await runApply(fixture);
    expect(afterTransient.result.status).toBe('applied');
    expect(afterTransient.result.executable).toBe(overlays.overlayExecutablePath(fixture.target));
    expect(afterTransient.probeCalls).toBe(0);
    expect(afterTransient.env.STEALTH_PASSWORD_MANAGER_STATE).toBe('overlay');
    expect(statSync(policyPath, { bigint: true }).ino).toBe(initialIno);

    // 3. A missing status record still reuses the marker-verified final overlay.
    rmSync(recordPath, { force: true });
    const afterMissing = await runApply(fixture);
    expect(afterMissing.result.status).toBe('applied');
    expect(afterMissing.result.executable).toBe(overlays.overlayExecutablePath(fixture.target));
    expect(afterMissing.probeCalls).toBe(0);
    expect(afterMissing.env.STEALTH_PASSWORD_MANAGER_STATE).toBe('overlay');
    expect(statSync(policyPath, { bigint: true }).ino).toBe(initialIno);
    expect(existsSync(path.join(fixture.target, ownLease))).toBe(true);

    rmSync(sentinel, { force: true });
    overlays.releaseOverlay(fixture.target);
  });

  it('does not reuse an unverified or invalid-timestamp marker under a live lease and does not write its policy', async () => {
    for (const badVerifiedAt of [null, 'not-a-date']) {
      const fixture = buildFixture();
      await runApply(fixture);
      const recordPath = path.join(fixture.pluginData, 'config', 'camoufox', 'password-manager.json');
      rmSync(recordPath, { force: true });
      const markerPath = path.join(fixture.target, overlays.OVERLAY_MARKER_FILENAME);
      const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as OverlayMarker;
      writeFileSync(markerPath, JSON.stringify({ ...marker, verifiedAt: badVerifiedAt }));

      const policyPath = overlays.overlayPolicyPath(fixture.target);
      const sentinel = path.join(fixture.root, `policy-unverified-${process.pid}`);
      linkSync(policyPath, sentinel);
      const initialIno = statSync(sentinel, { bigint: true }).ino;
      const ownLease = `.session-${process.pid}.json`;
      writeLease(fixture.target, ownLease, { engine: 'camoufox', pid: process.pid });

      const blocked = await runApply(fixture);
      expect(blocked.result.status).toBe('blocked-by-overlay');
      expect(blocked.result.executable).toBe(fixture.binary);
      expect(blocked.probeCalls).toBe(0);
      expect(blocked.logs.join('\n')).toContain('in use');
      expect(statSync(policyPath, { bigint: true }).ino).toBe(initialIno);
      expect(existsSync(path.join(fixture.target, ownLease))).toBe(true);

      rmSync(sentinel, { force: true });
      overlays.releaseOverlay(fixture.target);
    }
  });

  it('still honours a definitive same-key probe failure even when a verified marker exists', async () => {
    const fixture = buildFixture();
    expect((await runApply(fixture)).result.status).toBe('applied');
    const prev = record(fixture) ?? {};
    const recordPath = path.join(fixture.pluginData, 'config', 'camoufox', 'password-manager.json');
    writeFileSync(
      recordPath,
      `${JSON.stringify(
        {
          ...prev,
          status: 'blocked-by-overlay',
          failure: 'probe',
          verified: false,
          note: 'Camoufox overlay: the overlay build was created but Firefox did not read its policy',
        },
        null,
        2,
      )}\n`,
    );
    const ownLease = `.session-${process.pid}.json`;
    writeLease(fixture.target, ownLease, { engine: 'camoufox', pid: process.pid });

    const blocked = await runApply(fixture);
    expect(blocked.result.status).toBe('blocked-by-overlay');
    expect(blocked.result.executable).toBe(fixture.binary);
    expect(blocked.probeCalls).toBe(0);
    expect(record(fixture)).toMatchObject({ status: 'blocked-by-overlay', failure: 'probe' });
    overlays.releaseOverlay(fixture.target);
  });

  it('does not overwrite a held overlay policy when only the probe policy is on disk', async () => {
    const fixture = buildFixture();
    expect((await runApply(fixture)).result.status).toBe('applied');
    const policyPath = overlays.overlayPolicyPath(fixture.target);
    writeFileSync(policyPath, PROBE_TEXT);
    const sentinel = path.join(fixture.root, `policy-probe-${process.pid}`);
    linkSync(policyPath, sentinel);
    const initialIno = statSync(sentinel, { bigint: true }).ino;
    const ownLease = `.session-${process.pid}.json`;
    writeLease(fixture.target, ownLease, { engine: 'camoufox', pid: process.pid });

    const blocked = await runApply(fixture);
    expect(blocked.result.status).toBe('blocked-by-overlay');
    expect(blocked.result.executable).toBe(fixture.binary);
    expect(blocked.probeCalls).toBe(0);
    expect(blocked.logs.join('\n')).toContain('in use');
    expect(statSync(policyPath, { bigint: true }).ino).toBe(initialIno);
    expect(readFileSync(policyPath, 'utf8')).toBe(PROBE_TEXT);

    rmSync(sentinel, { force: true });
    overlays.releaseOverlay(fixture.target);
  });
});

function planNames(_fixture: Fixture): string[] {
  return ['application.ini', 'camoufox.exe', 'version.json', 'xul.dll'];
}

function symlinkDirectory(target: string, link: string): void {
  // A Windows junction needs no privilege; POSIX treats the type as a directory link.
  symlinkSync(target, link, 'junction');
}

// --- the apply flow --------------------------------------------------------
describe('applyPasswordManager', () => {
  it('is always on for camoufox: password off still builds the search overlay, with no password key', async () => {
    for (const value of [undefined, '', 'false', '0', 'no', 'off']) {
      const fixture = buildFixture();
      const run = await runApply(fixture, { env: { STEALTH_PASSWORD_MANAGER: value } });
      expect(run.result.status, `${String(value)}`).toBe('applied');
      expect(run.probeCalls, `${String(value)}`).toBe(1);
      // The overlay is in use for the search transform; the password state
      // variable (which makes the entry merge signon prefs) is never set.
      expect(run.env.STEALTH_PASSWORD_MANAGER_STATE).toBeUndefined();
      expect(run.env.STEALTH_CAMOUFOX_OVERLAY_STATE).toBe('applied');
      expect(run.result.executable).toBe(overlays.overlayExecutablePath(fixture.target));
      expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toBe(SEARCH_MANAGED_TEXT);
      const stored = record(fixture)!;
      expect(stored).toMatchObject({
        status: 'applied',
        passwordOn: false,
        searchSource: 'overlay',
        searchDefault: 'Google',
        searchMigration: 'no-profile',
      });
      expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toContain(
        '"Default": "Google"',
      );
      for (const name of [
        'Google',
        'DuckDuckGo',
        'Bing',
        'Wikipedia (en)',
        'Perplexity',
        'Yahoo! JAPAN',
        'Ecosia',
        'Qwant',
        'Startpage',
        '百度',
        'Yahoo',
        'Brave',
      ]) {
        expect(
          readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8'),
          `policy names ${name}`,
        ).toContain(`"Name": "${name}"`);
      }
      expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toContain(
        '"PreventInstalls": false',
      );
      expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toContain(
        '"PasswordManagerEnabled": false',
      );
    }
  });

  it('builds the search overlay even when the user config cannot carry the signon prefs', async () => {
    // password_manager off: the INI config never blocks the search restore.
    const fixture = buildFixture();
    const ini = path.join(fixture.root, 'user.ini');
    writeFileSync(ini, 'browser = camoufox\n');
    const off = await runApply(fixture, {
      env: { STEALTH_PASSWORD_MANAGER: 'false', CAMOUFOX_MCP_CONFIG: ini },
    });
    expect(off.result.status).toBe('applied');
    expect(readFileSync(ini, 'utf8')).toBe('browser = camoufox\n');
    // password_manager on: the setting is all-or-nothing, so the prefs path
    // blocks before anything is created (unchanged 2.16 behaviour).
    const second = buildFixture();
    const ini2 = path.join(second.root, 'user.ini');
    writeFileSync(ini2, 'browser = camoufox\n');
    const on = await runApply(second, { env: { CAMOUFOX_MCP_CONFIG: ini2 } });
    expect(on.result.status).toBe('blocked-config');
    expect(existsSync(overlays.overlayRoot(second.pluginData))).toBe(false);
  });

  it('creates the overlay, proves it with one probe and records ownership', async () => {
    const fixture = buildFixture();
    const run = await runApply(fixture);
    expect(run.result.status).toBe('applied');
    expect(run.result.executable).toBe(overlays.overlayExecutablePath(fixture.target));
    expect(run.result.overlay).toBe(fixture.target);
    expect(run.result.overlayMode).toBe('hardlink');
    expect(run.result.policyFile).toBe(overlays.overlayPolicyPath(fixture.target));
    expect(run.env.STEALTH_PASSWORD_MANAGER_STATE).toBe('overlay');
    expect(run.probeCalls).toBe(1);
    expect(run.probeBinaries).toEqual([overlays.overlayExecutablePath(fixture.target)]);
    // The final policy, never the temporary verification document.
    expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toBe(MANAGED_TEXT);
    expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).not.toContain('Permissions');
    const stored = record(fixture)!;
    expect(stored).toMatchObject({
      version: 1,
      engine: 'camoufox',
      status: 'applied',
      build: fixture.build,
      overlay: fixture.target,
      policyFile: overlays.overlayPolicyPath(fixture.target),
      sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
      managedPolicyHash: library.sha256(MANAGED_TEXT),
      probePolicyHash: library.sha256(PROBE_TEXT),
      overlayFormat: overlays.OVERLAY_FORMAT,
      mode: 'hardlink',
      verified: true,
    });
    expect(typeof stored.verifiedAt).toBe('string');
    expect(stored).toMatchObject({
      passwordOn: true,
      searchSource: 'overlay',
      searchDefault: 'Google',
      searchMigration: 'no-profile',
    });
    const marker = JSON.parse(
      readFileSync(path.join(fixture.target, overlays.OVERLAY_MARKER_FILENAME), 'utf8'),
    ) as OverlayMarker;
    expect(marker.verifiedAt).toBe(stored.verifiedAt);
    expect(run.logs.join('\n')).toContain('camoufox overlay enabled');
    expect(run.logs.join('\n')).toContain('search block replaced');
    // The source build is untouched.
    expect(readFileSync(path.join(fixture.buildDir, 'distribution', 'policies.json'), 'utf8')).toBe(
      BUILD_POLICY_TEXT,
    );
  });

  it('reuses a verified overlay on the next start without another probe', async () => {
    const fixture = buildFixture();
    expect((await runApply(fixture)).probeCalls).toBe(1);
    const before = readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8');
    const second = await runApply(fixture);
    expect(second.result.status).toBe('applied');
    expect(second.probeCalls).toBe(0);
    expect(second.result.executable).toBe(overlays.overlayExecutablePath(fixture.target));
    expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toBe(before);
  });

  it('rebuilds when the build policy changes and verifies the new document', async () => {
    const fixture = buildFixture();
    await runApply(fixture);
    const changed = {
      ...BUILD_POLICY,
      policies: { ...BUILD_POLICY.policies, DisablePocket: true },
    };
    const changedText = `${JSON.stringify(changed, null, 2)}\n`;
    writeFileSync(path.join(fixture.buildDir, 'distribution', 'policies.json'), changedText);
    const second = await runApply(fixture);
    expect(second.result.status).toBe('applied');
    expect(second.probeCalls).toBe(1);
    expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toBe(
      library.policyBytes(library.managedPolicy(changed, { passwordOn: true })),
    );
    expect(record(fixture)).toMatchObject({ sourcePolicyHash: library.sha256(changedText) });
  });

  it('rebuilds a tampered overlay from the same build without a second probe', async () => {
    const fixture = buildFixture();
    await runApply(fixture);
    // Break the hardlink, so the overlay entry is a different file from the build's.
    rmSync(path.join(fixture.target, 'xul.dll'));
    writeFileSync(path.join(fixture.target, 'xul.dll'), 'tampered-bytes');
    const second = await runApply(fixture);
    expect(second.result.status).toBe('applied');
    expect(second.probeCalls).toBe(0);
    expect(readFileSync(path.join(fixture.target, 'xul.dll'), 'utf8')).toBe('fake-xul-bytes');
  });

  it('repairs a probe document left by an interrupted start without a probe', async () => {
    const fixture = buildFixture();
    await runApply(fixture);
    writeFileSync(overlays.overlayPolicyPath(fixture.target), PROBE_TEXT);
    const second = await runApply(fixture);
    expect(second.result.status).toBe('applied');
    expect(second.probeCalls).toBe(0);
    expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toBe(MANAGED_TEXT);
  });

  it('removes the overlay and caches a definitive prompt failure', async () => {
    const fixture = buildFixture();
    const first = await runApply(fixture, { probe: async () => ({ state: 'prompt' }) });
    expect(first.result.status).toBe('blocked-by-overlay');
    expect(first.result.executable).toBe(fixture.binary);
    expect(existsSync(fixture.target)).toBe(false);
    expect(first.env.STEALTH_PASSWORD_MANAGER_STATE).toBeUndefined();
    expect(record(fixture)).toMatchObject({
      status: 'blocked-by-overlay',
      failure: 'probe',
      overlay: null,
      verified: false,
    });
    expect(first.logs.join('\n')).toContain('did not read its policy');
    const second = await runApply(fixture);
    expect(second.result.status).toBe('blocked-by-overlay');
    expect(second.probeCalls).toBe(0);
    expect(existsSync(fixture.target)).toBe(false);
    // 2.17.0: turning password_manager off produces a different managed document
    // (no password keys), so it is a new policy and is verified fresh - the
    // cached `prompt` belongs to the password-on document only.
    const off = await runApply(fixture, { env: { STEALTH_PASSWORD_MANAGER: 'false' } });
    expect(off.result.status).toBe('applied');
    expect(off.probeCalls).toBe(1);
    // A build-policy change is a new document and retries the probe too.
    const changed = {
      ...BUILD_POLICY,
      policies: { ...BUILD_POLICY.policies, DisablePocket: true },
    };
    writeFileSync(
      path.join(fixture.buildDir, 'distribution', 'policies.json'),
      `${JSON.stringify(changed, null, 2)}\n`,
    );
    expect((await runApply(fixture)).probeCalls).toBe(1);
  });

  it.each([
    ['granted', { state: 'granted' }],
    ['error', { state: 'error', detail: 'launch failed' }],
    ['timeout', { state: 'timeout', detail: 'no answer within 60 s' }],
  ])('keeps the overlay with the final policy when verification says %s', async (_name, probeResult) => {
    const fixture = buildFixture();
    const first = await runApply(fixture, { probe: async () => probeResult });
    expect(first.result.status).toBe('blocked-by-overlay');
    expect(first.result.executable).toBe(fixture.binary);
    expect(existsSync(fixture.target)).toBe(true);
    expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toBe(MANAGED_TEXT);
    expect(record(fixture)).toMatchObject({
      status: 'blocked-by-overlay',
      failure: 'transient',
      overlay: fixture.target,
      verified: false,
    });
    // Not cached: the next start probes again, and a success turns it on.
    const second = await runApply(fixture);
    expect(second.probeCalls).toBe(1);
    expect(second.result.status).toBe('applied');
  });

  it('reverts when the probe helper throws, and retries next start', async () => {
    const fixture = buildFixture();
    const run = await runApply(fixture, {
      probe: async () => {
        throw new Error('probe crashed');
      },
    });
    expect(run.result.status).toBe('blocked-by-overlay');
    expect(run.result.executable).toBe(fixture.binary);
    expect(existsSync(fixture.target)).toBe(true);
    expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toBe(MANAGED_TEXT);
    expect((await runApply(fixture)).result.status).toBe('applied');
  });

  it('never overwrites a foreign directory at the overlay path', async () => {
    const fixture = buildFixture();
    mkdirSync(fixture.target, { recursive: true });
    writeFileSync(path.join(fixture.target, 'keep.txt'), 'keep');
    const run = await runApply(fixture);
    expect(run.result.status).toBe('blocked-by-existing-overlay');
    expect(run.probeCalls).toBe(0);
    expect(readFileSync(path.join(fixture.target, 'keep.txt'), 'utf8')).toBe('keep');
    expect(record(fixture)).toMatchObject({ status: 'blocked-by-existing-overlay', overlay: fixture.target });
  });

  it('refuses a junction at the overlay path', async () => {
    const fixture = buildFixture();
    mkdirSync(overlays.overlayRoot(fixture.pluginData), { recursive: true });
    mkdirSync(path.join(fixture.root, 'elsewhere'));
    symlinkDirectory(path.join(fixture.root, 'elsewhere'), fixture.target);
    const run = await runApply(fixture);
    expect(run.result.status).toBe('blocked-by-existing-overlay');
    expect(existsSync(path.join(fixture.root, 'elsewhere'))).toBe(true);
  });

  it('reports a junction failure and leaves no target', async () => {
    const fixture = buildFixture();
    const run = await runApply(fixture, {
      overlayOps: {
        junction: () => {
          const error = new Error('operation not permitted') as NodeJS.ErrnoException;
          error.code = 'EPERM';
          throw error;
        },
      },
    });
    expect(run.result.status).toBe('blocked-by-overlay');
    expect(run.result.executable).toBe(fixture.binary);
    expect(overlays.readOverlayMarker(fixture.target).state).toBe('missing');
    expect(run.logs.join('\n')).toContain('junctions');
    expect(record(fixture)).toMatchObject({ status: 'blocked-by-overlay', failure: 'junction' });
  });

  it('reports a free-space failure for the copy fallback', async () => {
    const fixture = buildFixture();
    const run = await runApply(fixture, {
      overlayOps: {
        link: () => {
          const error = new Error('cross-device link not permitted') as NodeJS.ErrnoException;
          error.code = 'EXDEV';
          throw error;
        },
        freeBytes: () => 1024,
      },
    });
    expect(run.result.status).toBe('blocked-by-overlay');
    expect(overlays.readOverlayMarker(fixture.target).state).toBe('missing');
    expect(run.logs.join('\n')).toContain('free space');
    expect(record(fixture)).toMatchObject({ failure: 'space' });
  });

  it('records the setup failure kind when the overlay operation lock is held', async () => {
    const fixture = buildFixture();
    const lockFile = path.join(fixture.pluginData, 'config', 'camoufox', '.overlay-operation.json');
    mkdirSync(path.dirname(lockFile), { recursive: true });
    writeFileSync(lockFile, JSON.stringify({ engine: 'camoufox', pid: process.pid }));
    const run = await runApply(fixture, {
      step: (options) => library.applyCamoufoxOverlay({ ...options, lockTimeoutMs: 60 }),
    });
    expect(run.result.status).toBe('blocked-by-overlay');
    expect(run.result.executable).toBe(fixture.binary);
    expect(record(fixture)).toMatchObject({ status: 'blocked-by-overlay', failure: 'busy' });
    expect(run.logs.join('\n')).toContain('another start is preparing the overlay');
  });

  it('uses the stock build with the signon prefs when the build needs neither transform', async () => {
    const unlocked = {
      ...BUILD_POLICY,
      policies: {
        ...BUILD_POLICY.policies,
        PasswordManagerEnabled: true,
        OfferToSaveLogins: true,
        SearchEngines: undefined,
      },
    };
    delete (unlocked.policies as Record<string, unknown>).SearchEngines;
    const fixture = buildFixture({ policyText: `${JSON.stringify(unlocked, null, 2)}\n` });
    const run = await runApply(fixture);
    expect(run.result.status).toBe('prefs');
    expect(run.result.executable).toBe(fixture.binary);
    expect(run.result.overlay).toBeNull();
    expect(run.env.STEALTH_PASSWORD_MANAGER_STATE).toBe('prefs');
    expect(run.env.STEALTH_CAMOUFOX_OVERLAY_STATE).toBe('stock');
    expect(run.probeCalls).toBe(0);
    expect(existsSync(overlays.overlayRoot(fixture.pluginData))).toBe(false);
    expect(record(fixture)).toMatchObject({
      status: 'prefs',
      verified: true,
      searchSource: 'stock',
      overlay: null,
    });
    // With the setting off the same build reports `stock`: nothing to apply and
    // no state variable for the entry point.
    const off = await runApply(fixture, { env: { STEALTH_PASSWORD_MANAGER: 'false' } });
    expect(off.result.status).toBe('stock');
    expect(off.result.searchSource).toBe('stock');
    expect(off.env.STEALTH_PASSWORD_MANAGER_STATE).toBeUndefined();
    expect(off.env.STEALTH_CAMOUFOX_OVERLAY_STATE).toBe('stock');
    expect(off.probeCalls).toBe(0);
    expect(record(fixture)).toMatchObject({ status: 'stock', searchSource: 'stock' });
  });

  it('retires an overlay an older policy needed when the build no longer needs one', async () => {
    const fixture = buildFixture();
    expect((await runApply(fixture)).result.status).toBe('applied');
    expect(existsSync(fixture.target)).toBe(true);
    const permissive = {
      ...BUILD_POLICY,
      policies: { ...BUILD_POLICY.policies, SearchEngines: undefined },
    };
    delete (permissive.policies as Record<string, unknown>).SearchEngines;
    writeFileSync(
      path.join(fixture.buildDir, 'distribution', 'policies.json'),
      `${JSON.stringify(permissive, null, 2)}\n`,
    );
    const second = await runApply(fixture, { env: { STEALTH_PASSWORD_MANAGER: 'false' } });
    // The overlay is retired (marker + containment + no-follow) and the stock
    // build runs; nothing is left to apply.
    expect(second.result.status).toBe('stock');
    expect(existsSync(fixture.target)).toBe(false);
    expect(existsSync(path.join(fixture.buildDir, 'browser', 'contents.txt'))).toBe(true);
    expect(second.logs.join('\n')).toContain('needs none');
  });

  it('refuses a build without a readable policy document', async () => {
    const missing = buildFixture({ policyText: null });
    const missingRun = await runApply(missing);
    expect(missingRun.result.status).toBe('blocked-by-build-policy');
    expect(missingRun.result.executable).toBe(missing.binary);
    expect(existsSync(missing.target)).toBe(false);
    const invalid = buildFixture({ policyText: '{not json' });
    const invalidRun = await runApply(invalid);
    expect(invalidRun.result.status).toBe('blocked-by-build-policy');
    expect(existsSync(invalid.target)).toBe(false);
  });

  it('refuses an INI user config before creating anything', async () => {
    const fixture = buildFixture();
    const ini = path.join(fixture.root, 'user.ini');
    writeFileSync(ini, 'browser = camoufox\n');
    const run = await runApply(fixture, { env: { CAMOUFOX_MCP_CONFIG: ini } });
    expect(run.result.status).toBe('blocked-config');
    expect(run.probeCalls).toBe(0);
    expect(existsSync(overlays.overlayRoot(fixture.pluginData))).toBe(false);
    expect(run.env.STEALTH_PASSWORD_MANAGER_STATE).toBeUndefined();
    expect(record(fixture)).toMatchObject({ status: 'blocked-config' });
  });

  it('refuses the overlay on a platform without its link recipe', async () => {
    const fixture = buildFixture();
    const run = await runApply(fixture, { platform: 'linux' });
    expect(run.result.status).toBe('blocked-by-overlay');
    expect(run.result.executable).toBe(fixture.binary);
    expect(run.probeCalls).toBe(0);
    expect(existsSync(overlays.overlayRoot(fixture.pluginData))).toBe(false);
    expect(record(fixture)).toMatchObject({ failure: 'platform' });
  });

  it('keeps the overlay when the setting is turned off and rewrites the policy without the password keys', async () => {
    const fixture = buildFixture();
    expect((await runApply(fixture)).result.status).toBe('applied');
    expect(existsSync(fixture.target)).toBe(true);
    expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toBe(MANAGED_TEXT);
    const off = await runApply(fixture, { env: { STEALTH_PASSWORD_MANAGER: 'false' } });
    expect(off.result.status).toBe('applied');
    // The overlay is still there (search needs it) and the managed document no
    // longer carries the two password values.
    expect(existsSync(fixture.target)).toBe(true);
    expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toBe(SEARCH_MANAGED_TEXT);
    expect(off.env.STEALTH_PASSWORD_MANAGER_STATE).toBeUndefined();
    expect(record(fixture)).toMatchObject({ status: 'applied', passwordOn: false });
    // Junction targets survive every rebuild.
    expect(existsSync(path.join(fixture.buildDir, 'browser', 'contents.txt'))).toBe(true);
  });

  it('leaves a foreign tree untouched on every start, setting on or off', async () => {
    const fixture = buildFixture();
    mkdirSync(fixture.target, { recursive: true });
    writeFileSync(path.join(fixture.target, 'keep.txt'), 'keep');
    library.writePasswordPolicyRecord(fixture.pluginData, {
      version: 1,
      engine: 'camoufox',
      status: 'blocked-by-existing-overlay',
      build: fixture.build,
      overlay: fixture.target,
      note: 'foreign',
    });
    const off = await runApply(fixture, { env: { STEALTH_PASSWORD_MANAGER: 'false' } });
    expect(off.result.status).toBe('blocked-by-existing-overlay');
    expect(readFileSync(path.join(fixture.target, 'keep.txt'), 'utf8')).toBe('keep');
    // The record is rewritten as the current outcome, not deleted.
    expect(record(fixture)).toMatchObject({ status: 'blocked-by-existing-overlay' });
    expect(off.env.STEALTH_PASSWORD_MANAGER_STATE).toBeUndefined();
    expect(off.env.STEALTH_CAMOUFOX_OVERLAY_STATE).toBe('blocked');
  });

  it('logs one honest line for an unusable setting value and still restores search', async () => {
    const fixture = buildFixture();
    const run = await runApply(fixture, { env: { STEALTH_PASSWORD_MANAGER: 'maybe' } });
    expect(run.result.status).toBe('applied');
    expect(run.logs.join('\n')).toContain('not a boolean');
    expect(run.logs.join('\n')).toContain('camoufox overlay enabled');
    expect(run.env.STEALTH_PASSWORD_MANAGER_STATE).toBeUndefined();
    expect(readFileSync(overlays.overlayPolicyPath(fixture.target), 'utf8')).toBe(SEARCH_MANAGED_TEXT);
  });

  it('runs the one-time search migration on the resolved profile and reports it', async () => {
    const fixture = buildFixture();
    const profile = path.join(fixture.root, 'profile');
    mkdirSync(profile, { recursive: true });
    writeFileSync(path.join(profile, 'search.json.mozlz4'), 'old-engine-list');
    const first = await runApply(fixture, {
      env: { STEALTH_PASSWORD_MANAGER: 'false' },
      profileDir: profile,
    });
    expect(first.result.status).toBe('applied');
    expect(first.result.searchMigration).toBe('renamed');
    expect(String(first.result.searchBackupFile)).toMatch(/^search\.json\.mozlz4\.backup-/u);
    expect(existsSync(path.join(profile, 'search.json.mozlz4'))).toBe(false);
    expect(readFileSync(path.join(profile, String(first.result.searchBackupFile)), 'utf8')).toBe(
      'old-engine-list',
    );
    const stored = record(fixture)!;
    expect(stored).toMatchObject({ searchMigration: 'renamed' });
    expect(String(stored.searchNote)).toContain('backup');
    // The next start reuses the overlay and reports the marker.
    const second = await runApply(fixture, {
      env: { STEALTH_PASSWORD_MANAGER: 'false' },
      profileDir: profile,
    });
    expect(second.result.searchMigration).toBe('already');
    expect(second.probeCalls).toBe(0);
  });

  it('never migrates when the overlay is stock or blocked', async () => {
    const permissive = {
      ...BUILD_POLICY,
      policies: { ...BUILD_POLICY.policies, PasswordManagerEnabled: true, OfferToSaveLogins: true },
    };
    delete (permissive.policies as Record<string, unknown>).SearchEngines;
    const stockFixture = buildFixture({ policyText: `${JSON.stringify(permissive, null, 2)}\n` });
    const profile = path.join(stockFixture.root, 'profile');
    mkdirSync(profile, { recursive: true });
    writeFileSync(path.join(profile, 'search.json.mozlz4'), 'old');
    const stock = await runApply(stockFixture, {
      env: { STEALTH_PASSWORD_MANAGER: 'false' },
      profileDir: profile,
    });
    expect(stock.result.status).toBe('stock');
    expect(existsSync(path.join(profile, 'search.json.mozlz4'))).toBe(true);
    // A blocked overlay leaves the profile untouched too.
    const blockedFixture = buildFixture();
    mkdirSync(blockedFixture.target, { recursive: true });
    writeFileSync(path.join(blockedFixture.target, 'keep.txt'), 'keep');
    const blockedProfile = path.join(blockedFixture.root, 'profile');
    mkdirSync(blockedProfile, { recursive: true });
    writeFileSync(path.join(blockedProfile, 'search.json.mozlz4'), 'old');
    const blocked = await runApply(blockedFixture, {
      env: { STEALTH_PASSWORD_MANAGER: 'false' },
      profileDir: blockedProfile,
    });
    expect(blocked.result.status).toBe('blocked-by-existing-overlay');
    expect(blocked.result.searchSource).toBe('blocked');
    expect(existsSync(path.join(blockedProfile, 'search.json.mozlz4'))).toBe(true);
  });
});

// --- the retained per-user route (2.15.0, unreachable in 2.17.0) -----------
// 2.15.1 withdrew this route from every shipped platform; 2.17.0 keeps the code,
// exported and covered, so a future build with a readable per-user policy
// directory can use it unchanged. It is not part of the shipped flow.
interface PerUserFixture {
  root: string;
  pluginData: string;
  binary: string;
  build: string;
  localAppData: string;
  target: string;
}

function perUserFixture(): PerUserFixture {
  const root = tempRoot('password-per-user-');
  const localAppData = path.join(root, 'local-app-data');
  const buildDir = path.join(
    localAppData,
    'Camoufox',
    'Camoufox',
    'Cache',
    'browsers',
    'official',
    '156.0.1-beta.39-b38343bc',
  );
  mkdirSync(path.join(buildDir, 'distribution'), { recursive: true });
  writeFileSync(path.join(buildDir, 'camoufox.exe'), 'fake-executable');
  writeFileSync(path.join(buildDir, 'distribution', 'policies.json'), BUILD_POLICY_TEXT);
  return {
    root,
    pluginData: path.join(root, 'plugin-data'),
    binary: path.join(buildDir, 'camoufox.exe'),
    build: 'v156.0.1-beta.39',
    localAppData,
    target: path.join(localAppData, 'Camoufox', 'Camoufox', 'policies.json'),
  };
}

async function runPerUser(
  fixture: PerUserFixture,
  options: {
    env?: Record<string, string | undefined>;
    probe?: () => Promise<Record<string, unknown>>;
    resolvePath?: () => Record<string, unknown> | null;
  } = {},
): Promise<{ result: ApplyResult; probeCalls: number; logs: string[] }> {
  const env: Record<string, string | undefined> = {
    STEALTH_PASSWORD_MANAGER: 'true',
    ...(options.env ?? {}),
  };
  let probeCalls = 0;
  const logs: string[] = [];
  const result = await library.applyPerUserPolicyFile({
    env,
    pluginDataDir: fixture.pluginData,
    binary: fixture.binary,
    build: fixture.build,
    python: 'python',
    bootstrap: 'camoufox_bootstrap.py',
    log: (message: unknown) => logs.push(String(message)),
    resolvePath: options.resolvePath ?? (() => ({ localAppData: fixture.localAppData })),
    probe: async () => {
      probeCalls += 1;
      return options.probe === undefined ? { state: 'denied' } : options.probe();
    },
  });
  return { result, probeCalls, logs };
}

describe('the retained per-user policy-file route', () => {
  it('writes the managed file once, verifies it and records ownership', async () => {
    const fixture = perUserFixture();
    const first = await runPerUser(fixture);
    expect(first.result.status).toBe('applied');
    expect(first.probeCalls).toBe(1);
    expect(readFileSync(fixture.target, 'utf8')).toBe(MANAGED_TEXT);
    const stored = record({ pluginData: fixture.pluginData } as unknown as Fixture)!;
    expect(stored).toMatchObject({ status: 'applied', policyFile: fixture.target, verified: true });
    // A second start reuses the record without another browser start.
    const second = await runPerUser(fixture);
    expect(second.result.status).toBe('applied');
    expect(second.probeCalls).toBe(0);
  });

  it('refuses a file it did not write and never overwrites it', async () => {
    const fixture = perUserFixture();
    const foreign = '{"policies":{"PasswordManagerEnabled":true}}\n';
    writeFileSync(fixture.target, foreign);
    const run = await runPerUser(fixture);
    expect(run.result.status).toBe('blocked-by-existing-policy');
    expect(readFileSync(fixture.target, 'utf8')).toBe(foreign);
    expect(run.probeCalls).toBe(0);
  });

  it('removes the file and caches a definitive verification failure', async () => {
    const fixture = perUserFixture();
    const first = await runPerUser(fixture, { probe: async () => ({ state: 'prompt' }) });
    expect(first.result.status).toBe('blocked-by-build-policy');
    expect(existsSync(fixture.target)).toBe(false);
    const second = await runPerUser(fixture);
    expect(second.probeCalls).toBe(0);
    expect(second.result.status).toBe('blocked-by-build-policy');
  });

  it('never resolves a path when LocalAppData is unavailable', async () => {
    const fixture = perUserFixture();
    const run = await runPerUser(fixture, { resolvePath: () => null });
    expect(run.result.status).toBe('blocked-by-build-policy');
    expect(existsSync(fixture.target)).toBe(false);
    expect(run.probeCalls).toBe(0);
  });
});

// --- the launcher ----------------------------------------------------------
describe('launcher wiring', () => {
  it('wires only the camoufox launcher to the helper and to its executable', () => {
    const source = readFileSync(path.join(universalDir, 'launch-camoufox.mjs'), 'utf8');
    expect(source).toContain("from './lib/password-manager.mjs'");
    expect(source).toContain('applyCamoufoxOverlay({');
    expect(source).toContain('profileDir:');
    expect(source).toContain('overlay.executable');
    for (const launcher of ['launch.mjs', 'launch-camoufox-native.mjs', 'launch-kameleo.mjs']) {
      const other = readFileSync(path.join(universalDir, launcher), 'utf8');
      expect(other).not.toContain('password-manager.mjs');
      expect(other).not.toContain('applyCamoufoxOverlay');
    }
  });

  it('adds no password state variable when the setting is off', () => {
    for (const value of [undefined, '', 'false', '0', 'no', 'off']) {
      const env = camoufoxLauncher.buildChildEnv({
        PLAYWRIGHT_MCP_HEADLESS: 'false',
        ...(value === undefined ? {} : { STEALTH_PASSWORD_MANAGER: value }),
      });
      expect(env.STEALTH_PASSWORD_MANAGER_STATE, `${String(value)}`).toBeUndefined();
      expect(env.STEALTH_CAMOUFOX_OVERLAY_STATE, `${String(value)}`).toBeUndefined();
      expect(env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS).toBe('0');
    }
  });

  it.each(['cloakbrowser', 'camoufox'])('ships %s byte-identical overlay helpers', (name) => {
    for (const file of ['camoufox-overlay.mjs', 'launcher-settings.mjs', 'password-manager.mjs']) {
      const canonical = readFileSync(path.join(repoRoot, 'shared', 'core', 'lib', file));
      const copy = path.join(repoRoot, 'plugins', name, 'lib', file);
      expect(existsSync(copy), `${name}/${file}`).toBe(true);
      expect(readFileSync(copy).equals(canonical), `${name}/${file}`).toBe(true);
    }
  });
});

// --- the Python entry logic ------------------------------------------------
describe('the Python saved-login logic', () => {
  it('runs the Python suite for the saved-login and autofill prefs and the executable-path strip', () => {
    const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
    let python: string | null = null;
    for (const candidate of candidates) {
      const result = spawnSync(candidate, ['--version'], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
      });
      if (result.status === 0 && /Python 3\.\d+/u.test(`${result.stdout ?? ''}${result.stderr ?? ''}`)) {
        python = candidate;
        break;
      }
    }
    if (python === null) {
      return;
    }
    const result = spawnSync(python, ['-I', pythonSuitePath], {
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    });
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    expect(output).toContain('RESULT');
    expect(output).toContain('0 failed');
    expect(result.status).toBe(0);
  });
});

// --- the broker report -----------------------------------------------------
function createStubPlugin(root: string): string {
  const plugin = path.join(root, 'plugin');
  const engines = path.join(plugin, 'engines');
  const lib = path.join(plugin, 'lib');
  mkdirSync(engines, { recursive: true });
  mkdirSync(lib, { recursive: true });
  mkdirSync(path.join(plugin, 'contracts'), { recursive: true });
  for (const file of ['broker.mjs', 'engine-registry.mjs']) {
    copyFileSync(path.join(universalDir, file), path.join(plugin, file));
  }
  for (const file of [
    'attach.mjs',
    'camoufox-overlay.mjs',
    'launcher-settings.mjs',
    'password-manager.mjs',
    'ping-timeout.mjs',
    'profile.mjs',
    'provision.mjs',
    'reap.mjs',
    'settings-precedence.mjs',
    'surface.mjs',
    'tool-cache.mjs',
  ]) {
    copyFileSync(path.join(universalDir, 'lib', file), path.join(lib, file));
  }
  for (const file of ['camoufox.json', 'cloak.json', 'camoufox-native.json']) {
    copyFileSync(path.join(universalDir, 'engines', file), path.join(engines, file));
  }
  copyFileSync(path.join(universalDir, 'engines', 'profiles.json'), path.join(engines, 'profiles.json'));
  copyFileSync(
    path.join(universalDir, 'contracts', 'playwright-canonical.json'),
    path.join(plugin, 'contracts', 'playwright-canonical.json'),
  );
  for (const launcher of ['launch.mjs', 'launch-camoufox.mjs', 'launch-camoufox-native.mjs']) {
    writeFileSync(path.join(plugin, launcher), STUB_SOURCE);
  }
  return plugin;
}

function startBroker(options: {
  pluginDir: string;
  dataDir: string;
  engine: string;
  env?: Record<string, string>;
}): BrokerSession {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_PLUGIN_DATA: options.dataDir,
    STEALTH_ENGINE: options.engine,
    STEALTH_TOOL_PROFILE: 'full',
    PLAYWRIGHT_MCP_OUTPUT_DIR: path.join(options.dataDir, 'artifacts'),
    ...(options.env ?? {}),
  };
  for (const name of [
    'STEALTH_ACCOUNT',
    'STEALTH_PROFILE_ISOLATION',
    'STEALTH_IDENTITY_MODE',
    'STEALTH_PING_TIMEOUT_MS',
    'STEALTH_PASSWORD_MANAGER',
    'STEALTH_PASSWORD_MANAGER_STATE',
    'PLAYWRIGHT_MCP_PING_TIMEOUT_MS',
    'PLAYWRIGHT_MCP_USER_DATA_DIR',
    'PLAYWRIGHT_MCP_ISOLATED',
    'CAMOUFOX_MCP_CONFIG',
    'PLAYWRIGHT_MCP_CONFIG',
  ]) {
    if (!(name in (options.env ?? {}))) {
      delete env[name];
    }
  }
  const child = spawn(process.execPath, [path.join(options.pluginDir, 'broker.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const pending = new Map<number, (message: JsonRpcResponse) => void>();
  readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    if (line.trim() === '') return;
    let message: JsonRpcResponse;
    try {
      message = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const resolve = pending.get(message.id) as (value: JsonRpcResponse) => void;
      pending.delete(message.id);
      resolve(message);
    }
  });
  let nextId = 1;
  // budget: a broker start on Windows waits for the job-guard helper (bounded at 6 s in lib/reap.mjs)
  // before it reads the client, and a loaded CI runner can stretch that to the bound; 30 s is the
  // harness timeout, not a product limit.
  const request = (method: string, params?: Record<string, unknown>, timeoutMs = 30000) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}; stderr=${stderr.slice(-600)}`));
      }, timeoutMs);
      pending.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
  };
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  };
  const session: BrokerSession = { request, stderr: () => stderr, close };
  sessions.push(session);
  return session;
}

async function initialize(session: BrokerSession): Promise<JsonRpcResponse> {
  return session.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
}

async function payload(session: BrokerSession, tool: string): Promise<Record<string, unknown>> {
  const response = await session.request('tools/call', { name: tool, arguments: {} });
  return response.result?.structuredContent ?? {};
}

const REPORT_KEYS = [
  'passwordManagerEnabled',
  'passwordManagerApplies',
  'passwordManagerSource',
  'passwordManagerPolicyFile',
  'passwordManagerOverlay',
  'passwordManagerOverlayMode',
  'passwordManagerStore',
] as const;

function report(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(REPORT_KEYS.map((key) => [key, value[key]]));
}

function hasReport(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((key) => key.startsWith('passwordManager'));
}

function appliedRecord(
  root: string,
  content: string,
  overrides: Record<string, unknown> = {},
): { file: string; overlayDir: string; record: Record<string, unknown> } {
  const dataDir = path.join(root, 'data');
  const overlayDir = path.join(dataDir, overlays.OVERLAY_ROOT_NAME, '156.0.1-beta.39-b38343bc');
  mkdirSync(path.join(overlayDir, 'distribution'), { recursive: true });
  writeFileSync(
    path.join(overlayDir, overlays.OVERLAY_MARKER_FILENAME),
    JSON.stringify({
      version: 1,
      engine: 'camoufox',
      pluginOverlayFormat: 1,
      createdAt: '2026-10-26T00:00:00Z',
    }),
  );
  const file = path.join(overlayDir, 'distribution', 'policies.json');
  writeFileSync(file, content);
  const stored = {
    version: 1,
    engine: 'camoufox',
    status: 'applied',
    build: 'v156.0.1-beta.39',
    sourcePolicyHash: 'source',
    managedPolicyHash: library.sha256(content),
    probePolicyHash: 'probe',
    overlayFormat: overlays.OVERLAY_FORMAT,
    overlay: overlayDir,
    policyFile: file,
    mode: 'hardlink',
    verified: true,
    ...overrides,
  };
  library.writePasswordPolicyRecord(dataDir, stored);
  return { file, overlayDir, record: stored };
}

describe('the broker report', () => {
  it('adds no password key to any engine when the setting is off', async () => {
    for (const engine of ['camoufox', 'cloak', 'camoufox-native']) {
      const root = tempRoot(`password-off-${engine}-`);
      const plugin = createStubPlugin(root);
      const dataDir = path.join(root, 'data');
      const absent = startBroker({ pluginDir: plugin, dataDir, engine });
      const absentInitialize = await initialize(absent);
      const absentCapabilities = await payload(absent, 'browser_capabilities');
      const absentStatus = await payload(absent, 'browser_engine_status');
      const off = startBroker({
        pluginDir: plugin,
        dataDir,
        engine,
        env: { STEALTH_PASSWORD_MANAGER: 'false' },
      });
      const offInitialize = await initialize(off);
      const offCapabilities = await payload(off, 'browser_capabilities');
      const offStatus = await payload(off, 'browser_engine_status');
      for (const value of [absentCapabilities, absentStatus, offCapabilities, offStatus]) {
        expect(hasReport(value), `${engine}`).toBe(false);
      }
      expect(offInitialize.result?.instructions).toBe(absentInitialize.result?.instructions);
      expect(offStatus.passwordManagerSource).toBeUndefined();
    }
  }, 30_000);

  it('reports the pending state before the launcher prepared the overlay', async () => {
    const root = tempRoot('password-pending-');
    const plugin = createStubPlugin(root);
    const dataDir = path.join(root, 'data');
    const session = startBroker({
      pluginDir: plugin,
      dataDir,
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true' },
    });
    const initialized = await initialize(session);
    const capabilities = await payload(session, 'browser_capabilities');
    expect(report(capabilities)).toEqual({
      passwordManagerEnabled: false,
      passwordManagerApplies: true,
      passwordManagerSource: 'default',
      passwordManagerPolicyFile: null,
      passwordManagerOverlay: null,
      passwordManagerOverlayMode: null,
      passwordManagerStore: 'missing',
    });
    expect(String(capabilities.passwordManagerNote)).toContain('backend starts');
    expect(report(await payload(session, 'browser_engine_status'))).toEqual(report(capabilities));
    expect(initialized.result?.instructions ?? '').not.toContain('Saved logins');
  });

  it('reports the overlay build and the Firefox login store when applied', async () => {
    const root = tempRoot('password-applied-');
    const plugin = createStubPlugin(root);
    const profile = path.join(root, 'profile');
    mkdirSync(profile, { recursive: true });
    writeFileSync(path.join(profile, 'logins.db'), 'not a database');
    const { file, overlayDir } = appliedRecord(root, MANAGED_TEXT);
    const dataDir = path.join(root, 'data');
    const session = startBroker({
      pluginDir: plugin,
      dataDir,
      engine: 'camoufox',
      env: {
        STEALTH_PASSWORD_MANAGER: 'true',
        PLAYWRIGHT_MCP_USER_DATA_DIR: profile,
      },
    });
    const initialized = await initialize(session);
    const capabilities = await payload(session, 'browser_capabilities');
    expect(report(capabilities)).toEqual({
      passwordManagerEnabled: true,
      passwordManagerApplies: true,
      passwordManagerSource: 'overlay',
      passwordManagerPolicyFile: file,
      passwordManagerOverlay: overlayDir,
      passwordManagerOverlayMode: 'hardlink',
      passwordManagerStore: 'firefox-logins-db-present',
    });
    expect(Object.hasOwn(capabilities, 'passwordManagerNote')).toBe(false);
    expect(report(await payload(session, 'browser_engine_status'))).toEqual(report(capabilities));
    expect(initialized.result?.instructions ?? '').toContain('plugin-owned Camoufox build overlay');
    expect(initialized.result?.instructions ?? '').toContain('treat them as secrets');
  });

  it('inspects pendingCopy.baseDir for passwordManagerStore before a lazy copy dir exists', async () => {
    const root = tempRoot('password-pending-copy-store-');
    const plugin = createStubPlugin(root);
    const dataDir = path.join(root, 'data');
    const baseProfile = path.join(dataDir, 'profiles', 'camoufox', 'default');
    mkdirSync(baseProfile, { recursive: true });
    writeFileSync(path.join(baseProfile, 'logins.db'), 'not a database');
    // Hold the base profile's bridge lock with our live PID so on_locked=copy defers a lazy copy.
    writeFileSync(
      path.join(baseProfile, '.cloakbrowser-mcp-profile.lock'),
      JSON.stringify({ pid: process.pid, createdAt: '2026-01-01T00:00:00.000Z', userDataDir: baseProfile }),
    );
    const session = startBroker({
      pluginDir: plugin,
      dataDir,
      engine: 'camoufox',
      env: {
        STEALTH_PASSWORD_MANAGER: 'true',
        STEALTH_ON_LOCKED: 'copy',
        STEALTH_PROFILE_LIFETIME: 'browser',
      },
    });
    await initialize(session);
    const status = await payload(session, 'browser_engine_status');
    expect(status.passwordManagerStore).toBe('firefox-logins-db-present');
  });

  it('reports a missing or modified overlay as blocked', async () => {
    const missingRoot = tempRoot('password-missing-overlay-');
    const missingPlugin = createStubPlugin(missingRoot);
    const missing = appliedRecord(missingRoot, MANAGED_TEXT);
    rmSync(missing.overlayDir, { recursive: true, force: true });
    const missingSession = startBroker({
      pluginDir: missingPlugin,
      dataDir: path.join(missingRoot, 'data'),
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true' },
    });
    await initialize(missingSession);
    const missingCapabilities = await payload(missingSession, 'browser_capabilities');
    expect(report(missingCapabilities)).toMatchObject({
      passwordManagerEnabled: false,
      passwordManagerSource: 'blocked-by-overlay',
      passwordManagerOverlay: null,
    });
    expect(String(missingCapabilities.passwordManagerNote)).toContain('missing');
    // 2.27.1: the broker's own re-check names its reason in structured form.
    expect(missingCapabilities).toMatchObject({
      passwordManagerBlockedSource: 'blocked-by-overlay',
      passwordManagerBlockedFailure: 'overlay-missing',
      passwordManagerBlockingLeases: 0,
      searchEnginesBlockedSource: 'blocked-by-overlay',
      searchEnginesBlockedFailure: 'overlay-missing',
      searchEnginesBlockingLeases: 0,
    });

    const modifiedRoot = tempRoot('password-modified-overlay-');
    const modifiedPlugin = createStubPlugin(modifiedRoot);
    const modified = appliedRecord(modifiedRoot, MANAGED_TEXT);
    writeFileSync(modified.file, '{"policies":{"SomeoneElse":true}}\n');
    const modifiedSession = startBroker({
      pluginDir: modifiedPlugin,
      dataDir: path.join(modifiedRoot, 'data'),
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true' },
    });
    const initialized = await initialize(modifiedSession);
    const capabilities = await payload(modifiedSession, 'browser_capabilities');
    expect(report(capabilities)).toMatchObject({
      passwordManagerEnabled: false,
      passwordManagerApplies: true,
      passwordManagerSource: 'blocked-by-overlay',
      passwordManagerPolicyFile: null,
      passwordManagerOverlay: null,
      passwordManagerOverlayMode: null,
      passwordManagerStore: 'missing',
    });
    expect(String(capabilities.passwordManagerNote)).toContain('no longer matches');
    expect(initialized.result?.instructions ?? '').toContain('Saved logins:');
    expect(initialized.result?.instructions ?? '').not.toContain('Saved logins are enabled');
    expect(capabilities).toMatchObject({
      passwordManagerBlockedSource: 'blocked-by-overlay',
      passwordManagerBlockedFailure: 'policy-mismatch',
      passwordManagerBlockingLeases: 0,
      searchEnginesBlockedSource: 'blocked-by-overlay',
      searchEnginesBlockedFailure: 'policy-mismatch',
    });
    expect(capabilities.searchEnginesRemediation).toBe(capabilities.passwordManagerRemediation);
    expect(String(capabilities.passwordManagerRemediation)).toContain('Restart the Camoufox backend');

    // A policy file that is gone is a missing policy, not a mismatch.
    rmSync(modified.file, { force: true });
    const goneSession = startBroker({
      pluginDir: modifiedPlugin,
      dataDir: path.join(modifiedRoot, 'data'),
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true' },
    });
    await initialize(goneSession);
    const gone = await payload(goneSession, 'browser_capabilities');
    expect(gone).toMatchObject({
      passwordManagerBlockedFailure: 'policy-missing',
      searchEnginesBlockedFailure: 'policy-missing',
    });
  });

  it('refuses a recorded overlay outside the plugin overlay root', async () => {
    const root = tempRoot('password-outside-');
    const plugin = createStubPlugin(root);
    const outside = path.join(root, 'elsewhere');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'distribution.json'), '{}');
    appliedRecord(root, MANAGED_TEXT, { overlay: outside });
    const session = startBroker({
      pluginDir: plugin,
      dataDir: path.join(root, 'data'),
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true' },
    });
    await initialize(session);
    const capabilities = await payload(session, 'browser_capabilities');
    expect(capabilities.passwordManagerSource).toBe('blocked-by-overlay');
    expect(capabilities.passwordManagerEnabled).toBe(false);
  });

  it('reports the prefs-only path when the build does not lock the manager', async () => {
    const root = tempRoot('password-prefs-');
    const plugin = createStubPlugin(root);
    const dataDir = path.join(root, 'data');
    library.writePasswordPolicyRecord(dataDir, {
      version: 1,
      engine: 'camoufox',
      status: 'prefs',
      build: 'v156.0.1-beta.39',
      sourcePolicyHash: 'source',
      managedPolicyHash: 'managed',
      overlayFormat: overlays.OVERLAY_FORMAT,
      overlay: null,
      policyFile: null,
      verified: true,
    });
    const session = startBroker({
      pluginDir: plugin,
      dataDir,
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true' },
    });
    const initialized = await initialize(session);
    const capabilities = await payload(session, 'browser_capabilities');
    expect(report(capabilities)).toMatchObject({
      passwordManagerEnabled: true,
      passwordManagerApplies: true,
      passwordManagerSource: 'prefs',
      passwordManagerPolicyFile: null,
      passwordManagerOverlay: null,
      passwordManagerOverlayMode: null,
    });
    expect(initialized.result?.instructions ?? '').toContain('Saved logins are enabled for this profile');
  });

  it('reports the launcher-recorded blocked states', async () => {
    for (const status of [
      'blocked-by-overlay',
      'blocked-by-existing-overlay',
      'blocked-by-build-policy',
      'blocked-config',
    ]) {
      const root = tempRoot(`password-blocked-${status}-`);
      const plugin = createStubPlugin(root);
      const dataDir = path.join(root, 'data');
      library.writePasswordPolicyRecord(dataDir, {
        version: 1,
        engine: 'camoufox',
        status,
        build: 'v156.0.1-beta.39',
        overlay: null,
        policyFile: null,
        note: `Saved logins: ${status}.`,
        checkedAt: '2026-10-26T00:00:00Z',
      });
      const session = startBroker({
        pluginDir: plugin,
        dataDir,
        engine: 'camoufox',
        env: { STEALTH_PASSWORD_MANAGER: 'true' },
      });
      const initialized = await initialize(session);
      const capabilities = await payload(session, 'browser_capabilities');
      expect(capabilities.passwordManagerSource, `${status}`).toBe(status);
      expect(capabilities.passwordManagerEnabled).toBe(false);
      expect(report(await payload(session, 'browser_engine_status'))).toEqual(report(capabilities));
      expect(initialized.result?.instructions ?? '').toContain('Saved logins:');
    }
  });

  // --- blocked-overlay diagnostics (2.27.1, #76) -------------------------
  it('adds no blocked-diagnostic key on an applied start', async () => {
    const root = tempRoot('password-applied-keys-');
    const plugin = createStubPlugin(root);
    appliedRecord(root, MANAGED_TEXT, {
      searchSource: 'overlay',
      searchDefault: 'Google',
      searchMigration: 'no-file',
      searchBackupFile: null,
      searchNote: null,
    });
    const session = startBroker({
      pluginDir: plugin,
      dataDir: path.join(root, 'data'),
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true' },
    });
    await initialize(session);
    for (const tool of ['browser_capabilities', 'browser_engine_status']) {
      const value = await payload(session, tool);
      // Equality with 2.27.0: the applied payload carries exactly the keys it
      // always did, in the password and search groups, and no blocked key.
      expect(
        Object.keys(value)
          .filter((key) => key.startsWith('passwordManager') || key.startsWith('searchEngines'))
          .sort(),
        `${tool}`,
      ).toEqual([
        'passwordManagerApplies',
        'passwordManagerEnabled',
        'passwordManagerOverlay',
        'passwordManagerOverlayMode',
        'passwordManagerPolicyFile',
        'passwordManagerSource',
        'passwordManagerStore',
        'searchEnginesDefault',
        'searchEnginesNote',
        'searchEnginesPolicyFile',
        'searchEnginesSource',
      ]);
      expect(value.passwordManagerSource, `${tool}`).toBe('overlay');
      expect(value.searchEnginesSource, `${tool}`).toBe('overlay');
    }
  });

  it('reports structured diagnostics for every blocked source and mirrors them for search engines', async () => {
    const cases = [
      {
        status: 'blocked-by-overlay',
        failure: 'transient',
        expect: [
          'Restart the Camoufox backend (or the MCP server)',
          'browser_close does not restart the launcher',
        ],
      },
      {
        status: 'blocked-by-overlay',
        failure: 'probe',
        expect: ['cached for this Camoufox build and policy document'],
      },
      { status: 'blocked-by-overlay', failure: 'platform', expect: ['Windows-only'] },
      { status: 'blocked-by-overlay', failure: 'busy', expect: ['Another Camoufox session or start'] },
      {
        status: 'blocked-by-existing-overlay',
        failure: 'foreign',
        expect: ['did not write', 'move or remove it yourself'],
      },
      { status: 'blocked-config', failure: null, expect: ['wrapper config file'] },
      { status: 'blocked-by-build-policy', failure: null, expect: ['pinned Camoufox build'] },
      { status: 'blocked-by-existing-policy', failure: null, expect: ['per-user Firefox policy file'] },
    ] as const;
    for (const item of cases) {
      const root = tempRoot(`password-diagnostics-${item.status}-${String(item.failure)}-`);
      const plugin = createStubPlugin(root);
      const dataDir = path.join(root, 'data');
      library.writePasswordPolicyRecord(dataDir, {
        version: 1,
        engine: 'camoufox',
        status: item.status,
        build: 'v156.0.1-beta.39',
        ...(item.failure === null ? {} : { failure: item.failure }),
        overlay: null,
        policyFile: null,
        searchSource: 'blocked',
        note: `Saved logins: ${item.status}.`,
        checkedAt: '2026-10-26T00:00:00Z',
      });
      const session = startBroker({
        pluginDir: plugin,
        dataDir,
        engine: 'camoufox',
        env: { STEALTH_PASSWORD_MANAGER: 'true' },
      });
      const initialized = await initialize(session);
      for (const tool of ['browser_capabilities', 'browser_engine_status']) {
        const value = await payload(session, tool);
        expect(value, `${item.status}/${String(item.failure)}/${tool}`).toMatchObject({
          passwordManagerSource: item.status,
          passwordManagerBlockedSource: item.status,
          passwordManagerBlockedFailure: item.failure,
          passwordManagerBlockingLeases: 0,
          searchEnginesSource: 'blocked-by-overlay',
          searchEnginesBlockedSource: item.status,
          searchEnginesBlockedFailure: item.failure,
          searchEnginesBlockingLeases: 0,
        });
        // One overlay decision: the search group mirrors the password sentence.
        expect(value.searchEnginesRemediation, `${item.status}/${tool}`).toBe(
          value.passwordManagerRemediation,
        );
      }
      const capabilities = await payload(session, 'browser_capabilities');
      const remediation = String(capabilities.passwordManagerRemediation);
      for (const phrase of item.expect) {
        expect(remediation, `${item.status}/${String(item.failure)} names ${phrase}`).toContain(phrase);
      }
      expect(initialized.result?.instructions ?? '').toContain('Saved logins:');
    }
  }, 60_000);

  it('names the foreign overlay path and never prunes or touches it', async () => {
    const root = tempRoot('password-diagnostics-foreign-overlay-');
    const plugin = createStubPlugin(root);
    const dataDir = path.join(root, 'data');
    const overlay = path.join(dataDir, overlays.OVERLAY_ROOT_NAME, '156.0.1-beta.39-b38343bc');
    mkdirSync(path.join(overlay, 'distribution'), { recursive: true });
    writeFileSync(path.join(overlay, 'distribution', 'policies.json'), '{"policies":{}}\n');
    const foreignLease = writeLease(overlay, `.session-${DEAD_PID}.json`, {
      engine: 'camoufox',
      pid: DEAD_PID,
    });
    library.writePasswordPolicyRecord(dataDir, {
      version: 1,
      engine: 'camoufox',
      status: 'blocked-by-existing-overlay',
      build: 'v156.0.1-beta.39',
      failure: 'foreign',
      overlay,
      policyFile: null,
      searchSource: 'blocked',
      note: 'Saved logins: blocked-by-existing-overlay.',
      checkedAt: '2026-10-26T00:00:00Z',
    });
    const session = startBroker({
      pluginDir: plugin,
      dataDir,
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true' },
    });
    await initialize(session);
    const capabilities = await payload(session, 'browser_capabilities');
    expect(capabilities).toMatchObject({
      passwordManagerBlockedSource: 'blocked-by-existing-overlay',
      passwordManagerBlockedFailure: 'foreign',
      passwordManagerBlockingLeases: 0,
      searchEnginesBlockedSource: 'blocked-by-existing-overlay',
      searchEnginesBlockedFailure: 'foreign',
      searchEnginesBlockingLeases: 0,
    });
    const remediation = String(capabilities.passwordManagerRemediation);
    expect(remediation).toContain(overlay);
    expect(remediation).toContain('did not write');
    // A directory this plugin did not write is never pruned or touched.
    expect(existsSync(foreignLease)).toBe(true);
    expect(readdirSync(overlay).sort()).toEqual(['distribution', `.session-${DEAD_PID}.json`].sort());
  });

  it('counts the live session leases kept after pruning on a blocked overlay', async () => {
    const root = tempRoot('password-blocking-leases-');
    const plugin = createStubPlugin(root);
    const dataDir = path.join(root, 'data');
    const overlay = path.join(dataDir, overlays.OVERLAY_ROOT_NAME, '156.0.1-beta.39-b38343bc');
    mkdirSync(path.join(overlay, 'distribution'), { recursive: true });
    writeFileSync(
      path.join(overlay, overlays.OVERLAY_MARKER_FILENAME),
      JSON.stringify({
        version: 1,
        engine: 'camoufox',
        pluginOverlayFormat: 1,
        createdAt: '2026-10-26T00:00:00Z',
      }),
    );
    writeFileSync(path.join(overlay, 'distribution', 'policies.json'), MANAGED_TEXT);
    const deadLease = writeLease(overlay, `.session-${DEAD_PID}.json`, { engine: 'camoufox', pid: DEAD_PID });
    const corruptLease = writeLease(overlay, '.session-1001.json', 'not json');
    // A live launcher: a process whose command line names launch-camoufox, so the
    // Windows identity probe keeps its lease; on POSIX pid liveness alone keeps it.
    const launcher = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);', 'launch-camoufox'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      const liveLease = writeLease(overlay, `.session-${launcher.pid}.json`, {
        engine: 'camoufox',
        pid: launcher.pid,
      });
      library.writePasswordPolicyRecord(dataDir, {
        version: 1,
        engine: 'camoufox',
        status: 'blocked-by-overlay',
        build: 'v156.0.1-beta.39',
        failure: 'transient',
        overlay,
        policyFile: overlays.overlayPolicyPath(overlay),
        searchSource: 'blocked',
        note: 'Saved logins: blocked-by-overlay.',
        checkedAt: '2026-10-26T00:00:00Z',
      });
      const session = startBroker({
        pluginDir: plugin,
        dataDir,
        engine: 'camoufox',
        env: { STEALTH_PASSWORD_MANAGER: 'true' },
      });
      await initialize(session);
      const capabilities = await payload(session, 'browser_capabilities');
      expect(capabilities).toMatchObject({
        passwordManagerBlockedSource: 'blocked-by-overlay',
        passwordManagerBlockedFailure: 'transient',
        passwordManagerBlockingLeases: 1,
        searchEnginesBlockedSource: 'blocked-by-overlay',
        searchEnginesBlockedFailure: 'transient',
        searchEnginesBlockingLeases: 1,
      });
      expect(String(capabilities.passwordManagerRemediation)).toContain('Close sessions using this profile');
      expect(String(capabilities.passwordManagerRemediation)).toContain(
        'browser_close does not restart the launcher',
      );
      // Status/capabilities are read-only: stale leases are excluded from the
      // live count without mutating disk during a diagnostic read.
      expect(existsSync(deadLease)).toBe(true);
      expect(existsSync(corruptLease)).toBe(true);
      expect(existsSync(liveLease)).toBe(true);
      const status = await payload(session, 'browser_engine_status');
      expect(status.passwordManagerBlockingLeases).toBe(1);
      expect(status.searchEnginesBlockingLeases).toBe(1);
    } finally {
      launcher.kill();
    }
  }, 60_000);

  it('reports a policy-less overlay as a missing-policy blocked source for search too', async () => {
    const root = tempRoot('search-diagnostics-policy-missing-');
    const plugin = createStubPlugin(root);
    const { file, overlayDir } = appliedRecord(root, MANAGED_TEXT, { searchSource: 'overlay' });
    rmSync(file, { force: true });
    const session = startBroker({ pluginDir: plugin, dataDir: path.join(root, 'data'), engine: 'camoufox' });
    await initialize(session);
    const capabilities = await payload(session, 'browser_capabilities');
    expect(capabilities).toMatchObject({
      searchEnginesSource: 'blocked-by-overlay',
      searchEnginesBlockedSource: 'blocked-by-overlay',
      searchEnginesBlockedFailure: 'policy-missing',
      searchEnginesBlockingLeases: 0,
    });
    // password_manager is off here: no password keys at all, including none of the new ones.
    expect(Object.keys(capabilities).filter((key) => key.startsWith('passwordManager'))).toEqual([]);
    expect(overlayDir).toContain('camoufox-overlay');
    expect(typeof capabilities.searchEnginesRemediation).toBe('string');
  });

  it('reports an INI wrapper config as inert without touching it', async () => {
    const root = tempRoot('password-ini-');
    const plugin = createStubPlugin(root);
    const ini = path.join(root, 'user.ini');
    writeFileSync(ini, 'browser = camoufox\n');
    const session = startBroker({
      pluginDir: plugin,
      dataDir: path.join(root, 'data'),
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true', CAMOUFOX_MCP_CONFIG: ini },
    });
    await initialize(session);
    const capabilities = await payload(session, 'browser_capabilities');
    expect(capabilities.passwordManagerSource).toBe('default');
    expect(String(capabilities.passwordManagerNote)).toContain('not applied on this start');
    expect(readFileSync(ini, 'utf8')).toBe('browser = camoufox\n');
  });

  it('says the setting is inert on the engines without the mechanism', async () => {
    const root = tempRoot('password-inert-');
    const plugin = createStubPlugin(root);
    for (const engine of ['cloak', 'camoufox-native']) {
      const session = startBroker({
        pluginDir: plugin,
        dataDir: path.join(root, `${engine}-data`),
        engine,
        env: { STEALTH_PASSWORD_MANAGER: 'true' },
      });
      const initialized = await initialize(session);
      expect(initialized.result?.instructions ?? '').not.toContain('Saved logins');
      const capabilities = await payload(session, 'browser_capabilities');
      expect(report(capabilities), `${engine}`).toEqual({
        passwordManagerEnabled: false,
        passwordManagerApplies: false,
        passwordManagerSource: engine === 'camoufox-native' ? 'native-unavailable' : 'default',
        passwordManagerPolicyFile: null,
        passwordManagerOverlay: undefined,
        passwordManagerOverlayMode: undefined,
        passwordManagerStore: null,
      });
      expect(String(capabilities.passwordManagerNote), `${engine}`).toContain(
        engine === 'camoufox-native'
          ? 'mcp-camoufox 0.4.5 has no Firefox prefs input'
          : 'applies only to the camoufox engine',
      );
    }
  });

  // --- search engines (2.17.0) -------------------------------------------
  it('adds no search key for the engines that are not camoufox', async () => {
    const root = tempRoot('search-report-other-engines-');
    const plugin = createStubPlugin(root);
    for (const engine of ['cloak', 'camoufox-native']) {
      const session = startBroker({ pluginDir: plugin, dataDir: path.join(root, `${engine}-data`), engine });
      await initialize(session);
      for (const tool of ['browser_capabilities', 'browser_engine_status']) {
        const value = await payload(session, tool);
        expect(
          Object.keys(value).filter((key) => key.startsWith('searchEngines')),
          `${engine}/${tool}`,
        ).toEqual([]);
        // The password group is unchanged: no password key appears with none set.
        expect(hasReport(value), `${engine}/${tool}`).toBe(false);
      }
    }
  });

  it('reports the pending search state and the four keys for camoufox', async () => {
    const root = tempRoot('search-report-engine-');
    const plugin = createStubPlugin(root);
    const session = startBroker({ pluginDir: plugin, dataDir: path.join(root, 'data'), engine: 'camoufox' });
    await initialize(session);
    for (const tool of ['browser_capabilities', 'browser_engine_status']) {
      const value = await payload(session, tool);
      expect(
        Object.keys(value)
          .filter((key) => key.startsWith('searchEngines'))
          .sort(),
        `${tool}`,
      ).toEqual([
        'searchEnginesDefault',
        'searchEnginesNote',
        'searchEnginesPolicyFile',
        'searchEnginesSource',
      ]);
      expect(value.searchEnginesSource, `${tool}`).toBe('stock');
      expect(value.searchEnginesDefault, `${tool}`).toBeNull();
      expect(value.searchEnginesPolicyFile, `${tool}`).toBeNull();
      expect(String(value.searchEnginesNote), `${tool}`).toContain('backend starts');
      expect(hasReport(value), `${tool}`).toBe(false);
    }
  });

  it('reports the overlay source, the Google default and the migration note', async () => {
    for (const [content, passwordEnv] of [
      [SEARCH_MANAGED_TEXT, {}],
      [MANAGED_TEXT, { STEALTH_PASSWORD_MANAGER: 'true' }],
    ] as const) {
      const root = tempRoot('search-report-applied-');
      const plugin = createStubPlugin(root);
      const { file, overlayDir } = appliedRecord(root, content, {
        searchSource: 'overlay',
        searchDefault: 'Google',
        searchMigration: 'renamed',
        searchBackupFile: 'search.json.mozlz4.backup-20261027T120000Z',
        searchNote: 'Search engines: moved the old list aside once as a backup.',
      });
      const session = startBroker({
        pluginDir: plugin,
        dataDir: path.join(root, 'data'),
        engine: 'camoufox',
        env: passwordEnv,
      });
      await initialize(session);
      const capabilities = await payload(session, 'browser_capabilities');
      expect(capabilities).toMatchObject({
        searchEnginesSource: 'overlay',
        searchEnginesDefault: 'Google',
        searchEnginesPolicyFile: file,
        searchEnginesNote: 'Search engines: moved the old list aside once as a backup.',
      });
      expect(overlayDir).toContain('camoufox-overlay');
      expect(await payload(session, 'browser_engine_status')).toMatchObject({
        searchEnginesSource: 'overlay',
        searchEnginesDefault: 'Google',
        searchEnginesPolicyFile: file,
      });
    }
  });

  it('reports stock when the overlay carries no search transform', async () => {
    const root = tempRoot('search-report-stock-');
    const plugin = createStubPlugin(root);
    appliedRecord(root, MANAGED_TEXT, { searchSource: 'stock' });
    const session = startBroker({
      pluginDir: plugin,
      dataDir: path.join(root, 'data'),
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true' },
    });
    await initialize(session);
    const capabilities = await payload(session, 'browser_capabilities');
    expect(capabilities).toMatchObject({
      searchEnginesSource: 'stock',
      searchEnginesDefault: null,
      searchEnginesPolicyFile: null,
      searchEnginesNote: null,
    });
  });

  it('reports blocked-by-overlay with the launcher note when the overlay is blocked', async () => {
    for (const [status, recordOverlay] of [
      ['blocked-by-overlay', null],
      ['blocked-by-existing-overlay', null],
      ['blocked-by-build-policy', null],
    ] as const) {
      const root = tempRoot(`search-report-${status}-`);
      const plugin = createStubPlugin(root);
      const dataDir = path.join(root, 'data');
      library.writePasswordPolicyRecord(dataDir, {
        version: 1,
        engine: 'camoufox',
        status,
        build: 'v156.0.1-beta.39',
        overlay: recordOverlay,
        policyFile: null,
        searchSource: 'blocked',
        note: `Search engines: ${status}.`,
        checkedAt: '2026-10-27T00:00:00Z',
      });
      const session = startBroker({ pluginDir: plugin, dataDir, engine: 'camoufox' });
      await initialize(session);
      const capabilities = await payload(session, 'browser_capabilities');
      expect(capabilities, `${status}`).toMatchObject({
        searchEnginesSource: 'blocked-by-overlay',
        searchEnginesDefault: null,
        searchEnginesPolicyFile: null,
        searchEnginesNote: `Search engines: ${status}.`,
      });
    }
    // A recorded overlay whose policy file no longer matches is blocked too.
    const root = tempRoot('search-report-modified-');
    const plugin = createStubPlugin(root);
    const { file } = appliedRecord(root, MANAGED_TEXT, { searchSource: 'overlay' });
    writeFileSync(file, '{"policies":{}}\n');
    const session = startBroker({ pluginDir: plugin, dataDir: path.join(root, 'data'), engine: 'camoufox' });
    await initialize(session);
    const capabilities = await payload(session, 'browser_capabilities');
    expect(capabilities.searchEnginesSource).toBe('blocked-by-overlay');
    expect(String(capabilities.searchEnginesNote)).toContain('rebuilds the overlay');
    // The `stock` and `prefs` records (no overlay needed) report the stock list.
    for (const status of ['stock', 'prefs']) {
      const stockRoot = tempRoot(`search-report-${status}-record-`);
      const stockPlugin = createStubPlugin(stockRoot);
      const stockData = path.join(stockRoot, 'data');
      library.writePasswordPolicyRecord(stockData, {
        version: 1,
        engine: 'camoufox',
        status,
        build: 'v156.0.1-beta.39',
        overlay: null,
        policyFile: null,
        searchSource: 'stock',
        note: null,
        checkedAt: '2026-10-27T00:00:00Z',
      });
      const stockSession = startBroker({
        pluginDir: stockPlugin,
        dataDir: stockData,
        engine: 'camoufox',
      });
      await initialize(stockSession);
      expect(await payload(stockSession, 'browser_capabilities'), `${status}`).toMatchObject({
        searchEnginesSource: 'stock',
        searchEnginesDefault: null,
        searchEnginesPolicyFile: null,
        searchEnginesNote: null,
      });
    }
  }, 30_000);
});

describe('2.30.0 hardening regressions', () => {
  it('includes sessionstore.jsonlz4, storage/default IndexedDB, and QuotaManager metadata in identityCopy.keep', () => {
    const manifest = JSON.parse(
      readFileSync(path.join(universalDir, 'engines', 'camoufox.json'), 'utf8'),
    ) as { identityCopy: { keep: string[] } };
    expect(manifest.identityCopy.keep).toContain('sessionstore.jsonlz4');
    expect(manifest.identityCopy.keep).toContain('extension-settings.json');
    expect(manifest.identityCopy.keep).toContain('containers.json');
    expect(manifest.identityCopy.keep).toContain('storage/default/*/idb/**');
    expect(manifest.identityCopy.keep).toContain('storage/default/*/.metadata');
    expect(manifest.identityCopy.keep).toContain('storage/default/*/.metadata-v2');
    expect(manifest.identityCopy.keep).not.toContain('storage/default/*/.metadata*');
    expect(manifest.identityCopy.keep).not.toContain('storage/*/*/idb/**');
    expect(manifest.identityCopy.keep).not.toContain('storage/*/*/.metadata*');
    expect(manifest.identityCopy.keep).toContain('storage/*/*/ls/**');
    for (const id of ['cloak', 'playwright']) {
      const chromium = JSON.parse(readFileSync(path.join(universalDir, 'engines', `${id}.json`), 'utf8')) as {
        identityCopy: { keep: string[] };
      };
      expect(chromium.identityCopy.keep).toContain('Default/IndexedDB/**');
    }
  });

  it('persists verifiedAt into overlay.json when reusing an earlier verified shared record (2.31.3)', async () => {
    const fixture = buildFixture();
    const first = await runApply(fixture);
    expect(first.result.status).toBe('applied');
    expect(first.probeCalls).toBe(1);

    const recordPath = path.join(fixture.pluginData, 'config', 'camoufox', 'password-manager.json');
    const savedRecord = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
    const expectedVerifiedAt = savedRecord.verifiedAt as string;
    expect(typeof expectedVerifiedAt).toBe('string');

    // Simulate an overlay marker stuck at verifiedAt: null while password-manager.json
    // still holds the matching verified record.
    const markerPath = path.join(fixture.target, overlays.OVERLAY_MARKER_FILENAME);
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as OverlayMarker;
    writeFileSync(markerPath, JSON.stringify({ ...marker, verifiedAt: null }, null, 2));

    const second = await runApply(fixture);
    expect(second.result.status).toBe('applied');
    expect(second.probeCalls).toBe(0);

    const repairedMarker = JSON.parse(readFileSync(markerPath, 'utf8')) as OverlayMarker;
    expect(repairedMarker.verifiedAt).toBe(expectedVerifiedAt);

    // Poison the shared status record with a transient/blocked result; the repaired
    // overlay marker must now let the next start reuse without re-probing.
    writeFileSync(
      recordPath,
      JSON.stringify({
        ...savedRecord,
        status: 'blocked-by-overlay',
        failure: 'transient',
        verified: false,
      }),
    );
    const third = await runApply(fixture);
    expect(third.result.status).toBe('applied');
    expect(third.probeCalls).toBe(0);
  });

  it('patch-omni guards loadSubScript calls and patches TargetRegistry.js once (idempotent)', () => {
    const root = tempRoot('patch-omni-');
    const srcOmni = path.join(root, 'src-omni.ja');
    const dstOmni = path.join(root, 'dst-omni.ja');
    const secondOmni = path.join(root, 'second-omni.ja');
    const makeScript = path.join(root, 'make_omni.py');
    const verifyScript = path.join(root, 'verify_omni.py');
    const bootstrap = path.join(universalDir, 'camoufox_bootstrap.py');
    const python = process.platform === 'win32' ? 'python' : 'python3';

    writeFileSync(
      makeScript,
      [
        'import sys, zipfile',
        'target_registry = """  async _newPageInternal({browserContextId}) {',
        '    const browserContext = this.browserContextForId(browserContextId);',
        '    const features = "chrome,dialog=no,all";',
        "    const window = Services.ww.openWindow(null, AppConstants.BROWSER_CHROME_URL, '_blank', features, args);",
        '  }"""',
        'with zipfile.ZipFile(sys.argv[1], "w") as z:',
        '    z.writestr("modules/juggler/content/main.js", "Services.scriptloader.loadSubScript(\'resource://gre/modules/juggler/SimpleChannel.js\');\\nServices.scriptloader.loadSubScript(\'resource://gre/modules/juggler/content/Runtime.js\');\\n")',
        '    z.writestr("modules/juggler/components/Juggler.js", "Services.scriptloader.loadSubScript(\'resource://gre/modules/juggler/SimpleChannel.js\');\\n")',
        '    z.writestr("modules/juggler/TargetRegistry.js", target_registry + "\\n")',
        '    info = zipfile.ZipInfo("other.txt", date_time=(2010, 1, 1, 0, 0, 0))',
        '    info.create_system = 3',
        '    info.compress_type = zipfile.ZIP_DEFLATED',
        '    info.external_attr = 0o100644 << 16',
        '    z.writestr(info, "unchanged-raw-stream-payload-" * 20)',
        '',
      ].join('\n'),
    );
    const makeZip = spawnSync(python, ['-I', makeScript, srcOmni], { encoding: 'utf8' });
    expect(makeZip.status).toBe(0);

    const first = spawnSync(python, ['-I', bootstrap, 'patch-omni', srcOmni, dstOmni], {
      encoding: 'utf8',
    });
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout.trim())).toEqual({ patched: true, changed: 4 });

    writeFileSync(
      verifyScript,
      [
        'import struct, sys, zipfile',
        'def raw_payload(path, member):',
        '    with zipfile.ZipFile(path, "r") as z:',
        '        info = z.getinfo(member)',
        '        with open(path, "rb") as f:',
        '            f.seek(info.header_offset)',
        '            lh = f.read(30)',
        '            nlen, elen = struct.unpack("<HH", lh[26:30])',
        '            f.read(nlen + elen)',
        '            return info, f.read(info.compress_size)',
        'with zipfile.ZipFile(sys.argv[2], "r") as z:',
        '    m = z.read("modules/juggler/content/main.js").decode()',
        '    j = z.read("modules/juggler/components/Juggler.js").decode()',
        '    tr = z.read("modules/juggler/TargetRegistry.js").decode()',
        '    o = z.read("other.txt").decode()',
        'assert "typeof SimpleChannel === \'undefined\'" in m',
        'assert "typeof Runtime === \'undefined\'" in m',
        'assert "typeof SimpleChannel === \'undefined\'" in j',
        'assert ".juggler-open-new-window" in tr',
        'assert "Services.dirsvc.get(\'ProfD\', Ci.nsIFile)" in tr',
        'assert "getZOrderDOMWindowEnumerator" in tr',
        'assert "getEnumerator(\'navigator:browser\')" in tr',
        'assert "win.browsingContext?.usePrivateBrowsing" in tr',
        'assert "win.gBrowser?.selectedBrowser?.browsingContext?.usePrivateBrowsing" in tr',
        'assert "win.PrivateBrowsingUtils?.isWindowPrivate?.(win)" in tr',
        'assert "existingWindow.closed || tab.closing || !tab.linkedBrowser" in tr',
        'assert "tab.addEventListener?.(\'TabClose\', onTabClose, { once: true })" in tr',
        'assert "existingWindow.addEventListener?.(\'unload\', onWinUnload, { once: true })" in tr',
        'assert "this.addEventListener(TargetRegistry.Events.TargetCreated, onTargetCreated)" in tr',
        'assert "this.removeEventListener(TargetRegistry.Events.TargetCreated, onTargetCreated)" in tr',
        'assert "helper.awaitEvent(" not in tr',
        'assert "timerId = setTimeout(() => finish(true), 10000);" in tr',
        'assert "clearTimeout(timerId)" in tr',
        'assert "existingWindow.gBrowser.removeTab(tab)" in tr',
        'assert "existingWindow.gBrowser.addTab(\'about:blank\'" in tr',
        'assert "Services.ww.openWindow(null, AppConstants.BROWSER_CHROME_URL" in tr',
        'assert o == "unchanged-raw-stream-payload-" * 20',
        'src_info, src_raw = raw_payload(sys.argv[1], "other.txt")',
        'dst_info, dst_raw = raw_payload(sys.argv[2], "other.txt")',
        'assert src_info.create_system == dst_info.create_system == 3',
        'assert src_info.compress_type == dst_info.compress_type == zipfile.ZIP_DEFLATED',
        'assert src_info.external_attr == dst_info.external_attr',
        'assert src_info.date_time == dst_info.date_time == (2010, 1, 1, 0, 0, 0)',
        'assert src_raw == dst_raw',
        '',
      ].join('\n'),
    );
    const verify = spawnSync(python, ['-I', verifyScript, srcOmni, dstOmni], { encoding: 'utf8' });
    expect(verify.stderr).toBe('');
    expect(verify.status).toBe(0);

    const second = spawnSync(python, ['-I', bootstrap, 'patch-omni', dstOmni, secondOmni], {
      encoding: 'utf8',
    });
    expect(second.status).toBe(0);
    expect(JSON.parse(second.stdout.trim())).toEqual({ patched: false, changed: 0 });
    expect(existsSync(secondOmni)).toBe(false);
    expect(overlays.OVERLAY_FORMAT).toBe(5);
  });

  it('camoufox-overlay classifies empty-CommandLine recycled PIDs safely (2.31.8)', () => {
    expect(
      overlays.classifyOverlayProcessInfo({
        name: 'node.exe',
        commandLine: 'node.exe C:\\plugin\\launch-camoufox.mjs',
      }),
    ).toBe('launcher');
    expect(
      overlays.classifyOverlayProcessInfo({
        name: 'node.exe',
        commandLine: 'node.exe C:\\other\\worker.mjs',
      }),
    ).toBe('other');
    expect(
      overlays.classifyOverlayProcessInfo({
        name: 'svchost.exe',
        commandLine: '',
      }),
    ).toBe('other');
    expect(
      overlays.classifyOverlayProcessInfo({
        name: 'node.exe',
        commandLine: '',
      }),
    ).toBeNull();
    expect(
      overlays.classifyOverlayProcessInfo({
        name: '',
        commandLine: '',
      }),
    ).toBeNull();
    expect(overlays.classifyOverlayProcessInfo(null)).toBeNull();
  });

  it.runIf(process.platform === 'win32')(
    'camoufox-overlay batches defaultProcessInfoBatch across live lease PIDs (2.31.8)',
    async () => {
      const root = tempRoot('overlay-batch-');
      const leaseDir = path.join(root, 'overlay');
      mkdirSync(leaseDir, { recursive: true });
      const overlayCopy = path.join(root, 'camoufox-overlay.mjs');
      const reapStub = path.join(root, 'reap.mjs');
      writeFileSync(
        overlayCopy,
        readFileSync(path.join(repoRoot, 'shared', 'core', 'lib', 'camoufox-overlay.mjs'), 'utf8'),
      );
      writeFileSync(
        reapStub,
        [
          'export const calls = [];',
          'export function isCamoufoxLauncherCommandLine(cmd) {',
          '  return typeof cmd === "string" && cmd.toLowerCase().includes("launch-camoufox");',
          '}',
          'export function isNodeProcessName(name) {',
          '  if (typeof name !== "string" || name.trim() === "") return null;',
          '  const lower = name.trim().toLowerCase();',
          '  return lower === "node.exe" || lower === "node";',
          '}',
          'export function defaultProcessInfoBatch(pids) {',
          '  calls.push([...pids]);',
          '  const map = new Map();',
          '  map.set(9101, { name: "svchost.exe", commandLine: "" });',
          '  map.set(9102, { name: "node.exe", commandLine: "" });',
          '  map.set(9103, { name: "node.exe", commandLine: "node.exe launch-camoufox.mjs" });',
          '  map.set(9104, { name: "chrome.exe", commandLine: "chrome.exe --type=renderer" });',
          '  return map;',
          '}',
          '',
        ].join('\n'),
      );
      for (const pid of [9101, 9102, 9103, 9104, 9105]) {
        writeFileSync(
          path.join(leaseDir, `.session-${pid}.json`),
          JSON.stringify({ engine: 'camoufox', pid }),
        );
      }
      const { pathToFileURL } = await import('node:url');
      const stubReap = (await import(pathToFileURL(reapStub).href)) as { calls: number[][] };
      const stubOverlay = (await import(pathToFileURL(overlayCopy).href)) as OverlayModule;
      const counted = stubOverlay.countLiveLeases(leaseDir, () => true);
      expect(stubReap.calls).toHaveLength(1);
      expect(stubReap.calls[0].sort()).toEqual([9101, 9102, 9103, 9104, 9105]);
      expect(counted.stale.sort()).toEqual(['.session-9101.json', '.session-9104.json']);
      expect(counted.kept.sort()).toEqual(['.session-9102.json', '.session-9103.json', '.session-9105.json']);
      const pruned = stubOverlay.pruneStaleLeases(leaseDir, () => true);
      // Warm 5 s TTL cache avoids a second PowerShell query.
      expect(stubReap.calls).toHaveLength(1);
      expect(pruned.removed.sort()).toEqual(['.session-9101.json', '.session-9104.json']);
      expect(pruned.kept.sort()).toEqual(['.session-9102.json', '.session-9103.json', '.session-9105.json']);
    },
  );

  it('camoufox_entry patches browser_tabs with target enum, sentinel lifecycle, lock, and startup cleanup', () => {
    const root = tempRoot('tabs-target-');
    const profileDir = path.join(root, 'profile');
    mkdirSync(profileDir, { recursive: true });
    const script = path.join(root, 'test_tabs_target.py');
    const entryDir = universalDir;
    const python = process.platform === 'win32' ? 'python' : 'python3';

    writeFileSync(
      script,
      [
        'import asyncio',
        'import dataclasses',
        'import inspect',
        'import os',
        'import sys',
        'import types',
        'import typing',
        '',
        `sys.path.insert(0, ${JSON.stringify(entryDir)})`,
        `profile_dir = ${JSON.stringify(profileDir)}`,
        'sentinel_path = os.path.join(profile_dir, ".juggler-open-new-window")',
        '',
        '# Build minimal fake camoufox_playwright_mcp modules matching real Tool/param contract.',
        'root_pkg = types.ModuleType("camoufox_playwright_mcp")',
        'backend_pkg = types.ModuleType("camoufox_playwright_mcp.backend")',
        'bb_mod = types.ModuleType("camoufox_playwright_mcp.backend.browser_backend")',
        'bb_mod._format_exception = lambda exc: str(exc)',
        'tab_mod = types.ModuleType("camoufox_playwright_mcp.backend.tab")',
        'tab_mod._is_aborted_navigation_error = lambda err: False',
        'class Tab:',
        '    async def _title_or_empty(self):',
        '        return "ok"',
        'tab_mod.Tab = Tab',
        'tool_mod = types.ModuleType("camoufox_playwright_mcp.backend.tool")',
        '@dataclasses.dataclass(frozen=True, slots=True)',
        'class ToolParameter:',
        '    name: str',
        '    annotation: object',
        '    default: object = inspect.Parameter.empty',
        '    description: str | None = None',
        '    hidden: bool = False',
        '@dataclasses.dataclass(frozen=True, slots=True)',
        'class Tool:',
        '    name: str',
        '    capability: str',
        '    handler: object',
        '    parameters: tuple = ()',
        '    title: str | None = None',
        '    description: str | None = None',
        'def param(name, annotation, default=inspect.Parameter.empty, *, description=None, hidden=False):',
        '    return ToolParameter(name=name, annotation=annotation, default=default, description=description, hidden=hidden)',
        'tool_mod.Tool = Tool',
        'tool_mod.ToolParameter = ToolParameter',
        'tool_mod.param = param',
        '',
        'events = []',
        'async def orig_handle_tabs(context, params, response):',
        '    exists = os.path.exists(sentinel_path)',
        '    events.append((params.get("action"), params.get("target"), exists))',
        '    if params.get("url") == "raise":',
        '        raise RuntimeError("boom")',
        '    if params.get("url") == "slow":',
        '        await asyncio.sleep(0.05)',
        '    response.add_text_result("ok")',
        '',
        'tabs_mod = types.ModuleType("camoufox_playwright_mcp.backend.tools.tabs")',
        'tabs_mod._handle_tabs = orig_handle_tabs',
        'orig_tool = Tool(',
        '    name="browser_tabs",',
        '    capability="core-tabs",',
        '    parameters=(param("action", typing.Literal["list", "new", "close", "select"]), param("index", int | None, None), param("url", str | None, None)),',
        '    handler=orig_handle_tabs,',
        '    title="Manage tabs",',
        '    description="List, create, close, or select a browser tab.",',
        ')',
        'tabs_mod.tabs_tools = [orig_tool]',
        'tools_mod = types.ModuleType("camoufox_playwright_mcp.backend.tools")',
        'tools_mod.IMPLEMENTED_TOOLS = [orig_tool]',
        '',
        'for name, mod in [',
        '    ("camoufox_playwright_mcp", root_pkg),',
        '    ("camoufox_playwright_mcp.backend", backend_pkg),',
        '    ("camoufox_playwright_mcp.backend.browser_backend", bb_mod),',
        '    ("camoufox_playwright_mcp.backend.tab", tab_mod),',
        '    ("camoufox_playwright_mcp.backend.tool", tool_mod),',
        '    ("camoufox_playwright_mcp.backend.tools", tools_mod),',
        '    ("camoufox_playwright_mcp.backend.tools.tabs", tabs_mod),',
        ']:',
        '    sys.modules[name] = mod',
        '',
        'import camoufox_entry as entry',
        '',
        '# 1. Startup cleanup removes stale sentinel.',
        'with open(sentinel_path, "w", encoding="utf-8") as fh:',
        '    fh.write("stale\\n")',
        'assert entry.cleanup_stale_new_window_sentinel({"PLAYWRIGHT_MCP_USER_DATA_DIR": profile_dir}) is True',
        'assert not os.path.exists(sentinel_path)',
        'assert entry.cleanup_stale_new_window_sentinel({"PLAYWRIGHT_MCP_USER_DATA_DIR": profile_dir}) is False',
        '',
        '# 2. Patch is idempotent and upgrades both tabs_tools and IMPLEMENTED_TOOLS.',
        'orig_tabs_list = tabs_mod.tabs_tools',
        'orig_impl_list = tools_mod.IMPLEMENTED_TOOLS',
        'entry._patch_wrapper_guards()',
        'entry._patch_wrapper_guards()',
        'assert tabs_mod.tabs_tools is orig_tabs_list',
        'assert tools_mod.IMPLEMENTED_TOOLS is orig_impl_list',
        'for t in (tabs_mod.tabs_tools[0], tools_mod.IMPLEMENTED_TOOLS[0]):',
        '    assert t.title == "Manage tabs"',
        '    assert "target=\'window\'" in (t.description or "")',
        '    target_params = [p for p in t.parameters if p.name == "target"]',
        '    assert len(target_params) == 1',
        '    assert typing.get_args(target_params[0].annotation) == ("tab", "window")',
        '    assert target_params[0].default == "tab"',
        '',
        'class Resp:',
        '    def __init__(self): self.texts = []',
        '    def add_text_result(self, text): self.texts.append(text)',
        '',
        'async def run():',
        '    os.environ["PLAYWRIGHT_MCP_USER_DATA_DIR"] = profile_dir',
        '    os.environ.pop("PLAYWRIGHT_MCP_ISOLATED", None)',
        '    handler = tools_mod.IMPLEMENTED_TOOLS[0].handler',
        '    # Default / tab never creates sentinel.',
        '    r1 = Resp()',
        '    await handler(None, {"action": "new"}, r1)',
        '    assert events[-1] == ("new", None, False)',
        '    # target="window" creates sentinel for the call and cleans it up.',
        '    r2 = Resp()',
        '    await handler(None, {"action": "new", "target": "window"}, r2)',
        '    assert events[-1] == ("new", "window", True)',
        '    assert not os.path.exists(sentinel_path)',
        '    # Sentinel is cleaned up even when handler raises.',
        '    try:',
        '        await handler(None, {"action": "new", "target": "window", "url": "raise"}, Resp())',
        '        raise AssertionError("expected RuntimeError")',
        '    except RuntimeError:',
        '        pass',
        '    assert not os.path.exists(sentinel_path)',
        '    # Concurrent window + tab calls serialize cleanly under the lock.',
        '    events.clear()',
        '    await asyncio.gather(',
        '        handler(None, {"action": "new", "target": "window", "url": "slow"}, Resp()),',
        '        handler(None, {"action": "new", "target": "tab"}, Resp()),',
        '    )',
        '    assert events == [("new", "window", True), ("new", "tab", False)]',
        '    assert not os.path.exists(sentinel_path)',
        '    # No profile dir appends fallback note and does not throw.',
        '    os.environ.pop("PLAYWRIGHT_MCP_USER_DATA_DIR", None)',
        '    r_noprofile = Resp()',
        '    await handler(None, {"action": "new", "target": "window"}, r_noprofile)',
        '    assert events[-1] == ("new", "window", False)',
        '    assert any("requires a profile directory" in txt for txt in r_noprofile.texts)',
        '',
        'asyncio.run(run())',
        'print("ok")',
        '',
      ].join('\n'),
    );
    const res = spawnSync(python, ['-I', script], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('ok');
  });

  it('keeps overlay mode hardlink with a patched omni.ja and detects source changes', () => {
    const fixture = buildFixture({ extraFiles: { 'omni.ja': 'original-omni-bytes' } });
    const tempDir = `${fixture.target}.tmp-patched`;
    const marker = overlays.createOverlay({
      sourceDir: fixture.buildDir,
      tempDir,
      probePolicyText: PROBE_TEXT,
      markerBase: markerBase(fixture),
      patchOmni: (_src: string, dst: string) => {
        writeFileSync(dst, 'patched-omni-bytes-longer');
        return true;
      },
    } as Record<string, unknown>);
    expect(marker.mode).toBe('hardlink');
    const omniEntry = marker.files.find((entry) => entry.name === 'omni.ja') as
      (OverlayMarker['files'][number] & { patched?: boolean; sourceSize?: number }) | undefined;
    expect(omniEntry?.link).toBe(false);
    expect(omniEntry?.patched).toBe(true);
    expect(omniEntry?.sourceSize).toBe(Buffer.byteLength('original-omni-bytes'));

    writeFileSync(overlays.overlayPolicyPath(tempDir), MANAGED_TEXT);
    const ok = overlays.inspectOverlay({
      target: tempDir,
      marker,
      sourceDir: fixture.buildDir,
      sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
      managedPolicyHash: library.sha256(MANAGED_TEXT),
      probePolicyHash: library.sha256(PROBE_TEXT),
    });
    expect(ok).toEqual({ ok: true, reason: null, needsFinalPolicy: false });

    writeFileSync(path.join(fixture.buildDir, 'omni.ja'), 'updated-source-omni-bytes!');
    const changed = overlays.inspectOverlay({
      target: tempDir,
      marker,
      sourceDir: fixture.buildDir,
      sourcePolicyHash: library.sha256(BUILD_POLICY_TEXT),
      managedPolicyHash: library.sha256(MANAGED_TEXT),
      probePolicyHash: library.sha256(PROBE_TEXT),
    });
    expect(changed.ok).toBe(false);
    expect(changed.reason).toContain('omni.ja');
  });

  it('falls back cleanly to stock omni.ja when patchOmni returns false (no ReferenceError)', () => {
    const fixture = buildFixture({ extraFiles: { 'omni.ja': 'original-omni-bytes' } });
    const tempDir = `${fixture.target}.tmp-declined`;
    const logs: string[] = [];
    const marker = overlays.createOverlay({
      sourceDir: fixture.buildDir,
      tempDir,
      probePolicyText: PROBE_TEXT,
      markerBase: markerBase(fixture),
      log: (msg: string) => logs.push(msg),
      patchOmni: () => false,
    } as Record<string, unknown>);
    expect(marker.mode).toBe('hardlink');
    const omniEntry = marker.files.find((entry) => entry.name === 'omni.ja') as
      (OverlayMarker['files'][number] & { patched?: boolean }) | undefined;
    expect(omniEntry?.patched).not.toBe(true);
    expect(readFileSync(path.join(tempDir, 'omni.ja'), 'utf8')).toBe('original-omni-bytes');
    expect(logs.some((msg) => msg.includes('declined to patch; falling back to stock omni.ja'))).toBe(true);

    // Omitting `log` altogether must also not throw ReferenceError.
    const tempDirNoLog = `${fixture.target}.tmp-declined-nolog`;
    const markerNoLog = overlays.createOverlay({
      sourceDir: fixture.buildDir,
      tempDir: tempDirNoLog,
      probePolicyText: PROBE_TEXT,
      markerBase: markerBase(fixture),
      patchOmni: () => false,
    } as Record<string, unknown>);
    expect(markerNoLog.mode).toBe('hardlink');
    expect(readFileSync(path.join(tempDirNoLog, 'omni.ja'), 'utf8')).toBe('original-omni-bytes');
  });

  it('falls back cleanly to stock omni.ja when patchOmni throws an Error (no ReferenceError)', () => {
    const fixture = buildFixture({ extraFiles: { 'omni.ja': 'original-omni-bytes' } });
    const tempDir = `${fixture.target}.tmp-threw`;
    const logs: string[] = [];
    const marker = overlays.createOverlay({
      sourceDir: fixture.buildDir,
      tempDir,
      probePolicyText: PROBE_TEXT,
      markerBase: markerBase(fixture),
      log: (msg: string) => logs.push(msg),
      patchOmni: () => {
        throw new Error('simulated patch-omni failure');
      },
    } as Record<string, unknown>);
    expect(marker.mode).toBe('hardlink');
    const omniEntry = marker.files.find((entry) => entry.name === 'omni.ja') as
      (OverlayMarker['files'][number] & { patched?: boolean }) | undefined;
    expect(omniEntry?.patched).not.toBe(true);
    expect(readFileSync(path.join(tempDir, 'omni.ja'), 'utf8')).toBe('original-omni-bytes');
    expect(
      logs.some((msg) => msg.includes('simulated patch-omni failure') && msg.includes('falling back')),
    ).toBe(true);

    // Omitting `log` altogether must also not throw ReferenceError.
    const tempDirNoLog = `${fixture.target}.tmp-threw-nolog`;
    const markerNoLog = overlays.createOverlay({
      sourceDir: fixture.buildDir,
      tempDir: tempDirNoLog,
      probePolicyText: PROBE_TEXT,
      markerBase: markerBase(fixture),
      patchOmni: () => {
        throw new Error('boom without logger');
      },
    } as Record<string, unknown>);
    expect(markerNoLog.mode).toBe('hardlink');
    expect(readFileSync(path.join(tempDirNoLog, 'omni.ja'), 'utf8')).toBe('original-omni-bytes');
  });

  it('prefers the launcher [camoufox-overlay-result] marker over a poisoned shared status file', async () => {
    const root = tempRoot('per-backend-overlay-result-');
    const plugin = createStubPlugin(root);
    const dataDir = path.join(root, 'data');
    const { record: ownRecord } = appliedRecord(root, MANAGED_TEXT, {
      passwordOn: true,
      searchSource: 'overlay',
      searchDefault: 'Google',
    });
    // Overwrite the shared file with a blocked record from another session.
    library.writePasswordPolicyRecord(dataDir, {
      version: 1,
      engine: 'camoufox',
      status: 'blocked-by-overlay',
      failure: 'busy',
      overlay: null,
      policyFile: null,
      searchSource: 'blocked',
      note: 'another session hit busy',
      checkedAt: '2026-12-21T00:00:00Z',
    });
    // Emit this launcher generation's own applied record on stderr before serving.
    const prefix = `process.stderr.write(${JSON.stringify(`[camoufox-overlay-result] ${JSON.stringify(ownRecord)}\n`)});\n`;
    writeFileSync(path.join(plugin, 'launch-camoufox.mjs'), `${prefix}${STUB_SOURCE}`);

    const session = startBroker({
      pluginDir: plugin,
      dataDir,
      engine: 'camoufox',
      env: { STEALTH_PASSWORD_MANAGER: 'true' },
    });
    await initialize(session);
    const capabilities = await payload(session, 'browser_capabilities');
    expect(capabilities.passwordManagerSource).toBe('overlay');
    expect(capabilities.passwordManagerEnabled).toBe(true);
    expect(capabilities.searchEnginesSource).toBe('overlay');
    expect(capabilities.searchEnginesDefault).toBe('Google');
  }, 30_000);

  it('adds the disposable-copy warning to initialize.instructions under session isolation', async () => {
    const root = tempRoot('disposable-copy-note-');
    const plugin = createStubPlugin(root);
    const dataDir = path.join(root, 'data');
    const session = startBroker({
      pluginDir: plugin,
      dataDir,
      engine: 'camoufox',
      env: { STEALTH_PROFILE_ISOLATION: 'session' },
    });
    const init = await initialize(session);
    const instructions = String((init.result as { instructions?: string } | undefined)?.instructions ?? '');
    expect(instructions).toContain(
      'Running on a disposable copy of the base profile; new logins and cookies made in this session will be discarded on close.',
    );
  }, 30_000);
});

describe('versioned overlay dirs and held-overlay reuse (2.31.14)', () => {
  it('overlayTarget appends -f<format>, supports explicit formats, and rejects invalid formats', () => {
    const fixture = buildFixture();
    const baseName = path.basename(path.resolve(fixture.buildDir));
    const root = overlays.overlayRoot(fixture.pluginData);
    expect(overlays.overlayTarget(fixture.pluginData, fixture.buildDir)).toBe(
      path.join(root, `${baseName}-f5`),
    );
    expect(overlays.overlayTarget(fixture.pluginData, fixture.buildDir, 4)).toBe(
      path.join(root, `${baseName}-f4`),
    );
    expect(overlays.isPathInsideOverlayRoot(root, fixture.target)).toBe(true);
    for (const badFormat of [0, -1, 1.5, Number.NaN, '../x', null]) {
      expect(() => overlays.overlayTarget(fixture.pluginData, fixture.buildDir, badFormat as number)).toThrow(
        /invalid overlay format/,
      );
    }
  });

  it('builds -f5 beside a live leased legacy format=4 overlay, leaves it untouched, and prunes it after exit', async () => {
    const fixture = buildFixture();
    const root = overlays.overlayRoot(fixture.pluginData);
    const legacyTarget = path.join(root, path.basename(path.resolve(fixture.buildDir)));
    const legacyBuilt = createFixtureOverlay(fixture, {
      tempName: 'legacy.tmp-1-aaaaaa',
      markerOverrides: {
        pluginOverlayFormat: 4,
        verifiedAt: '2026-12-20T00:00:00Z',
        createdAt: '2026-12-20T00:00:00Z',
      },
    });
    renameSync(legacyBuilt.tempDir, legacyTarget);
    writeFileSync(overlays.overlayPolicyPath(legacyTarget), MANAGED_TEXT);
    const legacyLeaseName = `.session-${process.pid}.json`;
    writeLease(legacyTarget, legacyLeaseName, { engine: 'camoufox', pid: process.pid });
    const legacyPolicyBefore = readFileSync(overlays.overlayPolicyPath(legacyTarget));
    const legacyMarkerBefore = readFileSync(path.join(legacyTarget, overlays.OVERLAY_MARKER_FILENAME));

    // Foreign dir in overlay root must never be pruned either.
    const foreignDir = path.join(root, 'foreign-keep');
    mkdirSync(foreignDir, { recursive: true });
    writeFileSync(path.join(foreignDir, 'sentinel.txt'), 'keep');

    const applied = await runApply(fixture);
    expect(applied.result.status).toBe('applied');
    expect(applied.result.overlay).toBe(fixture.target);
    expect(path.basename(String(applied.result.overlay))).toBe(
      `${path.basename(path.resolve(fixture.buildDir))}-f5`,
    );
    expect(applied.result.searchSource).toBe('overlay');
    expect(applied.env.STEALTH_PASSWORD_MANAGER_STATE).toBe('overlay');
    expect(applied.env.STEALTH_CAMOUFOX_OVERLAY_STATE).toBe('applied');
    expect(record(fixture)).toMatchObject({ status: 'applied', passwordOn: true, searchSource: 'overlay' });

    // Legacy overlay and its lease remain completely untouched even with keepCount: 0.
    expect(existsSync(legacyTarget)).toBe(true);
    expect(existsSync(path.join(legacyTarget, legacyLeaseName))).toBe(true);
    expect(readFileSync(overlays.overlayPolicyPath(legacyTarget))).toEqual(legacyPolicyBefore);
    expect(readFileSync(path.join(legacyTarget, overlays.OVERLAY_MARKER_FILENAME))).toEqual(
      legacyMarkerBefore,
    );
    const prunedWhileHeld = overlays.pruneOverlays({
      pluginDataDir: fixture.pluginData,
      currentName: path.basename(fixture.target),
      keepCount: 0,
    });
    expect(prunedWhileHeld.removed).toEqual([]);
    expect(prunedWhileHeld.failed.map((entry) => entry.name)).toContain(path.basename(legacyTarget));
    expect(existsSync(legacyTarget)).toBe(true);
    expect(existsSync(foreignDir)).toBe(true);

    // Once the live lease exits, pruneOverlays removes the unheld legacy dir but never the foreign dir.
    overlays.releaseOverlay(legacyTarget);
    const prunedAfterExit = overlays.pruneOverlays({
      pluginDataDir: fixture.pluginData,
      currentName: path.basename(fixture.target),
      keepCount: 0,
    });
    expect(prunedAfterExit.removed).toContain(path.basename(legacyTarget));
    expect(existsSync(legacyTarget)).toBe(false);
    expect(existsSync(foreignDir)).toBe(true);
    expect(readFileSync(path.join(foreignDir, 'sentinel.txt'), 'utf8')).toBe('keep');
  });

  it('reuses a held same-format overlay on busy when policy, marker, and tree match', async () => {
    const fixture = buildFixture();
    const first = await runApply(fixture);
    expect(first.result.status).toBe('applied');
    expect(first.probeCalls).toBe(1);

    // Simulate a live lease and perturb probePolicySha256 so inspectOverlay forces a rebuild
    // and swapOverlay throws OverlayError('busy') while the held overlay policy & tree match.
    const ownLease = `.session-${process.pid}.json`;
    writeLease(fixture.target, ownLease, { engine: 'camoufox', pid: process.pid });
    const markerPath = path.join(fixture.target, overlays.OVERLAY_MARKER_FILENAME);
    const existingMarker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      markerPath,
      `${JSON.stringify({ ...existingMarker, probePolicySha256: '0'.repeat(64) }, null, 2)}\n`,
    );

    const policyPath = overlays.overlayPolicyPath(fixture.target);
    const sentinel = path.join(fixture.root, `held-policy-${process.pid}`);
    linkSync(policyPath, sentinel);
    const initialIno = statSync(sentinel, { bigint: true }).ino;
    const initialBytes = readFileSync(sentinel);

    const reused = await runApply(fixture);
    expect(reused.result.status).toBe('applied');
    expect(reused.probeCalls).toBe(0);
    expect(reused.result.executable).toBe(overlays.overlayExecutablePath(fixture.target));
    expect(reused.result.note).toMatch(/reusing/i);
    expect(reused.env.STEALTH_PASSWORD_MANAGER_STATE).toBe('overlay');
    expect(reused.env.STEALTH_CAMOUFOX_OVERLAY_STATE).toBe('applied');
    expect(statSync(policyPath, { bigint: true }).ino).toBe(initialIno);
    expect(readFileSync(policyPath)).toEqual(initialBytes);
    expect(existsSync(path.join(fixture.target, ownLease))).toBe(true);
    expect(record(fixture)).toMatchObject({
      status: 'applied',
      verified: true,
      overlay: fixture.target,
      searchSource: 'overlay',
    });
  });

  it('refuses held-overlay reuse when policies mismatch, tree is corrupt, marker is foreign, or probe failed', async () => {
    // 1. Policy hash mismatch
    const mismatchFixture = buildFixture();
    await runApply(mismatchFixture);
    writeLease(mismatchFixture.target, `.session-${process.pid}.json`, {
      engine: 'camoufox',
      pid: process.pid,
    });
    const mismatchMarkerPath = path.join(mismatchFixture.target, overlays.OVERLAY_MARKER_FILENAME);
    const mismatchMarker = JSON.parse(readFileSync(mismatchMarkerPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      mismatchMarkerPath,
      `${JSON.stringify({ ...mismatchMarker, managedPolicySha256: 'f'.repeat(64) }, null, 2)}\n`,
    );
    const mismatchResult = await runApply(mismatchFixture);
    expect(mismatchResult.result.status).toBe('blocked-by-overlay');
    expect(record(mismatchFixture)).toMatchObject({ status: 'blocked-by-overlay', failure: 'busy' });

    // 2. Corrupt/missing file in held overlay tree
    const corruptFixture = buildFixture();
    await runApply(corruptFixture);
    writeLease(corruptFixture.target, `.session-${process.pid}.json`, {
      engine: 'camoufox',
      pid: process.pid,
    });
    const corruptMarkerPath = path.join(corruptFixture.target, overlays.OVERLAY_MARKER_FILENAME);
    const corruptMarker = JSON.parse(readFileSync(corruptMarkerPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      corruptMarkerPath,
      `${JSON.stringify({ ...corruptMarker, probePolicySha256: '0'.repeat(64) }, null, 2)}\n`,
    );
    expect(existsSync(path.join(corruptFixture.target, 'xul.dll'))).toBe(true);
    rmSync(path.join(corruptFixture.target, 'xul.dll'), { force: true });
    const corruptResult = await runApply(corruptFixture);
    expect(corruptResult.result.status).toBe('blocked-by-overlay');
    expect(record(corruptFixture)).toMatchObject({ status: 'blocked-by-overlay', failure: 'busy' });

    // 3. Foreign/unmarked dir
    const foreignFixture = buildFixture();
    mkdirSync(foreignFixture.target, { recursive: true });
    writeFileSync(path.join(foreignFixture.target, 'foreign.txt'), 'nope');
    const foreignResult = await runApply(foreignFixture);
    expect(foreignResult.result.status).toBe('blocked-by-existing-overlay');
    expect(record(foreignFixture)).toMatchObject({
      status: 'blocked-by-existing-overlay',
      failure: 'foreign',
    });
    expect(readFileSync(path.join(foreignFixture.target, 'foreign.txt'), 'utf8')).toBe('nope');

    // 4. Cached definitive probe failure
    const probeFixture = buildFixture();
    const probeFail = await runApply(probeFixture, {
      probe: async () => ({ state: 'prompt', detail: 'prompt' }),
    });
    expect(probeFail.result.status).toBe('blocked-by-overlay');
    expect(record(probeFixture)).toMatchObject({ status: 'blocked-by-overlay', failure: 'probe' });
    const builtAfter = createFixtureOverlay(probeFixture, {
      tempName: 'rebuilt.tmp-9-bbbbbb',
      markerOverrides: { verifiedAt: '2026-12-20T00:00:00Z', probePolicySha256: '0'.repeat(64) },
    });
    renameSync(builtAfter.tempDir, probeFixture.target);
    writeFileSync(overlays.overlayPolicyPath(probeFixture.target), MANAGED_TEXT);
    writeLease(probeFixture.target, `.session-${process.pid}.json`, {
      engine: 'camoufox',
      pid: process.pid,
    });
    const probeRetry = await runApply(probeFixture);
    expect(probeRetry.result.status).toBe('blocked-by-overlay');
    expect(probeRetry.probeCalls).toBe(0);
    expect(record(probeFixture)).toMatchObject({ status: 'blocked-by-overlay', failure: 'probe' });
  });
});
