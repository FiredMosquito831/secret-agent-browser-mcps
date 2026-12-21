import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// Windows process reaping (2.29.0, #70), all six layers.
//
// L1: the broker's kill-on-close Job Object (a PowerShell helper assigns the
//     broker, then holds the handle until its stdin pipe closes).
// L2/L3: synchronous process-tree kills through taskkill /T /F with one bounded
//     retry, a launcher stdin relay with an idle reaper, and a tree kill on the
//     launcher's own exit.
// L4: the Python worker's parent-death watchdog (tests/python).
// L5: the idle reaper in the launcher (STEALTH_BACKEND_IDLE_MS).
// L6: the stale runtime-lease sweep.
//
// The live process tests spawn the real broker from a stub plugin tree with a
// fake launcher (a node script that spawns a worker like the Python worker);
// no browser, no provisioning, no network. PIDs are only ever signalled by the
// exact PID this file recorded, and every process it starts is waited for or
// killed in afterEach.

interface KillResult {
  ok: boolean;
  attempts: number;
  status: number | null;
  detail: string | null;
}

interface JobGuard {
  active: boolean;
  pid: number | null;
  reason: string | null;
  ready: Promise<{ ok: boolean; reason: string | null }>;
  sweep: (timeoutMs?: number) => Promise<{ ok: boolean; killed: number; reason: string | null }>;
  killTree: (pid: number) => Promise<{ ok: boolean; killed: number; reason: string | null }>;
  dispose: () => void;
}

interface ReapModule {
  BACKEND_IDLE_ENV: string;
  BACKEND_IDLE_DEFAULT_MS: number;
  PROCESS_JOB_ENV: string;
  JOB_GUARD_READY_TIMEOUT_MS: number;
  LAUNCHER_SHUTDOWN_GRACE_MS: number;
  jobGuardDisabled: (env: Record<string, string | undefined>) => boolean;
  jobGuardEncodedCommand: (ownerPid?: number) => string;
  createJobGuard: (options?: Record<string, unknown>) => JobGuard;
  resolveBackendIdleMs: (
    env: Record<string, string | undefined>,
    log?: (message: string) => void,
  ) => { ms: number; source: string; note: string | null };
  isClientActivityLine: (line: string) => boolean;
  createLineActivityScanner: (
    onActivity: () => void,
    maxBuffered?: number,
  ) => { push: (chunk: Buffer | string) => void; flush: () => void };
  signalExitCode: (signal: string | null) => number;
  killProcessTree: (pid: number, options?: Record<string, unknown>) => KillResult;
  superviseWindowsChild: (options: Record<string, unknown>) => {
    shutdown: (reason: string, exitCode?: number) => void;
    readonly shuttingDown: boolean;
  };
  isCamoufoxLauncherCommandLine: (line: string) => boolean;
  sweepStaleRuntimeLeases: (
    target: string,
    options?: Record<string, unknown>,
  ) => {
    removed: string[];
    killed: { name: string; pid: number }[];
    kept: string[];
    skipped: string[];
  };
  pidAlive: (pid: number) => boolean;
}

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const universalDir = path.join(repoRoot, 'plugins', 'cloakbrowser');
const reap = (await import(
  new URL('../../shared/core/lib/reap.mjs', import.meta.url).href
)) as unknown as ReapModule;

interface OverlayModule {
  overlayInUse: (
    target: string,
    pidAlive?: (pid: number) => boolean,
    processKind?: (pid: number) => string | null,
  ) => boolean;
}
const overlays = (await import(
  new URL('../../shared/core/lib/camoufox-overlay.mjs', import.meta.url).href
)) as unknown as OverlayModule;

const WINDOWS = process.platform === 'win32';
const tempRoots: string[] = [];
const trackedPids = new Set<number>();
const sessions: BrokerSession[] = [];

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killTracked(pid: number): void {
  if (!trackedPids.has(pid)) {
    return;
  }
  try {
    process.kill(pid);
  } catch {
    // Already gone.
  }
}

async function waitExit(pid: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (alive(pid) && Date.now() < deadline) {
    await sleep(50);
  }
  trackedPids.delete(pid);
}

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await session.close();
  }
  for (const pid of [...trackedPids]) {
    killTracked(pid);
    await waitExit(pid);
  }
  for (const root of tempRoots.splice(0)) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch {
        await sleep(100);
      }
    }
  }
});

function tempRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempRoots.push(root);
  return root;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(predicate: () => boolean, timeoutMs = 8000, everyMs = 50): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await sleep(everyMs);
  }
  return predicate();
}

// --- pure helpers ----------------------------------------------------------

describe('L5 idle resolution (STEALTH_BACKEND_IDLE_MS)', () => {
  it('defaults to 15 minutes and accepts 0 as disabled', () => {
    expect(reap.BACKEND_IDLE_ENV).toBe('STEALTH_BACKEND_IDLE_MS');
    expect(reap.BACKEND_IDLE_DEFAULT_MS).toBe(15 * 60 * 1000);
    expect(reap.resolveBackendIdleMs({})).toEqual({
      ms: 900000,
      source: 'default',
      note: null,
    });
    expect(reap.resolveBackendIdleMs({ STEALTH_BACKEND_IDLE_MS: '' })).toMatchObject({
      ms: 900000,
      source: 'default',
    });
    expect(reap.resolveBackendIdleMs({ STEALTH_BACKEND_IDLE_MS: '0' })).toEqual({
      ms: 0,
      source: 'env',
      note: null,
    });
    expect(reap.resolveBackendIdleMs({ STEALTH_BACKEND_IDLE_MS: ' 2500 ' })).toEqual({
      ms: 2500,
      source: 'env',
      note: null,
    });
  });

  it('takes the safe branch with one log line for an unusable value', () => {
    for (const bad of ['-1', 'abc', '1.5', '${user_config.idle}', '10s']) {
      const notes: string[] = [];
      const resolved = reap.resolveBackendIdleMs({ STEALTH_BACKEND_IDLE_MS: bad }, (message) =>
        notes.push(message),
      );
      expect(resolved.ms).toBe(900000);
      expect(resolved.source).toBe('default');
      expect(notes.length).toBe(1);
      expect(notes[0]).toContain('STEALTH_BACKEND_IDLE_MS');
      expect(resolved.note).toBe(notes[0]);
    }
  });
});

