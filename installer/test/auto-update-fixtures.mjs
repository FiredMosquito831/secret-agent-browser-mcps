// Fixtures for the auto-update tests: a tiny deterministic tar.gz writer, a
// synthetic candidate package builder (real shim files from installer/dist/bin)
// and a local HTTP registry on 127.0.0.1. No real npm registry is contacted.
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join, resolve, dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import { INSTALLER_ROOT, SCHEMA_FROM } from './helpers.mjs';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const sha512base64 = (bytes) => createHash('sha512').update(bytes).digest('base64');
export const sha1hex = (bytes) => createHash('sha1').update(bytes).digest('hex');

function writeOctal(buffer, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, '0');
  buffer.write(text.slice(-(length - 1)), offset, length - 1, 'ascii');
  buffer[offset + length - 1] = 0;
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  for (;;) {
    const text = String(length) + body;
    if (Buffer.byteLength(text) === length) return Buffer.from(text, 'utf8');
    length = Buffer.byteLength(text);
  }
}

function headerFor(name, { size = 0, type = '0', mode = 0o644, prefix = '', linkname = '', paxSize } = {}) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, paxSize ?? size);
  writeOctal(header, 136, 12, 0o14530000000);
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  if (linkname) header.write(linkname, 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) header.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += header[index];
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function splitUstar(name) {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: '' };
  let at = name.lastIndexOf('/');
  while (at > 0) {
    const prefix = name.slice(0, at);
    const rest = name.slice(at + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) return { name: rest, prefix };
    at = name.lastIndexOf('/', at - 1);
  }
  return null;
}

