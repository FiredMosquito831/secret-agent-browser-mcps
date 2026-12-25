import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const bootstrapPath = path.join(repoRoot, 'shared', 'core', 'camoufox_bootstrap.py');
const entryPath = path.join(repoRoot, 'shared', 'core', 'camoufox_entry.py');
const brokerPath = path.join(repoRoot, 'shared', 'core', 'broker.mjs');
const overlayModuleUrl = pathToFileURL(
  path.join(repoRoot, 'shared', 'core', 'lib', 'camoufox-overlay.mjs'),
).href;
const python = process.platform === 'win32' ? 'python' : 'python3';

interface OverlayModule {
  OVERLAY_FORMAT: number;
  isPathInsideOverlayRoot(root: string, candidate: string): boolean;
  lockOverlayRoot(
    pluginDataDir: string,
    timeoutMs?: number,
    options?: {
      pidAlive?: (pid: number) => boolean;
      processKind?: (pid: number) => string | null;
      pollMs?: number;
    },
  ): Promise<() => void>;
}

const overlays = (await import(overlayModuleUrl)) as OverlayModule;

const tempRoots: string[] = [];

function tempRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function buildPatchedTargetRegistry(root: string): string {
  const srcOmni = path.join(root, 'src-omni.ja');
  const dstOmni = path.join(root, 'dst-omni.ja');
  const makeScript = path.join(root, 'make_omni.py');
  writeFileSync(
    makeScript,
    [
      'import sys, zipfile',
      'src = sys.argv[1]',
      'tr = (',
      '    "class TargetRegistry {\\n"',
      '    "  async _newPageInternal(browserContextId) {\\n"',
      '    "    const browserContext = this.browserContextForId(browserContextId);\\n"',
      '    "    const features = \\"chrome,dialog=no,all\\";\\n"',
      '    "    return Services.ww.openWindow(null, AppConstants.BROWSER_CHROME_URL, \\"_blank\\", features, null);\\n"',
      '    "  }\\n"',
      '    "}\\n"',
      ')',
      'with zipfile.ZipFile(src, "w", compression=zipfile.ZIP_DEFLATED) as z:',
      '    z.writestr("modules/juggler/TargetRegistry.js", tr)',
      '',
    ].join('\n'),
  );
  const made = spawnSync(python, ['-I', makeScript, srcOmni], { encoding: 'utf8' });
  expect(made.stderr).toBe('');
  expect(made.status).toBe(0);

  const patched = spawnSync(python, ['-I', bootstrapPath, 'patch-omni', srcOmni, dstOmni], {
    encoding: 'utf8',
  });
  expect(patched.stderr).toBe('');
  expect(patched.status).toBe(0);
  expect(JSON.parse(patched.stdout.trim())).toEqual({ patched: true, changed: 1 });

  const extractScript = path.join(root, 'extract_tr.py');
  writeFileSync(
    extractScript,
    [
      'import sys, zipfile',
      'with zipfile.ZipFile(sys.argv[1], "r") as z:',
      '    sys.stdout.write(z.read("modules/juggler/TargetRegistry.js").decode("utf-8"))',
      '',
    ].join('\n'),
  );
  const extracted = spawnSync(python, ['-I', extractScript, dstOmni], { encoding: 'utf8' });
  expect(extracted.stderr).toBe('');
  expect(extracted.status).toBe(0);
  return extracted.stdout;
}

