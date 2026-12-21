import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface Manifest {
  schemaVersion: number;
  id: string;
  label: string;
  transport: string;
  contract: string;
  defaultToolProfile: string;
  launch?: { launcher?: string };
  requirements?: string[];
  ignoredSettings?: string[];
  toolSupport: Record<string, string>;
  toolSupportNotes?: Record<string, string>;
  notes: string;
}

interface ProfilesDocument {
  schemaVersion: number;
  profiles: { full: { kind: string }; portable: { kind: string; tools: string[] } };
}

interface RegistryModule {
  findPortableGaps(manifest: Manifest, profiles: ProfilesDocument): string[];
  manifestSupport(manifest: Manifest, toolName: string): string;
  portableToolNames(profiles: ProfilesDocument): string[];
  resolveLauncherName(manifest: Manifest | null): string;
  validateManifest(
    manifest: unknown,
    expectedId: string,
    profileNames: string[],
    launcherDir?: string,
  ): string | null;
}

interface CamoufoxLauncherModule {
  venvPackages(spec: string): string[];
}

const registry = (await import(
  new URL('../../plugins/cloakbrowser/engine-registry.mjs', import.meta.url).href
)) as unknown as RegistryModule;

// The launcher is imported, not spawned: it runs main() only when invoked as a
// file, so importing the module here provisions nothing.
const camoufoxLauncher = (await import(
  new URL('../../plugins/cloakbrowser/launch-camoufox.mjs', import.meta.url).href
)) as unknown as CamoufoxLauncherModule;

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const pluginRoot = path.join(repoRoot, 'plugins', 'cloakbrowser');
const enginesDir = path.join(pluginRoot, 'engines');
const manifestPath = path.join(enginesDir, 'camoufox.json');
const profilesPath = path.join(enginesDir, 'profiles.json');
const mcpConfigPath = path.join(pluginRoot, '.mcp.json');

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
const profiles = JSON.parse(readFileSync(profilesPath, 'utf8')) as ProfilesDocument;
const profileNames = Object.keys(profiles.profiles).sort();
const mcpConfig = JSON.parse(readFileSync(mcpConfigPath, 'utf8')) as {
  cloakbrowser: { env: Record<string, string> };
};

// The four canonical tools camoufox-playwright-mcp 0.1.6 does not implement,
// plus browser_pdf_save, which it lists but cannot run on Firefox.
const UNAVAILABLE_TOOLS = [
  'browser_annotate',
  'browser_emulate_media',
  'browser_pdf_save',
  'browser_start_recording',
  'browser_stop_recording',
];

const IGNORED_SETTINGS = [
  'human_preset',
  'release_channel',
  'geoip_proxy_match',
  'licence_key',
  'engine_version',
];

describe('camoufox engine manifest', () => {
  it('declares the identity, transport, contract and portable default', () => {
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.id).toBe('camoufox');
    expect(manifest.label.trim()).not.toBe('');
    expect(manifest.transport).toBe('launch');
    expect(manifest.contract).toBe('playwright-mcp');
    expect(manifest.defaultToolProfile).toBe('portable');
    expect(manifest.notes).toContain('camoufox-playwright-mcp');
  });

  it('passes the shared manifest validation, including the real launcher file', () => {
    expect(registry.validateManifest(manifest, 'camoufox', profileNames, pluginRoot)).toBeNull();
  });

  it('names the Camoufox launcher adapter and ships its files', () => {
    expect(registry.resolveLauncherName(manifest)).toBe('launch-camoufox.mjs');
    expect(existsSync(path.join(pluginRoot, 'launch-camoufox.mjs'))).toBe(true);
    expect(existsSync(path.join(pluginRoot, 'camoufox_bootstrap.py'))).toBe(true);
  });

  it('marks the five unavailable tools none with a reason each', () => {
    for (const toolName of UNAVAILABLE_TOOLS) {
      expect(registry.manifestSupport(manifest, toolName)).toBe('none');
      expect(manifest.toolSupportNotes?.[toolName]?.trim()).not.toBe('');
    }
    expect(registry.manifestSupport(manifest, 'browser_pdf_save')).toBe('none');
    const listedNone = Object.entries(manifest.toolSupport)
      .filter(([name, support]) => name !== '*' && support === 'none')
      .map(([name]) => name)
      .sort();
    expect(listedNone).toEqual(UNAVAILABLE_TOOLS);
  });

  it('marks browser_run_code_unsafe partial because it runs Python, not JavaScript', () => {
    expect(registry.manifestSupport(manifest, 'browser_run_code_unsafe')).toBe('partial');
    expect(manifest.toolSupportNotes?.browser_run_code_unsafe).toContain('Python');
    expect(manifest.toolSupportNotes?.browser_run_code_unsafe).toContain('not JavaScript');
  });

  it('keeps every other tool full through the "*" rule', () => {
    expect(manifest.toolSupport['*']).toBe('full');
    expect(registry.manifestSupport(manifest, 'browser_navigate')).toBe('full');
    expect(registry.manifestSupport(manifest, 'browser_evaluate')).toBe('full');
  });

  it('exposes every portable tool (no portable gaps)', () => {
    expect(registry.findPortableGaps(manifest, profiles)).toEqual([]);
    expect(registry.portableToolNames(profiles)).toHaveLength(24);
    for (const toolName of registry.portableToolNames(profiles)) {
      expect(registry.manifestSupport(manifest, toolName)).toBe('full');
      expect(UNAVAILABLE_TOOLS).not.toContain(toolName);
    }
  });

  it('declares the dependencies the launcher auto-provisions', () => {
    const requirements = (manifest.requirements ?? []).join(' ');
    expect(requirements).toContain('uv (pinned 0.13.5)');
    expect(requirements).toContain('Plugin-managed CPython 3.13.17');
    expect(requirements).toContain('camoufox-playwright-mcp==0.1.6');
    expect(requirements).toContain('v156.0.1-beta.39');
    expect(requirements).toContain('SHA-256');
    expect(requirements).toContain('UV_PYTHON or PYTHON override');
  });

  it('names the settings the Camoufox engine cannot honour', () => {
    expect(manifest.ignoredSettings).toEqual(IGNORED_SETTINGS);
    expect(manifest.ignoredSettings).not.toContain('humanize');
    expect(manifest.ignoredSettings).toContain('human_preset');
  });

  it('exposes humanize (default true) in the camoufox plugin manifest and .mcp.json', () => {
    const camoufoxPlugin = JSON.parse(
      readFileSync(path.join(repoRoot, 'plugins', 'camoufox', '.claude-plugin', 'plugin.json'), 'utf8'),
    ) as { userConfig: Record<string, { type?: string; default?: unknown }> };
    const camoufoxMcp = JSON.parse(
      readFileSync(path.join(repoRoot, 'plugins', 'camoufox', '.mcp.json'), 'utf8'),
    ) as { camoufox: { env: Record<string, string> } };
    expect(camoufoxPlugin.userConfig.humanize).toBeDefined();
    expect(camoufoxPlugin.userConfig.humanize.type).toBe('boolean');
    expect(camoufoxPlugin.userConfig.humanize.default).toBe(true);
    expect(camoufoxMcp.camoufox.env.CLOAK_PLAYWRIGHT_MCP_HUMANIZE).toBe('${user_config.humanize}');
  });

  it('pins the wrapper package and the browser build in .mcp.json', () => {
    const env = mcpConfig.cloakbrowser.env;
    expect(env.CAMOUFOX_MCP_PACKAGE).toMatch(/^camoufox-playwright-mcp==0\.1\.6$/);
    expect(env.CAMOUFOX_BROWSER_BUILD).toMatch(/^v\d+\.\d+\.\d+-beta\.\d+$/);
    expect(manifest.requirements?.join(' ')).toContain(env.CAMOUFOX_MCP_PACKAGE);
    expect(manifest.requirements?.join(' ')).toContain(env.CAMOUFOX_BROWSER_BUILD);
  });
});

