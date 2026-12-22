// Process reaping helpers (2.29.0, #70): the pieces shared by the broker and
// the Camoufox launcher that make a backend tree die when its owner dies.
//
// Windows has no signals that reach a child tree: TerminateProcess on one node
// leaves its children running. The layers here are:
//   L1 the broker assigns itself to a kill-on-close Job Object through a small
//      PowerShell helper (Node has no core Job Object API, and the plugin ships
//      no native npm dependency); closing the helper's handle kills every member
//      of the job, the broker's whole descendant tree included;
//   L2/L3 process-tree kills through `taskkill /T /F`, with one bounded retry;
//   L5 an idle reaper in the Camoufox launcher that exits after a period without
//      client activity, so the broker's dead-backend restart respawns it lazily;
//   L6 a stale runtime-lease sweep that stops an orphaned launcher only when its
//      ancestry is verifiably gone.
// POSIX keeps the existing behaviour (Q21).
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

// The operator knob for L5. No userConfig key exists for it (Q20 decision: an
// operator env constant with a documented default). 0 (the default since
// 2.31.5) disables the reaper so an open browser is never killed while the user
// browses manually; set STEALTH_BACKEND_IDLE_MS=<ms> as an explicit opt-in for
// headless/server operators.
export const BACKEND_IDLE_ENV = 'STEALTH_BACKEND_IDLE_MS';
export const BACKEND_IDLE_DEFAULT_MS = 0;

// Operator switch for the Windows job guard (L1). Enabled by default; 0, off,
// false or no turns it off, leaving the broker/launcher tree kills (L2/L3) and
// the Python watchdog (L4) as the cleanup. Read only by the broker.
export const PROCESS_JOB_ENV = 'STEALTH_PROCESS_JOB';

export function jobGuardDisabled(env = process.env) {
  const value = String(env?.[PROCESS_JOB_ENV] ?? '')
    .trim()
    .toLowerCase();
  return ['0', 'off', 'false', 'no'].includes(value);
}

// How long the broker waits for the helper's ASSIGNED answer before it stops
// waiting and starts without the job guard. The helper is optional (the broker
// and launcher tree kills remain), and its cost is PowerShell start-up plus the
// Add-Type compile: about 0.35-0.7 s on a quiet machine, one to two seconds on a
// loaded runner, occasionally longer. 6 s is well over that and still bounds the
// broker's first answer on a machine where PowerShell hangs or is blocked.
export const JOB_GUARD_READY_TIMEOUT_MS = 6000;

// The launcher lets the wrapper close its browser cleanly after stdin EOF or an
// idle exit; only then is the tree killed.
export const LAUNCHER_SHUTDOWN_GRACE_MS = 20000;

// Resolve STEALTH_BACKEND_IDLE_MS. Unset or empty keeps the documented default;
// a non-negative integer (0 = disabled) is used; any other value takes the safe
// branch (the default) and returns one log line.
export function resolveBackendIdleMs(env = process.env, log = () => {}) {
  const raw = env === null || env === undefined ? undefined : env[BACKEND_IDLE_ENV];
  if (raw === undefined) {
    return { ms: BACKEND_IDLE_DEFAULT_MS, source: 'default', note: null };
  }
  const text = String(raw).trim();
  if (text === '') {
    return { ms: BACKEND_IDLE_DEFAULT_MS, source: 'default', note: null };
  }
  if (/^\d+$/u.test(text)) {
    const value = Number(text);
    if (Number.isSafeInteger(value)) {
      return { ms: value, source: 'env', note: null };
    }
  }
  const note =
    `ignoring ${BACKEND_IDLE_ENV}="${text}": it must be a non-negative integer of milliseconds ` +
    `(0 disables the idle reaper); using the default ${BACKEND_IDLE_DEFAULT_MS}`;
  log(note);
  return { ms: BACKEND_IDLE_DEFAULT_MS, source: 'default', note };
}

// Which client line on stdin means "the client is using this session". A
// JSON-RPC response carries no method: the wrapper's heartbeat pings the client
// every 3 s and the client's answers are responses, so they must not keep an
// otherwise idle backend alive. A client `ping` is a keepalive too. Every other
// request or notification counts, and so does a line that cannot be parsed (an
// unknown line is never taken as evidence of idleness).
export function isClientActivityLine(line) {
  const text = typeof line === 'string' ? line.trim() : '';
  if (text === '') {
    return false;
  }
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return true;
  }
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return true;
  }
  if (typeof message.method !== 'string') {
    return false;
  }
  return message.method !== 'ping';
}

