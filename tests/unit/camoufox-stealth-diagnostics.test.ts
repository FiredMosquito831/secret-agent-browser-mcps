import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const universalDir = path.join(repoRoot, 'plugins', 'cloakbrowser');
const entryPath = path.join(repoRoot, 'shared', 'core', 'camoufox_entry.py');
const python = process.platform === 'win32' ? 'python' : 'python3';

const tempRoots: string[] = [];
const activeProcesses: ReturnType<typeof spawn>[] = [];

function tempRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const child of activeProcesses.splice(0)) {
    try {
      child.kill();
    } catch {
      // Already exited.
    }
  }
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('camoufox_entry.py stealth diagnostics and humanize (2.31.3)', () => {
  it('inspects extensions, legacy user.js prefs, camoucat prefs.js residue, and identity drift read-only', () => {
    const root = tempRoot('stealth-hazards-py-');
    const script = path.join(root, 'test_hazards.py');
    writeFileSync(
      script,
      [
        'import importlib.util, json, os, sys, zipfile',
        'entry_path = sys.argv[1]',
        'root = sys.argv[2]',
        'spec = importlib.util.spec_from_file_location("camoufox_entry", entry_path)',
        'mod = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(mod)',
        '',
        'def make_xpi(dest, manifest):',
        '    os.makedirs(os.path.dirname(dest), exist_ok=True)',
        '    with zipfile.ZipFile(dest, "w") as z:',
        '        z.writestr("manifest.json", json.dumps(manifest))',
        '',
        '# 1. Clean profile -> empty hazards',
        'clean = os.path.join(root, "clean")',
        'os.makedirs(clean)',
        'res_clean = mod.inspect_profile_stealth_hazards(clean)',
        'assert res_clean == {"version": 1, "extensions": [], "userJsPrefs": [], "camoucatPrefs": [], "identityNotes": []}, res_clean',
        '',
        '# 2. Missing/corrupt profile -> never raises',
        'corrupt = os.path.join(root, "corrupt")',
        'os.makedirs(corrupt)',
        'with open(os.path.join(corrupt, "extensions.json"), "w", encoding="utf-8") as f:',
        '    f.write("{not-json")',
        'with open(os.path.join(corrupt, ".camoufox-identity.json"), "w", encoding="utf-8") as f:',
        '    f.write("[bad")',
        'with open(os.path.join(corrupt, "user.js"), "wb") as f:',
        '    f.write(b"\\xff\\xfeinvalid")',
        'res_corrupt = mod.inspect_profile_stealth_hazards(corrupt)',
        'assert res_corrupt["version"] == 1',
        'assert res_corrupt["extensions"] == []',
        'res_missing = mod.inspect_profile_stealth_hazards(os.path.join(root, "does-not-exist"))',
        'assert res_missing["version"] == 1',
        '',
        '# 3. Dirty profile with MAIN-world XPI, inactive XPI, builtin addon, webRequestBlocking+scripting, user.js, prefs.js, identity drift',
        'dirty = os.path.join(root, "dirty")',
        'ext_dir = os.path.join(dirty, "extensions")',
        'main_xpi = os.path.join(ext_dir, "main@test.xpi")',
        'inactive_xpi = os.path.join(ext_dir, "inactive@test.xpi")',
        'wrb_xpi = os.path.join(ext_dir, "wrb@test.xpi")',
        'builtin_xpi = os.path.join(ext_dir, "builtin@test.xpi")',
        'make_xpi(main_xpi, {"name": "Main Ext", "version": "1.2", "content_scripts": [{"matches": ["<all_urls>"], "world": "MAIN"}]})',
        'make_xpi(inactive_xpi, {"name": "Inactive Ext", "version": "0.1", "content_scripts": [{"world": "MAIN"}]})',
        'make_xpi(wrb_xpi, {"name": "Blocker", "version": "2.0", "permissions": ["scripting", "webRequestBlocking"]})',
        'make_xpi(builtin_xpi, {"name": "Builtin", "version": "1.0", "permissions": ["scripting"]})',
        'with open(os.path.join(dirty, "extensions.json"), "w", encoding="utf-8") as f:',
        '    json.dump({"addons": [',
        '        {"id": "main@test", "active": True, "type": "extension", "location": "app-profile", "path": main_xpi, "defaultLocale": {"name": "Main Ext"}, "version": "1.2"},',
        '        {"id": "inactive@test", "active": False, "type": "extension", "location": "app-profile", "path": inactive_xpi, "defaultLocale": {"name": "Inactive Ext"}, "version": "0.1"},',
        '        {"id": "wrb@test", "active": True, "type": "extension", "location": "app-profile", "path": wrb_xpi, "defaultLocale": {"name": "Blocker"}, "version": "2.0"},',
        '        {"id": "builtin@test", "active": True, "type": "extension", "location": "app-builtin", "path": builtin_xpi, "defaultLocale": {"name": "Builtin"}, "version": "1.0"},',
        '    ]}, f)',
        'with open(os.path.join(dirty, "user.js"), "w", encoding="utf-8") as f:',
        '    f.write(\'user_pref("network.http.max-connections", 48);\\n\')',
        '    f.write(\'user_pref("plugin.expose_full_path", true);\\n\')',
        '    f.write(\'user_pref("browser.startup.page", 3);\\n\')',
        'with open(os.path.join(dirty, "prefs.js"), "w", encoding="utf-8") as f:',
        '    f.write(\'user_pref("gfx.blacklist.webgpu", 4);\\n\')',
        '    f.write(\'user_pref("privacy.baselineFingerprintingProtection.overrides", "+SECRET_MARKER");\\n\')',
        '    f.write(\'user_pref("network.http.max-connections", 900);\\n\')',
        'with open(os.path.join(dirty, ".camoufox-identity.json"), "w", encoding="utf-8") as f:',
        '    json.dump({"version": 1, "engine": "camoufox", "fingerprint": {"navigator": {"userAgent": "Mozilla/5.0 Firefox/146.0", "doNotTrack": "1"}, "screen": {"width": 1920, "height": 1080}}}, f)',
        '',
        'exe_dir = os.path.join(root, "camoufox-bin")',
        'os.makedirs(exe_dir)',
        'with open(os.path.join(exe_dir, "application.ini"), "w", encoding="utf-8") as f:',
        '    f.write("[App]\\nVersion=156.0.1\\n")',
        'exe_path = os.path.join(exe_dir, "camoufox.exe")',
        '',
        'res = mod.inspect_profile_stealth_hazards(dirty, exe_path)',
        'ids = [e["id"] for e in res["extensions"]]',
        'assert ids == ["main@test", "wrb@test"], ids',
        'assert res["extensions"][0]["reasons"] == ["content_script_main_world"]',
        'assert res["extensions"][1]["reasons"] == ["permission_scripting", "permission_webRequestBlocking"]',
        'assert res["userJsPrefs"] == ["network.http.max-connections", "plugin.expose_full_path"], res["userJsPrefs"]',
        'assert res["camoucatPrefs"] == ["gfx.blacklist.webgpu", "privacy.baselineFingerprintingProtection.overrides"], res["camoucatPrefs"]',
        'assert "SECRET_MARKER" not in json.dumps(res)',
        'assert len(res["identityNotes"]) == 2, res["identityNotes"]',
        'assert any("doNotTrack" in n for n in res["identityNotes"])',
        'assert any("Firefox/146" in n and "Firefox/156" in n for n in res["identityNotes"])',
        '',
        '# Check _emit_stealth_hazards_safely emits ONLY JSON line for clean profile (no warning lines)',
        'lines = []',
        'import io, contextlib',
        'buf = io.StringIO()',
        'with contextlib.redirect_stderr(buf):',
        '    mod._emit_stealth_hazards_safely({"PLAYWRIGHT_MCP_USER_DATA_DIR": clean}, log=lines.append)',
        'assert lines == [], lines',
        'assert buf.getvalue().strip().startswith("[camoufox-stealth-hazards] ")',
        'assert json.loads(buf.getvalue().strip()[len("[camoufox-stealth-hazards] "):]) == res_clean',
        '',
        'print("OK")',
        '',
      ].join('\n'),
    );
    const run = spawnSync(python, ['-I', script, entryPath, root], { encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('OK');
  });

  it('applies humanize default true, respects false/invalid, and preserves explicit user camoufoxOptions.humanize', () => {
    const root = tempRoot('humanize-py-');
    const script = path.join(root, 'test_humanize.py');
    writeFileSync(
      script,
      [
        'import importlib.util, json, os, sys',
        'entry_path = sys.argv[1]',
        'root = sys.argv[2]',
        'spec = importlib.util.spec_from_file_location("camoufox_entry", entry_path)',
        'mod = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(mod)',
        '',
        'def run_case(name, env_val, user_cfg=None):',
        '    data_dir = os.path.join(root, name, "data")',
        '    profile_dir = os.path.join(root, name, "profile")',
        '    os.makedirs(data_dir, exist_ok=True)',
        '    os.makedirs(profile_dir, exist_ok=True)',
        '    env = {"CLAUDE_PLUGIN_DATA": data_dir, "PLAYWRIGHT_MCP_USER_DATA_DIR": profile_dir}',
        '    if env_val is not None:',
        '        env["CLOAK_PLAYWRIGHT_MCP_HUMANIZE"] = env_val',
        '    if user_cfg is not None:',
        '        cfg_path = os.path.join(root, name, "user.json")',
        '        with open(cfg_path, "w", encoding="utf-8") as f:',
        '            json.dump(user_cfg, f)',
        '        env["CAMOUFOX_MCP_CONFIG"] = cfg_path',
        '    logs = []',
        '    res = mod.apply_humanize(env=env, log=logs.append)',
        '    written = None',
        '    if res.get("configFile"):',
        '        with open(res["configFile"], "r", encoding="utf-8") as f:',
        '            written = json.load(f)["browser"]["camoufoxOptions"]["humanize"]',
        '    return res, written, logs',
        '',
        '# unset/empty/placeholder -> True',
        'for label, val in [("unset", None), ("empty", ""), ("placeholder", "${user_config.humanize}"), ("true", "true"), ("one", "1")]:',
        '    res, written, logs = run_case(label, val)',
        '    assert res["applied"] is True and written is True and logs == [], (label, res, written, logs)',
        '',
        '# false/0 -> False',
        'for label, val in [("false", "false"), ("zero", "0")]:',
        '    res, written, logs = run_case(label, val)',
        '    assert res["applied"] is True and written is False and logs == [], (label, res, written, logs)',
        '',
        '# invalid -> True + 1 warning',
        'res, written, logs = run_case("invalid", "maybe")',
        'assert res["applied"] is True and written is True and len(logs) == 1, (res, written, logs)',
        '',
        '# explicit user float/bool preserved',
        'res_f, written_f, logs_f = run_case("user-float", "false", {"browser": {"camoufoxOptions": {"humanize": 1.2}}})',
        'assert res_f["applied"] is False and res_f["reason"] == "already-set" and res_f["value"] == 1.2 and written_f is None and logs_f == []',
        'res_b, written_b, logs_b = run_case("user-false", "true", {"browser": {"camoufoxOptions": {"humanize": False}}})',
        'assert res_b["applied"] is False and res_b["reason"] == "already-set" and res_b["value"] is False and written_b is None and logs_b == []',
        '',
        'print("OK")',
        '',
      ].join('\n'),
    );
    const run = spawnSync(python, ['-I', script, entryPath, root], { encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('OK');
  });
});

describe('broker.mjs stealthHazards status field (2.31.3)', () => {
  async function startFakeBroker(engineId: string, hazardsPayload: unknown) {
    const root = tempRoot(`broker-hazards-${engineId}-`);
    const pluginDir = path.join(root, 'plugin');
    const dataDir = path.join(root, 'data');
    cpSync(universalDir, pluginDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const stubLauncher = engineId === 'camoufox' ? 'launch-camoufox.mjs' : 'launch.mjs';
    const stubPath = path.join(pluginDir, stubLauncher);
    const stub = [
      'import readline from "node:readline";',
      ...(hazardsPayload === null
        ? []
        : [
            `process.stderr.write("[camoufox-stealth-hazards] " + ${JSON.stringify(JSON.stringify(hazardsPayload))} + "\\n");`,
          ]),
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1.0.0" } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\\n");',
      '  }',
      '});',
      '',
    ].join('\n');
    writeFileSync(stubPath, stub);
    if (process.platform !== 'win32') chmodSync(stubPath, 0o755);

    const child = spawn(process.execPath, [path.join(pluginDir, 'broker.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CLAUDE_PLUGIN_DATA: dataDir,
        STEALTH_ENGINE: engineId,
        STEALTH_PROFILE_ISOLATION: 'isolated',
        STEALTH_PROCESS_JOB: '0',
      },
      windowsHide: true,
    });
    activeProcesses.push(child);
    const rl = readline.createInterface({ input: child.stdout });
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    rl.on('line', (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg.id === 'number' && waiters.has(msg.id)) {
        const resolve = waiters.get(msg.id)!;
        waiters.delete(msg.id);
        resolve(msg);
      }
    });
    let nextId = 1;
    const request = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 10000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    const deadline = Date.now() + 5000;
    let payload: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      const statusRes = await request('tools/call', {
        name: 'browser_engine_status',
        arguments: {},
      });
      const content = (statusRes.result as { content: { text: string }[] }).content;
      payload = JSON.parse(content[0].text) as Record<string, unknown>;
      if (
        payload.backendState === 'running' &&
        (hazardsPayload === null || engineId !== 'camoufox' || payload.stealthHazards !== undefined)
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50)); // budget: poll broker until stub backend stderr is processed
    }
    return payload;
  }

  it('surfaces sanitized stealthHazards on camoufox and strips unexpected keys', async () => {
    const status = await startFakeBroker('camoufox', {
      version: 1,
      extensions: [
        {
          id: 'main@test',
          name: 'Main Ext',
          version: '1.0',
          reasons: ['content_script_main_world'],
          path: 'C:/secret/path.xpi',
        },
      ],
      userJsPrefs: ['plugin.expose_full_path'],
      camoucatPrefs: ['gfx.blacklist.webgpu'],
      identityNotes: ['Stored note'],
      extraSecret: 'must-be-dropped',
    });
    expect(status.stealthHazards).toEqual({
      version: 1,
      extensions: [
        {
          id: 'main@test',
          name: 'Main Ext',
          version: '1.0',
          reasons: ['content_script_main_world'],
        },
      ],
      userJsPrefs: ['plugin.expose_full_path'],
      camoucatPrefs: ['gfx.blacklist.webgpu'],
      identityNotes: ['Stored note'],
    });
    expect(JSON.stringify(status.stealthHazards)).not.toContain('C:/secret/path.xpi');
    expect(JSON.stringify(status.stealthHazards)).not.toContain('must-be-dropped');
  });

  it('omits stealthHazards for non-camoufox engines', async () => {
    const status = await startFakeBroker('cloak', {
      version: 1,
      extensions: [],
      userJsPrefs: [],
      camoucatPrefs: [],
      identityNotes: [],
    });
    expect('stealthHazards' in status).toBe(false);
  });
});