function makeEmitter() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    addEventListener(event: string, fn: (...args: unknown[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    },
    removeEventListener(event: string, fn: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    },
    count(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

describe('TargetRegistry.js patch hardening (2.31.13, OVERLAY_FORMAT = 5)', () => {
  it('bumps OVERLAY_FORMAT to 5', () => {
    expect(overlays.OVERLAY_FORMAT).toBe(5);
  });

  it('cleans up TargetCreated/TabClose/unload/timer on every exit, checks usePrivateBrowsing, and removes orphan tabs', async () => {
    const root = tempRoot('target-registry-hardening-');
    const trSource = buildPatchedTargetRegistry(root);

    function runScenario(mode: 'targetCreated' | 'tabClose' | 'unload' | 'timeout' | 'noLinkedBrowser') {
      const removedTabs: unknown[] = [];
      let openWindowCalls = 0;
      const clearedTimers: number[] = [];
      const activeTimers = new Map<number, () => void>();
      let nextTimerId = 1;
      const delays: number[] = [];

      const existingBrowser = {
        focused: false,
        focus() {
          this.focused = true;
        },
      };
      const existingTab = { userContextId: 0, linkedBrowser: existingBrowser };
      const newBrowser = { focus() {} };
      const newTab = Object.assign(makeEmitter(), {
        userContextId: 0,
        closing: false,
        linkedBrowser: mode === 'noLinkedBrowser' ? null : newBrowser,
      });

      const win = Object.assign(makeEmitter(), {
        closed: false,
        browsingContext: { usePrivateBrowsing: false },
        toolbar: { visible: true },
        document: { documentElement: { getAttribute: () => '' } },
        gBrowser: {
          tabs: [existingTab],
          selectedTab: existingTab,
          selectedBrowser: { browsingContext: { usePrivateBrowsing: false } },
          addTab: () => {
            if (mode === 'tabClose') {
              queueMicrotask(() => newTab.emit('TabClose'));
            } else if (mode === 'unload') {
              queueMicrotask(() => win.emit('unload'));
            } else if (mode === 'timeout') {
              queueMicrotask(() => {
                for (const [, cb] of [...activeTimers]) {
                  cb();
                }
              });
            } else if (mode === 'targetCreated') {
              queueMicrotask(() => {
                instance._browserToTarget.set(newBrowser, {
                  id: () => 'target-42',
                  hasFailedToOverrideTimezone: async () => false,
                });
                instance.emit('TargetCreated');
              });
            }
            return newTab;
          },
          removeTab: (t: unknown) => removedTabs.push(t),
        },
      });

      const privateByBcWin = {
        closed: false,
        browsingContext: { usePrivateBrowsing: true },
        toolbar: { visible: true },
        document: { documentElement: { getAttribute: () => '' } },
        gBrowser: { tabs: [existingTab], selectedTab: existingTab },
      };
      const privateBySelectedBrowser = {
        closed: false,
        toolbar: { visible: true },
        document: { documentElement: { getAttribute: () => '' } },
        gBrowser: {
          tabs: [existingTab],
          selectedTab: existingTab,
          selectedBrowser: { browsingContext: { usePrivateBrowsing: true } },
        },
      };

      const makeEnum = (items: unknown[]) => {
        let i = 0;
        return {
          hasMoreElements: () => i < items.length,
          getNext: () => items[i++],
        };
      };

      const sandbox: Record<string, unknown> = {
        AppConstants: { BROWSER_CHROME_URL: 'chrome://browser/content/browser.xhtml' },
        Ci: { nsIFile: {} },
        Services: {
          dirsvc: { get: () => ({ append() {}, exists: () => false, remove() {} }) },
          wm: {
            getZOrderDOMWindowEnumerator: () => makeEnum([privateByBcWin, privateBySelectedBrowser, win]),
            getEnumerator: () => makeEnum([privateByBcWin, privateBySelectedBrowser, win]),
          },
          scriptSecurityManager: { getSystemPrincipal: () => ({}) },
          ww: {
            openWindow: () => {
              openWindowCalls += 1;
              return 'opened-new-window';
            },
          },
        },
        helper: {
          awaitEvent() {
            throw new Error('helper.awaitEvent must not be called');
          },
        },
        setTimeout: (fn: () => void, ms: number) => {
          const id = nextTimerId++;
          delays.push(ms);
          activeTimers.set(id, fn);
          return id;
        },
        clearTimeout: (id: number) => {
          clearedTimers.push(id);
          activeTimers.delete(id);
        },
      };
      const script = `${trSource}\nTargetRegistry.Events = { TargetCreated: 'TargetCreated' };\nTargetRegistry;`;
      const TargetRegistryCtor = vm.runInNewContext(script, sandbox) as new () => {
        _browserToTarget: Map<unknown, unknown>;
        browserContextForId(id: string): unknown;
        _newPageInternal(id: string): Promise<string>;
      } & ReturnType<typeof makeEmitter>;
      const instance = Object.assign(new TargetRegistryCtor(), makeEmitter(), {
        _browserToTarget: new Map<unknown, unknown>([[existingBrowser, { id: () => 'existing' }]]),
        browserContextForId: () => ({
          userContextId: 0,
          crossProcessCookie: { settings: {} },
        }),
      });
      return instance._newPageInternal('ctx').then((result) => ({
        result,
        openWindowCalls,
        removedTabs,
        delays,
        clearedTimers,
        targetCreatedListeners: instance.count('TargetCreated'),
        tabCloseListeners: newTab.count('TabClose'),
        unloadListeners: win.count('unload'),
        activeTimerCount: activeTimers.size,
      }));
    }

    const ok = await runScenario('targetCreated');
    expect(ok.result).toBe('target-42');
    expect(ok.openWindowCalls).toBe(0);
    expect(ok.removedTabs).toEqual([]);
    expect(ok.delays).toEqual([10000]);
    expect(ok.targetCreatedListeners).toBe(0);
    expect(ok.tabCloseListeners).toBe(0);
    expect(ok.unloadListeners).toBe(0);
    expect(ok.activeTimerCount).toBe(0);

    for (const abortMode of ['tabClose', 'unload', 'timeout'] as const) {
      const res = await runScenario(abortMode);
      expect({ mode: abortMode, result: res.result }).toEqual({
        mode: abortMode,
        result: 'opened-new-window',
      });
      expect({ mode: abortMode, openWindowCalls: res.openWindowCalls }).toEqual({
        mode: abortMode,
        openWindowCalls: 1,
      });
      expect({ mode: abortMode, removedCount: res.removedTabs.length }).toEqual({
        mode: abortMode,
        removedCount: 1,
      });
      expect({ mode: abortMode, delays: res.delays }).toEqual({
        mode: abortMode,
        delays: [10000],
      });
      expect({
        mode: abortMode,
        targetCreatedListeners: res.targetCreatedListeners,
        tabCloseListeners: res.tabCloseListeners,
        unloadListeners: res.unloadListeners,
        activeTimerCount: res.activeTimerCount,
      }).toEqual({
        mode: abortMode,
        targetCreatedListeners: 0,
        tabCloseListeners: 0,
        unloadListeners: 0,
        activeTimerCount: 0,
      });
    }

    const noBrowser = await runScenario('noLinkedBrowser');
    expect(noBrowser.result).toBe('opened-new-window');
    expect(noBrowser.openWindowCalls).toBe(1);
    expect(noBrowser.removedTabs).toHaveLength(1);
  });
});

describe('broker.mjs shutdown and copyWaitQueue race guards (2.31.13)', () => {
  const brokerSrc = readFileSync(brokerPath, 'utf8');

  it('stops a running child inside beginShutdown even when copyInFlight is non-null', () => {
    const start = brokerSrc.indexOf('function stopBackendThenShutdown()');
    const end = brokerSrc.indexOf('\n// An initialize request states', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const snippet = brokerSrc.slice(start, end);

    expect(snippet).toContain('copyInFlight.finally(() => stopBackendThenShutdown())');

    let stdinEnded = 0;
    let killed = 0;
    let swept = 0;
    let resolveCopy!: () => void;
    const copyPromise = new Promise<void>((resolve) => {
      resolveCopy = resolve;
    });
    const fakeChild = { pid: 4242, exitCode: null, signalCode: null, stdin: { end: () => stdinEnded++ } };
    const sandbox = {
      state: { shuttingDown: false, child: fakeChild },
      copyInFlight: copyPromise,
      SHUTDOWN_GRACE_MS: 5,
      stopBrowserWatch: () => {},
      cancelRetireOnClose: () => {},
      clearAllStartupTimers: () => {},
      log: () => {},
      killBackendTree: () => killed++,
      sweepThenCompleteShutdown: () => swept++,
      setTimeout,
    };
    const beginShutdown = vm.runInNewContext(`${snippet}\nbeginShutdown;`, sandbox) as () => void;
    beginShutdown();
    expect(sandbox.state.shuttingDown).toBe(true);
    expect(stdinEnded).toBe(0);
    return new Promise<void>((resolve) => {
      resolveCopy();
      setTimeout(() => {
        expect(stdinEnded).toBe(1);
        expect(killed).toBe(1);
        expect(swept).toBe(1);
        resolve();
      }, 150);
    });
  });

  it('stops drainCopyWaitQueue on holdResolutionPending and fans out copy failures without retry storm', () => {
    const start = brokerSrc.indexOf('function drainCopyWaitQueue()');
    const end = brokerSrc.indexOf('\n// Start an async parallel copy', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const snippet = brokerSrc.slice(start, end);

    const processed: string[] = [];
    const toolErrors: Array<{ id: unknown; msg: string }> = [];
    const heldLists: Array<{ id: unknown }> = [];
    const sandbox = {
      copyWaitQueue: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_click' } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_snapshot' } }),
      ],
      copyInFlight: null,
      holdResolutionPending: false,
      holdState: { active: false },
      state: { shuttingDown: false },
      META_TOOL_NAMES: new Set(['browser_engine_status']),
      processClientLine: (line: string) => {
        processed.push(line);
        sandbox.holdResolutionPending = true;
      },
      sendToolError: (id: unknown, msg: string) => toolErrors.push({ id, msg }),
      sendHeldToolList: (id: unknown) => heldLists.push({ id }),
      holdToolError: (name: string) => `held:${name}`,
      pendingCopyToolError: (name: string) => `copy-err:${name}`,
    };

    const api = vm.runInNewContext(
      `${snippet}\n({ drainCopyWaitQueue, drainCopyWaitQueueAfterFailure });`,
      sandbox,
    ) as {
      drainCopyWaitQueue(): void;
      drainCopyWaitQueueAfterFailure(): void;
    };

    api.drainCopyWaitQueue();
    expect(processed).toHaveLength(1);
    expect(sandbox.copyWaitQueue).toHaveLength(1);

    sandbox.holdResolutionPending = false;
    processed.length = 0;
    sandbox.copyWaitQueue.push(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'browser_engine_status' },
      }),
    );
    api.drainCopyWaitQueueAfterFailure();
    expect(toolErrors).toEqual([{ id: 2, msg: 'copy-err:browser_snapshot' }]);
    expect(heldLists).toEqual([{ id: 3 }]);
    expect(processed).toHaveLength(1);
    expect(JSON.parse(processed[0]).id).toBe(4);
    expect(sandbox.copyWaitQueue).toHaveLength(0);

    // Ensure ensureBrowserSessionCopy does not drain when launch.queued === true
    // and processClientLine buffers instead of calling beginDeferredStartWithoutRoots.
    expect(brokerSrc).toContain('if (launch.queued === true) {\n          return;\n        }');
    expect(brokerSrc).toContain(
      'deferredStart.lines.push(line);\n    if (holdResolutionPending) {\n      return;\n    }',
    );
    expect(brokerSrc).toContain(
      'holdResolutionPending = false;\n        startBackendIfNeeded();\n        notifyToolsListChanged();\n        drainCopyWaitQueue();',
    );
  });
});