// Split a relayed byte stream into lines (without modifying it) and call
// `onActivity` for each client-activity line. Bounded: a single line longer
// than `maxBuffered` bytes counts as activity once and is dropped from the
// scanner's buffer; the bytes themselves were already relayed untouched.
export function createLineActivityScanner(onActivity, maxBuffered = 1 << 20) {
  const decoder = new StringDecoder('utf8');
  let tail = '';
  return {
    push(chunk) {
      tail += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      let newline = tail.indexOf('\n');
      while (newline !== -1) {
        const line = tail.slice(0, newline);
        tail = tail.slice(newline + 1);
        if (isClientActivityLine(line)) {
          onActivity();
        }
        newline = tail.indexOf('\n');
      }
      if (tail.length > maxBuffered) {
        tail = '';
        onActivity();
      }
    },
    flush() {
      tail += decoder.end();
      if (tail !== '') {
        if (isClientActivityLine(tail)) {
          onActivity();
        }
        tail = '';
      }
    },
  };
}

// A bounded synchronous sleep, for the one retry between two taskkill runs.
export function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return;
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function pidAlive(pid, isAlive = defaultPidAlive) {
  return isAlive(pid);
}

function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function tailText(value, max = 200) {
  const text = typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : '';
  return text.length <= max ? text : text.slice(-max);
}

// Kill a process tree and return what really happened. On Windows this is
// `taskkill /PID <pid> /T /F`; a failed attempt is retried once (Q18) and never
// more. A process that is already gone is a success, not a failure.
export function killProcessTree(pid, options = {}) {
  const {
    platform = process.platform,
    spawnSync: run = spawnSync,
    isAlive = defaultPidAlive,
    sleep = sleepSync,
    log = () => {},
    retryDelayMs = 250,
  } = options;
  if (!Number.isInteger(pid) || pid < 1) {
    return { ok: false, attempts: 0, status: null, detail: 'no process id' };
  }
  if (platform !== 'win32') {
    try {
      process.kill(pid, 'SIGKILL');
      return { ok: true, attempts: 1, status: 0, detail: null };
    } catch (error) {
      if (error?.code === 'ESRCH') {
        return { ok: true, attempts: 1, status: 0, detail: null };
      }
      return { ok: false, attempts: 1, status: null, detail: error?.message ?? String(error) };
    }
  }
  let attempts = 0;
  let last = null;
  for (let pass = 0; pass < 2; pass += 1) {
    attempts += 1;
    last = run('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      windowsHide: true,
    });
    const status = last === null || last === undefined ? null : (last.status ?? null);
    if (status === 0) {
      return { ok: true, attempts, status, detail: null };
    }
    const rawDetail = last?.error?.message ?? last?.stderr ?? last?.stdout ?? '';
    const detail = tailText(rawDetail);
    if (!isAlive(pid)) {
      // The process is gone even though taskkill reported an error (it exited
      // between the call and the answer): nothing is left to kill.
      return { ok: true, attempts, status, detail: null };
    }
    if (pass === 0) {
      log(
        `taskkill for pid ${pid} exited with status ${String(status)}` +
          `${detail === null || detail === '' ? '' : ` (${detail})`}; retrying once`,
      );
      sleep(retryDelayMs);
    } else {
      return {
        ok: false,
        attempts,
        status,
        detail: detail === null || detail === '' ? 'taskkill failed' : detail,
      };
    }
  }
  return { ok: false, attempts, status: last?.status ?? null, detail: 'taskkill failed' };
}

// The signalled-exit convention the launchers mirror when their child died by a
// signal (Q19): a listener for the same signal used to swallow the re-raise, so
// the launcher exits 128 + signo instead.
export function signalExitCode(signal) {
  const number = typeof signal === 'string' ? osConstants.signals[signal] : undefined;
  return 128 + (Number.isInteger(number) ? number : 0);
}

