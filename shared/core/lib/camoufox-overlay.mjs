// Windows overlay of the installed Camoufox build (2.16.0).
//
// The pinned Camoufox build locks Firefox's login manager off through its own
// `distribution/policies.json`. Launch prefs lose to that lock and the build has
// no readable per-user policy directory on Windows, so the only surgical route
// is an executable whose own install directory carries the policy: a plugin-owned
// overlay tree that shares every heavy byte with the machine-wide build.
//
// The proven recipe (2026-10-26 investigation):
//   - `distribution/` is a REAL directory, copied from the build, holding the
//     build's own policy document with only PasswordManagerEnabled and
//     OfferToSaveLogins true;
//   - every other top-level directory is a junction to the build;
//   - every top-level file is a hardlink on the same volume, or a copy when the
//     volumes differ (hardlinks fail with EXDEV across volumes);
//   - `overlay.json` is written last and is the ownership proof.
//
// Nothing here hashes or copies the whole 2.4 GB build, nothing writes into the
// source build, and a tree without our marker is never used, overwritten or
// removed. Node's recursive removal deletes junction entries, not their targets.

import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { defaultProcessInfoBatch, isCamoufoxLauncherCommandLine, isNodeProcessName } from './reap.mjs';

export const OVERLAY_ROOT_NAME = 'camoufox-overlay';
export const OVERLAY_MARKER_FILENAME = 'overlay.json';
export const OVERLAY_MARKER_VERSION = 1;
export const OVERLAY_FORMAT = 5;
export const OVERLAY_ENGINE = 'camoufox';
export const OVERLAY_DISTRIBUTION_DIR = 'distribution';
export const OVERLAY_SOURCE_POLICY_PARTS = Object.freeze(['distribution', 'policies.json']);
export const OVERLAY_FREE_SPACE_MARGIN_BYTES = 64 * 1024 * 1024;
export const OVERLAY_STALE_TEMP_MS = 60 * 60 * 1000;
export const OVERLAY_LINK_FALLBACK_CODES = Object.freeze([
  'EXDEV',
  'EPERM',
  'EACCES',
  'ENOSYS',
  'EINVAL',
  'EMLINK',
  'ENOTSUP',
]);
const LINK_FALLBACK = new Set(OVERLAY_LINK_FALLBACK_CODES);
const TEMP_NAME_PATTERN = /\.tmp-\d+-[0-9a-f]+$/iu;

export class OverlayError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OverlayError';
    this.code = code;
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Windows path semantics: case-insensitive, resolved. The overlay is Windows-only,
// but the unit suite runs on every CI platform against real temporary directories,
// so the comparison follows the host: on Windows two spellings of one path match.
function foldPath(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function sameOverlayPath(left, right) {
  if (!nonEmptyString(left) || !nonEmptyString(right)) {
    return false;
  }
  return foldPath(left) === foldPath(right);
}

// Containment, not equality: the target must be strictly inside `root`.
export function isPathInsideOverlayRoot(root, candidate) {
  if (!nonEmptyString(root) || !nonEmptyString(candidate)) {
    return false;
  }
  const relative = path.relative(foldPath(root), foldPath(candidate));
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256File(file) {
  try {
    return sha256(readFileSync(file));
  } catch {
    return null;
  }
}

export function readJsonFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8').replace(/^﻿/u, '');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function writeFileAtomic(target, text) {
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, text, { encoding: 'utf8' });
    renameSync(temporary, target);
  } finally {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // A leftover temp file is harmless and never read; never mask the write.
    }
  }
}

export function overlayRoot(pluginDataDir) {
  return path.join(pluginDataDir, OVERLAY_ROOT_NAME);
}

// One directory per resolved build and overlay format generation; the source
// directory basename already carries the build version and its hash, and `-f<N>`
// keeps each `OVERLAY_FORMAT` generation isolated from live older sessions.
export function overlayTarget(pluginDataDir, buildDir, format = OVERLAY_FORMAT) {
  if (!Number.isInteger(format) || format < 1) {
    throw new OverlayError('format', `invalid overlay format: ${String(format)}`);
  }
  const root = overlayRoot(pluginDataDir);
  const target = path.join(root, `${path.basename(path.resolve(buildDir))}-f${format}`);
  if (!isPathInsideOverlayRoot(root, target)) {
    throw new OverlayError('target', `overlay target ${target} is outside overlay root`);
  }
  return target;
}