describe('L5 client activity classification', () => {
  it('counts client requests and notifications, not heartbeat responses or pings', () => {
    expect(reap.isClientActivityLine('{"jsonrpc":"2.0","id":1,"method":"tools/call"}')).toBe(true);
    expect(reap.isClientActivityLine('{"jsonrpc":"2.0","method":"notifications/initialized"}')).toBe(true);
    // The answer to the wrapper's 3 s heartbeat ping is a JSON-RPC response.
    expect(reap.isClientActivityLine('{"jsonrpc":"2.0","id":7,"result":{}}')).toBe(false);
    expect(reap.isClientActivityLine('{"jsonrpc":"2.0","id":2,"method":"ping"}')).toBe(false);
    expect(reap.isClientActivityLine('')).toBe(false);
    expect(reap.isClientActivityLine('   ')).toBe(false);
    // An unknown line is never evidence of idleness.
    expect(reap.isClientActivityLine('not json')).toBe(true);
    expect(reap.isClientActivityLine('[1,2]')).toBe(true);
  });

  it('splits lines across chunks and keeps multi-byte text intact', () => {
    let count = 0;
    const scanner = reap.createLineActivityScanner(() => {
      count += 1;
    });
    const line = Buffer.from('{"jsonrpc":"2.0","method":"tools/call","params":{"x":"é"}}\n', 'utf8');
    // Split inside the two-byte character.
    const split = line.indexOf(Buffer.from('é', 'utf8')) + 1;
    scanner.push(line.subarray(0, split));
    expect(count).toBe(0);
    scanner.push(line.subarray(split));
    expect(count).toBe(1);
    // A heartbeat answer split over chunks still counts as nothing.
    scanner.push('{"jsonrpc":"2.0","id":3,');
    scanner.push('"result":{}}\n');
    expect(count).toBe(1);
    scanner.push('{"jsonrpc":"2.0","method":"ping"}\n');
    expect(count).toBe(1);
    scanner.flush();
    expect(count).toBe(1);
  });

  it('counts an oversized line as activity once instead of buffering it forever', () => {
    let count = 0;
    const scanner = reap.createLineActivityScanner(() => {
      count += 1;
    }, 64);
    scanner.push('x'.repeat(200));
    expect(count).toBe(1);
    scanner.push('x'.repeat(200));
    expect(count).toBe(2);
  });

  it('maps a child signal to the 128 + signo exit code (Q19)', () => {
    expect(reap.signalExitCode(null)).toBe(128);
    expect(reap.signalExitCode('SIGTERM')).toBe(143);
    expect(reap.signalExitCode('SIGKILL')).toBe(137);
  });
});