// --- L1: the broker's kill-on-close Job Object ------------------------------
//
// A PowerShell helper (Windows PowerShell 5.1 ships with Windows) compiles a
// small P/Invoke class with Add-Type, creates a Job Object with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, assigns the BROKER process to it, reports
// ASSIGNED, and then blocks on its stdin pipe. The helper is outside the job
// (it existed before the assignment). When the broker dies by ANY means —
// including TerminateProcess — its end of that pipe closes, the helper's read
// returns EOF, the helper exits, and the kernel terminates every process still
// in the job: the launcher, the venv shim, the Python worker, the Playwright
// driver, the browser and its children, even when the Python event loop is
// wedged.
//
// The job handle also answers SWEEP: terminate every process in the job except
// the broker. A launcher that died on its own (taskkill /F without /T) leaves
// its descendants in the job, and the broker calls SWEEP when its direct child
// exits (and before a shutdown completes with an already-exited launcher).
const JOB_GUARD_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$owner = 0
if (-not [int]::TryParse($env:STEALTH_JOB_OWNER_PID, [ref]$owner)) {
  [Console]::Out.WriteLine('FAIL no-owner')
  exit 2
}
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class StealthJobGuard
{
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectExtendedLimitInformation = 9;
    const int JobObjectBasicProcessIdList = 3;
    const uint PROCESS_TERMINATE = 0x0001;
    const uint PROCESS_SET_QUOTA = 0x0100;

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr hProcess, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr h);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32W
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public UIntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    // Stop the descendants of rootPid (found through one process snapshot:
    // every parent id a live process reports). The root itself is never
    // signalled: it is the launcher that already exited, and its pid may
    // already belong to someone else. A new backend has a new pid and is
    // therefore never touched.
    public static string KillTree(int rootPid)
    {
        if (rootPid <= 0) return "error=pid";
        IntPtr snapshot = CreateToolhelp32Snapshot(0x00000002, 0);
        if (snapshot == new IntPtr(-1)) return "error=" + Marshal.GetLastWin32Error();
        Dictionary<int, int> parentOf = new Dictionary<int, int>();
        try
        {
            PROCESSENTRY32W entry = new PROCESSENTRY32W();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
            if (Process32FirstW(snapshot, ref entry))
            {
                do
                {
                    parentOf[(int)entry.th32ProcessID] = (int)entry.th32ParentProcessID;
                } while (Process32NextW(snapshot, ref entry));
            }
        }
        finally
        {
            CloseHandle(snapshot);
        }
        List<int> targets = new List<int>();
        List<int> frontier = new List<int>();
        HashSet<int> seen = new HashSet<int>();
        frontier.Add(rootPid);
        seen.Add(rootPid);
        while (frontier.Count > 0)
        {
            int current = frontier[0];
            frontier.RemoveAt(0);
            foreach (KeyValuePair<int, int> pair in parentOf)
            {
                if (pair.Value == current && !seen.Contains(pair.Key))
                {
                    seen.Add(pair.Key);
                    targets.Add(pair.Key);
                    frontier.Add(pair.Key);
                }
            }
        }
        int killed = 0;
        foreach (int pid in targets)
        {
            IntPtr proc = OpenProcess(PROCESS_TERMINATE, false, pid);
            if (proc == IntPtr.Zero) continue;
            if (TerminateProcess(proc, 1)) killed++;
            CloseHandle(proc);
        }
        return "killed=" + killed;
    }

    public static IntPtr CreateKillOnClose()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return IntPtr.Zero;
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr ptr = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(info, ptr, false);
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr, (uint)size))
            {
                CloseHandle(job);
                return IntPtr.Zero;
            }
        }
        finally
        {
            Marshal.FreeHGlobal(ptr);
        }
        return job;
    }

    public static int Assign(IntPtr job, int pid)
    {
        IntPtr proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid);
        if (proc == IntPtr.Zero) return Marshal.GetLastWin32Error();
        bool ok = AssignProcessToJobObject(job, proc);
        int error = ok ? 0 : Marshal.GetLastWin32Error();
        CloseHandle(proc);
        return error;
    }

    public static string Sweep(IntPtr job, int ownerPid)
    {
        int capacity = 256;
        for (int round = 0; round < 4; round++)
        {
            int bytes = 8 + capacity * IntPtr.Size;
            IntPtr buffer = Marshal.AllocHGlobal(bytes);
            try
            {
                for (int i = 0; i < bytes; i++) Marshal.WriteByte(buffer, i, 0);
                Marshal.WriteInt32(buffer, 4, capacity);
                uint returned;
                bool ok = QueryInformationJobObject(job, JobObjectBasicProcessIdList, buffer, (uint)bytes, out returned);
                if (!ok)
                {
                    int error = Marshal.GetLastWin32Error();
                    int assigned = Marshal.ReadInt32(buffer, 0);
                    if (error == 234 && assigned > capacity)
                    {
                        capacity = assigned + 16;
                        continue;
                    }
                    return "error=" + error;
                }
                int count = Marshal.ReadInt32(buffer, 4);
                int killed = 0;
                for (int i = 0; i < count; i++)
                {
                    int pid = Marshal.ReadInt32(buffer, 8 + i * IntPtr.Size);
                    if (pid <= 0 || pid == ownerPid) continue;
                    IntPtr proc = OpenProcess(PROCESS_TERMINATE, false, pid);
                    if (proc == IntPtr.Zero) continue;
                    if (TerminateProcess(proc, 1)) killed++;
                    CloseHandle(proc);
                }
                return "killed=" + killed;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
        return "error=retry";
    }
}
"@
$job = [StealthJobGuard]::CreateKillOnClose()
if ($job.ToInt64() -eq 0) {
  [Console]::Out.WriteLine('FAIL create')
  exit 2
}
$code = [StealthJobGuard]::Assign($job, $owner)
if ($code -ne 0) {
  [Console]::Out.WriteLine('FAIL assign ' + $code)
  exit 2
}
[Console]::Out.WriteLine('ASSIGNED ok')
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -eq 'SWEEP') {
    $r = [StealthJobGuard]::Sweep($job, $owner)
    [Console]::Out.WriteLine('SWEEP ' + $r)
    [Console]::Out.Flush()
  } elseif ($line.StartsWith('TREE ')) {
    $target = 0
    if ([int]::TryParse($line.Substring(5), [ref]$target)) {
      $r = [StealthJobGuard]::KillTree($target)
    } else {
      $r = 'error=pid'
    }
    [Console]::Out.WriteLine('TREE ' + $r)
    [Console]::Out.Flush()
  }
}
exit 0
`;

// The encoded PowerShell command. With `ownerPid` the script ends in a comment
// naming the broker: PowerShell ignores it, and the helper's command line (from
// a process snapshot) then identifies which broker the helper belongs to.
export function jobGuardEncodedCommand(ownerPid) {
  const suffix = Number.isInteger(ownerPid) && ownerPid > 0 ? `\n# owner ${ownerPid}\n` : '\n';
  return Buffer.from(`${JOB_GUARD_SCRIPT}${suffix}`, 'utf16le').toString('base64');
}