export function overlayPolicyPath(overlayDir) {
  return path.join(overlayDir, ...OVERLAY_SOURCE_POLICY_PARTS);
}

export function overlayExecutablePath(overlayDir) {
  return path.join(overlayDir, 'camoufox.exe');
}

export function isRealDirectory(candidate) {
  try {
    const stats = lstatSync(candidate);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

export function availableBytes(directory) {
  try {
    const stats = statfsSync(directory);
    const unit = Number(stats.bsize);
    const free = Number(stats.bavail ?? stats.bfree);
    if (Number.isFinite(unit) && Number.isFinite(free) && unit > 0) {
      return unit * free;
    }
    return null;
  } catch {
    return null;
  }
}

function safeEntryName(name) {
  return (
    typeof name === 'string' &&
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\')
  );
}

// The ownership marker. Anything that is not a marker this plugin wrote is
// foreign: never used, never overwritten, never removed.
export function readOverlayMarker(target) {
  let stats;
  try {
    stats = lstatSync(target);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { state: 'missing', marker: null, reason: null };
    }
    return { state: 'foreign', marker: null, reason: 'the overlay path cannot be read' };
  }
  if (stats.isSymbolicLink()) {
    return { state: 'foreign', marker: null, reason: 'the overlay path is itself a link' };
  }
  if (!stats.isDirectory()) {
    return { state: 'foreign', marker: null, reason: 'the overlay path is not a directory' };
  }
  const marker = readJsonFile(path.join(target, OVERLAY_MARKER_FILENAME));
  if (!isPlainObject(marker)) {
    return { state: 'foreign', marker: null, reason: 'the overlay has no readable marker' };
  }
  if (marker.engine !== OVERLAY_ENGINE) {
    return { state: 'foreign', marker: null, reason: 'the marker names another engine' };
  }
  if (marker.version !== OVERLAY_MARKER_VERSION) {
    return { state: 'foreign', marker: null, reason: 'the marker version is not recognised' };
  }
  if (!Number.isInteger(marker.pluginOverlayFormat) || marker.pluginOverlayFormat < 1) {
    return { state: 'foreign', marker: null, reason: 'the overlay format is not recognised' };
  }
  return { state: 'ours', marker, reason: null };
}

// Top-level shape of a build: every file and directory the launch reads beside
// the executable. `distribution` is ours to copy; everything else is linked.
export function planOverlay(sourceDir) {
  if (!isRealDirectory(sourceDir)) {
    throw new OverlayError('source', `the Camoufox build directory ${sourceDir} is not a directory`);
  }
  let entries;
  try {
    entries = readdirSync(sourceDir, { withFileTypes: true });
  } catch (error) {
    throw new OverlayError(
      'source',
      `the Camoufox build directory ${sourceDir} cannot be read (${error?.code ?? error.message})`,
    );
  }
  const files = [];
  const directories = [];
  let distribution = false;
  for (const entry of entries) {
    if (!safeEntryName(entry.name)) {
      throw new OverlayError(
        'source',
        `the Camoufox build has an unusable top-level name ${JSON.stringify(entry.name)}`,
      );
    }
    if (entry.name === OVERLAY_MARKER_FILENAME) {
      throw new OverlayError(
        'source',
        `the Camoufox build already carries ${OVERLAY_MARKER_FILENAME}, which the overlay uses for its own marker`,
      );
    }
    if (entry.name === OVERLAY_DISTRIBUTION_DIR) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        throw new OverlayError(
          'source',
          'the Camoufox build has a distribution entry that is not a directory',
        );
      }
      distribution = true;
      continue;
    }
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      directories.push({ name: entry.name });
      continue;
    }
    if (entry.isFile()) {
      let stats;
      try {
        stats = statSync(path.join(sourceDir, entry.name));
      } catch (error) {
        throw new OverlayError(
          'source',
          `cannot read ${entry.name} in the Camoufox build (${error?.code ?? error.message})`,
        );
      }
      files.push({ name: entry.name, size: stats.size, mtimeMs: stats.mtimeMs });
      continue;
    }
    throw new OverlayError('source', `the Camoufox build has an unsupported top-level entry ${entry.name}`);
  }
  if (!distribution) {
    throw new OverlayError('source', 'the Camoufox build has no distribution directory');
  }
  if (!files.some((file) => file.name === 'camoufox.exe')) {
    throw new OverlayError('source', 'the Camoufox build has no camoufox.exe');
  }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  return { files, directories, distribution, totalBytes };
}

