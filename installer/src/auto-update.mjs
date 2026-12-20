// Automatic runtime updates for every shim entry sharing one installer data
// root. The shim calls runAutoUpdate() before it spawns a broker: at most once
// per 24 h per root it asks the npm registry for the latest stable release of
// secret-agent-browser-mcps, and when that release is newer it downloads the
// published tarball, verifies it against the registry's sha512 integrity and
// every engine file against dist/bundle.json's sha256, stages the engine
// generation and the shim files under the root, and finally swaps current.json
// with one atomic rename. Any failure, offline state or timeout leaves the
// current selection untouched. This module is copied into <dataRoot>/bin
// beside shim-runtime.mjs, so it imports Node built-ins only and never runs
// npm or any lifecycle script.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { hostname } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const PACKAGE_NAME = 'secret-agent-browser-mcps';
export const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
export const CURRENT_SCHEMA = 'sabm-current/1';
export const STATE_SCHEMA = 'sabm-update-state/1';
export const LOCK_SCHEMA = 'sabm-update-lock/1';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const METADATA_TIMEOUT_MS = 2500;
export const DOWNLOAD_TIMEOUT_MS = 10000;
export const LOCK_STALE_MS = 5 * 60 * 1000;
export const STAGING_STALE_MS = 60 * 60 * 1000;
export const MAX_METADATA_BYTES = 2 * 1024 * 1024;
export const MAX_TARBALL_BYTES = 8 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
export const MAX_TAR_ENTRIES = 5000;
export const MAX_BACKUPS = 3;
export const REQUIRED_SHIM_FILES = ['run.mjs', 'shim-runtime.mjs', 'auto-update.mjs', 'envelope.mjs'];

const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no', 'disabled']);
const STABLE_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const BACKUP_PREFIX = 'current.json.sabm-backup-';

export class UpdateError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'UpdateError';
    this.kind = kind;
  }
}

function fail(kind, message) {
  throw new UpdateError(kind, message);
}

// --- settings -----------------------------------------------------------------

export function resolveAutoUpdateEnabled(env = process.env) {
  const raw = env?.STEALTH_AUTO_UPDATE;
  if (raw === undefined || String(raw).trim() === '') {
    return { enabled: true, source: 'default', raw: null };
  }
  const text = String(raw).trim();
  if (DISABLED_VALUES.has(text.toLowerCase())) {
    return { enabled: false, source: 'env', raw: text };
  }
  return { enabled: true, source: 'env', raw: text };
}

export function resolveRegistryUrl(env = process.env) {
  const raw = env?.STEALTH_AUTO_UPDATE_REGISTRY;
  if (raw === undefined || String(raw).trim() === '') {
    return { ok: true, base: DEFAULT_REGISTRY, source: 'default' };
  }
  const text = String(raw).trim();
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return {
      ok: false,
      source: 'env',
      error: 'STEALTH_AUTO_UPDATE_REGISTRY is not a valid URL',
    };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      ok: false,
      source: 'env',
      error: 'STEALTH_AUTO_UPDATE_REGISTRY must use http or https',
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      source: 'env',
      error: 'STEALTH_AUTO_UPDATE_REGISTRY must not contain credentials',
    };
  }
  if (parsed.search || parsed.hash) {
    return {
      ok: false,
      source: 'env',
      error: 'STEALTH_AUTO_UPDATE_REGISTRY must not carry a query or fragment',
    };
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, base: `${parsed.origin}${path}`, source: 'env' };
}

// --- versions and integrity ---------------------------------------------------