describe('camoufox-overlay.mjs lockOverlayRoot and isPathInsideOverlayRoot (2.31.13)', () => {
  it('reclaims recycled non-launcher PIDs immediately and ignores concurrent ENOENT races', async () => {
    const dataDir = tempRoot('overlay-lock-');
    const lockDir = path.join(dataDir, 'config', 'camoufox');
    mkdirSync(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, '.overlay-operation.json');
    writeFileSync(lockFile, JSON.stringify({ engine: 'camoufox', pid: 424242 }));

    const unlockRecycled = await overlays.lockOverlayRoot(dataDir, 200, {
      pidAlive: () => true,
      processKind: () => 'other',
      pollMs: 10,
    });
    expect(JSON.parse(readFileSync(lockFile, 'utf8')).pid).toBe(process.pid);
    unlockRecycled();
    expect(existsSync(lockFile)).toBe(false);

    // Simulate concurrent race: lock file vanishes while reading dead owner PID.
    writeFileSync(lockFile, JSON.stringify({ engine: 'camoufox', pid: 424243 }));
    const unlockRace = await overlays.lockOverlayRoot(dataDir, 200, {
      pidAlive: () => {
        rmSync(lockFile, { force: true });
        return false;
      },
      processKind: () => null,
      pollMs: 10,
    });
    unlockRace();
    expect(existsSync(lockFile)).toBe(false);

    // Live launcher PID must still fail closed with OverlayError('busy').
    writeFileSync(lockFile, JSON.stringify({ engine: 'camoufox', pid: 424244 }));
    await expect(
      overlays.lockOverlayRoot(dataDir, 30, {
        pidAlive: () => true,
        processKind: () => 'launcher',
        pollMs: 10,
      }),
    ).rejects.toMatchObject({ code: 'busy' });
  });

  it('handles drive-root and sibling-prefix containment cleanly via path.relative', () => {
    const cases: Array<[string, string, boolean]> =
      process.platform === 'win32'
        ? [
            ['C:\\', 'C:\\camoufox-overlay', true],
            ['C:\\', 'C:\\', false],
            ['C:\\', 'D:\\camoufox-overlay', false],
            ['C:\\root', 'C:\\root-other', false],
            ['C:\\root', 'C:\\root\\..foo', true],
          ]
        : [
            ['/', '/camoufox-overlay', true],
            ['/', '/', false],
            ['/root', '/root-other', false],
            ['/root', '/root/..foo', true],
          ];
    expect(cases.map(([root, candidate]) => overlays.isPathInsideOverlayRoot(root, candidate))).toEqual(
      cases.map(([, , expected]) => expected),
    );
  });
});