function ensureCopyBudget(remainingBytes, directory, freeBytes, marginBytes) {
  const free = freeBytes(directory);
  if (!Number.isFinite(free) || free < 0) {
    throw new OverlayError('space', 'free space cannot be determined for the overlay copy');
  }
  if (free < remainingBytes + marginBytes) {
    throw new OverlayError(
      'space',
      `not enough free space to copy the build files: ${Math.ceil(remainingBytes / (1024 * 1024))} MiB are ` +
        `needed plus a ${Math.ceil(marginBytes / (1024 * 1024))} MiB margin, and ` +
        `${Math.floor(free / (1024 * 1024))} MiB are free`,
    );
  }
}

// Build one overlay tree in `tempDir`. The marker is written last, after the
// policy and every link, so a crashed build never looks like a usable overlay.
export function createOverlay(options) {
  const {
    sourceDir,
    tempDir,
    probePolicyText,
    markerBase,
    link = linkSync,
    copy = copyFileSync,
    junction = symlinkSync,
    patchOmni = null,
    freeBytes = availableBytes,
    minFreeBytes = OVERLAY_FREE_SPACE_MARGIN_BYTES,
    log = () => {},
  } = options;
  const emitLog = typeof log === 'function' ? log : () => {};
  const plan = planOverlay(sourceDir);
  mkdirSync(tempDir, { recursive: true });
  const distributionSource = path.join(sourceDir, OVERLAY_DISTRIBUTION_DIR);
  const distributionTarget = path.join(tempDir, OVERLAY_DISTRIBUTION_DIR);
  try {
    cpSync(distributionSource, distributionTarget, { recursive: true, dereference: false, force: true });
  } catch (error) {
    throw new OverlayError(
      'distribution',
      `cannot copy the build's distribution directory (${error?.code ?? error.message})`,
    );
  }
  const junctionRecords = [];
  for (const entry of plan.directories) {
    const target = path.join(sourceDir, entry.name);
    const destination = path.join(tempDir, entry.name);
    try {
      junction(target, destination, 'junction');
    } catch (error) {
      throw new OverlayError(
        'junction',
        `cannot link the build directory ${entry.name} (${error?.code ?? error.message}); the overlay needs ` +
          'junctions and will not copy the whole build',
      );
    }
    junctionRecords.push({ name: entry.name, target: path.resolve(target) });
  }
  const fileRecords = [];
  let copiedAny = false;
  let copyBudget = null;
  for (const file of plan.files) {
    const source = path.join(sourceDir, file.name);
    const destination = path.join(tempDir, file.name);
    let patched = false;
    let sourceStatsBefore = null;
    if (file.name === 'omni.ja' && typeof patchOmni === 'function') {
      try {
        sourceStatsBefore = statSync(source);
        if (patchOmni(source, destination) === true && existsSync(destination)) {
          patched = true;
        } else {
          emitLog('camoufox overlay: omni.ja patch hook declined to patch; falling back to stock omni.ja');
        }
      } catch (patchError) {
        patched = false;
        emitLog(
          `camoufox overlay: omni.ja patch failed (${patchError?.message ?? String(patchError)}); falling back to stock omni.ja`,
        );
      }
    }
    let linked = !patched;
    if (!patched) {
      try {
        link(source, destination);
      } catch (error) {
        if (!LINK_FALLBACK.has(error?.code)) {
          throw new OverlayError('link', `cannot hardlink ${file.name} (${error?.code ?? error.message})`);
        }
        linked = false;
        if (copyBudget === null) {
          copyBudget = plan.totalBytes;
          ensureCopyBudget(copyBudget, tempDir, freeBytes, minFreeBytes);
        }
        try {
          copy(source, destination);
        } catch (copyError) {
          throw new OverlayError(
            'copy',
            `cannot copy ${file.name} (${copyError?.code ?? copyError.message})`,
          );
        }
        try {
          const stats = statSync(source);
          utimesSync(destination, stats.atime, stats.mtime);
        } catch {
          // The recorded size/mtime still decide the integrity check below.
        }
      }
    }
    let stats;
    try {
      stats = statSync(destination);
    } catch (error) {
      throw new OverlayError(
        'link',
        `the overlay entry ${file.name} was not created (${error?.code ?? error.message})`,
      );
    }
    if (patched) {
      fileRecords.push({
        name: file.name,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        link: false,
        patched: true,
        sourceSize: sourceStatsBefore.size,
        sourceMtimeMs: sourceStatsBefore.mtimeMs,
      });
    } else if (linked) {
      fileRecords.push({
        name: file.name,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        link: true,
        ino: String(stats.ino),
        dev: String(stats.dev),
      });
    } else {
      copiedAny = true;
      fileRecords.push({ name: file.name, size: stats.size, mtimeMs: stats.mtimeMs, link: false });
    }
  }
  writeFileAtomic(overlayPolicyPath(tempDir), probePolicyText);
  const marker = {
    ...markerBase,
    mode: copiedAny ? 'copy' : 'hardlink',
    files: fileRecords,
    junctions: junctionRecords,
  };
  writeFileAtomic(path.join(tempDir, OVERLAY_MARKER_FILENAME), `${JSON.stringify(marker, null, 2)}\n`);
  return marker;
}

