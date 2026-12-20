"""Behavioural tests for the parent-death watchdog in camoufox_entry.py (L4, #70).

Runs with a plain CPython 3 interpreter and no third-party package: the entry
point file is loaded by path (``python -I <file>``) and the suite is driven from
tests/unit/plugin-process-reaping.test.ts. The Windows-only ctypes helpers are
skipped on other platforms.

Usage:
  python -I tests/python/test_camoufox_parent_watchdog.py [--entry <camoufox_entry.py>]
"""

from __future__ import annotations

import importlib.util
import os
import pathlib
import subprocess
import sys
import time
import traceback

DEFAULT_ENTRY = (
    pathlib.Path(__file__).resolve().parent.parent.parent / 'plugins' / 'camoufox' / 'camoufox_entry.py'
)


def load_entry(path):
    spec = importlib.util.spec_from_file_location('camoufox_entry_watchdog_under_test', path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f'cannot load {path}')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeClock:
    def __init__(self):
        self.now = 100.0
        self.sleeps = []

    def clock(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


class FakeLoop:
    def __init__(self, fail=False):
        self.calls = []
        self.fail = fail

    def call_soon_threadsafe(self, fn, *args):
        if self.fail:
            raise RuntimeError('loop is closed')
        self.calls.append((fn, args))
        fn(*args)


class FakeServer:
    def __init__(self):
        self.triggers = 0

    def trigger_shutdown(self):
        self.triggers += 1


class Cases:
    def __init__(self, entry):
        self.entry = entry
        self.failures = []

    def check(self, name, fn):
        try:
            fn()
        except Exception:
            self.failures.append((name, traceback.format_exc()))
            print(f'FAIL {name}')
        else:
            print(f'PASS {name}')

    # --- launcher pid parsing ----------------------------------------------
    def test_launcher_pid(self):
        e = self.entry
        assert e.launcher_pid({'STEALTH_LAUNCHER_PID': ' 4321 '}) == 4321
        assert e.launcher_pid({'STEALTH_LAUNCHER_PID': '0'}) is None
        assert e.launcher_pid({'STEALTH_LAUNCHER_PID': '-5'}) is None
        assert e.launcher_pid({'STEALTH_LAUNCHER_PID': 'abc'}) is None
        assert e.launcher_pid({'STEALTH_LAUNCHER_PID': ''}) is None
        assert e.launcher_pid({}) is None
        assert e.launcher_pid({'STEALTH_LAUNCHER_PID': 99}) is None

    # --- the watchdog state machine -----------------------------------------
    def test_no_death_does_nothing(self):
        e = self.entry
        clock = FakeClock()
        calls = []
        watchdog = e.ParentWatchdog(
            [('venv shim', lambda: True), ('launcher', lambda: True)],
            interval_s=0.5,
            grace_s=1.0,
            server_state={'server': FakeServer(), 'loop': FakeLoop()},
            log=lambda _m: None,
            sleep=clock.sleep,
            exit_fn=lambda code: calls.append(code),
            clock=clock.clock,
        )
        assert watchdog.poll_once() is False
        assert calls == []
        assert clock.sleeps == []

    def test_death_schedules_shutdown_and_exits_hard_after_grace(self):
        e = self.entry
        clock = FakeClock()
        loop = FakeLoop()
        server = FakeServer()
        exits = []
        logs = []
        states = {'shim': True, 'launcher': False}
        watchdog = e.ParentWatchdog(
            [('venv shim', lambda: states['shim']), ('launcher', lambda: states['launcher'])],
            grace_s=0.3,
            server_state={'server': server, 'loop': loop},
            log=logs.append,
            sleep=clock.sleep,
            exit_fn=exits.append,
            clock=clock.clock,
        )
        assert watchdog.poll_once() is True
        assert loop.calls == [(server.trigger_shutdown, ())]
        assert server.triggers == 1
        assert exits == [1]
        # Bounded: the wait never exceeds grace_s (clock advanced by 0.05 sleeps).
        assert clock.now <= 100.0 + 0.3 + 0.05 + 1e-9
        assert any('launcher' in line and 'gone' in line for line in logs)
        assert any('exiting the worker hard' in line for line in logs)

    def test_loop_appearing_during_grace_is_scheduled_once(self):
        e = self.entry
        clock = FakeClock()
        loop = FakeLoop()
        server = FakeServer()
        state = {'server': server, 'loop': None}
        exits = []

        def fake_sleep(seconds):
            clock.sleep(seconds)
            if state['loop'] is None and clock.now >= 100.1:
                state['loop'] = loop

        watchdog = e.ParentWatchdog(
            [('launcher', lambda: False)],
            grace_s=0.25,
            server_state=state,
            log=lambda _m: None,
            sleep=fake_sleep,
            exit_fn=exits.append,
            clock=clock.clock,
        )
        assert watchdog.poll_once() is True
        assert loop.calls == [(server.trigger_shutdown, ())]
        assert exits == [1]

    def test_closed_loop_does_not_stop_the_hard_exit(self):
        e = self.entry
        clock = FakeClock()
        loop = FakeLoop(fail=True)
        exits = []
        watchdog = e.ParentWatchdog(
            [('launcher', lambda: False)],
            grace_s=0.15,
            server_state={'server': FakeServer(), 'loop': loop},
            log=lambda _m: None,
            sleep=clock.sleep,
            exit_fn=exits.append,
            clock=clock.clock,
        )
        assert watchdog.poll_once() is True
        assert exits == [1]
        assert clock.now <= 100.0 + 0.15 + 0.05 + 1e-9

    def test_raising_probe_counts_as_alive(self):
        e = self.entry

        def boom():
            raise OSError('probe failed')

        clock = FakeClock()
        exits = []
        watchdog = e.ParentWatchdog(
            [('shim', boom)],
            grace_s=0.1,
            server_state={},
            log=lambda _m: None,
            sleep=clock.sleep,
            exit_fn=exits.append,
            clock=clock.clock,
        )
        assert watchdog.poll_once() is False
        assert exits == []

    def test_missing_server_still_exits_after_grace(self):
        e = self.entry
        clock = FakeClock()
        exits = []
        watchdog = e.ParentWatchdog(
            [('shim', lambda: False)],
            grace_s=0.1,
            server_state={'server': None, 'loop': None},
            log=lambda _m: None,
            sleep=clock.sleep,
            exit_fn=exits.append,
            clock=clock.clock,
        )
        assert watchdog.poll_once() is True
        assert exits == [1]

    def test_hook_captures_the_server_and_loop(self):
        """The class-level hook stores the server object and the running loop.

        A minimal fake wrapper package stands in for camoufox_playwright_mcp:
        the entry's hook only needs PlaywrightMCPServer.run_async.
        """
        import types

        e = self.entry
        saved_modules = {}
        for name in list(sys.modules):
            if name == 'camoufox_playwright_mcp' or name.startswith('camoufox_playwright_mcp.'):
                saved_modules[name] = sys.modules.pop(name)
        try:
            package = types.ModuleType('camoufox_playwright_mcp')
            package.__path__ = []
            mcp = types.ModuleType('camoufox_playwright_mcp.mcp')
            mcp.__path__ = []
            server_module = types.ModuleType('camoufox_playwright_mcp.mcp.server')

            class PlaywrightMCPServer:
                def __init__(self):
                    self.seen = None

                async def run_async(self):
                    import asyncio

                    self.seen = asyncio.get_running_loop()
                    return 'ran'

            server_module.PlaywrightMCPServer = PlaywrightMCPServer
            sys.modules['camoufox_playwright_mcp'] = package
            sys.modules['camoufox_playwright_mcp.mcp'] = mcp
            sys.modules['camoufox_playwright_mcp.mcp.server'] = server_module
            e._WATCHDOG_SERVER['server'] = None
            e._WATCHDOG_SERVER['loop'] = None
            assert e._hook_wrapper_server_state() is True
            import asyncio

            server = PlaywrightMCPServer()
            result = asyncio.run(server.run_async())
            assert result == 'ran'
            assert e._WATCHDOG_SERVER['server'] is server
            assert e._WATCHDOG_SERVER['loop'] is server.seen
        finally:
            for name in list(sys.modules):
                if name == 'camoufox_playwright_mcp' or name.startswith('camoufox_playwright_mcp.'):
                    sys.modules.pop(name, None)
            sys.modules.update(saved_modules)
            e._WATCHDOG_SERVER['server'] = None
            e._WATCHDOG_SERVER['loop'] = None

    # --- the Windows probes ---------------------------------------------------
    def test_windows_parent_pid_and_watches(self):
        if sys.platform != 'win32':
            print('SKIP windows probes (not Windows)')
            return
        e = self.entry
        parent = e.windows_parent_process_id()
        assert isinstance(parent, int) and parent > 0, parent
        assert parent != os.getpid()
        own = e.windows_process_watch('self', os.getpid())
        assert own is not None and own.alive() is True
        parent_watch = e.windows_process_watch('parent', parent)
        assert parent_watch is not None and parent_watch.alive() is True
        watches = e.watchdog_watches({'STEALTH_LAUNCHER_PID': str(parent + 999999)})
        labels = [label for label, _pid in watches]
        assert 'venv shim' in labels and 'launcher' in labels, labels
        # The launcher label is dropped when it names the same process as the parent.
        same = e.watchdog_watches({'STEALTH_LAUNCHER_PID': str(parent)})
        assert [label for label, _pid in same] == ['venv shim'], same
        assert e.watchdog_watches({'STEALTH_LAUNCHER_PID': 'nope'}) and e.launcher_pid({'STEALTH_LAUNCHER_PID': 'nope'}) is None
        # A real child process: alive, then dead after it exits.
        child = subprocess.Popen(
            [sys.executable, '-I', '-c', 'import time; time.sleep(30)'],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
        try:
            watch = e.windows_process_watch('child', child.pid)
            assert watch is not None and watch.alive() is True
            child.terminate()
            child.wait(timeout=10)
            deadline = time.monotonic() + 5
            while watch.alive() and time.monotonic() < deadline:
                time.sleep(0.05)
            assert watch.alive() is False
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=10)
        # A pid with no process reads as already gone.
        missing = e.windows_process_watch('missing', 99999999)
        assert missing is not None and missing.alive() is False

    def test_posix_has_no_watchdog(self):
        if sys.platform == 'win32':
            print('SKIP posix no-watchdog (Windows)')
            return
        e = self.entry
        assert e.watchdog_watches({}) == []
        assert e.windows_parent_process_id() is None
        assert e.start_parent_watchdog() is None


def main(argv):
    entry = DEFAULT_ENTRY
    if '--entry' in argv:
        entry = pathlib.Path(argv[argv.index('--entry') + 1])
    module = load_entry(entry)
    cases = Cases(module)
    names = [name for name in dir(cases) if name.startswith('test_')]
    for name in sorted(names):
        cases.check(name, getattr(cases, name))
    print(f'RESULT {len(names) - len(cases.failures)} passed, {len(cases.failures)} failed')
    for name, trace in cases.failures:
        print(f'--- {name}')
        print(trace)
    return 1 if cases.failures else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