describe('camoufox_entry.py P3 hygiene (2.31.13)', () => {
  it('uses WeakKeyDictionary locks, cleans sentinel temp files, defers logs until flush, passes env=source, and locks empty browser_tabs(list)', () => {
    const root = tempRoot('camoufox-p3-hygiene-');
    const script = path.join(root, 'test_p3.py');
    writeFileSync(
      script,
      [
        'import asyncio, gc, importlib.util, os, sys, types, weakref',
        'from pathlib import Path',
        '',
        'entry_path = sys.argv[1]',
        'root = Path(sys.argv[2])',
        'spec = importlib.util.spec_from_file_location("camoufox_entry_test", entry_path)',
        'mod = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(mod)',
        '',
        '# 1. _NEW_PAGE_LOCKS is a WeakKeyDictionary and drops closed loops on GC.',
        'assert isinstance(mod._NEW_PAGE_LOCKS, weakref.WeakKeyDictionary)',
        'def use_temp_loop():',
        '    loop = asyncio.new_event_loop()',
        '    async def grab():',
        '        return mod._get_new_page_lock()',
        '    lock = loop.run_until_complete(grab())',
        '    assert len(mod._NEW_PAGE_LOCKS) >= 1',
        '    loop.close()',
        '    return weakref.ref(loop), weakref.ref(lock)',
        'loop_ref, lock_ref = use_temp_loop()',
        'gc.collect()',
        'assert loop_ref() is None',
        'assert lock_ref() is None',
        '',
        '# 2. _create_new_window_sentinel cleans up tmp_path if os.replace raises.',
        'sentinel_dir = root / "sentinel"',
        'sentinel_dir.mkdir()',
        'sentinel = sentinel_dir / ".juggler-open-new-window"',
        'orig_replace = os.replace',
        'def fail_replace(src, dst):',
        '    raise OSError("boom")',
        'os.replace = fail_replace',
        'try:',
        '    try:',
        '        mod._create_new_window_sentinel(str(sentinel))',
        '        assert False, "expected OSError"',
        '    except OSError:',
        '        pass',
        'finally:',
        '    os.replace = orig_replace',
        'assert list(sentinel_dir.iterdir()) == [], f"leftover temp files: {list(sentinel_dir.iterdir())}"',
        '',
        '# 3. Deferred logs emit only when flush() actually writes.',
        'profile_dir = root / "profile"',
        'profile_dir.mkdir()',
        '(profile_dir / "prefs.js").write_text("user_pref(\\"browser.startup.page\\", 3);\\n", encoding="utf-8")',
        'data_dir = root / "data"',
        'data_dir.mkdir()',
        'env = {',
        '    "CLAUDE_PLUGIN_DATA": str(data_dir),',
        '    "PLAYWRIGHT_MCP_USER_DATA_DIR": str(profile_dir),',
        '    "STEALTH_PASSWORD_MANAGER_STATE": "overlay",',
        '    "STEALTH_CAMOUFOX_OVERLAY_STATE": "applied",',
        '}',
        'logs = []',
        'ctx_fail = mod._LaunchConfigContext(env)',
        'r_pm = mod.apply_password_manager(env=env, log=logs.append, _ctx=ctx_fail)',
        'r_sr = mod.apply_session_restore_defaults(env=env, log=logs.append, _ctx=ctx_fail)',
        'assert r_pm["applied"] is True and r_sr["applied"] is True',
        'assert logs == [], f"logged before flush: {logs}"',
        'orig_write_cfg = mod._write_config_file',
        'mod._write_config_file = lambda target, cfg: (_ for _ in ()).throw(OSError("disk full"))',
        'try:',
        '    flushed_fail = ctx_fail.flush(log=logs.append)',
        'finally:',
        '    mod._write_config_file = orig_write_cfg',
        'assert flushed_fail["written"] is False',
        'assert all("merged the saved-login" not in m and "applied session-restore" not in m for m in logs), logs',
        '',
        'logs_ok = []',
        'ctx_ok = mod._LaunchConfigContext(env)',
        'mod.apply_password_manager(env=env, log=logs_ok.append, _ctx=ctx_ok)',
        'mod.apply_session_restore_defaults(env=env, log=logs_ok.append, _ctx=ctx_ok)',
        'assert logs_ok == []',
        'flushed_ok = ctx_ok.flush(log=logs_ok.append)',
        'assert flushed_ok["written"] is True',
        'assert any("merged the saved-login" in m for m in logs_ok), logs_ok',
        'assert any("applied session-restore" in m for m in logs_ok), logs_ok',
        '',
        '# 4. _emit_stealth_hazards_safely passes env=source consistently.',
        'seen = {}',
        'orig_inspect = mod.inspect_profile_stealth_hazards',
        'def spy_inspect(pdir, exe=None, env=None):',
        '    seen["env"] = env',
        '    return {"version": 1, "extensions": [], "userJsPrefs": [], "camoucatPrefs": [], "identityNotes": []}',
        'mod.inspect_profile_stealth_hazards = spy_inspect',
        'try:',
        '    mod._emit_stealth_hazards_safely(env=env, log=lambda m: None)',
        'finally:',
        '    mod.inspect_profile_stealth_hazards = orig_inspect',
        'assert seen["env"] is env',
        '',
        '# 5. browser_tabs(action="list") acquires _get_new_page_lock() when tabs are empty.',
        'pkg = types.ModuleType("camoufox_playwright_mcp")',
        'pkg.__path__ = []',
        'backend = types.ModuleType("camoufox_playwright_mcp.backend")',
        'backend.__path__ = []',
        'tools_mod = types.ModuleType("camoufox_playwright_mcp.backend.tools")',
        'tools_mod.__path__ = []',
        'tools_mod.IMPLEMENTED_TOOLS = []',
        'tabs_mod = types.ModuleType("camoufox_playwright_mcp.backend.tools.tabs")',
        'tool_mod = types.ModuleType("camoufox_playwright_mcp.backend.tool")',
        'tool_mod.param = lambda *a, **k: None',
        'lock_events = []',
        'async def fake_handle_tabs(context, params, response):',
        '    lock_events.append(mod._get_new_page_lock().locked())',
        'tabs_mod._handle_tabs = fake_handle_tabs',
        'tabs_mod.tabs_tools = []',
        'for name, module in {',
        '    "camoufox_playwright_mcp": pkg,',
        '    "camoufox_playwright_mcp.backend": backend,',
        '    "camoufox_playwright_mcp.backend.tools": tools_mod,',
        '    "camoufox_playwright_mcp.backend.tools.tabs": tabs_mod,',
        '    "camoufox_playwright_mcp.backend.tool": tool_mod,',
        '}.items():',
        '    sys.modules[name] = module',
        'mod._patch_tabs_tool()',
        'class EmptyCtx:',
        '    tabs = []',
        'class NonEmptyCtx:',
        '    tabs = [object()]',
        'async def test_tabs_lock():',
        '    await tabs_mod._handle_tabs(EmptyCtx(), {"action": "list"}, None)',
        '    await tabs_mod._handle_tabs(NonEmptyCtx(), {"action": "list"}, None)',
        'asyncio.run(test_tabs_lock())',
        'assert lock_events == [True, False], lock_events',
        '',
      ].join('\n'),
    );

    const result = spawnSync(python, ['-I', script, entryPath, root], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stderr.trim()).toBe(
      '[camoufox-stealth-hazards] {"version":1,"extensions":[],"userJsPrefs":[],"camoucatPrefs":[],"identityNotes":[]}',
    );
    expect(readdirSync(path.join(root, 'sentinel'))).toEqual([]);
  });
});