// A guard that is not running: every method answers plainly and nothing is
// spawned. Used on POSIX, when an operator disabled it and when the helper
// cannot be started. The broker logs the reason once.
function inactiveJobGuard(reason) {
  return {
    active: false,
    pid: null,
    reason,
    ready: Promise.resolve({ ok: false, reason }),
    sweep: () => Promise.resolve({ ok: false, killed: 0, reason: 'job guard unavailable' }),
    killTree: () => Promise.resolve({ ok: false, killed: 0, reason: 'job guard unavailable' }),
    dispose: () => {},
  };
}

export function createJobGuard(options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    spawn: spawnProcess = spawn,
    timeoutMs = JOB_GUARD_READY_TIMEOUT_MS,
    ownerPid = process.pid,
  } = options;
  if (platform !== 'win32') {
    return inactiveJobGuard('not-windows');
  }
  if (jobGuardDisabled(env)) {
    return inactiveJobGuard(`disabled by ${PROCESS_JOB_ENV}`);
  }
  const systemRoot = env.SystemRoot ?? env.windir ?? 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let helper;
  try {
    helper = spawnProcess(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', jobGuardEncodedCommand(ownerPid)],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: false,
        // Never inherit the broker's working directory: the helper lives a few
        // milliseconds longer than the broker, and on Windows a process holding
        // the working directory blocks its removal.
        cwd: path.join(systemRoot, 'System32'),
        env: { ...env, STEALTH_JOB_OWNER_PID: String(ownerPid) },
      },
    );
  } catch (error) {
    return inactiveJobGuard(`helper spawn failed: ${error?.message ?? String(error)}`);
  }
  const pending = [];
  let assigned = false;
  let settled = false;
  let stderrTail = '';
  let timeout = null;
  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });
  const settle = (result) => {
    if (settled) {
      return;
    }
    settled = true;
    if (timeout !== null) {
      clearTimeout(timeout);
      timeout = null;
    }
    readyResolve(result);
  };
  const finishPending = (result) => {
    for (const entry of pending.splice(0)) {
      clearTimeout(entry.timer);
      entry.resolve(result);
    }
  };
  const dispose = () => {
    try {
      helper.stdin?.end();
    } catch {
      // Already closed.
    }
    try {
      helper.kill();
    } catch {
      // Already gone.
    }
  };
  let stdoutBuffer = '';
  helper.stdout?.on('data', (chunk) => {
    stdoutBuffer += chunk.toString('utf8');
    let newline = stdoutBuffer.indexOf('\n');
    while (newline !== -1) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (!settled) {
        if (line.startsWith('ASSIGNED')) {
          assigned = true;
          settle({ ok: true, reason: null });
        } else if (line.startsWith('FAIL')) {
          settle({ ok: false, reason: line });
        }
      } else if (line.startsWith('SWEEP ') || line.startsWith('TREE ')) {
        const kind = line.slice(0, line.indexOf(' '));
        const body = line.slice(kind.length + 1).trim();
        const entry = pending.shift();
        if (entry !== undefined && entry.kind === kind) {
          clearTimeout(entry.timer);
          if (body.startsWith('killed=')) {
            entry.resolve({ ok: true, killed: Number(body.slice('killed='.length)) || 0, reason: null });
          } else {
            entry.resolve({ ok: false, killed: 0, reason: body });
          }
        } else if (entry !== undefined) {
          // A reply for a different request than expected: answer it plainly and
          // let the waiting caller time out.
          clearTimeout(entry.timer);
          entry.resolve({ ok: false, killed: 0, reason: `unexpected reply ${line}` });
        }
      }
      newline = stdoutBuffer.indexOf('\n');
    }
  });
  helper.stderr?.on('data', (chunk) => {
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-400);
  });
  helper.on('error', (error) => {
    settle({ ok: false, reason: `helper error: ${error?.message ?? String(error)}` });
  });
  helper.on('exit', (code) => {
    const detail = tailText(stderrTail);
    settle({
      ok: false,
      reason: `helper exited (${String(code)})${detail === '' ? '' : `: ${detail}`}`,
    });
    assigned = false;
    finishPending({ ok: false, killed: 0, reason: 'job guard exited' });
  });
  timeout = setTimeout(() => {
    settle({ ok: false, reason: `helper did not answer within ${timeoutMs} ms` });
  }, timeoutMs);
  timeout.unref?.();
  ready.then((result) => {
    if (!result.ok) {
      dispose();
      return;
    }
    // Keep the guard from holding the event loop open on its own; the broker's
    // stdin pipe does that while it should live. The pipes stay readable.
    for (const stream of [helper.stdin, helper.stdout, helper.stderr]) {
      try {
        stream?.unref?.();
      } catch {
        // Not a handle-backed stream.
      }
    }
    try {
      helper.unref();
    } catch {
      // Nothing to unref.
    }
  });
  const request = (kind, command, requestTimeoutMs) => {
    if (!assigned) {
      return Promise.resolve({ ok: false, killed: 0, reason: 'job guard unavailable' });
    }
    return new Promise((resolve) => {
      const entry = {
        kind,
        resolve,
        timer: setTimeout(() => {
          const index = pending.indexOf(entry);
          if (index >= 0) {
            pending.splice(index, 1);
          }
          resolve({ ok: false, killed: 0, reason: `${kind.toLowerCase()} timed out` });
        }, requestTimeoutMs),
      };
      pending.push(entry);
      try {
        helper.stdin.write(`${command}\n`);
      } catch (error) {
        const index = pending.indexOf(entry);
        if (index >= 0) {
          pending.splice(index, 1);
        }
        clearTimeout(entry.timer);
        resolve({
          ok: false,
          killed: 0,
          reason: `${kind.toLowerCase()} write failed: ${error?.message ?? String(error)}`,
        });
      }
    });
  };
  // Terminate every process in the job except the broker. Only call it while
  // shutting down: a new backend spawned meanwhile would be a job member too.
  const sweep = (sweepTimeoutMs = 2500) => request('SWEEP', 'SWEEP', sweepTimeoutMs);
  // Terminate the descendants of the launcher pid `pid` (which already exited)
  // as found by one parent-id snapshot; nothing else is touched.
  const killTree = (pid, killTimeoutMs = 2500) => {
    if (!Number.isInteger(pid) || pid < 1) {
      return Promise.resolve({ ok: false, killed: 0, reason: 'no process id' });
    }
    return request('TREE', `TREE ${pid}`, killTimeoutMs);
  };
  return {
    active: true,
    pid: helper.pid ?? null,
    reason: null,
    ready,
    sweep,
    killTree,
    dispose,
  };
}