// Integrity, cheap: no file is hashed except the two small policy documents.
// Any mismatch on a tree carrying our marker means rebuild; a tree without a
// marker never reaches this function.
export function inspectOverlay(options) {
  const { target, marker, sourceDir, sourcePolicyHash, managedPolicyHash, probePolicyHash } = options;
  if (!isPlainObject(marker)) {
    return { ok: false, reason: 'the overlay marker is unreadable' };
  }
  if (marker.version !== OVERLAY_MARKER_VERSION) {
    return { ok: false, reason: 'the overlay marker version changed' };
  }
  if (marker.pluginOverlayFormat !== OVERLAY_FORMAT) {
    return { ok: false, reason: 'the overlay format changed' };
  }
  if (!sameOverlayPath(marker.sourceBuild, sourceDir)) {
    return { ok: false, reason: 'the overlay was built from a different Camoufox build' };
  }
  const sourcePolicy = path.join(sourceDir, ...OVERLAY_SOURCE_POLICY_PARTS);
  if (sha256File(sourcePolicy) !== sourcePolicyHash) {
    return { ok: false, reason: 'the Camoufox build policy changed' };
  }
  if (!isRealDirectory(target)) {
    return { ok: false, reason: 'the overlay is not a real directory' };
  }
  const policyFile = overlayPolicyPath(target);
  const policyHash = sha256File(policyFile);
  let needsFinalPolicy = false;
  if (policyHash === managedPolicyHash) {
    needsFinalPolicy = false;
  } else if (nonEmptyString(probePolicyHash) && policyHash === probePolicyHash) {
    needsFinalPolicy = true;
  } else {
    return { ok: false, reason: 'the overlay policy file changed' };
  }
  if (!existsSync(overlayExecutablePath(target))) {
    return { ok: false, reason: 'the overlay has no camoufox.exe' };
  }
  if (
    marker.engine !== OVERLAY_ENGINE ||
    marker.sourcePolicySha256 !== sourcePolicyHash ||
    marker.managedPolicySha256 !== managedPolicyHash ||
    marker.probePolicySha256 !== probePolicyHash ||
    !sameOverlayPath(marker.sourceExe, path.join(sourceDir, 'camoufox.exe')) ||
    !['hardlink', 'copy'].includes(marker.mode) ||
    !isRealDirectory(path.join(target, 'distribution'))
  ) {
    return { ok: false, reason: 'the overlay policy, source or mode manifest changed' };
  }
  let plan;
  try {
    plan = planOverlay(sourceDir);
  } catch {
    return { ok: false, reason: 'the source build manifest cannot be read' };
  }
  const files = Array.isArray(marker.files) ? marker.files : [];
  const names = (entries) =>
    entries
      .map((entry) => entry?.name)
      .sort()
      .join('\n');
  if (
    names(files) !== names(plan.files) ||
    !Array.isArray(marker.junctions) ||
    names(marker.junctions) !== names(plan.directories)
  ) {
    return { ok: false, reason: 'the overlay file or directory manifest changed' };
  }
  if (files.length === 0) {
    return { ok: false, reason: 'the overlay marker lists no files' };
  }
  for (const file of files) {
    if (!isPlainObject(file) || !safeEntryName(file.name)) {
      return { ok: false, reason: 'the overlay marker lists an unusable file name' };
    }
    const destination = path.join(target, file.name);
    let stats;
    try {
      stats = statSync(destination);
    } catch {
      return { ok: false, reason: `the overlay file ${file.name} is missing` };
    }
    if (!stats.isFile()) {
      return { ok: false, reason: `the overlay entry ${file.name} is not a file` };
    }
    if (stats.size !== file.size) {
      return { ok: false, reason: `the overlay file ${file.name} changed size` };
    }
    if (typeof file.mtimeMs !== 'number' || Math.abs(stats.mtimeMs - file.mtimeMs) > 2) {
      return { ok: false, reason: `the overlay file ${file.name} changed` };
    }
    let sourceStats;
    try {
      sourceStats = statSync(path.join(sourceDir, file.name));
    } catch {
      return { ok: false, reason: `the source build file ${file.name} is gone` };
    }
    const expectedSourceSize = file.patched === true ? file.sourceSize : file.size;
    const expectedSourceMtime = file.patched === true ? file.sourceMtimeMs : file.mtimeMs;
    if (sourceStats.size !== expectedSourceSize || Math.abs(sourceStats.mtimeMs - expectedSourceMtime) > 2) {
      return { ok: false, reason: `the source build file ${file.name} changed` };
    }
    if (file.link === true) {
      if (String(sourceStats.dev) !== String(stats.dev) || String(sourceStats.ino) !== String(stats.ino)) {
        return { ok: false, reason: `the overlay file ${file.name} no longer shares the build's file` };
      }
    } else if (file.link !== false) {
      return { ok: false, reason: `the overlay file ${file.name} has no link mode` };
    }
  }
  const junctions = Array.isArray(marker.junctions) ? marker.junctions : [];
  for (const junctionEntry of junctions) {
    if (!isPlainObject(junctionEntry) || !safeEntryName(junctionEntry.name)) {
      return { ok: false, reason: 'the overlay marker lists an unusable directory name' };
    }
    const linkPath = path.join(target, junctionEntry.name);
    let stats;
    try {
      stats = lstatSync(linkPath);
    } catch {
      return { ok: false, reason: `the overlay directory ${junctionEntry.name} is missing` };
    }
    if (!stats.isSymbolicLink()) {
      return { ok: false, reason: `the overlay entry ${junctionEntry.name} is no longer a junction` };
    }
    let actual;
    try {
      actual = readlinkSync(linkPath);
    } catch {
      return { ok: false, reason: `the overlay directory ${junctionEntry.name} cannot be read` };
    }
    if (
      !sameOverlayPath(junctionEntry.target, path.join(sourceDir, junctionEntry.name)) ||
      !sameOverlayPath(actual, junctionEntry.target) ||
      !existsSync(linkPath)
    ) {
      return { ok: false, reason: `the overlay directory ${junctionEntry.name} points somewhere else` };
    }
  }
  return { ok: true, reason: null, needsFinalPolicy };
}