// entries: [{ name, data?, type?, linkname?, forcePax? }]
export function buildTar(entries) {
  const blocks = [];
  let index = 0;
  for (const entry of entries) {
    const type = entry.type ?? '0';
    const data = entry.data === undefined ? Buffer.alloc(0) : Buffer.from(entry.data);
    const name = entry.name;
    const long = Buffer.byteLength(name) > 100 || entry.forcePax;
    const split = long ? splitUstar(name) : { name, prefix: '' };
    if (
      long &&
      (entry.forcePax ||
        !split ||
        Buffer.byteLength(split.name) > 100 ||
        Buffer.byteLength(split.prefix) > 155)
    ) {
      const pax = paxRecord('path', name);
      const paxName = `PaxHeaders/${index}`;
      blocks.push(headerFor(paxName, { size: pax.length, type: 'x' }));
      const padded = Buffer.alloc(Math.ceil(pax.length / 512) * 512);
      pax.copy(padded);
      blocks.push(padded);
      blocks.push(
        headerFor(Buffer.from(name).subarray(0, 99).toString('utf8'), {
          size: data.length,
          type,
          linkname: entry.linkname ?? '',
        }),
      );
    } else {
      blocks.push(
        headerFor(split.name, {
          size: data.length,
          type,
          prefix: split.prefix,
          linkname: entry.linkname ?? '',
        }),
      );
    }
    if (data.length > 0) {
      const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
      data.copy(padded);
      blocks.push(padded);
    }
    index += 1;
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

export function buildTarGz(entries) {
  return gzipSync(buildTar(entries), { level: 9 });
}

async function walkFiles(root, prefix = '') {
  const result = [];
  let entries;
  try {
    entries = await readdir(join(root, prefix), { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return result;
    throw error;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...(await walkFiles(root, relative)));
    else if (entry.isFile()) result.push(relative);
  }
  return result;
}

let cachedBin = null;
async function realBinFiles() {
  if (cachedBin) return cachedBin;
  const distBin = join(INSTALLER_ROOT, 'dist', 'bin');
  const files = new Map();
  for (const relative of await walkFiles(distBin)) {
    files.set(relative, await readFile(join(distBin, ...relative.split('/'))));
  }
  cachedBin = files;
  return files;
}

export function defaultBrokerSource(pluginVersion) {
  return `process.stderr.write('SABM_BROKER=${pluginVersion};' + (process.env.STEALTH_ENGINE ?? 'none') + ';' + (process.env.STEALTH_DATA_DIR ?? 'none') + '\\n');\n`;
}

// Synthetic candidate package:
//   package/package.json
//   package/dist/bundle.json (full sha256 map of the engine tree)
//   package/dist/engine/<pluginVersion>/{.claude-plugin/plugin.json,.mcp.json,broker.mjs}
//   package/dist/bin/** (the real shim files built into installer/dist/bin)
export async function makeCandidate({
  version,
  pluginVersion,
  broker,
  extraEngine = {},
  omitEngine = [],
  omitBin = [],
} = {}) {
  const realManifest = JSON.parse(await readFile(join(SCHEMA_FROM, '.claude-plugin', 'plugin.json'), 'utf8'));
  const realMcp = await readFile(join(SCHEMA_FROM, '.mcp.json'));
  const engine = new Map();
  engine.set(
    '.claude-plugin/plugin.json',
    Buffer.from(JSON.stringify({ ...realManifest, version: pluginVersion }, null, 2) + '\n'),
  );
  engine.set('.mcp.json', realMcp);
  engine.set('broker.mjs', Buffer.from(broker ?? defaultBrokerSource(pluginVersion)));
  for (const [relative, data] of Object.entries(extraEngine)) {
    engine.set(relative, Buffer.from(data));
  }
  for (const omit of omitEngine) engine.delete(omit);
  const files = {};
  for (const relative of [...engine.keys()].sort((a, b) => a.localeCompare(b))) {
    files[relative] = sha256(engine.get(relative));
  }
  const bundle = {
    schema: 'sabm-bundle/1',
    cliVersion: version,
    pluginVersion,
    files,
  };
  const bin = await realBinFiles();
  const entries = new Map();
  entries.set(
    'package.json',
    Buffer.from(
      JSON.stringify({ name: 'secret-agent-browser-mcps', version, type: 'module', bin: {} }) + '\n',
    ),
  );
  entries.set('dist/bundle.json', Buffer.from(JSON.stringify(bundle, null, 2) + '\n'));
  for (const [relative, data] of engine) {
    entries.set(`dist/engine/${pluginVersion}/${relative}`, data);
  }
  for (const [relative, data] of bin) {
    if (omitBin.includes(relative)) continue;
    entries.set(`dist/bin/${relative}`, data);
  }
  return { version, pluginVersion, engine, bundle, entries };
}

export function tarForCandidate(candidate, { extraEntries = [], mutate } = {}) {
  const entries = [];
  for (const [relative, data] of candidate.entries) {
    entries.push({ name: `package/${relative}`, data });
  }
  if (mutate) mutate(entries, candidate);
  entries.push(...extraEntries);
  return buildTarGz(entries);
}

export function metadataFor(candidate, tarballBytes, registryBase, extra = {}) {
  const version = candidate.version;
  const metadata = {
    name: 'secret-agent-browser-mcps',
    version,
    'dist-tags': { latest: version },
    dist: {
      tarball: `${registryBase}/secret-agent-browser-mcps/-/secret-agent-browser-mcps-${version}.tgz`,
      integrity: `sha512-${sha512base64(tarballBytes)}`,
      shasum: sha1hex(tarballBytes),
    },
  };
  return { ...metadata, ...extra };
}

function deferred() {
  let resolvePromise;
  const promise = new Promise((resolveValue) => {
    resolvePromise = resolveValue;
  });
  return { promise, resolve: resolvePromise };
}

export async function startRegistry() {
  const state = {
    metadata: null,
    tarball: null,
    requests: [],
    hang: false,
    gate: null,
    gateOnTarball: false,
    tarballReached: deferred(),
    statusOverride: null,
  };
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    state.requests.push({ method: request.method, url: request.url });
    if (state.hang) return;
    if (request.url?.endsWith('/latest')) {
      if (state.statusOverride) {
        response.writeHead(state.statusOverride);
        response.end('error');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(state.metadata);
      return;
    }
    if (request.url?.endsWith('.tgz')) {
      if (state.gateOnTarball) {
        state.tarballReached.resolve();
        await state.gate.promise;
      }
      if (state.statusOverride) {
        response.writeHead(state.statusOverride);
        response.end('error');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(state.tarball);
      return;
    }
    response.writeHead(404);
    response.end('not found');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    state,
    setCandidate(candidate, options = {}) {
      const tarball = tarForCandidate(candidate, options);
      state.tarball = tarball;
      state.metadata = JSON.stringify(metadataFor(candidate, tarball, url, options.metadata));
      return tarball;
    },
    setRaw({ metadata, tarball }) {
      if (metadata !== undefined) state.metadata = metadata;
      if (tarball !== undefined) state.tarball = tarball;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

// A data root with current.json pointing at an old generation and a minimal
// old engine tree that must be retained across updates.
export async function makeOldRoot({ cliVersion = '0.9.0', pluginVersion = '0.0.1' } = {}) {
  const testsScratch = resolve(INSTALLER_ROOT, '..', '..', '.scratch', 'pr7-auto-update-tests');
  await mkdir(testsScratch, { recursive: true });
  const base = await mkdtemp(join(testsScratch, 'root-'));
  const root = join(base, 'root');
  const oldEngine = join(root, 'engine', pluginVersion);
  await mkdir(join(oldEngine, '.claude-plugin'), { recursive: true });
  await mkdir(join(root, 'bin'), { recursive: true });
  await mkdir(join(root, 'profiles', 'default'), { recursive: true });
  await mkdir(join(root, 'settings.d'), { recursive: true });
  const files = {
    'broker.mjs': 'process.stderr.write("OLD_BROKER\\n");\n',
    '.claude-plugin/plugin.json': JSON.stringify({ name: 'cloakbrowser', version: pluginVersion }) + '\n',
    '.mcp.json': JSON.stringify({ cloakbrowser: { command: 'node', args: ['broker.mjs'], env: {} } }) + '\n',
  };
  const hashes = {};
  for (const [relative, text] of Object.entries(files)) {
    await writeFile(join(oldEngine, ...relative.split('/')), text);
    hashes[relative] = sha256(Buffer.from(text));
  }
  for (const relative of await walkFiles(join(INSTALLER_ROOT, 'dist', 'bin'))) {
    const data = await readFile(join(INSTALLER_ROOT, 'dist', 'bin', ...relative.split('/')));
    await mkdir(dirname(join(root, 'bin', ...relative.split('/'))), { recursive: true });
    await writeFile(join(root, 'bin', ...relative.split('/')), data);
  }
  await writeFile(join(root, 'profiles', 'default', 'marker'), 'keep-me');
  await writeFile(join(root, 'settings.d', 'codex.json'), '{"version":1,"settings":{}}\n');
  const current = { schema: 'sabm-current/1', cliVersion, pluginVersion, sha256: 'old-sha' };
  await writeFile(join(root, 'current.json'), `${JSON.stringify(current, null, 2)}\n`);
  return { base, root, oldEngine, oldPluginVersion: pluginVersion, oldCurrent: current, oldHashes: hashes };
}

export async function listDir(path) {
  try {
    return (await readdir(path)).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

export const AUTO_UPDATE_SOURCE = resolve(INSTALLER_ROOT, 'src', 'auto-update.mjs');
