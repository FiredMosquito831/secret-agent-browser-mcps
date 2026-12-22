import { spawn } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { holdEngineLock, manifestProfileLock } from '@tests/helpers/engine-lock-holder.js';

interface JsonRpcResponse {
  id?: number;
  result?: {
    content?: { type: string; text?: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

interface BrokerSession {
  request: (method: string, params?: Record<string, unknown>) => Promise<JsonRpcResponse>;
  stderr: () => string;
  close: () => Promise<void>;
}

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const camoufoxDir = path.join(repoRoot, 'plugins', 'camoufox');

const STUB_SOURCE = `import readline from 'node:readline';
const TOOLS = ['browser_navigate', 'browser_close'];
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }
function handle(message) {
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'stub-retire', version: '0.0.0' },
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
  if (message.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: message.id, result: {
      content: [{ type: 'text', text: 'ok' }],
      ...(message.params?.name === 'browser_close' ? { _meta: { isClose: true } } : {}),
    } });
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

function createStubPlugin(root: string): string {
  const pluginDir = path.join(root, 'plugin');
  mkdirSync(path.join(pluginDir, 'engines'), { recursive: true });
  mkdirSync(path.join(pluginDir, 'lib'), { recursive: true });
  copyFileSync(path.join(camoufoxDir, 'broker.mjs'), path.join(pluginDir, 'broker.mjs'));
  copyFileSync(path.join(camoufoxDir, 'engine-registry.mjs'), path.join(pluginDir, 'engine-registry.mjs'));
  copyFileSync(path.join(camoufoxDir, 'plugin-config.json'), path.join(pluginDir, 'plugin-config.json'));
  for (const file of ['camoufox.json', 'profiles.json']) {
    copyFileSync(path.join(camoufoxDir, 'engines', file), path.join(pluginDir, 'engines', file));
  }
  const sharedLib = path.join(repoRoot, 'shared', 'core', 'lib');
  for (const file of readdirSync(sharedLib)) {
    if (file.endsWith('.mjs')) {
      copyFileSync(path.join(sharedLib, file), path.join(pluginDir, 'lib', file));
    }
  }
  writeFileSync(path.join(pluginDir, 'launch-camoufox.mjs'), STUB_SOURCE);
  return pluginDir;
}

function startBroker(pluginDir: string, dataDir: string, profileDir: string): BrokerSession {
  const child = spawn(process.execPath, [path.join(pluginDir, 'broker.mjs')], {
    cwd: dataDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CLAUDE_PLUGIN_DATA: dataDir,
      STEALTH_ENGINE: 'camoufox',
      STEALTH_PROCESS_JOB: '0',
      PLAYWRIGHT_MCP_USER_DATA_DIR: profileDir,
      STEALTH_PROFILE_ISOLATION: 'shared',
    },
  });
  let stderrText = '';
  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });
  let nextId = 1;
  const pending = new Map<number, (message: JsonRpcResponse) => void>();
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (line.trim() === '') return;
    const message = JSON.parse(line) as JsonRpcResponse;
    if (typeof message.id === 'number' && pending.has(message.id)) {
      const resolve = pending.get(message.id)!;
      pending.delete(message.id);
      resolve(message);
    }
  });
  const session: BrokerSession = {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    stderr: () => stderrText,
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill();
            resolve();
          }, 2000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      rl.close();
    },
  };
  sessions.push(session);
  return session;
}

describe('scheduleRetireOnClose lock re-check (2.31.5)', () => {
  it.skipIf(process.platform !== 'win32')(
    'cancels retirement and re-latches browserOpen when parent.lock is live again',
    async (t) => {
      const root = tempRoot('retire-cancel-');
      const dataDir = path.join(root, 'data');
      const profileDir = path.join(root, 'profile');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(profileDir, { recursive: true });
      const pluginDir = createStubPlugin(root);
      const session = startBroker(pluginDir, dataDir, profileDir);

      const init = await session.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '0.0.0' },
      });
      expect(init.error).toBeUndefined();
      await session.request('tools/list', {});

      // Trigger browser_close (which schedules retire in 2000 ms).
      const closeRes = await session.request('tools/call', { name: 'browser_close', arguments: {} });
      expect(closeRes.error).toBeUndefined();

      // Re-acquire parent.lock before the 2000 ms retire timer fires.
      const lockFile = path.join(profileDir, 'parent.lock');
      writeFileSync(lockFile, '');
      const holder = await holdEngineLock(t, {
        file: lockFile,
        profileDir,
        descriptor: manifestProfileLock('camoufox'),
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        expect(session.stderr()).toContain('browser-close retire cancelled: engine lock is live again');
        expect(session.stderr()).not.toContain('retiring launcher');

        const statusRes = await session.request('tools/call', {
          name: 'browser_engine_status',
          arguments: {},
        });
        const status = statusRes.result?.structuredContent;
        expect(status).toBeDefined();
        expect(status?.browserOpen).toBe(true);
        expect(status?.backendState).toBe('running');
      } finally {
        await holder.stop();
      }
    },
  );
});