// --- L3/L5: the Camoufox launcher's supervision of its child -----------------
//
// Windows only (the caller keeps POSIX as it was). The launcher relays its own
// stdin into the child AND the child's stdout back to its own stdout, so it sees
// both directions of the protocol without stealing a byte from the wrapper. It
// ends the child's stdin on a broker EOF, and exits after `idleMs` without
// client activity; after `graceMs` the child's tree is killed.
//
// Idle means: no client request or notification for idleMs AND no client
// request still waiting for its answer. The client's answers to the wrapper's
// 3 s heartbeat pings are JSON-RPC responses, not activity; client pings are
// not activity either. A tools/call in flight suspends the idle clock until
// the backend answers it, so a long browser action is never cut at the
// threshold.
//
// What one relayed line means. `direction` 'client' is a line the client sent
// (relayed to the backend); 'server' is a line the backend wrote to stdout
// (relayed to the client):
//   - 'activity': a client notification, or a line that is not a known shape
//     (never taken as evidence of idleness);
//   - { kind: 'request', id }: a client request; the backend owes a response;
//   - { kind: 'response', id }: the backend's answer to a client request;
//   - null: nothing for the idle clock (heartbeat ping requests and their
//     answers, server notifications, blank lines).
export function classifyTrafficLine(line, direction) {
  const text = typeof line === 'string' ? line.trim() : '';
  if (text === '') {
    return null;
  }
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return direction === 'client' ? 'activity' : null;
  }
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return direction === 'client' ? 'activity' : null;
  }
  const id = message.id;
  const hasId = id !== undefined && id !== null;
  if (typeof message.method === 'string') {
    if (hasId) {
      if (direction !== 'client') {
        return null;
      }
      return message.method === 'ping' ? null : { kind: 'request', id: String(id) };
    }
    return direction === 'client' ? 'activity' : null;
  }
  if (hasId) {
    // A response. From the client it answers a server request (the wrapper's
    // heartbeat ping); from the server it answers a client request.
    return direction === 'server' ? { kind: 'response', id: String(id) } : null;
  }
  return direction === 'client' ? 'activity' : null;
}