describe('L2/L3 killProcessTree retry policy (Q18)', () => {
  it('succeeds on the first attempt', () => {
    const calls: string[][] = [];
    const result = reap.killProcessTree(1234, {
      platform: 'win32',
      spawnSync: (_cmd: string, args: string[]) => {
        calls.push(args);
        return { status: 0, stdout: '', stderr: '' };
      },
      isAlive: () => true,
      sleep: () => {},
      log: () => {},
    });
    expect(result).toEqual({ ok: true, attempts: 1, status: 0, detail: null });
    expect(calls).toEqual([['/PID', '1234', '/T', '/F']]);
  });

  it('treats an already-exited process as success, without a retry', () => {
    let runs = 0;
    const result = reap.killProcessTree(99, {
      platform: 'win32',
      spawnSync: () => {
        runs += 1;
        return { status: 128, stdout: '', stderr: 'ERROR: The process "99" not found.' };
      },
      isAlive: () => false,
      sleep: () => {},
      log: () => {},
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(1);
    expect(runs).toBe(1);
  });

  it('retries a failed kill exactly once, then reports honestly', () => {
    const logs: string[] = [];
    let runs = 0;
    let sleeps = 0;
    const result = reap.killProcessTree(4321, {
      platform: 'win32',
      spawnSync: () => {
        runs += 1;
        return { status: 1, stdout: '', stderr: 'Access is denied.' };
      },
      isAlive: () => true,
      sleep: () => {
        sleeps += 1;
      },
      log: (message: string) => logs.push(message),
    });
    expect(runs).toBe(2);
    expect(sleeps).toBe(1);
    expect(result).toMatchObject({ ok: false, attempts: 2, status: 1 });
    expect(result.detail).toContain('Access is denied');
    expect(logs.some((line) => line.includes('retrying once'))).toBe(true);
  });

  it('recovers when the retry succeeds', () => {
    let runs = 0;
    const result = reap.killProcessTree(77, {
      platform: 'win32',
      spawnSync: () => {
        runs += 1;
        return runs === 1 ? { status: 1, stdout: '', stderr: 'busy' } : { status: 0, stdout: '', stderr: '' };
      },
      isAlive: () => true,
      sleep: () => {},
      log: () => {},
    });
    expect(result).toEqual({ ok: true, attempts: 2, status: 0, detail: null });
  });

  it('never runs a third attempt', () => {
    let runs = 0;
    reap.killProcessTree(5, {
      platform: 'win32',
      spawnSync: () => {
        runs += 1;
        return { status: 1, stdout: '', stderr: 'no' };
      },
      isAlive: () => true,
      sleep: () => {},
      log: () => {},
    });
    expect(runs).toBe(2);
  });
});

describe('L6 stale runtime-lease sweep', () => {
  const lease = (dir: string, name: string, body: unknown): void => {
    writeFileSync(path.join(dir, name), `${JSON.stringify(body)}\n`);
  };
  const live = (pids: number[]) => (pid: number) => pids.includes(pid);

  function fixture(): string {
    const dir = tempRoot('reap-lease-');
    lease(dir, '.lease-100.json', { pid: 100, ppid: 500 });
    lease(dir, '.lease-101.json', { pid: 101, ppid: 501 });
    lease(dir, '.lease-102.json', { pid: 102, ppid: 502 });
    lease(dir, '.lease-103.json', { pid: 103, ppid: 503 });
    lease(dir, '.lease-104.json', { pid: 104, ppid: 504 });
    lease(dir, '.other.json', { pid: 1 });
    return dir;
  }

  it('removes dead leases, recycles unattributed ones and never touches a live session', () => {
    const dir = fixture();
    const killed: number[] = [];
    const infos: Record<number, { commandLine: string; parentPid: number } | null> = {
      // 101: the pid is alive but its command line is not a launcher: recycled pid.
      101: { commandLine: '"C:\\Program Files\\Google\\Chrome\\chrome.exe" --type=renderer', parentPid: 501 },
      // 102: live launcher whose parent (501... here 900) is alive: a legitimate session.
      102: { commandLine: 'node ...\\launch-camoufox.mjs', parentPid: 900 },
      // 103: live launcher whose parent 503 is gone: an orphan.
      103: { commandLine: 'node ...\\launch-camoufox.mjs', parentPid: 503 },
      // 104: unknown probe result: fail closed.
      104: null,
    };
    const result = reap.sweepStaleRuntimeLeases(dir, {
      platform: 'win32',
      isAlive: live([101, 102, 103, 104, 900]),
      processInfo: (pid: number) => infos[pid] ?? null,
      killTree: (pid: number) => {
        killed.push(pid);
        return { ok: true, attempts: 1, status: 0, detail: null };
      },
      log: () => {},
      selfPid: 999,
    });
    // 100 is dead: its lease is removed, nothing is killed for it.
    expect(result.removed).toContain('.lease-100.json');
    // 101: recycled pid, lease removed, process never signalled.
    expect(result.removed).toContain('.lease-101.json');
    // 102: parent 900 alive: kept, never signalled.
    expect(result.kept).toContain('.lease-102.json');
    // 103: orphaned launcher: signalled, lease removed.
    expect(killed).toEqual([103]);
    expect(result.killed).toEqual([{ name: '.lease-103.json', pid: 103 }]);
    expect(result.removed).toContain('.lease-103.json');
    // 104: unknown: skipped, kept on disk.
    expect(result.skipped).toContain('.lease-104.json');
    expect(existsSync(path.join(dir, '.lease-104.json'))).toBe(true);
    // The unrelated file is ignored.
    expect(existsSync(path.join(dir, '.other.json'))).toBe(true);
    expect(existsSync(path.join(dir, '.lease-100.json'))).toBe(false);
    expect(existsSync(path.join(dir, '.lease-102.json'))).toBe(true);
  });

  it('skips its own lease and does nothing on POSIX', () => {
    const dir = fixture();
    const killed: number[] = [];
    const own = reap.sweepStaleRuntimeLeases(dir, {
      platform: 'win32',
      isAlive: live([100, 102, 900]),
      processInfo: () => ({ commandLine: 'node launch-camoufox.mjs', parentPid: 900 }),
      killTree: (pid: number) => {
        killed.push(pid);
        return { ok: true, attempts: 1, status: 0, detail: null };
      },
      log: () => {},
      selfPid: 100,
    });
    expect(own.kept).toContain('.lease-100.json');
    expect(killed).not.toContain(100);
    const posix = reap.sweepStaleRuntimeLeases(dir, { platform: 'linux', log: () => {} });
    expect(posix).toEqual({ removed: [], killed: [], kept: [], skipped: [] });
    expect(reap.isCamoufoxLauncherCommandLine('node x launch-camoufox.mjs')).toBe(true);
    expect(reap.isCamoufoxLauncherCommandLine('node x launch.mjs')).toBe(false);
  });

  it('fails closed when the launcher pid has an inconsistent recorded parent', () => {
    const dir = tempRoot('reap-lease-');
    lease(dir, '.lease-200.json', { pid: 200, ppid: 800 });
    const killed: number[] = [];
    const result = reap.sweepStaleRuntimeLeases(dir, {
      platform: 'win32',
      isAlive: live([200, 800]),
      processInfo: () => ({ commandLine: 'node launch-camoufox.mjs', parentPid: 700 }),
      killTree: (pid: number) => {
        killed.push(pid);
        return { ok: true, attempts: 1, status: 0, detail: null };
      },
      log: () => {},
      selfPid: 1,
    });
    expect(killed).toEqual([]);
    expect(result.skipped).toContain('.lease-200.json');
  });

  it('does not remove the lease of an orphan when the kill fails', () => {
    const dir = tempRoot('reap-lease-');
    lease(dir, '.lease-300.json', { pid: 300, ppid: 600 });
    const result = reap.sweepStaleRuntimeLeases(dir, {
      platform: 'win32',
      isAlive: live([300]),
      processInfo: () => ({ commandLine: 'node launch-camoufox.mjs', parentPid: 600 }),
      killTree: () => ({ ok: false, attempts: 2, status: 1, detail: 'denied' }),
      log: () => {},
      selfPid: 1,
    });
    expect(result.killed).toEqual([]);
    expect(result.skipped).toContain('.lease-300.json');
    expect(existsSync(path.join(dir, '.lease-300.json'))).toBe(true);
  });

  it('removes recycled non-node leases with empty commandLine without killing and keeps empty node.exe fail-closed', () => {
    const dir = tempRoot('reap-lease-');
    lease(dir, '.lease-401.json', { pid: 401 });
    lease(dir, '.lease-402.json', { pid: 402 });
    const killed: number[] = [];
    const infos: Record<number, { commandLine: string; parentPid: number; name?: string }> = {
      401: { commandLine: '', parentPid: 1688, name: 'spoolsv.exe' },
      402: { commandLine: '', parentPid: 1688, name: 'node.exe' },
    };
    const result = reap.sweepStaleRuntimeLeases(dir, {
      platform: 'win32',
      isAlive: live([401, 402]),
      processInfo: (pid: number) => infos[pid] ?? null,
      killTree: (pid: number) => {
        killed.push(pid);
        return { ok: true, attempts: 1, status: 0, detail: null };
      },
      log: () => {},
      selfPid: 1,
    });
    expect(killed).toEqual([]);
    expect(result.removed).toEqual(['.lease-401.json']);
    expect(result.skipped).toEqual(['.lease-402.json']);
    expect(existsSync(path.join(dir, '.lease-401.json'))).toBe(false);
    expect(existsSync(path.join(dir, '.lease-402.json'))).toBe(true);
  });
});

// --- L3/L5 launcher supervision with fake streams ---------------------------

function fakeChild(): {
  child: { pid: number; stdin: PassThrough; stdout: PassThrough };
  written: Buffer[];
  relayed: Buffer[];
  ended: () => boolean;
  answer: (line: string) => void;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const written: Buffer[] = [];
  const relayed: Buffer[] = [];
  stdin.on('data', (chunk: Buffer) => written.push(Buffer.from(chunk)));
  stdout.on('data', (chunk: Buffer) => relayed.push(Buffer.from(chunk)));
  let ended = false;
  stdin.on('finish', () => {
    ended = true;
  });
  return {
    child: { pid: 4242, stdin, stdout },
    written,
    relayed,
    ended: () => ended,
    answer: (line: string) => stdout.write(line),
  };
}

describe('L3/L5 superviseWindowsChild', () => {
  it('relays stdin and stdout bytes exactly and ends the child stdin on a broker EOF', async () => {
    const { child, written, relayed, ended, answer } = fakeChild();
    const input = new PassThrough();
    const output = new PassThrough();
    const outputChunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => outputChunks.push(Buffer.from(chunk)));
    const logs: string[] = [];
    const exits: number[] = [];
    const killed: number[] = [];
    const supervisor = reap.superviseWindowsChild({
      child,
      input,
      output,
      idleMs: 0,
      graceMs: 80,
      log: (message: string) => logs.push(message),
      exit: (code: number) => exits.push(code),
      killTree: (pid: number) => {
        killed.push(pid);
        return { ok: true, attempts: 1, status: 0, detail: null };
      },
    });
    const payload = Buffer.from(
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"x":"é"}}\n',
      'utf8',
    );
    const reply = Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"text":"é✓"}}\n', 'utf8');
    input.write(payload);
    answer(reply.toString('utf8'));
    await sleep(40);
    expect(Buffer.concat(written).equals(payload)).toBe(true);
    expect(Buffer.concat(relayed).equals(reply)).toBe(true);
    expect(Buffer.concat(outputChunks).equals(reply)).toBe(true);
    input.end();
    expect(await pollUntil(() => ended(), 1000, 10)).toBe(true);
    expect(supervisor.shuttingDown).toBe(true);
    // The child never exits in this fake: after the grace period its tree is killed.
    expect(await pollUntil(() => killed.length > 0, 1000, 10)).toBe(true);
    expect(killed).toEqual([4242]);
    expect(exits).toEqual([0]);
    expect(logs.some((line) => line.includes('closed this launcher stdin'))).toBe(true);
  });

  it('exits after the idle period without client activity', async () => {
    const { child, ended } = fakeChild();
    const input = new PassThrough();
    const output = new PassThrough();
    const exits: number[] = [];
    const killed: number[] = [];
    reap.superviseWindowsChild({
      child,
      input,
      output,
      idleMs: 120,
      graceMs: 40,
      log: () => {},
      exit: (code: number) => exits.push(code),
      killTree: (pid: number) => {
        killed.push(pid);
        return { ok: true, attempts: 1, status: 0, detail: null };
      },
    });
    expect(await pollUntil(() => exits.length > 0, 2000, 10)).toBe(true);
    expect(ended()).toBe(true);
    expect(killed).toEqual([4242]);
  });

  it('resets the idle clock on client requests, not on heartbeat answers or client pings', async () => {
    const { child, ended, answer } = fakeChild();
    const input = new PassThrough();
    const output = new PassThrough();
    const supervisor = reap.superviseWindowsChild({
      child,
      input,
      output,
      idleMs: 300,
      graceMs: 40,
      log: () => {},
      exit: () => {},
      killTree: () => ({ ok: true, attempts: 1, status: 0, detail: null }),
    });
    const started = Date.now();
    await sleep(200);
    // A heartbeat answer and a client ping are not activity.
    input.write('{"jsonrpc":"2.0","id":9,"result":{}}\n');
    input.write('{"jsonrpc":"2.0","id":10,"method":"ping"}\n');
    // A real client notification at ~200 ms resets the clock: without it the
    // reaper would have fired at ~300 ms; now the deadline is ~500 ms. The
    // backend's heartbeat ping request is server traffic and does not count.
    answer('{"jsonrpc":"2.0","id":90,"method":"ping"}\n');
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    await sleep(180);
    expect(supervisor.shuttingDown).toBe(false);
    // Heartbeat answers keep arriving: they must not push the deadline out.
    while (!supervisor.shuttingDown && Date.now() - started < 3000) {
      input.write('{"jsonrpc":"2.0","id":12,"result":{}}\n');
      await sleep(60);
    }
    expect(supervisor.shuttingDown).toBe(true);
    const elapsed = Date.now() - started;
    // budget: the notification that resets the 300 ms idle window lands at ~200 ms; a reaper that counted the heartbeat answer or the ping would fire at ~300 ms, so anything below 420 ms means the clock was not reset.
    expect(elapsed).toBeGreaterThanOrEqual(420);
    // budget: expected ~500 ms (200 ms + the 300 ms window) plus the 40 ms grace kill; 1500 ms is slack for a loaded Windows timer without hiding a clock that never fires.
    expect(elapsed).toBeLessThan(1500);
    expect(ended()).toBe(true);
  });

  it('suspends the idle clock while a client request is in flight, and resumes after its answer', async () => {
    const { child, answer } = fakeChild();
    const input = new PassThrough();
    const output = new PassThrough();
    const supervisor = reap.superviseWindowsChild({
      child,
      input,
      output,
      idleMs: 180,
      graceMs: 40,
      log: () => {},
      exit: () => {},
      killTree: () => ({ ok: true, attempts: 1, status: 0, detail: null }),
    });
    const started = Date.now();
    // A long tools/call: 600 ms, far past the 180 ms idle threshold.
    input.write('{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"browser_navigate"}}\n');
    while (!supervisor.shuttingDown && Date.now() - started < 600) {
      // heartbeat traffic in both directions must not matter either way
      answer('{"jsonrpc":"2.0","id":77,"method":"ping"}\n');
      input.write('{"jsonrpc":"2.0","id":78,"result":{}}\n');
      await sleep(40);
    }
    expect(supervisor.shuttingDown).toBe(false);
    // The answer completes the call: the idle clock restarts from here.
    const answeredAt = Date.now();
    answer('{"jsonrpc":"2.0","id":21,"result":{"content":[{"type":"text","text":"ok"}]}}\n');
    expect(await pollUntil(() => supervisor.shuttingDown, 1500, 10)).toBe(true);
    const afterAnswer = Date.now() - answeredAt;
    // budget: the idle window is 180 ms and restarts only when the response arrives; firing in under 150 ms would mean the suspended clock was still running.
    expect(afterAnswer).toBeGreaterThanOrEqual(150);
    // budget: expected ~180 ms after the answer (the 40 ms grace kill follows, not counted here); 1200 ms is slack for a loaded runner.
    expect(afterAnswer).toBeLessThan(1200);
  });

  it('does not reap when STEALTH_BACKEND_IDLE_MS is 0', async () => {
    const { child, ended } = fakeChild();
    const input = new PassThrough();
    const output = new PassThrough();
    const exits: number[] = [];
    reap.superviseWindowsChild({
      child,
      input,
      output,
      idleMs: 0,
      graceMs: 30,
      log: () => {},
      exit: (code: number) => exits.push(code),
      killTree: () => ({ ok: true, attempts: 1, status: 0, detail: null }),
    });
    await sleep(250);
    expect(exits).toEqual([]);
    expect(ended()).toBe(false);
    input.end();
    expect(await pollUntil(() => ended(), 1000, 10)).toBe(true);
  });

  it('classifies relayed traffic lines for the idle clock', () => {
    const reapAny = reap as unknown as {
      classifyTrafficLine: (line: string, direction: string) => unknown;
    };
    expect(reapAny.classifyTrafficLine('{"jsonrpc":"2.0","id":1,"method":"tools/call"}', 'client')).toEqual({
      kind: 'request',
      id: '1',
    });
    expect(reapAny.classifyTrafficLine('{"jsonrpc":"2.0","id":1,"result":{}}', 'server')).toEqual({
      kind: 'response',
      id: '1',
    });
    // heartbeat ping (server request) and its answer (client response): ignored
    expect(reapAny.classifyTrafficLine('{"jsonrpc":"2.0","id":5,"method":"ping"}', 'server')).toBeNull();
    expect(reapAny.classifyTrafficLine('{"jsonrpc":"2.0","id":5,"result":{}}', 'client')).toBeNull();
    // client ping and server notifications: ignored
    expect(reapAny.classifyTrafficLine('{"jsonrpc":"2.0","id":6,"method":"ping"}', 'client')).toBeNull();
    expect(
      reapAny.classifyTrafficLine('{"jsonrpc":"2.0","method":"notifications/message"}', 'server'),
    ).toBeNull();
    // client notifications and unknown client lines: activity
    expect(
      reapAny.classifyTrafficLine('{"jsonrpc":"2.0","method":"notifications/initialized"}', 'client'),
    ).toBe('activity');
    expect(reapAny.classifyTrafficLine('garbage', 'client')).toBe('activity');
    expect(reapAny.classifyTrafficLine('garbage', 'server')).toBeNull();
  });
});

