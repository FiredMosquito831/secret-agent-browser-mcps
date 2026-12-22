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

  it('invalidates stale startupCache when overlay omni.ja stamp changes and stays safe otherwise (2.31.4)', () => {
    const root = tempRoot('startupcache-py-');
    const script = path.join(root, 'test_startupcache.py');
    writeFileSync(
      script,
      [
        'import importlib.util, json, os, shutil, sys',
        'entry_path = sys.argv[1]',
        'root = sys.argv[2]',
        'spec = importlib.util.spec_from_file_location("camoufox_entry", entry_path)',
        'mod = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(mod)',
        '',
        'def write_overlay(overlay_dir, fmt=3, size=68081266, mtime=1766300000000.0, patched=True):',
        '    os.makedirs(overlay_dir, exist_ok=True)',
        '    exe = os.path.join(overlay_dir, "camoufox.exe")',
        '    with open(exe, "wb") as f:',
        '        f.write(b"MZ")',
        '    marker = {',
        '        "version": 1,',
        '        "pluginOverlayFormat": fmt,',
        '        "files": [{"name": "omni.ja", "size": size, "mtimeMs": mtime, "link": False, "patched": patched}],',
        '    }',
        '    with open(os.path.join(overlay_dir, "overlay.json"), "w", encoding="utf-8") as f:',
        '        json.dump(marker, f)',
        '    return exe',
        '',
        'def make_cache(profile_dir, marker_text="stale"):',
        '    cache_dir = os.path.join(profile_dir, "startupCache")',
        '    os.makedirs(cache_dir, exist_ok=True)',
        '    with open(os.path.join(cache_dir, "scriptCache.bin"), "w", encoding="utf-8") as f:',
        '        f.write(marker_text)',
        '    return cache_dir',
        '',
        '# a) Missing stamp + existing startupCache/ + overlay.json -> purge & write stamp',
        'p1 = os.path.join(root, "p1")',
        'ov1 = os.path.join(root, "ov1")',
        'c1 = make_cache(p1)',
        'exe1 = write_overlay(ov1, fmt=3, size=68081266, mtime=1000.5, patched=True)',
        'logs = []',
        'r1 = mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p1, "CAMOUFOX_EXECUTABLE_PATH": exe1}, log=logs.append)',
        'assert r1 == {"purged": True, "reason": "purged", "stamp": "3:68081266:1000.5:True"}, r1',
        'assert not os.path.exists(c1)',
        'stamp1 = os.path.join(p1, mod.OMNI_CACHE_STAMP_NAME)',
        'assert open(stamp1, "r", encoding="utf-8").read().strip() == "3:68081266:1000.5:True"',
        'assert len(logs) == 1 and "purged stale startupCache" in logs[0], logs',
        '',
        '# b) Matching stamp + existing startupCache/ -> untouched, zero logs',
        'c1_new = make_cache(p1, "fresh")',
        'logs = []',
        'r2 = mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p1, "CAMOUFOX_EXECUTABLE_PATH": exe1}, log=logs.append)',
        'assert r2 == {"purged": False, "reason": "current", "stamp": "3:68081266:1000.5:True"}, r2',
        'assert os.path.exists(c1_new) and logs == [], logs',
        '',
        '# c) Changed pluginOverlayFormat, size, mtimeMs, or patched -> purge & update stamp',
        'for label, kwargs in [',
        '    ("fmt", {"fmt": 4, "size": 68081266, "mtime": 1000.5, "patched": True}),',
        '    ("size", {"fmt": 4, "size": 68081999, "mtime": 1000.5, "patched": True}),',
        '    ("mtime", {"fmt": 4, "size": 68081999, "mtime": 2000.0, "patched": True}),',
        '    ("patched", {"fmt": 4, "size": 68081999, "mtime": 2000.0, "patched": False}),',
        ']:',
        '    exe1 = write_overlay(ov1, **kwargs)',
        '    c_loop = make_cache(p1, label)',
        '    r_loop = mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p1, "CAMOUFOX_EXECUTABLE_PATH": exe1}, log=lambda _m: None)',
        "    expected_stamp = f\"{kwargs['fmt']}:{kwargs['size']}:{kwargs['mtime']}:{bool(kwargs['patched'])}\"",
        '    assert r_loop == {"purged": True, "reason": "purged", "stamp": expected_stamp}, (label, r_loop)',
        '    assert not os.path.exists(c_loop)',
        '    assert open(stamp1, "r", encoding="utf-8").read().strip() == expected_stamp',
        '',
        '# d) Stock build (no overlay.json) and corrupt overlay.json -> untouched, no stamp',
        'p_stock = os.path.join(root, "p_stock")',
        'stock_dir = os.path.join(root, "stock")',
        'os.makedirs(stock_dir, exist_ok=True)',
        'stock_exe = os.path.join(stock_dir, "camoufox.exe")',
        'open(stock_exe, "wb").close()',
        'c_stock = make_cache(p_stock)',
        'r_stock = mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p_stock, "CAMOUFOX_EXECUTABLE_PATH": stock_exe}, log=lambda _m: None)',
        'assert r_stock == {"purged": False, "reason": "no-overlay"}, r_stock',
        'assert os.path.exists(c_stock) and not os.path.exists(os.path.join(p_stock, mod.OMNI_CACHE_STAMP_NAME))',
        'with open(os.path.join(stock_dir, "overlay.json"), "w", encoding="utf-8") as f:',
        '    f.write("{broken")',
        'r_corrupt = mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p_stock, "CAMOUFOX_EXECUTABLE_PATH": stock_exe}, log=lambda _m: None)',
        'assert r_corrupt == {"purged": False, "reason": "no-overlay"}, r_corrupt',
        'assert os.path.exists(c_stock) and not os.path.exists(os.path.join(p_stock, mod.OMNI_CACHE_STAMP_NAME))',
        '',
        '# e) Missing/no profile dir, isolated, missing exe, missing omni.ja record -> safe no-ops',
        'assert mod.invalidate_stale_startup_cache({"CAMOUFOX_EXECUTABLE_PATH": exe1}) == {"purged": False, "reason": "no-profile"}',
        'assert mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p1, "PLAYWRIGHT_MCP_ISOLATED": "true", "CAMOUFOX_EXECUTABLE_PATH": exe1}) == {"purged": False, "reason": "no-profile"}',
        'assert mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": os.path.join(root, "nonexistent"), "CAMOUFOX_EXECUTABLE_PATH": exe1}) == {"purged": False, "reason": "no-profile"}',
        'assert mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p1}) == {"purged": False, "reason": "no-executable"}',
        'ov_no_omni = os.path.join(root, "ov_no_omni")',
        'os.makedirs(ov_no_omni)',
        'exe_no_omni = os.path.join(ov_no_omni, "camoufox.exe")',
        'open(exe_no_omni, "wb").close()',
        'with open(os.path.join(ov_no_omni, "overlay.json"), "w", encoding="utf-8") as f:',
        '    json.dump({"version": 1, "pluginOverlayFormat": 3, "files": []}, f)',
        'assert mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p1, "CAMOUFOX_EXECUTABLE_PATH": exe_no_omni}) == {"purged": False, "reason": "no-omni"}',
        '',
        '# f) Unremovable startupCache error -> never raises, does NOT write new stamp so next launch retries',
        'p_err = os.path.join(root, "p_err")',
        'c_err = make_cache(p_err)',
        'orig_rmtree = shutil.rmtree',
        'def fail_rmtree(_path, ignore_errors=False):',
        '    raise PermissionError("file in use")',
        'shutil.rmtree = fail_rmtree',
        'logs = []',
        'try:',
        '    r_err = mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p_err, "CAMOUFOX_EXECUTABLE_PATH": exe1}, log=logs.append)',
        'finally:',
        '    shutil.rmtree = orig_rmtree',
        'assert r_err["purged"] is False and r_err["reason"] == "error", r_err',
        'assert os.path.exists(c_err)',
        'assert not os.path.exists(os.path.join(p_err, mod.OMNI_CACHE_STAMP_NAME))',
        'assert len(logs) == 1',
        '',
        '# Also parent.lock held -> profile-locked, does NOT purge or write stamp',
        'orig_locked = mod._profile_parent_lock_held',
        'mod._profile_parent_lock_held = lambda _p: True',
        'try:',
        '    r_lock = mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p_err, "CAMOUFOX_EXECUTABLE_PATH": exe1}, log=lambda _m: None)',
        'finally:',
        '    mod._profile_parent_lock_held = orig_locked',
        'assert r_lock == {"purged": False, "reason": "profile-locked"}, r_lock',
        'assert os.path.exists(c_err) and not os.path.exists(os.path.join(p_err, mod.OMNI_CACHE_STAMP_NAME))',
        '',
        '# Next launch after lock clears succeeds and writes stamp',
        'r_retry = mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p_err, "CAMOUFOX_EXECUTABLE_PATH": exe1}, log=lambda _m: None)',
        'assert r_retry["purged"] is True and r_retry["reason"] == "purged", r_retry',
        'assert not os.path.exists(c_err) and os.path.exists(os.path.join(p_err, mod.OMNI_CACHE_STAMP_NAME))',
        '',
        '# g) Fresh profile without startupCache/ -> writes stamp, returns no-cache',
        'p_new = os.path.join(root, "p_new")',
        'os.makedirs(p_new)',
        'r_new = mod.invalidate_stale_startup_cache({"PLAYWRIGHT_MCP_USER_DATA_DIR": p_new, "CAMOUFOX_EXECUTABLE_PATH": exe1}, log=lambda _m: None)',
        'assert r_new == {"purged": False, "reason": "no-cache", "stamp": "4:68081999:2000.0:False"}, r_new',
        'assert os.path.exists(os.path.join(p_new, mod.OMNI_CACHE_STAMP_NAME))',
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

  it('merges all 5 camoufox_entry config helpers in 1 read/write pass with _v2 pref and is_isolated guards (2.31.8)', () => {
    const root = tempRoot('entry-single-pass-');
    const script = path.join(root, 'test_single_pass.py');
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
        '# 1. SESSION_RESTORE_DEFAULT_PREFS uses Firefox 128+/156 _v2 pref name',
        'assert "privacy.clearOnShutdown_v2.openWindows" in mod.SESSION_RESTORE_DEFAULT_PREFS',
        'assert mod.SESSION_RESTORE_DEFAULT_PREFS["privacy.clearOnShutdown_v2.openWindows"] is False',
        'assert "privacy.clearOnShutdown.openWindows" not in mod.SESSION_RESTORE_DEFAULT_PREFS',
        '',
        '# 2. Single-pass merge across all 5 helpers: 1 read, 1 write, all keys preserved',
        'data_dir = os.path.join(root, "data")',
        'profile_dir = os.path.join(root, "profile")',
        'os.makedirs(data_dir, exist_ok=True)',
        'os.makedirs(profile_dir, exist_ok=True)',
        'with open(os.path.join(profile_dir, "prefs.js"), "w", encoding="utf-8") as f:',
        '    f.write(\'user_pref("browser.startup.page", 3);\\n\')',
        'user_cfg_path = os.path.join(root, "user.json")',
        'user_cfg = {',
        '    "customTopLevel": {"keep": True},',
        '    "browser": {',
        '        "launchOptions": {"args": ["--user-arg"]},',
        '        "camoufoxOptions": {',
        '            "executable_path": "C:/bypass/camoufox.exe",',
        '            "customOption": 42,',
        '            "firefox_user_prefs": {"user.custom.pref": "kept"},',
        '        },',
        '    },',
        '}',
        'with open(user_cfg_path, "w", encoding="utf-8") as f:',
        '    json.dump(user_cfg, f, indent=2)',
        'with open(user_cfg_path, "rb") as f:',
        '    user_bytes_before = f.read()',
        '',
        'reads = []',
        'writes = []',
        'orig_usable = mod.usable_json_config',
        'orig_write = mod._write_config_file',
        'def count_usable(p):',
        '    reads.append(p)',
        '    return orig_usable(p)',
        'def count_write(p, cfg):',
        '    writes.append((p, json.loads(json.dumps(cfg))))',
        '    return orig_write(p, cfg)',
        'mod.usable_json_config = count_usable',
        'mod._write_config_file = count_write',
        'orig_platform = mod.sys.platform',
        'orig_ensure = mod.ensure_identity',
        'fake_fp = {"navigator": {"userAgent": "Mozilla/5.0 Firefox/156.0"}, "screen": {"width": 1920, "height": 1080}}',
        'mod.ensure_identity = lambda *a, **k: (fake_fp, "windows", "2026-12-22T00:00:00Z")',
        'mod.sys.platform = "win32"',
        'env = {',
        '    "CLAUDE_PLUGIN_DATA": data_dir,',
        '    "PLAYWRIGHT_MCP_USER_DATA_DIR": profile_dir,',
        '    "CAMOUFOX_MCP_CONFIG": user_cfg_path,',
        '    "STEALTH_IDENTITY_MODE": "profile",',
        '    "STEALTH_CAMOUFOX_OVERLAY_STATE": "applied",',
        '    "STEALTH_PASSWORD_MANAGER_STATE": "overlay",',
        '}',
        'try:',
        '    ctx = mod._begin_launch_config(env)',
        '    try:',
        '        r1 = mod.apply_identity(env=env, log=lambda m: None, _ctx=ctx)',
        '        r2 = mod.apply_password_manager(env=env, log=lambda m: None, _ctx=ctx)',
        '        r3 = mod.apply_session_restore_defaults(env=env, log=lambda m: None, _ctx=ctx)',
        '        r4 = mod.apply_windows_no_launcher(env=env, log=lambda m: None, _ctx=ctx)',
        '        r5 = mod.apply_humanize(env=env, log=lambda m: None, _ctx=ctx)',
        '        flushed = mod._flush_launch_config(log=lambda m: None)',
        '    finally:',
        '        mod._end_launch_config()',
        'finally:',
        '    mod.usable_json_config = orig_usable',
        '    mod._write_config_file = orig_write',
        '    mod.sys.platform = orig_platform',
        '    mod.ensure_identity = orig_ensure',
        '',
        'assert all(r["applied"] is True for r in (r1, r2, r3, r4, r5)), (r1, r2, r3, r4, r5)',
        'assert flushed["written"] is True and flushed["writes"] == 1, flushed',
        'assert len(reads) == 1, f"expected 1 user config read, got {len(reads)}: {reads}"',
        'assert len(writes) == 1, f"expected 1 config write, got {len(writes)}"',
        'with open(user_cfg_path, "rb") as f:',
        '    assert f.read() == user_bytes_before',
        'written_path, merged = writes[0]',
        'assert env["CAMOUFOX_MCP_CONFIG"] == written_path',
        'assert merged["customTopLevel"] == {"keep": True}',
        'assert merged["browser"]["launchOptions"]["args"] == ["--user-arg", "-no-launcher"]',
        'opts = merged["browser"]["camoufoxOptions"]',
        'assert "executable_path" not in opts',
        'assert opts["customOption"] == 42',
        'assert opts["fingerprint"] == fake_fp',
        'assert opts["os"] == "windows"',
        'assert opts["humanize"] is True',
        'prefs = opts["firefox_user_prefs"]',
        'assert prefs["user.custom.pref"] == "kept"',
        'assert prefs["signon.rememberSignons"] is True',
        'assert prefs["privacy.clearOnShutdown_v2.formdata"] is False',
        'assert prefs["privacy.clearOnShutdown_v2.openWindows"] is False',
        'assert prefs["browser.sessionstore.restore_on_demand"] is True',
        '',
        '# 3. is_isolated cleanly no-ops session restore, startupCache, sentinel, and stealth hazards',
        'iso_profile = os.path.join(root, "iso-profile")',
        'os.makedirs(os.path.join(iso_profile, "startupCache"), exist_ok=True)',
        'with open(os.path.join(iso_profile, "prefs.js"), "w", encoding="utf-8") as f:',
        '    f.write(\'user_pref("browser.startup.page", 3);\\n\')',
        'sentinel = os.path.join(iso_profile, mod.NEW_WINDOW_SENTINEL_NAME)',
        'with open(sentinel, "w", encoding="utf-8") as f:',
        '    f.write("1\\n")',
        'ov_dir = os.path.join(root, "iso-overlay")',
        'os.makedirs(ov_dir, exist_ok=True)',
        'exe = os.path.join(ov_dir, "camoufox.exe")',
        'with open(exe, "wb") as f:',
        '    f.write(b"MZ")',
        'with open(os.path.join(ov_dir, "overlay.json"), "w", encoding="utf-8") as f:',
        '    json.dump({"version": 1, "pluginOverlayFormat": 4, "files": [{"name": "omni.ja", "size": 1, "mtimeMs": 1.0, "patched": True}]}, f)',
        'with open(os.path.join(iso_profile, "user.js"), "w", encoding="utf-8") as f:',
        '    f.write(\'user_pref("network.http.max-connections", 48);\\n\')',
        'iso_env = {',
        '    "CLAUDE_PLUGIN_DATA": data_dir,',
        '    "PLAYWRIGHT_MCP_USER_DATA_DIR": iso_profile,',
        '    "PLAYWRIGHT_MCP_ISOLATED": "true",',
        '    "CAMOUFOX_EXECUTABLE_PATH": exe,',
        '}',
        'assert mod.apply_session_restore_defaults(env=iso_env) == {"applied": False, "reason": "isolated"}',
        'assert mod.invalidate_stale_startup_cache(env=iso_env) == {"purged": False, "reason": "no-profile"}',
        'assert mod.cleanup_stale_new_window_sentinel(env=iso_env) is False',
        'assert os.path.exists(sentinel)',
        'assert os.path.exists(os.path.join(iso_profile, "startupCache"))',
        'haz = mod.inspect_profile_stealth_hazards(iso_profile, exe, env=iso_env)',
        'assert haz == {"version": 1, "extensions": [], "userJsPrefs": [], "camoucatPrefs": [], "identityNotes": []}',
        '',
        '# 4. Zero writes when no helper marks dirty',
        'noop_writes = []',
        'mod._write_config_file = lambda p, c: noop_writes.append(p)',
        'noop_env = {"CLAUDE_PLUGIN_DATA": data_dir, "STEALTH_IDENTITY_MODE": "random"}',
        'ctx2 = mod._begin_launch_config(noop_env)',
        'try:',
        '    mod.apply_identity(env=noop_env, log=lambda m: None, _ctx=ctx2)',
        '    mod.apply_password_manager(env=noop_env, log=lambda m: None, _ctx=ctx2)',
        '    assert mod._flush_launch_config(log=lambda m: None)["written"] is False',
        'finally:',
        '    mod._end_launch_config()',
        '    mod._write_config_file = orig_write',
        'assert noop_writes == []',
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