// Split a relayed byte stream into lines without modifying it, and report one
// event per line through `onEvent`. Bounded: a single line longer than
// `maxBuffered` bytes counts as one client activity event and leaves the
// scanner's buffer; the bytes themselves were already relayed untouched.
export function createTrafficScanner(direction, onEvent, maxBuffered = 1 << 20) {
  const decoder = new StringDecoder('utf8');
  let tail = '';
  const handle = (line) => {
    const event = classifyTrafficLine(line, direction);
    if (event !== null) {
      onEvent(event);
    }
  };
  return {
    push(chunk) {
      tail += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      let newline = tail.indexOf('\n');
      while (newline !== -1) {
        const line = tail.slice(0, newline);
        tail = tail.slice(newline + 1);
        handle(line);
        newline = tail.indexOf('\n');
      }
      if (tail.length > maxBuffered) {
        tail = '';
        if (direction === 'client') {
          onEvent('activity');
        }
      }
    },
    flush() {
      tail += decoder.end();
      if (tail !== '') {
        handle(tail);
        tail = '';
      }
    },
  };
}

export function superviseWindowsChild(options) {
  const {
    child,
    input = process.stdin,
    output = process.stdout,
    idleMs = BACKEND_IDLE_DEFAULT_MS,
    graceMs = LAUNCHER_SHUTDOWN_GRACE_MS,
    log = () => {},
    exit = (code) => process.exit(code),
    killTree = (pid) => killProcessTree(pid, { log }),
  } = options;
  let shuttingDown = false;
  let idleTimer = null;
  let graceTimer = null;
  // Client request ids whose answer has not crossed stdout yet.
  const inFlight = new Set();
  // `immediate` is the idle reaper's path: the worker has answered tools/list,
  // and the pinned wrapper does not act on stdin EOF after that (measured), so
  // ending its stdin only keeps a shutting-down launcher alive in front of the
  // broker; the tree is killed at once instead. The broker-EOF path keeps the
  // grace so a wrapper that does honour EOF can close its browser cleanly.
  function shutdown(reason, exitCode = 0, immediate = false) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    log(`${reason}; ${immediate ? 'killing the backend tree' : `closing the backend (grace ${graceMs} ms)`}`);
    try {
      child.stdin.end();
    } catch {
      // Already closed.
    }
    if (immediate) {
      log(`killing its process tree pid=${String(child.pid)}`);
      const result = killTree(child.pid);
      exit(result !== null && typeof result === 'object' && result.ok === false ? 1 : exitCode);
      return;
    }
    graceTimer = setTimeout(() => {
      log(`the backend did not exit within ${graceMs} ms; killing its process tree pid=${String(child.pid)}`);
      const result = killTree(child.pid);
      exit(result !== null && typeof result === 'object' && result.ok === false ? 1 : exitCode);
    }, graceMs);
    graceTimer.unref?.();
  }
  // (Re)start the idle clock, unless the reaper is off, a shutdown runs or a
  // client request is still waiting for its answer.
  function armIdle() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (idleMs <= 0 || shuttingDown || inFlight.size > 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inFlight.size > 0 || shuttingDown) {
        return;
      }
      shutdown(`no client activity for ${idleMs} ms (${BACKEND_IDLE_ENV}); idle reaper`, 0, true);
    }, idleMs);
    idleTimer.unref?.();
  }
  const clientScanner =
    idleMs > 0
      ? createTrafficScanner('client', (event) => {
          if (event === 'activity') {
            armIdle();
            return;
          }
          inFlight.add(event.id);
          armIdle();
        })
      : null;
  const serverScanner =
    idleMs > 0
      ? createTrafficScanner('server', (event) => {
          if (event !== 'activity' && event.kind === 'response') {
            inFlight.delete(event.id);
            if (inFlight.size === 0) {
              armIdle();
            }
          }
        })
      : null;
  input.on('data', (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    if (clientScanner !== null) {
      clientScanner.push(buffer);
    }
    if (shuttingDown) {
      return;
    }
    try {
      if (!child.stdin.write(buffer)) {
        input.pause();
      }
    } catch (error) {
      log(`failed to forward client input to the backend: ${error?.message ?? String(error)}`);
    }
  });
  child.stdin.on('drain', () => {
    if (!shuttingDown) {
      input.resume();
    }
  });
  child.stdin.on('error', (error) => {
    if (!shuttingDown) {
      log(`backend stdin error: ${error?.message ?? String(error)}`);
    }
  });
  input.on('end', () => {
    if (clientScanner !== null) {
      clientScanner.flush();
    }
    shutdown('the broker closed this launcher stdin');
  });
  input.on('close', () => {
    shutdown('this launcher stdin closed');
  });
  input.on('error', (error) => {
    log(`launcher stdin error: ${error?.message ?? String(error)}`);
    shutdown('this launcher stdin failed');
  });
  if (child.stdout !== null && child.stdout !== undefined) {
    child.stdout.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (serverScanner !== null) {
        serverScanner.push(buffer);
      }
      try {
        if (!output.write(buffer)) {
          child.stdout.pause();
        }
      } catch (error) {
        log(`failed to forward backend output: ${error?.message ?? String(error)}`);
      }
    });
    output.on?.('drain', () => {
      child.stdout.resume();
    });
    child.stdout.on('end', () => {
      if (serverScanner !== null) {
        serverScanner.flush();
      }
    });
    child.stdout.on('error', (error) => {
      log(`backend stdout error: ${error?.message ?? String(error)}`);
    });
  }
  armIdle();
  return {
    shutdown,
    get shuttingDown() {
      return shuttingDown;
    },
  };
}