describe('L1 job guard switch and POSIX behaviour', () => {
  it('is active only on win32 and can be switched off with STEALTH_PROCESS_JOB', async () => {
    expect(reap.PROCESS_JOB_ENV).toBe('STEALTH_PROCESS_JOB');
    // The broker's wait for the helper is bounded: a slow or blocked PowerShell
    // cannot stall the broker's first answer for longer than this.
    expect(reap.JOB_GUARD_READY_TIMEOUT_MS).toBe(6000);
    expect(reap.jobGuardDisabled({ STEALTH_PROCESS_JOB: '0' })).toBe(true);
    expect(reap.jobGuardDisabled({ STEALTH_PROCESS_JOB: 'off' })).toBe(true);
    expect(reap.jobGuardDisabled({ STEALTH_PROCESS_JOB: '1' })).toBe(false);
    expect(reap.jobGuardDisabled({})).toBe(false);
    const posix = reap.createJobGuard({ platform: 'linux' });
    expect(posix.active).toBe(false);
    expect((await posix.ready).ok).toBe(false);
    expect(await posix.sweep()).toMatchObject({ ok: false });
    const disabled = reap.createJobGuard({ platform: 'win32', env: { STEALTH_PROCESS_JOB: '0' } });
    expect(disabled.active).toBe(false);
    expect(disabled.pid).toBeNull();
    expect((await disabled.ready).ok).toBe(false);
  });

  it('keeps the POSIX launcher spawn and signal forwarding unchanged', () => {
    const source = readFileSync(path.join(repoRoot, 'shared', 'core', 'launch-camoufox.mjs'), 'utf8');
    // The POSIX branch still inherits stdio and forwards signals with child.kill.
    expect(source).toContain("{ stdio: 'inherit', env, windowsHide: true }");
    expect(source).toContain('child.kill(signal);');
    // The re-raise bug is fixed on every platform (Q19): no live call remains.
    const reRaise = /process\.kill\(process\.pid,\s*signal\)\s*;/u;
    expect(source).not.toMatch(reRaise);
    expect(source).toContain('signalExitCode(signal)');
    for (const launcher of ['launch.mjs', 'launch-camoufox-native.mjs', 'launch-kameleo.mjs']) {
      const other = readFileSync(path.join(repoRoot, 'shared', 'core', launcher), 'utf8');
      expect(other).not.toMatch(reRaise);
      expect(other).toContain('128 + (osConstants.signals[signal] ?? 0)');
    }
  });
});