function defaultRemove(target) {
  // No retries that chmod or otherwise force a busy browser's install tree.
  rmSync(target, { recursive: true, force: false });
}

function livePid(pid) {
  if (!Number.isInteger(pid) || pid < 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

// What a live pid actually is, on Windows: only a camoufox launcher process
// can hold a lease. A dead launcher's pid is routinely recycled by unrelated
// processes (chrome, node, conhost, system services), and pid-liveness alone
// then reports the overlay "in use" forever (observed 2026-12-13: 449 stale
// leases, 19 live-but-unrelated pids, overlay permanently blocked). The
// command line is the identity check; when an elevated/SYSTEM process returns
// an empty CommandLine, a clearly non-node image name still proves the pid was
// recycled (same safe rule as reap.mjs). Any unknown probe returns null and
// the caller fails closed (keeps the lease). Non-Windows has no such probe: the
// overlay itself is Windows-only, so pid liveness remains the rule there.
const PROCESS_KIND_TTL_MS = 5000;
const processKindCache = new Map();

export function classifyOverlayProcessInfo(info) {
  if (info === null || typeof info !== 'object') {
    return null;
  }
  const commandLine = typeof info.commandLine === 'string' ? info.commandLine : '';
  if (commandLine !== '') {
    return isCamoufoxLauncherCommandLine(commandLine) ? 'launcher' : 'other';
  }
  return isNodeProcessName(info.name) === false ? 'other' : null;
}

function makeProcessKindLookup(pids, processKind) {
  if (processKind !== defaultProcessKind) {
    return processKind;
  }
  if (process.platform !== 'win32') {
    return () => null;
  }
  const now = Date.now();
  const uncached = [];
  const seen = new Set();
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid < 1 || pid === process.pid || seen.has(pid)) {
      continue;
    }
    seen.add(pid);
    const cached = processKindCache.get(pid);
    if (cached === undefined || now - cached.at >= PROCESS_KIND_TTL_MS) {
      uncached.push(pid);
    }
  }
  if (uncached.length > 0) {
    const batch = defaultProcessInfoBatch(uncached);
    for (const pid of uncached) {
      const info = batch.get(pid) ?? null;
      processKindCache.set(pid, { kind: classifyOverlayProcessInfo(info), at: now });
    }
  }
  return (pid) => {
    if (!Number.isInteger(pid) || pid < 1) {
      return null;
    }
    return processKindCache.get(pid)?.kind ?? null;
  };
}