// --- L6: stale runtime-lease sweep ------------------------------------------
//
// The Camoufox launcher writes `.lease-<pid>.json` into its venv generation
// (lib/provision.mjs writeRuntimeLease). A launcher that was hard-killed can
// leave an orphaned process (and that file) behind. At start, a lease is swept
// only when the holder's ancestry is verifiably gone:
//   - the pid is dead: the lease file is removed, nothing is killed;
//   - the pid is alive but its command line is not a launcher: the pid was
//     recycled; the lease file is removed, the process is never touched;
//   - the pid is alive and is a launcher, and the process that actually created
//     it is still alive: a legitimate session (any profile) - left alone;
//   - the pid is alive, is a launcher, and its actual parent is gone: an orphan
//     - `taskkill /T /F` on it, lease removed.
// Unknown probe results always mean "leave it alone".
export const RUNTIME_LEASE_PATTERN = /^\.lease-(\d+)\.json$/u;

export function isCamoufoxLauncherCommandLine(commandLine) {
  return typeof commandLine === 'string' && commandLine.toLowerCase().includes('launch-camoufox');
}

export function isNodeProcessName(name) {
  if (typeof name !== 'string' || name.trim() === '') {
    return null;
  }
  const lower = name.trim().toLowerCase();
  return lower === 'node.exe' || lower === 'node';
}

function normalizeProcessRow(parsed) {
  if (parsed === null || typeof parsed !== 'object') {
    return null;
  }
  return {
    parentPid: Number.isInteger(parsed.parent) ? parsed.parent : Number(parsed.parent),
    commandLine: typeof parsed.commandLine === 'string' ? parsed.commandLine : '',
    name: typeof parsed.name === 'string' ? parsed.name : '',
  };
}

export function defaultProcessInfoBatch(pids) {
  const unique = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  const map = new Map();
  if (unique.length === 0) {
    return map;
  }
  try {
    const filter = unique.map((p) => `ProcessId=${p}`).join(' OR ');
    const script =
      `@(Get-CimInstance Win32_Process -Filter "${filter}") | ForEach-Object { ` +
      '[pscustomobject]@{ pid = [int64]$_.ProcessId; parent = [int64]$_.ParentProcessId; ' +
      'name = [string]$_.Name; commandLine = [string]$_.CommandLine } } | ConvertTo-Json -Compress';
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    if (result.status !== 0 || typeof result.stdout !== 'string' || result.stdout.trim() === '') {
      return map;
    }
    const parsed = JSON.parse(result.stdout.trim());
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    for (const row of rows) {
      const pid = Number(row?.pid);
      const info = normalizeProcessRow(row);
      if (Number.isInteger(pid) && pid > 0 && info !== null) {
        map.set(pid, info);
      }
    }
  } catch {
    return map;
  }
  return map;
}

function defaultProcessInfo(pid) {
  return defaultProcessInfoBatch([pid]).get(Number(pid)) ?? null;
}