// --- the broker with a stub launcher ----------------------------------------

interface JsonRpcResponse {
  id?: number | string;
  result?: {
    tools?: { name: string }[];
    content?: { type: string; text?: string }[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
}

interface BrokerSession {
  child: ChildProcess;
  pid: number;
  request: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<JsonRpcResponse>;
  notify: (method: string, params?: Record<string, unknown>) => void;
  stderr: () => string;
  exited: Promise<number | null>;
  exitedNow: () => boolean;
  close: () => Promise<void>;
}

// The stub launcher models the Camoufox chain apart from the code under test:
// it spawns a worker that ignores stdin, answers MCP itself, can exit on a tool
// call, can answer as a dead upstream, and can leave an orphaned grandchild
// whose parent has exited (a broken parent chain). The launcher files are .mjs,
// so the stub is written as an ES module.
const STUB_LAUNCHER = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const TOOLS = ['browser_navigate', 'browser_snapshot', 'browser_crash', 'browser_orphan'];
const PID_DIR = process.env.STUB_PID_DIR || '';
const COUNTER = process.env.STUB_COUNTER || '';
let instance = 1;
try {
  if (COUNTER) {
    if (fs.existsSync(COUNTER)) instance = (Number(fs.readFileSync(COUNTER, 'utf8')) || 0) + 1;
    fs.writeFileSync(COUNTER, String(instance));
  }
} catch {}
function writePid(name, pid) {
  if (!PID_DIR) return;
  try {
    fs.mkdirSync(PID_DIR, { recursive: true });
    fs.writeFileSync(path.join(PID_DIR, name), String(pid));
  } catch {}
}
writePid('launcher-' + instance + '.pid', process.pid);
// Detached on purpose: like the Python worker behind the venv shim, it is not
// the launcher's direct libuv job member and survives its parent's death
// unless the broker's kill-on-close job or an explicit tree kill stops it.
const worker = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: true });
writePid('worker-' + instance + '.pid', worker.pid);
const dead = instance <= Number(process.env.STUB_DEAD_STARTS || '0');
function send(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}
function handle(message) {
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stub-reap', version: '0.0.0' } } });
    return;
  }
  if (dead) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Not connected' } });
    return;
  }
  if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS.map((name) => ({ name, description: 'stub ' + name, inputSchema: { type: 'object', properties: {} } })) } });
    return;
  }
  if (message.method === 'tools/call') {
    const name = message.params && message.params.name;
    if (name === 'browser_crash') {
      process.exit(7);
    }
    if (name === 'browser_orphan') {
      // A middle process spawns a detached grandchild and exits: once the middle
      // is gone the grandchild keeps the middle pid as its parent, and that
      // parent is gone, so a parent-chain walk from the launcher pid cannot find
      // it. The middle writes its own pid too, so the test can wait for it to
      // exit before it breaks the launcher: while the middle is alive the
      // grandchild is still a descendant of the launcher by parent id.
      const marker = path.join(PID_DIR || '.', 'orphan-' + instance + '.pid');
      const middleMarker = path.join(PID_DIR || '.', 'orphan-middle-' + instance + '.pid');
      const middle = [
        "const { spawn } = require('node:child_process');",
        "const { writeFileSync } = require('node:fs');",
        "const g = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: true });",
        'writeFileSync(process.argv[1], String(g.pid));',
        'writeFileSync(process.argv[2], String(process.pid));',
        'setTimeout(() => process.exit(0), 100);',
      ].join(' ');
      spawn(process.execPath, ['-e', middle, marker, middleMarker], { stdio: 'ignore', windowsHide: true });
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ instance, orphan: true }) }], isError: false } });
      return;
    }
    send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ instance }) }], isError: false } });
    return;
  }
  send({ jsonrpc: '2.0', id: message.id, result: {} });
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim() !== '') {
    try {
      handle(JSON.parse(line));
    } catch {}
  }
});
rl.on('close', () => process.exit(0));
`;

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
  for (const launcher of [
    'launch.mjs',
    'launch-camoufox.mjs',
    'launch-camoufox-native.mjs',
    'launch-kameleo.mjs',
  ]) {
    writeFileSync(path.join(plugin, launcher), STUB_LAUNCHER);
  }
  return plugin;
}

function createRuntime(dataDir: string): void {
  const runtime = path.join(dataDir, 'runtime');
  const modules = path.join(runtime, 'node_modules');
  mkdirSync(path.join(modules, 'cloakbrowser'), { recursive: true });
  mkdirSync(path.join(modules, 'playwright-core'), { recursive: true });
  mkdirSync(path.join(modules, 'playwright'), { recursive: true });
  writeFileSync(
    path.join(runtime, '.installed.json'),
    JSON.stringify({ package: 'cloakbrowser-mcp@1.15.1', engine: '0.6.3', driver: 'patchright@1.64.1' }),
  );
  writeFileSync(
    path.join(modules, 'cloakbrowser', 'package.json'),
    JSON.stringify({ name: 'cloakbrowser', version: '0.6.3' }),
  );
  writeFileSync(
    path.join(modules, 'playwright-core', 'package.json'),
    JSON.stringify({ name: 'patchright-core', version: '1.64.1' }),
  );
  writeFileSync(
    path.join(modules, 'playwright', 'package.json'),
    JSON.stringify({ name: 'patchright', version: '1.64.1' }),
  );
  mkdirSync(path.join(modules, 'cloakbrowser-mcp', 'dist'), { recursive: true });
  writeFileSync(path.join(modules, 'cloakbrowser-mcp', 'dist', 'cli.js'), '// unused stub\n');
  mkdirSync(path.join(dataDir, 'profiles', 'cloak'), { recursive: true });
}

interface BrokerOptions {
  env?: Record<string, string | undefined>;
}

interface Harness {
  dataDir: string;
  pidDir: string;
  pluginDir: string;
  session: BrokerSession;
}

function startBroker(pluginDir: string, dataDir: string, options: BrokerOptions = {}): BrokerSession {
  const pidDir = path.join(dataDir, 'pids');
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_PLUGIN_DATA: dataDir,
    STEALTH_ENGINE: 'cloak',
    STEALTH_TOOL_PROFILE: 'full',
    PLAYWRIGHT_MCP_OUTPUT_DIR: path.join(dataDir, 'artifacts'),
    STUB_PID_DIR: pidDir,
    STUB_COUNTER: path.join(dataDir, 'instances.txt'),
    ...(options.env ?? {}),
  };
  for (const name of [
    'STEALTH_ACCOUNT',
    'STEALTH_PROFILE_ISOLATION',
    'STEALTH_ON_LOCKED',
    'STEALTH_PROCESS_JOB',
    'STEALTH_BACKEND_IDLE_MS',
    'PLAYWRIGHT_MCP_USER_DATA_DIR',
    'PLAYWRIGHT_MCP_ISOLATED',
    'NODE_OPTIONS',
  ]) {
    if (!(name in (options.env ?? {}))) {
      delete childEnv[name];
    }
  }
  const child = spawn(process.execPath, [path.join(pluginDir, 'broker.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv,
    windowsHide: true,
  });
  if (child.pid !== undefined) {
    trackedPids.add(child.pid);
  }
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const pending = new Map<string, (response: JsonRpcResponse) => void>();
  child.stdout?.on('data', (chunk: Buffer) => {
    const text: string = chunk.toString('utf8');
    for (const line of text.split('\n')) {
      if (line.trim() === '') {
        continue;
      }
      let message: JsonRpcResponse;
      try {
        message = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      const resolve = pending.get(String(message.id));
      if (resolve !== undefined) {
        pending.delete(String(message.id));
        resolve(message);
      }
    }
  });
  let nextId = 1;
  const request = (method: string, params?: Record<string, unknown>, timeoutMs = 15000) => {
    const id = nextId++;
    child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(String(id));
        reject(new Error(`timeout waiting for ${method}; stderr=${stderr.slice(-800)}`));
      }, timeoutMs);
      pending.set(String(id), (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
  };
  const notify = (method: string, params?: Record<string, unknown>) => {
    child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
  };
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  const session: BrokerSession = {
    child,
    pid: child.pid ?? -1,
    request,
    notify,
    stderr: () => stderr,
    exited,
    exitedNow: () => child.exitCode !== null || child.signalCode !== null,
    close: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin?.end();
        await Promise.race([exited, sleep(4000)]);
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await Promise.race([exited, sleep(2000)]);
      }
      if (child.pid !== undefined) {
        trackedPids.delete(child.pid);
      }
    },
  };
  sessions.push(session);
  return session;
}

function makeHarness(prefix: string, options: BrokerOptions = {}): Harness {
  const dataDir = tempRoot(prefix);
  createRuntime(dataDir);
  const pluginDir = createStubPlugin(dataDir);
  const session = startBroker(pluginDir, dataDir, options);
  return { dataDir, pidDir: path.join(dataDir, 'pids'), pluginDir, session };
}

function readPid(dir: string, name: string): number {
  const file = path.join(dir, name);
  if (!existsSync(file)) {
    return -1;
  }
  const pid = Number(readFileSync(file, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : -1;
}

async function waitPid(dir: string, name: string, timeoutMs = 15000): Promise<number> {
  let pid = -1;
  const found = await pollUntil(
    () => {
      pid = readPid(dir, name);
      return pid > 0;
    },
    timeoutMs,
    50,
  );
  if (!found) {
    throw new Error(`timed out waiting for ${name} in ${dir}`);
  }
  trackedPids.add(pid);
  return pid;
}

async function initialize(session: BrokerSession): Promise<JsonRpcResponse> {
  const response = await session.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  session.notify('notifications/initialized');
  return response;
}

async function callTool(session: BrokerSession, name: string): Promise<JsonRpcResponse> {
  return session.request('tools/call', { name, arguments: {} });
}

async function status(session: BrokerSession): Promise<Record<string, unknown>> {
  const response = await callTool(session, 'browser_engine_status');
  return response.result?.structuredContent ?? {};
}

// The helper's command line carries the encoded script with the broker's pid in
// its trailing comment; a process snapshot finds exactly this broker's helper.
function helperPidsFor(brokerPid: number): number[] {
  if (!WINDOWS) {
    return [];
  }
  const encoded = reap.jobGuardEncodedCommand(brokerPid);
  const script =
    'Get-CimInstance Win32_Process -Filter "Name=\'powershell.exe\'" | ' +
    'Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress';
  // eslint-disable-next-line no-restricted-syntax -- a read-only process listing (Win32_Process) to prove the job-guard helper exits; it does not hold a lock
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  });
  if (result.status !== 0 || typeof result.stdout !== 'string' || result.stdout.trim() === '') {
    return [];
  }
  try {
    const parsed = JSON.parse(result.stdout.trim()) as
      | { ProcessId: number; CommandLine?: string | null }[]
      | { ProcessId: number; CommandLine?: string | null };
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter((entry) => typeof entry.CommandLine === 'string' && entry.CommandLine.includes(encoded))
      .map((entry) => entry.ProcessId)
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

describe.skipIf(!WINDOWS)('Windows reaping: live processes (L1, L2, Q17, Q18)', () => {
  it('L1: the job guard is active, and TerminateProcess on the broker kills the whole tree', async () => {
    const { session, pidDir } = makeHarness('reap-l1-terminate-');
    await initialize(session);
    const launcher = await waitPid(pidDir, 'launcher-1.pid');
    const worker = await waitPid(pidDir, 'worker-1.pid');
    expect(session.stderr()).toContain('process job guard active');
    const helpers = helperPidsFor(session.pid);
    expect(helpers.length).toBe(1);
    trackedPids.add(helpers[0] as number);
    expect(alive(launcher)).toBe(true);
    expect(alive(worker)).toBe(true);
    // TerminateProcess on the broker: no broker code runs.
    process.kill(session.pid);
    await Promise.race([session.exited, sleep(5000)]);
    trackedPids.delete(session.pid);
    expect(await pollUntil(() => !alive(launcher) && !alive(worker), 8000, 100)).toBe(true);
    // The helper leaves nothing behind.
    expect(await pollUntil(() => helperPidsFor(session.pid).length === 0, 8000, 100)).toBe(true);
    trackedPids.delete(helpers[0] as number);
  }, 40000);

  it('L1/L2: a clean stdin EOF stops the tree, the worker and the helper', async () => {
    const { session, pidDir } = makeHarness('reap-clean-eof-');
    await initialize(session);
    const launcher = await waitPid(pidDir, 'launcher-1.pid');
    const worker = await waitPid(pidDir, 'worker-1.pid');
    const helpers = helperPidsFor(session.pid);
    expect(helpers.length).toBe(1);
    trackedPids.add(helpers[0] as number);
    await session.close();
    expect(await pollUntil(() => !alive(launcher) && !alive(worker), 8000, 100)).toBe(true);
    expect(await pollUntil(() => helperPidsFor(session.pid).length === 0, 8000, 100)).toBe(true);
    trackedPids.delete(helpers[0] as number);
  }, 40000);

  it('L2 (Q16): a broker killed by an uncaught exception kills its backend tree from the exit hook', async () => {
    // The job guard is off here on purpose: the synchronous exit-hook taskkill
    // is the only thing that can kill the stub launcher and its worker.
    const dataDir = tempRoot('reap-exit-hook-');
    createRuntime(dataDir);
    const pluginDir = createStubPlugin(dataDir);
    const inject = path.join(dataDir, 'inject.mjs');
    writeFileSync(
      inject,
      `if ((process.argv[1] || '').endsWith('broker.mjs')) {
  setTimeout(() => {
    throw new Error('injected uncaught exception for the exit-hook test');
  }, 1500);
}
`,
    );
    const session = startBroker(pluginDir, dataDir, {
      env: {
        STEALTH_PROCESS_JOB: '0',
        NODE_OPTIONS: `--import=${pathToFileURL(inject).href}`,
      },
    });
    const pidDir = path.join(dataDir, 'pids');
    await initialize(session);
    expect(session.stderr()).toContain('process job guard unavailable (disabled by STEALTH_PROCESS_JOB)');
    const launcher = await waitPid(pidDir, 'launcher-1.pid');
    const worker = await waitPid(pidDir, 'worker-1.pid');
    const code = await Promise.race([session.exited, sleep(12000).then(() => 'timeout' as const)]);
    expect(code).toBe(1);
    expect(session.stderr()).toContain('injected uncaught exception for the exit-hook test');
    expect(await pollUntil(() => !alive(launcher) && !alive(worker), 8000, 100)).toBe(true);
    trackedPids.delete(session.pid);
  }, 40000);

  it('Q17: a shutdown with the launcher already exited stops the descendants it left in the job', async () => {
    const { session, pidDir } = makeHarness('reap-q17-');
    await initialize(session);
    // tools/list exposes the stub's tool names to the broker's manifest filter.
    await session.request('tools/list', {});
    const launcher = await waitPid(pidDir, 'launcher-1.pid');
    const worker = await waitPid(pidDir, 'worker-1.pid');
    // A grandchild whose intermediate parent has exited: a parent-chain walk
    // from the launcher cannot find it, only the job can.
    const orphanCall = await callTool(session, 'browser_orphan');
    expect(orphanCall.result?.isError).toBe(false);
    const orphan = await waitPid(pidDir, 'orphan-1.pid', 10000);
    // The chain is only broken once the middle process has exited. On a loaded
    // runner the 100 ms the middle waits before exiting can outlast the
    // round-trip above; while it is alive the grandchild is still a descendant
    // of the launcher by parent id and the exit-time tree walk would (rightly)
    // stop it together with the middle.
    const middle = await waitPid(pidDir, 'orphan-middle-1.pid', 10000);
    expect(await pollUntil(() => !alive(middle), 8000, 50)).toBe(true);
    expect(alive(orphan)).toBe(true);
    // The launcher exits by itself (code 7) while the broker stays alive.
    const crash = await callTool(session, 'browser_crash');
    expect(crash.error?.message).toContain('Cannot complete');
    expect(await pollUntil(() => session.exitedNow() === false && !alive(launcher), 8000, 50)).toBe(true);
    // The direct worker was a child of the launcher: the exit-time tree walk
    // stopped it. The orphan (broken parent chain) is still alive ...
    expect(await pollUntil(() => !alive(worker), 8000, 100)).toBe(true);
    expect(alive(orphan)).toBe(true);
    // ... until the broker shuts down with an already-exited launcher: the
    // whole-job sweep stops it before the shutdown completes.
    await session.close();
    expect(await pollUntil(() => !alive(orphan), 8000, 100)).toBe(true);
  }, 40000);

  it('Q18: a taskkill that keeps failing is retried once and reported as backendKillFailure', async () => {
    // An empty PATH makes taskkill unresolvable for the broker's spawnSync. The
    // job guard is off so taskkill is the only kill path.
    const dataDir = tempRoot('reap-killfail-');
    const emptyPath = path.join(dataDir, 'empty-path');
    mkdirSync(emptyPath, { recursive: true });
    createRuntime(dataDir);
    const pluginDir = createStubPlugin(dataDir);
    const session = startBroker(pluginDir, dataDir, {
      env: {
        STEALTH_PROCESS_JOB: '0',
        STUB_DEAD_STARTS: '1',
        PATH: emptyPath,
      },
    });
    const pidDir = path.join(dataDir, 'pids');
    await initialize(session);
    const launcher1 = await waitPid(pidDir, 'launcher-1.pid');
    const worker1 = await waitPid(pidDir, 'worker-1.pid');
    // The first backend answers "Not connected": the next call stops it (and the
    // kill fails), restarts once and replays the call into instance 2.
    const response = await callTool(session, 'browser_navigate');
    expect(response.result?.isError).toBe(false);
    expect(JSON.parse(response.result?.content?.[0]?.text ?? '{}')).toEqual({ instance: 2 });
    const payload = await status(session);
    expect(payload.backendState).toBe('running');
    expect(payload.backendKillFailure).toMatchObject({ pid: launcher1, attempts: 2 });
    expect(session.stderr()).toContain('retrying once');
    expect(session.stderr()).toContain('reported as backendKillFailure');
    // Instance 1 survived the failed kill: stop the pids this test started.
    const worker2 = await waitPid(pidDir, 'worker-2.pid');
    await session.close();
    for (const leftover of [launcher1, worker1, worker2]) {
      if (alive(leftover)) {
        process.kill(leftover);
      }
    }
    expect(await pollUntil(() => !alive(launcher1) && !alive(worker1) && !alive(worker2), 8000, 100)).toBe(
      true,
    );
  }, 60000);

  it('keeps a healthy payload free of the kill-failure field', async () => {
    const { session } = makeHarness('reap-healthy-payload-');
    await initialize(session);
    const payload = await status(session);
    expect(payload.backendState).toBe('running');
    expect(Object.hasOwn(payload, 'backendKillFailure')).toBe(false);
  }, 30000);

  it('two concurrent sessions never kill each other', async () => {
    const first = makeHarness('reap-concurrent-a-');
    const second = makeHarness('reap-concurrent-b-');
    await initialize(first.session);
    await initialize(second.session);
    const launcherA = await waitPid(first.pidDir, 'launcher-1.pid');
    const workerA = await waitPid(first.pidDir, 'worker-1.pid');
    const launcherB = await waitPid(second.pidDir, 'launcher-1.pid');
    const workerB = await waitPid(second.pidDir, 'worker-1.pid');
    expect(
      new Set([launcherA, launcherB, workerA, workerB, first.session.pid, second.session.pid]).size,
    ).toBe(6);
    // Hard-kill session A only.
    process.kill(first.session.pid);
    await Promise.race([first.session.exited, sleep(5000)]);
    trackedPids.delete(first.session.pid);
    expect(await pollUntil(() => !alive(launcherA) && !alive(workerA), 8000, 100)).toBe(true);
    // Session B is untouched and still answers.
    await sleep(500);
    expect(alive(launcherB)).toBe(true);
    expect(alive(workerB)).toBe(true);
    const answer = await callTool(second.session, 'browser_navigate');
    expect(answer.result?.isError).toBe(false);
    await second.session.close();
    expect(await pollUntil(() => !alive(launcherB) && !alive(workerB), 8000, 100)).toBe(true);
  }, 60000);
});

// L5 x #74: the overlay session lease is written by the launcher process. With
// the idle reaper a launcher may exit while the broker lives, so the lease must
// be released on the launcher's exit (the library's own exit hook, which every
// process.exit path runs) and acquired again by the next launcher start.
describe('L5 and the overlay session lease (#74)', () => {
  it('a launcher that exits releases its lease; the next start acquires a fresh one', async () => {
    const root = tempRoot('reap-lease-l5-');
    const target = path.join(root, 'overlay');
    mkdirSync(target, { recursive: true });
    const script = path.join(root, 'lease-and-exit.mjs');
    const overlayUrl = pathToFileURL(
      path.join(repoRoot, 'shared', 'core', 'lib', 'camoufox-overlay.mjs'),
    ).href;
    writeFileSync(
      script,
      `import { leaseOverlay } from ${JSON.stringify(overlayUrl)};