export function parseStableVersion(value) {
  if (typeof value !== 'string') return null;
  const match = STABLE_RE.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function parseLooseVersion(value) {
  const match = /^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    String(value).trim(),
  );
  if (!match) return null;
  return {
    core: [Number(match[1] ?? 0), Number(match[2] ?? 0), Number(match[3] ?? 0)],
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

// Numeric semver comparison: core segments numerically, release above its own
// prereleases, numeric identifiers below alphanumeric ones.
export function compareVersions(left, right) {
  const a = parseLooseVersion(left);
  const b = parseLooseVersion(right);
  if (!a || !b) {
    const pa = String(left)
      .split('.')
      .map((part) => Number(part) || 0);
    const pb = String(right)
      .split('.')
      .map((part) => Number(part) || 0);
    for (let index = 0; index < Math.max(pa.length, pb.length); index += 1) {
      const difference = (pa[index] ?? 0) - (pb[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return 0;
  }
  for (let index = 0; index < 3; index += 1) {
    const difference = a.core[index] - b.core[index];
    if (difference !== 0) return difference;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y);
    if (nx) return -1;
    if (ny) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function parseIntegrity(value) {
  if (typeof value !== 'string') return null;
  const tokens = value.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const entries = [];
  for (const token of tokens) {
    const dash = token.indexOf('-');
    if (dash <= 0) return null;
    const algorithm = token.slice(0, dash).toLowerCase();
    const digest = token.slice(dash + 1);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(digest)) return null;
    const bytes = Buffer.from(digest, 'base64');
    if (bytes.length === 0) return null;
    entries.push({ algorithm, digest, bytes });
  }
  return entries;
}

// The registry's dist.integrity must carry at least one sha512 entry and the
// downloaded bytes must match one of them; anything else is refused.
export function verifyIntegrity(body, integrity) {
  const entries = parseIntegrity(integrity);
  if (!entries) return false;
  const sha512 = entries.filter((entry) => entry.algorithm === 'sha512');
  if (sha512.length === 0) return false;
  const actual = createHash('sha512').update(body).digest();
  return sha512.some((entry) => entry.bytes.length === actual.length && timingSafeEqual(entry.bytes, actual));
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Must equal engine.mjs's hashTree: current.json's sha256 field.
export function hashTree(files) {
  const sorted = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  return sha256Hex(Buffer.from(sorted.map(([path, hash]) => `${path}  ${hash}`).join('\n')));
}

// --- HTTP ---------------------------------------------------------------------

function defaultUserAgent() {
  return `${PACKAGE_NAME}-auto-update`;
}

// Bounded GET: a timeout destroys the request and rejects, and a body larger
// than maxBytes is refused without buffering it.
export function requestBuffer(
  urlString,
  { timeoutMs = METADATA_TIMEOUT_MS, maxBytes = MAX_METADATA_BYTES, headers = {} } = {},
) {
  return new Promise((resolvePromise, rejectPromise) => {
    let target;
    try {
      target = new URL(urlString);
    } catch {
      rejectPromise(new UpdateError('invalid-url', 'invalid URL'));
      return;
    }
    const client = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null;
    if (!client) {
      rejectPromise(new UpdateError('invalid-url', `unsupported protocol ${target.protocol}`));
      return;
    }
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    const req = client.request(
      target,
      {
        method: 'GET',
        headers: { 'user-agent': defaultUserAgent(), ...headers },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy();
            finish(
              rejectPromise,
              new UpdateError('response-too-large', `response larger than ${maxBytes} bytes`),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          finish(resolvePromise, {
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', (error) =>
          finish(
            rejectPromise,
            new UpdateError('network', error?.code ?? error?.message ?? 'response error'),
          ),
        );
      },
    );
    timer = setTimeout(() => {
      req.destroy();
      finish(rejectPromise, new UpdateError('timeout', `no response within ${timeoutMs} ms`));
    }, timeoutMs);
    req.on('error', (error) =>
      finish(rejectPromise, new UpdateError('network', error?.code ?? error?.message ?? 'request failed')),
    );
    req.end();
  });
}

// --- update state and lock ----------------------------------------------------

export async function readUpdateState(dataRoot) {
  try {
    const parsed = JSON.parse(await readFile(join(resolve(dataRoot), 'update-check.json'), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== STATE_SCHEMA) {
      return { value: null, error: 'unexpected schema' };
    }
    if (typeof parsed.lastCheckAt !== 'string') {
      return { value: null, error: 'missing lastCheckAt' };
    }
    return { value: parsed, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { value: null, error: null };
    return { value: null, error: error?.code ?? 'unreadable' };
  }
}

function withinThrottle(state, nowMs, intervalMs) {
  if (!state || typeof state.lastCheckAt !== 'string') return false;
  const checkedAt = Date.parse(state.lastCheckAt);
  if (!Number.isFinite(checkedAt)) return false;
  const elapsed = nowMs - checkedAt;
  // A timestamp in the near future (clock skew) still throttles; a far-future
  // timestamp is treated as corrupt rather than pinning the check off.
  if (elapsed < 0) return -elapsed < intervalMs;
  return elapsed < intervalMs;
}

async function writeUpdateState(dataRoot, record) {
  try {
    await atomicWriteBuffer(
      join(resolve(dataRoot), 'update-check.json'),
      Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8'),
    );
  } catch {
    // The state file only throttles checks; failing to write it never blocks
    // the runtime that was just selected.
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function lockIsStale(lockPath, nowMs, staleMs) {
  let info;
  try {
    info = await stat(lockPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw error;
  }
  const age = nowMs - info.mtimeMs;
  if (age > staleMs) return true;
  let record = null;
  try {
    record = JSON.parse(await readFile(lockPath, 'utf8'));
  } catch {
    // A lock created but not yet written is indistinguishable from a crash
    // between open and write; give it a short grace period before stealing.
    return age > 10000;
  }
  if (!record || typeof record !== 'object' || !Number.isInteger(record.pid)) {
    return age > 10000;
  }
  if (record.hostname && record.hostname !== hostname()) return false;
  if (pidAlive(record.pid)) return false;
  return true;
}

export async function acquireUpdateLock(dataRoot, { nowMs = Date.now(), staleMs = LOCK_STALE_MS } = {}) {
  const lockPath = join(resolve(dataRoot), 'update.lock');
  const token = randomBytes(8).toString('hex');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        const record = {
          schema: LOCK_SCHEMA,
          pid: process.pid,
          hostname: hostname(),
          startedAt: new Date(nowMs).toISOString(),
          token,
        };
        await handle.writeFile(`${JSON.stringify(record)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      return {
        acquired: true,
        path: lockPath,
        release: async () => {
          try {
            const text = await readFile(lockPath, 'utf8');
            const held = JSON.parse(text);
            if (held?.token !== token) return;
            await unlink(lockPath);
          } catch {
            // Already gone or unreadable: nothing we own is left to release.
          }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (await lockIsStale(lockPath, nowMs, staleMs)) {
        await rm(lockPath, { force: true }).catch(() => {});
        continue;
      }
      return { acquired: false, release: async () => {} };
    }
  }
  return { acquired: false, release: async () => {} };
}

// --- atomic writes and backups ------------------------------------------------

async function atomicWriteBuffer(path, buffer, mode = 0o644) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.sabm-tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let handle = null;
  try {
    handle = await open(temp, 'w', mode);
    await handle.writeFile(buffer);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, path);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

function stamp(ms) {
  return new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

async function backupCurrentPointer(root, text, nowMs) {
  try {
    if (typeof text !== 'string') return;
    const backupDir = join(root, 'backups');
    await mkdir(backupDir, { recursive: true });
    const name = `${BACKUP_PREFIX}${stamp(nowMs)}-${process.pid}-${randomBytes(3).toString('hex')}`;
    await writeFile(join(backupDir, name), text);
    const mine = (await readdir(backupDir))
      .filter((entry) => entry.startsWith(BACKUP_PREFIX))
      .sort((a, b) => b.localeCompare(a));
    for (const old of mine.slice(MAX_BACKUPS)) {
      await rm(join(backupDir, old), { force: true }).catch(() => {});
    }
  } catch {
    // The previous pointer is informational for a deliberate rollback; the old
    // engine generation is retained regardless.
  }
}

// --- tar.gz extraction (pure JS, validated before any write) ------------------

function tarError(kind, message) {
  return new UpdateError(kind, message);
}

function tarString(buffer, start, length) {
  const slice = buffer.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString('utf8');
}

function tarChecksumOk(header) {
  const storedText = tarString(header, 148, 8).trim();
  if (!/^[0-7]+$/.test(storedText)) return false;
  const stored = parseInt(storedText, 8);
  let unsigned = 0;
  let signed = 0;
  for (let index = 0; index < 512; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : header[index];
    unsigned += byte;
    signed += byte > 127 ? byte - 256 : byte;
  }
  return stored === unsigned || stored === signed;
}

function tarSize(field) {
  if ((field[0] & 0x80) !== 0) {
    let value = BigInt(field[0] & 0x7f);
    for (let index = 1; index < field.length; index += 1) {
      value = (value << 8n) | BigInt(field[index]);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  const text = tarString(field, 0, field.length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) return null;
  const parsed = parseInt(text, 8);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parsePaxRecords(data) {
  const records = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) return null;
    const lengthText = data.subarray(offset, space).toString('ascii');
    if (!/^\d+$/.test(lengthText)) return null;
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || length <= space - offset + 1) return null;
    if (offset + length > data.length) return null;
    if (data[offset + length - 1] !== 0x0a) return null;
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals <= 0) return null;
    records[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return records;
}

// Every entry must be a regular file or a directory under `package/`. Links,
// absolute paths, drive letters and `..` segments are refused here, before any
// byte is written to disk.
function validateTarEntryName(name, { directory = false } = {}) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 1024) {
    throw tarError('invalid-tar-path', 'empty or over-long entry path');
  }
  if (name.includes('\0') || /[\x00-\x1f]/.test(name)) {
    throw tarError('invalid-tar-path', 'control character in entry path');
  }
  if (name.includes('\\')) {
    throw tarError('invalid-tar-path', 'backslash in entry path');
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw tarError('invalid-tar-path', `absolute entry path: ${name}`);
  }
  if (!directory && name.endsWith('/')) {
    throw tarError('invalid-tar-path', `regular file path ends with a slash: ${name}`);
  }
  const trimmed = directory ? name.replace(/\/+$/, '') : name;
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw tarError('path-traversal', `unsafe path segment in entry: ${name}`);
    }
    if (segment.includes(':') || segment.endsWith('.') || segment.endsWith(' ')) {
      throw tarError('invalid-tar-path', `unsafe path segment in entry: ${name}`);
    }
    if (WINDOWS_RESERVED_RE.test(segment)) {
      throw tarError('invalid-tar-path', `reserved device name in entry: ${name}`);
    }
  }
  if (segments[0] !== 'package') {
    throw tarError('invalid-tar-path', `entry outside package/: ${name}`);
  }
  const rest = segments.slice(1);
  if (!directory && rest.length === 0) {
    throw tarError('invalid-tar-path', 'file entry directly at package/');
  }
  return rest.join('/');
}

export async function extractTarGz(
  gzipped,
  destDir,
  { maxEntries = MAX_TAR_ENTRIES, maxTotalBytes = MAX_UNPACKED_BYTES } = {},
) {
  let tar;
  try {
    tar = gunzipSync(gzipped, { maxOutputLength: maxTotalBytes + 1024 * 1024 });
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(String(error?.message))) {
      throw tarError('tar-too-large', 'unpacked tarball exceeds the size bound');
    }
    throw tarError('invalid-gzip', `not a gzip stream (${error?.code ?? 'invalid'})`);
  }
  const files = [];
  const seen = new Set();
  let offset = 0;
  let totalBytes = 0;
  let terminated = false;
  let pendingPax = null;
  let pendingLongName = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    let zeroBlock = true;
    for (let index = 0; index < 512; index += 1) {
      if (header[index] !== 0) {
        zeroBlock = false;
        break;
      }
    }
    if (zeroBlock) {
      offset += 512;
      for (let index = offset; index < tar.length; index += 1) {
        if (tar[index] !== 0) {
          throw tarError('trailing-data', 'non-zero data after the end-of-archive marker');
        }
      }
      terminated = true;
      break;
    }
    if (!tarChecksumOk(header)) {
      throw tarError('invalid-tar-header', 'tar header checksum mismatch');
    }
    const typeflag = String.fromCharCode(header[156]);
    const size = tarSize(header.subarray(124, 136));
    if (size === null || size < 0) {
      throw tarError('invalid-tar-header', 'invalid tar entry size');
    }
    if (size > maxTotalBytes) {
      throw tarError('tar-too-large', 'tar entry exceeds the size bound');
    }
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedSize = Math.ceil(size / 512) * 512;
    if (dataEnd > tar.length || dataStart + paddedSize > tar.length) {
      throw tarError('truncated-tar', 'tar entry extends past the archive end');
    }
    const data = tar.subarray(dataStart, dataEnd);
    offset = dataStart + paddedSize;
    if (typeflag === 'x' || typeflag === 'X') {
      const pax = parsePaxRecords(data);
      if (!pax) throw tarError('invalid-tar-header', 'malformed PAX extended header');
      pendingPax = pax;
      continue;
    }
    if (typeflag === 'g') continue;
    if (typeflag === 'L') {
      pendingLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeflag === 'K') {
      throw tarError('unsupported-tar-entry', 'GNU long link entries are not allowed');
    }
    if (typeflag !== '5' && typeflag !== '0' && typeflag !== '\0' && typeflag !== '7') {
      throw tarError(
        'unsupported-tar-entry',
        `tar entry type ${JSON.stringify(typeflag)} is not allowed (symlinks and links are refused)`,
      );
    }
    const pax = pendingPax;
    const longName = pendingLongName;
    pendingPax = null;
    pendingLongName = null;
    if (pax && pax.size !== undefined && pax.size !== String(size)) {
      throw tarError('invalid-tar-header', 'PAX size disagrees with the entry header');
    }
    const nameField = tarString(header, 0, 100);
    const prefix = tarString(header, 345, 155);
    const magic = tarString(header, 257, 6);
    let name = nameField;
    if (magic.startsWith('ustar') && prefix) name = `${prefix}/${nameField}`;
    if (longName !== null) name = longName;
    if (pax && typeof pax.path === 'string' && pax.path !== '') name = pax.path;
    if (typeflag === '5') {
      validateTarEntryName(name, { directory: true });
      continue;
    }
    const relative = validateTarEntryName(name, { directory: false });
    if (seen.has(relative)) {
      throw tarError('duplicate-tar-entry', `duplicate entry: ${name}`);
    }
    seen.add(relative);
    if (files.length + 1 > maxEntries) {
      throw tarError('tar-too-large', 'too many tar entries');
    }
    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      throw tarError('tar-too-large', 'tar contents exceed the size bound');
    }
    files.push({ relative, data });
  }
  if (!terminated) {
    throw tarError('truncated-tar', 'archive has no end-of-archive marker');
  }
  if (files.length === 0) {
    throw tarError('empty-tar', 'archive contains no package files');
  }
  const packageRoot = resolve(destDir, 'package');
  await mkdir(packageRoot, { recursive: true });
  for (const file of files) {
    const target = resolve(packageRoot, ...file.relative.split('/'));
    if (!target.startsWith(packageRoot + sep)) {
      throw tarError('path-traversal', `entry escapes the staging directory: ${file.relative}`);
    }
    await mkdir(dirname(target), { recursive: true });
    try {
      await writeFile(target, file.data, { flag: 'wx', mode: 0o644 });
    } catch (error) {
      if (error?.code === 'EEXIST' || error?.code === 'ENOTDIR' || error?.code === 'EISDIR') {
        throw tarError('invalid-tar-path', `conflicting entry path: ${file.relative}`);
      }
      throw error;
    }
  }
  return { entries: files.length, bytes: totalBytes };
}

// --- bundle verification ------------------------------------------------------

function isSafeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return false;
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) return false;
  const segments = value.split('/');
  return segments.every(
    (segment) =>
      segment !== '' &&
      segment !== '.' &&
      segment !== '..' &&
      !segment.includes(':') &&
      !WINDOWS_RESERVED_RE.test(segment),
  );
}

async function listFilesRecursive(root, prefix = '') {
  const result = [];
  let entries;
  try {
    entries = await readdir(join(root, prefix), { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return result;
    throw error;
  }
  for (const entry of entries) {
    const child = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...(await listFilesRecursive(root, child)));
    else if (entry.isFile()) result.push(child);
    else throw new UpdateError('invalid-candidate', `unsupported file type at ${child}`);
  }
  return result;
}

async function verifyEngineFiles(engineDir, files, label) {
  const expected = Object.keys(files);
  const actual = (await listFilesRecursive(engineDir)).sort((a, b) => a.localeCompare(b));
  const expectedSorted = [...expected].sort((a, b) => a.localeCompare(b));
  if (
    actual.length !== expectedSorted.length ||
    actual.some((value, index) => value !== expectedSorted[index])
  ) {
    const extra = actual.filter((value) => !Object.hasOwn(files, value));
    const missing = expectedSorted.filter((value) => !actual.includes(value));
    throw new UpdateError(
      'bundle-mismatch',
      `${label}: file set differs from bundle.json${extra.length ? ` (extra: ${extra.slice(0, 3).join(', ')})` : ''}${missing.length ? ` (missing: ${missing.slice(0, 3).join(', ')})` : ''}`,
    );
  }
  for (const relative of expectedSorted) {
    const bytes = await readFile(join(engineDir, ...relative.split('/')));
    if (sha256Hex(bytes) !== files[relative]) {
      throw new UpdateError('bundle-mismatch', `${label}: sha256 mismatch for ${relative}`);
    }
  }
}

function validateBundle(bundle, packageVersion, packageName) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    fail('invalid-candidate', 'dist/bundle.json is not an object');
  }
  if (bundle.schema !== 'sabm-bundle/1') {
    fail('invalid-candidate', 'dist/bundle.json has an unexpected schema');
  }
  if (bundle.cliVersion !== packageVersion) {
    fail('invalid-candidate', 'bundle cliVersion does not match the package version');
  }
  if (parseStableVersion(bundle.pluginVersion) === null) {
    fail('invalid-candidate', 'bundle pluginVersion is not a stable version');
  }
  const files = bundle.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    fail('invalid-candidate', 'bundle files map is missing');
  }
  const keys = Object.keys(files);
  if (keys.length === 0) fail('invalid-candidate', 'bundle files map is empty');
  for (const key of keys) {
    if (!isSafeRelativePath(key)) fail('invalid-candidate', `bundle lists an unsafe path: ${key}`);
    if (typeof files[key] !== 'string' || !SHA256_HEX_RE.test(files[key])) {
      fail('invalid-candidate', `bundle hash for ${key} is not a sha256 hex digest`);
    }
  }
  for (const required of ['broker.mjs', '.claude-plugin/plugin.json', '.mcp.json']) {
    if (!Object.hasOwn(files, required)) {
      fail('incomplete-candidate', `bundle is missing ${required}`);
    }
  }
  // packageName is validated by the caller; kept here for a single contract.
  if (packageName !== PACKAGE_NAME) fail('invalid-candidate', 'unexpected package name');
  return { pluginVersion: bundle.pluginVersion, files };
}

async function verifyCandidateBin(binDir) {
  for (const name of REQUIRED_SHIM_FILES) {
    let info;
    try {
      info = await stat(join(binDir, name));
    } catch {
      fail('incomplete-candidate', `package dist/bin is missing ${name}`);
    }
    if (!info.isFile()) fail('incomplete-candidate', `package dist/bin/${name} is not a file`);
  }
  const precedence = join(binDir, 'vendor', 'lib', 'settings-precedence.mjs');
  let info;
  try {
    info = await stat(precedence);
  } catch {
    fail('incomplete-candidate', 'package dist/bin/vendor/lib/settings-precedence.mjs is missing');
  }
  if (!info.isFile()) {
    fail('incomplete-candidate', 'package dist/bin/vendor/lib/settings-precedence.mjs is not a file');
  }
  const files = await listFilesRecursive(binDir);
  if (files.length === 0) fail('incomplete-candidate', 'package dist/bin is empty');
  return files;
}

// --- staging, placement and commit --------------------------------------------

async function pruneStaleStaging(stagingBase, nowMs) {
  let entries;
  try {
    entries = await readdir(stagingBase, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(stagingBase, entry.name);
    try {
      const info = await stat(path);
      if (nowMs - info.mtimeMs > STAGING_STALE_MS) {
        await rm(path, { recursive: true, force: true });
      }
    } catch {
      // Another process may have cleaned the same abandoned staging tree.
    }
  }
}

async function applyShimBin(root, binSrc, binFiles) {
  const binDir = join(root, 'bin');
  await mkdir(binDir, { recursive: true });
  for (const relative of binFiles) {
    const source = join(binSrc, ...relative.split('/'));
    const destination = join(binDir, ...relative.split('/'));
    if (!resolve(destination).startsWith(resolve(binDir) + sep)) {
      fail('invalid-candidate', `bin path escapes the root bin directory: ${relative}`);
    }
    const bytes = await readFile(source);
    const sourceInfo = await stat(source);
    const mode = (sourceInfo.mode & 0o111) !== 0 ? 0o755 : 0o644;
    try {
      await atomicWriteBuffer(destination, bytes, mode);
    } catch (error) {
      fail('bin-update-failed', `${relative}: ${error?.code ?? error?.message ?? 'write failed'}`);
    }
  }
}

function sanitizeError(error) {
  const text =
    error instanceof UpdateError
      ? `${error.kind}: ${error.message}`
      : String(error?.code ?? error?.message ?? error ?? 'unknown');
  return text.replace(/[\r\n]+/g, ' ').slice(0, 240);
}

async function performUpdate({ root, current, currentText, env, options, nowMs }) {
  const { request, checkTimeoutMs, downloadTimeoutMs, packageName, log } = options;
  const registry = options.registry ? options.registry : resolveRegistryUrl(env);
  if (!registry.ok) fail('invalid-registry', registry.error);
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(packageName)) {
    fail('invalid-registry', 'invalid package name');
  }
  const registryUrl = new URL(registry.base);
  const metadataUrl = `${registry.base}/${packageName}/latest`;
  let response;
  try {
    response = await request(metadataUrl, {
      timeoutMs: checkTimeoutMs,
      maxBytes: MAX_METADATA_BYTES,
      headers: { accept: 'application/json' },
    });
  } catch (error) {
    fail('registry-unreachable', sanitizeError(error));
  }
  if (response.statusCode !== 200) {
    fail('registry-unreachable', `registry answered HTTP ${response.statusCode}`);
  }
  let metadata;
  try {
    metadata = JSON.parse(response.body.toString('utf8'));
  } catch {
    fail('invalid-metadata', 'registry response is not JSON');
  }
  if (!metadata || typeof metadata !== 'object' || metadata.name !== packageName) {
    fail('invalid-metadata', 'registry response names another package');
  }
  const latest = metadata.version;
  if (parseStableVersion(latest) === null) {
    fail('invalid-metadata', `registry latest version ${JSON.stringify(latest)} is not a stable version`);
  }
  const packageIsNewer =
    parseStableVersion(current.cliVersion) === null ? true : compareVersions(latest, current.cliVersion) > 0;
  if (!packageIsNewer) {
    return { status: 'up-to-date', latest, reason: 'package-not-newer' };
  }
  const dist = metadata.dist;
  if (!dist || typeof dist !== 'object') fail('invalid-metadata', 'registry response has no dist');
  if (typeof dist.integrity !== 'string' || !parseIntegrity(dist.integrity)) {
    fail('invalid-metadata', 'registry response has no usable dist.integrity');
  }
  if (!parseIntegrity(dist.integrity).some((entry) => entry.algorithm === 'sha512')) {
    fail('invalid-integrity', 'dist.integrity carries no sha512 digest');
  }
  let tarballUrl;
  try {
    tarballUrl = new URL(String(dist.tarball ?? ''));
  } catch {
    fail('untrusted-tarball-url', 'dist.tarball is not a valid URL');
  }
  if (tarballUrl.protocol !== 'https:' && tarballUrl.protocol !== 'http:') {
    fail('untrusted-tarball-url', 'dist.tarball must use http or https');
  }
  if (tarballUrl.username || tarballUrl.password) {
    fail('untrusted-tarball-url', 'dist.tarball must not contain credentials');
  }
  if (tarballUrl.origin !== registryUrl.origin) {
    fail('untrusted-tarball-url', `dist.tarball origin ${tarballUrl.origin} differs from the registry`);
  }

  let tarball;
  try {
    tarball = await request(tarballUrl.href, {
      timeoutMs: downloadTimeoutMs,
      maxBytes: MAX_TARBALL_BYTES,
      headers: { accept: 'application/octet-stream' },
    });
  } catch (error) {
    fail('download-failed', sanitizeError(error));
  }
  if (tarball.statusCode !== 200) {
    fail('download-failed', `tarball answered HTTP ${tarball.statusCode}`);
  }
  if (tarball.body.length > MAX_TARBALL_BYTES) {
    fail('download-failed', 'tarball exceeds the size bound');
  }
  // Integrity is checked over the exact downloaded bytes before any parsing.
  if (!verifyIntegrity(tarball.body, dist.integrity)) {
    fail('integrity-mismatch', 'tarball sha512 does not match dist.integrity');
  }

  const stagingBase = join(root, 'update-staging');
  await mkdir(stagingBase, { recursive: true });
  await pruneStaleStaging(stagingBase, nowMs);
  const txDir = join(stagingBase, `${process.pid}-${randomBytes(4).toString('hex')}`);
  const unpacked = join(txDir, 'unpacked');
  await mkdir(unpacked, { recursive: true });
  try {
    await extractTarGz(tarball.body, unpacked, {
      maxEntries: MAX_TAR_ENTRIES,
      maxTotalBytes: MAX_UNPACKED_BYTES,
    });
    const packageDir = join(unpacked, 'package');
    let packageJson;
    try {
      packageJson = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
    } catch {
      fail('invalid-candidate', 'package/package.json is missing or not JSON');
    }
    if (packageJson.name !== packageName) {
      fail('invalid-candidate', 'package.json names another package');
    }
    if (packageJson.version !== latest) {
      fail('invalid-candidate', 'package.json version disagrees with the registry version');
    }
    let bundleJson;
    try {
      bundleJson = JSON.parse(await readFile(join(packageDir, 'dist', 'bundle.json'), 'utf8'));
    } catch {
      fail('invalid-candidate', 'package/dist/bundle.json is missing or not JSON');
    }
    const bundle = validateBundle(bundleJson, packageJson.version, packageJson.name);
    const pluginVersion = bundle.pluginVersion;
    // The package version (cliVersion) is already strictly newer here. Its
    // bundled runtime may be newer (a plugin release) or the same (a shim or
    // tooling-only installer release, which still refreshes bin/ and
    // current.json's cliVersion); an older runtime is never installed.
    const runtimeOlder =
      parseStableVersion(current.pluginVersion) !== null &&
      compareVersions(pluginVersion, current.pluginVersion) < 0;
    if (runtimeOlder) {
      return { status: 'up-to-date', latest, reason: 'runtime-not-newer' };
    }
    const engineSrc = join(packageDir, 'dist', 'engine', pluginVersion);
    let engineInfo;
    try {
      engineInfo = await stat(engineSrc);
    } catch {
      fail('incomplete-candidate', `package dist/engine/${pluginVersion} is missing`);
    }
    if (!engineInfo.isDirectory()) {
      fail('incomplete-candidate', `package dist/engine/${pluginVersion} is not a directory`);
    }
    await verifyEngineFiles(engineSrc, bundle.files, 'candidate engine');
    const binSrc = join(packageDir, 'dist', 'bin');
    const binFiles = await verifyCandidateBin(binSrc);

    // Place the engine generation first; current.json still names the old one.
    const engineRoot = join(root, 'engine');
    await mkdir(engineRoot, { recursive: true });
    const engineTarget = join(engineRoot, pluginVersion);
    let existing = null;
    try {
      existing = await stat(engineTarget);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (existing) {
      if (!existing.isDirectory()) {
        fail('engine-exists-unverified', `engine/${pluginVersion} exists and is not a directory`);
      }
      // A generation from an interrupted or concurrent attempt is reused only
      // when it matches the verified bundle byte-for-byte; it is never
      // rewritten in place because a broker may already be using it.
      try {
        await verifyEngineFiles(engineTarget, bundle.files, `existing engine/${pluginVersion}`);
      } catch (error) {
        fail(
          'engine-exists-unverified',
          `existing engine/${pluginVersion} does not match the verified bundle; left untouched (${sanitizeError(error)})`,
        );
      }
    } else {
      await rename(engineSrc, engineTarget);
    }
    await applyShimBin(root, binSrc, binFiles);

    const nextCurrent = {
      schema: CURRENT_SCHEMA,
      cliVersion: packageJson.version,
      pluginVersion,
      sha256: hashTree(bundle.files),
    };
    const nextText = `${JSON.stringify(nextCurrent, null, 2)}\n`;
    const parsedNext = JSON.parse(nextText);
    if (
      parsedNext.schema !== CURRENT_SCHEMA ||
      !parsedNext.cliVersion ||
      !parsedNext.pluginVersion ||
      !parsedNext.sha256
    ) {
      fail('invalid-candidate', 'refusing to write an incomplete current.json');
    }
    await backupCurrentPointer(root, currentText, nowMs);
    try {
      await atomicWriteBuffer(join(root, 'current.json'), Buffer.from(nextText, 'utf8'));
    } catch (error) {
      fail('current-write-failed', error?.code ?? error?.message ?? 'rename failed');
    }
    log(
      `sabm shim: auto-update installed ${packageName} ${latest} (runtime ${pluginVersion}, was ${current.pluginVersion}); running brokers keep their runtime until reconnect`,
    );
    return {
      status: 'updated',
      latest,
      from: { cliVersion: current.cliVersion ?? null, pluginVersion: current.pluginVersion },
      to: { cliVersion: packageJson.version, pluginVersion },
      sha256: nextCurrent.sha256,
    };
  } finally {
    await rm(txDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runAutoUpdateInner(options) {
  const { env = process.env, log = () => {}, now = Date.now } = options;
  const root = resolve(String(options.dataRoot ?? ''));
  if (!options.dataRoot) return { status: 'skipped', reason: 'no-data-root' };
  const policy = resolveAutoUpdateEnabled(env);
  if (!policy.enabled) return { status: 'disabled' };
  let current;
  let currentText = null;
  try {
    currentText = await readFile(join(root, 'current.json'), 'utf8');
    current = JSON.parse(currentText);
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'skipped', reason: 'not-installed' };
    return { status: 'skipped', reason: 'current-unreadable' };
  }
  if (
    !current ||
    typeof current !== 'object' ||
    current.schema !== CURRENT_SCHEMA ||
    typeof current.pluginVersion !== 'string' ||
    current.pluginVersion === ''
  ) {
    return { status: 'skipped', reason: 'current-invalid' };
  }
  const nowMs = now();
  const intervalMs = options.intervalMs ?? CHECK_INTERVAL_MS;
  const before = await readUpdateState(root);
  if (withinThrottle(before.value, nowMs, intervalMs)) {
    return { status: 'throttled', lastCheckAt: before.value.lastCheckAt };
  }
  let lock;
  try {
    lock = await acquireUpdateLock(root, {
      nowMs,
      staleMs: options.lockStaleMs ?? LOCK_STALE_MS,
    });
  } catch (error) {
    const lastError = sanitizeError(error);
    log(`sabm shim: auto-update failed, using runtime ${current.pluginVersion}: ${lastError}`);
    return { status: 'failed', error: lastError };
  }
  if (!lock.acquired) return { status: 'locked' };
  try {
    const checked = await readUpdateState(root);
    if (withinThrottle(checked.value, now(), intervalMs)) {
      return { status: 'throttled', lastCheckAt: checked.value.lastCheckAt };
    }
    const registry = resolveRegistryUrl(env);
    let result;
    try {
      result = await performUpdate({
        root,
        current,
        currentText,
        env,
        nowMs,
        options: {
          request: options.request ?? requestBuffer,
          checkTimeoutMs: options.checkTimeoutMs ?? METADATA_TIMEOUT_MS,
          downloadTimeoutMs: options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS,
          packageName: options.packageName ?? PACKAGE_NAME,
          registry: options.registryUrl ? { ok: true, base: options.registryUrl, source: 'options' } : null,
          log,
        },
      });
    } catch (error) {
      result = { status: 'failed', error: sanitizeError(error) };
    }
    if (result.status === 'failed') {
      log(`sabm shim: auto-update failed, using runtime ${current.pluginVersion}: ${result.error}`);
    }
    const stateRecord = {
      schema: STATE_SCHEMA,
      lastCheckAt: new Date(now()).toISOString(),
      registry: registry.ok ? registry.base : null,
      result: result.status === 'updated' ? 'updated' : result.status === 'failed' ? 'failed' : 'up-to-date',
    };
    if (typeof result.latest === 'string') stateRecord.latest = result.latest;
    if (result.status === 'updated') stateRecord.pluginVersion = result.to.pluginVersion;
    if (result.status === 'failed') stateRecord.error = result.error;
    if (result.reason && result.status === 'up-to-date') stateRecord.reason = result.reason;
    await writeUpdateState(root, stateRecord);
    return result;
  } finally {
    await lock.release();
  }
}

// Fail-open entry point used by the shim: never throws, never waits beyond its
// bounded timeouts, and leaves current.json untouched on any failure.
export async function runAutoUpdate(options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  try {
    return await runAutoUpdateInner({ ...options, log });
  } catch (error) {
    const lastError = sanitizeError(error);
    log(`sabm shim: auto-update failed: ${lastError}`);
    return { status: 'failed', error: lastError };
  }
}

export async function describeAutoUpdate(dataRoot, env = process.env) {
  const policy = resolveAutoUpdateEnabled(env);
  const registry = resolveRegistryUrl(env);
  const state = await readUpdateState(dataRoot);
  return {
    enabled: policy.enabled,
    enabledSource: policy.source,
    disabledBy: policy.enabled ? null : 'STEALTH_AUTO_UPDATE',
    checkIntervalHours: CHECK_INTERVAL_MS / (60 * 60 * 1000),
    registry: registry.ok ? registry.base : null,
    registrySource: registry.source,
    registryError: registry.ok ? null : registry.error,
    state: state.value,
    stateError: state.error,
  };
}