function defaultProcessKind(pid) {
  return makeProcessKindLookup([pid], defaultProcessKind)(pid);
}

function collectOverlayLeaseStates(target, pidAlive, processKind) {
  let names;
  try {
    names = readdirSync(target);
  } catch {
    return [];
  }
  const results = [];
  const pending = [];
  for (const name of names) {
    if (!/^\.session-\d+\.json$/u.test(name)) continue;
    const file = path.join(target, name);
    const lease = readJsonFile(file);
    if (lease?.engine !== OVERLAY_ENGINE || !Number.isInteger(lease?.pid) || lease.pid < 1) {
      results.push({ name, file, state: 'stale' });
      continue;
    }
    if (lease.pid === process.pid) {
      results.push({ name, file, state: 'live' });
      continue;
    }
    if (!pidAlive(lease.pid)) {
      results.push({ name, file, state: 'stale' });
      continue;
    }
    pending.push({ name, file, pid: lease.pid });
  }
  if (pending.length > 0) {
    const lookup = makeProcessKindLookup(
      pending.map((entry) => entry.pid),
      processKind,
    );
    for (const entry of pending) {
      let kind = null;
      try {
        kind = lookup(entry.pid);
      } catch {
        kind = null;
      }
      results.push({ name: entry.name, file: entry.file, state: kind === 'other' ? 'stale' : 'live' });
    }
  }
  return results;
}

// Read-only classification of overlay lease files (used by status/capabilities
// endpoints so diagnostic reads never mutate disk).
export function countLiveLeases(target, pidAlive = livePid, processKind = defaultProcessKind) {
  const stale = [];
  const kept = [];
  for (const entry of collectOverlayLeaseStates(target, pidAlive, processKind)) {
    if (entry.state === 'stale') {
      stale.push(entry.name);
    } else {
      kept.push(entry.name);
    }
  }
  return { stale, kept };
}

// Remove lease files that no longer protect a running overlay session: corrupt
// or foreign leases, dead pids, and live pids that are not camoufox launchers
// (recycled). Our own lease, a live launcher and an unidentified live pid are
// kept. Best effort per file: a lease that cannot be removed stays and keeps
// failing closed in overlayInUse. Returns the removed and kept file names.
export function pruneStaleLeases(target, pidAlive = livePid, processKind = defaultProcessKind) {
  const removed = [];
  const kept = [];
  for (const entry of collectOverlayLeaseStates(target, pidAlive, processKind)) {
    if (entry.state !== 'stale') {
      kept.push(entry.name);
      continue;
    }
    try {
      rmSync(entry.file, { force: true });
      if (!existsSync(entry.file)) {
        removed.push(entry.name);
        continue;
      }
    } catch {
      // Fall through: an unremovable lease is kept and still fails closed.
    }
    kept.push(entry.name);
  }
  return { removed, kept };
}