import { writeFileSync } from 'node:fs';
leaseOverlay(process.argv[2]);
writeFileSync(process.argv[3], String(process.pid));
const mode = process.argv[4];
if (mode === 'hard') {
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), 400);
} else {
  setTimeout(() => process.exit(0), 400);
}
`,
    );
    let runIndex = 0;
    const run = async (mode: 'exit' | 'hard', onReady?: (pid: number) => void): Promise<number> => {
      runIndex += 1;
      const ready = path.join(root, `ready-${mode}-${runIndex}.txt`);
      const child = spawn(process.execPath, [script, target, ready, mode], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const pid = child.pid!;
      trackedPids.add(pid);
      const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
      await pollUntil(() => existsSync(ready), 5000, 20);
      onReady?.(pid);
      await exited;
      trackedPids.delete(pid);
      return pid;
    };

    // Idle exit: a clean process.exit runs the lease exit hook and removes the file.
    const first = await run('exit', (pid) => {
      expect(existsSync(path.join(target, `.session-${pid}.json`))).toBe(true);
    });
    expect(existsSync(path.join(target, `.session-${first}.json`))).toBe(false);
    // Nothing is left blocking the overlay: a verified start (no in-use probe)
    // and even a re-probe both proceed.
    expect(overlays.overlayInUse(target)).toBe(false);

    // The next launcher start takes a lease again, and releases it on its exit.
    const second = await run('exit', (pid) => {
      expect(existsSync(path.join(target, `.session-${pid}.json`))).toBe(true);
    });
    expect(second).not.toBe(first);
    expect(existsSync(path.join(target, `.session-${second}.json`))).toBe(false);

    // A launcher killed hard leaves its lease; a dead pid is pruned by the next
    // start and never blocks it.
    const killed = await run('hard', (pid) => {
      expect(existsSync(path.join(target, `.session-${pid}.json`))).toBe(true);
    });
    expect(existsSync(path.join(target, `.session-${killed}.json`))).toBe(true);
    expect(overlays.overlayInUse(target)).toBe(false);
    expect(existsSync(path.join(target, `.session-${killed}.json`))).toBe(false);

    // A live launcher's lease still blocks an unverified re-probe (pre-existing #74 rule).
    expect(
      overlays.overlayInUse(
        target,
        () => true,
        () => 'launcher',
      ),
    ).toBe(false);
    writeFileSync(path.join(target, '.session-7777.json'), JSON.stringify({ engine: 'camoufox', pid: 7777 }));
    expect(
      overlays.overlayInUse(
        target,
        () => true,
        () => 'launcher',
      ),
    ).toBe(true);
  });
});

describe('Python parent-death watchdog suite (L4)', () => {
  it('runs tests/python/test_camoufox_parent_watchdog.py', () => {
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
    const suite = path.join(repoRoot, 'tests', 'python', 'test_camoufox_parent_watchdog.py');
    const result = spawnSync(python, ['-I', suite], { encoding: 'utf8', timeout: 120000, windowsHide: true });
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    expect(output).toContain('RESULT');
    expect(output).toContain('0 failed');
    expect(result.status).toBe(0);
  });
});