function defaultRemove(file) {
  try {
    rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function sweepStaleRuntimeLeases(target, options = {}) {
  const {
    platform = process.platform,
    readdir = (dir) => readdirSync(dir),
    readFile = (file) => readFileSync(file, 'utf8'),
    remove = defaultRemove,
    isAlive = defaultPidAlive,
    processInfo = null,
    killTree = (pid) => killProcessTree(pid, { log: options.log }),
    log = () => {},
    selfPid = process.pid,
  } = options;
  const result = { removed: [], killed: [], kept: [], skipped: [] };
  if (platform !== 'win32') {
    return result;
  }
  let names;
  try {
    names = readdir(target);
  } catch {
    return result;
  }
  const liveEntries = [];
  for (const name of [...names].sort()) {
    const match = RUNTIME_LEASE_PATTERN.exec(name);
    if (match === null) {
      continue;
    }
    const file = path.join(target, name);
    let lease = null;
    try {
      lease = JSON.parse(readFile(file));
    } catch {
      lease = null;
    }
    const recordPid = lease !== null && Number.isInteger(lease?.pid) ? lease.pid : Number(match[1]);
    const pid = Number.isInteger(recordPid) && recordPid > 0 ? recordPid : Number(match[1]);
    if (!Number.isInteger(pid) || pid < 1 || pid === selfPid) {
      result.kept.push(name);
      continue;
    }
    if (!isAlive(pid)) {
      if (remove(file)) {
        result.removed.push(name);
        log(`removed the stale runtime lease ${name} of the exited process ${pid}`);
      } else {
        result.kept.push(name);
      }
      continue;
    }
    liveEntries.push({ name, file, lease, pid });
  }
  if (liveEntries.length === 0) {
    return result;
  }
  // Batch all alive lease PIDs into one CIM query on Windows so N leases pay
  // one PowerShell startup instead of N sequential calls.
  const lookup =
    typeof processInfo === 'function'
      ? (pid) => processInfo(pid)
      : (() => {
          const batch = defaultProcessInfoBatch(liveEntries.map((entry) => entry.pid));
          return (pid) => batch.get(pid) ?? null;
        })();
  for (const { name, file, lease, pid } of liveEntries) {
    const info = lookup(pid);
    if (info === null || typeof info !== 'object') {
      result.skipped.push(name);
      continue;
    }
    const cmd = typeof info.commandLine === 'string' ? info.commandLine : '';
    if (cmd === '') {
      // Elevated/SYSTEM Windows processes return an empty CommandLine when
      // queried from a standard token (e.g. spoolsv.exe, tailscaled.exe). If
      // the image name is clearly not node.exe, the PID was recycled; remove
      // only the stale lease file and never touch the process.
      const isNode = isNodeProcessName(info.name);
      if (isNode === false) {
        if (remove(file)) {
          result.removed.push(name);
          log(
            `removed the stale runtime lease ${name}: process ${pid} (${info.name}) is not a Camoufox launcher (pid reused)`,
          );
        } else {
          result.kept.push(name);
        }
        continue;
      }
      result.skipped.push(name);
      continue;
    }
    if (!isCamoufoxLauncherCommandLine(cmd)) {
      if (remove(file)) {
        result.removed.push(name);
        log(
          `removed the stale runtime lease ${name}: process ${pid} is not a Camoufox launcher (pid reused)`,
        );
      } else {
        result.kept.push(name);
      }
      continue;
    }
    const parentPid = info.parentPid;
    if (!Number.isInteger(parentPid) || parentPid < 1 || isAlive(parentPid)) {
      // A live creator above it: a legitimate session on some profile. Never
      // touch it.
      result.kept.push(name);
      continue;
    }
    const recordedParent = Number.isInteger(lease?.ppid) && lease.ppid > 0 ? lease.ppid : null;
    if (recordedParent !== null && recordedParent !== parentPid && isAlive(recordedParent)) {
      // The lease does not describe this live process and its recorded creator
      // is still running: an inconsistent state, so fail closed and leave it.
      result.skipped.push(name);
      continue;
    }
    const kill = killTree(pid);
    if (kill !== null && typeof kill === 'object' && kill.ok === false) {
      result.skipped.push(name);
      log(
        `could not stop the orphaned Camoufox launcher pid ${pid} named by ${name}: ` +
          `${kill.detail ?? 'taskkill failed'}`,
      );
      continue;
    }
    result.killed.push({ name, pid });
    log(
      `stopped the orphaned Camoufox launcher pid ${pid} named by ${name}: its parent process ${parentPid} is gone`,
    );
    if (remove(file)) {
      result.removed.push(name);
    }
  }
  return result;
}