// A lease belongs to the launcher, which stays alive for the wrapper's lifetime.
// Stale leases are pruned first (see pruneStaleLeases); whatever remains with a
// live pid still fails closed.
export function overlayInUse(target, pidAlive = livePid, processKind = defaultProcessKind) {
  try {
    pruneStaleLeases(target, pidAlive, processKind);
    for (const name of readdirSync(target)) {
      if (!/^\.session-\d+\.json$/u.test(name)) continue;
      const lease = readJsonFile(path.join(target, name));
      if (lease?.engine !== OVERLAY_ENGINE || pidAlive(lease?.pid)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function releaseOverlay(target, pid = process.pid) {
  try {
    rmSync(path.join(target, `.session-${pid}.json`), { force: true });
  } catch {
    // A leftover lease is pruned as stale by the next start.
  }
}

const leaseExitHooks = new Set();

export function leaseOverlay(target) {
  writeFileAtomic(
    path.join(target, `.session-${process.pid}.json`),
    JSON.stringify({
      engine: OVERLAY_ENGINE,
      pid: process.pid,
    }),
  );
  // Hygiene only: a launcher killed outright never runs 'exit', so stale-lease
  // pruning above remains the real recovery path. One hook per target.
  const key = `${target}#${process.pid}`;
  if (!leaseExitHooks.has(key)) {
    leaseExitHooks.add(key);
    process.on('exit', () => releaseOverlay(target));
  }
}

// Serialize creation/probing/off/pruning across profiles in one plugin data dir.
// No new path on the never-enabled off path. A live owner is bounded to one probe
// deadline; stale owner locks (dead or recycled non-launcher PIDs) are reclaimed
// only with our marker.
export async function lockOverlayRoot(pluginDataDir, timeoutMs = 65000, options = {}) {
  const { pidAlive = livePid, processKind = defaultProcessKind, pollMs = 100 } = options;
  const root = overlayRoot(pluginDataDir);
  if (existsSync(root) && !isRealDirectory(root))
    throw new OverlayError('foreign', 'the overlay root is not a real directory');
  const lockDir = path.join(pluginDataDir, 'config', 'camoufox');
  mkdirSync(lockDir, { recursive: true });
  const file = path.join(lockDir, '.overlay-operation.json');
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = openSync(file, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ engine: OVERLAY_ENGINE, pid: process.pid }));
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          rmSync(file, { force: true });
        } catch {
          /* leave stale ownership for the next start */
        }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const owner = readJsonFile(file);
      let stale = false;
      if (owner?.engine === OVERLAY_ENGINE && Number.isInteger(owner.pid) && owner.pid > 0) {
        if (!pidAlive(owner.pid)) {
          stale = true;
        } else if (owner.pid !== process.pid) {
          const lookup = makeProcessKindLookup([owner.pid], processKind);
          let kind = null;
          try {
            kind = lookup(owner.pid);
          } catch {
            kind = null;
          }
          if (kind === 'other') {
            stale = true;
          }
        }
      }
      if (stale) {
        try {
          rmSync(file, { force: true });
        } catch (rmError) {
          if (rmError?.code !== 'ENOENT') throw rmError;
        }
        continue;
      }
      if (Date.now() >= deadline) throw new OverlayError('busy', 'another start is preparing the overlay');
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

// Replace `target` with `tempDir` atomically as far as Windows allows: build in a
// sibling, move the old tree aside (never force), rename the new one in, then
// remove the old tree best-effort. A browser holding the old tree leaves it in
// place and is reported by the caller.
export function swapOverlay(options) {
  const { tempDir, target, readMarker = readOverlayMarker, rm = defaultRemove, log = () => {} } = options;
  let old = null;
  const targetState = readMarker(target).state;
  if (targetState === 'foreign') throw new OverlayError('foreign', 'the existing overlay is not ours');
  if (targetState === 'ours' && overlayInUse(target))
    throw new OverlayError('busy', 'the existing overlay is in use');
  const hadTarget = targetState !== 'missing';
  if (hadTarget) {
    old = `${target}.old-${process.pid}`;
    try {
      renameSync(target, old);
    } catch (error) {
      throw new OverlayError(
        'swap',
        `cannot move the existing overlay aside (${error?.code ?? error.message}); it may be in use by a running browser`,
      );
    }
  }
  try {
    renameSync(tempDir, target);
  } catch (error) {
    if (old !== null) {
      try {
        renameSync(old, target);
      } catch {
        // Another start may already have produced a usable target; checked below.
      }
    }
    if (readMarker(target).state === 'ours') {
      try {
        rm(tempDir);
      } catch {
        // A leftover temp tree is pruned by age on a later start.
      }
      return { reused: true };
    }
    throw new OverlayError(
      'swap',
      `cannot move the new overlay into place (${error?.code ?? error.message})`,
    );
  }
  if (old !== null) {
    try {
      rm(old);
    } catch (error) {
      log(
        `the previous overlay ${old} is still in use (${error?.code ?? error.message}); it is left in place`,
      );
    }
  }
  return { reused: false };
}

// Remove one overlay only when it is a real directory strictly inside the plugin
// overlay root and its marker is this plugin's. Never a reparse point, never a
// foreign tree, never forced: an in-use tree is left and reported.
export function removeOverlay(options) {
  const { target, pluginDataDir, rm = defaultRemove } = options;
  if (!isPathInsideOverlayRoot(overlayRoot(pluginDataDir), target)) {
    return { removed: false, reason: 'the path is not inside the plugin overlay directory' };
  }
  const state = readOverlayMarker(target);
  if (state.state === 'missing') {
    return { removed: true, reason: null };
  }
  if (state.state !== 'ours') {
    return { removed: false, reason: state.reason ?? 'the overlay is not this plugin’s' };
  }
  if (overlayInUse(target)) return { removed: false, reason: 'the overlay is in use by another session' };
  try {
    rm(target);
    return { removed: true, reason: null };
  } catch (error) {
    return {
      removed: false,
      reason: `the overlay is in use or cannot be removed (${error?.code ?? error.message})`,
    };
  }
}

function markerCreatedAt(marker) {
  return marker !== null && typeof marker.createdAt === 'string' ? marker.createdAt : '';
}

// Keep the current overlay and `keepCount` previous builds; remove older trees
// only when their marker is ours. An in-use tree is left and named, never forced.
export function pruneOverlays(options) {
  const {
    pluginDataDir,
    currentName,
    keepCount = 1,
    rm = defaultRemove,
    log = () => {},
    pidAlive = livePid,
    processKind = defaultProcessKind,
  } = options;
  const root = overlayRoot(pluginDataDir);
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return { removed: [], kept: [], failed: [] };
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name === currentName || TEMP_NAME_PATTERN.test(entry.name)) {
      continue;
    }
    const target = path.join(root, entry.name);
    const state = readOverlayMarker(target);
    if (state.state !== 'ours') {
      continue;
    }
    candidates.push({ name: entry.name, target, createdAt: markerCreatedAt(state.marker) });
  }
  candidates.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const kept = candidates.slice(0, keepCount).map((candidate) => candidate.name);
  const removed = [];
  const failed = [];
  for (const candidate of candidates.slice(keepCount)) {
    try {
      if (overlayInUse(candidate.target, pidAlive, processKind))
        throw new OverlayError('busy', 'the overlay is in use');
      rm(candidate.target);
      removed.push(candidate.name);
    } catch (error) {
      failed.push({ name: candidate.name, reason: `${error?.code ?? error.message}` });
      log(
        `the previous overlay ${candidate.name} is still in use or cannot be removed ` +
          `(${error?.code ?? error.message}); it is left in place`,
      );
    }
  }
  return { removed, kept, failed };
}

// A build interrupted between the marker write and the rename leaves a temp
// sibling with our own name and no guarantee of a marker. Only such names, only
// real directories, only inside our root, and only after an hour are removed.
export function cleanStaleTemps(options) {
  const {
    pluginDataDir,
    olderThanMs = OVERLAY_STALE_TEMP_MS,
    now = Date.now(),
    rm = defaultRemove,
  } = options;
  const root = overlayRoot(pluginDataDir);
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return { removed: [] };
  }
  const removed = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !TEMP_NAME_PATTERN.test(entry.name)) {
      continue;
    }
    const target = path.join(root, entry.name);
    let stats;
    try {
      stats = lstatSync(target);
    } catch {
      continue;
    }
    if (stats.isSymbolicLink()) {
      continue;
    }
    if (readOverlayMarker(target).state !== 'ours' || overlayInUse(target)) continue;
    if (now - stats.mtimeMs < olderThanMs) {
      continue;
    }
    try {
      rm(target);
      removed.push(entry.name);
    } catch {
      // An in-use temp is left; a later start retries.
    }
  }
  return { removed };
}