// 2.9.2: the wrapper's pyproject.toml declares `fastmcp>=3.4.2` with no upper
// bound, and an unpinned `uv pip install` therefore resolves fastmcp 4.x, whose
// 2026-07-28 protocol era gives every request a new session id and makes the
// wrapper relaunch the browser on each tool call. The venv pins the stack the
// wrapper's own uv.lock resolves. This test is the pin's regression guard: it
// fails if the pins disappear or drift to another major.
describe('camoufox provisioned Python stack', () => {
  const wrapperSpec = 'camoufox-playwright-mcp==0.1.6';

  it('installs the wrapper with the fastmcp and mcp pins from the wrapper lock', () => {
    expect(camoufoxLauncher.venvPackages(wrapperSpec)).toEqual([
      wrapperSpec,
      'camoufox==0.5.8',
      'fastmcp==3.4.7',
      'mcp==1.29.0',
    ]);
  });

  it('pins every entry exactly, so no entry can resolve to another version', () => {
    for (const spec of camoufoxLauncher.venvPackages(wrapperSpec)) {
      expect(spec).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*==\d+\.\d+\.\d+$/);
    }
  });

  it('keeps fastmcp on the 3.x line that serves the handshake era', () => {
    const fastmcp = camoufoxLauncher.venvPackages(wrapperSpec).find((spec) => spec.startsWith('fastmcp=='))!;
    expect(fastmcp).toBe('fastmcp==3.4.7');
    const major = Number(fastmcp.slice('fastmcp=='.length).split('.')[0]);
    expect(major).toBeLessThan(4);
  });

  it('keeps the pinned stack when CAMOUFOX_MCP_PACKAGE overrides the wrapper', () => {
    expect(camoufoxLauncher.venvPackages('camoufox-playwright-mcp==0.2.0')).toEqual([
      'camoufox-playwright-mcp==0.2.0',
      'camoufox==0.5.8',
      'fastmcp==3.4.7',
      'mcp==1.29.0',
    ]);
  });

  it('feeds that list to the venv, so the marker changes and old venvs rebuild', () => {
    const source = readFileSync(path.join(pluginRoot, 'launch-camoufox.mjs'), 'utf8');
    expect(source).toContain('packages: venvPackages(spec)');
    expect(source).not.toContain('packages: [spec]');
  });

  it('states the pinned stack and its source in the manifest requirements and notes', () => {
    const requirements = (manifest.requirements ?? []).join(' ');
    expect(requirements).toContain('camoufox==0.5.8');
    expect(requirements).toContain('fastmcp==3.4.7');
    expect(requirements).toContain('mcp==1.29.0');
    expect(requirements).toContain('uv.lock');
    expect(requirements).toContain('CAMOUFOX_MCP_PACKAGE overrides the wrapper pin only');
    expect(manifest.notes).toContain('fastmcp==3.4.7');
    expect(manifest.notes).toContain('mcp==1.29.0');
  });
});
